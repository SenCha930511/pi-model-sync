#!/usr/bin/env python3
"""Formal invariant proofs and live fixed-behavior checks for pi-model-sync using Z3 5.4.1."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import z3

ROOT = Path(__file__).resolve().parent.parent


def prove(name: str, solver: z3.Solver, negated_prop: z3.BoolRef) -> tuple[bool, str]:
    s = z3.Solver()
    s.add(solver.assertions())
    s.add(negated_prop)
    res = s.check()
    if res == z3.unsat:
        return True, f"PROVEN (UNSAT): {name}"
    if res == z3.sat:
        return False, f"FALSIFIED (SAT): {name} -> {s.model()}"
    return False, f"INCONCLUSIVE ({res}): {name}"


# ── I1: Layer Precedence & Fail-Closed Soundness ──────────────────


Fs, (MISSING, VALID, INVALID, NON_FILE, STAT_ERR, READ_ERR) = z3.EnumSort(
    "FsState", ["MISSING", "VALID", "INVALID", "NON_FILE", "STAT_ERR", "READ_ERR"]
)
Layer, (L_PROJECT, L_GLOBAL) = z3.EnumSort("Layer", ["PROJECT", "GLOBAL"])
Target, (T_PROJ_OMP, T_PROJ_PI, T_GLOB_ENV, T_GLOB_OMP, T_GLOB_PI) = z3.EnumSort(
    "Target", ["PROJ_OMP", "PROJ_PI", "GLOB_ENV", "GLOB_OMP", "GLOB_PI"]
)
Doc, (LEGACY, NAMED) = z3.EnumSort("Doc", ["LEGACY", "NAMED"])
Active, (ACT_ABSENT, ACT_EMPTY, ACT_DANGLING, ACT_VALID) = z3.EnumSort(
    "Active", ["ACT_ABSENT", "ACT_EMPTY", "ACT_DANGLING", "ACT_VALID"]
)
Sess, (S_NONE, S_PAUSED, S_DANGLING, S_VALID) = z3.EnumSort(
    "Sess", ["S_NONE", "S_PAUSED", "S_DANGLING", "S_VALID"]
)
Out, (OUT_PAUSED, OUT_SESS_ERR, OUT_SESS_OK, OUT_LEGACY, OUT_DISK_ERR, OUT_DISK_OK) = z3.EnumSort(
    "Out", ["OUT_PAUSED", "OUT_SESS_ERR", "OUT_SESS_OK", "OUT_LEGACY", "OUT_DISK_ERR", "OUT_DISK_OK"]
)
PatKind, (ABSENT, REF_MATCH, REF_MISMATCH, ALIAS, GLOB) = z3.EnumSort(
    "PatKind", ["ABSENT", "REF_MATCH", "REF_MISMATCH", "ALIAS", "GLOB"]
)


def check_i1(mutate: str | None = None) -> list[tuple[bool, str]]:

    proj_omp = z3.Const("proj_omp", Fs)
    proj_pi = z3.Const("proj_pi", Fs)
    glob_omp = z3.Const("glob_omp", Fs)
    glob_pi = z3.Const("glob_pi", Fs)
    env_set = z3.Bool("env_set")
    env_fs = z3.Const("env_fs", Fs)

    def probe_exists(fs: z3.ExprRef) -> z3.BoolRef:
        if mutate == "ignore_stat_err":
            return z3.And(fs != MISSING, fs != NON_FILE, fs != STAT_ERR)
        return z3.And(fs != MISSING, fs != NON_FILE)

    def fs_error(fs: z3.ExprRef) -> z3.BoolRef:
        return z3.Or(fs == STAT_ERR, fs == READ_ERR, fs == INVALID)

    proj_omp_exists = probe_exists(proj_omp)
    proj_pi_exists = probe_exists(proj_pi)
    glob_omp_exists = probe_exists(glob_omp)
    glob_pi_exists = probe_exists(glob_pi)

    active_layer = z3.If(z3.Or(proj_omp_exists, proj_pi_exists), L_PROJECT, L_GLOBAL)
    active_target = z3.If(
        proj_omp_exists,
        T_PROJ_OMP,
        z3.If(
            proj_pi_exists,
            T_PROJ_PI,
            z3.If(
                env_set,
                T_GLOB_ENV,
                z3.If(
                    glob_omp_exists,
                    T_GLOB_OMP,
                    z3.If(glob_pi_exists, T_GLOB_PI, T_GLOB_OMP),
                ),
            ),
        ),
    )

    active_fs = z3.If(
        active_target == T_PROJ_OMP,
        proj_omp,
        z3.If(
            active_target == T_PROJ_PI,
            proj_pi,
            z3.If(
                active_target == T_GLOB_ENV,
                env_fs,
                z3.If(active_target == T_GLOB_OMP, glob_omp, glob_pi),
            ),
        ),
    )
    active_has_error = fs_error(active_fs)
    # Derived model of readConfig / projectActiveProfiles: readConfig returns empty
    # profiles on any layer error, and projectActiveProfiles only returns the layer's
    # profiles when the layer parsed cleanly and contains at least one profile.
    has_profiles = z3.Bool("has_profiles")
    if mutate == "allow_err_profiles":
        profiles_nonempty = z3.And(z3.Or(active_fs == VALID, active_has_error), has_profiles)
    else:
        profiles_nonempty = z3.And(active_fs == VALID, has_profiles)

    s = z3.Solver()
    results: list[tuple[bool, str]] = []
    # I1a: Any project file or project stat/read/invalid error prevents fallback to global
    results.append(
        prove(
            "I1a: project presence or stat error never falls back to global",
            s,
            z3.And(
                z3.Or(
                    z3.And(proj_omp != MISSING, proj_omp != NON_FILE),
                    z3.And(proj_pi != MISSING, proj_pi != NON_FILE),
                ),
                active_layer != L_PROJECT,
            ),
        )
    )
    # I1b: Any active error yields empty profiles (fail closed)
    results.append(
        prove(
            "I1b: any active layer error (stat/read/invalid) forces empty profiles",
            s,
            z3.And(active_has_error, profiles_nonempty),
        )
    )
    # I1c: .omp dominates .pi and is write target when neither exists
    proj_write = z3.If(proj_omp_exists, T_PROJ_OMP, z3.If(proj_pi_exists, T_PROJ_PI, T_PROJ_OMP))
    if mutate == "prefer_pi":
        proj_write = z3.If(proj_pi_exists, T_PROJ_PI, T_PROJ_OMP)
    results.append(
        prove(
            "I1c: .omp strictly dominates .pi and defaults as write target",
            s,
            z3.Or(
                z3.And(proj_omp_exists, proj_write != T_PROJ_OMP),
                z3.And(z3.Not(proj_omp_exists), z3.Not(proj_pi_exists), proj_write != T_PROJ_OMP),
            ),
        )
    )
    return results


# ── I2: Preset Projection & Fail-Closed Isolation ─────────────────


def check_i2(mutate: str | None = None) -> list[tuple[bool, str]]:

    doc = z3.Const("doc", Doc)
    active = z3.Const("active", Active)
    sess = z3.Const("sess", Sess)

    out = z3.If(
        sess == S_PAUSED,
        OUT_PAUSED,
        z3.If(
            sess == S_DANGLING,
            OUT_SESS_ERR if mutate != "fallback_dangling_sess" else OUT_DISK_OK,
            z3.If(
                sess == S_VALID,
                OUT_SESS_OK,
                z3.If(
                    doc == LEGACY,
                    OUT_LEGACY,
                    z3.If(active == ACT_VALID, OUT_DISK_OK, OUT_DISK_ERR),
                ),
            ),
        ),
    )

    profiles_nonempty = z3.And(out != OUT_PAUSED, out != OUT_SESS_ERR, out != OUT_DISK_ERR)
    has_warning = z3.Or(out == OUT_PAUSED, out == OUT_SESS_ERR, out == OUT_DISK_ERR)
    if mutate == "allow_unselected_route":
        profiles_nonempty = out != OUT_PAUSED

    s = z3.Solver()
    return [
        prove("I2a: paused session always yields zero profiles", s, z3.And(sess == S_PAUSED, profiles_nonempty)),
        prove(
            "I2b: named doc with missing/empty/dangling activePreset (and no valid session preset) fails closed with warning",
            s,
            z3.And(
                doc == NAMED,
                active != ACT_VALID,
                sess != S_VALID,
                z3.Or(profiles_nonempty, z3.Not(has_warning)),
            ),
        ),
        prove(
            "I2c: dangling session preset never falls back to disk active preset",
            s,
            z3.And(sess == S_DANGLING, z3.Or(profiles_nonempty, z3.Not(has_warning))),
        ),
    ]


# ── I3: Adapter Schema Disjointness & Model-Less Fallback ─────────


def check_i3(mutate: str | None = None) -> list[tuple[bool, str]]:
    # Atoms for top-level paths, nested paths, and leaf names
    names = [
        "calls",
        "calls.model",
        "agent",
        "task",
        "workflow",
        "action",
        "options",
        "model",
        "prompt",
        "subagent_type",
        "thinking",
        "name",
        "title",
        "children",
        "tasks",
        "chain",
        "interactive",
        "resumeSessionId",
    ]
    top = {n: z3.Bool(f"top_{n}") for n in names if "." not in n}
    paths = {**top, "calls.model": z3.Bool("path_calls_model")}
    nested = {n: z3.Bool(f"nested_{n}") for n in names if "." not in n}

    def mentions(prop: str) -> z3.BoolRef:
        return z3.Or(top[prop], nested[prop])

    # Exact encoding of adapters.ts ADAPTERS table
    adapters = {
        "mjakl": {
            "tools": {"subagent"},
            "req": ["calls", "calls.model"],
            "forb": ["subagent_type", "workflow", "name", "children", "tasks", "chain"],
        },
        "nicobailon": {
            "tools": {"subagent"},
            "req": ["agent", "task", "workflow", "action", "options", "model"],
            "forb": ["calls", "subagent_type", "children", "resumeSessionId"],
        },
        "tintinweb": {
            "tools": {"Agent"},
            "req": ["prompt", "subagent_type", "model", "thinking"],
            "forb": ["calls", "workflow", "children", "tasks", "chain"],
        },
        "gotgenes": {
            "tools": {"subagent"},
            "req": ["prompt", "subagent_type", "model"],
            "forb": ["calls", "workflow", "children", "tasks", "chain"],
        },
        "hazat": {
            "tools": {"subagent"},
            "req": ["name", "task", "interactive", "resumeSessionId", "model"],
            "forb": ["subagent_type", "calls", "children", "workflow"],
        },
        "edxeth": {
            "tools": {"subagent"},
            "req": ["name", "task", "title", "children", "model"],
            "forb": ["subagent_type", "calls", "workflow"],
        },
    }

    def matches_schema(aid: str) -> z3.BoolRef:
        spec = adapters[aid]
        req = [paths[p] for p in spec["req"]]
        forb = [] if mutate == "drop_forb" else [z3.Not(mentions(p)) for p in spec["forb"]]
        return z3.And(*(req + forb))

    # Prove all same-toolName pairs mutually disjoint
    s = z3.Solver()
    ids = list(adapters.keys())
    pair_disjunctions: list[z3.BoolRef] = []
    for i in range(len(ids)):
        for j in range(i + 1, len(ids)):
            a, b = ids[i], ids[j]
            if adapters[a]["tools"] & adapters[b]["tools"]:
                pair_disjunctions.append(z3.And(matches_schema(a), matches_schema(b)))

    results: list[tuple[bool, str]] = []
    results.append(
        prove(
            "I3a: all 6 adapter schema fingerprints are pairwise disjoint on shared toolNames",
            s,
            z3.Or(*pair_disjunctions),
        )
    )

    # I3b: a registered schema with properties but no model leaf never enters fallbackProps.
    analyses_present = z3.Bool("analyses_present")
    schema_has_properties = z3.Bool("schema_has_properties")
    schema_has_model = z3.Or(top["model"], nested["model"], paths["calls.model"])
    installed_count_zero = z3.And(*[z3.Not(matches_schema(aid)) for aid in ids])
    input_has_calls = z3.Bool("input_has_calls")
    mjakl_collects = input_has_calls
    if mutate == "allow_modelless_fallback":
        fallback_eligible = z3.BoolVal(True)
    else:
        fallback_eligible = z3.Or(z3.Not(analyses_present), z3.Not(schema_has_properties), schema_has_model)
    s3b = z3.Solver()
    s3b.add(
        analyses_present,
        schema_has_properties,
        z3.Not(schema_has_model),
        installed_count_zero,
        input_has_calls,
        mjakl_collects,
    )
    results.append(
        prove(
            "I3b: registered model-less tool schema is never claimed via fallbackProps",
            s3b,
            z3.And(
                analyses_present,
                schema_has_properties,
                z3.Not(schema_has_model),
                installed_count_zero,
                input_has_calls,
                mjakl_collects,
                fallback_eligible,
            ),
        )
    )
    return results


# ── I4: Explicit Per-Call Model Preservation ─────────────────────


def check_i4(mutate: str | None = None) -> list[tuple[bool, str]]:
    has_inv = z3.Bool("has_inv")
    has_role = z3.Bool("has_role")
    p0 = z3.Const("p0", PatKind)
    p1 = z3.Const("p1", PatKind)

    patterns_nonempty = z3.Or(p0 != ABSENT, p1 != ABSENT)
    any_matches_current = z3.Or(p0 == REF_MATCH, p1 == REF_MATCH)
    if mutate == "check_only_first":
        any_matches_current = p0 == REF_MATCH

    is_explicit = z3.And(has_inv, z3.Not(has_role), patterns_nonempty, z3.Not(any_matches_current))

    none_match = z3.And(p0 != REF_MATCH, p1 != REF_MATCH)
    s = z3.Solver()
    return [
        prove(
            "I4a: explicit per-call decision holds iff no pattern matches the current model (all pattern kinds)",
            s,
            z3.And(
                has_inv,
                z3.Not(has_role),
                patterns_nonempty,
                is_explicit != none_match,
            ),
        ),
        prove(
            "I4b: explicit @alias or glob per-call pattern is treated as explicit",
            s,
            z3.And(
                has_inv,
                z3.Not(has_role),
                z3.Or(p0 == ALIAS, p0 == GLOB),
                p1 == ABSENT,
                z3.Not(is_explicit),
            ),
        ),
    ]


# ── I5: Glob Overlap & Doctor Consistency (Z3 Regex Theory) ───────


def check_i5() -> list[tuple[bool, str]]:
    any_str = z3.Star(z3.AllChar(z3.ReSort(z3.StringSort())))
    re_openai_any4 = z3.Concat(z3.Re("openai/"), any_str, z3.Re("-4"))
    re_openai_gpt = z3.Concat(z3.Re("openai/gpt-"), any_str)
    s = z3.Solver()
    results: list[tuple[bool, str]] = [
        prove(
            "I5a: openai/gpt-4 matches both openai/*-4 and openai/gpt-* (doctor overlap is real)",
            s,
            z3.Not(
                z3.And(
                    z3.InRe(z3.StringVal("openai/gpt-4"), re_openai_any4),
                    z3.InRe(z3.StringVal("openai/gpt-4"), re_openai_gpt),
                )
            ),
        ),
        prove(
            "I5b: openai/gpt-probe matches openai/gpt-* (literal/glob overlap reported as may be shadowed)",
            s,
            z3.Not(z3.InRe(z3.StringVal("openai/gpt-probe"), re_openai_gpt)),
        ),
    ]
    lit_a = z3.String("lit_a")
    lit_b = z3.String("lit_b")
    s_lit = z3.Solver()
    s_lit.add(lit_a == z3.StringVal("openai/gpt-6"), lit_b == z3.StringVal("openai/gpt-6:high"))
    results.append(
        prove(
            "I5c: distinct literal mains openai/gpt-6 and openai/gpt-6:high do not overlap (raw comparison)",
            s_lit,
            z3.And(lit_a == lit_b),
        )
    )
    return results


# ── I6: Selector Normalization vs Parsing & Exact-Only Soundness ──


def check_i6(mutate: str | None = None) -> list[tuple[bool, str]]:
    has_at = z3.Bool("has_at")
    has_star = z3.Bool("has_star")
    starts_slash = z3.Bool("starts_slash")
    has_slash = z3.Bool("has_slash")
    empty_after_slash = z3.Bool("empty_after_slash")  # e.g. "provider/:high" after stripping :high
    can_enum = z3.Bool("can_enum")
    reg_has_prov_id = z3.Bool("reg_has_prov_id")
    allow_bare = z3.Bool("allow_bare")

    # parseSelector (for non-alias, non-glob, after stripping :level)
    parse_ok = z3.And(
        z3.Not(has_at),
        z3.Not(has_star),
        z3.Not(starts_slash),
        z3.Implies(has_slash, z3.Not(empty_after_slash)),
    )
    if mutate == "allow_malformed_slash":
        norm_ok = z3.And(z3.Not(has_at), z3.Not(has_star), z3.Or(allow_bare, has_slash))
    else:
        norm_ok = z3.And(
            z3.Not(has_at),
            z3.Not(has_star),
            z3.Not(starts_slash),
            z3.Implies(has_slash, z3.Not(empty_after_slash)),
            z3.Or(allow_bare, has_slash),
        )

    # edxeth acceptance: allow_bare=False, allow_alias=False, allow_glob=False, requires selectorKind=="provider-id"
    edxeth_kind_prov_id = z3.And(parse_ok, has_slash, can_enum, reg_has_prov_id)
    edxeth_accepts = norm_ok if mutate == "skip_bare_check" else z3.And(norm_ok, edxeth_kind_prov_id)

    s = z3.Solver()
    s.add(z3.Not(allow_bare))
    results = [
        prove(
            "I6a: exact-only dialect (edxeth) accepts ONLY registry-confirmed authenticated (provider, id)",
            s,
            z3.And(edxeth_accepts, z3.Or(z3.Not(can_enum), z3.Not(reg_has_prov_id), starts_slash, empty_after_slash)),
        )
    ]

    s_agree = z3.Solver()
    s_agree.add(allow_bare)
    results.append(
        prove(
            "I6b: normalizeSelector and parseSelector agree on references when allowBareId is true and reject malformed slashes",
            s_agree,
            norm_ok != parse_ok,
        )
    )
    return results


# ── I7: Command Tokenizer & Completion Quoting Round-Trip (Z3 Str) ─

# ECMAScript \s character set (WhiteSpace + LineTerminator).
JS_WHITESPACE = [
    " ",
    "\t",
    "\n",
    "\r",
    "\f",
    "\v",
    "\u00a0",
    "\ufeff",
    "\u1680",
    *[chr(code) for code in range(0x2000, 0x200B)],
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
]


def check_i7(mutate: str | None = None) -> list[tuple[bool, str]]:
    any_str = z3.Star(z3.AllChar(z3.ReSort(z3.StringSort())))
    ws_re = z3.Union(*[z3.Re(ch) for ch in JS_WHITESPACE])
    s_val = z3.String("s_val")
    # Alphabet without quote chars (matching quoteArg precondition)
    no_quotes = z3.And(
        z3.Not(z3.Contains(s_val, z3.StringVal('"'))),
        z3.Not(z3.Contains(s_val, z3.StringVal("'"))),
    )
    has_ws = z3.InRe(s_val, z3.Concat(any_str, ws_re, any_str))
    is_empty = s_val == z3.StringVal("")
    starts_dash = z3.PrefixOf(z3.StringVal("-"), s_val)
    if mutate == "space_only_quote":
        should_quote = z3.Or(is_empty, z3.Contains(s_val, z3.StringVal(" ")), starts_dash)
    elif mutate == "no_dash_quote":
        should_quote = z3.Or(is_empty, has_ws)
    else:
        should_quote = z3.Or(is_empty, has_ws, starts_dash)

    # quoteArg stage: wraps empty, whitespace-containing, or dash-leading values in double quotes.
    emitted = z3.If(should_quote, z3.Concat(z3.StringVal('"'), s_val, z3.StringVal('"')), s_val)

    # tokenizeArgs stage: quoted tokens stay single tokens with quotes stripped; unquoted
    # tokens split on whitespace and empty unquoted tokens are dropped.
    tok_quoted = z3.PrefixOf(z3.StringVal('"'), emitted)
    emitted_has_ws = z3.InRe(emitted, z3.Concat(any_str, ws_re, any_str))
    tok_intact = z3.Or(tok_quoted, z3.And(z3.Not(emitted_has_ws), emitted != z3.StringVal("")))
    tok_value = z3.If(tok_quoted, z3.SubString(emitted, 1, z3.Length(emitted) - 2), emitted)
    treated_as_flag = z3.And(z3.Not(tok_quoted), z3.PrefixOf(z3.StringVal("-"), tok_value))

    solver = z3.Solver()
    solver.add(no_quotes, z3.Length(s_val) <= 16)
    return [
        prove(
            "I7a: quoteArg round-trips exactly through tokenizeArgs as one intact token without flag parsing",
            solver,
            z3.Or(tok_value != s_val, z3.Not(tok_intact), treated_as_flag),
        ),
        prove(
            "I7b: an unquoted quoteArg value never contains whitespace, starts with '-', or is empty",
            solver,
            z3.And(z3.Not(tok_quoted), z3.Or(has_ws, starts_dash, is_empty)),
        ),
    ]


# ── I8: Profile & Preset Command State Machine Invariants ─────────


def check_i8(mutate: str | None = None) -> list[tuple[bool, str]]:
    results: list[tuple[bool, str]] = []

    # I8a: Canonical subagent shape inductive under add / set(*) / set(agent) / remove(agent)
    is_map = z3.Bool("is_map")
    non_star_count = z3.Int("non_star_count")
    has_star = z3.Bool("has_star")
    canonical_pre = z3.If(is_map, non_star_count >= 1, z3.BoolVal(True))

    op = z3.Int("op")  # 0=add, 1=set(*), 2=set(non-star), 3=remove(non-star), 4=remove(*)
    rem_non_star = z3.Int("rem_non_star")

    next_is_map = z3.If(
        op == 0,
        z3.BoolVal(False),
        z3.If(
            op == 1,
            non_star_count >= 1,
            z3.If(
                op == 2,
                z3.BoolVal(True),
                z3.If(
                    op == 3,
                    z3.If(rem_non_star >= 1, z3.BoolVal(True), z3.BoolVal(False)),
                    # op == 4 (remove *): only valid on map; remaining keys are non_star_count >= 1
                    non_star_count >= 1,
                ),
            ),
        ),
    )
    if mutate == "no_collapse_set_star":
        next_is_map = z3.If(op == 1, z3.BoolVal(True), next_is_map)

    next_non_star = z3.If(
        op == 0,
        z3.IntVal(0),
        z3.If(
            op == 1,
            non_star_count,
            z3.If(op == 2, non_star_count + 1, z3.If(op == 3, rem_non_star, non_star_count)),
        ),
    )
    canonical_post = z3.If(next_is_map, next_non_star >= 1, z3.BoolVal(True))

    s8a = z3.Solver()
    s8a.add(canonical_pre, non_star_count >= 0, op >= 0, op <= 4)
    s8a.add(z3.Implies(op == 3, z3.And(is_map, rem_non_star >= 0, rem_non_star == non_star_count - 1)))
    s8a.add(z3.Implies(op == 4, z3.And(is_map, has_star)))
    results.append(prove("I8a: canonical subagents shape (!isMap || nonStarCount >= 1) is inductive", s8a, z3.Not(canonical_post)))

    # I8b: preset remove never leaves activePreset dangling
    active_idx = z3.Int("active_idx")  # -1 = unselected, 0..N-1 = valid
    target_idx = z3.Int("target_idx")
    n_presets = z3.Int("n_presets")
    can_remove = z3.And(target_idx >= 0, target_idx < n_presets, target_idx != active_idx)
    if mutate == "allow_remove_active":
        can_remove = z3.And(target_idx >= 0, target_idx < n_presets)
    active_still_valid_after_remove = z3.Or(active_idx == -1, z3.And(active_idx >= 0, active_idx < n_presets, active_idx != target_idx))
    s8b = z3.Solver()
    s8b.add(n_presets >= 1, n_presets <= 10, active_idx >= -1, active_idx < n_presets, can_remove)
    results.append(prove("I8b: preset remove never leaves activePreset dangling", s8b, z3.Not(active_still_valid_after_remove)))

    # I8c: preset rename preserves activePreset validity and preset key uniqueness.
    # Ten symbolic preset-name ints model the map keys; rename replaces old_idx with a fresh name.
    name = [z3.Int(f"name_{i}") for i in range(10)]
    old_idx = z3.Int("old_idx")
    new_name = z3.Int("new_name")
    s8c = z3.Solver()
    s8c.add(n_presets >= 1, n_presets <= 10)
    s8c.add(active_idx >= -1, active_idx < n_presets)
    s8c.add(old_idx >= 0, old_idx < n_presets)
    for i in range(10):
        for j in range(i + 1, 10):
            s8c.add(z3.Implies(z3.And(i < n_presets, j < n_presets), name[i] != name[j]))
    if mutate != "allow_duplicate_rename":
        for i in range(10):
            s8c.add(z3.Implies(i < n_presets, new_name != name[i]))
    post_name = [z3.If(z3.IntVal(i) == old_idx, new_name, name[i]) for i in range(10)]
    post_distinct = z3.And(
        *[
            z3.Implies(z3.And(i < n_presets, j < n_presets), post_name[i] != post_name[j])
            for i in range(10)
            for j in range(i + 1, 10)
        ]
    )
    new_active = z3.If(active_idx == old_idx, z3.IntVal(-2) if mutate == "rename_drops_active" else old_idx, active_idx)
    active_valid = z3.Or(new_active == -1, z3.And(new_active >= 0, new_active < n_presets))
    results.append(
        prove(
            "I8c: preset rename preserves activePreset validity and unique preset keys",
            s8c,
            z3.Or(z3.Not(post_distinct), z3.Not(active_valid)),
        )
    )

    # I8d: move target computation and guard. Edge moves are rejected; non-edge moves are accepted.
    len_p = z3.Int("len_p")
    idx = z3.Int("idx")
    pos = z3.Int("pos")  # 0=top, 1=bottom, 2=up, 3=down
    target = z3.If(pos == 0, 0, z3.If(pos == 1, len_p - 1, z3.If(pos == 2, idx - 1, idx + 1)))
    if mutate == "allow_noop_move":
        rejected = z3.Or(target < 0, target >= len_p)
    else:
        rejected = z3.Or(target < 0, target >= len_p, target == idx)
    edge = z3.Or(
        z3.And(pos == 0, idx == 0),
        z3.And(pos == 1, idx == len_p - 1),
        z3.And(pos == 2, idx == 0),
        z3.And(pos == 3, idx == len_p - 1),
    )
    non_edge = z3.Or(
        z3.And(pos == 0, idx > 0),
        z3.And(pos == 1, idx < len_p - 1),
        z3.And(pos == 2, idx > 0),
        z3.And(pos == 3, idx < len_p - 1),
    )
    s8d = z3.Solver()
    s8d.add(len_p >= 1, len_p <= 20, idx >= 0, idx < len_p, pos >= 0, pos <= 3)
    results.append(
        prove(
            "I8d: move rejects edge moves (top at 0, bottom at last, up at 0, down at last) and accepts non-edge moves",
            s8d,
            z3.Or(z3.And(edge, z3.Not(rejected)), z3.And(non_edge, rejected)),
        )
    )
    return results


# ── I9: Fast-Path Optimization Equivalence Proofs ─────────────────


def check_i9(mutate: str | None = None) -> list[tuple[bool, str]]:
    results: list[tuple[bool, str]] = []
    N = 6
    # I9a: ProfileIndex exact-min + full glob scan equivalence with linear scan for arbitrary limit 0..N.
    # Bucket dispatch is not modeled here; test/properties.test.ts P21 is the differential bucket test.
    is_glob = [z3.Bool(f"g_{i}") for i in range(N)]
    matches_full = [z3.Bool(f"mf_{i}") for i in range(N)]
    matches_bare = [z3.Bool(f"mb_{i}") for i in range(N)]
    # Same main key constraint for exact entries: if two literals have the same main, they agree on matches_full & matches_bare
    key_id = [z3.Int(f"k_{i}") for i in range(N)]
    full_key = z3.Int("full_key")
    bare_key = z3.Int("bare_key")
    limit = z3.Int("limit")

    s9a = z3.Solver()
    s9a.add(limit >= 0, limit <= N)
    for i in range(N):
        s9a.add(
            z3.Implies(
                z3.Not(is_glob[i]),
                z3.And(matches_full[i] == (key_id[i] == full_key), matches_bare[i] == (key_id[i] == bare_key)),
            )
        )

    def matches(i: int) -> z3.BoolRef:
        return z3.Or(matches_full[i], matches_bare[i])

    # Linear scan oracle
    linear_idx: z3.ArithRef = z3.IntVal(N)
    for i in range(N - 1, -1, -1):
        linear_idx = z3.If(z3.And(i < limit, matches(i)), z3.IntVal(i), linear_idx)

    # Indexed lookup: minimum index per exact key across full list, plus glob scan < best
    def min_exact_for(target_key: z3.ExprRef) -> z3.ArithRef:
        res: z3.ArithRef = z3.IntVal(N)
        for i in range(N - 1, -1, -1):
            if mutate == "last_exact_wins":
                pass
            res = z3.If(z3.And(z3.Not(is_glob[i]), key_id[i] == target_key), z3.IntVal(i), res)
        if mutate == "last_exact_wins":
            res = z3.IntVal(N)
            for i in range(N):
                res = z3.If(z3.And(z3.Not(is_glob[i]), key_id[i] == target_key), z3.IntVal(i), res)
        return res

    best = z3.If(min_exact_for(full_key) < limit, min_exact_for(full_key), limit)
    eb = min_exact_for(bare_key)
    best = z3.If(eb < best, eb, best)
    for i in range(N):
        best = z3.If(z3.And(i < best, is_glob[i], matches(i)), z3.IntVal(i), best)
    best = z3.If(best < limit, best, z3.IntVal(N))

    results.append(
        prove(
            "I9a: ProfileIndex min-exact + full glob scan === linear findProfile (bucket dispatch covered by P21)",
            s9a,
            best != linear_idx,
        )
    )

    # I9b: RegistryIndex providersById equivalence with linear entry scans
    M = 6
    e_prov = [z3.Int(f"ep_{i}") for i in range(M)]
    e_id = [z3.Int(f"ei_{i}") for i in range(M)]
    q_has_prov = z3.Bool("q_has_prov")
    q_prov = z3.Int("q_prov")
    q_id = z3.Int("q_id")
    q_base = z3.Int("q_base")
    cur_prov = z3.Int("cur_prov")  # 0 means "" (empty)

    # Linear specs
    lin_prov_id = z3.Or(*[z3.And(e_id[i] == q_id, e_prov[i] == q_prov) for i in range(M)])
    lin_bare_any = z3.Or(*[e_id[i] == q_base for i in range(M)])
    # Distinct provider count for q_base (over small bounded domain 0..4)
    P = 5
    s9b = z3.Solver()
    for i in range(M):
        s9b.add(e_prov[i] >= 0, e_prov[i] < P)
    s9b.add(q_prov >= 0, q_prov < P, cur_prov >= 0, cur_prov < P)

    # Index: providers_for(id, p) == exists i: e_id[i]==id && e_prov[i]==p
    def idx_has(id_val: z3.ExprRef, p_val: z3.ExprRef) -> z3.BoolRef:
        return z3.Or(*[z3.And(e_id[i] == id_val, e_prov[i] == p_val) for i in range(M)])

    def idx_any(id_val: z3.ExprRef) -> z3.BoolRef:
        return z3.Or(*[idx_has(id_val, z3.IntVal(p)) for p in range(P)])

    prov_count = z3.Sum(*[z3.If(idx_has(q_base, z3.IntVal(p)), 1, 0) for p in range(P)])
    if mutate == "ignore_empty_prov_guard":
        idx_unique = z3.If(idx_has(q_base, cur_prov), z3.BoolVal(True), prov_count == 1)
    else:
        idx_unique = z3.If(z3.And(cur_prov != 0, idx_has(q_base, cur_prov)), z3.BoolVal(True), prov_count == 1)

    lin_providers_set = [z3.Or(*[z3.And(e_id[i] == q_base, e_prov[i] == p) for i in range(M)]) for p in range(P)]
    lin_count = z3.Sum(*[z3.If(lin_providers_set[p], 1, 0) for p in range(P)])
    lin_unique = z3.If(
        z3.And(cur_prov != 0, z3.Or(*[z3.And(e_id[i] == q_base, e_prov[i] == cur_prov) for i in range(M)])),
        z3.BoolVal(True),
        lin_count == 1,
    )

    results.append(
        prove(
            "I9b: RegistryIndex (providersById map) === linear entries scan (hasRegistryModel, selectorKind, bareSelectorUnique)",
            s9b,
            z3.Or(
                idx_has(q_id, q_prov) != lin_prov_id,
                idx_any(q_base) != lin_bare_any,
                idx_unique != lin_unique,
            ),
        )
    )

    # I9c: SchemaAnalysis.leaves equivalence with mentionsProp(paths, prop)
    prop_str = z3.String("prop_str")
    prefix_part = z3.String("prefix_part")
    leaf_part = z3.String("leaf_part")
    has_dot = z3.Bool("has_dot")
    constructed_path = z3.If(
        has_dot,
        z3.Concat(prefix_part, z3.StringVal("."), leaf_part),
        leaf_part,
    )
    s9c = z3.Solver()
    s9c.add(z3.Length(prop_str) >= 1, z3.Length(prop_str) <= 4, z3.Not(z3.Contains(prop_str, z3.StringVal("."))))
    s9c.add(z3.Length(leaf_part) >= 1, z3.Length(leaf_part) <= 4, z3.Not(z3.Contains(leaf_part, z3.StringVal("."))))
    s9c.add(z3.Length(prefix_part) >= 1, z3.Length(prefix_part) <= 6)
    mentions_spec = z3.Or(constructed_path == prop_str, z3.SuffixOf(z3.Concat(z3.StringVal("."), prop_str), constructed_path))
    leaf_check = constructed_path == prop_str if mutate == "drop_leaf_check" else leaf_part == prop_str
    results.append(prove("I9c: SchemaAnalysis.leaves === mentionsProp(paths, prop)", s9c, leaf_check != mentions_spec))

    # I9d: Concrete glob bucket implications. General bucket dispatch is covered by
    # test/properties.test.ts P21; these prove representative regex matches imply the
    # provider/char bucket key computed by findProfile's lookup.
    any_str = z3.Star(z3.AllChar(z3.ReSort(z3.StringSort())))
    glob_target = z3.String("glob_target")
    slash_idx = z3.IndexOf(glob_target, z3.StringVal("/"), 0)
    s9d = z3.Solver()
    results.append(
        prove(
            "I9d: provider-bucketed glob openai/gpt-* matches only targets whose provider slice is openai",
            s9d,
            z3.And(
                z3.InRe(glob_target, z3.Concat(z3.Re("openai/gpt-"), any_str)),
                z3.Or(slash_idx <= 0, z3.SubString(glob_target, 0, slash_idx) != z3.StringVal("openai")),
            ),
        )
    )
    if mutate == "drop_provider_slash_check":
        broken_slice = z3.SubString(glob_target, 0, z3.IntVal(len("together") + 1 + "meta-llama/".index("/")))
        provider_ok = broken_slice == z3.StringVal("together")
    else:
        provider_ok = z3.And(slash_idx > 0, z3.SubString(glob_target, 0, slash_idx) == z3.StringVal("together"))
    results.append(
        prove(
            "I9d: provider-bucketed glob together/meta-llama/* (slash inside rest) matches only targets in provider bucket together",
            s9d,
            z3.And(
                z3.InRe(glob_target, z3.Concat(z3.Re("together/meta-llama/"), any_str)),
                z3.Not(provider_ok),
            ),
        )
    )
    results.append(
        prove(
            "I9d: char-bucketed glob gpt-* matches only targets whose first char is g",
            s9d,
            z3.And(
                z3.InRe(glob_target, z3.Concat(z3.Re("gpt-"), any_str)),
                z3.SubString(glob_target, 0, 1) != z3.StringVal("g"),
            ),
        )
    )
    results.append(
        prove(
            "I9d: char-bucketed glob open*/gpt-* (star before slash) matches only targets whose first char is o",
            s9d,
            z3.And(
                z3.InRe(glob_target, z3.Concat(z3.Re("open"), any_str, z3.Re("/gpt-"), any_str)),
                z3.SubString(glob_target, 0, 1) != z3.StringVal("o"),
            ),
        )
    )
    return results


def run_live_checks() -> list[tuple[bool, str]]:
    root_posix = ROOT.as_posix()
    script = r"""
import { selectAdapter, normalizeSelector } from "__ROOT__/adapters.ts";
import type { SelectorDialect } from "__ROOT__/adapters.ts";
import { handleBeforeSubagentSpawn, handleToolCall } from "__ROOT__/hooks.ts";
import { bareSelectorUnique, createRegistrySnapshot, piSelectorResolvable, selectorKind } from "__ROOT__/resolver.ts";
import { commandHandler } from "__ROOT__/commands.ts";
import { createSessionState } from "__ROOT__/session.ts";
import { writeConfig } from "__ROOT__/config.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "pms-live-"));
const cfgPath = path.join(dir, "cfg.json");
const prev = process.env.PI_MODEL_SYNC_CONFIG;
process.env.PI_MODEL_SYNC_CONFIG = cfgPath;
const results: Array<{ id: string; hit: boolean }> = [];
const record = (id: string, hit: boolean) => results.push({ id, hit });

type ProfileLite = { main: string; subagents: string };

try {
  // C1: registered model-less tool schema is not claimed via fallbackProps, even beside a model-bearing schema.
  const modelLess = {
    name: "subagent",
    parameters: {
      type: "object",
      properties: { agent: { type: "string" }, task: { type: "string" }, calls: { type: "array" } },
    },
  };
  const modelBearing = {
    name: "subagent",
    parameters: {
      type: "object",
      properties: { calls: { type: "array" }, model: { type: "string" } },
    },
  };
  const c1 = selectAdapter("subagent", { calls: [{ agent: "scout" }] }, [modelLess]);
  const c1Mixed = selectAdapter("subagent", { calls: [{ agent: "scout" }] }, [modelBearing, modelLess]);
  record("C1", c1.kind === "none" && c1Mixed.kind === "none");

  const baseCtx = {
    cwd: dir,
    models: {
      current: () => ({ provider: "openai", id: "gpt-6" }),
      resolve: () => true,
      list: () => [],
    },
  };

  // C2: explicit @alias and glob per-call patterns leave the spawn untouched.
  writeConfig(cfgPath, { profiles: [{ main: "openai/gpt-6", subagents: "openai/mini" }] });
  const spawnWith = (patterns: string[]) => {
    const state = createSessionState();
    const out = handleBeforeSubagentSpawn(
      { agent: "explore", invocationKind: "task", modelRole: undefined, patterns },
      baseCtx,
      state,
    );
    return { out, outcome: state.routeLog[0]?.outcome };
  };
  const aliasSpawn = spawnWith(["@fast"]);
  const globSpawn = spawnWith(["anthropic/claude-*"]);
  record(
    "C2",
    aliasSpawn.out === undefined &&
      aliasSpawn.outcome === "skipped: explicit per-call model" &&
      globSpawn.out === undefined &&
      globSpawn.outcome === "skipped: explicit per-call model",
  );

  const doctor = async (
    profiles: ProfileLite[],
    extra: { tools?: unknown[]; modelsList?: unknown[]; current?: unknown } = {},
  ): Promise<string> => {
    writeConfig(cfgPath, { profiles });
    const notes: Array<{ m: string; l?: string }> = [];
    const ctx = {
      cwd: dir,
      models: {
        current: () => extra.current ?? { provider: "openai", id: "gpt-6" },
        resolve: () => true,
        list: () => extra.modelsList ?? [],
      },
      ui: { notify: (m: string, l?: string) => notes.push({ m, l }) },
    };
    await commandHandler("doctor", ctx, {
      state: createSessionState(),
      ...(extra.tools ? { pi: { getAllTools: () => extra.tools } } : {}),
    });
    return notes.map((n) => n.m).join("\n");
  };

  // C3: doctor warns about literal/glob overlap (may be shadowed), not false full shadow.
  const m3 = await doctor([
    { main: "openai/gpt-probe", subagents: "openai/mini" },
    { main: "openai/gpt-*", subagents: "openai/other" },
  ]);
  record("C3", m3.includes("may be shadowed"));

  // C4: doctor does not report shadow for distinct literal :level mains.
  const m4 = await doctor([
    { main: "openai/gpt-6", subagents: "openai/mini" },
    { main: "openai/gpt-6:high", subagents: "openai/other" },
  ]);
  record("C4", !m4.includes("shadowed") && m4.includes("No issues found"));

  // C5: doctor warns about overlapping globs (may be shadowed).
  const m5 = await doctor([
    { main: "openai/*-4", subagents: "openai/mini" },
    { main: "openai/gpt-*", subagents: "openai/other" },
  ]);
  record("C5", m5.includes("may be shadowed"));

  // C6: normalizeSelector rejects malformed slashes in both suffix and field dialects.
  const nicoDialect: SelectorDialect = { thinking: "suffix", allowAlias: false, allowGlob: false, allowBareId: true };
  const fieldDialect: SelectorDialect = { thinking: "field", thinkingField: "thinking", allowAlias: false, allowGlob: false, allowBareId: true };
  const c6 =
    normalizeSelector("/leading", nicoDialect) === undefined &&
    normalizeSelector("provider/", nicoDialect) === undefined &&
    normalizeSelector("provider/:high", fieldDialect) === undefined &&
    normalizeSelector("provider/:high", nicoDialect) === undefined &&
    normalizeSelector("/leading:high", fieldDialect) === undefined;
  record("C6", c6);

  // C7: mixed-case OpenAI provider agrees across bareSelectorUnique and doctor, and
  // linear/indexed hasEntry paths agree (allowIndex true/false).
  const modelsList = [
    { provider: "OpenAI", id: "gpt-x" },
    { provider: "Anthropic", id: "gpt-x" },
  ];
  const c7Ctx = {
    cwd: dir,
    models: { current: () => undefined, resolve: () => true, list: () => modelsList },
  };
  const ref = { provider: "OpenAI", id: "gpt-6" };
  const c7RuntimeIndexed = bareSelectorUnique(c7Ctx, "gpt-x", createRegistrySnapshot(true), ref);
  const c7RuntimeLinear = bareSelectorUnique(c7Ctx, "gpt-x", createRegistrySnapshot(false), ref);
  const regCtx = { cwd: dir, modelRegistry: { getAvailable: () => modelsList } };
  const c7KindLinear = selectorKind(regCtx, "OpenAI/gpt-x", createRegistrySnapshot(false));
  const c7KindIndexed = selectorKind(regCtx, "OpenAI/gpt-x", createRegistrySnapshot(true));
  const findReg = {
    getAvailable: () => modelsList,
    find: (provider: string, id: string) => modelsList.find((entry) => entry.provider === provider && entry.id === id),
  };
  const c7Find = piSelectorResolvable("openai/gpt-x", findReg, createRegistrySnapshot(false));
  const nicoTool = {
    name: "subagent",
    parameters: {
      type: "object",
      properties: { agent: {}, task: {}, workflow: {}, action: {}, options: {}, model: {} },
    },
  };
  const m7 = await doctor([{ main: "OpenAI/gpt-6", subagents: "gpt-x" }], {
    tools: [nicoTool],
    modelsList,
    current: { provider: "google", id: "other" },
  });
  record(
    "C7",
    c7RuntimeIndexed === true &&
      c7RuntimeLinear === true &&
      c7KindLinear === "provider-id" &&
      c7KindIndexed === "provider-id" &&
      c7Find === true &&
      !m7.includes("not accepted by any installed plugin") &&
      m7.includes("No issues found"),
  );

  // C8: cyclic nicobailon chain does not throw in selectAdapter or handleToolCall.
  const cyc: { parallel: unknown[] } = { parallel: [] };
  cyc.parallel.push(cyc);
  let selectThrew = false;
  let selectKind = "";
  try {
    selectKind = selectAdapter("subagent", { chain: [cyc] }).kind;
  } catch {
    selectThrew = true;
  }
  let hookThrew = false;
  try {
    handleToolCall({ toolName: "subagent", input: { chain: [cyc] } }, baseCtx, createSessionState());
  } catch {
    hookThrew = true;
  }
  record("C8", !selectThrew && !hookThrew && selectKind === "none");

  // C9: quoted whitespace-only subcommand warns.
  const subNotes: Array<{ m: string; l?: string }> = [];
  const subCtx = { ...baseCtx, ui: { notify: (m: string, l?: string) => subNotes.push({ m, l }) } };
  await commandHandler('"\t"', subCtx, { state: createSessionState() });
  const subNotesSpace: Array<{ m: string; l?: string }> = [];
  const subCtxSpace = { ...baseCtx, ui: { notify: (m: string, l?: string) => subNotesSpace.push({ m, l }) } };
  await commandHandler('" "', subCtxSpace, { state: createSessionState() });
  record("C9", subNotes[0]?.l === "warning" && subNotesSpace[0]?.l === "warning");
} finally {
  if (prev === undefined) delete process.env.PI_MODEL_SYNC_CONFIG;
  else process.env.PI_MODEL_SYNC_CONFIG = prev;
  rmSync(dir, { recursive: true, force: true });
}

for (const rec of results) console.log(JSON.stringify(rec));
""".replace("__ROOT__", root_posix)
    with tempfile.NamedTemporaryFile("w", suffix=".ts", delete=False) as tf:
        tf.write(script)
        tmp_path = Path(tf.name)
    try:
        proc = subprocess.run(["bun", str(tmp_path)], cwd=str(ROOT), capture_output=True, text=True, check=True)
    finally:
        tmp_path.unlink(missing_ok=True)

    seen: dict[str, bool] = {}
    for line in proc.stdout.strip().splitlines():
        rec = json.loads(line)
        seen[rec["id"]] = bool(rec["hit"])
    out: list[tuple[bool, str]] = []
    for cid in [f"C{i}" for i in range(1, 10)]:
        hit = seen.get(cid, False)
        out.append((hit, f"LIVE CHECK {cid}: {'true' if hit else 'false'}"))
    return out


def run_self_test() -> bool:
    mutations = [
        ("I1a/ignore_stat_err", lambda: check_i1("ignore_stat_err")),
        ("I1b/allow_err_profiles", lambda: check_i1("allow_err_profiles")),
        ("I1c/prefer_pi", lambda: check_i1("prefer_pi")),
        ("I2/allow_unselected_route", lambda: check_i2("allow_unselected_route")),
        ("I2c/fallback_dangling_sess", lambda: check_i2("fallback_dangling_sess")),
        ("I3a/drop_forb", lambda: check_i3("drop_forb")),
        ("I3b/allow_modelless_fallback", lambda: check_i3("allow_modelless_fallback")),
        ("I4a/check_only_first", lambda: check_i4("check_only_first")),
        ("I6a/skip_bare_check", lambda: check_i6("skip_bare_check")),
        ("I6b/allow_malformed_slash", lambda: check_i6("allow_malformed_slash")),
        ("I7/no_dash_quote", lambda: check_i7("no_dash_quote")),
        ("I7/space_only_quote", lambda: check_i7("space_only_quote")),
        ("I8a/no_collapse_set_star", lambda: check_i8("no_collapse_set_star")),
        ("I8b/allow_remove_active", lambda: check_i8("allow_remove_active")),
        ("I8c/rename_drops_active", lambda: check_i8("rename_drops_active")),
        ("I8c/allow_duplicate_rename", lambda: check_i8("allow_duplicate_rename")),
        ("I8d/allow_noop_move", lambda: check_i8("allow_noop_move")),
        ("I9a/last_exact_wins", lambda: check_i9("last_exact_wins")),
        ("I9b/ignore_empty_prov_guard", lambda: check_i9("ignore_empty_prov_guard")),
        ("I9c/drop_leaf_check", lambda: check_i9("drop_leaf_check")),
        ("I9d/drop_provider_slash_check", lambda: check_i9("drop_provider_slash_check")),
    ]
    all_caught = True
    for label, fn in mutations:
        res = fn()
        caught = any(not ok for ok, _ in res)
        print(f"self-test [{label}]: {'CAUGHT' if caught else 'MISSED'}")
        if not caught:
            all_caught = False
    return all_caught


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify pi-model-sync invariants with Z3")
    parser.add_argument("--self-test", action="store_true", help="Verify each registered mutation is caught")
    parser.add_argument("--no-live", action="store_true", help="Skip live Bun fixed-behavior checks")
    args = parser.parse_args()

    if args.self_test:
        ok = run_self_test()
        return 0 if ok else 1

    all_checks: list[tuple[bool, str]] = []
    all_checks.extend(check_i1())
    all_checks.extend(check_i2())
    all_checks.extend(check_i3())
    all_checks.extend(check_i4())
    all_checks.extend(check_i5())
    all_checks.extend(check_i6())
    all_checks.extend(check_i7())
    all_checks.extend(check_i8())
    all_checks.extend(check_i9())
    if not args.no_live:
        all_checks.extend(run_live_checks())

    failed = 0
    for ok, msg in all_checks:
        print(msg)
        if not ok:
            failed += 1
    print(f"\nSummary: {len(all_checks) - failed}/{len(all_checks)} checks succeeded.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
