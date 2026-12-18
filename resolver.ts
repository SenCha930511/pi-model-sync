import { ADAPTERS, analyzeSchema, matchesSchemaAnalysis, normalizeSelector, THINKING_LEVELS } from "./adapters";
import type { SchemaAnalysis, SubagentAdapter, ToolInfoLike } from "./adapters";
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
  providersById?: Map<string, string | Set<string>>;
  allowIndex: boolean;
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

function nonBlankStr(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed || undefined;
}

function modelId(model: unknown): string | undefined {
  if (!model || typeof model !== "object") return undefined;
  const r = model as Record<string, unknown>;
  return nonBlankStr(r.id) ?? nonBlankStr(r.modelId) ?? nonBlankStr(r.model);
}

function modelProvider(model: unknown): string {
  if (!model || typeof model !== "object") return "";
  const r = model as Record<string, unknown>;
  return nonBlankStr(r.provider) ?? nonBlankStr(r.providerId) ?? "";
}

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
    return id ? { raw, base, ...extra, kind: "reference", provider: base.slice(0, slash), id } : undefined;
  }
  return { raw, base, ...extra, kind: "reference", id: base };
}

export function selectorRefs(parsed: ParsedSelector): CurrentModelRef[] {
  if (parsed.kind !== "reference") return [];
  if (parsed.provider !== undefined) {
    return [{ provider: parsed.provider, id: parsed.id }, { provider: "", id: parsed.base }];
  }
  return [{ provider: "", id: parsed.base }];
}

export function createRegistrySnapshot(allowIndex = true): RegistrySnapshot {
  return { entries: null, resolved: new Map(), allowIndex };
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

function sameProvider(left: string, right: string): boolean {
  return left === right || left.toLowerCase() === right.toLowerCase();
}

function addIndexedModel(index: Map<string, string | Set<string>>, id: string, provider: string): void {
  const cur = index.get(id);
  if (cur === undefined) index.set(id, provider);
  else if (typeof cur === "string") {
    if (!sameProvider(cur, provider)) index.set(id, new Set([cur, provider]));
  } else cur.add(provider);
}

function registryIndex(entries: unknown[], snapshot: RegistrySnapshot): Map<string, string | Set<string>> {
  if (snapshot.providersById) return snapshot.providersById;
  const index = new Map<string, string | Set<string>>();
  for (const entry of entries) {
    const id = modelId(entry);
    if (id) addIndexedModel(index, id, modelProvider(entry));
  }
  if (snapshot.allowIndex) snapshot.providersById = index;
  return index;
}

function hasEntryIndexed(
  entries: unknown[],
  snapshot: RegistrySnapshot,
  provider: string | undefined,
  id: string,
): boolean {
  const providers = registryIndex(entries, snapshot).get(id);
  if (providers === undefined) return false;
  if (provider === undefined) return true;
  if (typeof providers === "string") {
    return providers === provider || providers.toLowerCase() === provider.toLowerCase();
  }
  for (const candidate of providers) {
    if (candidate === provider || candidate.toLowerCase() === provider.toLowerCase()) return true;
  }
  return false;
}

function hasEntryLinear(entries: unknown[], provider: string | undefined, id: string): boolean {
  for (const entry of entries) {
    if (modelId(entry) !== id) continue;
    if (provider === undefined) return true;
    const entryProvider = modelProvider(entry);
    if (entryProvider === provider || entryProvider.toLowerCase() === provider.toLowerCase()) return true;
  }
  return false;
}

function hasEntry(
  entries: unknown[],
  snapshot: RegistrySnapshot,
  provider: string | undefined,
  id: string,
): boolean {
  return snapshot.allowIndex || snapshot.providersById
    ? hasEntryIndexed(entries, snapshot, provider, id)
    : hasEntryLinear(entries, provider, id);
}

export function piSelectorResolvable(selector: string, registry: ModelRegistryFacade, snapshot: RegistrySnapshot): boolean {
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
      if (!result) result = hasEntry(registryEntries(registry, snapshot), snapshot, parsed.provider, parsed.id);
    } else {
      result = hasEntry(registryEntries(registry, snapshot), snapshot, parsed.provider, parsed.id);
    }
  }
  if (!result) result = hasEntry(registryEntries(registry, snapshot), snapshot, undefined, parsed.base);
  snapshot.resolved.set(parsed.base, result);
  return result;
}

export function selectorResolvable(ctx: ExtensionContextLike, selector: string, snapshot?: RegistrySnapshot): boolean | undefined {
  if (ctx.models && typeof ctx.models.resolve === "function") {
    try {
      return Boolean(ctx.models.resolve(selector));
    } catch {
      return false;
    }
  }
  return ctx.modelRegistry
    ? piSelectorResolvable(selector, ctx.modelRegistry, snapshot ?? createRegistrySnapshot(false))
    : undefined;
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

export function availableModelIds(ctx: ExtensionContextLike, snapshot?: RegistrySnapshot): string[] {
  const snap = snapshot ?? createRegistrySnapshot(false);
  const entries = contextEntries(ctx, snap);
  if (!entries) return [];
  const ids = new Set<string>();
  const index = snapshot && snap.allowIndex && !snap.providersById ? new Map<string, string | Set<string>>() : undefined;
  for (const entry of entries) {
    const id = modelId(entry);
    if (!id) continue;
    const provider = modelProvider(entry);
    if (provider) ids.add(`${provider}/${id}`);
    ids.add(id);
    if (index) addIndexedModel(index, id, provider);
  }
  if (index && snapshot) snapshot.providersById = index;
  return [...ids];
}

export function selectorKind(ctx: ExtensionContextLike, selector: string, snapshot?: RegistrySnapshot): SelectorKind {
  const snap = snapshot ?? createRegistrySnapshot(false);
  const parsed = parseSelector(selector);
  if (!parsed) return "unknown";
  if (parsed.kind === "alias" || parsed.kind === "glob") return parsed.kind;
  const entries = contextEntries(ctx, snap);
  if (entries) {
    if (parsed.provider !== undefined && parsed.id !== "" && hasEntry(entries, snap, parsed.provider, parsed.id)) {
      return "provider-id";
    }
    return hasEntry(entries, snap, undefined, parsed.base) ? "bare" : "unknown";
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
  const index = registryIndex(entries, snapshot);
  if (parsed.provider !== undefined && parsed.id !== "") {
    const known = index.get(parsed.id);
    if (known !== undefined) {
      if (typeof known === "string") {
        if (known === parsed.provider || known.toLowerCase() === parsed.provider.toLowerCase()) return undefined;
      } else {
        for (const candidate of known) {
          if (candidate === parsed.provider || candidate.toLowerCase() === parsed.provider.toLowerCase()) return undefined;
        }
      }
    }
  }
  const providers = index.get(parsed.base);
  if (providers === undefined) return undefined;
  if (typeof providers === "string") return true;
  const currentProvider = modelRef?.provider;
  if (!currentProvider) return false;
  for (const candidate of providers) {
    if (candidate === currentProvider || candidate.toLowerCase() === currentProvider.toLowerCase()) return true;
  }
  return false;
}

export function readToolInfos(pi: ToolHost | undefined): readonly ToolInfoLike[] | undefined {
  if (!pi || typeof pi.getAllTools !== "function") return undefined;
  try {
    const raw = pi.getAllTools();
    return Array.isArray(raw) ? raw.filter((e): e is ToolInfoLike => e !== null && typeof e === "object" && !Array.isArray(e)) : undefined;
  } catch {
    return undefined;
  }
}

export function installedAdapters(tools: readonly ToolInfoLike[] | undefined): SubagentAdapter[] | undefined {
  if (!tools) return undefined;
  const analysisByInfo = new Map<ToolInfoLike, SchemaAnalysis>();
  return ADAPTERS.filter((adapter) =>
    tools.some((info) => {
      if (typeof info.name !== "string" || !adapter.toolNames.includes(info.name)) return false;
      let analysis = analysisByInfo.get(info);
      if (!analysis) {
        analysis = analyzeSchema(info);
        analysisByInfo.set(info, analysis);
      }
      return matchesSchemaAnalysis(adapter, analysis);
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
  if (adapter.dialect.uniqueBareId && bareSelectorUnique(ctx, spec.base, snapshot, modelRef ?? currentModelRef(ctx)) === false) {
    return false;
  }
  return true;
}
