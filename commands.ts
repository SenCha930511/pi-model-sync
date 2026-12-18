import type { SubagentAdapter } from "./adapters";
import {
  cloneConfig,
  cloneProfiles,
  cloneSubagentMap,
  findProfile,
  getGlobalConfigPath,
  getPresetProfiles,
  getProjectConfigPath,
  isNamedConfig,
  isValidPresetName,
  pickSubagentSelector,
  presetNames,
  projectActiveProfiles,
  readLayer,
  resolveActiveLayer,
  summarizeSubagents,
  toPresetConfig,
  writeConfig,
} from "./config";
import type { CurrentModelRef, EffectiveConfig, LayerRead, ModelSyncConfig, PresetMap, Profile, SessionSelection } from "./config";
import {
  adapterAcceptsSelector,
  createRegistrySnapshot,
  currentModelRef,
  formatModelRef,
  installedAdapters,
  parseSelector,
  readToolInfos,
  selectorRefs,
  selectorResolvable,
} from "./resolver";
import type { ExtensionContextLike, ParsedSelector, RegistrySnapshot, ToolHost } from "./resolver";
import { applyStatus, notify, refreshSessionCache, ROUTE_LOG_LIMIT, sessionSelection, statusText, tokenizeArgs } from "./session";
import type { SessionState } from "./session";

export interface CommandHost {
  state: SessionState;
  pi?: ToolHost;
}

const MOVE_POSITIONS: ReadonlySet<string> = new Set(["top", "bottom", "up", "down"]);

const USAGE = [
  "pi-model-sync commands:",
  "  /model-sync [list]                      Show the active layer, active preset, and all profiles",
  "  /model-sync show [model] [agent]        Show the current or requested model, matched profile, and selector status",
  "  /model-sync add <main> <model>          Add/update a profile in the active preset (all subagents use <model>)",
  "  /model-sync set <main> <agent> <model>  Set a model for one agent (use * for the profile default)",
  "  /model-sync remove <main> [agent]       Remove a whole profile or one agent entry",
  "  /model-sync move <main> <top|bottom|up|down>  Reorder a profile in the active preset",
  "  /model-sync preset list                 List presets in the active layer",
  "  /model-sync preset create <name>        Create an empty inactive preset",
  "  /model-sync preset copy <source> <name> Deep-copy a preset without switching to it",
  "  /model-sync preset rename <old> <new>   Rename a preset without changing its profiles",
  "  /model-sync preset use [name]           Select the active preset (interactive when the name is omitted)",
  "  /model-sync preset remove <name>        Remove an inactive preset",
  "  /model-sync status [off]                Show session routing state; set or clear the status bar",
  "  /model-sync use-session <preset|off>    Route this session with a preset without saving",
  "  /model-sync pause | resume              Pause or resume routing for this session",
  "  /model-sync log [clear]                 Show or clear recent routing decisions",
  "  /model-sync doctor                      Check both config layers for problems",
  "  /model-sync init                        Create a starter config from the current model",
  "Writes use the global file by default. Add --project to target <cwd>/.omp/pi-model-sync.json (or <cwd>/.pi/pi-model-sync.json when the .omp file is absent and the .pi file exists).",
].join("\n");

const PRESET_USAGE = [
  "pi-model-sync preset commands:",
  "  /model-sync preset list",
  "  /model-sync preset create <name>",
  "  /model-sync preset copy <source> <name>",
  "  /model-sync preset rename <old> <new>",
  "  /model-sync preset use [name]",
  "  /model-sync preset remove <name>",
].join("\n");

function trimmedArgs(rest: string[], min: number, max: number): string[] | null {
  if (rest.length < min || rest.length > max) return null;
  const out = rest.map((arg) => arg.trim());
  return out.some((arg) => arg === "") ? null : out;
}

export async function commandHandler(argsString: string, ctx: ExtensionContextLike, host: CommandHost): Promise<void> {
  try {
    await handleCommand(String(argsString ?? ""), ctx, host);
  } catch (err) {
    notify(ctx, `pi-model-sync: command failed: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

async function handleCommand(argsString: string, ctx: ExtensionContextLike, host: CommandHost): Promise<void> {
  const tokens = tokenizeArgs(argsString);
  if (!tokens) return notify(ctx, `Unbalanced quotes in command.\n${USAGE}`, "warning");
  const allowed = new Set(["--project", "--help", "-h"]);
  const invalid = tokens.find((t) => !t.quoted && t.value.startsWith("-") && !allowed.has(t.value))?.value;
  if (invalid !== undefined) return notify(ctx, `Unknown option "${invalid}".\n${USAGE}`, "warning");
  const hasFlag = (name: string): boolean => tokens.some((t) => !t.quoted && t.value === name);
  const useProject = hasFlag("--project");
  const [sub, ...rest] = tokens.filter((t) => t.quoted || !allowed.has(t.value)).map((t) => t.value);
  if (hasFlag("--help") || hasFlag("-h")) return notify(ctx, sub === "preset" ? PRESET_USAGE : USAGE);
  const target = useProject ? getProjectConfigPath(ctx.cwd) : getGlobalConfigPath(ctx.cwd);
  const snapshot = createRegistrySnapshot();
  refreshSessionCache(ctx, host.state, undefined, snapshot);
  if (sub === undefined || sub === "list") {
    if (rest.length > 0) return notify(ctx, `Unexpected argument for list: ${rest[0]}\n${USAGE}`, "warning");
    return cmdList(ctx, host);
  }
  if (sub === "") return notify(ctx, USAGE, "warning");
  if (sub === "help") {
    const extra = rest.length > 0;
    return notify(ctx, extra ? `Unexpected argument for help: ${rest[0]}\n${USAGE}` : USAGE, extra ? "warning" : "info");
  }
  if (sub === "preset") return handlePresetCommand(ctx, target, host, rest);
  if (sub === "show") {
    const a = trimmedArgs(rest, 0, 2);
    return a ? cmdShow(ctx, host, snapshot, a[0], a[1]) : notify(ctx, `Usage: /model-sync show [model] [agent]\n${USAGE}`, "warning");
  }
  if (sub === "add" || sub === "move") {
    const a = trimmedArgs(rest, 2, 2);
    if (!a) {
      const msg = sub === "add" ? "Usage: /model-sync add <main> <model>" : "Usage: /model-sync move <main> <top|bottom|up|down>";
      return notify(ctx, msg, "warning");
    }
    return sub === "add" ? cmdAdd(ctx, target, host, a[0]!, a[1]!) : cmdMove(ctx, target, host, a[0]!, a[1]!);
  }
  if (sub === "set") {
    const a = trimmedArgs(rest, 3, 3);
    return a ? cmdSet(ctx, target, host, a[0]!, a[1]!, a[2]!) : notify(ctx, "Usage: /model-sync set <main> <agent> <model>", "warning");
  }
  if (sub === "remove") {
    const a = trimmedArgs(rest, 1, 2);
    return a ? cmdRemove(ctx, target, host, a[0]!, a[1]) : notify(ctx, "Usage: /model-sync remove <main> [agent]", "warning");
  }
  if (sub === "status" || sub === "log") {
    if (rest.length > 1) return notify(ctx, `Usage: /model-sync ${sub} [${sub === "status" ? "off" : "clear"}]`, "warning");
    return sub === "status" ? cmdStatus(ctx, host, rest[0]) : cmdLog(ctx, host, rest[0]);
  }
  if (sub === "use-session") {
    if (rest.length !== 1 || !rest[0]) return notify(ctx, "Usage: /model-sync use-session <preset|off>", "warning");
    return cmdUseSession(ctx, host, rest[0]);
  }
  if (sub === "pause" || sub === "resume") {
    if (rest.length > 0) return notify(ctx, `Usage: /model-sync ${sub}`, "warning");
    host.state.paused = sub === "pause";
    syncStatusBar(ctx, host);
    return notify(
      ctx,
      sub === "pause"
        ? "Routing paused for this session. Run /model-sync resume to re-enable it."
        : host.state.presetOverride === undefined
          ? "Routing resumed for this session."
          : `Routing resumed with session preset "${host.state.presetOverride}".`,
    );
  }
  if (sub === "doctor" || sub === "init") {
    if (rest.length > 0) return notify(ctx, `Usage: /model-sync ${sub}`, "warning");
    return sub === "doctor" ? cmdDoctor(ctx, host, snapshot) : cmdInit(ctx, useProject ? target : resolveActiveLayer(ctx.cwd).path, host);
  }
  notify(ctx, USAGE);
}

async function handlePresetCommand(ctx: ExtensionContextLike, target: string, host: CommandHost, args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action) return notify(ctx, PRESET_USAGE);
  if (action === "list" || action === "help") {
    if (rest.length > 0) {
      return notify(ctx, `Unexpected argument for preset ${action}: ${rest[0]}\n${PRESET_USAGE}`, "warning");
    }
    return action === "list" ? cmdPresetList(ctx, host) : notify(ctx, PRESET_USAGE);
  }
  if (action === "create" || action === "remove") {
    if (rest.length !== 1 || !rest[0]) return notify(ctx, `Usage: /model-sync preset ${action} <name>`, "warning");
    return action === "create" ? cmdPresetCreate(ctx, target, host, rest[0]) : cmdPresetRemove(ctx, target, host, rest[0]);
  }
  if (action === "copy" || action === "rename") {
    const sig = action === "copy" ? "<source> <name>" : "<old> <new>";
    if (rest.length !== 2 || !rest[0] || !rest[1]) {
      return notify(ctx, `Usage: /model-sync preset ${action} ${sig}`, "warning");
    }
    return action === "copy"
      ? cmdPresetCopy(ctx, target, host, rest[0], rest[1])
      : cmdPresetRename(ctx, target, host, rest[0], rest[1]);
  }
  if (action === "use") {
    if (rest.length > 1) return notify(ctx, "Usage: /model-sync preset use [name]", "warning");
    return cmdPresetUse(ctx, target, host, rest[0]);
  }
  notify(ctx, `Unknown preset command: ${action}\n${PRESET_USAGE}`, "warning");
}

function syncStatusBar(ctx: ExtensionContextLike, host: CommandHost, diskPreset?: string): void {
  if (!host.state.statusVisible) return;
  applyStatus(ctx, host.state, statusText(host.state, diskPreset ?? loadActiveLayerView(ctx.cwd).effective.activePreset));
}

function saveConfig(ctx: ExtensionContextLike, target: string, config: ModelSyncConfig, message: string, host: CommandHost): void {
  writeConfig(target, config);
  const active = resolveActiveLayer(ctx.cwd);
  const shadow = active.layer === "project" && target !== active.path ? `\nNote: the project config (${active.path}) overrides the global config. Add --project to edit it.` : "";
  notify(ctx, `${message}${shadow}`);
  syncStatusBar(ctx, host, target === active.path ? projectActiveProfiles(config).activePreset : undefined);
}

function loadForWrite(ctx: ExtensionContextLike, target: string): ModelSyncConfig | null {
  const layer = readLayer(target);
  if (layer.error) {
    notify(ctx, `pi-model-sync: ${layer.error}\nRepair or delete this file before running a write command.`, "error");
    return null;
  }
  if (layer.warnings.length > 0) {
    notify(ctx, `pi-model-sync: config warnings:\n${layer.warnings.join("\n")}\nThese entries will be dropped when the file is rewritten.`, "warning");
  }
  return cloneConfig(layer.config);
}

function availablePresetsHint(config: ModelSyncConfig): string {
  const names = presetNames(config);
  return names.length === 0 ? "No presets yet (/model-sync preset create <name>)." : `Available presets: ${names.join(", ")}. Run /model-sync preset use <name> to select one.`;
}

function loadActiveForWrite(ctx: ExtensionContextLike, target: string, host: CommandHost): { config: ModelSyncConfig; profiles: Profile[] } | null {
  const config = loadForWrite(ctx, target);
  if (!config) return null;
  const effective = projectActiveProfiles(config);
  if (effective.warning || !effective.activePreset) {
    notify(ctx, `pi-model-sync: ${effective.warning ?? "No active preset is selected; no profiles are active."}\n${availablePresetsHint(config)}\nNo changes were written (target: ${target}).`, "warning");
    return null;
  }
  if (host.state.paused) notify(ctx, "Routing is paused for this session; this write still targets the on-disk active preset.");
  else if (host.state.presetOverride !== undefined) notify(ctx, `Session preset "${host.state.presetOverride}" is active; this write still targets the on-disk active preset.`);
  return { config, profiles: effective.profiles };
}

function findProfileIndexByMain(profiles: Profile[], main: string): number {
  const lower = main.toLowerCase();
  return profiles.findIndex((p) => p.main.toLowerCase() === lower);
}

function shadowWarning(profiles: Profile[], main: string): string {
  const parsed = parseSelector(main);
  if (!parsed || parsed.kind !== "reference") return "";
  const firstRef = selectorRefs(parsed)[0];
  if (!firstRef) return "";
  const refs: CurrentModelRef[] = [firstRef];
  if (parsed.provider === undefined) {
    for (const p of profiles) {
      const earlier = parseSelector(p.main);
      if (earlier?.kind === "reference" && earlier.provider !== undefined) refs.push({ provider: earlier.provider, id: parsed.base });
    }
  }
  for (const ref of refs) {
    const shadow = findProfile({ profiles }, ref);
    if (shadow) return `\nNote: profile "${shadow.main}" appears earlier and may match this model first.`;
  }
  return "";
}

function cmdAdd(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, model: string): void {
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const index = findProfileIndexByMain(loaded.profiles, main);
  let note = "";
  if (index >= 0) {
    const existing = loaded.profiles[index]!;
    if (typeof existing.subagents !== "string" && Object.keys(existing.subagents).some((k) => k !== "*")) {
      note = "\nNote: replaced the existing per-agent entries for this profile.";
    }
    existing.main = main;
    existing.subagents = model;
  } else {
    note = shadowWarning(loaded.profiles, main);
    loaded.profiles.push({ main, subagents: model });
  }
  saveConfig(ctx, target, loaded.config, `Saved to ${target}\n  ${main} → ${model}${note}`, host);
}

function cmdSet(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, agent: string, model: string): void {
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const index = findProfileIndexByMain(loaded.profiles, main);
  const existing = index >= 0 ? loaded.profiles[index] : undefined;
  const shadow = existing ? "" : shadowWarning(loaded.profiles, main);
  const profile: Profile = existing ?? { main, subagents: agent === "*" ? model : cloneSubagentMap({}) };
  profile.main = main;
  if (agent === "*") {
    if (typeof profile.subagents === "string") profile.subagents = model;
    else {
      const map = cloneSubagentMap(profile.subagents);
      map["*"] = model;
      profile.subagents = Object.keys(map).some((k) => k !== "*") ? map : model;
    }
  } else {
    const map = cloneSubagentMap(typeof profile.subagents === "string" ? { "*": profile.subagents } : profile.subagents);
    map[agent] = model;
    profile.subagents = map;
  }
  if (!existing) loaded.profiles.push(profile);
  saveConfig(ctx, target, loaded.config, `Saved to ${target}\n  ${main} → ${summarizeSubagents(profile.subagents)}${shadow}`, host);
}

function cmdRemove(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, agent: string | undefined): void {
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const index = findProfileIndexByMain(loaded.profiles, main);
  if (index < 0) return notify(ctx, `No profile found for main ${main} (target: ${target})`, "warning");
  const profile = loaded.profiles[index]!;
  if (agent !== undefined) {
    if (typeof profile.subagents === "string") return notify(ctx, `This profile has a single default model; use /model-sync remove ${main}`, "warning");
    if (!Object.hasOwn(profile.subagents, agent)) {
      const available = Object.keys(profile.subagents).join(", ");
      return notify(ctx, `Profile ${main} has no entry for agent "${agent}"${available ? `\nAvailable agents: ${available}` : ""}`, "warning");
    }
    const map = cloneSubagentMap(profile.subagents);
    delete map[agent];
    const keys = Object.keys(map);
    if (keys.length === 0) loaded.profiles.splice(index, 1);
    else if (keys.length === 1 && keys[0] === "*" && map["*"] !== undefined) profile.subagents = map["*"];
    else profile.subagents = map;
  } else {
    loaded.profiles.splice(index, 1);
  }
  saveConfig(ctx, target, loaded.config, `Saved to ${target}`, host);
}

function cmdMove(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, position: string): void {
  if (!MOVE_POSITIONS.has(position)) return notify(ctx, "Usage: /model-sync move <main> <top|bottom|up|down>", "warning");
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const { config, profiles } = loaded;
  const index = findProfileIndexByMain(profiles, main);
  if (index < 0) return notify(ctx, `No profile found for main ${main} (target: ${target})`, "warning");
  const targetIndex = position === "top" ? 0 : position === "bottom" ? profiles.length - 1 : position === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= profiles.length || targetIndex === index) {
    const edge = position === "up" || position === "top" ? "top" : "bottom";
    return notify(ctx, `Profile ${main} is already at the ${edge} of the active preset (target: ${target}).`, "warning");
  }
  const removed = profiles.splice(index, 1);
  profiles.splice(targetIndex, 0, ...removed);
  saveConfig(ctx, target, config, `Moved profile ${main} to position ${targetIndex + 1} of ${profiles.length} (${target}).`, host);
}

function presetNotFound(ctx: ExtensionContextLike, target: string, config: ModelSyncConfig, name: string): void {
  const msg = isNamedConfig(config)
    ? `Preset "${name}" not found (target: ${target}).\n${availablePresetsHint(config)}`
    : `Preset "${name}" not found. Available presets: default (target: ${target}).`;
  notify(ctx, msg, "warning");
}

function legacyNote(profiles: Profile[]): string {
  return profiles.length > 0 ? `\nLegacy profiles moved to preset "default" (active).` : `\nActive preset: default.`;
}

function cmdPresetCreate(ctx: ExtensionContextLike, target: string, host: CommandHost, name: string): void {
  if (!isValidPresetName(name)) return notify(ctx, `Invalid preset name "${name}". Preset names must be single tokens.`, "warning");
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") {
      return notify(ctx, `Preset "default" is the virtual legacy preset and cannot be created (target: ${target}).`, "warning");
    }
    const converted = toPresetConfig(config);
    converted.presets[name] = [];
    const msg = `Created preset "${name}" (inactive) in ${target}${legacyNote(config.profiles)}`;
    return saveConfig(ctx, target, converted, msg, host);
  }
  if (Object.hasOwn(config.presets, name)) {
    return notify(ctx, `Preset "${name}" already exists (target: ${target}).`, "warning");
  }
  config.presets[name] = [];
  saveConfig(ctx, target, config, `Created preset "${name}" (inactive) in ${target}`, host);
}

function cmdPresetCopy(ctx: ExtensionContextLike, target: string, host: CommandHost, source: string, name: string): void {
  if (!isValidPresetName(source) || !isValidPresetName(name)) {
    return notify(ctx, "Invalid preset name. Preset names must be single tokens.", "warning");
  }
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") return notify(ctx, `Preset "default" already exists (target: ${target}).`, "warning");
    if (source !== "default") return presetNotFound(ctx, target, config, source);
    const converted = toPresetConfig(config);
    converted.presets[name] = cloneProfiles(config.profiles);
    const msg = `Copied preset "default" to "${name}" (inactive) in ${target}${legacyNote(config.profiles)}`;
    return saveConfig(ctx, target, converted, msg, host);
  }
  if (Object.hasOwn(config.presets, name)) {
    return notify(ctx, `Preset "${name}" already exists (target: ${target}).`, "warning");
  }
  const src = getPresetProfiles(config, source);
  if (!src) return presetNotFound(ctx, target, config, source);
  config.presets[name] = cloneProfiles(src);
  saveConfig(ctx, target, config, `Copied preset "${source}" to "${name}" (inactive) in ${target}`, host);
}

async function cmdPresetUse(ctx: ExtensionContextLike, target: string, host: CommandHost, requested?: string): Promise<void> {
  let name = requested;
  if (name === undefined) {
    const layer = readLayer(target);
    if (layer.error) return notify(ctx, `pi-model-sync: ${layer.error}`, "error");
    const names = presetNames(layer.config);
    if (names.length === 0) return notify(ctx, `No presets yet (/model-sync preset create <name>).`, "warning");
    if (!ctx.hasUI || !ctx.ui || typeof ctx.ui.select !== "function") {
      return notify(ctx, "Usage: /model-sync preset use <name>", "warning");
    }
    const picked = await ctx.ui.select("Select a preset", names);
    if (!picked?.trim()) return;
    name = picked.trim();
  }
  if (!isValidPresetName(name)) {
    return notify(ctx, `Invalid preset name "${name}". Preset names must be single tokens.`, "warning");
  }
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") return notify(ctx, `Preset "default" is already active (legacy config; target: ${target}).`);
    return presetNotFound(ctx, target, config, name);
  }
  if (getPresetProfiles(config, name) === undefined) return presetNotFound(ctx, target, config, name);
  if (config.activePreset === name) return notify(ctx, `Preset "${name}" is already active (target: ${target}).`);
  config.activePreset = name;
  saveConfig(ctx, target, config, `Active preset: ${name} (${target})`, host);
}

function cmdPresetRemove(ctx: ExtensionContextLike, target: string, host: CommandHost, name: string): void {
  if (!isValidPresetName(name)) {
    return notify(ctx, `Invalid preset name "${name}". Preset names must be single tokens.`, "warning");
  }
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") {
      return notify(ctx, `Cannot remove the active virtual legacy preset "default" (target: ${target}).`, "warning");
    }
    return presetNotFound(ctx, target, config, name);
  }
  if (getPresetProfiles(config, name) === undefined) return presetNotFound(ctx, target, config, name);
  if (config.activePreset === name) {
    return notify(
      ctx,
      `Cannot remove the active preset "${name}" (target: ${target}).\nSwitch to another preset first: /model-sync preset use <name>.`,
      "warning",
    );
  }
  delete config.presets[name];
  saveConfig(ctx, target, config, `Removed preset "${name}" (${target})`, host);
}

function cmdPresetRename(
  ctx: ExtensionContextLike,
  target: string,
  host: CommandHost,
  oldName: string,
  newName: string,
): void {
  if (!isValidPresetName(oldName) || !isValidPresetName(newName)) {
    return notify(ctx, "Invalid preset name. Preset names must be single tokens.", "warning");
  }
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (oldName !== "default") return presetNotFound(ctx, target, config, oldName);
    if (oldName === newName) return notify(ctx, `Preset "${oldName}" is already named that (target: ${target}).`);
    const renamed: PresetMap = Object.create(null) as PresetMap;
    renamed[newName] = cloneProfiles(config.profiles);
    const msg = `Renamed preset "default" to "${newName}" (active) in ${target}.`;
    return saveConfig(ctx, target, { activePreset: newName, presets: renamed }, msg, host);
  }
  if (getPresetProfiles(config, oldName) === undefined) return presetNotFound(ctx, target, config, oldName);
  if (oldName === newName) return notify(ctx, `Preset "${oldName}" is already named that (target: ${target}).`);
  if (getPresetProfiles(config, newName) !== undefined) {
    return notify(ctx, `Preset "${newName}" already exists (target: ${target}).`, "warning");
  }
  const presets: PresetMap = Object.create(null) as PresetMap;
  for (const [name, list] of Object.entries(config.presets)) presets[name === oldName ? newName : name] = list;
  config.presets = presets;
  if (config.activePreset === oldName) config.activePreset = newName;
  const activeTag = config.activePreset === newName ? " (active)" : "";
  saveConfig(ctx, target, config, `Renamed preset "${oldName}" to "${newName}"${activeTag} (${target}).`, host);
}

interface LayerView {
  layer: { path: string; layer: "project" | "global" };
  config: ModelSyncConfig;
  effective: EffectiveConfig;
  error: string | null;
  exists: boolean;
  warnings: string[];
}

function loadActiveLayerView(cwd: string, selection?: SessionSelection): LayerView {
  const layer = resolveActiveLayer(cwd);
  const read = readLayer(layer.path);
  return {
    layer,
    config: read.config,
    effective: projectActiveProfiles(read.config, selection),
    error: read.error,
    exists: read.exists,
    warnings: read.warnings,
  };
}

function formatActivePreset(config: ModelSyncConfig, effective: EffectiveConfig): string {
  if (!effective.activePreset) return "(none)";
  return isNamedConfig(config) ? effective.activePreset : `${effective.activePreset} (legacy)`;
}

function appendLayerSummary(lines: string[], view: LayerView, header: string, state: SessionState): boolean {
  lines.push(header);
  if (!view.exists || view.error) {
    lines.push(view.error ?? "No config file yet.");
    if (state.paused) lines.push("Session routing: paused");
    else if (state.presetOverride !== undefined) lines.push(`Session preset: ${state.presetOverride} (not saved)`);
    return false;
  }
  lines.push(`Active preset: ${formatActivePreset(view.config, view.effective)}`);
  if (view.effective.warning) lines.push(view.effective.warning);
  for (const warning of view.warnings) lines.push(`Config warning: ${warning}`);
  if (state.presetOverride !== undefined && !state.paused) lines.push(`Session preset: ${state.presetOverride} (not saved)`);
  return true;
}

function cmdPresetList(ctx: ExtensionContextLike, host: CommandHost): void {
  const view = loadActiveLayerView(ctx.cwd);
  const lines: string[] = [];
  if (!appendLayerSummary(lines, view, `pi-model-sync active layer: ${view.layer.layer} (${view.layer.path})`, host.state)) {
    if (!view.exists) lines.push("No presets yet (/model-sync preset create <name>)");
    return notify(ctx, lines.join("\n"));
  }
  if (host.state.paused) lines.push("Session routing: paused");
  const names = presetNames(view.config);
  if (names.length === 0) lines.push("No presets yet (/model-sync preset create <name>)");
  else {
    const legacy = isNamedConfig(view.config) ? "" : " (legacy)";
    for (const name of names) lines.push(`  ${view.effective.activePreset === name ? "*" : " "} ${name}${legacy}`);
  }
  notify(ctx, lines.join("\n"));
}

function cmdList(ctx: ExtensionContextLike, host: CommandHost): void {
  const view = loadActiveLayerView(ctx.cwd, sessionSelection(host.state));
  const lines: string[] = [];
  if (!appendLayerSummary(lines, view, `pi-model-sync active layer: ${view.layer.layer} (${view.layer.path})`, host.state)) {
    lines.push(
      !view.exists
        ? "No profiles yet. Create the config with /model-sync add <main> <model>."
        : "No profiles are active because the active config has an error.",
    );
  } else {
    const hit = findProfile(view.effective, currentModelRef(ctx));
    if (view.effective.profiles.length === 0) {
      if (view.effective.activePreset !== undefined) {
        lines.push("No profiles in the active preset (/model-sync add <main> <model>)");
      }
    } else {
      for (const p of view.effective.profiles) {
        lines.push(`  ${hit === p ? "*" : " "} ${p.main} → ${summarizeSubagents(p.subagents)}`);
      }
    }
  }
  if (view.layer.layer === "project") {
    const otherPath = getGlobalConfigPath(ctx.cwd);
    const other = otherPath !== view.layer.path ? readLayer(otherPath) : undefined;
    if (other?.exists) {
      lines.push(`(inactive) global layer: ${otherPath}`);
      if (other.error) lines.push(`  ${other.error}`);
      else {
        const eff = projectActiveProfiles(other.config);
        lines.push(`  Active preset: ${formatActivePreset(other.config, eff)}`);
        if (eff.warning) lines.push(`  ${eff.warning}`);
        for (const w of other.warnings) lines.push(`  Config warning: ${w}`);
        if (eff.profiles.length === 0) lines.push("  No profiles in the inactive layer");
        else for (const p of eff.profiles) lines.push(`      ${p.main} → ${summarizeSubagents(p.subagents)}`);
      }
    }
  }
  notify(ctx, lines.join("\n"));
}

function describeSelector(
  ctx: ExtensionContextLike,
  selector: string,
  adapters: SubagentAdapter[] | undefined,
  snapshot: RegistrySnapshot,
  modelRef: CurrentModelRef | undefined,
): string {
  const host = selectorResolvable(ctx, selector, snapshot);
  const hostText = host === true ? "resolvable" : host === false ? "unresolvable" : "host cannot pre-validate";
  if (adapters === undefined) return ` (${hostText})`;
  if (adapters.length === 0) return ` (${hostText}; no supported subagent plugin is registered)`;
  const accepted = adapters
    .filter((a) => adapterAcceptsSelector(ctx, selector, a, snapshot, modelRef))
    .map((a) => a.id);
  return accepted.length === 0
    ? ` (${hostText}; no installed plugin accepts this selector)`
    : ` (${hostText}; plugins: ${accepted.join(", ")})`;
}

function cmdShow(
  ctx: ExtensionContextLike,
  host: CommandHost,
  snapshot: RegistrySnapshot,
  modelArg?: string,
  agentArg?: string,
): void {
  let requestedRefs: CurrentModelRef[] | undefined;
  let requestedDisplay: string | undefined;
  if (modelArg !== undefined) {
    const parsed = parseSelector(modelArg);
    if (!parsed || parsed.kind !== "reference") return notify(ctx, "Usage: /model-sync show [model] [agent]", "warning");
    requestedRefs = selectorRefs(parsed);
    requestedDisplay = parsed.raw;
  }
  const modelRef = requestedRefs?.[0] ?? currentModelRef(ctx);
  const current = requestedDisplay ?? formatModelRef(modelRef);
  const view = loadActiveLayerView(ctx.cwd, sessionSelection(host.state));
  const lines = [`${requestedRefs ? "Requested" : "Current session"} model: ${current}`];
  if (!appendLayerSummary(lines, view, `Active layer: ${view.layer.layer} (${view.layer.path})`, host.state)) {
    if (!view.exists) lines.push("Nothing to match yet. Create the config with /model-sync add <main> <model>.");
    return notify(ctx, lines.join("\n"));
  }
  const profile = findProfile(view.effective, requestedRefs ? requestedRefs[0] : modelRef);
  if (!profile) {
    lines.push(`No matching profile for ${current}`);
    return notify(ctx, lines.join("\n"));
  }
  lines.push(`Matched profile: main=${profile.main}`);
  if (profile.agentMatch === "case-insensitive") lines.push("Agent matching: case-insensitive");
  const adapters = installedAdapters(readToolInfos(host.pi));
  if (agentArg !== undefined) {
    const selector = pickSubagentSelector(profile, agentArg);
    lines.push(
      selector
        ? `  ${agentArg} → ${selector}${describeSelector(ctx, selector, adapters, snapshot, modelRef)}`
        : `No selector for agent "${agentArg}" under this profile.`,
    );
  } else if (typeof profile.subagents === "string") {
    lines.push(`  * → ${profile.subagents}${describeSelector(ctx, profile.subagents, adapters, snapshot, modelRef)}`);
  } else {
    const cache = new Map<string, string>();
    for (const [agentName, selector] of Object.entries(profile.subagents)) {
      let status = cache.get(selector);
      if (status === undefined) {
        status = describeSelector(ctx, selector, adapters, snapshot, modelRef);
        cache.set(selector, status);
      }
      lines.push(`  ${agentName} → ${selector}${status}`);
    }
  }
  notify(ctx, lines.join("\n"));
}

function cmdStatus(ctx: ExtensionContextLike, host: CommandHost, action?: string): void {
  if (action !== undefined && action !== "off") return notify(ctx, "Usage: /model-sync status [off]", "warning");
  if (action === "off") {
    applyStatus(ctx, host.state, undefined);
    return notify(ctx, "Status bar cleared.");
  }
  const layer = resolveActiveLayer(ctx.cwd);
  const read = readLayer(layer.path);
  const effective = projectActiveProfiles(read.config, sessionSelection(host.state));
  const disk = projectActiveProfiles(read.config);
  const modelRef = currentModelRef(ctx);
  const hit = findProfile(effective, modelRef);
  const lines = [
    "pi-model-sync session status",
    `  Routing: ${host.state.paused ? "paused" : "active"}`,
    `  Session preset: ${host.state.presetOverride ?? "(none)"}`,
    `  Active layer: ${layer.layer} (${layer.path})`,
    `  On-disk active preset: ${formatActivePreset(read.config, disk)}`,
    `  Current model: ${formatModelRef(modelRef)}`,
    `  Matched profile: ${hit ? hit.main : "(none)"}`,
    `  Cached models: ${host.state.availableModels.length}`,
    `  Route log: ${host.state.routeLog.length} entries`,
  ];
  if (read.error || effective.warning) lines.push(`  ${read.error ?? effective.warning}`);
  applyStatus(ctx, host.state, statusText(host.state, disk.activePreset));
  if (!ctx.ui || typeof ctx.ui.setStatus !== "function") lines.push("  This host has no status bar; the report is shown here.");
  notify(ctx, lines.join("\n"));
}

function cmdUseSession(ctx: ExtensionContextLike, host: CommandHost, name: string): void {
  if (name === "off") {
    delete host.state.presetOverride;
    syncStatusBar(ctx, host);
    return notify(ctx, "Session preset override cleared.");
  }
  if (!isValidPresetName(name)) {
    return notify(ctx, `Invalid preset name "${name}". Preset names must be single tokens.`, "warning");
  }
  const target = resolveActiveLayer(ctx.cwd).path;
  const layer = readLayer(target);
  if (layer.error) return notify(ctx, `pi-model-sync: ${layer.error}`, "error");
  const profiles = getPresetProfiles(layer.config, name);
  if (profiles === undefined) {
    return notify(ctx, `Preset "${name}" not found (target: ${target}).\n${availablePresetsHint(layer.config)}`, "warning");
  }
  host.state.presetOverride = name;
  host.state.paused = false;
  syncStatusBar(ctx, host, projectActiveProfiles(layer.config).activePreset);
  const plural = profiles.length === 1 ? "" : "s";
  notify(ctx, `Session preset: ${name} (not saved; ${profiles.length} profile${plural}; target: ${target}).`);
}

function cmdLog(ctx: ExtensionContextLike, host: CommandHost, action?: string): void {
  if (action === "clear") {
    host.state.routeLog.length = 0;
    return notify(ctx, "Session route log cleared.");
  }
  if (action !== undefined) return notify(ctx, "Usage: /model-sync log [clear]", "warning");
  if (host.state.routeLog.length === 0) return notify(ctx, "No routing decisions recorded in this session.");
  const lines = [`pi-model-sync route log (last ${host.state.routeLog.length} of ${ROUTE_LOG_LIMIT}):`];
  for (const e of host.state.routeLog) {
    const time = new Date(e.at).toISOString().slice(11, 19);
    const m = e.main === undefined ? "" : ` main=${e.main}`;
    const s = e.selector === undefined ? "" : ` selector=${e.selector}`;
    const a = e.adapter === undefined ? "" : ` adapter=${e.adapter}`;
    lines.push(`  ${time} ${e.path} ${e.agent}${m}${s}${a} → ${e.outcome}`);
  }
  notify(ctx, lines.join("\n"));
}

function profileProviderRef(parsed: ParsedSelector | undefined): CurrentModelRef | undefined {
  if (parsed?.kind === "reference" && parsed.provider !== undefined) return { provider: parsed.provider.toLowerCase(), id: parsed.id };
  if (parsed?.kind === "glob") {
    const slash = parsed.base.indexOf("/");
    if (slash > 0 && !parsed.base.slice(0, slash).includes("*")) return { provider: parsed.base.slice(0, slash).toLowerCase(), id: "" };
  }
  return undefined;
}

function checkProfiles(
  ctx: ExtensionContextLike,
  preset: string,
  profiles: Profile[],
  installed: SubagentAdapter[] | undefined,
  installedIds: string,
  snapshot: RegistrySnapshot,
  resolvableCache: Map<string, boolean | undefined>,
  acceptsCache: Map<string, boolean>,
  issues: Set<string>,
): void {
  const currentRef = currentModelRef(ctx);
  const checkResolvable = (selector: string): boolean | undefined => {
    if (!resolvableCache.has(selector)) resolvableCache.set(selector, selectorResolvable(ctx, selector, snapshot));
    return resolvableCache.get(selector);
  };
  const checkAccepted = (selector: string, adapter: SubagentAdapter, ref: CurrentModelRef): boolean => {
    const key = `${adapter.id}\0${selector}\0${ref.provider}`;
    let ok = acceptsCache.get(key);
    if (ok === undefined) {
      ok = adapterAcceptsSelector(ctx, selector, adapter, snapshot, ref);
      acceptsCache.set(key, ok);
    }
    return ok;
  };
  for (let index = 0; index < profiles.length; index += 1) {
    const profile = profiles[index]!;
    const parsed = parseSelector(profile.main);
    const isGlob = parsed?.kind === "glob";
    let probeRef: CurrentModelRef | undefined;
    if (parsed?.kind === "reference") probeRef = selectorRefs(parsed)[0];
    else if (isGlob) {
      const probe = parseSelector(profile.main.replace(/\*+/g, "probe"));
      if (probe?.kind === "reference") probeRef = selectorRefs(probe)[0];
    }
    if (probeRef) {
      const earlier = findProfile({ profiles }, probeRef, index);
      if (earlier) {
        issues.add(`Preset "${preset}" profile "${profile.main}" ${isGlob ? "may be shadowed by" : "is shadowed by"} earlier profile "${earlier.main}".`);
      }
    }
    const profileRef = profileProviderRef(parsed);
    const refs: CurrentModelRef[] = profileRef ? [profileRef] : [{ provider: "", id: "" }];
    if (
      profileRef &&
      currentRef &&
      findProfile({ profiles: [profile] }, currentRef) &&
      currentRef.provider.toLowerCase() !== profileRef.provider
    ) {
      refs.push(currentRef);
    }
    const selectors = typeof profile.subagents === "string" ? [profile.subagents] : Object.values(profile.subagents);
    for (const selector of selectors) {
      if (checkResolvable(selector) === false) {
        issues.add(`Preset "${preset}" selector "${selector}" cannot be resolved by this host.`);
      }
      if (installed && installed.length > 0 && !installed.some((a) => refs.every((r) => checkAccepted(selector, a, r)))) {
        issues.add(`Preset "${preset}" selector "${selector}" is not accepted by any installed plugin for tool calls (${installedIds}).`);
      }
    }
    if (typeof profile.subagents !== "string") {
      const byLower = new Map<string, string[]>();
      for (const key of Object.keys(profile.subagents)) {
        const lower = key.toLowerCase();
        const list = byLower.get(lower);
        if (list) list.push(key);
        else byLower.set(lower, [key]);
      }
      for (const keys of byLower.values()) {
        if (keys.length > 1) {
          issues.add(`Preset "${preset}" profile "${profile.main}" has agent keys ${keys.join(", ")} that differ only by case.`);
        }
      }
    }
  }
}

function cmdDoctor(ctx: ExtensionContextLike, host: CommandHost, snapshot: RegistrySnapshot): void {
  const active = resolveActiveLayer(ctx.cwd);
  const layers = [{ label: active.layer, path: active.path }];
  const otherPath = active.layer === "project" ? getGlobalConfigPath(ctx.cwd) : getProjectConfigPath(ctx.cwd);
  if (otherPath !== active.path) layers.push({ label: active.layer === "project" ? "global" : "project", path: otherPath });
  const installed = installedAdapters(readToolInfos(host.pi));
  const installedIds = installed && installed.length > 0 ? installed.map((a) => a.id).join(", ") : "";
  const resolvableCache = new Map<string, boolean | undefined>();
  const acceptsCache = new Map<string, boolean>();
  const issues = new Set<string>();
  const lines = ["pi-model-sync doctor"];
  let activeRead: LayerRead | undefined;
  for (const layer of layers) {
    const read = readLayer(layer.path);
    if (layer.path === active.path && !activeRead) activeRead = read;
    if (!read.exists) {
      lines.push(`${layer.label} (${layer.path}): no file`);
      continue;
    }
    const layerIssues = new Set<string>();
    if (read.error) {
      lines.push(`${layer.label} (${layer.path}): error`);
      layerIssues.add(read.error);
    } else {
      const names = presetNames(read.config);
      const count = names.reduce((sum, n) => sum + (getPresetProfiles(read.config, n)?.length ?? 0), 0);
      lines.push(
        `${layer.label} (${layer.path}): ${names.length} preset${names.length === 1 ? "" : "s"}, ${count} profile${count === 1 ? "" : "s"}`,
      );
      const projected = projectActiveProfiles(read.config);
      if (projected.warning) layerIssues.add(projected.warning);
      for (const w of read.warnings) layerIssues.add(w);
      for (const name of names) {
        checkProfiles(
          ctx,
          name,
          getPresetProfiles(read.config, name) ?? [],
          installed,
          installedIds,
          snapshot,
          resolvableCache,
          acceptsCache,
          layerIssues,
        );
      }
    }
    for (const issue of layerIssues) issues.add(`[${layer.label}] ${issue}`);
  }
  if (
    host.state.presetOverride !== undefined &&
    activeRead &&
    !activeRead.error &&
    getPresetProfiles(activeRead.config, host.state.presetOverride) === undefined
  ) {
    issues.add(`[${active.layer}] Session preset "${host.state.presetOverride}" does not exist in the active layer.`);
  }
  if (issues.size === 0) {
    lines.push("No issues found.");
    return notify(ctx, lines.join("\n"));
  }
  lines.push(`Found ${issues.size} issue${issues.size === 1 ? "" : "s"}:`);
  for (const issue of issues) lines.push(`  - ${issue}`);
  notify(ctx, lines.join("\n"), "warning");
}

function cmdInit(ctx: ExtensionContextLike, target: string, host: CommandHost): void {
  const layer = readLayer(target);
  if (layer.error) {
    return notify(ctx, `Config already exists at ${target} but cannot be parsed: ${layer.error}\nRepair or delete it before running /model-sync init.`, "error");
  }
  if (layer.exists) {
    return notify(ctx, `Config already exists at ${target}. Edit it with /model-sync add <main> <model> or the preset commands.`);
  }
  const modelRef = currentModelRef(ctx);
  if (!modelRef) return notify(ctx, "Cannot determine the current model. Use /model-sync add <main> <model> instead.", "warning");
  const main = formatModelRef(modelRef);
  const presets: PresetMap = Object.create(null) as PresetMap;
  presets.default = [{ main, subagents: main }];
  const msg = `Created starter config at ${target}\n  ${main} → ${main}\nEdit it with /model-sync set <main> <agent> <model>.`;
  saveConfig(ctx, target, { activePreset: "default", presets }, msg, host);
}
