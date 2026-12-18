---
name: verify-invariants
description: Verify pi-model-sync implicit invariants and optimization equivalences with Z3 5.4.1 and live Bun fixed-behavior checks. Run when modifying layer precedence, preset projection, adapter fingerprints, selector dialects, command quoting/state machines, or indexed fast paths.
---

# Verify pi-model-sync invariants

This skill runs `scripts/verify-invariants.py`, which checks hand-written bounded Z3 5.4.1 models of the extension's implicit safety and optimization invariants and runs fixed-behavior checks against the live TypeScript modules in Bun. The Z3 models are not extracted from source; `--self-test` mutates the Python models, not the TypeScript implementation. Every Z3 proof must print `PROVEN (UNSAT)` and every live check must print `LIVE CHECK Cx: true`. A failing live check is a regression, not an expected counterexample.

## Run the checks

```bash
python3 scripts/verify-invariants.py
python3 scripts/verify-invariants.py --self-test
```

Run `--self-test` after editing the verifier to confirm each registered mutation is still caught. Pass `--no-live` only when Bun is unavailable.

## Proven invariants

| ID | Property and harm prevented | Scope, bounds, and assumptions |
|---|---|---|
| `I1a` | Any project config file or non-missing project stat error blocks fallback to the global layer. | All combinations of `{missing, valid, invalid, non_file, stat_err, read_err}` across project `.omp`/`.pi` and global env/`.omp`/`.pi`. |
| `I1b` | Any stat, read, or parse/structural error on the active layer yields empty profiles. | Derived model of `readConfig`/`projectActiveProfiles`: `profiles_nonempty = (active_fs == VALID) && has_profiles`; all filesystem states. |
| `I1c` | `.omp` strictly outranks `.pi` on both read and default write target when neither exists. | Same filesystem state model. |
| `I2a` | A paused session always routes zero profiles regardless of disk or override state. | All `{legacy, named} x activePreset x session` combinations. |
| `I2b` | A named document with missing, empty, or dangling `activePreset` (and no valid session override) fails closed with a warning. | Same projection model. |
| `I2c` | A dangling session override never falls back to the on-disk active preset. | Same projection model. |
| `I3a` | All 6 adapter schema fingerprints are pairwise disjoint on shared `toolNames`. | All boolean valuations of required property paths and forbidden leaf names across `ADAPTERS`. |
| `I3b` | A registered tool schema with properties but no `model` leaf is never claimed through `fallbackProps`. | Single-analysis model: `analyses_present`, `schema_has_properties`, `schema_has_model = top.model || nested.model || calls.model`, `fallback_eligible = !analyses_present || !schema_has_properties || schema_has_model`, zero installed adapters, `calls` input, mjakl fallback collection. Multiple same-named schemas are covered by `test/adapters.test.ts` and live C1. |
| `I4a` | Explicit per-call decision (invocationKind set, modelRole absent, at least one non-blank pattern) holds iff no reference pattern matches the current model. | Up to 2 pattern slots over `{ABSENT, REF_MATCH, REF_MISMATCH, ALIAS, GLOB}`; `@alias` and glob patterns never match a reference. |
| `I4b` | A non-empty `@alias` or glob per-call pattern is treated as explicit. | Same model; `p0` is `ALIAS` or `GLOB`, `p1` is `ABSENT`. |
| `I5a` | `openai/gpt-4` matches both `openai/*-4` and `openai/gpt-*`. | Z3 regex theory; concrete patterns. |
| `I5b` | `openai/gpt-probe` matches `openai/gpt-*`. | Z3 regex theory; concrete literal/glob pair. |
| `I5c` | Distinct literal mains `openai/gpt-6` and `openai/gpt-6:high` do not overlap. | Z3 string theory; raw literal comparison without `:level` parsing. |
| `I6a` | Exact-only dialects (`edxeth`) accept a selector only when an enumerating registry authenticates `(provider, id)`. | All combinations of slash shape, malformed slash flags, enumeration capability, and registry presence. |
| `I6b` | `normalizeSelector` and `parseSelector` agree on non-alias/non-glob references when `allowBareId` is true, and both reject malformed slashes. | Models `starts_slash` (`/leading`), `has_slash`, and `empty_after_slash` (`provider/`, `provider/:high` after `:level` strip). |
| `I7a` | `quoteArg` round-trips exactly through `tokenizeArgs` as one intact token and never triggers flag parsing. | Strings `s` of length <= 16 without `"` or `'`; full ECMAScript `\s` set (` `, tab, LF, CR, FF, VT, NBSP, BOM, U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000); `quoteArg` quoting and `tokenizeArgs` splitting modeled as separate stages. |
| `I7b` | An unquoted `quoteArg` value never contains whitespace, starts with `-`, or is empty. | Same string scope and two-stage model. |
| `I8a` | `add`, `set`, and `remove` preserve canonical `subagents` shape (never `{}` or `{ "*": x }`). | Single-profile transition step from any canonical state. |
| `I8b` | `preset remove` never leaves `activePreset` dangling. | Up to 10 presets. |
| `I8c` | `preset rename` preserves `activePreset` validity and preset key uniqueness. | 10 symbolic preset-name Ints with `1 <= n <= 10`, pairwise distinct existing names, a fresh `new_name`, and rename replacing `old_idx`. |
| `I8d` | `move` rejects edge moves (top at 0, bottom at last, up at 0, down at last) and accepts non-edge moves. | Up to 20 profiles and all 4 positions, modeling target computation and guard separately. |
| `I9a` | `ProfileIndex` min-index exact map + full glob scan returns the same index as linear `findProfile` for any `limit`. | Up to 6 profiles (including duplicate literals and globs) and `0 <= limit <= N`. Bucket dispatch is not modeled in Z3; `test/properties.test.ts` P21 is the differential bucket test. |
| `I9b` | `RegistryIndex` (`providersById`) agrees with linear scans in `hasEntry`, `selectorKind`, and `bareSelectorUnique`. | Up to 6 registry entries over 5 abstract provider ids (including `""`). Case-insensitive provider matching and `allowIndex` true/false linear/indexed paths are checked live in C7. |
| `I9c` | `SchemaAnalysis.leaves.has(prop)` equals `mentionsProp(paths, prop)`. | Dot-joined paths with `prop` length <= 4 and `prefix` length <= 6. |
| `I9d` | Regex matches of representative globs imply the bucket key used by `findProfile` lookup. | Concrete provider-bucketed globs (`openai/gpt-*`, `together/meta-llama/*`) and char-bucketed globs (`gpt-*`, `open*/gpt-*`); general bucket dispatch is covered by `test/properties.test.ts` P21. |

Doctor reports overlapping globs, not only fully shadowed ones. `profileMainsOverlap` matches equal literals, glob overlap, and provider-qualified versus bare-id suffix overlaps case-insensitively; `checkProfiles` and `shadowWarning` say `is shadowed by` only for equal literals and `may be shadowed by` otherwise. Literal `:level` mains are compared raw, not parsed.

## Fixed regressions C1-C9

These behaviors are now fixed. Each is asserted by live fixed-behavior checks in Bun and, where modeled, by the listed Z3 proof. All checks must return true.

| ID | Fixed behavior | Verification |
|---|---|---|
| `C1` | A registered model-less tool schema is not claimed via `fallbackProps`, even beside a model-bearing schema. | Z3 `I3b`; `LIVE CHECK C1`. |
| `C2` | Explicit `@alias` or glob per-call patterns leave the spawn untouched. | Z3 `I4a`/`I4b`; `LIVE CHECK C2`. |
| `C3` | `doctor` warns about overlap for `openai/gpt-probe` before `openai/gpt-*` (`may be shadowed by`). | Z3 `I5b`; `LIVE CHECK C3`. |
| `C4` | `doctor` does not report shadow for `openai/gpt-6:high` after `openai/gpt-6`. | Z3 `I5c`; `LIVE CHECK C4`. |
| `C5` | `doctor` warns about overlap for `openai/*-4` before `openai/gpt-*`. | Z3 `I5a`; `LIVE CHECK C5`. |
| `C6` | `normalizeSelector` rejects malformed slashes (`/leading`, `provider/`, `provider/:high`) in suffix and field dialects. | Z3 `I6b`; `LIVE CHECK C6`. |
| `C7` | Mixed-case `OpenAI` registry provider yields `bareSelectorUnique` true, `doctor` does not report plugin rejection, and linear/indexed `hasEntry` plus find-miss entry fallback agree. | `LIVE CHECK C7`; `I9b` map equivalence. |
| `C8` | A cyclic nicobailon `chain` does not throw in `selectAdapter` or `handleToolCall`. | `LIVE CHECK C8`; `collectArraySlots` cycle `seen` guard. |
| `C9` | A quoted whitespace-only top-level subcommand warns. | `LIVE CHECK C9`; `handleCommand` trims the top-level subcommand. |

## Coverage record and maintenance

- **Covered files and functions:**
  - `config.ts`: `resolveProjectLayer`, `resolveGlobalLayer`, `resolveActiveLayer`, `readLayer`, `readConfig`, `projectActiveProfiles`, `profileMainPattern`, `profileMainsOverlap`, `globsOverlap`, `buildProfileIndex`, `findProfile`
  - `adapters.ts`: `ADAPTERS`, `analyzeSchema`, `matchesSchemaAnalysis`, `matchesSchema`, `selectAdapter`, `collectArraySlots` (options object and cycle `seen` guard), `normalizeSelector`
  - `hooks.ts`: `isExplicitPerCallModel`, `handleBeforeSubagentSpawn`, `routeToolSlots`, `handleToolCall`
  - `resolver.ts`: `parseSelector`, `createRegistrySnapshot` (`allowIndex`), `hasEntry` (linear and indexed paths), `selectorKind`, `bareSelectorUnique`, `adapterAcceptsSelector`
  - `session.ts`: `tokenizeArgs`
  - `commands.ts`: `handleCommand`, `cmdSet`, `cmdRemove`, `cmdMove`, `cmdPresetRemove`, `cmdPresetRename`, `checkProfiles`, `cmdDoctor`, `shadowWarning`
  - `completions.ts`: `quoteArg`
- **Differential bucket test:** `test/properties.test.ts` P21 covers `ProfileIndex` bucket dispatch (`globsByProvider`, `globsByChar`, `starGlobs`) against linear `findProfile`.
- **Last verified sync commit:** `7c76b8badc` (updated at the end of a change only after confirming the Z3 model and live checks match the code).

When a check fails after a change:
1. Inspect whether the code intentionally changed semantics or introduced a regression.
2. If the code broke an invariant, fix the code and keep the property unchanged.
3. If semantics intentionally changed (for example fixing a regression C1–C9), update the Z3 model and live checks in `scripts/verify-invariants.py`, re-run both `python3 scripts/verify-invariants.py` and `--self-test`, and update the coverage table and sync commit above.
