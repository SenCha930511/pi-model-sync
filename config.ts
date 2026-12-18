import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

export type SubagentMap = Record<string, string>;
export type AgentMatch = "exact" | "case-insensitive";

export interface Profile {
  main: string;
  subagents: string | SubagentMap;
  agentMatch?: AgentMatch;
}

export type PresetMap = Record<string, Profile[]>;
export type ModelSyncConfig = { profiles: Profile[] } | { activePreset?: string; presets: PresetMap };
export interface EffectiveConfig { activePreset?: string; profiles: Profile[]; warning?: string }
export interface CurrentModelRef { provider: string; id: string }
export interface LayerRead { config: ModelSyncConfig; error: string | null; exists: boolean; warnings: string[] }
export interface SessionSelection { preset?: string; paused?: boolean }

interface FileStat { mtimeMs: number; ctimeMs: number; size: number; ino: number }
interface CachedLayer extends FileStat { config: ModelSyncConfig; error: string | null; warnings: string[] }

function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") || path.startsWith("~\\") ? resolve(homedir(), path.slice(2)) : path;
}

function missingErrorCode(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function statFile(path: string): FileStat | undefined {
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (missingErrorCode(error)) return undefined;
    throw error;
  }
  if (!stat || !stat.isFile()) return undefined;
  return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino };
}

// Stat errors other than missing-path count as present (fail closed) so routing never falls back.
function probeDualHost(ompPath: string, piPath: string): { path: string; stat: FileStat | undefined; exists: boolean } {
  for (const candidate of [ompPath, piPath]) {
    try {
      const stat = statFile(candidate);
      if (stat !== undefined) return { path: candidate, stat, exists: true };
    } catch {
      return { path: candidate, stat: undefined, exists: true };
    }
  }
  return { path: ompPath, stat: undefined, exists: false };
}

function resolveProjectLayer(cwd: string): { path: string; stat: FileStat | undefined; exists: boolean } {
  return probeDualHost(resolve(cwd, ".omp", "pi-model-sync.json"), resolve(cwd, ".pi", "pi-model-sync.json"));
}

let defaultGlobalPathsCache: { home: string; ompGlobal: string; piGlobal: string } | null = null;
function resolveGlobalLayer(cwd?: string): { path: string; stat: FileStat | null | undefined } {
  const override = process.env.PI_MODEL_SYNC_CONFIG?.trim();
  if (override) {
    const expanded = expandHomePath(override);
    return { path: isAbsolute(expanded) ? expanded : resolve(cwd ?? process.cwd(), expanded), stat: undefined };
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (agentDir) {
    return { path: resolve(cwd ?? process.cwd(), expandHomePath(agentDir), "pi-model-sync.json"), stat: undefined };
  }
  const home = homedir();
  if (!defaultGlobalPathsCache || defaultGlobalPathsCache.home !== home) {
    defaultGlobalPathsCache = {
      home,
      ompGlobal: resolve(home, ".omp", "agent", "pi-model-sync.json"),
      piGlobal: resolve(home, ".pi", "agent", "pi-model-sync.json"),
    };
  }
  const probed = probeDualHost(defaultGlobalPathsCache.ompGlobal, defaultGlobalPathsCache.piGlobal);
  return { path: probed.path, stat: probed.exists ? probed.stat : null };
}

export function getGlobalConfigPath(cwd?: string): string {
  return resolveGlobalLayer(cwd).path;
}

export function getProjectConfigPath(cwd: string): string {
  return resolveProjectLayer(cwd).path;
}

export function resolveActiveLayer(cwd: string): { path: string; layer: "project" | "global" } {
  const project = resolveProjectLayer(cwd);
  return project.exists ? { path: project.path, layer: "project" } : { path: resolveGlobalLayer(cwd).path, layer: "global" };
}

const layerCache = new Map<string, CachedLayer>();
const EMPTY_CONFIG: ModelSyncConfig = { profiles: [] };
const INVALID_CONFIG: ModelSyncConfig = { presets: Object.create(null) as PresetMap };

export function readLayer(path: string): LayerRead {
  let stat: FileStat | undefined;
  try {
    stat = statFile(path);
  } catch (err) {
    layerCache.delete(path);
    const msg = err instanceof Error ? err.message : String(err);
    return { config: INVALID_CONFIG, error: `Could not inspect config file (${path}): ${msg}`, exists: true, warnings: [] };
  }
  return readLayerWithStat(path, stat ?? null);
}

function readLayerWithStat(path: string, stat: FileStat | null): LayerRead {
  if (stat === null) {
    layerCache.delete(path);
    return { config: EMPTY_CONFIG, error: null, exists: false, warnings: [] };
  }
  const cached = layerCache.get(path);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    layerCache.delete(path);
    layerCache.set(path, cached);
    return { config: cached.config, error: cached.error, exists: true, warnings: cached.warnings };
  }
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch (err) {
    layerCache.delete(path);
    const msg = err instanceof Error ? err.message : String(err);
    return { config: INVALID_CONFIG, error: `Could not read config file (${path}): ${msg}`, exists: true, warnings: [] };
  }
  let config: ModelSyncConfig = INVALID_CONFIG;
  let error: string | null = null;
  let warnings: string[] = [];
  try {
    const parsed = parseConfig(JSON.parse(rawText) as unknown);
    config = parsed.config;
    warnings = parsed.warnings;
    error = parsed.error ? `Invalid config file (${path}): ${parsed.error}` : null;
  } catch (err) {
    error = `Could not parse config file (${path}): ${err instanceof Error ? err.message : String(err)}`;
  }
  layerCache.delete(path);
  if (layerCache.size >= 64) {
    const oldest = layerCache.keys().next().value;
    if (oldest !== undefined) layerCache.delete(oldest);
  }
  layerCache.set(path, { ...stat, config, error, warnings });
  return { config, error, exists: true, warnings };
}

export function readConfig(cwd: string, selection?: SessionSelection): EffectiveConfig {
  try {
    const project = resolveProjectLayer(cwd);
    const target = project.exists ? { path: project.path, stat: project.stat } : resolveGlobalLayer(cwd);
    const layer = target.stat !== undefined ? readLayerWithStat(target.path, target.stat) : readLayer(target.path);
    return layer.error ? { profiles: [], warning: layer.error } : projectActiveProfiles(layer.config, selection);
  } catch {
    return { profiles: [] };
  }
}

// Follow symlinks so atomic rename updates the target; refuse loops/chains deeper than 8 links.
function resolveWriteTarget(path: string): string {
  let current = path;
  for (let depth = 0; ; depth += 1) {
    let isLink = false;
    let link = "";
    try {
      isLink = lstatSync(current).isSymbolicLink();
      if (isLink) link = readlinkSync(current);
    } catch (error) {
      if (missingErrorCode(error)) return current;
      throw error;
    }
    if (!isLink) return current;
    if (depth >= 8) throw new Error(`cannot resolve symlink chain for ${path}`);
    current = isAbsolute(link) ? link : resolve(dirname(current), link);
  }
}

export function writeConfig(path: string, config: ModelSyncConfig): void {
  const parsed = parseConfig(config);
  if (parsed.error) throw new Error(`Refusing to write an invalid config: ${parsed.error}`);
  const destination = resolveWriteTarget(path);
  mkdirSync(dirname(destination), { recursive: true });
  const tmp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(parsed.config, null, 2)}\n`, "utf8");
    renameSync(tmp, destination);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
  layerCache.delete(path);
  if (destination !== path) layerCache.delete(destination);
}

const globCache = new Map<string, RegExp>();

function globToRegExp(pattern: string): RegExp {
  let re = globCache.get(pattern);
  if (!re) {
    if (globCache.size >= 256) globCache.clear();
    re = new RegExp(`^${pattern.replace(/\*+|[.+?^${}()|[\]\\]/g, (m) => (m[0] === "*" ? ".*" : `\\${m}`))}$`);
    globCache.set(pattern, re);
  }
  return re;
}

function globsOverlap(left: string, right: string): boolean {
  const width = right.length + 1;
  const seen = new Set<number>();
  const stack: Array<[number, number]> = [[0, 0]];
  while (stack.length > 0) {
    const [i, j] = stack.pop()!;
    const key = i * width + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === left.length && j === right.length) return true;
    if (i < left.length && left[i] === "*") stack.push([i + 1, j]);
    if (j < right.length && right[j] === "*") stack.push([i, j + 1]);
    if (i === left.length || j === right.length) continue;
    const a = left[i]!;
    const b = right[j]!;
    if (a === "*" && b !== "*") stack.push([i, j + 1]);
    else if (b === "*" && a !== "*") stack.push([i + 1, j]);
    else if (a === b && a !== "*") stack.push([i + 1, j + 1]);
  }
  return false;
}

export interface ProfileMainPattern {
  lower: string;
  star: number;
  prefix: string;
}

export function profileMainPattern(main: string): ProfileMainPattern {
  const lower = main.toLowerCase();
  const star = lower.indexOf("*");
  return { lower, star, prefix: star < 0 ? lower : lower.slice(0, star) };
}

export function profileMainsOverlap(
  left: string | ProfileMainPattern,
  right: string | ProfileMainPattern,
): boolean {
  const a = typeof left === "string" ? profileMainPattern(left) : left;
  const b = typeof right === "string" ? profileMainPattern(right) : right;
  if (a.star < 0 && b.star < 0) {
    if (a.lower === b.lower) return true;
    const aSlash = a.lower.indexOf("/");
    if (aSlash > 0 && a.lower.slice(aSlash + 1) === b.lower) return true;
    const bSlash = b.lower.indexOf("/");
    return bSlash > 0 && b.lower.slice(bSlash + 1) === a.lower;
  }
  if (a.star >= 0 && b.star >= 0) {
    const prefixesCompatible =
      !a.prefix || !b.prefix || a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix);
    if (prefixesCompatible && globsOverlap(a.lower, b.lower)) return true;
    const aSlash = a.lower.indexOf("/");
    if (aSlash > 0 && aSlash < a.star && globsOverlap(a.lower.slice(aSlash + 1), b.lower)) return true;
    const bSlash = b.lower.indexOf("/");
    return bSlash > 0 && bSlash < b.star && globsOverlap(b.lower.slice(bSlash + 1), a.lower);
  }
  const glob = a.star >= 0 ? a : b;
  const literal = a.star >= 0 ? b : a;
  const re = globToRegExp(glob.lower);
  if (re.test(literal.lower)) return true;
  const literalSlash = literal.lower.indexOf("/");
  if (literalSlash > 0 && re.test(literal.lower.slice(literalSlash + 1))) return true;
  const globSlash = glob.lower.indexOf("/");
  if (globSlash > 0 && globSlash < glob.star) {
    const provider = glob.lower.slice(0, globSlash);
    if (re.test(`${provider}/${literal.lower}`)) return true;
  }
  return false;
}

interface IndexedGlob {
  index: number;
  prefix: string;
  re: RegExp;
}

interface ProfileIndex {
  exact: Map<string, number>;
  starGlobs: IndexedGlob[];
  globsByProvider: Map<string, IndexedGlob[]>;
  globsByChar: Map<string, IndexedGlob[]>;
}

const profileIndexCache = new WeakMap<Profile[], ProfileIndex>();

function pushGlobBucket(map: Map<string, IndexedGlob[]>, key: string, entry: IndexedGlob): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(entry);
  else map.set(key, [entry]);
}

function buildProfileIndex(profiles: Profile[]): ProfileIndex {
  const exact = new Map<string, number>();
  const starGlobs: IndexedGlob[] = [];
  const globsByProvider = new Map<string, IndexedGlob[]>();
  const globsByChar = new Map<string, IndexedGlob[]>();
  for (let index = 0; index < profiles.length; index += 1) {
    const main = profiles[index]!.main.toLowerCase();
    const firstStar = main.indexOf("*");
    if (firstStar < 0) {
      if (!exact.has(main)) exact.set(main, index);
      continue;
    }
    const entry: IndexedGlob = { index, prefix: main.slice(0, firstStar), re: globToRegExp(main) };
    if (firstStar === 0) {
      starGlobs.push(entry);
      continue;
    }
    const slash = main.indexOf("/");
    if (slash > 0 && slash < firstStar) pushGlobBucket(globsByProvider, main.slice(0, slash), entry);
    else pushGlobBucket(globsByChar, main[0]!, entry);
  }
  return { exact, starGlobs, globsByProvider, globsByChar };
}

export function findProfile(
  config: EffectiveConfig | { profiles: Profile[] },
  model: CurrentModelRef | undefined,
  limit = config.profiles.length,
): Profile | undefined {
  const end = Math.min(limit, config.profiles.length);
  if (!model || !model.id || end <= 0) return undefined;
  const provider = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  const full = provider ? `${provider}/${id}` : id;
  const idx = profileIndexCache.get(config.profiles);
  if (idx) {
    let best = end;
    const ef = idx.exact.get(full);
    if (ef !== undefined && ef < best) best = ef;
    if (full !== id) {
      const ei = idx.exact.get(id);
      if (ei !== undefined && ei < best) best = ei;
    }
    const scan = (list: readonly IndexedGlob[] | undefined, target: string): void => {
      if (!list) return;
      for (let i = 0; i < list.length; i += 1) {
        const g = list[i]!;
        if (g.index >= best) break;
        if ((g.prefix.length === 0 || target.startsWith(g.prefix)) && g.re.test(target)) {
          best = g.index;
          break;
        }
      }
    };
    scan(idx.starGlobs, full);
    scan(idx.globsByChar.get(full[0]!), full);
    const fSlash = full.indexOf("/");
    if (fSlash > 0) scan(idx.globsByProvider.get(full.slice(0, fSlash)), full);
    if (full !== id) {
      scan(idx.starGlobs, id);
      scan(idx.globsByChar.get(id[0]!), id);
      const iSlash = id.indexOf("/");
      if (iSlash > 0) scan(idx.globsByProvider.get(id.slice(0, iSlash)), id);
    }
    return best < end ? config.profiles[best] : undefined;
  }
  for (let i = 0; i < end; i += 1) {
    const profile = config.profiles[i]!;
    const main = profile.main.toLowerCase();
    if (main.includes("*")) {
      const re = globToRegExp(main);
      if (re.test(full) || (full !== id && re.test(id))) return profile;
    } else if (main === full || main === id) {
      return profile;
    }
  }
  return undefined;
}

export function pickSubagentSelector(profile: Profile, agentName: string): string | undefined {
  if (typeof profile.subagents === "string") return profile.subagents;
  if (Object.hasOwn(profile.subagents, agentName)) return profile.subagents[agentName];
  if (profile.agentMatch === "case-insensitive") {
    const lower = agentName.toLowerCase();
    for (const [key, selector] of Object.entries(profile.subagents)) {
      if (key.toLowerCase() === lower) return selector;
    }
  }
  return profile.subagents["*"];
}

export function summarizeSubagents(subagents: Profile["subagents"]): string {
  if (typeof subagents === "string") return subagents;
  return Object.entries(subagents).map(([a, s]) => `${a}=${s}`).join(", ");
}

// Null-prototype map keeps `"__proto__"` as an own property instead of changing the map's prototype.
export function cloneSubagentMap(source: SubagentMap): SubagentMap {
  return Object.assign(Object.create(null) as SubagentMap, source);
}

export function isNamedConfig(config: ModelSyncConfig): config is { activePreset?: string; presets: PresetMap } {
  return "presets" in config;
}

export function cloneProfiles(profiles: Profile[]): Profile[] {
  return profiles.map((p) => ({
    main: p.main,
    subagents: typeof p.subagents === "string" ? p.subagents : cloneSubagentMap(p.subagents),
    ...(p.agentMatch ? { agentMatch: p.agentMatch } : {}),
  }));
}

export function cloneConfig(config: ModelSyncConfig): ModelSyncConfig {
  if (!isNamedConfig(config)) return { profiles: cloneProfiles(config.profiles) };
  const presets: PresetMap = Object.create(null) as PresetMap;
  for (const [name, profiles] of Object.entries(config.presets)) presets[name] = cloneProfiles(profiles);
  return config.activePreset === undefined ? { presets } : { activePreset: config.activePreset, presets };
}

export function projectActiveProfiles(config: ModelSyncConfig, selection?: SessionSelection): EffectiveConfig {
  if (selection?.paused) return { profiles: [], warning: "Routing is paused for this session." };
  if (selection?.preset !== undefined && selection.preset !== "") {
    const profiles = getPresetProfiles(config, selection.preset);
    return profiles === undefined
      ? { profiles: [], warning: `Session preset "${selection.preset}" does not exist; no profiles are active.` }
      : { activePreset: selection.preset, profiles };
  }
  if (!isNamedConfig(config)) return { activePreset: "default", profiles: config.profiles };
  if (!config.activePreset) return { profiles: [], warning: "No active preset is selected; no profiles are active." };
  const profiles = config.presets[config.activePreset];
  return !Object.hasOwn(config.presets, config.activePreset) || !profiles
    ? { profiles: [], warning: `Active preset "${config.activePreset}" does not exist; no profiles are active.` }
    : { activePreset: config.activePreset, profiles };
}

export function presetNames(config: ModelSyncConfig): string[] {
  return isNamedConfig(config) ? Object.keys(config.presets) : ["default"];
}

export function getPresetProfiles(config: ModelSyncConfig, name: string): Profile[] | undefined {
  if (!isNamedConfig(config)) return name === "default" ? config.profiles : undefined;
  return Object.hasOwn(config.presets, name) ? config.presets[name] : undefined;
}

export function toPresetConfig(config: { profiles: Profile[] }): { activePreset: string; presets: PresetMap } {
  const presets: PresetMap = Object.create(null) as PresetMap;
  presets.default = cloneProfiles(config.profiles);
  return { activePreset: "default", presets };
}

export function isValidPresetName(name: string): boolean {
  return name.length > 0 && !/\s/.test(name);
}

interface ParsedConfig { config: ModelSyncConfig; error: string | null; warnings: string[] }

function normalizeProfiles(rawProfiles: unknown[], scope: string): { profiles: Profile[]; warnings: string[] } {
  const profiles: Profile[] = [];
  const warnings: string[] = [];
  for (let index = 0; index < rawProfiles.length; index += 1) {
    const entry = rawProfiles[index];
    const where = `profile ${index + 1} in ${scope}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warnings.push(`Skipped ${where}: entry must be an object.`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "main" && key !== "subagents" && key !== "agentMatch") {
        warnings.push(`Ignored unknown key "${key}" in ${where}; it will be dropped on the next write.`);
      }
    }
    if (typeof record.main !== "string" || !record.main.trim()) {
      warnings.push(`Skipped ${where}: "main" must be a non-blank string.`);
      continue;
    }
    let subagents: Profile["subagents"];
    if (typeof record.subagents === "string") {
      if (!record.subagents.trim()) {
        warnings.push(`Skipped ${where}: "subagents" must be a non-blank string.`);
        continue;
      }
      subagents = record.subagents.trim();
    } else if (record.subagents && typeof record.subagents === "object" && !Array.isArray(record.subagents)) {
      const map: SubagentMap = Object.create(null) as SubagentMap;
      for (const [key, value] of Object.entries(record.subagents)) {
        if (typeof value !== "string" || !value.trim()) {
          warnings.push(`Skipped agent entry "${key}" in ${where}: value must be a non-blank string.`);
        } else if (!key.trim()) {
          warnings.push(`Skipped a blank agent key in ${where}.`);
        } else {
          map[key.trim()] = value.trim();
        }
      }
      if (Object.keys(map).length === 0) {
        warnings.push(`Skipped ${where}: no valid agent entries.`);
        continue;
      }
      subagents = map;
    } else {
      warnings.push(`Skipped ${where}: "subagents" must be a non-blank string or an object of non-blank strings.`);
      continue;
    }
    let agentMatch: AgentMatch | undefined;
    if (record.agentMatch !== undefined) {
      if (record.agentMatch === "exact" || record.agentMatch === "case-insensitive") agentMatch = record.agentMatch;
      else warnings.push(`Ignored "agentMatch" in ${where}: use "exact" or "case-insensitive".`);
    }
    const main = record.main.trim();
    profiles.push(agentMatch === undefined ? { main, subagents } : { main, subagents, agentMatch });
  }
  if (profiles.length > 0) profileIndexCache.set(profiles, buildProfileIndex(profiles));
  return { profiles, warnings };
}

function parseConfig(raw: unknown): ParsedConfig {
  const fail = (error: string): ParsedConfig => ({ config: INVALID_CONFIG, error, warnings: [] });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("Config root must be a JSON object.");
  const record = raw as Record<string, unknown>;
  const hasProfiles = Object.hasOwn(record, "profiles");
  const hasPresets = Object.hasOwn(record, "presets");
  const hasActive = Object.hasOwn(record, "activePreset");
  if (hasProfiles && (hasPresets || hasActive)) return fail('Config cannot mix "profiles" with "presets" or "activePreset".');
  if (hasPresets || hasActive) {
    if (!hasPresets) return fail('A config with "activePreset" must also define a "presets" object.');
    if (!record.presets || typeof record.presets !== "object" || Array.isArray(record.presets)) {
      return fail('"presets" must be an object mapping preset names to profile arrays.');
    }
    let activePreset: string | undefined;
    if (hasActive && record.activePreset !== null) {
      if (typeof record.activePreset !== "string") return fail('"activePreset" must be a string or null when present.');
      if (record.activePreset.trim()) activePreset = record.activePreset.trim();
    }
    const presets: PresetMap = Object.create(null) as PresetMap;
    const warnings = Object.keys(record)
      .filter((k) => k !== "presets" && k !== "activePreset")
      .map((k) => `Ignored unknown config key "${k}"; it will be dropped on the next write.`);
    for (const [rawName, rawProfiles] of Object.entries(record.presets as Record<string, unknown>)) {
      const name = rawName.trim();
      if (!isValidPresetName(name)) return fail(`Invalid preset name "${rawName}": preset names must be single tokens.`);
      if (Object.hasOwn(presets, name)) return fail(`Duplicate preset name "${name}" after trimming.`);
      if (!Array.isArray(rawProfiles)) return fail(`Preset "${name}" must be an array of profiles.`);
      const normalized = normalizeProfiles(rawProfiles, `preset "${name}"`);
      presets[name] = normalized.profiles;
      warnings.push(...normalized.warnings);
    }
    return { config: activePreset === undefined ? { presets } : { activePreset, presets }, error: null, warnings };
  }
  if (!hasProfiles) {
    return Object.keys(record).length === 0
      ? { config: { profiles: [] }, error: null, warnings: [] }
      : fail(`Config must define "profiles" or "presets". Unknown keys: ${Object.keys(record).join(", ")}.`);
  }
  if (!Array.isArray(record.profiles)) return fail('"profiles" must be an array of profiles.');
  const normalized = normalizeProfiles(record.profiles, "the legacy profile list");
  const rootWarnings = Object.keys(record)
    .filter((k) => k !== "profiles")
    .map((k) => `Ignored unknown config key "${k}"; it will be dropped on the next write.`);
  return { config: { profiles: normalized.profiles }, error: null, warnings: [...rootWarnings, ...normalized.warnings] };
}
