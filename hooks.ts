import { ADAPTER_TOOL_NAMES, applyModelSpec, normalizeSelector, selectAdapter } from "./adapters";
import type { CallSlot, SubagentAdapter } from "./adapters";
import { findProfile, pickSubagentSelector, readConfig } from "./config";
import type { CurrentModelRef } from "./config";
import {
  bareSelectorUnique,
  createRegistrySnapshot,
  currentModelRef,
  formatModelRef,
  parseSelector,
  readToolInfos,
  sameModelRef,
  selectorKind,
  selectorRefs,
  selectorResolvable,
} from "./resolver";
import type {
  ExtensionContextLike,
  RegistrySnapshot,
  SubagentSpawnEvent,
  ToolCallEventLike,
  ToolHost,
} from "./resolver";
import { logRoute, sessionSelection, warnAdapterConflictOnce, warnUnresolvableOnce } from "./session";
import type { SessionState } from "./session";

export interface SpawnRoutingResult {
  model: string[];
  note: string;
}

function extractAgentName(event: SubagentSpawnEvent): string {
  const agent = event.agent;
  if (typeof agent === "string" && agent.trim()) return agent.trim();
  if (agent && typeof agent === "object" && "name" in agent && typeof agent.name === "string" && agent.name.trim()) {
    return agent.name.trim();
  }
  return "task";
}

function extractPatterns(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  return typeof raw === "string" ? [raw] : [];
}

// omp does not expose perCallModel directly: when supplied, modelRole is undefined and
// none of the supplied patterns match the spawning session's current model.
function isExplicitPerCallModel(event: SubagentSpawnEvent, modelRef: CurrentModelRef): boolean {
  if (event.invocationKind === undefined || event.modelRole !== undefined) return false;
  const refs = extractPatterns(event.patterns).flatMap((pattern) => {
    const parsed = parseSelector(pattern);
    return parsed ? selectorRefs(parsed) : [];
  });
  return refs.length > 0 && !refs.some((ref) => sameModelRef(ref, modelRef));
}

export function handleBeforeSubagentSpawn(
  event: SubagentSpawnEvent,
  ctx: ExtensionContextLike,
  state: SessionState,
): SpawnRoutingResult | undefined {
  try {
    const modelRef = currentModelRef(ctx);
    if (!modelRef) return undefined;
    const agent = extractAgentName(event);
    const mainRef = formatModelRef(modelRef);
    if (state.paused) {
      logRoute(state, "spawn", agent, "skipped: session paused", { main: mainRef });
      return undefined;
    }
    if (isExplicitPerCallModel(event, modelRef)) {
      logRoute(state, "spawn", agent, "skipped: explicit per-call model", { main: mainRef });
      return undefined;
    }
    const profile = findProfile(readConfig(ctx.cwd, sessionSelection(state)), modelRef);
    if (!profile) {
      logRoute(state, "spawn", agent, "skipped: no matching profile", { main: mainRef });
      return undefined;
    }
    const selector = pickSubagentSelector(profile, agent);
    if (!selector) {
      logRoute(state, "spawn", agent, "skipped: no selector for agent", { main: profile.main });
      return undefined;
    }
    if (selectorResolvable(ctx, selector) === false) {
      warnUnresolvableOnce(ctx, state, selector, "using default routing for this spawn");
      logRoute(state, "spawn", agent, "skipped: selector unresolvable", { main: profile.main, selector });
      return undefined;
    }
    const patterns = extractPatterns(event.patterns).filter((pattern) => pattern !== selector);
    logRoute(state, "spawn", agent, "routed", { main: profile.main, selector });
    return { model: [selector, ...patterns], note: `pi-model-sync: ${agent} → ${selector} (main: ${profile.main})` };
  } catch {
    return undefined;
  }
}

function logBatchSkip(
  state: SessionState,
  slots: readonly CallSlot[],
  outcome: string,
  main: string,
  adapter: string,
): void {
  for (const slot of slots) logRoute(state, "tool", slot.agentName, outcome, { main, adapter });
}

function skipToolSlot(
  ctx: ExtensionContextLike,
  state: SessionState,
  slot: CallSlot,
  main: string,
  adapter: SubagentAdapter,
  selector: string,
  warnTail: string,
  outcome: string,
): void {
  warnUnresolvableOnce(ctx, state, selector, warnTail);
  logRoute(state, "tool", slot.agentName, outcome, { main, selector, adapter: adapter.id });
}

export function handleToolCall(
  event: ToolCallEventLike,
  ctx: ExtensionContextLike,
  state: SessionState,
  pi?: ToolHost,
): void {
  try {
    if (typeof event.toolName !== "string" || !ADAPTER_TOOL_NAMES.has(event.toolName)) return;
    const input = event.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const selection = selectAdapter(event.toolName, input as Record<string, unknown>, readToolInfos(pi));
    if (selection.kind === "ambiguous") {
      warnAdapterConflictOnce(ctx, state, event.toolName, selection.adapters);
      return;
    }
    if (selection.kind === "none") return;
    const modelRef = currentModelRef(ctx);
    if (!modelRef) return;
    const { adapter, slots } = selection;
    if (state.paused) {
      logBatchSkip(state, slots, "skipped: session paused", formatModelRef(modelRef), adapter.id);
      return;
    }
    const profile = findProfile(readConfig(ctx.cwd, sessionSelection(state)), modelRef);
    if (!profile) {
      logBatchSkip(state, slots, "skipped: no matching profile", formatModelRef(modelRef), adapter.id);
      return;
    }
    const resolutionCache = new Map<string, boolean | undefined>();
    let snapshot: RegistrySnapshot | undefined;
    for (const slot of slots) {
      const selector = pickSubagentSelector(profile, slot.agentName);
      if (!selector) {
        logRoute(state, "tool", slot.agentName, "skipped: no selector for agent", { main: profile.main, adapter: adapter.id });
        continue;
      }
      const spec = normalizeSelector(selector, adapter.dialect);
      if (!spec) {
        skipToolSlot(ctx, state, slot, profile.main, adapter, selector, `cannot route ${adapter.label}; using its default model`, "skipped: selector not expressible in plugin dialect");
        continue;
      }
      if (!adapter.dialect.allowBareId) {
        snapshot ??= createRegistrySnapshot();
        if (selectorKind(ctx, spec.base, snapshot) !== "provider-id") {
          skipToolSlot(ctx, state, slot, profile.main, adapter, selector, `cannot route ${adapter.label}; using its default model`, "skipped: selector not confirmed as provider/id");
          continue;
        }
      }
      if (adapter.dialect.uniqueBareId) {
        snapshot ??= createRegistrySnapshot();
        if (bareSelectorUnique(ctx, spec.base, snapshot, modelRef) === false) {
          skipToolSlot(ctx, state, slot, profile.main, adapter, selector, "the bare model id matches more than one provider; use provider/id", "skipped: bare id matches multiple providers");
          continue;
        }
      }
      if (!resolutionCache.has(spec.base)) {
        snapshot ??= createRegistrySnapshot();
        resolutionCache.set(spec.base, selectorResolvable(ctx, spec.base, snapshot));
      }
      if (resolutionCache.get(spec.base) === false) {
        skipToolSlot(ctx, state, slot, profile.main, adapter, selector, "using the default model for this subagent delegation", "skipped: selector unresolvable");
        continue;
      }
      applyModelSpec(slot, spec, adapter.dialect);
      logRoute(state, "tool", slot.agentName, "routed", { main: profile.main, selector, adapter: adapter.id });
    }
    // Mutate event.input in place and return undefined: upstream expects in-place mutation,
    // and returning { input } on omp would overwrite another extension's last-wins input.
  } catch {}
}
