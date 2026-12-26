# Plan: Targeted Second Look for Large and High-Risk Pull Requests

Status: **working** (draft PR 2 of 4 from the 2026-12-26 severe-recall track).

## Problem

Two findings from the Validation Bench experiments point to the same gap on large and complex changes ([LESSONS.md](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/LESSONS.md)):

1. **A second look in the same session pays on large changes:** on PRs with 5,000+ changed lines, a follow-up turn added 9–12 bugs at $0.45–$0.72/bug, whereas on small PRs (<600 lines) it added little and often nothing. Seven of the 40 `work` PRs have 1,000+ changed lines and hold 140 of the 269 bugs.
2. **Severe bugs still plateau on single-pass and generic follow-ups:** the state-focused second look and the question-map lab both found many more minor bugs without moving severe (P0+P1) recall significantly. Meanwhile, two severe-bug patterns remain untested:
   - **Follow one real case to the end** (4 of 18 severe misses on `work`: `vb-1685`, `vb-2324`, `vb-1067`, `vb-875`).
   - **Compare the new path with the removed path or its twin** (2 of 18 severe misses: `vb-2521`, `vb-2513`).

In addition, PRs above ~2,500 lines dilute a single reader call, while blind 1,000-line batches lose cross-file awareness.

## Goal

Build an opt-in experimental switch (default OFF) for a targeted second look triggered only on large or high-risk changes, combining:

1. **Trigger gate:** large changes (line threshold, e.g. >=1,000 or >=2,500 changed production lines) or high-risk surfaces (saved data/migrations, auth/access, billing/money, concurrency, shared core paths). Small ordinary changes keep current cost.
2. **Severe-focused second-look prompt:** ask the reader to (a) pick one real end-to-end case of the change and walk it line by line, and (b) compare every new path against the removed path or sibling twin for missing checks.
3. **Subsystem partitioning with a compact symbol manifest (for very large PRs):** evaluate splitting >2,500-line changes by module/subsystem while supplying every part with a compact whole-PR manifest of changed symbols and files.
4. **Comment hygiene:** evaluate folding low-severity findings from the second look instead of deleting them (to avoid dropping severe bugs while keeping review comments readable).

## Expected Integration Points

- `src/config.ts` — experimental switch and thresholds (default OFF).
- `src/prompt-v2.ts` — second-look prompt (`follow-one-case` + `compare-with-twin`).
- `src/engine.ts` — trigger gate, same-session or scoped follow-up execution, and optional subsystem partition manifest.
- `docs/features/patrol.md` & `docs/configuration.md` — document the switch and trigger criteria.

## Verification Plan

- Unit and fake-provider tests: switch OFF leaves prompts and call counts unchanged; small low-risk PRs do not trigger the second look; large/high-risk PRs trigger once within budget caps.
- Measure against a plain second-look control ("find what you missed") on `work` under Validation Bench `PROTOCOL.md` before any `confirm` run.
