/**
 * Subagent plugin adapters: schema detection, slot collection, and selector dialect translation.
 */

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

export const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectArraySlots(value: unknown, slots: CallSlot[], fallbackAgent?: string, requireTask = false): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (Array.isArray(item.parallel)) {
      collectArraySlots(item.parallel, slots, fallbackAgent, requireTask);
      continue;
    }
    const agentName = nonBlank(item.agent) ?? fallbackAgent;
    if (!agentName || (requireTask && !nonBlank(item.task)) || nonBlank(item.model)) continue;
    slots.push({ record: item, agentName });
  }
}

function collectMjakl(input: Record<string, unknown>): CallSlot[] {
  const slots: CallSlot[] = [];
  collectArraySlots(input.calls, slots);
  return slots;
}

function collectNicobailon(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.action) || nonBlank(input.model)) return [];
  if (isRecord(input.options) && nonBlank(input.options.model)) return [];
  if (input.workflow === true || nonBlank(input.workflow)) return [{ record: input, agentName: "*" }];
  const slots: CallSlot[] = [];
  const agentName = nonBlank(input.agent);
  if (agentName) slots.push({ record: input, agentName });
  collectArraySlots(input.tasks, slots, undefined, true);
  collectArraySlots(input.chain, slots);
  return slots;
}

function collectClaudeStyle(input: Record<string, unknown>): CallSlot[] {
  const r = input.resume;
  if ((r !== undefined && r !== null && r !== false && r !== "") || nonBlank(input.model)) return [];
  const agentName = nonBlank(input.subagent_type);
  return agentName && nonBlank(input.prompt) ? [{ record: input, agentName }] : [];
}

function collectHazat(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.resumeSessionId) || nonBlank(input.model) || !nonBlank(input.name) || !nonBlank(input.task)) {
    return [];
  }
  return [{ record: input, agentName: nonBlank(input.agent) ?? "*" }];
}

function collectEdxeth(input: Record<string, unknown>): CallSlot[] {
  if (nonBlank(input.model)) return [];
  if (Array.isArray(input.children) && input.children.length > 0) {
    const slots: CallSlot[] = [];
    collectArraySlots(input.children, slots, "*");
    return slots;
  }
  if (!nonBlank(input.task) || !nonBlank(input.title)) return [];
  return [{ record: input, agentName: nonBlank(input.agent) ?? "*" }];
}

const FIELD_DIALECT: SelectorDialect = {
  thinking: "field",
  thinkingField: "thinking",
  allowAlias: false,
  allowGlob: false,
  allowBareId: true,
};

export const ADAPTERS: readonly SubagentAdapter[] = [
  {
    id: "mjakl",
    label: "@mjakl/pi-subagent",
    toolNames: ["subagent"],
    requiredProps: ["calls", "calls.model"],
    forbiddenProps: ["subagent_type", "workflow", "name", "children", "tasks", "chain"],
    fallbackProps: ["calls"],
    dialect: { thinking: "suffix", allowAlias: true, allowGlob: true, allowBareId: true },
    collect: collectMjakl,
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
    // hazat appends its own `:thinking` from agent frontmatter; strip ours to avoid `model:level:level`.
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

export const ADAPTER_TOOL_NAMES: ReadonlySet<string> = new Set(ADAPTERS.flatMap((adapter) => adapter.toolNames));

// RFC 6901 JSON Pointer resolution: ~1 = /, ~0 = ~, canonical non-negative integers index arrays.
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
  into: Set<string>,
  depth: number,
  root?: Record<string, unknown>,
  prefix = "",
): void {
  if (!isRecord(schema) || depth > 8) return;
  const document = root ?? schema;
  if (typeof schema.$ref === "string") {
    const target = resolveSchemaRef(schema.$ref, document);
    if (target) collectSchemaProps(target, into, depth + 1, document, prefix);
  }
  if (isRecord(schema.properties)) {
    for (const [key, value] of Object.entries(schema.properties)) {
      const path = prefix ? `${prefix}.${key}` : key;
      into.add(path);
      collectSchemaProps(value, into, depth + 1, document, path);
    }
  }
  if (isRecord(schema.items)) collectSchemaProps(schema.items, into, depth + 1, document, prefix);
  else if (Array.isArray(schema.items)) {
    for (const item of schema.items) collectSchemaProps(item, into, depth + 1, document, prefix);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const branch of branches) collectSchemaProps(branch, into, depth + 1, document, prefix);
    }
  }
  // Unreferenced $defs/$definitions are not walked: definitions alone must not satisfy fingerprints.
}

export function schemaProps(info: ToolInfoLike): Set<string> {
  const props = new Set<string>();
  collectSchemaProps(info.parameters, props, 0);
  return props;
}

function mentionsProp(props: ReadonlySet<string>, name: string): boolean {
  if (props.has(name)) return true;
  for (const path of props) {
    if (path.endsWith(`.${name}`)) return true;
  }
  return false;
}

export function matchesSchema(adapter: SubagentAdapter, props: ReadonlySet<string>): boolean {
  return (
    adapter.requiredProps.every((prop) => props.has(prop)) &&
    !adapter.forbiddenProps.some((prop) => mentionsProp(props, prop))
  );
}

export function selectAdapter(
  toolName: string,
  input: Record<string, unknown>,
  tools?: readonly ToolInfoLike[],
): AdapterSelection {
  const candidates = ADAPTERS.filter((adapter) => adapter.toolNames.includes(toolName));
  if (candidates.length === 0) return { kind: "none" };
  const infoProps = (tools ?? []).filter((info) => info.name === toolName).map((info) => schemaProps(info));
  const installed =
    infoProps.length === 0
      ? []
      : candidates.filter((adapter) => infoProps.some((props) => matchesSchema(adapter, props)));
  const pool =
    installed.length > 0
      ? installed
      : candidates.filter((adapter) => adapter.fallbackProps.some((prop) => Object.hasOwn(input, prop)));
  const matched: Array<{ adapter: SubagentAdapter; slots: CallSlot[] }> = [];
  for (const adapter of pool) {
    const slots = adapter.collect(input);
    if (slots.length > 0) matched.push({ adapter, slots });
  }
  if (matched.length === 1) return { kind: "match", adapter: matched[0]!.adapter, slots: matched[0]!.slots };
  return matched.length === 0 ? { kind: "none" } : { kind: "ambiguous", adapters: matched.map((e) => e.adapter) };
}

export function normalizeSelector(selector: string, dialect: SelectorDialect): ModelSpec | undefined {
  let base = selector.trim();
  if (!base) return undefined;
  if (base.startsWith("@")) return dialect.allowAlias ? { base } : undefined;
  if (base.includes("*")) return dialect.allowGlob ? { base } : undefined;
  const colon = base.lastIndexOf(":");
  const suffix = colon > 0 ? base.slice(colon + 1) : "";
  let thinking: string | undefined;
  if (suffix && THINKING_LEVELS.has(suffix) && dialect.thinking !== "suffix") {
    base = base.slice(0, colon);
    if (dialect.thinking === "field") thinking = suffix;
  }
  if (!dialect.allowBareId && !base.includes("/")) return undefined;
  return thinking === undefined ? { base } : { base, thinking };
}

export function applyModelSpec(slot: CallSlot, spec: ModelSpec, dialect: SelectorDialect): void {
  slot.record.model = spec.base;
  if (dialect.thinking !== "field" || !spec.thinking || !dialect.thinkingField) return;
  if (!nonBlank(slot.record[dialect.thinkingField])) slot.record[dialect.thinkingField] = spec.thinking;
}
