/**
 * pi-model-sync — routes subagent models from the spawning session's current model.
 * Dual host: omp / upstream pi. Registration only; startup is silent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { commandHandler } from "./commands";
import { modelSyncArgumentCompletions } from "./completions";
import { handleBeforeSubagentSpawn, handleToolCall } from "./hooks";
import type { ExtensionContextLike, SubagentSpawnEvent, ToolCallEventLike } from "./resolver";
import { createSessionState, refreshSessionCache } from "./session";

export default function modelSync(pi: ExtensionAPI): void {
  const state = createSessionState();

  // Upstream pi's setLabel(entryId, label) is an entry-bookmark API whose 1-arg call
  // would clear an entry bookmark instead of tagging the extension, so gate on arity.
  try {
    if ("setLabel" in pi && typeof pi.setLabel === "function" && pi.setLabel.length === 1) {
      pi.setLabel("Model Sync");
    }
  } catch {}

  // Upstream pi has no before_subagent_spawn; omp has no model_select. Best-effort registration.
  try {
    pi.on("before_subagent_spawn", (event: unknown, ctx: unknown) =>
      handleBeforeSubagentSpawn(event as SubagentSpawnEvent, ctx as ExtensionContextLike, state),
    );
  } catch {}

  pi.on("tool_call", (event: unknown, ctx: unknown) =>
    handleToolCall(event as ToolCallEventLike, ctx as ExtensionContextLike, state, pi),
  );

  try {
    pi.on("session_start", (_event: unknown, ctx: unknown) =>
      refreshSessionCache(ctx as ExtensionContextLike, state),
    );
  } catch {}
  try {
    pi.on("model_select", (event: unknown, ctx: unknown) => {
      const model = event && typeof event === "object" && "model" in event ? event.model : undefined;
      refreshSessionCache(ctx as ExtensionContextLike, state, model);
    });
  } catch {}

  pi.registerCommand("model-sync", {
    description: "Manage main-model → subagent model mappings",
    getArgumentCompletions: (prefix: string) => modelSyncArgumentCompletions(prefix, state),
    handler: (args: string, ctx: never) =>
      commandHandler(args, ctx as ExtensionContextLike, { state, pi }),
  });
}
