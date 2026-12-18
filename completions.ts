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
import type { EffectiveConfig } from "./config";
import { parseSelector, selectorRefs } from "./resolver";
import { sessionSelection, tokenizeArgs } from "./session";
import type { SessionState } from "./session";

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
    unknownOption: tokens.some((t) => !t.quoted && t.value.startsWith("-") && t.value !== "--project" && t.value !== "--help" && t.value !== "-h"),
    hasHelpFlag: tokens.some((t) => !t.quoted && (t.value === "--help" || t.value === "-h")),
    blankToken: tokens.some((t) => t.value.trim() === "") || (currentQuoted && current.trim() === ""),
  };
}

function withProject(value: string, ctx: CompletionContext): string {
  if (!ctx.useProject) return value;
  return `${value.trimEnd()} --project${value.endsWith(" ") ? " " : ""}`;
}

// Command parser has no escape syntax, so labels containing quotes cannot be offered.
function quoteArg(value: string): string | undefined {
  if (value.includes('"') || value.includes("'")) return undefined;
  return value === "" || /\s/.test(value) || value.startsWith("-") ? `"${value}"` : value;
}

function buildItems(
  entries: ReadonlyArray<readonly [string, string]>,
  prefixTokens: readonly string[],
  current: string,
  ctx: CompletionContext,
  caseInsensitive: boolean,
  trailing: boolean,
  limit = Infinity,
): ArgumentCompletion[] | null {
  const quotedBase = prefixTokens.map(quoteArg);
  if (quotedBase.some((token) => token === undefined)) return null;
  const base = quotedBase.join(" ");
  const needle = caseInsensitive ? current.toLowerCase() : current;
  const items: ArgumentCompletion[] = [];
  for (const [label, description] of entries) {
    if (items.length >= limit) break;
    const target = caseInsensitive ? label.toLowerCase() : label;
    if (!target.startsWith(needle)) continue;
    const quoted = quoteArg(label);
    if (quoted === undefined) continue;
    items.push({
      value: withProject(`${base ? `${base} ` : ""}${quoted}${trailing ? " " : ""}`, ctx),
      label,
      description,
    });
  }
  return items.length > 0 ? items : null;
}

function targetPath(useProject: boolean, state: SessionState): string {
  const cwd = state.cwd ?? process.cwd();
  return useProject ? getProjectConfigPath(cwd) : getGlobalConfigPath(cwd);
}

function readEffective(path: string, selection?: ReturnType<typeof sessionSelection>): { config: EffectiveConfig; active: string | undefined; allPresets: string[] } | null {
  const layer = readLayer(path);
  if (!layer.exists || layer.error) return null;
  const config = projectActiveProfiles(layer.config, selection);
  const active = isNamedConfig(layer.config) ? layer.config.activePreset : "default";
  return { config, active, allPresets: presetNames(layer.config) };
}

function modelItems(current: string, base: string[], ctx: CompletionContext, state: SessionState, trailing = false): ArgumentCompletion[] | null {
  if (state.availableModels.length === 0) return null;
  return buildItems(
    state.availableModels.map((id) => [id, "available model"] as const),
    base,
    current,
    ctx,
    true,
    trailing,
    30,
  );
}

function mergeCompletions(first: ArgumentCompletion[] | null, second: ArgumentCompletion[] | null): ArgumentCompletion[] | null {
  const items: ArgumentCompletion[] = [];
  const seen = new Set<string>();
  for (const list of [first, second]) {
    for (const item of list ?? []) {
      if (seen.has(item.label)) continue;
      seen.add(item.label);
      items.push(item);
    }
  }
  return items.length > 0 ? items : null;
}

function profileItems(sub: string, rest: string[], current: string, ctx: CompletionContext, state: SessionState): ArgumentCompletion[] | null {
  const info = readEffective(targetPath(ctx.useProject, state));
  if (!info || info.config.warning || !info.config.activePreset) return null;
  if (rest.length === 0) {
    return buildItems(
      info.config.profiles.map((p) => [p.main, summarizeSubagents(p.subagents)] as const),
      [sub],
      current,
      ctx,
      true,
      true,
    );
  }
  if (rest.length !== 1 || !rest[0]) return null;
  const profile = info.config.profiles.find((item) => item.main.toLowerCase() === rest[0]!.toLowerCase());
  if (!profile) return null;
  if (sub === "move") return buildItems(MOVE_POSITIONS, ["move", profile.main], current, ctx, false, false);
  if (sub !== "set" && sub !== "remove") return null;
  const pairs: Array<readonly [string, string]> =
    typeof profile.subagents === "string"
      ? sub === "set"
        ? [["*", `profile default → ${profile.subagents}`]]
        : []
      : Object.entries(profile.subagents).map(([k, v]) => [k, k === "*" ? `profile default → ${v}` : `→ ${v}`]);
  return buildItems(pairs, [sub, profile.main], current, ctx, false, sub === "set");
}

function showAgentItems(rest: string[], current: string, ctx: CompletionContext, state: SessionState): ArgumentCompletion[] | null {
  const modelArg = rest[0];
  if (!modelArg) return null;
  const parsed = parseSelector(modelArg);
  if (!parsed || parsed.kind !== "reference") return null;
  const info = readEffective(resolveActiveLayer(state.cwd ?? process.cwd()).path, sessionSelection(state));
  if (!info || info.config.warning || !info.config.activePreset) return null;
  const profile = findProfile(info.config, selectorRefs(parsed)[0]);
  if (!profile) return null;
  const subs = profile.subagents;
  const pairs: Array<readonly [string, string]> =
    typeof subs === "string"
      ? [["*", `profile default → ${subs}`]]
      : Object.entries(subs).map(([k, v]) => [k, k === "*" ? `profile default → ${v}` : `→ ${v}`]);
  return buildItems(pairs, ["show", modelArg], current, ctx, true, false);
}

export function modelSyncArgumentCompletions(argumentPrefix: string, state: SessionState): ArgumentCompletion[] | null {
  try {
    const ctx = parseContext(argumentPrefix);
    if (!ctx || ctx.unknownOption || ctx.blankToken || ctx.hasHelpFlag) return null;
    const { current, beforeCurrent, commandTokens, projectFlagInTokens } = ctx;
    if (current.startsWith("-") && !ctx.currentQuoted) {
      if (projectFlagInTokens || !"--project".startsWith(current)) return null;
      const [flagSub, flagAction] = commandTokens;
      if (flagSub !== undefined && !TOP_LEVEL_COMPLETIONS.some((i) => i.label === flagSub)) return null;
      if (flagSub === "preset" && flagAction !== undefined && !PRESET_COMPLETIONS.some((i) => i.label === flagAction)) {
        return null;
      }
      return [{ value: `${beforeCurrent}--project`, label: "--project", description: "Target the project config" }];
    }
    const [sub, ...rest] = commandTokens;
    if (!sub) {
      const items = TOP_LEVEL_COMPLETIONS.filter((i) => i.label.startsWith(current));
      return items.length > 0 ? items.map((i) => ({ ...i, value: withProject(i.value, ctx) })) : null;
    }
    if (sub === "preset") {
      const [action, ...actionArgs] = rest;
      if (!action) {
        const items = PRESET_COMPLETIONS.filter((i) => i.label.startsWith(current));
        return items.length > 0 ? items.map((i) => ({ ...i, value: withProject(i.value, ctx) })) : null;
      }
      if (!["use", "remove", "copy", "rename"].includes(action) || actionArgs.length > 0) return null;
      const info = readEffective(targetPath(ctx.useProject, state));
      if (!info) return null;
      const desc = (name: string): string =>
        name !== info.active
          ? "preset"
          : action === "use"
            ? "already active"
            : action === "remove"
              ? "active; switch away before removing"
              : "active preset";
      return buildItems(
        info.allPresets.map((n) => [n, desc(n)] as const),
        ["preset", action],
        current,
        ctx,
        false,
        action === "copy" || action === "rename",
      );
    }
    if (sub === "use-session") {
      if (rest.length > 0) return null;
      const info = readEffective(resolveActiveLayer(state.cwd ?? process.cwd()).path);
      if (!info) return null;
      const pairs: Array<readonly [string, string]> = [
        ["off", "Clear the session override"],
        ...info.allPresets.map((n) => [n, n === info.active ? "on-disk active preset" : "preset"] as const),
      ];
      return buildItems(pairs, ["use-session"], current, ctx, false, false);
    }
    if (sub === "log" && rest.length === 0) {
      return "clear".startsWith(current)
        ? [{ value: withProject("log clear", ctx), label: "clear", description: "Clear the session route log" }]
        : null;
    }
    if (sub === "status" && rest.length === 0) {
      return "off".startsWith(current)
        ? [{ value: withProject("status off", ctx), label: "off", description: "Clear the status bar" }]
        : null;
    }
    if (sub === "show") {
      return rest.length === 0
        ? modelItems(current, commandTokens, ctx, state)
        : rest.length === 1
          ? showAgentItems(rest, current, ctx, state)
          : null;
    }
    if (sub === "add") {
      if (rest.length > 1) return null;
      return rest.length === 0
        ? mergeCompletions(profileItems(sub, rest, current, ctx, state), modelItems(current, commandTokens, ctx, state, true))
        : modelItems(current, commandTokens, ctx, state);
    }
    if (sub === "set") {
      if (rest.length > 2) return null;
      return rest.length < 2 ? profileItems(sub, rest, current, ctx, state) : modelItems(current, commandTokens, ctx, state);
    }
    if (sub === "remove" || sub === "move") return profileItems(sub, rest, current, ctx, state);
    return null;
  } catch {
    return null;
  }
}
