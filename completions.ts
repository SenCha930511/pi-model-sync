import {
  findProfile,
  getGlobalConfigPath,
  getProjectConfigPath,
  isNamedConfig,
  presetNames,
  projectActiveProfiles,
  readLayer,
  resolveActiveLayer,
  summarizeSubagents,
} from "./config";
import type { EffectiveConfig, SessionSelection } from "./config";
import { parseSelector, selectorRefs } from "./resolver";
import { sessionSelection, tokenizeArgs } from "./session";
import type { IndexedModel, SessionState } from "./session";

export interface ArgumentCompletion {
  value: string;
  label: string;
  description?: string;
}

const TOP_LEVEL_COMPLETIONS: ArgumentCompletion[] = [
  { value: "list", label: "list", description: "Show the active layer, active preset, and profiles" },
  { value: "show ", label: "show", description: "Show the current or requested model, matched profile, and selector status" },
  { value: "add ", label: "add", description: "Add/update a profile in the active preset" },
  { value: "set ", label: "set", description: "Set a model for one agent in the active preset" },
  { value: "remove ", label: "remove", description: "Remove a profile or agent entry from the active preset" },
  { value: "move ", label: "move", description: "Reorder a profile in the active preset" },
  { value: "preset ", label: "preset", description: "List, create, copy, rename, use, or remove presets" },
  { value: "status ", label: "status", description: "Show session routing state or clear the status bar" },
  { value: "use-session ", label: "use-session", description: "Route this session with a preset without saving" },
  { value: "pause", label: "pause", description: "Pause routing for this session" },
  { value: "resume", label: "resume", description: "Resume routing for this session" },
  { value: "log ", label: "log", description: "Show or clear recent routing decisions" },
  { value: "doctor", label: "doctor", description: "Check both config layers for problems" },
  { value: "init", label: "init", description: "Create a starter config from the current model" },
  { value: "help", label: "help", description: "Show the top-level usage" },
];

const PRESET_COMPLETIONS: ArgumentCompletion[] = [
  { value: "preset list", label: "list", description: "List presets in the active layer" },
  { value: "preset create ", label: "create", description: "Create an empty inactive preset" },
  { value: "preset copy ", label: "copy", description: "Deep-copy a preset without switching" },
  { value: "preset rename ", label: "rename", description: "Rename a preset without changing its profiles" },
  { value: "preset use ", label: "use", description: "Select the active preset" },
  { value: "preset remove ", label: "remove", description: "Remove an inactive preset" },
  { value: "preset help", label: "help", description: "Show the preset usage" },
];

const TOP_LEVEL_LABELS: ReadonlySet<string> = new Set(TOP_LEVEL_COMPLETIONS.map((i) => i.label));
const PRESET_LABELS: ReadonlySet<string> = new Set(PRESET_COMPLETIONS.map((i) => i.label));
const PRESET_WITH_ARG: ReadonlySet<string> = new Set(["use", "remove", "copy", "rename"]);

const MOVE_POSITIONS: ReadonlyArray<readonly [string, string]> = [
  ["top", "Move to the top"],
  ["bottom", "Move to the bottom"],
  ["up", "Move up one position"],
  ["down", "Move down one position"],
];

interface CompletionContext {
  current: string;
  currentQuoted: boolean;
  beforeCurrent: string;
  commandTokens: string[];
  projectFlagInTokens: boolean;
  useProject: boolean;
  unknownOption: boolean;
  hasHelpFlag: boolean;
  blankToken: boolean;
}

function parseContext(prefix: string): CompletionContext | null {
  const tokens = tokenizeArgs(prefix);
  if (!tokens) return null;
  const trailing = /\s$/.test(prefix);
  const last = tokens[tokens.length - 1];
  const current = trailing ? "" : last?.value ?? "";
  const currentQuoted = !trailing && last?.quoted === true;
  if (!trailing && last) tokens.pop();
  const projectFlagInTokens = tokens.some((t) => !t.quoted && t.value === "--project");
  return {
    current,
    currentQuoted,
    beforeCurrent: trailing ? prefix : last ? prefix.slice(0, last.start) : prefix,
    commandTokens: tokens.filter((t) => t.quoted || t.value !== "--project").map((t) => t.value),
    projectFlagInTokens,
    useProject: projectFlagInTokens || (current === "--project" && !currentQuoted),
    unknownOption: tokens.some(
      (t) => !t.quoted && t.value.startsWith("-") && t.value !== "--project" && t.value !== "--help" && t.value !== "-h",
    ),
    hasHelpFlag: tokens.some((t) => !t.quoted && (t.value === "--help" || t.value === "-h")),
    blankToken:
      tokens.some((t) => t.value.trim() === "") || (currentQuoted && current.trim() === ""),
  };
}

function withProject(value: string, ctx: CompletionContext): string {
  return ctx.useProject ? `${value.trimEnd()} --project${value.endsWith(" ") ? " " : ""}` : value;
}

// Command parser has no escape syntax, so labels containing quotes cannot be offered.
function quoteArg(value: string): string | undefined {
  if (value.includes('"') || value.includes("'")) return undefined;
  return value === "" || /\s/.test(value) || value.startsWith("-") ? `"${value}"` : value;
}

function quoteTokens(tokens: readonly string[]): string | null {
  const parts: string[] = [];
  for (const token of tokens) {
    const q = quoteArg(token);
    if (q === undefined) return null;
    parts.push(q);
  }
  return parts.join(" ");
}

function formatValue(base: string, quoted: string, ctx: CompletionContext, trailing: boolean): string {
  const raw = `${base ? `${base} ` : ""}${quoted}${trailing ? " " : ""}`;
  return ctx.useProject ? `${raw.trimEnd()} --project${trailing ? " " : ""}` : raw;
}

function buildItems(
  entries: ReadonlyArray<readonly [string, string]>,
  prefixTokens: readonly string[],
  current: string,
  ctx: CompletionContext,
  caseInsensitive: boolean,
  trailing: boolean,
): ArgumentCompletion[] | null {
  const base = quoteTokens(prefixTokens);
  if (base === null) return null;
  const needle = caseInsensitive ? current.toLowerCase() : current;
  const items: ArgumentCompletion[] = [];
  for (const [label, description] of entries) {
    if (!(caseInsensitive ? label.toLowerCase() : label).startsWith(needle)) continue;
    const quoted = quoteArg(label);
    if (quoted === undefined) continue;
    items.push({ value: formatValue(base, quoted, ctx, trailing), label, description });
  }
  return items.length > 0 ? items : null;
}

function getModelIndex(state: SessionState): { all: IndexedModel[]; byChar: Map<string, IndexedModel[]> } {
  if (state.availableModelsIndex) return state.availableModelsIndex;
  const all: IndexedModel[] = [];
  const byChar = new Map<string, IndexedModel[]>();
  for (const id of state.availableModels) {
    const quoted = quoteArg(id);
    if (quoted === undefined) continue;
    const lower = id.toLowerCase();
    const item: IndexedModel = { id, lower, quoted };
    all.push(item);
    const ch = lower[0];
    if (ch !== undefined) {
      const bucket = byChar.get(ch);
      if (bucket) bucket.push(item);
      else byChar.set(ch, [item]);
    }
  }
  const index = { all, byChar };
  state.availableModelsIndex = index;
  return index;
}

interface EffectiveLayerInfo {
  config: EffectiveConfig;
  active: string | undefined;
  allPresets: string[];
}

function readEffective(path: string, selection?: SessionSelection): EffectiveLayerInfo | null {
  const layer = readLayer(path);
  if (!layer.exists || layer.error) return null;
  return {
    config: projectActiveProfiles(layer.config, selection),
    active: isNamedConfig(layer.config) ? layer.config.activePreset : "default",
    allPresets: presetNames(layer.config),
  };
}

function subagentCompletionEntries(
  subagents: string | Record<string, string>,
  includeDefaultWhenString: boolean,
): Array<readonly [string, string]> {
  if (typeof subagents === "string") {
    return includeDefaultWhenString ? [["*", `profile default → ${subagents}`]] : [];
  }
  return Object.entries(subagents).map(([k, v]) => [k, k === "*" ? `profile default → ${v}` : `→ ${v}`]);
}

function modelItems(
  current: string,
  base: string[],
  ctx: CompletionContext,
  state: SessionState,
  trailing = false,
): ArgumentCompletion[] | null {
  if (state.availableModels.length === 0) return null;
  const quotedBase = quoteTokens(base);
  if (quotedBase === null) return null;
  const index = getModelIndex(state);
  const needle = current.toLowerCase();
  const candidates = needle ? index.byChar.get(needle[0]!) ?? [] : index.all;
  const items: ArgumentCompletion[] = [];
  for (let i = 0; i < candidates.length && items.length < 30; i += 1) {
    const entry = candidates[i]!;
    if (needle && !entry.lower.startsWith(needle)) continue;
    items.push({
      value: formatValue(quotedBase, entry.quoted, ctx, trailing),
      label: entry.id,
      description: "available model",
    });
  }
  return items.length > 0 ? items : null;
}

function profileItems(
  sub: string,
  rest: string[],
  current: string,
  ctx: CompletionContext,
  state: SessionState,
): ArgumentCompletion[] | null {
  const cwd = state.cwd ?? process.cwd();
  const info = readEffective(ctx.useProject ? getProjectConfigPath(cwd) : getGlobalConfigPath(cwd));
  if (!info || info.config.warning || !info.config.activePreset) return null;
  if (rest.length === 0) {
    const needle = current.toLowerCase();
    const items: ArgumentCompletion[] = [];
    for (const p of info.config.profiles) {
      if (needle && !p.main.toLowerCase().startsWith(needle)) continue;
      const quoted = quoteArg(p.main);
      if (quoted === undefined) continue;
      items.push({
        value: formatValue(sub, quoted, ctx, true),
        label: p.main,
        description: summarizeSubagents(p.subagents),
      });
    }
    return items.length > 0 ? items : null;
  }
  if (rest.length !== 1 || !rest[0]) return null;
  const profile = info.config.profiles.find((item) => item.main.toLowerCase() === rest[0]!.toLowerCase());
  if (!profile) return null;
  if (sub === "move") return buildItems(MOVE_POSITIONS, ["move", profile.main], current, ctx, false, false);
  if (sub !== "set" && sub !== "remove") return null;
  return buildItems(
    subagentCompletionEntries(profile.subagents, sub === "set"),
    [sub, profile.main],
    current,
    ctx,
    false,
    sub === "set",
  );
}

function showAgentItems(
  rest: string[],
  current: string,
  ctx: CompletionContext,
  state: SessionState,
): ArgumentCompletion[] | null {
  const modelArg = rest[0];
  if (!modelArg) return null;
  const parsed = parseSelector(modelArg);
  if (!parsed || parsed.kind !== "reference") return null;
  const info = readEffective(resolveActiveLayer(state.cwd ?? process.cwd()).path, sessionSelection(state));
  if (!info || info.config.warning || !info.config.activePreset) return null;
  const profile = findProfile(info.config, selectorRefs(parsed)[0]);
  if (!profile) return null;
  return buildItems(subagentCompletionEntries(profile.subagents, true), ["show", modelArg], current, ctx, true, false);
}

export function modelSyncArgumentCompletions(argumentPrefix: string, state: SessionState): ArgumentCompletion[] | null {
  try {
    const ctx = parseContext(argumentPrefix);
    if (!ctx || ctx.unknownOption || ctx.blankToken || ctx.hasHelpFlag) return null;
    const { current, beforeCurrent, commandTokens, projectFlagInTokens } = ctx;
    if (current.startsWith("-") && !ctx.currentQuoted) {
      if (projectFlagInTokens || !"--project".startsWith(current)) return null;
      const [flagSub, flagAction] = commandTokens;
      if (flagSub !== undefined && !TOP_LEVEL_LABELS.has(flagSub)) return null;
      if (flagSub === "preset" && flagAction !== undefined && !PRESET_LABELS.has(flagAction)) return null;
      return [{ value: `${beforeCurrent}--project`, label: "--project", description: "Target the project config" }];
    }
    const [sub, ...rest] = commandTokens;
    const cwd = state.cwd ?? process.cwd();
    const filterStatic = (list: ArgumentCompletion[]): ArgumentCompletion[] | null => {
      const items = list.filter((i) => i.label.startsWith(current));
      return items.length > 0 ? items.map((i) => ({ ...i, value: withProject(i.value, ctx) })) : null;
    };
    if (!sub) return filterStatic(TOP_LEVEL_COMPLETIONS);
    if (sub === "preset") {
      const [action, ...actionArgs] = rest;
      if (!action) return filterStatic(PRESET_COMPLETIONS);
      if (!PRESET_WITH_ARG.has(action) || actionArgs.length > 0) return null;
      const info = readEffective(ctx.useProject ? getProjectConfigPath(cwd) : getGlobalConfigPath(cwd));
      if (!info) return null;
      const desc = (n: string): string => {
        if (n !== info.active) return "preset";
        if (action === "use") return "already active";
        if (action === "remove") return "active; switch away before removing";
        return "active preset";
      };
      const entries = info.allPresets.map((n) => [n, desc(n)] as const);
      return buildItems(entries, ["preset", action], current, ctx, false, action === "copy" || action === "rename");
    }
    if (sub === "use-session") {
      if (rest.length > 0) return null;
      const info = readEffective(resolveActiveLayer(cwd).path);
      if (!info) return null;
      const entries: Array<readonly [string, string]> = [
        ["off", "Clear the session override"],
        ...info.allPresets.map((n) => [n, n === info.active ? "on-disk active preset" : "preset"] as const),
      ];
      return buildItems(entries, ["use-session"], current, ctx, false, false);
    }
    if (sub === "log" && rest.length === 0) {
      if (!"clear".startsWith(current)) return null;
      return [{ value: withProject("log clear", ctx), label: "clear", description: "Clear the session route log" }];
    }
    if (sub === "status" && rest.length === 0) {
      if (!"off".startsWith(current)) return null;
      return [{ value: withProject("status off", ctx), label: "off", description: "Clear the status bar" }];
    }
    if (sub === "show") {
      if (rest.length === 0) return modelItems(current, commandTokens, ctx, state);
      return rest.length === 1 ? showAgentItems(rest, current, ctx, state) : null;
    }
    if (sub === "add") {
      if (rest.length > 1) return null;
      if (rest.length > 0) return modelItems(current, commandTokens, ctx, state);
      const a = profileItems(sub, rest, current, ctx, state) ?? [];
      const b = modelItems(current, commandTokens, ctx, state, true) ?? [];
      const seen = new Set<string>();
      const merged = [...a, ...b].filter((item) => {
        if (seen.has(item.label)) return false;
        seen.add(item.label);
        return true;
      });
      return merged.length > 0 ? merged : null;
    }
    if (sub === "set") {
      if (rest.length > 2) return null;
      return rest.length < 2
        ? profileItems(sub, rest, current, ctx, state)
        : modelItems(current, commandTokens, ctx, state);
    }
    return sub === "remove" || sub === "move" ? profileItems(sub, rest, current, ctx, state) : null;
  } catch {
    return null;
  }
}
