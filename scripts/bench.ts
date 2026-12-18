import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface LoadedApi {
  config: typeof import("../config");
  adapters: typeof import("../adapters");
  resolver: typeof import("../resolver");
  hooks: typeof import("../hooks");
  session: typeof import("../session");
  commands: typeof import("../commands");
  completions: typeof import("../completions");
}

interface RunSample {
  usPerOp: number;
  work: number;
  errors: number;
  digest: string;
}

interface Scenario {
  name: string;
  run: (api: LoadedApi) => Promise<RunSample> | RunSample;
}

async function loadApi(rootDir: string): Promise<LoadedApi> {
  const load = async <T>(file: string): Promise<T> =>
    (await import(pathToFileURL(path.join(rootDir, file)).href)) as T;
  const [config, adapters, resolver, hooks, session, commands, completions] = await Promise.all([
    load<typeof import("../config")>("config.ts"),
    load<typeof import("../adapters")>("adapters.ts"),
    load<typeof import("../resolver")>("resolver.ts"),
    load<typeof import("../hooks")>("hooks.ts"),
    load<typeof import("../session")>("session.ts"),
    load<typeof import("../commands")>("commands.ts"),
    load<typeof import("../completions")>("completions.ts"),
  ]);
  return { config, adapters, resolver, hooks, session, commands, completions };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function buildModels(count: number): Array<{ provider: string; id: string }> {
  const providers = [
    "openai",
    "anthropic",
    "google",
    "openrouter",
    "together",
    "groq",
    "bedrock",
    "vertex",
    "azure",
    "mistral",
  ];
  const models: Array<{ provider: string; id: string }> = [];
  for (let i = 0; i < count; i += 1) {
    models.push({ provider: providers[i % providers.length]!, id: `model-${i}-v${i % 10}` });
  }
  models.push({ provider: "openai", id: "gpt-6" });
  models.push({ provider: "openai", id: "gpt-6-mini" });
  models.push({ provider: "openai", id: "gpt-x" });
  models.push({ provider: "anthropic", id: "gpt-x" });
  models.push({ provider: "together", id: "meta-llama/Llama-3.3-70B-Instruct" });
  return models;
}

function buildProfiles(total: number, exactTarget = true) {
  const half = Math.floor((total - 2) / 2);
  const profiles = [];
  for (let i = 0; i < half; i += 1) {
    profiles.push({
      main: `provider-${i}/exact-model-${i}`,
      subagents: {
        "*": "openai/gpt-6-mini",
        explore: "openai/gpt-6-mini",
        review: "gpt-x",
      },
    });
  }
  for (let i = 0; i < total - 2 - half; i += 1) {
    profiles.push({
      main: `provider-${i}/family-*`,
      subagents: { "*": "openai/gpt-6-mini", explore: "openai/gpt-6-mini" },
    });
  }
  if (exactTarget) {
    profiles.push({
      main: "openai/gpt-6",
      subagents: {
        "*": "openai/gpt-6-mini",
        explore: "gpt-x",
        review: "together/meta-llama/Llama-3.3-70B-Instruct",
      },
    });
  } else {
    profiles.push({ main: "openai/other-model", subagents: "openai/gpt-6-mini" });
  }
  profiles.push({ main: "*", subagents: "openai/gpt-6-mini" });
  return profiles;
}

function createScenarios(dir: string): Scenario[] {
  const models505 = buildModels(500);
  const models1005 = buildModels(1000);
  const profiles100 = buildProfiles(100);
  const profiles500 = buildProfiles(500);

  const cfg100 = path.join(dir, "sync-100.json");
  const cfg500 = path.join(dir, "sync-500.json");
  const cfgDoctor = path.join(dir, "sync-doctor.json");

  const nicobailonTool = {
    name: "subagent",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string" },
        task: { type: "string" },
        workflow: { anyOf: [{ type: "boolean" }, { type: "string" }] },
        action: { type: "string" },
        options: { type: "object", properties: { model: { type: "string" } } },
        model: { type: "string" },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              agent: { type: "string" },
              task: { type: "string" },
              model: { type: "string" },
            },
          },
        },
      },
    },
  };
  const edxethTool = {
    name: "subagent",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        task: { type: "string" },
        title: { type: "string" },
        children: {
          type: "array",
          items: {
            type: "object",
            properties: { agent: { type: "string" }, model: { type: "string" } },
          },
        },
        model: { type: "string" },
        thinking: { type: "string" },
      },
    },
  };
  const tools = [
    { name: "read", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
    nicobailonTool,
  ];
  const piHost = { getAllTools: () => tools };
  const upstreamCtx = {
    cwd: dir,
    model: { provider: "openai", id: "gpt-6" },
    modelRegistry: { getAvailable: () => models505 },
  };
  const upstreamCtx1005 = {
    cwd: dir,
    model: { provider: "openai", id: "gpt-6" },
    modelRegistry: { getAvailable: () => models1005 },
  };
  const ompCtx = {
    cwd: dir,
    models: {
      current: () => ({ provider: "openai", id: "gpt-6" }),
      resolve: (s: string) => models505.some((m) => `${m.provider}/${m.id}` === s || m.id === s),
      list: () => models505,
    },
  };

  let initialized = false;
  function ensureFiles(api: LoadedApi): void {
    if (initialized) return;
    api.config.writeConfig(cfg100, {
      activePreset: "daily",
      presets: {
        daily: profiles100,
        alt: profiles100.slice(0, 50),
        work: profiles100.slice(25, 75),
      },
    });
    api.config.writeConfig(cfg500, {
      activePreset: "daily",
      presets: { daily: profiles500 },
    });
    api.config.writeConfig(cfgDoctor, {
      activePreset: "daily",
      presets: {
        daily: profiles100.slice(0, -1),
        alt: profiles100.slice(0, 50),
        work: profiles100.slice(25, 75),
      },
    });
    initialized = true;
  }

  return [
    {
      name: "1. findProfile (100p, late exact hit)",
      run(api) {
        ensureFiles(api);
        const eff = api.config.projectActiveProfiles(api.config.readLayer(cfg100).config);
        const ref = { provider: "openai", id: "gpt-6" };
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 200; i += 1) {
          const hit = api.config.findProfile(eff, ref);
          if (hit?.main !== "openai/gpt-6") errors += 1;
        }
        const t0 = performance.now();
        for (let i = 0; i < 50_000; i += 1) {
          const hit = api.config.findProfile(eff, ref);
          if (hit?.main === "openai/gpt-6") work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 50_000, work, errors, digest: `hit=${work}` };
      },
    },
    {
      name: "2. findProfile (100p, miss -> *)",
      run(api) {
        ensureFiles(api);
        const eff = api.config.projectActiveProfiles(api.config.readLayer(cfg100).config);
        const ref = { provider: "unknown", id: "x" };
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 200; i += 1) api.config.findProfile(eff, ref);
        const t0 = performance.now();
        for (let i = 0; i < 50_000; i += 1) {
          const hit = api.config.findProfile(eff, ref);
          if (hit?.main === "*") work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 50_000, work, errors, digest: `hit=${work}` };
      },
    },
    {
      name: "3. findProfile (500p, late exact hit)",
      run(api) {
        ensureFiles(api);
        const eff = api.config.projectActiveProfiles(api.config.readLayer(cfg500).config);
        const ref = { provider: "openai", id: "gpt-6" };
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 100; i += 1) api.config.findProfile(eff, ref);
        const t0 = performance.now();
        for (let i = 0; i < 20_000; i += 1) {
          const hit = api.config.findProfile(eff, ref);
          if (hit?.main === "openai/gpt-6") work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 20_000, work, errors, digest: `hit=${work}` };
      },
    },
    {
      name: "4. selectAdapter (schema, nicobailon)",
      run(api) {
        const input = { agent: "explore", task: "do x" };
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 200; i += 1) api.adapters.selectAdapter("subagent", input, tools);
        const t0 = performance.now();
        for (let i = 0; i < 20_000; i += 1) {
          const sel = api.adapters.selectAdapter("subagent", input, tools);
          if (sel.kind === "match" && sel.adapter.id === "nicobailon") work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 20_000, work, errors, digest: `sel=${work}` };
      },
    },
    {
      name: "5. readConfig (cache hit, syscall bound)",
      run(api) {
        ensureFiles(api);
        process.env.PI_MODEL_SYNC_CONFIG = cfg100;
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 100; i += 1) api.config.readConfig(dir);
        const t0 = performance.now();
        for (let i = 0; i < 10_000; i += 1) {
          const eff = api.config.readConfig(dir);
          if (eff.profiles.length === 100) work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 10_000, work, errors, digest: `rc=${work}` };
      },
    },
    {
      name: "6. handleBeforeSubagentSpawn (100p, omp)",
      run(api) {
        ensureFiles(api);
        process.env.PI_MODEL_SYNC_CONFIG = cfg100;
        const state = api.session.createSessionState();
        const event = { agent: "explore", patterns: ["openai/gpt-6"] };
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 100; i += 1) api.hooks.handleBeforeSubagentSpawn(event, ompCtx, state);
        const t0 = performance.now();
        for (let i = 0; i < 10_000; i += 1) {
          const res = api.hooks.handleBeforeSubagentSpawn(event, ompCtx, state);
          if (res?.model[0] === "gpt-x") work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 10_000, work, errors, digest: `spawn=${work}` };
      },
    },
    {
      name: "7. handleToolCall (non-subagent fast)",
      run(api) {
        const state = api.session.createSessionState();
        const events = [
          { toolName: "read", input: { path: "a" } },
          { toolName: "bash", input: { command: "ls" } },
        ];
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 1000; i += 1) api.hooks.handleToolCall(events[i & 1]!, upstreamCtx, state, piHost);
        const t0 = performance.now();
        for (let i = 0; i < 1_000_000; i += 1) {
          const ev = events[i & 1]!;
          api.hooks.handleToolCall(ev, upstreamCtx, state, piHost);
          if (ev.input.path !== undefined || ev.input.command !== undefined) work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 1_000_000, work, errors, digest: `noop=${work},err=${errors}` };
      },
    },
    {
      name: "8. handleToolCall (20-slot, 505m)",
      run(api) {
        ensureFiles(api);
        process.env.PI_MODEL_SYNC_CONFIG = cfg100;
        const state = api.session.createSessionState();
        let work = 0;
        let errors = 0;
        const makeBatch = () =>
          Array.from({ length: 20 }, (_, idx) => ({
            agent: idx % 2 === 0 ? "explore" : "review",
            task: `t${idx}`,
          })) as Array<Record<string, unknown>>;
        for (let i = 0; i < 30; i += 1) {
          api.hooks.handleToolCall({ toolName: "subagent", input: { tasks: makeBatch() } }, upstreamCtx, state, piHost);
        }
        const t0 = performance.now();
        for (let i = 0; i < 500; i += 1) {
          const tasks = makeBatch();
          api.hooks.handleToolCall({ toolName: "subagent", input: { tasks } }, upstreamCtx, state, piHost);
          if (tasks[0]?.model === "gpt-x" && tasks[1]?.model === "together/meta-llama/Llama-3.3-70B-Instruct") {
            work += 1;
          } else {
            errors += 1;
          }
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 500, work, errors, digest: `batch=${work}` };
      },
    },
    {
      name: "9. resolver (100 lookups/snap, 1005m)",
      run(api) {
        const edx = api.adapters.ADAPTERS.find((a) => a.id === "edxeth")!;
        const nico = api.adapters.ADAPTERS.find((a) => a.id === "nicobailon")!;
        const runOnce = () => {
          const snap = api.resolver.createRegistrySnapshot();
          let ok = 0;
          for (let i = 0; i < 100; i += 1) {
            const mIdx = i % 1000;
            const prov = ["openai", "anthropic", "google", "openrouter", "together", "groq", "bedrock", "vertex", "azure", "mistral"][mIdx % 10]!;
            const sel = `${prov}/model-${mIdx}-v${mIdx % 10}`;
            if (api.resolver.piSelectorResolvable(sel, upstreamCtx1005.modelRegistry, snap)) ok += 1;
            if (api.resolver.adapterAcceptsSelector(upstreamCtx1005, sel, edx, snap)) ok += 1;
            if (
              api.resolver.adapterAcceptsSelector(upstreamCtx1005, "gpt-x", nico, snap, {
                provider: "openai",
                id: "gpt-6",
              })
            ) {
              ok += 1;
            }
          }
          return ok;
        };
        for (let i = 0; i < 20; i += 1) runOnce();
        let work = 0;
        let errors = 0;
        const t0 = performance.now();
        for (let i = 0; i < 200; i += 1) {
          const ok = runOnce();
          if (ok === 300) work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 200, work, errors, digest: `ok=${work}` };
      },
    },
    {
      name: "10. cmdDoctor (3 presets x 50-100p, 505m)",
      async run(api) {
        ensureFiles(api);
        process.env.PI_MODEL_SYNC_CONFIG = cfgDoctor;
        const state = api.session.createSessionState();
        const docHost = { state, pi: { getAllTools: () => [edxethTool] } };
        let lastMsg = "";
        const docCtx = {
          ...upstreamCtx,
          ui: {
            notify(message: string) {
              lastMsg = message;
            },
          },
        };
        for (let i = 0; i < 3; i += 1) await api.commands.commandHandler("doctor", docCtx, docHost);
        let work = 0;
        let errors = 0;
        const t0 = performance.now();
        for (let i = 0; i < 25; i += 1) {
          lastMsg = "";
          await api.commands.commandHandler("doctor", docCtx, docHost);
          if (lastMsg.includes("pi-model-sync doctor") && lastMsg.includes("3 presets")) work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        const hash = createHash("sha256").update(lastMsg).digest("hex").slice(0, 16);
        return {
          usPerOp: (dt * 1000) / 25,
          work,
          errors,
          digest: `doc=${work},hash=${hash}`,
        };
      },
    },
    {
      name: "11. completions (add prefix, 505 models)",
      run(api) {
        ensureFiles(api);
        process.env.PI_MODEL_SYNC_CONFIG = cfg100;
        const state = api.session.createSessionState();
        api.session.refreshSessionCache(
          {
            cwd: dir,
            models: {
              current: () => ({ provider: "openai", id: "gpt-6" }),
              resolve: () => true,
              list: () => models505,
            },
          },
          state,
        );
        let work = 0;
        let errors = 0;
        for (let i = 0; i < 100; i += 1) api.completions.modelSyncArgumentCompletions("add openai/g", state);
        const t0 = performance.now();
        for (let i = 0; i < 10_000; i += 1) {
          const items = api.completions.modelSyncArgumentCompletions("add openai/g", state);
          if (items && items.length > 0 && items.some((x) => x.label === "openai/gpt-6")) work += 1;
          else errors += 1;
        }
        const dt = performance.now() - t0;
        return { usPerOp: (dt * 1000) / 10_000, work, errors, digest: `comp=${work}` };
      },
    },
  ];
}

function parseArgs(argv: string[]): { compareDir?: string; runs: number } {
  let compareDir: string | undefined;
  let runs = 7;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--compare") {
      compareDir = path.resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--runs") {
      runs = Math.max(1, Number.parseInt(argv[i + 1] ?? "7", 10) || 7);
      i += 1;
    }
  }
  return { ...(compareDir ? { compareDir } : {}), runs };
}

function envHeader(): void {
  let up = "";
  try {
    up = execFileSync("uptime", { encoding: "utf8" }).trim();
  } catch {
    up = `loadavg=${loadavg().map((n) => n.toFixed(2)).join(",")}`;
  }
  console.log(`System: ${cpus().length} cores | ${up}`);
}

const { compareDir, runs } = parseArgs(process.argv.slice(2));
const savedConfig = process.env.PI_MODEL_SYNC_CONFIG;
const dir = mkdtempSync(path.join(tmpdir(), "pms-bench-"));

try {
  envHeader();
  const scenarios = createScenarios(dir);
  const currentApi = await loadApi(process.cwd());

  if (!compareDir) {
    console.log(`Standalone benchmark (${runs} runs/scenario, values in us/op):`);
    console.log("Scenario                                 |   Median |      Min |      Max | Work/Err");
    console.log("-----------------------------------------+----------+----------+----------+---------");
    for (const scenario of scenarios) {
      const times: number[] = [];
      let totalWork = 0;
      let totalErrors = 0;
      for (let r = 0; r < runs; r += 1) {
        const res = await scenario.run(currentApi);
        times.push(res.usPerOp);
        totalWork += res.work;
        totalErrors += res.errors;
      }
      const med = median(times);
      const min = Math.min(...times);
      const max = Math.max(...times);
      console.log(
        `${scenario.name.padEnd(40)} | ${med.toFixed(3).padStart(8)} | ${min.toFixed(3).padStart(8)} | ${max.toFixed(3).padStart(8)} | ${totalWork}/${totalErrors}`,
      );
      if (totalErrors > 0) process.exitCode = 1;
    }
  } else {
    const baselineApi = await loadApi(compareDir);
    console.log(`Interleaved A/B benchmark (${runs} runs/side, A=${compareDir}, B=${process.cwd()}, us/op):`);
    console.log("Scenario                                 |  Base Med (Min..Max)         |   New Med (Min..Max)         | Speedup | Err | Status");
    console.log("-----------------------------------------+------------------------------+------------------------------+---------+-----+-------");
    for (const scenario of scenarios) {
      await scenario.run(baselineApi);
      await scenario.run(currentApi);
      const baseTimes: number[] = [];
      const newTimes: number[] = [];
      let digestMismatch = false;
      let errors = 0;
      for (let r = 0; r < runs; r += 1) {
        const a = r % 2 === 0 ? await scenario.run(baselineApi) : undefined;
        const b = await scenario.run(currentApi);
        const a2 = a ?? (await scenario.run(baselineApi));
        baseTimes.push(a2.usPerOp);
        newTimes.push(b.usPerOp);
        if (a2.digest !== b.digest) digestMismatch = true;
        errors += a2.errors + b.errors;
      }
      const bMed = median(baseTimes);
      const nMed = median(newTimes);
      const bMin = Math.min(...baseTimes);
      const bMax = Math.max(...baseTimes);
      const nMin = Math.min(...newTimes);
      const nMax = Math.max(...newTimes);
      const speedup = bMed / nMed;
      const spreadA = bMax - bMin;
      const spreadB = nMax - nMin;
      const clear = Math.abs(bMed - nMed) > Math.max(spreadA, spreadB) * 0.5;
      const mismatch = digestMismatch ? "MISMATCH" : "";
      const status = mismatch || (errors > 0 ? "ERR" : speedup >= 1.05 && clear ? "faster" : speedup <= 0.95 && clear ? "SLOWER" : "noise");
      const fmt = (n: number) => (n < 1 ? n.toFixed(3) : n.toFixed(2));
      const fmtRange = (med: number, mn: number, mx: number) =>
        `${fmt(med).padStart(7)} (${fmt(mn)}..${fmt(mx)})`.padEnd(28);
      console.log(
        `${scenario.name.padEnd(40)} | ${fmtRange(bMed, bMin, bMax)} | ${fmtRange(nMed, nMin, nMax)} | ${speedup.toFixed(2).padStart(6)}x | ${String(errors).padStart(3)} | ${status}`,
      );
      if (errors > 0 || mismatch) process.exitCode = 1;
    }
  }
} finally {
  if (savedConfig === undefined) delete process.env.PI_MODEL_SYNC_CONFIG;
  else process.env.PI_MODEL_SYNC_CONFIG = savedConfig;
  rmSync(dir, { recursive: true, force: true });
}
