# Changelog

## 0.6.4 — 2026-12-18

- Limit nicobailon `parallel` slot recursion to `chain[]` and skip cyclic chain steps instead of throwing.
- Require every matching tool schema to be empty or declare `model` before call-shape fallback; a registered model-less schema now blocks fallback and is never claimed.
- Treat `@alias` and glob spawn patterns as explicit per-call models, and reject malformed slash selectors (`/leading`, `provider/`, `provider/:level`).
- Compare registry providers case-insensitively, retry provider/id entries after a `registry.find` miss, and keep one-shot upstream lookups linear.
- Expand `doctor` shadow detection to partial glob overlaps and provider-qualified versus bare-id overlaps; keep paused session presets visible on valid and corrupt layers.
- Deduplicate `add` completion labels and warn on whitespace-only top-level subcommands.
- Refactor the shipped modules and add cached profile indexing, registry snapshot indexing, adapter schema pre-indexing, completion model memoization, and status-bar update gating.
- Add seeded property tests, a Z3 invariant verifier with live checks and self-test mutations, an interleaved benchmark harness, and updated contributor documentation.

## 0.6.3 — 2026-12-09

- Fail closed when a config layer cannot be inspected or read, keep read failures out of the layer cache, and report the read error in `list`/`show` instead of treating the layer as missing.
- Reject blank quoted arguments and unknown `--` options consistently across commands, accept `--help`/`-h` anywhere, and return no completion for help or blank arguments.
- Make `doctor` report unselected or dangling `activePreset` values, use the profile's intended provider, and check the current provider too when a slash-containing `main` matches through its bare-id reading.
- Use the profile's canonical `main` for `move` completion, the first selector reference for `show`, and complete `off` plus preset names for `use-session`.
- Fall back from a blank model id or provider, ignore the empty provider in bare-id uniqueness, and reject non-canonical JSON Pointer array indices in schema `$ref` resolution.
- Stabilize the packed check under npm 10 and expand the installed-host contract probe.
- Remove the unused route-log model field and sync the README, `llms.txt`, and `AGENTS.md`.

## 0.6.2 — 2026-11-18

- Fix `remove <main> ""` deleting the whole profile and make `show` reject blank quoted arguments like every other subcommand.
- Run the bare-id rule on the `:level`-stripped selector base so exact-only plugins treat `gpt-4:high` like `gpt-4`.
- Accept only registry-confirmed `provider/id` selectors in exact-only plugin dialects and classify conservatively when model enumeration is unavailable.
- Match plugin schemas by dot-joined property paths, expand local `$ref` targets at the referencing position following RFC 6901, and stop unreferenced `$defs` from satisfying a fingerprint.
- Fail closed when a config layer cannot be stat'd, refuse writes through unresolvable symlink chains instead of replacing the link, and call `setLabel` only on one-parameter hosts.
- Quote completion values that would retokenize, return null for malformed prefixes, and keep quoted option-like values literal instead of suggesting the `--project` flag over them.
- Clear an inherited `PI_MODEL_SYNC_CONFIG` in the packed probes and probe more host surfaces in the installed-host contract check.
- Strengthen behavioral tests for layer boundaries, cache invalidation, deep clones, multi-mode fixtures, and `doctor` branches, and sync README, llms.txt, and AGENTS.md with the hardened behavior.

## 0.6.1 — 2026-11-17

- Add per-session routing controls: `use-session`, `pause`, `resume`, `status`, `log`, `doctor`, and `init`.
- Add `agentMatch: "case-insensitive"`, dialect-aware `show`, and model-aware completion for `add`, `show`, and `set`.
- Split the extension into `resolver.ts`, `session.ts`, `hooks.ts`, `completions.ts`, and `commands.ts`; `index.ts` is registration only.
- Harden selector resolution for slash-containing bare ids, upstream configured-auth checks, omp bare-id uniqueness, and multi-pattern explicit models.
- Write `tool_call` input once in place, follow symlinks on config writes, warn on unknown keys, and keep warning dedupe per session.
- Add the installed-host contract probe, packed upstream pi RPC command execution, and a per-file coverage ratchet.
- Fix status-bar layer and revival, `add`/`show` completion, requested-provider plugin checks, doctor glob and layer diagnostics, corrupt `init` files, route-log gaps, and `getAll()`-only auth filtering.

## 0.6.0 — 2026-11-16

- Route subagent models for `pi-subagents` (nicobailon), `@tintinweb/pi-subagents`, `@gotgenes/pi-subagents`, `pi-interactive-subagents` (HazAT), and `edxeth/pi-subagents` alongside `@mjakl/pi-subagent`.
- Detect the plugin from its registered tool schema (`pi.getAllTools()`), with a stricter call-shape fallback for hosts without it; never overwrite an explicit model and never inject into resume or management calls.
- Split a `:level` selector into a `thinking` field for plugins that do not parse the suffix, and skip `@alias`, glob, or bare-id selectors that the target plugin cannot resolve.

## 0.5.0 — 2026-11-16

- Treat a missing config file as a first-run state where `list` and `preset list` show onboarding hints instead of errors.
- Report structural config errors for typo-only roots, non-array `profiles`, invalid preset values, and invalid `activePreset` types, while skipping invalid profile entries with warnings.
- Treat `activePreset: ""` or `null` as unselected so `/model-sync preset use` can repair the selection.
- Preserve `--project` in command argument completions without suggesting it twice, and complete profile `main` values and agent keys for `add`, `set`, `remove`, and `move`.
- Add `/model-sync move`, `/model-sync preset rename`, `/model-sync show [model] [agent]`, `/model-sync help`, `/model-sync preset help`, and shadow warnings on global writes when a project config is active.
- Cache layer reads by mtime, ctime, size, and inode with oldest-entry eviction at 64 entries, and snapshot upstream pi registries once per `tool_call` event.
- Restrict published package contents via the `package.json` `files` whitelist (`index.ts`, `config.ts`, `llms.txt`).

## 0.4.2 — 2026-11-10

- Start `pi-subagent` model injection at the first eligible call while preserving explicit models, routing semantics, input identity, and never-throw safeguards.

## 0.4.1 — 2026-11-09

- Add `/model-sync` argument completion for subcommands, `preset` actions, and preset names.

## 0.4.0 — 2026-11-09

- Add named presets (`presets` and `activePreset`) with fail-closed active-preset selection and `/model-sync preset list|create|copy|use|remove` commands.

## 0.3.1 — 2026-10-21

- Deduplicate `statSync` probes across layer resolution and the mtime/size cache, and ignore non-file paths.
- Harden `cloneSubagentMap`, `tool_call` array/record guards, thinking-level suffix detection, registry probe exception safety, and hot-path short-circuits.

## 0.3.0 — 2026-10-20

- Resolve relative `PI_MODEL_SYNC_CONFIG` and `PI_CODING_AGENT_DIR` overrides against the session `cwd`.
- Update `/model-sync set <main> * <model>` and `remove` default semantics, enforce strict subcommand arity, use unique atomic temp files for writes, and cache compiled globs.

## 0.2.0 — 2026-10-06

- Initial public release supporting omp native `before_subagent_spawn` and `@mjakl/pi-subagent` `tool_call` routing, dual-host config paths, and `/model-sync` management commands.
