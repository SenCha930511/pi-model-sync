---
name: verify-invariants
description: Verify pi-model-sync implicit invariants and optimization equivalences with Z3 5.4.1 and live Bun counterexample probes. Run when modifying layer precedence, preset projection, adapter fingerprints, selector dialects, command quoting/state machines, or indexed fast paths.
---

# Verify pi-model-sync invariants

This skill runs `scripts/verify-invariants.py`, which checks the extension's implicit safety and optimization invariants in Z3 5.4.1 and executes every discovered counterexample against the live TypeScript modules in Bun.

## Run the checks

```bash
python3 scripts/verify-invariants.py
python3 scripts/verify-invariants.py --self-test
```

Run `--self-test` after editing the verifier to confirm every proof still catches a broken model variant. Pass `--no-live` only when Bun is unavailable.

## Proven invariants

| ID | Property and harm prevented | Scope, bounds, and assumptions |
|---|---|---|
| `I1a` | Any project config file or non-missing project stat error blocks fallback to the global layer. | All combinations of `{missing, valid, invalid, non_file, stat_err, read_err}` across project `.omp`/`.pi` and global env/`.omp`/`.pi`. |
| `I1b` | Any stat, read, or parse/structural error on the active layer yields empty profiles. | Same filesystem state model; assumes `parseConfig` maps structural/parse errors to zero profiles. |
| `I1c` | `.omp` strictly outranks `.pi` on both read and default write target when neither exists. | Same filesystem state model. |
| `I2a` | A paused session always routes zero profiles regardless of disk or override state. | All `{legacy, named} x activePreset x session` combinations. |
| `I2b` | A named document with missing, empty, or dangling `activePreset` (and no valid session override) fails closed with a warning. | Same projection model. |
| `I2c` | A dangling session override never falls back to the on-disk active preset. | Same projection model. |
| `I3a` | All 6 adapter schema fingerprints are pairwise disjoint on shared `toolNames`. | All boolean valuations of required property paths and forbidden leaf names across `ADAPTERS`. |
| `I4a` | Explicit per-call reference patterns route iff at least one pattern matches the current model. | Up to 2 pattern slots restricted to reference selectors with `invocationKind` set and `modelRole` absent. |
| `I6a` | Exact-only dialects (`edxeth`) accept a selector only when an enumerating registry authenticates `(provider, id)`. | All combinations of slash shape, enumeration capability, and registry presence. |
| `I7` | `quoteArg(s)` round-trips through `parseCommandLine` as one exact token and never triggers unquoted flag parsing. | Strings `s` of length <= 16 without `"` or `'`. |
| `I8a` | `add`, `set`, and `remove` preserve canonical `subagents` shape (never `{}` or `{ "*": x }`). | Single-profile transition step from any canonical state. |
| `I8b` | `preset remove` never leaves `activePreset` dangling. | Up to 10 presets. |
| `I8c` | `preset rename` preserves `activePreset` validity and preset key uniqueness. | Up to 10 presets. |
| `I8d` | `move` rejects out-of-bounds and no-op edge moves. | Up to 20 profiles and all 4 positions. |
| `I9a` | `ProfileIndex` (min-index exact map + bounded glob scan) returns the same index as linear `findProfile` for any `limit`. | Up to 6 profiles (including duplicate literals and globs) and `0 <= limit <= N`. |
| `I9b` | `RegistryIndex` (`providersById`) agrees with linear scans in `hasEntry`, `selectorKind`, and `bareSelectorUnique`. | Up to 6 registry entries over 5 providers (including `""`). |
| `I9c` | `SchemaAnalysis.leaves.has(prop)` equals `mentionsProp(paths, prop)`. | Dot-joined paths with `prop` length <= 4 and `prefix` length <= 6. |
| `I9d` | `ProfileIndex` glob bucketing (`globsByProvider` and `globsByChar`) never misses a matching target string. | Non-empty literal prefixes before `*`, bounded lengths, including slash-containing model ids. |

## Known counterexamples (real code findings)

These properties are falsified on the current codebase and confirmed live against the TypeScript exports:

1. **`C1` (Schema fallback claims model-less tools):** When a registered `subagent` tool lacks `model` and `calls.model`, `installed` is empty, so `selectAdapter` falls back to `fallbackProps` and still claims `{ calls: [{ agent: "scout" }] }`.
2. **`C2` (Explicit per-call `@alias` or glob overwritten):** With `invocationKind` set and `modelRole` absent, `patterns: ["@fast"]` or `["anthropic/claude-*"]` yields empty `selectorRefs`, so `isExplicitPerCallModel` returns `false` and routes anyway.
3. **`C3` (`doctor` glob probe false positive):** `shadowProbe` replaces `*` with `"probe"`, so `openai/gpt-probe` followed by `openai/gpt-*` reports shadowing even though `openai/gpt-6` matches only the second rule.
4. **`C4` (`doctor` `:level` mismatch with `findProfile`):** `doctor` parses `main` with `parseSelector` (stripping `:high`), so `openai/gpt-6` followed by `openai/gpt-6:high` reports shadowing even though runtime `findProfile` matches `main` verbatim.
5. **`C5` (`doctor` misses partial glob overlap):** `openai/*-4` followed by `openai/gpt-*` shadows `openai/gpt-4`, which `shadowProbe` misses.
6. **`C6` (`normalizeSelector` vs `parseSelector` on malformed slashes):** For `allowBareId: true` dialects, `normalizeSelector` accepts `"provider/:high"` and `"/leading"`, both rejected by `parseSelector`.
7. **`C7` (Mixed-case registry provider vs `doctor`):** `bareSelectorUnique` compares `modelRef.provider` case-sensitively against registry entries, while `doctor` lowercases `profileProviderRef`, disagreeing on `"OpenAI"`.
8. **`C8` (Cyclic `chain` in exported `selectAdapter`):** Passing a cyclic `{ parallel: [...] }` object throws `RangeError` in `selectAdapter` (`handleToolCall` catches it and returns `undefined`).
9. **`C9` (Whitespace-only non-empty subcommand level):** `/model-sync "\t"` misses `case ""` (`warning`) and hits `default` (`info`) because `sub` is not trimmed before the switch.

## Coverage record and maintenance

- **Covered files and functions:**
  - `config.ts`: `resolveProjectLayer`, `resolveGlobalLayer`, `resolveActiveLayer`, `readLayer`, `projectActiveProfiles`, `buildProfileIndex`, `findProfile`
  - `adapters.ts`: `ADAPTERS`, `analyzeSchema`, `matchesSchemaAnalysis`, `matchesSchema`, `selectAdapter`, `normalizeSelector`, `collectArraySlots`
  - `hooks.ts`: `isExplicitPerCallModel`, `handleBeforeSubagentSpawn`, `routeToolSlots`, `handleToolCall`
  - `resolver.ts`: `parseSelector`, `hasEntry`, `selectorKind`, `bareSelectorUnique`, `adapterAcceptsSelector`
  - `session.ts`: `tokenizeArgs`
  - `commands.ts`: `handleCommand`, `cmdSet`, `cmdRemove`, `cmdMove`, `cmdPresetRemove`, `cmdPresetRename`, `checkProfiles`
  - `completions.ts`: `quoteArg`
- **Last verified sync commit:** `4ceceef` (updated at the end of a change only after confirming the Z3 model and live probes match the code).

When a check fails after a change:
1. Inspect whether the code intentionally changed semantics or introduced a regression.
2. If the code broke an invariant, fix the code and keep the property unchanged.
3. If semantics intentionally changed (for example fixing `C1`–`C9`), update the Z3 model and live probes in `scripts/verify-invariants.py`, re-run both `python3 scripts/verify-invariants.py` and `--self-test`, and update the coverage table and sync commit above.
