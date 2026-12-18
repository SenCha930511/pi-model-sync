import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ADAPTERS,
  matchesSchema,
  normalizeSelector,
  schemaProps,
  selectAdapter,
  THINKING_LEVELS,
} from "../adapters";
import {
  cloneSubagentMap,
  findProfile,
  getGlobalConfigPath,
  getProjectConfigPath,
  pickSubagentSelector,
  projectActiveProfiles,
  readLayer,
  writeConfig,
} from "../config";
import type { CurrentModelRef, Profile } from "../config";
import { handleBeforeSubagentSpawn, handleToolCall } from "../hooks";
import {
  adapterAcceptsSelector,
  availableModelIds,
  bareSelectorUnique,
  createRegistrySnapshot,
  parseSelector,
  piSelectorResolvable,
  selectorKind,
  toModelRef,
} from "../resolver";
import type { ExtensionContextLike } from "../resolver";
import { createSessionState } from "../session";
import { createHostHarness, makeTempDir, useIsolatedConfig } from "./harness";
import { forall, forallAsync } from "./pbt";

// Note: commits f09abef & 3be7ea5 fix CI/packaging scripts (covered by scripts/test-packed.mjs
// and scripts/host-contract.ts), and c16ed6a standardizes English prose.

useIsolatedConfig();

const SAFE_ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789-_";
const THINKING_LIST = [...THINKING_LEVELS];
const EDXETH = ADAPTERS.find((a) => a.id === "edxeth")!;
const EDXETH_SCHEMA = {
  name: "subagent",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
      task: { type: "string" },
      title: { type: "string" },
      children: { type: "array", items: { type: "object" } },
      model: { type: "string" },
      thinking: { type: "string" },
    },
  },
};
const NICOBAILON_SCHEMA = {
  name: "subagent",
  parameters: {
    type: "object",
    properties: Object.fromEntries(
      ["agent", "task", "workflow", "action", "options", "model"].map((p) => [p, { type: "string" }]),
    ),
  },
};

describe("property tests for historical bug fixes", () => {
  test("P0: forall shrinks failing counterexamples deterministically", async () => {
    let caught = "";
    try {
      forall(
        "shrink-demo",
        10,
        (rng) => rng.int(10, 50),
        (n) => {
          expect(n).toBeLessThan(10);
        },
        (n) => (n > 10 ? [n - 1, Math.floor(n / 2)] : []),
      );
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("counterexample=10");

    let asyncCaught = "";
    try {
      await forallAsync(
        "async-shrink-demo",
        5,
        (rng) => rng.int(5, 20),
        async (n) => {
          expect(n).toBeLessThan(5);
        },
        (n) => (n > 5 ? [n - 1] : []),
      );
    } catch (err) {
      asyncCaught = err instanceof Error ? err.message : String(err);
    }
    expect(asyncCaught).toContain("counterexample=5");
  });

  test("P1 (5f60aed, bc2c64b): prototype-member & exotic agent keys stay isolated and round-trip", async () => {
    const exoticKeys = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "explore", "review"];
    await forallAsync(
      "exotic-agents",
      25,
      (rng) => ({
        agent: rng.pick(exoticKeys),
        defaultModel: `openai/${rng.string(SAFE_ALPHA, 3, 8)}`,
        agentModel: `anthropic/${rng.string(SAFE_ALPHA, 3, 8)}`,
        probe: rng.pick(exoticKeys),
      }),
      async ({ agent, defaultModel, agentModel, probe }) => {
        const rawMap = Object.create(null) as Record<string, string>;
        rawMap["*"] = defaultModel;
        rawMap[agent] = agentModel;
        const cloned = cloneSubagentMap(rawMap);
        expect(Object.getPrototypeOf(cloned)).toBeNull();
        expect(pickSubagentSelector({ main: "*", subagents: cloned }, probe)).toBe(
          probe === agent ? agentModel : defaultModel,
        );
        expect(pickSubagentSelector({ main: "*", subagents: cloned }, "toLocaleString")).toBe(defaultModel);

        const host = createHostHarness();
        const cwd = makeTempDir();
        const ctx = { cwd, models: { current: () => ({ provider: "openai", id: "gpt-6" }), resolve: () => true } };
        await host.runCommand(`add openai/gpt-6 ${defaultModel}`, ctx);
        await host.runCommand(`set openai/gpt-6 ${agent} ${agentModel}`, ctx);
        const disk = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles[0]!;
        expect(pickSubagentSelector(disk, agent)).toBe(agentModel);
        if (agent !== "*") {
          await host.runCommand(`remove openai/gpt-6 ${agent}`, ctx);
          const after = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles[0]!;
          expect(after.subagents).toBe(defaultModel);
        }
      },
    );
  });

  test("P2 (7f8e073): relative PI_MODEL_SYNC_CONFIG and PI_CODING_AGENT_DIR resolve against session cwd", () => {
    const savedCfg = process.env.PI_MODEL_SYNC_CONFIG;
    const savedDir = process.env.PI_CODING_AGENT_DIR;
    try {
      forall(
        "relative-env-paths",
        60,
        (rng) => ({
          useConfigEnv: rng.bool(),
          seg1: rng.string(SAFE_ALPHA, 2, 8),
          seg2: rng.string(SAFE_ALPHA, 2, 8),
        }),
        ({ useConfigEnv, seg1, seg2 }) => {
          const cwd = makeTempDir("rel-cwd-");
          const rel = `${seg1}/${seg2}.json`;
          if (useConfigEnv) {
            process.env.PI_MODEL_SYNC_CONFIG = rel;
            delete process.env.PI_CODING_AGENT_DIR;
            expect(getGlobalConfigPath(cwd)).toBe(path.resolve(cwd, rel));
          } else {
            delete process.env.PI_MODEL_SYNC_CONFIG;
            process.env.PI_CODING_AGENT_DIR = `${seg1}/${seg2}`;
            expect(getGlobalConfigPath(cwd)).toBe(path.resolve(cwd, seg1, seg2, "pi-model-sync.json"));
          }
        },
      );
    } finally {
      if (savedCfg === undefined) delete process.env.PI_MODEL_SYNC_CONFIG;
      else process.env.PI_MODEL_SYNC_CONFIG = savedCfg;
      if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedDir;
    }
  });

  test("P3 (7f8e073, 09ba91f): add/set/remove sequences preserve canonical subagents shape", async () => {
    const agents = ["*", "explore", "review", "scout"];
    await forallAsync(
      "canonical-profile-shape",
      25,
      (rng) =>
        rng.array(
          () => ({
            op: rng.pick(["add", "set", "remove"] as const),
            agent: rng.pick(agents),
            model: `p/${rng.string(SAFE_ALPHA, 3, 6)}`,
          }),
          2,
          7,
        ),
      async (ops) => {
        const host = createHostHarness();
        const cwd = makeTempDir();
        const ctx = { cwd, models: { current: () => ({ provider: "p", id: "m" }), resolve: () => true } };
        for (const step of ops) {
          if (step.op === "add") {
            await host.runCommand(`add p/m ${step.model}`, ctx);
          } else if (step.op === "set") {
            const before = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles[0];
            const prevMap = before && typeof before.subagents !== "string" ? { ...before.subagents } : undefined;
            await host.runCommand(`set p/m ${step.agent} ${step.model}`, ctx);
            if (step.agent === "*" && prevMap) {
              const after = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles[0]!;
              for (const [k, v] of Object.entries(prevMap)) {
                if (k !== "*") expect(pickSubagentSelector(after, k)).toBe(v);
              }
            }
          } else {
            await host.runCommand(`remove p/m ${step.agent}`, ctx);
          }
          const profiles = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles;
          for (const p of profiles) {
            if (typeof p.subagents === "string") {
              expect(p.subagents.trim().length).toBeGreaterThan(0);
            } else {
              const keys = Object.keys(p.subagents);
              expect(keys.length).toBeGreaterThan(0);
              expect(keys.some((k) => k !== "*")).toBe(true);
            }
          }
        }
      },
    );
  });

  test("P4 (7f8e073): extra arguments on every command emit warning and do not modify disk", async () => {
    const baseCommands = [
      "list",
      "show a b",
      "add a b",
      "set a b c",
      "remove a b",
      "move a top",
      "preset list",
      "preset create p",
      "preset copy default p",
      "preset rename default p",
      "preset use default",
      "preset remove p",
      "status off",
      "use-session default",
      "pause",
      "resume",
      "log clear",
      "doctor",
      "init",
      "help",
    ];
    await forallAsync(
      "extra-arg-rejection",
      30,
      (rng) => ({
        cmd: rng.pick(baseCommands),
        extra: rng.string(SAFE_ALPHA, 1, 8),
      }),
      async ({ cmd, extra }) => {
        const host = createHostHarness();
        const cwd = makeTempDir();
        const cfgPath = getGlobalConfigPath(cwd);
        writeConfig(cfgPath, { activePreset: "default", presets: { default: [{ main: "a", subagents: "b" }] } });
        const before = readFileSync(cfgPath, "utf8");
        const res = await host.runCommand(`${cmd} ${extra}`, { cwd });
        expect(res[0]?.level).toBe("warning");
        expect(readFileSync(cfgPath, "utf8")).toBe(before);
      },
    );
  });

  test("P5 (bc2c64b): hooks never throw on hostile inputs and malformed slash selectors return undefined", () => {
    const host = createHostHarness({ tools: [EDXETH_SCHEMA] });
    const cwd = makeTempDir();
    writeConfig(getGlobalConfigPath(cwd), { profiles: [{ main: "*", subagents: "openai/mini" }] });
    const throwingObj: Record<string, unknown> = {};
    Object.defineProperty(throwingObj, "agent", {
      get() {
        throw new Error("boom");
      },
    });
    const hostileValues: unknown[] = [null, undefined, 42, "str", [], { agent: throwingObj }, throwingObj];

    forall(
      "never-throw-and-empty-id",
      60,
      (rng) => ({
        ev: rng.pick(hostileValues),
        toolName: rng.pick(["subagent", "Agent", "read", null, 123] as const),
        prefix: rng.string(SAFE_ALPHA, 1, 8),
        level: rng.pick(THINKING_LIST),
        leadingSlash: rng.bool(),
      }),
      ({ ev, toolName, prefix, level, leadingSlash }) => {
        const state = createSessionState();
        const ctx: ExtensionContextLike = {
          cwd,
          models: { current: () => ({ provider: "openai", id: "gpt-6" }), resolve: () => true },
        };
        expect(() => handleBeforeSubagentSpawn(ev as never, ctx, state)).not.toThrow();
        expect(() => handleToolCall({ toolName, input: ev }, ctx, state)).not.toThrow();
        expect(() => host.emitSpawn((ev ?? {}) as never, ctx as never)).not.toThrow();
        const badSelector = leadingSlash ? `/${prefix}` : rngSelectorTrailing(prefix, level);
        expect(parseSelector(badSelector)).toBeUndefined();
      },
    );

    function rngSelectorTrailing(prefix: string, level: string): string {
      return level ? `${prefix}/:${level}` : `${prefix}/`;
    }
  });

  test("P6 (c5258d3, 9638cbb): invalid configs fail closed and unknown keys warn & drop on rewrite", () => {
    const dir = makeTempDir("p6-");
    let seq = 0;
    forall(
      "config-parse-and-lru",
      80,
      (rng) => ({
        badKind: rng.int(0, 7),
        unknownRoot: `extra_${rng.string(SAFE_ALPHA, 2, 6)}`,
        unknownProfile: `pextra_${rng.string(SAFE_ALPHA, 2, 6)}`,
        main: `openai/${rng.string(SAFE_ALPHA, 2, 6)}`,
        sub: `openai/${rng.string(SAFE_ALPHA, 2, 6)}`,
      }),
      ({ badKind, unknownRoot, unknownProfile, main, sub }) => {
        seq += 1;
        const badDocs: unknown[] = [
          [],
          "str",
          { profiles: [], presets: {} },
          { activePreset: "a" },
          { profiles: "bad" },
          { presets: [] },
          { presets: { a: "not-array" } },
          { [unknownRoot]: 123 },
        ];
        const badPath = path.join(dir, `bad-${seq}.json`);
        writeFileSync(badPath, JSON.stringify(badDocs[badKind]));
        const badRead = readLayer(badPath);
        expect(badRead.error).not.toBeNull();
        expect(projectActiveProfiles(badRead.config).profiles).toEqual([]);

        const warnPath = path.join(dir, `warn-${seq}.json`);
        writeFileSync(
          warnPath,
          JSON.stringify({
            [unknownRoot]: true,
            profiles: [{ main, subagents: sub, [unknownProfile]: "drop" }],
          }),
        );
        const warnRead = readLayer(warnPath);
        expect(warnRead.error).toBeNull();
        expect(warnRead.warnings.length).toBeGreaterThanOrEqual(2);
        expect(projectActiveProfiles(warnRead.config).profiles).toEqual([{ main, subagents: sub }]);

        writeConfig(warnPath, warnRead.config);
        const reread = readLayer(warnPath);
        expect(reread.warnings).toEqual([]);
        expect(projectActiveProfiles(reread.config).profiles).toEqual([{ main, subagents: sub }]);
      },
    );
  });

  test("P7 (d777fed, 217f4a6, 9638cbb): bareSelectorUnique matches mathematical oracle and edxeth empty children falls back to root", () => {
    const provPool = ["", "openai", "anthropic", "together"];
    const idPool = ["gpt-x", "meta-llama/Llama-3", "claude-4"];
    forall(
      "bare-unique-and-edxeth-empty-children",
      150,
      (rng) => {
        const entries = rng.array(
          () => ({ provider: rng.pick(provPool), id: rng.pick(idPool) }),
          0,
          6,
        );
        const target = rng.pick(["gpt-x", "meta-llama/Llama-3", "openai/gpt-x", "together/meta-llama/Llama-3", "missing"]);
        const currentProv = rng.pick(provPool);
        const agentVal = rng.pick(["", "  ", "scout"]);
        return { entries, target, currentProv, agentVal };
      },
      ({ entries, target, currentProv, agentVal }) => {
        const ctx: ExtensionContextLike = {
          cwd: "/tmp",
          models: { current: () => undefined, resolve: () => undefined, list: () => entries },
        };
        const currentRef: CurrentModelRef = { provider: currentProv, id: "current" };
        const parsed = parseSelector(target);
        let expected: boolean | undefined;
        if (parsed && parsed.kind === "reference") {
          const isExactProvId =
            parsed.provider !== undefined &&
            parsed.id !== "" &&
            entries.some((e) => e.id === parsed.id && e.provider === parsed.provider);
          if (!isExactProvId) {
            const providers = new Set(entries.filter((e) => e.id === parsed.base).map((e) => e.provider));
            if (providers.size > 0) {
              expected = currentRef.provider && providers.has(currentRef.provider) ? true : providers.size === 1;
            }
          }
        }
        expect(bareSelectorUnique(ctx, target, createRegistrySnapshot(), currentRef)).toBe(expected);

        const input: Record<string, unknown> = { name: "n", task: "t", title: "T", children: [], agent: agentVal };
        const sel = selectAdapter("subagent", input, [EDXETH_SCHEMA]);
        expect(sel.kind).toBe("match");
        if (sel.kind === "match") {
          expect(sel.adapter.id).toBe("edxeth");
          expect(sel.slots).toHaveLength(1);
          expect(sel.slots[0]?.record).toBe(input);
          expect(sel.slots[0]?.agentName).toBe(agentVal.trim() || "*");
        }
      },
    );
  });

  test("P8 (ee366c2): multi-pattern explicit guard routes iff at least one reference pattern matches current model", () => {
    const host = createHostHarness();
    const cwd = makeTempDir();
    writeConfig(getGlobalConfigPath(cwd), {
      profiles: [{ main: "openai/gpt-6", subagents: { explore: "openai/mini" } }],
    });
    const patternPool = [
      "openai/gpt-6",
      "gpt-6",
      "anthropic/gpt-6",
      "openai/other",
      "anthropic/claude-4",
      "@fast",
      "openai/*",
      "anthropic/claude-*",
    ];
    const ctx = {
      cwd,
      models: { current: () => ({ provider: "openai", id: "gpt-6" }), resolve: () => true },
    };
    forall(
      "multi-pattern-guard",
      80,
      (rng) => rng.array(() => rng.pick(patternPool), 1, 4),
      (patterns) => {
        const shouldRoute = patterns.some((p) => p === "openai/gpt-6" || p === "gpt-6");
        const res = host.emitSpawn(
          { agent: "explore", patterns, invocationKind: "task", modelRole: undefined },
          ctx,
        ) as { model: string[] } | undefined;
        if (shouldRoute) {
          expect(res?.model[0]).toBe("openai/mini");
        } else {
          expect(res).toBeUndefined();
        }
      },
    );
  });

  test("P9 (9094dd1): status bar never revives while off, and getAll() respects hasConfiguredAuth()", async () => {
    await forallAsync(
      "status-bar-and-getall-auth",
      30,
      (rng) => ({
        ops: rng.array(
          () => rng.pick(["status", "status off", "pause", "resume", "use-session focus", "preset use focus"] as const),
          2,
          7,
        ),
        authFlags: rng.array(() => rng.bool(), 3, 3),
      }),
      async ({ ops, authFlags }) => {
        const statuses: Array<string | undefined> = [];
        const host = createHostHarness({ setStatus: (_k, text) => statuses.push(text) });
        const cwd = makeTempDir();
        writeConfig(getGlobalConfigPath(cwd), {
          activePreset: "default",
          presets: { default: [{ main: "*", subagents: "openai/mini" }], focus: [] },
        });
        let visible = false;
        let activeOnDisk = "default";
        for (const cmd of ops) {
          const beforeLen = statuses.length;
          await host.runCommand(cmd, { cwd });
          if (cmd === "status") {
            visible = true;
            expect(statuses.length).toBe(beforeLen + 1);
          } else if (cmd === "status off") {
            visible = false;
            expect(statuses.length).toBe(beforeLen + 1);
            expect(statuses.at(-1)).toBeUndefined();
          } else if (cmd === "preset use focus") {
            const changed = activeOnDisk !== "focus";
            activeOnDisk = "focus";
            expect(statuses.length).toBe(visible && changed ? beforeLen + 1 : beforeLen);
          } else {
            expect(statuses.length).toBe(visible ? beforeLen + 1 : beforeLen);
          }
        }

        const all = [
          { provider: "openai", id: "gpt-x", ok: authFlags[0]! },
          { provider: "anthropic", id: "gpt-x", ok: authFlags[1]! },
          { provider: "google", id: "gemini-3", ok: authFlags[2]! },
        ];
        const regAll = {
          getAll: () => all,
          hasConfiguredAuth: (entry: unknown) => Boolean((entry as { ok?: boolean }).ok),
        };
        const authed = all.filter((e) => e.ok);
        const ctxAll: ExtensionContextLike = { cwd: "/tmp", modelRegistry: regAll };
        const ctxAvail: ExtensionContextLike = { cwd: "/tmp", modelRegistry: { getAvailable: () => authed } };
        expect(availableModelIds(ctxAll)).toEqual(availableModelIds(ctxAvail));
        expect(selectorKind(ctxAll, "anthropic/gpt-x")).toBe(selectorKind(ctxAvail, "anthropic/gpt-x"));
        expect(bareSelectorUnique(ctxAll, "gpt-x", createRegistrySnapshot(), undefined)).toBe(
          bareSelectorUnique(ctxAvail, "gpt-x", createRegistrySnapshot(), undefined),
        );
        expect(piSelectorResolvable("google/gemini-3", regAll, createRegistrySnapshot())).toBe(
          piSelectorResolvable("google/gemini-3", ctxAvail.modelRegistry!, createRegistrySnapshot()),
        );
      },
    );
  });

  test("P10 (333b72c, d8fe273, 9638cbb): blank quoted arguments are rejected without mutating profiles", async () => {
    const blanks = ['""', '" "', '"  "', '"\t"'];
    await forallAsync(
      "blank-arg-rejection",
      35,
      (rng) => ({
        blank: rng.pick(blanks),
        slot: rng.pick(["sub", "show1", "show2", "add1", "add2", "set2", "remove2", "move1"] as const),
      }),
      async ({ blank, slot }) => {
        const host = createHostHarness();
        const cwd = makeTempDir();
        const ctx = { cwd, models: { current: () => ({ provider: "openai", id: "gpt-6" }), resolve: () => true } };
        await host.runCommand("add openai/gpt-6 openai/mini", ctx);
        const cmdMap: Record<typeof slot, string> = {
          sub: blank,
          show1: `show ${blank}`,
          show2: `show openai/gpt-6 ${blank}`,
          add1: `add ${blank} openai/other`,
          add2: `add openai/gpt-6 ${blank}`,
          set2: `set openai/gpt-6 ${blank} openai/other`,
          remove2: `remove openai/gpt-6 ${blank}`,
          move1: `move ${blank} top`,
        };
        const res = await host.runCommand(cmdMap[slot], ctx);
        expect(res[0]?.level).toBe("warning");
        expect(projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles).toEqual([
          { main: "openai/gpt-6", subagents: "openai/mini" },
        ]);
      },
    );
  });

  test("P11 (44faa3a): move refuses edge moves and is an order-preserving permutation otherwise", async () => {
    await forallAsync(
      "move-permutation",
      40,
      (rng) => {
        const len = rng.int(1, 6);
        const idx = rng.int(0, len - 1);
        const dir = rng.pick(["top", "bottom", "up", "down"] as const);
        return { len, idx, dir };
      },
      async ({ len, idx, dir }) => {
        const host = createHostHarness();
        const cwd = makeTempDir();
        const mains = Array.from({ length: len }, (_, i) => `p/m${i}`);
        writeConfig(getGlobalConfigPath(cwd), {
          profiles: mains.map((m) => ({ main: m, subagents: "p/sub" })),
        });
        const targetMain = mains[idx]!;
        const res = await host.runCommand(`move ${targetMain} ${dir}`, { cwd });
        const after = projectActiveProfiles(readLayer(getGlobalConfigPath(cwd)).config).profiles.map((p) => p.main);

        const expectedIdx =
          dir === "top" ? 0 : dir === "bottom" ? len - 1 : dir === "up" ? idx - 1 : idx + 1;
        if (expectedIdx < 0 || expectedIdx >= len || expectedIdx === idx) {
          expect(res[0]?.level).toBe("warning");
          expect(res[0]?.message).toContain("already at the");
          expect(after).toEqual(mains);
        } else {
          expect(res[0]?.level).toBe("info");
          const expected = [...mains];
          expected.splice(idx, 1);
          expected.splice(expectedIdx, 0, targetMain);
          expect(after).toEqual(expected);
        }
      },
    );
  });

  test("P12 (82fe633): exact-only dialects reject bare ids even with :level suffix", () => {
    forall(
      "exact-only-level-stripping",
      100,
      (rng) => ({
        prov: rng.string(SAFE_ALPHA, 2, 8),
        id: rng.string(SAFE_ALPHA, 2, 8),
        level: rng.pick(THINKING_LIST),
      }),
      ({ prov, id, level }) => {
        expect(normalizeSelector(id, EDXETH.dialect)).toBeUndefined();
        expect(normalizeSelector(`${id}:${level}`, EDXETH.dialect)).toBeUndefined();
        expect(normalizeSelector(`${prov}/${id}:${level}`, EDXETH.dialect)).toEqual({
          base: `${prov}/${id}`,
          thinking: level,
        });
      },
    );
  });

  test("P13 (cfe1b50): exact-only plugin accepts selector iff authenticated registry confirms (provider, id)", () => {
    const provs = ["openai", "together", "anthropic"];
    const ids = ["gpt-6", "meta-llama/Llama-3", "claude-4"];
    forall(
      "exact-only-registry-confirmation",
      120,
      (rng) => {
        const entries = rng.array(() => ({ provider: rng.pick(provs), id: rng.pick(ids) }), 0, 5);
        const sel = rng.pick([
          "meta-llama/Llama-3",
          "together/meta-llama/Llama-3",
          "openai/gpt-6:high",
          "gpt-6",
          "anthropic/*",
          "@fast",
        ]);
        const mode = rng.pick(["enum", "no-enum", "throwing-list"] as const);
        return { entries, sel, mode };
      },
      ({ entries, sel, mode }) => {
        const ctx: ExtensionContextLike =
          mode === "enum"
            ? { cwd: "/tmp", models: { current: () => undefined, resolve: () => true, list: () => entries } }
            : mode === "no-enum"
              ? { cwd: "/tmp", models: { current: () => undefined, resolve: () => true } }
              : {
                  cwd: "/tmp",
                  models: {
                    current: () => undefined,
                    resolve: () => true,
                    list: () => {
                      throw new Error("unavailable");
                    },
                  },
                };
        const parsed = parseSelector(sel);
        const expected =
          mode === "enum" &&
          parsed !== undefined &&
          parsed.kind === "reference" &&
          parsed.provider !== undefined &&
          entries.some((e) => e.provider === parsed.provider && e.id === parsed.id);
        expect(adapterAcceptsSelector(ctx, sel, EDXETH, createRegistrySnapshot())).toBe(expected);
      },
    );
  });

  test("P14 (f0ab027, d8fe273, 9638cbb): schema fingerprints respect property paths and RFC 6901 escapes", () => {
    const tintinweb = ADAPTERS.find((a) => a.id === "tintinweb")!;
    forall(
      "schema-fingerprint-paths",
      100,
      (rng) => ({
        wrapper: rng.string(SAFE_ALPHA, 3, 8),
        defName: `${rng.string(SAFE_ALPHA, 2, 5)}/sub~part`,
        badIndex: rng.pick(["", " 0", "01", "-1", "99", "abc"] as const),
      }),
      ({ wrapper, defName, badIndex }) => {
        const escapedDef = defName.replace(/~/g, "~0").replace(/\//g, "~1");
        const unrefAndNested = {
          name: "Agent",
          parameters: {
            type: "object",
            properties: {
              prompt: { type: "string" },
              subagent_type: { type: "string" },
              [wrapper]: { type: "object", properties: { model: { type: "string" }, thinking: { type: "string" } } },
            },
            $defs: {
              [defName]: { type: "object", properties: { model: { type: "string" }, thinking: { type: "string" } } },
            },
          },
        };
        const props1 = schemaProps(unrefAndNested);
        expect(props1.has(`${wrapper}.model`)).toBe(true);
        expect(props1.has("model")).toBe(false);
        expect(matchesSchema(tintinweb, props1)).toBe(false);

        const referenced = {
          name: "Agent",
          parameters: {
            type: "object",
            properties: {
              prompt: { type: "string" },
              subagent_type: { type: "string" },
              model: { $ref: `#/$defs/${escapedDef}/properties/model` },
              thinking: { $ref: `#/$defs/${escapedDef}/properties/thinking` },
              bad: { $ref: `#/allOf/${badIndex}` },
            },
            allOf: [{ type: "object", properties: { leaked: { type: "string" } } }],
            $defs: {
              [defName]: { type: "object", properties: { model: { type: "string" }, thinking: { type: "string" } } },
            },
          },
        };
        const props2 = schemaProps(referenced);
        expect(matchesSchema(tintinweb, props2)).toBe(true);
        expect(props2.has("bad.leaked")).toBe(false);

        const poisoned = {
          name: "Agent",
          parameters: {
            type: "object",
            properties: {
              prompt: { type: "string" },
              subagent_type: { type: "string" },
              model: { type: "string" },
              thinking: { type: "string" },
              [wrapper]: { type: "object", properties: { workflow: { type: "string" } } },
            },
          },
        };
        expect(matchesSchema(tintinweb, schemaProps(poisoned))).toBe(false);
      },
    );
  });

  test("P16 (2faebc4): setLabel is invoked with 'Model Sync' iff declared arity is 1", () => {
    forall(
      "set-label-arity",
      25,
      (rng) => rng.int(0, 4),
      (arity) => {
        const calls: unknown[][] = [];
        const fn =
          arity === 0
            ? () => calls.push([])
            : arity === 1
              ? (a: unknown) => calls.push([a])
              : arity === 2
                ? (a: unknown, b: unknown) => calls.push([a, b])
                : arity === 3
                  ? (a: unknown, b: unknown, c: unknown) => calls.push([a, b, c])
                  : (a: unknown, b: unknown, c: unknown, d: unknown) => calls.push([a, b, c, d]);
        const hostApi = {
          setLabel: fn,
          on: () => {},
          registerCommand: () => {},
        };
        const idxMod = require("../index") as { default: (api: unknown) => void };
        idxMod.default(hostApi);
        if (arity === 1) {
          expect(calls).toEqual([["Model Sync"]]);
        } else {
          expect(calls).toEqual([]);
        }
      },
    );
  });

  test("P17 (6330d59, d8fe273, 9638cbb): completions quote dynamic values safely and reject malformed prefixes", async () => {
    await forallAsync(
      "completion-quoting-and-rejection",
      35,
      (rng) => ({
        spaceWord: `${rng.string(SAFE_ALPHA, 2, 5)} ${rng.string(SAFE_ALPHA, 2, 5)}`,
        dashWord: `--${rng.string(SAFE_ALPHA, 2, 6)}`,
        quoteWord: `bad"${rng.string(SAFE_ALPHA, 2, 4)}`,
        projectTyped: rng.bool(),
        malformed: rng.pick([
          'add "unclosed',
          "add --unknown ",
          "add --help ",
          "move -h ",
          'add "" ',
          'add "   " ',
          "boguscmd ",
          "--project --",
        ] as const),
      }),
      async ({ spaceWord, dashWord, quoteWord, projectTyped, malformed }) => {
        const host = createHostHarness();
        const cwd = makeTempDir();
        writeConfig(projectTyped ? getProjectConfigPath(cwd) : getGlobalConfigPath(cwd), {
          activePreset: "default",
          presets: {
            default: [{ main: "openai/gpt-6", subagents: { [spaceWord]: "openai/mini", [quoteWord]: "openai/q" } }],
            [dashWord]: [],
          },
        });
        host.emitSessionStart({
          cwd,
          models: {
            current: () => ({ provider: "openai", id: "gpt-6" }),
            resolve: () => true,
            list: () => [{ provider: "openai", id: "gpt-6" }],
          },
        });
        const complete = host.command().getArgumentCompletions!;
        expect(complete(malformed)).toBeNull();

        const pfx = projectTyped ? "--project " : "";
        const presetItems = complete(`${pfx}preset use `);
        expect(presetItems?.some((i) => i.label === dashWord)).toBe(true);
        for (const item of presetItems ?? []) {
          const projectCount = (item.value.match(/(^|\s)--project(\s|$)/g) ?? []).length;
          expect(projectCount).toBe(projectTyped ? 1 : 0);
        }

        const setItems = complete(`${pfx}set openai/gpt-6 `);
        const spacedItem = setItems?.find((i) => i.label === spaceWord);
        expect(spacedItem?.value).toContain(`"${spaceWord}"`);
        expect(setItems?.some((i) => i.label === quoteWord)).toBe(false);
      },
    );
  });

  test("P18 (9638cbb): toModelRef picks first non-blank id and provider across fallback fields", () => {
    const vals = [undefined, "", "   ", "  openai  ", "gpt-6"];
    forall(
      "to-model-ref-fallbacks",
      100,
      (rng) => ({
        id: rng.pick(vals),
        modelId: rng.pick(vals),
        model: rng.pick(vals),
        provider: rng.pick(vals),
        providerId: rng.pick(vals),
      }),
      (obj) => {
        const expectedId = [obj.id, obj.modelId, obj.model]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)
          ?.trim();
        const expectedProv =
          [obj.provider, obj.providerId]
            .find((v): v is string => typeof v === "string" && v.trim().length > 0)
            ?.trim() ?? "";
        const actual = toModelRef(obj);
        if (expectedId === undefined) expect(actual).toBeUndefined();
        else expect(actual).toEqual({ provider: expectedProv, id: expectedId });
      },
    );
  });

  test("P19 (91c53eb): doctor uses intended provider and current provider when bare-id matched", async () => {
    const providers = ["openai", "anthropic", "google"];
    await forallAsync(
      "doctor-intended-provider",
      20,
      (rng) => ({
        intended: rng.pick(providers),
        currentProv: rng.pick(providers),
        bareMatchId: rng.bool(),
        isGlob: rng.bool(),
      }),
      async ({ intended, currentProv, bareMatchId, isGlob }) => {
        const host = createHostHarness({ tools: [NICOBAILON_SCHEMA] });
        const cwd = makeTempDir();
        const main = isGlob ? `${intended.toUpperCase()}/*` : `${intended.toUpperCase()}/gpt-6`;
        writeConfig(getGlobalConfigPath(cwd), {
          profiles: [{ main, subagents: { scout: "gpt-x" } }],
        });
        const currentId = bareMatchId ? `${intended}/gpt-6` : "unrelated";
        const ctx = {
          cwd,
          model: { provider: currentProv, id: currentId },
          modelRegistry: {
            getAvailable: () => [
              { provider: "openai", id: "gpt-x" },
              { provider: "anthropic", id: "gpt-x" },
            ],
          },
        };
        const res = await host.runCommand("doctor", ctx);
        const msg = res[0]?.message ?? "";
        const intendedOk = intended === "openai" || intended === "anthropic";
        const currentMatchesBare = bareMatchId && currentProv !== intended;
        const currentOk = !currentMatchesBare || currentProv === "openai" || currentProv === "anthropic";
        const shouldPass = intendedOk && currentOk;
        expect(msg.includes("is not accepted by any installed plugin")).toBe(!shouldPass);
      },
    );
  });

  test("P20 (findProfile): first-match-wins, glob crosses /, metachars escaped, case-insensitive", () => {
    const mainPool = [
      "openai/gpt-6.1+preview",
      "OpenAI/GPT-*",
      "anthropic/claude-*",
      "gpt-6",
      "meta-llama/Llama-3",
      "*",
    ];
    const refPool: Array<CurrentModelRef | undefined> = [
      undefined,
      { provider: "OpenAI", id: "gpt-6.1+preview" },
      { provider: "OpenAI", id: "gpt-6X1+preview" },
      { provider: "openai", id: "gpt-6/sub" },
      { provider: "anthropic", id: "claude-opus/4" },
      { provider: "azure", id: "gpt-6" },
      { provider: "together", id: "meta-llama/Llama-3" },
    ];
    forall(
      "find-profile-oracle",
      150,
      (rng) => ({
        profiles: rng.array(
          () => ({ main: rng.pick(mainPool), subagents: `sub/${rng.string(SAFE_ALPHA, 2, 5)}` }),
          0,
          6,
        ) as Profile[],
        ref: rng.pick(refPool),
      }),
      ({ profiles, ref }) => {
        const refMatch = (profile: Profile, model: CurrentModelRef | undefined): boolean => {
          if (!model || !model.id) return false;
          const full = model.provider ? `${model.provider}/${model.id}`.toLowerCase() : model.id.toLowerCase();
          const bare = model.id.toLowerCase();
          const pat = profile.main.toLowerCase();
          if (!pat.includes("*")) return pat === full || pat === bare;
          const re = new RegExp(`^${pat.replace(/\*+|[.+?^${}()|[\]\\]/g, (m) => (m[0] === "*" ? ".*" : `\\${m}`))}$`);
          return re.test(full) || (full !== bare && re.test(bare));
        };
        const expected = profiles.find((p) => refMatch(p, ref));
        expect(findProfile({ profiles }, ref)).toBe(expected);
      },
    );
  });

  test("P21 (ProfileIndex): indexed cached profiles match linear findProfile across glob buckets and all limits", () => {
    const mainPool = [
      "openai/gpt-6",
      "OpenAI/GPT-6",
      "gpt-6",
      "*",
      "*-mini",
      "*/gpt-6",
      "openai/gpt-*",
      "open*/gpt-*",
      "gpt-*",
      "meta-llama/*",
      "/gpt-*",
      "together/meta-llama/*",
    ];
    const refPool: Array<CurrentModelRef | undefined> = [
      undefined,
      { provider: "", id: "" },
      { provider: "", id: "gpt-6" },
      { provider: "", id: "gpt-6-mini" },
      { provider: "OpenAI", id: "gpt-6" },
      { provider: "openai", id: "gpt-6-mini" },
      { provider: "openai", id: "other" },
      { provider: "", id: "meta-llama/Llama-3" },
      { provider: "together", id: "meta-llama/Llama-3" },
      { provider: "", id: "/gpt-x" },
    ];
    forall(
      "profile-index-equivalence",
      60,
      (rng) => ({
        profiles: rng.array(
          () => ({ main: rng.pick(mainPool), subagents: `sub/${rng.string(SAFE_ALPHA, 2, 5)}` }),
          1,
          20,
        ) as Profile[],
        ref: rng.pick(refPool),
      }),
      ({ profiles, ref }) => {
        const cfgPath = getGlobalConfigPath(makeTempDir());
        writeConfig(cfgPath, { profiles });
        const cached = projectActiveProfiles(readLayer(cfgPath).config).profiles;
        const unindexed = [...cached];
        for (let limit = 0; limit <= cached.length; limit += 1) {
          const fast = findProfile({ profiles: cached }, ref, limit);
          const slow = findProfile({ profiles: unindexed }, ref, limit);
          expect(fast).toEqual(slow);
          expect(fast === undefined ? -1 : cached.indexOf(fast)).toBe(slow === undefined ? -1 : unindexed.indexOf(slow));
        }
      },
    );
  });
});
