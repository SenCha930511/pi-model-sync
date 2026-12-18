/**
 * `/model-sync` command dispatch, writes, and display.
 */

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
import type {
  CurrentModelRef,
  EffectiveConfig,
  LayerRead,
  ModelSyncConfig,
  PresetMap,
  Profile,
  SessionSelection,
} from "./config";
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
import {
  applyStatus,
  notify,
  refreshSessionCache,
  ROUTE_LOG_LIMIT,
  sessionSelection,
  statusText,
  tokenizeArgs,
} from "./session";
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

function rejectExtra(ctx: ExtensionContextLike, rest: string[], label: string, usage: string): boolean {
  if (rest.length === 0) return false;
  notify(ctx, `Unexpected argument for ${label}: ${rest[0]}\n${usage}`, "warning");
  return true;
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
  const allowedFlags = new Set(["--project", "--help", "-h"]);
  const invalid = tokens.find((t) => !t.quoted && t.value.startsWith("-") && !allowedFlags.has(t.value))?.value;
  if (invalid !== undefined) return notify(ctx, `Unknown option "${invalid}".\n${USAGE}`, "warning");
  const hasFlag = (name: string): boolean => tokens.some((t) => !t.quoted && t.value === name);
  const useProject = hasFlag("--project");
  const args = tokens.filter((t) => t.quoted || !allowedFlags.has(t.value)).map((t) => t.value);
  const [sub, ...rest] = args;
  if (hasFlag("--help") || hasFlag("-h")) return notify(ctx, sub === "preset" ? PRESET_USAGE : USAGE);
  const target = useProject ? getProjectConfigPath(ctx.cwd) : getGlobalConfigPath(ctx.cwd);
  refreshSessionCache(ctx, host.state);

  if (sub === undefined || sub === "list") {
    if (!rejectExtra(ctx, rest, "list", USAGE)) cmdList(ctx, host);
    return;
  }
  if (sub === "") return notify(ctx, USAGE, "warning");
  if (sub === "show") {
    const parsed = trimmedArgs(rest, 0, 2);
    if (!parsed) return notify(ctx, `Usage: /model-sync show [model] [agent]\n${USAGE}`, "warning");
    return cmdShow(ctx, host, parsed[0], parsed[1]);
  }
  if (sub === "add") {
    const parsed = trimmedArgs(rest, 2, 2);
    if (!parsed) return notify(ctx, "Usage: /model-sync add <main> <model>", "warning");
    return cmdAdd(ctx, target, host, parsed[0]!, parsed[1]!);
  }
  if (sub === "set") {
    const parsed = trimmedArgs(rest, 3, 3);
    if (!parsed) return notify(ctx, "Usage: /model-sync set <main> <agent> <model>", "warning");
    return cmdSet(ctx, target, host, parsed[0]!, parsed[1]!, parsed[2]!);
  }
  if (sub === "remove") {
    const parsed = trimmedArgs(rest, 1, 2);
    if (!parsed) return notify(ctx, "Usage: /model-sync remove <main> [agent]", "warning");
    return cmdRemove(ctx, target, host, parsed[0]!, parsed[1]);
  }
  if (sub === "move") {
    const parsed = trimmedArgs(rest, 2, 2);
    if (!parsed) return notify(ctx, "Usage: /model-sync move <main> <top|bottom|up|down>", "warning");
    return cmdMove(ctx, target, host, parsed[0]!, parsed[1]!);
  }
  if (sub === "preset") return handlePresetCommand(ctx, target, host, rest);
  if (sub === "status") {
    if (rest.length > 1) return notify(ctx, "Usage: /model-sync status [off]", "warning");
    return cmdStatus(ctx, host, rest[0]);
  }
  if (sub === "use-session") {
    if (rest.length !== 1 || !rest[0]) return notify(ctx, "Usage: /model-sync use-session <preset|off>", "warning");
    return cmdUseSession(ctx, host, rest[0]);
  }
  if (sub === "pause" || sub === "resume") {
    if (rest.length > 0) return notify(ctx, `Usage: /model-sync ${sub}`, "warning");
    return cmdPauseResume(ctx, host, sub === "pause");
  }
  if (sub === "log") {
    if (rest.length > 1) return notify(ctx, "Usage: /model-sync log [clear]", "warning");
    return cmdLog(ctx, host, rest[0]);
  }
  if (sub === "doctor") {
    if (rest.length > 0) return notify(ctx, "Usage: /model-sync doctor", "warning");
    return cmdDoctor(ctx, host);
  }
  if (sub === "init") {
    if (rest.length > 0) return notify(ctx, "Usage: /model-sync init", "warning");
    return cmdInit(ctx, useProject ? target : resolveActiveLayer(ctx.cwd).path, host);
  }
  if (sub === "help") {
    if (!rejectExtra(ctx, rest, "help", USAGE)) notify(ctx, USAGE);
    return;
  }
  notify(ctx, USAGE);
}

async function handlePresetCommand(
  ctx: ExtensionContextLike,
  target: string,
  host: CommandHost,
  args: string[],
): Promise<void> {
  const [action, ...rest] = args;
  if (!action) return notify(ctx, PRESET_USAGE);
  if (action === "list") {
    if (!rejectExtra(ctx, rest, "preset list", PRESET_USAGE)) cmdPresetList(ctx, host);
    return;
  }
  if (action === "help") {
    if (!rejectExtra(ctx, rest, "preset help", PRESET_USAGE)) notify(ctx, PRESET_USAGE);
    return;
  }
  if (action === "create" || action === "remove") {
    if (rest.length !== 1 || !rest[0]) return notify(ctx, `Usage: /model-sync preset ${action} <name>`, "warning");
    return action === "create" ? cmdPresetCreate(ctx, target, host, rest[0]) : cmdPresetRemove(ctx, target, host, rest[0]);
  }
  if (action === "copy") {
    if (rest.length !== 2 || !rest[0] || !rest[1]) return notify(ctx, "Usage: /model-sync preset copy <source> <name>", "warning");
    return cmdPresetCopy(ctx, target, host, rest[0], rest[1]);
  }
  if (action === "rename") {
    if (rest.length !== 2 || !rest[0] || !rest[1]) return notify(ctx, "Usage: /model-sync preset rename <old> <new>", "warning");
    return cmdPresetRename(ctx, target, host, rest[0], rest[1]);
  }
  if (action === "use") {
    if (rest.length > 1) return notify(ctx, "Usage: /model-sync preset use [name]", "warning");
    return cmdPresetUse(ctx, target, host, rest[0]);
  }
  notify(ctx, `Unknown preset command: ${action}\n${PRESET_USAGE}`, "warning");
}

function syncStatusBar(ctx: ExtensionContextLike, host: CommandHost, diskPreset?: string): void {
  if (!host.state.statusVisible) return;
  const activePreset = diskPreset ?? loadActiveLayerView(ctx.cwd).effective.activePreset;
  applyStatus(ctx, host.state, statusText(host.state, activePreset));
}

function saveConfig(ctx: ExtensionContextLike, target: string, config: ModelSyncConfig, message: string, host: CommandHost): void {
  writeConfig(target, config);
  const active = resolveActiveLayer(ctx.cwd);
  const shadow =
    active.layer === "project" && target !== active.path
      ? `\nNote: the project config (${active.path}) overrides the global config. Add --project to edit it.`
      : "";
  notify(ctx, `${message}${shadow}`);
  syncStatusBar(ctx, host);
}

function loadForWrite(ctx: ExtensionContextLike, target: string): ModelSyncConfig | null {
  const layer = readLayer(target);
  if (layer.error) {
    notify(ctx, `pi-model-sync: ${layer.error}\nRepair or delete this file before running a write command.`, "error");
    return null;
  }
  if (layer.warnings.length > 0) {
    notify(
      ctx,
      `pi-model-sync: config warnings:\n${layer.warnings.join("\n")}\nThese entries will be dropped when the file is rewritten.`,
      "warning",
    );
  }
  return cloneConfig(layer.config);
}

function availablePresetsHint(config: ModelSyncConfig): string {
  const names = presetNames(config);
  return names.length === 0
    ? "No presets yet (/model-sync preset create <name>)."
    : `Available presets: ${names.join(", ")}. Run /model-sync preset use <name> to select one.`;
}

function loadActiveForWrite(
  ctx: ExtensionContextLike,
  target: string,
  host: CommandHost,
): { config: ModelSyncConfig; profiles: Profile[] } | null {
  const config = loadForWrite(ctx, target);
  if (!config) return null;
  const effective = projectActiveProfiles(config);
  if (effective.warning || !effective.activePreset) {
    const warning = effective.warning ?? "No active preset is selected; no profiles are active.";
    notify(ctx, `pi-model-sync: ${warning}\n${availablePresetsHint(config)}\nNo changes were written (target: ${target}).`, "warning");
    return null;
  }
  if (host.state.paused) {
    notify(ctx, "Routing is paused for this session; this write still targets the on-disk active preset.");
  } else if (host.state.presetOverride !== undefined) {
    notify(ctx, `Session preset "${host.state.presetOverride}" is active; this write still targets the on-disk active preset.`);
  }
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
    for (const profile of profiles) {
      const earlier = parseSelector(profile.main);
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
  const { config, profiles } = loaded;
  const index = findProfileIndexByMain(profiles, main);
  let note = "";
  if (index >= 0) {
    const existing = profiles[index]!;
    if (typeof existing.subagents !== "string" && Object.keys(existing.subagents).some((k) => k !== "*")) {
      note = "\nNote: replaced the existing per-agent entries for this profile.";
    }
    existing.main = main;
    existing.subagents = model;
  } else {
    note = shadowWarning(profiles, main);
    profiles.push({ main, subagents: model });
  }
  saveConfig(ctx, target, config, `Saved to ${target}\n  ${main} → ${model}${note}`, host);
}

function cmdSet(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, agent: string, model: string): void {
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const { config, profiles } = loaded;
  const index = findProfileIndexByMain(profiles, main);
  const existing = index >= 0 ? profiles[index] : undefined;
  const shadow = existing ? "" : shadowWarning(profiles, main);
  const profile: Profile = existing ?? { main, subagents: agent === "*" ? model : cloneSubagentMap({}) };
  profile.main = main;
  if (agent === "*") {
    if (typeof profile.subagents === "string") {
      profile.subagents = model;
    } else {
      const map = cloneSubagentMap(profile.subagents);
      map["*"] = model;
      profile.subagents = Object.keys(map).some((k) => k !== "*") ? map : model;
    }
  } else {
    const map = cloneSubagentMap(typeof profile.subagents === "string" ? { "*": profile.subagents } : profile.subagents);
    map[agent] = model;
    profile.subagents = map;
  }
  if (!existing) profiles.push(profile);
  saveConfig(ctx, target, config, `Saved to ${target}\n  ${main} → ${summarizeSubagents(profile.subagents)}${shadow}`, host);
}

function cmdRemove(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, agent: string | undefined): void {
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const { config, profiles } = loaded;
  const index = findProfileIndexByMain(profiles, main);
  if (index < 0) return notify(ctx, `No profile found for main ${main} (target: ${target})`, "warning");
  const profile = profiles[index]!;
  if (agent !== undefined) {
    if (typeof profile.subagents === "string") {
      return notify(ctx, `This profile has a single default model; use /model-sync remove ${main}`, "warning");
    }
    if (!Object.hasOwn(profile.subagents, agent)) {
      const available = Object.keys(profile.subagents).join(", ");
      return notify(
        ctx,
        `Profile ${main} has no entry for agent "${agent}"${available ? `\nAvailable agents: ${available}` : ""}`,
        "warning",
      );
    }
    const map = cloneSubagentMap(profile.subagents);
    delete map[agent];
    const keys = Object.keys(map);
    if (keys.length === 0) profiles.splice(index, 1);
    else if (keys.length === 1 && keys[0] === "*" && map["*"] !== undefined) profile.subagents = map["*"];
    else profile.subagents = map;
  } else {
    profiles.splice(index, 1);
  }
  saveConfig(ctx, target, config, `Saved to ${target}`, host);
}

function cmdMove(ctx: ExtensionContextLike, target: string, host: CommandHost, main: string, position: string): void {
  if (!MOVE_POSITIONS.has(position)) return notify(ctx, "Usage: /model-sync move <main> <top|bottom|up|down>", "warning");
  const loaded = loadActiveForWrite(ctx, target, host);
  if (!loaded) return;
  const { config, profiles } = loaded;
  const index = findProfileIndexByMain(profiles, main);
  if (index < 0) return notify(ctx, `No profile found for main ${main} (target: ${target})`, "warning");
  const targetIndex =
    position === "top" ? 0 : position === "bottom" ? profiles.length - 1 : position === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= profiles.length || targetIndex === index) {
    const edge = position === "up" || position === "top" ? "top" : "bottom";
    return notify(ctx, `Profile ${main} is already at the ${edge} of the active preset (target: ${target}).`, "warning");
  }
  const removed = profiles.splice(index, 1);
  profiles.splice(targetIndex, 0, ...removed);
  saveConfig(ctx, target, config, `Moved profile ${main} to position ${targetIndex + 1} of ${profiles.length} (${target}).`, host);
}

function checkPresetName(ctx: ExtensionContextLike, name: string): boolean {
  if (isValidPresetName(name)) return true;
  notify(ctx, `Invalid preset name "${name}". Preset names must be single tokens.`, "warning");
  return false;
}

function legacyConvertedNote(profiles: Profile[]): string {
  return profiles.length > 0 ? `\nLegacy profiles moved to preset "default" (active).` : `\nActive preset: default.`;
}

function presetNotFound(ctx: ExtensionContextLike, target: string, config: ModelSyncConfig, name: string): void {
  const hint = isNamedConfig(config) ? `\n${availablePresetsHint(config)}` : " Available presets: default";
  const msg = isNamedConfig(config)
    ? `Preset "${name}" not found (target: ${target}).${hint}`
    : `Preset "${name}" not found. Available presets: default (target: ${target}).`;
  notify(ctx, msg, "warning");
}

function cmdPresetCreate(ctx: ExtensionContextLike, target: string, host: CommandHost, name: string): void {
  if (!checkPresetName(ctx, name)) return;
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") {
      return notify(ctx, `Preset "default" is the virtual legacy preset and cannot be created (target: ${target}).`, "warning");
    }
    const converted = toPresetConfig(config);
    converted.presets[name] = [];
    return saveConfig(ctx, target, converted, `Created preset "${name}" (inactive) in ${target}${legacyConvertedNote(config.profiles)}`, host);
  }
  if (Object.hasOwn(config.presets, name)) return notify(ctx, `Preset "${name}" already exists (target: ${target}).`, "warning");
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
    return saveConfig(
      ctx,
      target,
      converted,
      `Copied preset "default" to "${name}" (inactive) in ${target}${legacyConvertedNote(config.profiles)}`,
      host,
    );
  }
  if (Object.hasOwn(config.presets, name)) return notify(ctx, `Preset "${name}" already exists (target: ${target}).`, "warning");
  const sourceProfiles = getPresetProfiles(config, source);
  if (!sourceProfiles) return presetNotFound(ctx, target, config, source);
  config.presets[name] = cloneProfiles(sourceProfiles);
  saveConfig(ctx, target, config, `Copied preset "${source}" to "${name}" (inactive) in ${target}`, host);
}

async function cmdPresetUse(ctx: ExtensionContextLike, target: string, host: CommandHost, requestedName?: string): Promise<void> {
  let name = requestedName;
  if (name === undefined) {
    const layer = readLayer(target);
    if (layer.error) return notify(ctx, `pi-model-sync: ${layer.error}`, "error");
    const names = presetNames(layer.config);
    if (names.length === 0) return notify(ctx, `No presets yet (/model-sync preset create <name>).`, "warning");
    if (!ctx.hasUI || !ctx.ui || typeof ctx.ui.select !== "function") return notify(ctx, "Usage: /model-sync preset use <name>", "warning");
    const selected = await ctx.ui.select("Select a preset", names);
    if (selected === undefined || selected.trim() === "") return;
    name = selected.trim();
  }
  if (!checkPresetName(ctx, name)) return;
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
  if (!checkPresetName(ctx, name)) return;
  const config = loadForWrite(ctx, target);
  if (!config) return;
  if (!isNamedConfig(config)) {
    if (name === "default") return notify(ctx, `Cannot remove the active virtual legacy preset "default" (target: ${target}).`, "warning");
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

function cmdPresetRename(ctx: ExtensionContextLike, target: string, host: CommandHost, oldName: string, newName: string): void {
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
    return saveConfig(ctx, target, { activePreset: newName, presets: renamed }, `Renamed preset "default" to "${newName}" (active) in ${target}.`, host);
  }
  if (getPresetProfiles(config, oldName) === undefined) return presetNotFound(ctx, target, config, oldName);
  if (oldName === newName) return notify(ctx, `Preset "${oldName}" is already named that (target: ${target}).`);
  if (getPresetProfiles(config, newName) !== undefined) return notify(ctx, `Preset "${newName}" already exists (target: ${target}).`, "warning");
  const presets: PresetMap = Object.create(null) as PresetMap;
  for (const [name, list] of Object.entries(config.presets)) presets[name === oldName ? newName : name] = list;
  config.presets = presets;
  if (config.activePreset === oldName) config.activePreset = newName;
  const activeNote = config.activePreset === newName ? " (active)" : "";
  saveConfig(ctx, target, config, `Renamed preset "${oldName}" to "${newName}"${activeNote} (${target}).`, host);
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
  return { layer, config: read.config, effective: projectActiveProfiles(read.config, selection), error: read.error, exists: read.exists, warnings: read.warnings };
}

function formatActivePreset(config: ModelSyncConfig, effective: EffectiveConfig): string {
  if (!effective.activePreset) return "(none)";
  return isNamedConfig(config) ? effective.activePreset : `${effective.activePreset} (legacy)`;
}

function appendLayerSummary(lines: string[], view: LayerView, header: string, state: SessionState): boolean {
  lines.push(header);
  if (!view.exists) {
    lines.push("No config file yet.");
    if (state.paused) lines.push("Session routing: paused");
    else if (state.presetOverride !== undefined) lines.push(`Session preset: ${state.presetOverride} (not saved)`);
    return false;
  }
  if (view.error) {
    lines.push(view.error);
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
  const ok = appendLayerSummary(lines, view, `pi-model-sync active layer: ${view.layer.layer} (${view.layer.path})`, host.state);
  if (!ok) {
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
  const ok = appendLayerSummary(lines, view, `pi-model-sync active layer: ${view.layer.layer} (${view.layer.path})`, host.state);
  if (!ok) {
    lines.push(
      !view.exists
        ? "No profiles yet. Create the config with /model-sync add <main> <model>."
        : "No profiles are active because the active config has an error.",
    );
  } else {
    const hit = findProfile(view.effective, currentModelRef(ctx));
    if (view.effective.profiles.length === 0) {
      if (view.effective.activePreset !== undefined) lines.push("No profiles in the active preset (/model-sync add <main> <model>)");
    } else {
      for (const p of view.effective.profiles) lines.push(`  ${hit === p ? "*" : " "} ${p.main} → ${summarizeSubagents(p.subagents)}`);
    }
  }
  if (view.layer.layer === "project") {
    const otherPath = getGlobalConfigPath(ctx.cwd);
    if (otherPath !== view.layer.path) {
      const other = readLayer(otherPath);
      if (other.exists) {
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
  const accepted = adapters.filter((a) => adapterAcceptsSelector(ctx, selector, a, snapshot, modelRef)).map((a) => a.id);
  return accepted.length === 0
    ? ` (${hostText}; no installed plugin accepts this selector)`
    : ` (${hostText}; plugins: ${accepted.join(", ")})`;
}

function cmdShow(ctx: ExtensionContextLike, host: CommandHost, modelArg?: string, agentArg?: string): void {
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
  const ok = appendLayerSummary(lines, view, `Active layer: ${view.layer.layer} (${view.layer.path})`, host.state);
  if (!ok) {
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
  const snapshot = createRegistrySnapshot();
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
  const diskEffective = projectActiveProfiles(read.config);
  const modelRef = currentModelRef(ctx);
  const hit = findProfile(effective, modelRef);
  const lines = [
    "pi-model-sync session status",
    `  Routing: ${host.state.paused ? "paused" : "active"}`,
    `  Session preset: ${host.state.presetOverride ?? "(none)"}`,
    `  Active layer: ${layer.layer} (${layer.path})`,
    `  On-disk active preset: ${formatActivePreset(read.config, diskEffective)}`,
    `  Current model: ${formatModelRef(modelRef)}`,
    `  Matched profile: ${hit ? hit.main : "(none)"}`,
    `  Cached models: ${host.state.availableModels.length}`,
    `  Route log: ${host.state.routeLog.length} entries`,
  ];
  if (read.error) lines.push(`  ${read.error}`);
  else if (effective.warning) lines.push(`  ${effective.warning}`);
  applyStatus(ctx, host.state, statusText(host.state, diskEffective.activePreset));
  if (!ctx.ui || typeof ctx.ui.setStatus !== "function") lines.push("  This host has no status bar; the report is shown here.");
  notify(ctx, lines.join("\n"));
}

function cmdUseSession(ctx: ExtensionContextLike, host: CommandHost, name: string): void {
  if (name === "off") {
    delete host.state.presetOverride;
    syncStatusBar(ctx, host);
    return notify(ctx, "Session preset override cleared.");
  }
  if (!checkPresetName(ctx, name)) return;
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
  notify(ctx, `Session preset: ${name} (not saved; ${profiles.length} profile${profiles.length === 1 ? "" : "s"}; target: ${target}).`);
}

function cmdPauseResume(ctx: ExtensionContextLike, host: CommandHost, pause: boolean): void {
  host.state.paused = pause;
  syncStatusBar(ctx, host);
  notify(
    ctx,
    pause
      ? "Routing paused for this session. Run /model-sync resume to re-enable it."
      : host.state.presetOverride === undefined
        ? "Routing resumed for this session."
        : `Routing resumed with session preset "${host.state.presetOverride}".`,
  );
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
  snapshot: RegistrySnapshot,
  issues: Set<string>,
): void {
  const currentRef = currentModelRef(ctx);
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
      const earlier = findProfile({ profiles: profiles.slice(0, index) }, probeRef);
      if (earlier) {
        issues.add(`Preset "${preset}" profile "${profile.main}" ${isGlob ? "may be shadowed by" : "is shadowed by"} earlier profile "${earlier.main}".`);
      }
    }
    const profileRef = profileProviderRef(parsed);
    const refs: CurrentModelRef[] = profileRef ? [profileRef] : [{ provider: "", id: "" }];
    if (profileRef && currentRef && findProfile({ profiles: [profile] }, currentRef) && currentRef.provider.toLowerCase() !== profileRef.provider) {
      refs.push(currentRef);
    }
    const selectors = typeof profile.subagents === "string" ? [profile.subagents] : Object.values(profile.subagents);
    for (const selector of selectors) {
      if (selectorResolvable(ctx, selector, snapshot) === false) {
        issues.add(`Preset "${preset}" selector "${selector}" cannot be resolved by this host.`);
      }
      if (installed && installed.length > 0 && !installed.some((a) => refs.every((r) => adapterAcceptsSelector(ctx, selector, a, snapshot, r)))) {
        issues.add(`Preset "${preset}" selector "${selector}" is not accepted by any installed plugin for tool calls (${installed.map((a) => a.id).join(", ")}).`);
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
        if (keys.length > 1) issues.add(`Preset "${preset}" profile "${profile.main}" has agent keys ${keys.join(", ")} that differ only by case.`);
      }
    }
  }
}

function cmdDoctor(ctx: ExtensionContextLike, host: CommandHost): void {
  const active = resolveActiveLayer(ctx.cwd);
  const layers = [{ label: active.layer, path: active.path }];
  const otherPath = active.layer === "project" ? getGlobalConfigPath(ctx.cwd) : getProjectConfigPath(ctx.cwd);
  if (otherPath !== active.path) layers.push({ label: active.layer === "project" ? "global" : "project", path: otherPath });
  const installed = installedAdapters(readToolInfos(host.pi));
  const snapshot = createRegistrySnapshot();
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
      lines.push(`${layer.label} (${layer.path}): ${names.length} preset${names.length === 1 ? "" : "s"}, ${count} profile${count === 1 ? "" : "s"}`);
      const projected = projectActiveProfiles(read.config);
      if (projected.warning) layerIssues.add(projected.warning);
      for (const w of read.warnings) layerIssues.add(w);
      for (const name of names) checkProfiles(ctx, name, getPresetProfiles(read.config, name) ?? [], installed, snapshot, layerIssues);
    }
    for (const issue of layerIssues) issues.add(`[${layer.label}] ${issue}`);
  }
  if (host.state.presetOverride !== undefined && activeRead && !activeRead.error && getPresetProfiles(activeRead.config, host.state.presetOverride) === undefined) {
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
  saveConfig(ctx, target, { activePreset: "default", presets }, `Created starter config at ${target}\n  ${main} → ${main}\nEdit it with /model-sync set <main> <agent> <model>.`, host);
}
