import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectActiveProfiles, readConfig, readLayer, resolveActiveLayer, writeConfig } from "../config";
import { createHostHarness } from "./harness";
import { forall } from "./pbt";

const tempRoots: string[] = [];
const readonlyDirs: string[] = [];
const savedEnv = {
  PI_MODEL_SYNC_CONFIG: process.env.PI_MODEL_SYNC_CONFIG,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};

function makeTempDir(prefix = "pi-model-sync-posix-"): string {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  tempRoots.push(dir);
  return dir;
}

beforeEach(() => {
  const isolatedAgent = makeTempDir("isolated-agent-");
  delete process.env.PI_MODEL_SYNC_CONFIG;
  process.env.PI_CODING_AGENT_DIR = path.join(isolatedAgent, "agent");
});

afterEach(() => {
  for (const dir of readonlyDirs.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {}
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("POSIX filesystem invariants", () => {
  test("directory at config path is ignored as non-file", () => {
    const cwd = makeTempDir("cwd-");
    const dirAtProjectConfig = path.join(cwd, ".omp", "pi-model-sync.json");
    mkdirSync(dirAtProjectConfig, { recursive: true });
    expect(resolveActiveLayer(cwd).layer).toBe("global");
    expect(readLayer(dirAtProjectConfig).exists).toBe(false);
    expect(readConfig(cwd).profiles).toEqual([]);
  });

  test("an unstatable project layer fails closed instead of falling back to global", async () => {
    if (process.getuid?.() === 0) return;
    const cwd = makeTempDir("cwd-");
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "pi-model-sync.json"),
      JSON.stringify({ profiles: [{ main: "*", subagents: "openai/global" }] }),
    );
    mkdirSync(path.join(cwd, ".omp"));
    writeFileSync(
      path.join(cwd, ".omp", "pi-model-sync.json"),
      JSON.stringify({ profiles: [{ main: "*", subagents: "openai/project" }] }),
    );
    chmodSync(path.join(cwd, ".omp"), 0o000);
    readonlyDirs.push(path.join(cwd, ".omp"));

    expect(resolveActiveLayer(cwd).layer).toBe("project");
    expect(readConfig(cwd).profiles).toHaveLength(0);
    expect(readConfig(cwd).warning).toContain("Could not inspect config file");
    const unstatableRead = readLayer(path.join(cwd, ".omp", "pi-model-sync.json"));
    expect(unstatableRead.exists).toBe(true);
    expect(unstatableRead.error).toContain("Could not inspect config file");

    const host = createHostHarness();
    const listed = await host.runCommand("list", { cwd });
    expect(listed[0]?.message).toContain("Could not inspect config file");
    expect(listed[0]?.message).toContain("(inactive) global layer");
    const doctor = await host.runCommand("doctor", { cwd });
    expect(doctor[0]?.level).toBe("warning");
    expect(doctor[0]?.message).toContain("[project] Could not inspect config file");

    chmodSync(path.join(cwd, ".omp"), 0o755);
    expect(readConfig(cwd).profiles[0]?.subagents).toBe("openai/project");
  });

  test("an unreadable config file fails closed and recovers without stat drift once readable", () => {
    if (process.getuid?.() === 0) return;
    const dir = makeTempDir("unreadable-");
    const target = path.join(dir, "pi-model-sync.json");
    writeFileSync(target, JSON.stringify({ profiles: [{ main: "*", subagents: "openai/mini" }] }));
    chmodSync(target, 0o000);
    readonlyDirs.push(target);

    const unreadable = readLayer(target);
    expect(unreadable.exists).toBe(true);
    expect(unreadable.error).toContain("Could not read config file");

    chmodSync(target, 0o644);
    const recovered = readLayer(target);
    expect(recovered.error).toBeNull();
    expect(projectActiveProfiles(recovered.config).profiles[0]?.subagents).toBe("openai/mini");
  });

  test("writeConfig refuses a symlink chain it cannot resolve", () => {
    const dir = makeTempDir("loop-");
    const a = path.join(dir, "a.json");
    const b = path.join(dir, "b.json");
    symlinkSync(b, a);
    symlinkSync(a, b);
    expect(() => writeConfig(a, { profiles: [] })).toThrow(/cannot resolve/);
    expect(lstatSync(a).isSymbolicLink()).toBe(true);

    const deep = makeTempDir("deep-");
    const head = path.join(deep, "head.json");
    let current = head;
    for (let index = 0; index < 10; index += 1) {
      const next = path.join(deep, `step-${index}.json`);
      symlinkSync(next, current);
      current = next;
    }
    expect(() => writeConfig(head, { profiles: [] })).toThrow(/cannot resolve/);
  });

  test("a rewrite through a symlink refreshes both cache entries", () => {
    const dir = makeTempDir("cache-link-");
    const real = path.join(dir, "real.json");
    const link = path.join(dir, "link.json");
    writeConfig(real, { profiles: [{ main: "a", subagents: "x" }] });
    symlinkSync(real, link);
    expect(readLayer(link).exists).toBe(true);

    writeConfig(link, { profiles: [{ main: "a", subagents: "y" }] });
    expect(projectActiveProfiles(readLayer(link).config).profiles[0]?.subagents).toBe("y");
    expect(projectActiveProfiles(readLayer(real).config).profiles[0]?.subagents).toBe("y");
  });

  test("writeConfig cleans up temporary file when target directory is read-only", () => {
    if (process.getuid?.() === 0) return;
    const dir = makeTempDir("ro-");
    const target = path.join(dir, "pi-model-sync.json");
    chmodSync(dir, 0o555);
    readonlyDirs.push(dir);

    expect(() => writeConfig(target, { profiles: [{ main: "a", subagents: "b" }] })).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("writeConfig follows a symlink instead of replacing it", () => {
    const dir = makeTempDir("symlink-");
    const real = path.join(dir, "real.json");
    const link = path.join(dir, "link.json");
    writeConfig(real, { profiles: [] });
    symlinkSync(real, link);
    writeConfig(link, { profiles: [{ main: "*", subagents: "openai/mini" }] });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(projectActiveProfiles(readLayer(real).config).profiles).toHaveLength(1);
  });

  test("P15 (1b3b40a): symlink chains resolve iff depth <= 8 without replacing head link", () => {
    forall(
      "symlink-chain-depth",
      20,
      (rng) => ({ depth: rng.int(1, 11), sub: `openai/m-${rng.int(1, 999)}` }),
      ({ depth, sub }) => {
        const dir = makeTempDir("chain-");
        const head = path.join(dir, "head.json");
        let cur = head;
        for (let i = 0; i < depth; i += 1) {
          const next = path.join(dir, `hop-${i}.json`);
          symlinkSync(next, cur);
          cur = next;
        }
        writeFileSync(cur, JSON.stringify({ profiles: [] }));
        if (depth <= 8) {
          writeConfig(head, { profiles: [{ main: "*", subagents: sub }] });
          expect(lstatSync(head).isSymbolicLink()).toBe(true);
          expect(projectActiveProfiles(readLayer(head).config).profiles[0]?.subagents).toBe(sub);
          expect(projectActiveProfiles(readLayer(cur).config).profiles[0]?.subagents).toBe(sub);
        } else {
          expect(() => writeConfig(head, { profiles: [{ main: "*", subagents: sub }] })).toThrow(/cannot resolve/);
          expect(lstatSync(head).isSymbolicLink()).toBe(true);
          expect(projectActiveProfiles(readLayer(cur).config).profiles).toEqual([]);
        }
      },
    );
  });
});
