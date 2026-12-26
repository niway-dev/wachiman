# Plan: Read Called Function Bodies and Destructors Behind a Switch

Status: **working** (draft PR 1 of 4 from the 2026-12-26 severe-recall track).

## Problem

On the 40-PR Validation Bench `work` set, the five-questions one-reader engine (`WACHIMAN_EXP_ONE_READER=finder`, `WACHIMAN_ADAPTIVE_SQUAD=0`) misses 18 severe (P0+P1) bugs. The largest single pattern among those misses — 5 of 18 (`vb-2513`, `vb-1648`, `vb-1526`, `vb-1091`, `vb-115`) — is failing to read the called function or its destructor/cleanup path all the way to the end ([LESSONS.md](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/LESSONS.md#patterns-in-the-severe-bugs-we-missed)).

A common failure mode is trusting a callee's name or first lines (for example, an auth/policy guard, helper, or resource wrapper) without reading its tail lines, fallback return, or destructor side effects.

Previous trials showed that sending the enclosing function around each change (`WACHIMAN_EXP_ENCLOSING_CODE`) did not produce a repeatable gain on its own: adding passive text to the first prompt does not guarantee the reader asks the right question about it ([2026-12-25-code-around-the-change-record.md](../research/2026-12-25-code-around-the-change-record.md)).

## Goal

Design and build an opt-in experimental switch (default OFF) that makes the reviewer read the full body (including tail lines, fallback returns, and destructors) of functions called by changed production lines, then measure it under Validation Bench `PROTOCOL.md` before any default changes.

## Candidate Designs to Decide Before Coding

1. **Inline callee bodies + explicit callee question in the first read:** extract definitions called by newly added/modified lines (using tree-sitter where vendored and ripgrep + declaration parsing for other languages, bounded and redacted like `src/enclosing-code.ts`) and pair them with a direct question in `finderTask` asking what the called function's tail lines, fallback branches, and destructor do.
2. **Targeted second look on called bodies:** keep the first read lean and run a focused follow-up pass (same session or targeted call) only on high-risk new calls (auth/policy checks, resource/cleanup wrappers, state transitions, I/O), supplying the resolved callee bodies.
3. **Hybrid:** deterministic callee-body extraction available as a standalone helper (`src/callee-code.ts`) that can be wired either into the first read or into the targeted second look behind a switch.

## Expected Integration Points

- `src/config.ts` — new experimental operator switch (default OFF).
- `src/callee-code.ts` (new) — safe, redacted, bounded callee-body resolution reusing `readHeadLines`, `defuseDiffTags`, `src/secrets.ts`, and `src/syntax/`.
- `src/prompt-v2.ts` — explicit callee-tail / destructor question paired with the switch.
- `src/engine.ts` — wire the section/pass behind the switch without changing default behavior when OFF.
- `docs/features/patrol.md` & `docs/configuration.md` — document the experimental switch.

## Verification Plan

- Offline coverage check on `work` misses (no model calls): measure how many of the 5 target severe misses have their callee/destructor body resolved, plus byte/latency overhead across languages (TS/JS, Go, Python, C++, Rust, Swift).
- Unit and fake-provider tests proving default behavior is byte-for-byte unchanged when OFF, redaction/symlink safety holds, and caps are enforced.
- Validation Bench trial declared in `wachiman-benchmarks` (`PROTOCOL.md`) on `work` (with repeat) before any `confirm` run.
