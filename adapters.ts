export type ThinkingMode = "suffix" | "field" | "none";

export interface SelectorDialect {
  thinking: ThinkingMode;
  thinkingField?: string;
  allowAlias: boolean;
  allowGlob: boolean;
  allowBareId: boolean;
  uniqueBareId?: boolean;
}

export interface ModelSpec {
  base: string;
  thinking?: string;
}

export interface CallSlot {
  record: Record<string, unknown>;
  agentName: string;
}

export interface ToolInfoLike {
  name?: unknown;
  parameters?: unknown;
}

export interface SchemaAnalysis {
  paths: Set<string>;
  leaves: Set<string>;
}

export interface SubagentAdapter {
  id: string;
  label: string;
  toolNames: readonly string[];
  requiredProps: readonly string[];
  forbiddenProps: readonly string[];
  fallbackProps: readonly string[];
  dialect: SelectorDialect;
  collect(input: Record<string, unknown>): CallSlot[];
}

export type AdapterSelection =
  | { kind: "match"; adapter: SubagentAdapter; slots: CallSlot[] }
  | { kind: "ambiguous"; adapters: readonly SubagentAdapter[] }
  | { kind: "none" };

export const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface SlotCollectOptions {
  fallbackAgent?: string;
  requireTask?: boolean;
  recurseParallel?: boolean;
}

function collectArraySlots(
  value: unknown,
  slots: CallSlot[],
  options: SlotCollectOptions = {},
  seen: Set<object> = new Set(),
): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (options.recurseParallel && Array.isArray(item.parallel)) {
      if (seen.has(item)) continue;
      seen.add(item);
      collectArraySlots(item.parallel, slots, options, seen);
      seen.delete(item);
      continue;
    }
    const agentName = nonBlank(item.agent) ?? options.fallbackAgent;
    if (!agentName || (options.requireTask && !nonBlank(item.task)) || nonBlank(item.model)) continue;
    slots.push({ record: item, agentName });
  }
}

function collectNicobailon(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.action) || nonBlank(input.model)) return [];
  if (isRecord(input.options) && nonBlank(input.options.model)) return [];
  if (input.workflow === true || nonBlank(input.workflow)) return [{ record: input, agentName: "*" }];
  const slots: CallSlot[] = [];
  const agentName = nonBlank(input.agent);
  if (agentName) slots.push({ record: input, agentName });
  collectArraySlots(input.tasks, slots, { requireTask: true });
  collectArraySlots(input.chain, slots, { recurseParallel: true });
  return slots;
}

function collectClaudeStyle(input: Record<string, unknown>): CallSlot[] {
  const r = input.resume;
  if ((r !== undefined && r !== null && r !== false && r !== "") || nonBlank(input.model)) return [];
  const agentName = nonBlank(input.subagent_type);
  return agentName && nonBlank(input.prompt) ? [{ record: input, agentName }] : [];
}

function collectHazat(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.resumeSessionId) || nonBlank(input.model) || !nonBlank(input.name) || !nonBlank(input.task)) return [];
  return [{ record: input, agentName: nonBlank(input.agent) ?? "*" }];
}

function collectEdxeth(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.model)) return [];
  if (Array.isArray(input.children) && input.children.length > 0) {
    const slots: CallSlot[] = [];
    collectArraySlots(input.children, slots, { fallbackAgent: "*" });
    return slots;
  }
  if (!nonBlank(input.task) || !nonBlank(input.title)) return [];
  return [{ record: input, agentName: nonBlank(input.agent) ?? "*" }];
}

const FIELD_DIALECT: SelectorDialect = { thinking: "field", thinkingField: "thinking", allowAlias: false, allowGlob: false, allowBareId: true };

export const ADAPTERS: readonly SubagentAdapter[] = [
  {
    id: "mjakl",
    label: "@mjakl/pi-subagent",
    toolNames: ["subagent"],
    requiredProps: ["calls", "calls.model"],
    forbiddenProps: ["subagent_type", "workflow", "name", "children", "tasks", "chain"],
    fallbackProps: ["calls"],
    dialect: { thinking: "suffix", allowAlias: true, allowGlob: true, allowBareId: true },
    collect: (input) => {
      const slots: CallSlot[] = [];
      collectArraySlots(input.calls, slots);
      return slots;
    },
  },
  {
    id: "nicobailon",
    label: "pi-subagents",
    toolNames: ["subagent"],
    requiredProps: ["agent", "task", "workflow", "action", "options", "model"],
    forbiddenProps: ["calls", "subagent_type", "children", "resumeSessionId"],
    fallbackProps: ["options", "workflow", "tasks", "chain", "action"],
    dialect: { thinking: "suffix", allowAlias: false, allowGlob: false, allowBareId: true, uniqueBareId: true },
    collect: collectNicobailon,
  },
  {
    id: "tintinweb",
    label: "@tintinweb/pi-subagents",
    toolNames: ["Agent"],
    requiredProps: ["prompt", "subagent_type", "model", "thinking"],
    forbiddenProps: ["calls", "workflow", "children", "tasks", "chain"],
    fallbackProps: ["subagent_type"],
    dialect: FIELD_DIALECT,
    collect: collectClaudeStyle,
  },
  {
    id: "gotgenes",
    label: "@gotgenes/pi-subagents",
    toolNames: ["subagent"],
    requiredProps: ["prompt", "subagent_type", "model"],
    forbiddenProps: ["calls", "workflow", "children", "tasks", "chain"],
    fallbackProps: ["subagent_type"],
    dialect: FIELD_DIALECT,
    collect: collectClaudeStyle,
  },
  {
    id: "hazat",
    label: "pi-interactive-subagents",
    toolNames: ["subagent"],
    requiredProps: ["name", "task", "interactive", "resumeSessionId", "model"],
    forbiddenProps: ["subagent_type", "calls", "children", "workflow"],
    fallbackProps: ["interactive", "resumeSessionId"],
    // hazat appends `:thinking` from agent frontmatter; strip ours to avoid `model:level:level`.
    dialect: { thinking: "none", allowAlias: false, allowGlob: false, allowBareId: true },
    collect: collectHazat,
  },
  {
    id: "edxeth",
    label: "edxeth/pi-subagents",
    toolNames: ["subagent"],
    requiredProps: ["name", "task", "title", "children", "model"],
    forbiddenProps: ["subagent_type", "calls", "workflow"],
    fallbackProps: ["title", "children"],
    dialect: { ...FIELD_DIALECT, allowBareId: false },
    collect: collectEdxeth,
  },
];

export const ADAPTER_TOOL_NAMES: ReadonlySet<string> = new Set(ADAPTERS.flatMap((a) => a.toolNames));

const ADAPTERS_BY_TOOL: ReadonlyMap<string, readonly SubagentAdapter[]> = (() => {
  const map = new Map<string, SubagentAdapter[]>();
  for (const adapter of ADAPTERS) {
    for (const toolName of adapter.toolNames) {
      const list = map.get(toolName);
      if (list) list.push(adapter);
      else map.set(toolName, [adapter]);
    }
  }
  return map;
})();

const UNION_KEYS = ["anyOf", "oneOf", "allOf"] as const;

// RFC 6901 JSON Pointer: ~1 = /, ~0 = ~, canonical non-negative integers index arrays.
function resolveSchemaRef(ref: string, root: Record<string, unknown>): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(part)) return undefined;
      const index = Number(part);
      if (index >= current.length) return undefined;
      current = current[index];
    } else {
      if (!Object.hasOwn(current, part)) return undefined;
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}

function collectSchemaProps(
  schema: unknown,
  paths: Set<string>,
  leaves: Set<string>,
  depth: number,
  root?: Record<string, unknown>,
  prefix = "",
): void {
  if (!isRecord(schema) || depth > 8) return;
  const doc = root ?? schema;
  if (typeof schema.$ref === "string") {
    const target = resolveSchemaRef(schema.$ref, doc);
    if (target) collectSchemaProps(target, paths, leaves, depth + 1, doc, prefix);
  }
  const props = schema.properties;
  if (isRecord(props)) {
    for (const key in props) {
      if (!Object.hasOwn(props, key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      const dot = key.lastIndexOf(".");
      leaves.add(dot >= 0 ? key.slice(dot + 1) : key);
      collectSchemaProps(props[key], paths, leaves, depth + 1, doc, path);
    }
  }
  if (isRecord(schema.items)) collectSchemaProps(schema.items, paths, leaves, depth + 1, doc, prefix);
  else if (Array.isArray(schema.items)) {
    for (const item of schema.items) collectSchemaProps(item, paths, leaves, depth + 1, doc, prefix);
  }
  for (const key of UNION_KEYS) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const branch of branches) collectSchemaProps(branch, paths, leaves, depth + 1, doc, prefix);
    }
  }
  // Unreferenced $defs/$definitions are skipped: definitions alone must not satisfy fingerprints.
}

export function analyzeSchema(info: ToolInfoLike): SchemaAnalysis {
  const paths = new Set<string>();
  const leaves = new Set<string>();
  collectSchemaProps(info.parameters, paths, leaves, 0);
  return { paths, leaves };
}

export function schemaProps(info: ToolInfoLike): Set<string> {
  return analyzeSchema(info).paths;
}

export function matchesSchemaAnalysis(adapter: SubagentAdapter, analysis: SchemaAnalysis): boolean {
  for (const prop of adapter.requiredProps) if (!analysis.paths.has(prop)) return false;
  for (const prop of adapter.forbiddenProps) if (analysis.leaves.has(prop)) return false;
  return true;
}

export function matchesSchema(adapter: SubagentAdapter, props: ReadonlySet<string>): boolean {
  if (!adapter.requiredProps.every((prop) => props.has(prop))) return false;
  return !adapter.forbiddenProps.some((prop) => {
    if (props.has(prop)) return true;
    for (const p of props) if (p.endsWith(`.${prop}`)) return true;
    return false;
  });
}

export function selectAdapter(
  toolName: string,
  input: Record<string, unknown>,
  tools?: readonly ToolInfoLike[],
): AdapterSelection {
  const candidates = ADAPTERS_BY_TOOL.get(toolName);
  if (!candidates || candidates.length === 0) return { kind: "none" };
  let analyses: SchemaAnalysis[] | undefined;
  if (tools && tools.length > 0) {
    for (const info of tools) {
      if (info.name !== toolName) continue;
      if (!analyses) analyses = [analyzeSchema(info)];
      else analyses.push(analyzeSchema(info));
    }
  }
  let pool: SubagentAdapter[] | undefined;
  if (analyses) {
    for (const adapter of candidates) {
      for (const analysis of analyses) {
        if (matchesSchemaAnalysis(adapter, analysis)) {
          if (!pool) pool = [adapter];
          else pool.push(adapter);
          break;
        }
      }
    }
  }
  const schemaAllowsFallback =
    !analyses || analyses.every((analysis) => analysis.paths.size === 0 || analysis.leaves.has("model"));
  if (!pool && schemaAllowsFallback) {
    for (const adapter of candidates) {
      if (adapter.fallbackProps.some((p) => Object.hasOwn(input, p))) {
        if (!pool) pool = [adapter];
        else pool.push(adapter);
      }
    }
  }
  if (!pool) return { kind: "none" };
  let firstMatch: { adapter: SubagentAdapter; slots: CallSlot[] } | undefined;
  let ambiguous: SubagentAdapter[] | undefined;
  for (const adapter of pool) {
    const slots = adapter.collect(input);
    if (slots.length === 0) continue;
    if (!firstMatch) firstMatch = { adapter, slots };
    else if (!ambiguous) ambiguous = [firstMatch.adapter, adapter];
    else ambiguous.push(adapter);
  }
  if (ambiguous) return { kind: "ambiguous", adapters: ambiguous };
  return firstMatch ? { kind: "match", adapter: firstMatch.adapter, slots: firstMatch.slots } : { kind: "none" };
}

function malformedSlash(base: string): boolean {
  const slash = base.indexOf("/");
  return slash === 0 || (slash > 0 && slash === base.length - 1);
}

export function normalizeSelector(selector: string, dialect: SelectorDialect): ModelSpec | undefined {
  let base = selector.trim();
  if (!base) return undefined;
  if (base.startsWith("@")) return dialect.allowAlias ? { base } : undefined;
  if (base.includes("*")) return dialect.allowGlob ? { base } : undefined;
  const colon = base.lastIndexOf(":");
  const suffix = colon > 0 ? base.slice(colon + 1) : "";
  let thinking: string | undefined;
  if (suffix && THINKING_LEVELS.has(suffix)) {
    const stripped = base.slice(0, colon);
    if (malformedSlash(stripped)) return undefined;
    if (dialect.thinking !== "suffix") {
      base = stripped;
      if (dialect.thinking === "field") thinking = suffix;
    }
  } else if (malformedSlash(base)) {
    return undefined;
  }
  if (!dialect.allowBareId && !base.includes("/")) return undefined;
  return thinking === undefined ? { base } : { base, thinking };
}

export function applyModelSpec(slot: CallSlot, spec: ModelSpec, dialect: SelectorDialect): void {
  slot.record.model = spec.base;
  if (dialect.thinking !== "field" || !spec.thinking || !dialect.thinkingField) return;
  if (!nonBlank(slot.record[dialect.thinkingField])) slot.record[dialect.thinkingField] = spec.thinking;
}
