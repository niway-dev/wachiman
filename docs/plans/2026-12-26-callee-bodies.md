# Plan: Read Called Function Bodies and Destructors Behind a Switch

Status: **working** (draft PR 1 of 4 from the 2026-12-26 severe-recall track).

## Problem

On the 40-PR Validation Bench `work` set, the five-questions one-reader engine (`WACHIMAN_EXP_ONE_READER=finder`, `WACHIMAN_ADAPTIVE_SQUAD=0`) misses 18 severe (P0+P1) bugs. The largest single pattern among those misses — 5 of 18 (`vb-2513`, `vb-1648`, `vb-1526`, `vb-1091`, `vb-115`) — is failing to read the called function or its destructor/cleanup path all the way to the end ([LESSONS.md](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/LESSONS.md#patterns-in-the-severe-bugs-we-missed)).

A common failure mode is trusting a callee's name or first lines (for example, an auth/policy guard, helper, or resource wrapper) without reading its tail lines, fallback return, or destructor side effects.

Previous trials showed that sending the enclosing function around each change (`WACHIMAN_EXP_ENCLOSING_CODE`) did not produce a repeatable gain on its own: adding passive text to the first prompt does not guarantee the reader asks the right question about it ([2026-12-25-code-around-the-change-record.md](../research/2026-12-25-code-around-the-change-record.md)).

## Goal

Design and build an opt-in experimental switch (default OFF) that makes the reviewer read the full body (including tail lines, fallback returns, and destructors) of functions called by changed production lines, then measure it under Validation Bench `PROTOCOL.md` before any default changes.

## Implemented Design

Implemented behind `WACHIMAN_EXP_CALLEE_BODIES=1` (operator environment only, default OFF; never read from `.wachiman.yml`):

1. **Removed/replaced calls first (`src/callee-code.ts`):** extracts calls from both `-` (removed/replaced) and `+` (added) diff lines in production files, plus destructor/cleanup candidates (`~Type`, `impl Drop for Type`, `deinit`, `dispose`, `close`, `__exit__`, `__del__`) from handles used in the changed hunk or enclosing function.
2. **Priority tiers under the 128 KB per-batch budget:**
   - Tier 1: removed/replaced calls in fragile code (auth, permissions, guards, validation, sanitization, normalization, state, locks, cleanup, paths, parsing) or removed guard lines (`if`, `return`, `throw`, `assert`).
   - Tier 2: other removed/replaced calls.
   - Tier 3: destructors and cleanup methods of owned handles.
   - Tier 4: added calls in fragile code.
   - Tier 5: other added calls.
3. **Opening + closing lines preserved:** functions up to 120 lines are included whole; longer functions keep the first 60 lines (signature, early returns, guards) and the last 50 lines (tail logic, cleanup, fallback returns).
4. **Multi-language resolution & safety:** uses vendored tree-sitter (`src/syntax/`) for TS/JS/Go (including relative import matching) and `EvidenceSearcher` (`ripgrep` / `git grep`) plus block-boundary parsing from `src/enclosing-code.ts` for Python, Rust, C++, Swift, Ruby, Java, and C#. Reads through `readHeadLines` (no symlinks out of head), redacts secrets, skips secret/test files, and defangs `</callee-code>` / diff tags.
5. **Active prompt instructions (`CALLEE_PARAGRAPH`):** pairs `<callee-code>` with an explicit checklist instructing the reader to check lost guards/normalizations in removed calls, early returns/permissive defaults in added calls, and missed state cleanup in destructors.

## Integration Points

- `src/config.ts` — `WACHIMAN_EXP_CALLEE_BODIES` / `expCalleeBodies` (default OFF).
- `src/callee-code.ts` — target extraction, fragility tiering, multi-language definition/destructor resolution, bounded redaction/formatting.
- `src/enclosing-code.ts` — exports shared block-end helpers (`braceEnd`, `indentEnd`, `rubyEnd`, `CODE_FILE`, `SECRET_FILE`).
- `src/engine.ts` — wires `calleeCodeOf` right before `<diff>` (after `<enclosing-code>` if both switches are enabled) in both standard and split-prompt layouts; byte-for-byte unchanged when OFF.
- `src/callee-code.test.ts` & `src/callee-code.fake.test.ts` — unit and fake-provider end-to-end tests.
- `docs/features/patrol.md` & `docs/configuration.md` — documents the experimental switch.

## Verification Plan

- Offline coverage check on `work` misses (no model calls): measure how many of the 5 target severe misses have their callee/destructor body resolved, plus byte/latency overhead across languages (TS/JS, Go, Python, C++, Rust, Swift).
- Unit and fake-provider tests proving default behavior is byte-for-byte unchanged when OFF, redaction/symlink safety holds, and caps are enforced.
- Validation Bench trial declared in `wachiman-benchmarks` (`PROTOCOL.md`) on `work` (with repeat) before any `confirm` run.
