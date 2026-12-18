import type { SubagentAdapter } from "./adapters";
import type { SessionSelection } from "./config";
import { availableModelIds, formatModelRef, toModelRef } from "./resolver";
import type { ExtensionContextLike, NotifyLevel, RegistrySnapshot } from "./resolver";

export const ROUTE_LOG_LIMIT = 50;

export interface RouteLogEntry {
  at: number;
  path: "spawn" | "tool";
  agent: string;
  main?: string;
  selector?: string;
  adapter?: string;
  outcome: string;
}

export interface ParsedToken {
  value: string;
  start: number;
  quoted: boolean;
}

export interface IndexedModel {
  id: string;
  lower: string;
  quoted: string;
}

export interface SessionState {
  warnedSelectors: Set<string>;
  warnedAdapterConflicts: Set<string>;
  routeLog: RouteLogEntry[];
  presetOverride?: string;
  paused: boolean;
  cwd?: string;
  availableModels: string[];
  availableModelsIndex?: { all: IndexedModel[]; byChar: Map<string, IndexedModel[]> };
  statusVisible: boolean;
}

export function createSessionState(): SessionState {
  return {
    warnedSelectors: new Set(),
    warnedAdapterConflicts: new Set(),
    routeLog: [],
    paused: false,
    availableModels: [],
    statusVisible: false,
  };
}

export function sessionSelection(state: SessionState): SessionSelection {
  if (state.paused) return { paused: true };
  return state.presetOverride === undefined ? {} : { preset: state.presetOverride };
}

export function logRoute(
  state: SessionState,
  path: "spawn" | "tool",
  agent: string,
  outcome: string,
  extra?: { main?: string; selector?: string; adapter?: string },
): void {
  state.routeLog.push({ at: Date.now(), path, agent, outcome, ...extra });
  if (state.routeLog.length > ROUTE_LOG_LIMIT) state.routeLog.shift();
}

export function notify(ctx: ExtensionContextLike, message: string, level: NotifyLevel = "info"): void {
  if (ctx.ui && typeof ctx.ui.notify === "function") ctx.ui.notify(message, level);
}

function warnOnce(ctx: ExtensionContextLike, seen: Set<string>, limit: number, key: string, message: string): void {
  if (ctx.mode !== "tui" || seen.has(key)) return;
  if (seen.size >= limit) seen.clear();
  seen.add(key);
  notify(ctx, message, "warning");
}

export function warnUnresolvableOnce(ctx: ExtensionContextLike, state: SessionState, selector: string, tail: string): void {
  warnOnce(
    ctx,
    state.warnedSelectors,
    256,
    selector,
    `pi-model-sync: selector "${selector}" could not be resolved to an available model; ${tail}`,
  );
}

export function warnAdapterConflictOnce(
  ctx: ExtensionContextLike,
  state: SessionState,
  toolName: string,
  adapters: readonly SubagentAdapter[],
): void {
  const ids = adapters.map((adapter) => adapter.id);
  warnOnce(
    ctx,
    state.warnedAdapterConflicts,
    64,
    `${toolName}:${[...ids].sort().join(",")}`,
    `pi-model-sync: tool "${toolName}" matches multiple subagent adapters (${ids.join(", ")}); skipping model injection`,
  );
}

export function refreshSessionCache(
  ctx: ExtensionContextLike,
  state: SessionState,
  selected?: unknown,
  snapshot?: RegistrySnapshot,
): void {
  state.cwd = ctx.cwd;
  const ids = availableModelIds(ctx, snapshot);
  const selectedRef = toModelRef(selected);
  if (selectedRef) {
    const full = formatModelRef(selectedRef);
    if (!ids.includes(full)) ids.unshift(full);
    if (!ids.includes(selectedRef.id)) ids.push(selectedRef.id);
  }
  state.availableModels = ids;
  delete state.availableModelsIndex;
}

export function statusText(state: SessionState, activePreset: string | undefined): string {
  if (state.paused) return "paused";
  if (state.presetOverride !== undefined) return `session: ${state.presetOverride}`;
  return activePreset ? `active: ${activePreset}` : "active: none";
}

export function applyStatus(ctx: ExtensionContextLike, state: SessionState, text: string | undefined): void {
  if (!ctx.ui || typeof ctx.ui.setStatus !== "function") return;
  ctx.ui.setStatus("pi-model-sync", text);
  state.statusVisible = text !== undefined;
}

export function tokenizeArgs(input: string): ParsedToken[] | null {
  const tokens: ParsedToken[] = [];
  let current = "";
  let start = -1;
  let quote: "'" | '"' | null = null;
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote !== null) {
      if (char === quote) {
        quote = null;
        quoted = true;
      } else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      if (start < 0) start = index;
      quote = char;
      quoted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (start >= 0) {
        tokens.push({ value: current, start, quoted });
        current = "";
        start = -1;
        quoted = false;
      }
      continue;
    }
    if (start < 0) start = index;
    current += char;
  }
  if (quote !== null) return null;
  if (start >= 0) tokens.push({ value: current, start, quoted });
  return tokens;
}
