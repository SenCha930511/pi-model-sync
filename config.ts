import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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

export interface EffectiveConfig {
  activePreset?: string;
  profiles: Profile[];
  warning?: string;
}

export interface CurrentModelRef {
  provider: string;
  id: string;
}

export interface LayerRead {
  config: ModelSyncConfig;
  error: string | null;
  exists: boolean;
  warnings: string[];
}

export interface SessionSelection {
  preset?: string;
  paused?: boolean;
}

interface FileStat {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
}

interface CachedLayer extends FileStat {
  config: ModelSyncConfig;
  error: string | null;
  warnings: string[];
}

function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return resolve(homedir(), path.slice(2));
  return path;
}

let defaultGlobalPathsCache: { home: string; ompGlobal: string; piGlobal: string } | null = null;
function defaultGlobalPaths(): { home: string; ompGlobal: string; piGlobal: string } {
  const home = homedir();
  if (!defaultGlobalPathsCache || defaultGlobalPathsCache.home !== home) {
    defaultGlobalPathsCache = {
      home,
      ompGlobal: resolve(home, ".omp", "agent", "pi-model-sync.json"),
      piGlobal: resolve(home, ".pi", "agent", "pi-model-sync.json"),
    };
  }
  return defaultGlobalPathsCache;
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
function probeStat(path: string): { stat: FileStat | undefined; exists: boolean } {
  try {
    const stat = statFile(path);
    return { stat, exists: stat !== undefined };
  } catch {
    return { stat: undefined, exists: true };
  }
}

function probeDualHost(
  ompPath: string,
  piPath: string,
): { path: string; stat: FileStat | undefined; exists: boolean } {
  const omp = probeStat(ompPath);
  if (omp.exists) return { path: ompPath, stat: omp.stat, exists: true };
  const pi = probeStat(piPath);
  if (pi.exists) return { path: piPath, stat: pi.stat, exists: true };
  return { path: ompPath, stat: undefined, exists: false };
}

function resolveProjectLayer(cwd: string): { path: string; stat: FileStat | undefined; exists: boolean } {
  return probeDualHost(resolve(cwd, ".omp", "pi-model-sync.json"), resolve(cwd, ".pi", "pi-model-sync.json"));
}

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
  const { ompGlobal, piGlobal } = defaultGlobalPaths();
  const probed = probeDualHost(ompGlobal, piGlobal);
  return { path: probed.path, stat: probed.exists ? probed.stat : null };
}

export function getGlobalConfigPath(cwd?: string): string {
  return resolveGlobalLayer(cwd).path;
}

export function getProjectConfigPath(cwd: string): string {
  return resolveProjectLayer(cwd).path;
}

export function resolveActiveLayer(cwd: string): { path: string; layer: "project" | "global" } {
  const resolved = resolveActiveLayerWithStat(cwd);
  return { path: resolved.path, layer: resolved.layer };
}

function resolveActiveLayerWithStat(cwd: string): {
  path: string;
  layer: "project" | "global";
  stat: FileStat | null | undefined;
} {
  const project = resolveProjectLayer(cwd);
  if (project.exists) return { path: project.path, layer: "project", stat: project.stat };
  const global = resolveGlobalLayer(cwd);
  return { path: global.path, layer: "global", stat: global.stat };
}

const layerCache = new Map<string, CachedLayer>();
const EMPTY_CONFIG: ModelSyncConfig = { profiles: [] };
const INVALID_CONFIG: ModelSyncConfig = { presets: Object.create(null) as PresetMap };

function layerFailure(path: string, error: string): LayerRead {
  layerCache.delete(path);
  return { config: INVALID_CONFIG, error, exists: true, warnings: [] };
}

export function readLayer(path: string): LayerRead {
  let stat: FileStat | undefined;
  try {
    stat = statFile(path);
  } catch (err) {
    return layerFailure(path, `Could not inspect config file (${path}): ${err instanceof Error ? err.message : String(err)}`);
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
    return layerFailure(path, `Could not read config file (${path}): ${err instanceof Error ? err.message : String(err)}`);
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
    const { path, stat } = resolveActiveLayerWithStat(cwd);
    const layer = stat !== undefined ? readLayerWithStat(path, stat) : readLayer(path);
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
    const escaped = pattern.replace(/\*+|[.+?^${}()|[\]\\]/g, (match) => (match[0] === "*" ? ".*" : `\\${match}`));
    re = new RegExp(`^${escaped}$`);
    globCache.set(pattern, re);
  }
  return re;
}

export function findProfile(
  config: EffectiveConfig | { profiles: Profile[] },
  model: CurrentModelRef | undefined,
): Profile | undefined {
  if (!model || !model.id || config.profiles.length === 0) return undefined;
  const provider = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  const full = provider ? `${provider}/${id}` : id;
  for (const profile of config.profiles) {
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
  return Object.entries(subagents).map(([agent, selector]) => `${agent}=${selector}`).join(", ");
}

// Null-prototype map keeps `"__proto__"` as an own property instead of mutating Object.prototype.
export function cloneSubagentMap(source: SubagentMap): SubagentMap {
  return Object.assign(Object.create(null) as SubagentMap, source);
}

export function isNamedConfig(config: ModelSyncConfig): config is { activePreset?: string; presets: PresetMap } {
  return "presets" in config;
}

export function cloneProfiles(profiles: Profile[]): Profile[] {
  return profiles.map((profile) => ({
    main: profile.main,
    subagents: typeof profile.subagents === "string" ? profile.subagents : cloneSubagentMap(profile.subagents),
    ...(profile.agentMatch ? { agentMatch: profile.agentMatch } : {}),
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
    if (profiles === undefined) {
      return { profiles: [], warning: `Session preset "${selection.preset}" does not exist; no profiles are active.` };
    }
    return { activePreset: selection.preset, profiles };
  }
  if (!isNamedConfig(config)) return { activePreset: "default", profiles: config.profiles };
  if (!config.activePreset) {
    return { profiles: [], warning: "No active preset is selected; no profiles are active." };
  }
  const profiles = config.presets[config.activePreset];
  if (!Object.hasOwn(config.presets, config.activePreset) || !profiles) {
    return { profiles: [], warning: `Active preset "${config.activePreset}" does not exist; no profiles are active.` };
  }
  return { activePreset: config.activePreset, profiles };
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

interface ParsedConfig {
  config: ModelSyncConfig;
  error: string | null;
  warnings: string[];
}

function invalidConfig(error: string): ParsedConfig {
  return { config: INVALID_CONFIG, error, warnings: [] };
}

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
    const mainRaw = record.main;
    if (typeof mainRaw !== "string" || !mainRaw.trim()) {
      warnings.push(`Skipped ${where}: "main" must be a non-blank string.`);
      continue;
    }
    const subRaw = record.subagents;
    let subagents: Profile["subagents"];
    if (typeof subRaw === "string") {
      if (!subRaw.trim()) {
        warnings.push(`Skipped ${where}: "subagents" must be a non-blank string.`);
        continue;
      }
      subagents = subRaw.trim();
    } else if (subRaw && typeof subRaw === "object" && !Array.isArray(subRaw)) {
      const map: SubagentMap = Object.create(null) as SubagentMap;
      for (const [key, value] of Object.entries(subRaw)) {
        if (typeof value !== "string" || !value.trim()) {
          warnings.push(`Skipped agent entry "${key}" in ${where}: value must be a non-blank string.`);
          continue;
        }
        const agentName = key.trim();
        if (!agentName) {
          warnings.push(`Skipped a blank agent key in ${where}.`);
          continue;
        }
        map[agentName] = value.trim();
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
    profiles.push(agentMatch === undefined ? { main: mainRaw.trim(), subagents } : { main: mainRaw.trim(), subagents, agentMatch });
  }
  return { profiles, warnings };
}

function unknownRootWarnings(record: Record<string, unknown>, allowedA: string, allowedB?: string): string[] {
  return Object.keys(record)
    .filter((key) => key !== allowedA && key !== allowedB)
    .map((key) => `Ignored unknown config key "${key}"; it will be dropped on the next write.`);
}

function parseConfig(raw: unknown): ParsedConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return invalidConfig("Config root must be a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  const hasProfiles = Object.hasOwn(record, "profiles");
  const hasPresets = Object.hasOwn(record, "presets");
  const hasActive = Object.hasOwn(record, "activePreset");
  if (hasProfiles && (hasPresets || hasActive)) {
    return invalidConfig('Config cannot mix "profiles" with "presets" or "activePreset".');
  }
  if (hasPresets || hasActive) {
    if (!hasPresets) return invalidConfig('A config with "activePreset" must also define a "presets" object.');
    if (!record.presets || typeof record.presets !== "object" || Array.isArray(record.presets)) {
      return invalidConfig('"presets" must be an object mapping preset names to profile arrays.');
    }
    let activePreset: string | undefined;
    if (hasActive) {
      const rawActive = record.activePreset;
      if (rawActive === null || (typeof rawActive === "string" && !rawActive.trim())) activePreset = undefined;
      else if (typeof rawActive === "string") activePreset = rawActive.trim();
      else return invalidConfig('"activePreset" must be a string or null when present.');
    }
    const presets: PresetMap = Object.create(null) as PresetMap;
    const warnings = unknownRootWarnings(record, "presets", "activePreset");
    for (const [rawName, rawProfiles] of Object.entries(record.presets as Record<string, unknown>)) {
      const name = rawName.trim();
      if (!isValidPresetName(name)) return invalidConfig(`Invalid preset name "${rawName}": preset names must be single tokens.`);
      if (Object.hasOwn(presets, name)) return invalidConfig(`Duplicate preset name "${name}" after trimming.`);
      if (!Array.isArray(rawProfiles)) return invalidConfig(`Preset "${name}" must be an array of profiles.`);
      const normalized = normalizeProfiles(rawProfiles, `preset "${name}"`);
      presets[name] = normalized.profiles;
      warnings.push(...normalized.warnings);
    }
    return { config: activePreset === undefined ? { presets } : { activePreset, presets }, error: null, warnings };
  }
  if (!hasProfiles) {
    if (Object.keys(record).length === 0) return { config: { profiles: [] }, error: null, warnings: [] };
    return invalidConfig(`Config must define "profiles" or "presets". Unknown keys: ${Object.keys(record).join(", ")}.`);
  }
  if (!Array.isArray(record.profiles)) return invalidConfig('"profiles" must be an array of profiles.');
  const normalized = normalizeProfiles(record.profiles, "the legacy profile list");
  return {
    config: { profiles: normalized.profiles },
    error: null,
    warnings: [...unknownRootWarnings(record, "profiles"), ...normalized.warnings],
  };
}
