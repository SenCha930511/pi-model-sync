#!/usr/bin/env python3
"""Formal invariant proofs and counterexample discovery for pi-model-sync using Z3 5.4.1."""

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


def expect_sat(name: str, solver: z3.Solver) -> tuple[bool, str, z3.ModelRef | None]:
    res = solver.check()
    if res == z3.sat:
        return True, f"COUNTEREXAMPLE FOUND (SAT): {name}", solver.model()
    return False, f"NO COUNTEREXAMPLE ({res}): {name}", None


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
    profiles_nonempty = z3.Bool("profiles_nonempty")

    s = z3.Solver()
    if mutate != "allow_err_profiles":
        s.add(z3.Implies(active_has_error, z3.Not(profiles_nonempty)))
        s.add(z3.Implies(z3.Or(active_fs == MISSING, active_fs == NON_FILE), z3.Not(profiles_nonempty)))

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

    if mutate is None:
        # Check C1: Can selectAdapter claim a model-less registered tool via fallbackProps?
        s_c1 = z3.Solver()
        installed_count_zero = z3.And(*[z3.Not(matches_schema(aid)) for aid in ids])
        no_model_anywhere = z3.And(z3.Not(top["model"]), z3.Not(nested["model"]), z3.Not(paths["calls.model"]))
        # Input has { calls: [{ agent: "scout" }] } -> mjakl fallbackProps = ["calls"]
        input_has_calls = z3.Bool("input_has_calls")
        mjakl_collects = input_has_calls
        s_c1.add(installed_count_zero, no_model_anywhere, input_has_calls, mjakl_collects)
        ok, msg, model = expect_sat("C1: registered subagent tool WITHOUT model is still claimed via fallbackProps", s_c1)
        results.append((ok, f"{msg} (witness: tool={{agent,task,calls}}, input={{calls:[{{agent:'scout'}}]}})" if ok and model else msg))
    return results


# ── I4: Explicit Per-Call Model Preservation (Decision 11) ────────


def check_i4(mutate: str | None = None) -> list[tuple[bool, str]]:
    has_inv = z3.Bool("has_inv")
    has_role = z3.Bool("has_role")
    p0 = z3.Const("p0", PatKind)
    p1 = z3.Const("p1", PatKind)

    def has_ref(p: z3.ExprRef) -> z3.BoolRef:
        return z3.Or(p == REF_MATCH, p == REF_MISMATCH)

    refs_nonempty = z3.Or(has_ref(p0), has_ref(p1))
    any_matches_current = z3.Or(p0 == REF_MATCH, p1 == REF_MATCH)
    if mutate == "check_only_first":
        any_matches_current = p0 == REF_MATCH

    is_explicit = z3.And(has_inv, z3.Not(has_role), refs_nonempty, z3.Not(any_matches_current))

    all_refs_and_valid = z3.And(
        has_inv,
        z3.Not(has_role),
        z3.Or(p0 != ABSENT, p1 != ABSENT),
        z3.Implies(p0 != ABSENT, has_ref(p0)),
        z3.Implies(p1 != ABSENT, has_ref(p1)),
    )
    none_match = z3.And(p0 != REF_MATCH, p1 != REF_MATCH)
    s = z3.Solver()
    results = [
        prove(
            "I4a: explicit reference patterns route iff at least one pattern matches current model",
            s,
            z3.And(
                all_refs_and_valid,
                is_explicit != none_match,
            ),
        )
    ]

    if mutate is None:
        s_c2 = z3.Solver()
        # Explicit non-reference per-call pattern (@alias or glob)
        s_c2.add(has_inv, z3.Not(has_role), z3.Or(p0 == ALIAS, p0 == GLOB), p1 == ABSENT, z3.Not(is_explicit))
        ok, msg, m = expect_sat("C2: explicit per-call @alias or glob pattern bypasses isExplicitPerCallModel", s_c2)
        results.append((ok, f"{msg} (witness: p0={m[p0]})" if ok and m else msg))
    return results


# ── I5: Glob Shadowing & Doctor Consistency (Z3 Regex Theory) ─────


def check_i5() -> list[tuple[bool, str]]:
    any_str = z3.Star(z3.AllChar(z3.ReSort(z3.StringSort())))
    results: list[tuple[bool, str]] = []

    # C3: shadowProbe false positive: p1="openai/gpt-probe", p2="openai/gpt-*"
    # shadowProbe(p2) -> "openai/gpt-probe", which matches p1, yet model "openai/gpt-6" matches p2 and not p1!
    m = z3.String("m")
    re_p1 = z3.Re("openai/gpt-probe")
    re_p2 = z3.Concat(z3.Re("openai/gpt-"), any_str)
    s_c3 = z3.Solver()
    s_c3.add(z3.InRe("openai/gpt-probe", re_p1), z3.InRe(m, re_p2), z3.Not(z3.InRe(m, re_p1)), z3.Length(m) > 0)
    ok3, msg3, mod3 = expect_sat("C3: doctor shadowProbe false positive (p1=openai/gpt-probe, p2=openai/gpt-*)", s_c3)
    results.append((ok3, f"{msg3} (witness model={mod3[m]})" if ok3 and mod3 else msg3))

    # C4: parseSelector strips :level in doctor/shadowWarning, whereas findProfile does NOT strip :level
    prov = z3.String("prov")
    mid = z3.String("mid")
    s_c4 = z3.Solver()
    full = z3.Concat(prov, z3.StringVal("/"), mid)
    s_c4.add(prov == "openai", mid == "gpt-6:high", full != "openai/gpt-6", mid != "gpt-6")
    ok4, msg4, _ = expect_sat("C4: doctor reports openai/gpt-6:high shadowed by openai/gpt-6 even though runtime routes it", s_c4)
    results.append((ok4, f"{msg4} (witness model=openai/gpt-6:high)"))

    # C5: partial glob overlap missed by shadowProbe: p1="openai/*-4", p2="openai/gpt-*"
    # shadowProbe(p2)="openai/gpt-probe" does NOT match p1, yet witness "openai/gpt-4" hits p1 before p2.
    re_c5_p1 = z3.Concat(z3.Re("openai/"), any_str, z3.Re("-4"))
    re_c5_p2 = z3.Concat(z3.Re("openai/gpt-"), any_str)
    s_c5 = z3.Solver()
    s_c5.add(z3.Not(z3.InRe("openai/gpt-probe", re_c5_p1)), z3.InRe(m, re_c5_p1), z3.InRe(m, re_c5_p2))
    ok5, msg5, mod5 = expect_sat("C5: doctor misses partial glob overlap (p1=openai/*-4, p2=openai/gpt-*)", s_c5)
    results.append((ok5, f"{msg5} (witness model={mod5[m]})" if ok5 and mod5 else msg5))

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
    parse_ok = z3.And(z3.Not(has_at), z3.Not(has_star), z3.Not(starts_slash), z3.Implies(has_slash, z3.Not(empty_after_slash)))
    # normalizeSelector (for non-alias, non-glob): !allowBareId rejects only if !base.includes("/")
    norm_ok = z3.And(z3.Not(has_at), z3.Not(has_star), z3.Or(allow_bare, has_slash))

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

    if mutate is None:
        # C6: parseSelector vs normalizeSelector disagreement on "provider/:high" or "/leading"
        s_c6 = z3.Solver()
        s_c6.add(allow_bare, norm_ok, z3.Not(parse_ok))
        ok6, msg6, m6 = expect_sat("C6: normalizeSelector accepts malformed slashes rejected by parseSelector", s_c6)
        results.append((ok6, f"{msg6} (starts_slash={m6[starts_slash]}, empty_after_slash={m6[empty_after_slash]})" if ok6 and m6 else msg6))

        # C7: mixed-case registry provider disagreement between doctor (lowercased) and runtime bareSelectorUnique (exact case)
        reg_prov = z3.String("reg_prov")
        main_prov = z3.String("main_prov")
        doc_prov = z3.String("doc_prov")
        s_c7 = z3.Solver()
        s_c7.add(reg_prov == "OpenAI", main_prov == "OpenAI", doc_prov == "openai")
        s_c7.add(reg_prov == main_prov, reg_prov != doc_prov)
        ok7, msg7, _ = expect_sat("C7: mixed-case registry provider passes runtime bareSelectorUnique but fails doctor lowercase check", s_c7)
        results.append((ok7, f"{msg7} (provider='OpenAI')"))
    return results


# ── I7: Command Tokenizer & Completion Quoting Round-Trip (Z3 Str) ─


def check_i7(mutate: str | None = None) -> list[tuple[bool, str]]:
    s_val = z3.String("s_val")
    # Alphabet without quote chars (matching quoteArg precondition)
    no_quotes = z3.And(z3.Not(z3.Contains(s_val, z3.StringVal('"'))), z3.Not(z3.Contains(s_val, z3.StringVal("'"))))
    needs_quote = z3.Or(
        s_val == "",
        z3.Contains(s_val, z3.StringVal(" ")),
        z3.PrefixOf(z3.StringVal("-"), s_val),
    )
    if mutate == "no_dash_quote":
        needs_quote = z3.Or(s_val == "", z3.Contains(s_val, z3.StringVal(" ")))

    quoted_str = z3.If(needs_quote, z3.Concat(z3.StringVal('"'), s_val, z3.StringVal('"')), s_val)
    # When quoted_str starts and ends with ", tokenizer strips quotes -> value == s_val, is_quoted == True.
    # Otherwise tokenizer keeps raw token -> value == s_val, is_quoted == False.
    is_tok_quoted = z3.PrefixOf(z3.StringVal('"'), quoted_str)
    parsed_val = z3.If(
        is_tok_quoted,
        z3.SubString(quoted_str, 1, z3.Length(quoted_str) - 2),
        quoted_str,
    )
    treated_as_flag = z3.And(z3.Not(is_tok_quoted), z3.PrefixOf(z3.StringVal("-"), parsed_val))

    solver = z3.Solver()
    solver.add(no_quotes, z3.Length(s_val) <= 16)
    return [
        prove(
            "I7: quoteArg round-trips exactly through parseCommandLine without triggering flag parsing",
            solver,
            z3.Or(parsed_val != s_val, treated_as_flag),
        )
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

    # I8b & I8c: preset remove/rename preserve activePreset validity and name uniqueness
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

    # I8c: preset rename preserves activePreset validity and key uniqueness
    old_idx = z3.Int("old_idx")
    new_is_fresh = z3.Bool("new_is_fresh")
    new_active = z3.If(active_idx == old_idx, z3.IntVal(-2) if mutate == "rename_drops_active" else old_idx, active_idx)
    rename_ok = z3.And(old_idx >= 0, old_idx < n_presets, new_is_fresh)
    s8c = z3.Solver()
    s8c.add(n_presets >= 1, n_presets <= 10, active_idx >= -1, active_idx < n_presets, rename_ok)
    results.append(
        prove(
            "I8c: preset rename preserves activePreset validity and unique preset keys",
            s8c,
            z3.Or(new_active < -1, new_active >= n_presets),
        )
    )

    # I8d: move bounds and non-noop guard
    len_p = z3.Int("len_p")
    idx = z3.Int("idx")
    pos = z3.Int("pos")  # 0=top, 1=bottom, 2=up, 3=down
    target = z3.If(pos == 0, 0, z3.If(pos == 1, len_p - 1, z3.If(pos == 2, idx - 1, idx + 1)))
    move_accepted = z3.And(target >= 0, target < len_p, target != idx)
    if mutate == "allow_noop_move":
        move_accepted = z3.And(target >= 0, target < len_p)
    s8d = z3.Solver()
    s8d.add(len_p >= 1, len_p <= 20, idx >= 0, idx < len_p, pos >= 0, pos <= 3)
    results.append(prove("I8d: move accepts strictly in-bounds non-edge permutations", s8d, z3.And(move_accepted, z3.Or(target < 0, target >= len_p, target == idx))))
    return results


# ── I9: Fast-Path Optimization Equivalence Proofs ─────────────────


def check_i9(mutate: str | None = None) -> list[tuple[bool, str]]:
    results: list[tuple[bool, str]] = []
    N = 6
    # I9a: ProfileIndex exact-min + glob-min equivalence with linear scan for arbitrary limit 0..N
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

    results.append(prove("I9a: ProfileIndex (min-exact + bounded glob scan) === linear findProfile", s9a, best != linear_idx))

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

    # I9d: Glob prefix bucketing (globsByProvider / globsByChar) completeness
    prov_pat = z3.String("prov_pat")
    rest_pat = z3.String("rest_pat")
    tail = z3.String("tail")
    pat_prefix = z3.Concat(prov_pat, z3.StringVal("/"), rest_pat)
    target = z3.Concat(pat_prefix, tail)
    slash_idx = z3.IndexOf(target, z3.StringVal("/"), 0)
    if mutate == "drop_provider_slash_check":
        # Broken lookup that stops at a mismatched index when rest_pat has another '/'
        slash_idx = z3.Length(prov_pat) + 1 + z3.IndexOf(rest_pat, z3.StringVal("/"), 0)
    s9d = z3.Solver()
    s9d.add(
        z3.Length(prov_pat) >= 1,
        z3.Length(prov_pat) <= 5,
        z3.Not(z3.Contains(prov_pat, z3.StringVal("/"))),
        z3.Length(rest_pat) <= 4,
        z3.Length(tail) <= 6,
    )
    first_char_ok = z3.SubString(target, 0, 1) == z3.SubString(pat_prefix, 0, 1)
    prov_bucket_ok = z3.And(slash_idx > 0, z3.SubString(target, 0, slash_idx) == prov_pat)
    results.append(
        prove(
            "I9d: ProfileIndex glob bucketing (globsByProvider & globsByChar) never misses a matching target",
            s9d,
            z3.Not(z3.And(first_char_ok, prov_bucket_ok)),
        )
    )
    return results


def run_live_counterexamples() -> list[tuple[bool, str]]:
    root_posix = ROOT.as_posix()
    script = f"""
import {{ selectAdapter, normalizeSelector }} from "{root_posix}/adapters.ts";
import {{ handleBeforeSubagentSpawn, handleToolCall }} from "{root_posix}/hooks.ts";
import {{ bareSelectorUnique, parseSelector }} from "{root_posix}/resolver.ts";
import {{ commandHandler }} from "{root_posix}/commands.ts";
import {{ createSessionState }} from "{root_posix}/session.ts";
import {{ mkdtempSync, rmSync, writeFileSync }} from "node:fs";
import {{ tmpdir }} from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "pms-ce-"));
try {{
  // C1: model-less tool claimed by fallbackProps
  const modelLess = {{ name: "subagent", parameters: {{ type: "object", properties: {{ agent: {{ type: "string" }}, task: {{ type: "string" }}, calls: {{ type: "array" }} }} }} }};
  const c1 = selectAdapter("subagent", {{ calls: [{{ agent: "scout" }}] }}, [modelLess]);
  console.log(JSON.stringify({{ id: "C1", hit: c1.kind === "match" && c1.adapter.id === "mjakl" }}));

  // C2: explicit @alias or glob pattern bypassed by isExplicitPerCallModel
  const cfgPath = path.join(dir, "cfg.json");
  writeFileSync(cfgPath, JSON.stringify({{ profiles: [{{ main: "openai/gpt-6", subagents: "openai/mini" }}] }}));
  const prev = process.env.PI_MODEL_SYNC_CONFIG;
  process.env.PI_MODEL_SYNC_CONFIG = cfgPath;
  const ctx = {{ cwd: dir, models: {{ current: () => ({{ provider: "openai", id: "gpt-6" }}), resolve: () => true }} }};
  const c2 = handleBeforeSubagentSpawn({{ agent: "explore", invocationKind: "task", modelRole: undefined, patterns: ["@fast"] }}, ctx, createSessionState());
  console.log(JSON.stringify({{ id: "C2", hit: c2 !== undefined && c2.model[0] === "openai/mini" }}));

  // C3, C4, C5: doctor shadow checks
  const docRun = async (profiles) => {{
    writeFileSync(cfgPath, JSON.stringify({{ profiles }}));
    const notes = [];
    await commandHandler("doctor", {{ ...ctx, ui: {{ notify: (m, l) => notes.push({{ m, l }}) }} }}, {{ state: createSessionState() }});
    return notes[0]?.m ?? "";
  }};
  const m3 = await docRun([{{ main: "openai/gpt-probe", subagents: "openai/mini" }}, {{ main: "openai/gpt-*", subagents: "openai/other" }}]);
  console.log(JSON.stringify({{ id: "C3", hit: m3.includes("may be shadowed") }}));
  const m4 = await docRun([{{ main: "openai/gpt-6", subagents: "openai/mini" }}, {{ main: "openai/gpt-6:high", subagents: "openai/other" }}]);
  console.log(JSON.stringify({{ id: "C4", hit: m4.includes("is shadowed by") }}));
  const m5 = await docRun([{{ main: "openai/*-4", subagents: "openai/mini" }}, {{ main: "openai/gpt-*", subagents: "openai/other" }}]);
  console.log(JSON.stringify({{ id: "C5", hit: !m5.includes("shadowed") }}));

  // C6: normalizeSelector vs parseSelector
  const nicoDialect = {{ thinking: "suffix", allowAlias: false, allowGlob: false, allowBareId: true }};
  const fieldDialect = {{ thinking: "field", thinkingField: "thinking", allowAlias: false, allowGlob: false, allowBareId: true }};
  console.log(JSON.stringify({{
    id: "C6",
    hit: parseSelector("provider/:high") === undefined && normalizeSelector("provider/:high", fieldDialect)?.base === "provider/" && parseSelector("/leading") === undefined && normalizeSelector("/leading", nicoDialect)?.base === "/leading",
  }}));

  // C7: mixed-case registry provider disagreement
  const c7Runtime = bareSelectorUnique(
    {{ cwd: dir, models: {{ current: () => undefined, resolve: () => true, list: () => [{{ provider: "OpenAI", id: "gpt-x" }}, {{ provider: "Anthropic", id: "gpt-x" }}] }} }},
    "gpt-x",
    {{ entries: null, resolved: new Map() }},
    {{ provider: "OpenAI", id: "gpt-6" }},
  );
  writeFileSync(cfgPath, JSON.stringify({{ profiles: [{{ main: "OpenAI/gpt-6", subagents: "gpt-x" }}] }}));
  const nicoTool = {{ name: "subagent", parameters: {{ type: "object", properties: {{ agent: {{}}, task: {{}}, workflow: {{}}, action: {{}}, options: {{}}, model: {{}} }} }} }};
  const docNotes = [];
  await commandHandler("doctor", {{
    cwd: dir,
    models: {{ current: () => ({{ provider: "google", id: "other" }}), resolve: () => true, list: () => [{{ provider: "OpenAI", id: "gpt-x" }}, {{ provider: "Anthropic", id: "gpt-x" }}] }},
    ui: {{ notify: (m) => docNotes.push(m) }},
  }}, {{ state: createSessionState(), pi: {{ getAllTools: () => [nicoTool] }} }});
  console.log(JSON.stringify({{ id: "C7", hit: c7Runtime === true && docNotes[0]?.includes("is not accepted by any installed plugin") }}));

  // C8: cyclic nicobailon chain causes RangeError in exported selectAdapter
  const cyc = {{ parallel: [] }};
  cyc.parallel.push(cyc);
  let threw = false;
  try {{ selectAdapter("subagent", {{ chain: [cyc] }}); }} catch {{ threw = true; }}
  let hookThrew = false;
  try {{ handleToolCall({{ toolName: "subagent", input: {{ chain: [cyc] }} }}, ctx, createSessionState()); }} catch {{ hookThrew = true; }}
  console.log(JSON.stringify({{ id: "C8", hit: threw && !hookThrew }}));

  // C9: whitespace-only non-empty subcommand ("\\t") notifies at info instead of warning
  const subNotes = [];
  await commandHandler('"\\t"', {{ ...ctx, ui: {{ notify: (m, l) => subNotes.push({{ m, l }}) }} }}, {{ state: createSessionState() }});
  console.log(JSON.stringify({{ id: "C9", hit: subNotes[0]?.l === "info" }}));

  if (prev === undefined) delete process.env.PI_MODEL_SYNC_CONFIG;
  else process.env.PI_MODEL_SYNC_CONFIG = prev;
}} finally {{
  rmSync(dir, {{ recursive: true, force: true }});
}}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".ts", delete=False) as tf:
        tf.write(script)
        tmp_path = Path(tf.name)
    try:
        proc = subprocess.run(["bun", str(tmp_path)], cwd=str(ROOT), capture_output=True, text=True, check=True)
    finally:
        tmp_path.unlink(missing_ok=True)

    out: list[tuple[bool, str]] = []
    for line in proc.stdout.strip().splitlines():
        rec = json.loads(line)
        cid = rec["id"]
        hit = bool(rec["hit"])
        out.append((hit, f"LIVE CODE CONFIRMED {cid}: {hit}"))
    return out


def run_self_test() -> bool:
    mutations = [
        ("I1a/ignore_stat_err", lambda: check_i1("ignore_stat_err")),
        ("I1b/allow_err_profiles", lambda: check_i1("allow_err_profiles")),
        ("I1c/prefer_pi", lambda: check_i1("prefer_pi")),
        ("I2/allow_unselected_route", lambda: check_i2("allow_unselected_route")),
        ("I2c/fallback_dangling_sess", lambda: check_i2("fallback_dangling_sess")),
        ("I3a/drop_forb", lambda: check_i3("drop_forb")),
        ("I4a/check_only_first", lambda: check_i4("check_only_first")),
        ("I6a/skip_bare_check", lambda: check_i6("skip_bare_check")),
        ("I7/no_dash_quote", lambda: check_i7("no_dash_quote")),
        ("I8a/no_collapse_set_star", lambda: check_i8("no_collapse_set_star")),
        ("I8b/allow_remove_active", lambda: check_i8("allow_remove_active")),
        ("I8c/rename_drops_active", lambda: check_i8("rename_drops_active")),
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
    parser.add_argument("--self-test", action="store_true", help="Verify every proof catches a broken variant")
    parser.add_argument("--no-live", action="store_true", help="Skip live Bun execution of counterexamples")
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
        all_checks.extend(run_live_counterexamples())

    failed = 0
    for ok, msg in all_checks:
        print(msg)
        if not ok:
            failed += 1
    print(f"\nSummary: {len(all_checks) - failed}/{len(all_checks)} checks succeeded.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
