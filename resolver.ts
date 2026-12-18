/**
 * Host model and selector resolution. Pure apart from host facades: no file I/O or module state.
 */

import { ADAPTERS, matchesSchema, normalizeSelector, schemaProps, THINKING_LEVELS } from "./adapters";
import type { SubagentAdapter, ToolInfoLike } from "./adapters";
import type { CurrentModelRef } from "./config";

export interface ModelsFacade {
  current(): unknown;
  resolve(spec: string): unknown;
  list?(): unknown;
}

export interface ModelRegistryFacade {
  find?(provider: string, modelId: string): unknown;
  getAvailable?(): unknown;
  getAll?(): unknown;
  hasConfiguredAuth?(model: unknown): boolean;
}

export type NotifyLevel = "info" | "warning" | "error";

export interface UiFacade {
  notify(message: string, level?: NotifyLevel): void;
  select?(title: string, options: readonly string[], dialogOptions?: unknown): Promise<string | undefined>;
  setStatus?(key: string, text: string | undefined): void;
}

export interface ExtensionContextLike {
  cwd: string;
  mode?: "tui" | "rpc" | "json" | "print";
  models?: ModelsFacade;
  model?: unknown;
  modelRegistry?: ModelRegistryFacade;
  ui?: UiFacade;
  hasUI?: boolean;
}

export interface SubagentSpawnEvent {
  agent?: unknown;
  patterns?: unknown;
  modelRole?: unknown;
  invocationKind?: unknown;
}

export interface ToolCallEventLike {
  toolName?: unknown;
  input?: unknown;
}

export interface ToolHost {
  getAllTools?(): unknown;
}

export interface RegistrySnapshot {
  entries: unknown[] | null;
  resolved: Map<string, boolean>;
}

export type SelectorKind = "alias" | "glob" | "provider-id" | "bare" | "unknown";

export interface ParsedSelector {
  raw: string;
  base: string;
  thinking?: string;
  kind: "alias" | "glob" | "reference";
  provider?: string;
  id: string;
}

function firstNonBlankField(obj: unknown, keys: readonly string[]): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const record = obj as Record<string, unknown>;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

const modelId = (model: unknown): string | undefined => firstNonBlankField(model, ["id", "modelId", "model"]);
const modelProvider = (model: unknown): string => firstNonBlankField(model, ["provider", "providerId"]) ?? "";

export function toModelRef(model: unknown): CurrentModelRef | undefined {
  const id = modelId(model);
  return id ? { provider: modelProvider(model), id } : undefined;
}

export function currentModelRef(ctx: ExtensionContextLike): CurrentModelRef | undefined {
  if (ctx.models && typeof ctx.models.current === "function") {
    try {
      return toModelRef(ctx.models.current());
    } catch {
      return undefined;
    }
  }
  return toModelRef(ctx.model);
}

export function formatModelRef(ref: CurrentModelRef | undefined): string {
  if (!ref) return "(unknown)";
  return ref.provider ? `${ref.provider}/${ref.id}` : ref.id;
}

export function sameModelRef(left: CurrentModelRef, right: CurrentModelRef): boolean {
  if (left.id.toLowerCase() !== right.id.toLowerCase()) return false;
  return !left.provider || !right.provider || left.provider.toLowerCase() === right.provider.toLowerCase();
}

export function parseSelector(selector: string): ParsedSelector | undefined {
  const raw = selector.trim();
  if (!raw) return undefined;
  if (raw.startsWith("@")) return { raw, base: raw, kind: "alias", id: raw };
  let base = raw;
  let thinking: string | undefined;
  const colon = base.lastIndexOf(":");
  if (colon > 0 && THINKING_LEVELS.has(base.slice(colon + 1))) {
    thinking = base.slice(colon + 1);
    base = base.slice(0, colon);
  }
  const extra = thinking === undefined ? {} : { thinking };
  if (base.includes("*")) return { raw, base, ...extra, kind: "glob", id: base };
  if (base.startsWith("/")) return undefined;
  const slash = base.indexOf("/");
  if (slash > 0) {
    const id = base.slice(slash + 1);
    if (!id) return undefined;
    return { raw, base, ...extra, kind: "reference", provider: base.slice(0, slash), id };
  }
  return { raw, base, ...extra, kind: "reference", id: base };
}

export function selectorRefs(parsed: ParsedSelector): CurrentModelRef[] {
  if (parsed.kind !== "reference") return [];
  if (parsed.provider !== undefined) {
    return [
      { provider: parsed.provider, id: parsed.id },
      { provider: "", id: parsed.base },
    ];
  }
  return [{ provider: "", id: parsed.base }];
}

export function createRegistrySnapshot(): RegistrySnapshot {
  return { entries: null, resolved: new Map() };
}

function entryAvailable(registry: ModelRegistryFacade, entry: unknown): boolean {
  if (typeof registry.hasConfiguredAuth !== "function") return true;
  try {
    return registry.hasConfiguredAuth(entry);
  } catch {
    return false;
  }
}

export function registryEntries(registry: ModelRegistryFacade, snapshot: RegistrySnapshot): unknown[] {
  if (snapshot.entries !== null) return snapshot.entries;
  let raw: unknown;
  let usedGetAll = false;
  try {
    if (typeof registry.getAvailable === "function") raw = registry.getAvailable();
    if (!Array.isArray(raw) && typeof registry.getAll === "function") {
      raw = registry.getAll();
      usedGetAll = true;
    }
  } catch {
    snapshot.entries = [];
    return snapshot.entries;
  }
  const entries = Array.isArray(raw) ? raw : [];
  snapshot.entries = usedGetAll ? entries.filter((entry) => entryAvailable(registry, entry)) : entries;
  return snapshot.entries;
}

function hasEntry(entries: unknown[], provider: string | undefined, id: string): boolean {
  return entries.some((entry) => modelId(entry) === id && (provider === undefined || modelProvider(entry) === provider));
}

export function piSelectorResolvable(
  selector: string,
  registry: ModelRegistryFacade,
  snapshot: RegistrySnapshot,
): boolean {
  const parsed = parseSelector(selector);
  if (!parsed || parsed.kind === "alias") return false;
  if (parsed.kind === "glob") return true;
  const cached = snapshot.resolved.get(parsed.base);
  if (cached !== undefined) return cached;
  let result = false;
  if (parsed.provider !== undefined && parsed.id) {
    if (typeof registry.find === "function") {
      try {
        const found = registry.find(parsed.provider, parsed.id);
        result = Boolean(found) && entryAvailable(registry, found);
      } catch {
        result = false;
      }
    } else {
      result = hasEntry(registryEntries(registry, snapshot), parsed.provider, parsed.id);
    }
  }
  if (!result) result = hasEntry(registryEntries(registry, snapshot), undefined, parsed.base);
  snapshot.resolved.set(parsed.base, result);
  return result;
}

export function selectorResolvable(
  ctx: ExtensionContextLike,
  selector: string,
  snapshot?: RegistrySnapshot,
): boolean | undefined {
  if (ctx.models && typeof ctx.models.resolve === "function") {
    try {
      return Boolean(ctx.models.resolve(selector));
    } catch {
      return false;
    }
  }
  if (ctx.modelRegistry) {
    return piSelectorResolvable(selector, ctx.modelRegistry, snapshot ?? createRegistrySnapshot());
  }
  return undefined;
}

function contextEntries(ctx: ExtensionContextLike, snapshot: RegistrySnapshot): unknown[] | undefined {
  if (ctx.models && typeof ctx.models.list === "function") {
    if (snapshot.entries !== null) return snapshot.entries;
    try {
      const raw = ctx.models.list();
      snapshot.entries = Array.isArray(raw) ? raw : [];
      return snapshot.entries;
    } catch {
      snapshot.entries = [];
      return snapshot.entries;
    }
  }
  return ctx.modelRegistry ? registryEntries(ctx.modelRegistry, snapshot) : undefined;
}

export function availableModelIds(ctx: ExtensionContextLike): string[] {
  const entries = contextEntries(ctx, createRegistrySnapshot());
  if (!entries) return [];
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = modelId(entry);
    if (!id) continue;
    const provider = modelProvider(entry);
    if (provider) ids.add(`${provider}/${id}`);
    ids.add(id);
  }
  return [...ids];
}

export function selectorKind(
  ctx: ExtensionContextLike,
  selector: string,
  snapshot: RegistrySnapshot = createRegistrySnapshot(),
): SelectorKind {
  const parsed = parseSelector(selector);
  if (!parsed) return "unknown";
  if (parsed.kind === "alias" || parsed.kind === "glob") return parsed.kind;
  const entries = contextEntries(ctx, snapshot);
  if (entries) {
    if (parsed.provider !== undefined && parsed.id !== "" && hasEntry(entries, parsed.provider, parsed.id)) {
      return "provider-id";
    }
    return hasEntry(entries, undefined, parsed.base) ? "bare" : "unknown";
  }
  // Without enumeration, a slash cannot be confirmed as provider/id vs a slash-containing bare id.
  return parsed.provider === undefined ? "bare" : "unknown";
}

export function bareSelectorUnique(
  ctx: ExtensionContextLike,
  selector: string,
  snapshot: RegistrySnapshot,
  modelRef: CurrentModelRef | undefined,
): boolean | undefined {
  const parsed = parseSelector(selector);
  if (!parsed || parsed.kind !== "reference") return undefined;
  const entries = contextEntries(ctx, snapshot);
  if (!entries) return undefined;
  if (parsed.provider !== undefined && parsed.id !== "" && hasEntry(entries, parsed.provider, parsed.id)) {
    return undefined;
  }
  const providers = new Set<string>();
  for (const entry of entries) {
    if (modelId(entry) === parsed.base) providers.add(modelProvider(entry));
  }
  if (providers.size === 0) return undefined;
  if (modelRef?.provider && providers.has(modelRef.provider)) return true;
  return providers.size === 1;
}

export function readToolInfos(pi: ToolHost | undefined): readonly ToolInfoLike[] | undefined {
  if (!pi || typeof pi.getAllTools !== "function") return undefined;
  try {
    const raw = pi.getAllTools();
    if (!Array.isArray(raw)) return undefined;
    return raw.filter((entry): entry is ToolInfoLike => entry !== null && typeof entry === "object" && !Array.isArray(entry));
  } catch {
    return undefined;
  }
}

export function installedAdapters(tools: readonly ToolInfoLike[] | undefined): SubagentAdapter[] | undefined {
  if (!tools) return undefined;
  const propsByInfo = new Map<ToolInfoLike, Set<string>>();
  return ADAPTERS.filter((adapter) =>
    tools.some((info) => {
      if (typeof info.name !== "string" || !adapter.toolNames.includes(info.name)) return false;
      let props = propsByInfo.get(info);
      if (!props) {
        props = schemaProps(info);
        propsByInfo.set(info, props);
      }
      return matchesSchema(adapter, props);
    }),
  );
}

export function adapterAcceptsSelector(
  ctx: ExtensionContextLike,
  selector: string,
  adapter: SubagentAdapter,
  snapshot: RegistrySnapshot,
  modelRef?: CurrentModelRef,
): boolean {
  const spec = normalizeSelector(selector, adapter.dialect);
  if (!spec) return false;
  if (!adapter.dialect.allowBareId && selectorKind(ctx, spec.base, snapshot) !== "provider-id") return false;
  if (adapter.dialect.uniqueBareId) {
    if (bareSelectorUnique(ctx, spec.base, snapshot, modelRef ?? currentModelRef(ctx)) === false) return false;
  }
  return true;
}
