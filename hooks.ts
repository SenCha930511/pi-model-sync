import { ADAPTER_TOOL_NAMES, applyModelSpec, normalizeSelector, selectAdapter } from "./adapters";
import type { AdapterSelection, ModelSpec, SubagentAdapter } from "./adapters";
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
import type { ExtensionContextLike, RegistrySnapshot, SubagentSpawnEvent, ToolCallEventLike, ToolHost } from "./resolver";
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

// omp does not expose perCallModel directly: when supplied, invocationKind is set,
// modelRole is undefined, and no non-blank reference pattern matches the current model.
function isExplicitPerCallModel(event: SubagentSpawnEvent, modelRef: CurrentModelRef): boolean {
  if (event.invocationKind === undefined || event.modelRole !== undefined) return false;
  const patterns = extractPatterns(event.patterns).filter((p) => p.trim() !== "");
  if (patterns.length === 0) return false;
  const refs = patterns.flatMap((p) => {
    const parsed = parseSelector(p);
    return parsed ? selectorRefs(parsed) : [];
  });
  return !refs.some((ref) => sameModelRef(ref, modelRef));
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
    const skip = (outcome: string, main = mainRef, selector?: string): undefined => {
      logRoute(state, "spawn", agent, outcome, { main, ...(selector ? { selector } : {}) });
      return undefined;
    };
    if (state.paused) return skip("skipped: session paused");
    if (isExplicitPerCallModel(event, modelRef)) return skip("skipped: explicit per-call model");
    const profile = findProfile(readConfig(ctx.cwd, sessionSelection(state)), modelRef);
    if (!profile) return skip("skipped: no matching profile");
    const selector = pickSubagentSelector(profile, agent);
    if (!selector) return skip("skipped: no selector for agent", profile.main);
    if (selectorResolvable(ctx, selector) === false) {
      warnUnresolvableOnce(ctx, state, selector, "using default routing for this spawn");
      return skip("skipped: selector unresolvable", profile.main, selector);
    }
    const patterns = extractPatterns(event.patterns).filter((p) => p !== selector);
    logRoute(state, "spawn", agent, "routed", { main: profile.main, selector });
    return { model: [selector, ...patterns], note: `pi-model-sync: ${agent} → ${selector} (main: ${profile.main})` };
  } catch {
    return undefined;
  }
}

type SlotCheck = { ok: true; spec: ModelSpec } | { ok: false; tail: string; outcome: string };

function validateSlot(
  ctx: ExtensionContextLike,
  selector: string,
  adapter: SubagentAdapter,
  modelRef: CurrentModelRef,
  snapshotRef: { current: RegistrySnapshot | undefined },
): SlotCheck {
  const spec = normalizeSelector(selector, adapter.dialect);
  if (!spec) {
    return {
      ok: false,
      tail: `cannot route ${adapter.label}; using its default model`,
      outcome: "skipped: selector not expressible in plugin dialect",
    };
  }
  const snap = (): RegistrySnapshot => (snapshotRef.current ??= createRegistrySnapshot());
  if (!adapter.dialect.allowBareId && selectorKind(ctx, spec.base, snap()) !== "provider-id") {
    return {
      ok: false,
      tail: `cannot route ${adapter.label}; using its default model`,
      outcome: "skipped: selector not confirmed as provider/id",
    };
  }
  if (adapter.dialect.uniqueBareId && bareSelectorUnique(ctx, spec.base, snap(), modelRef) === false) {
    return {
      ok: false,
      tail: "the bare model id matches more than one provider; use provider/id",
      outcome: "skipped: bare id matches multiple providers",
    };
  }
  if (selectorResolvable(ctx, spec.base, snap()) === false) {
    return {
      ok: false,
      tail: "using the default model for this subagent delegation",
      outcome: "skipped: selector unresolvable",
    };
  }
  return { ok: true, spec };
}

function routeToolSlots(
  ctx: ExtensionContextLike,
  state: SessionState,
  selection: Extract<AdapterSelection, { kind: "match" }>,
): void {
  const modelRef = currentModelRef(ctx);
  if (!modelRef) return;
  const { adapter, slots } = selection;
  if (state.paused) {
    for (const s of slots) {
      logRoute(state, "tool", s.agentName, "skipped: session paused", {
        main: formatModelRef(modelRef),
        adapter: adapter.id,
      });
    }
    return;
  }
  const profile = findProfile(readConfig(ctx.cwd, sessionSelection(state)), modelRef);
  if (!profile) {
    for (const s of slots) {
      logRoute(state, "tool", s.agentName, "skipped: no matching profile", {
        main: formatModelRef(modelRef),
        adapter: adapter.id,
      });
    }
    return;
  }
  const slotChecks = slots.length > 1 ? new Map<string, SlotCheck>() : undefined;
  const snapshotRef: { current: RegistrySnapshot | undefined } = { current: undefined };
  for (const slot of slots) {
    const selector = pickSubagentSelector(profile, slot.agentName);
    if (!selector) {
      logRoute(state, "tool", slot.agentName, "skipped: no selector for agent", { main: profile.main, adapter: adapter.id });
      continue;
    }
    let check = slotChecks?.get(selector);
    if (!check) {
      check = validateSlot(ctx, selector, adapter, modelRef, snapshotRef);
      slotChecks?.set(selector, check);
    }
    if (!check.ok) {
      warnUnresolvableOnce(ctx, state, selector, check.tail);
      logRoute(state, "tool", slot.agentName, check.outcome, { main: profile.main, selector, adapter: adapter.id });
      continue;
    }
    applyModelSpec(slot, check.spec, adapter.dialect);
    logRoute(state, "tool", slot.agentName, "routed", { main: profile.main, selector, adapter: adapter.id });
  }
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
    if (selection.kind === "ambiguous") return warnAdapterConflictOnce(ctx, state, event.toolName, selection.adapters);
    if (selection.kind === "none") return;
    routeToolSlots(ctx, state, selection);
    // Mutate event.input in place and return undefined: upstream expects in-place mutation,
    // and returning { input } on omp would overwrite another extension's last-wins input.
  } catch {}
}
