# Plan: Stop Skipping Source Folders Named `build` During Review

Status: **queued** (draft PR 4 of 4 from the 2026-12-26 severe-recall track).

## Problem

`src/engine.ts` currently includes `"**/build/**"` in its default ignored-file patterns. That drops real hand-written source directories named `build` — such as `internal/build/`, `src/build/`, or `packages/cli/build/` — as if they were compiled output.

In Validation Bench `work`, this rule hid changed source code and caused the engine to skip a known bug ([LESSONS.md](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/LESSONS.md#review-source-folders-named-build)).

Meanwhile, `src/context-graph/indexable.ts` already distinguishes root/output build folders from nested source packages (see `src/context-graph/indexable.test.ts`, which keeps `internal/build/plan.go` and `web/build/index.ts` while ignoring `build/gen.go`).

## Goal

Replace the blanket `"**/build/**"` exclusion in review file filtering with a rule that keeps source directories named `build` while still skipping genuine build artifacts/output directories (and respecting `.gitignore` / `.wachiman.yml` `ignore`).

## Expected Integration Points

- `src/engine.ts` — update the default ignore pattern list around `"**/build/**"`.
- `src/fidelity/rules.test.ts`, `src/pr-confidence.fake.test.ts`, `src/evidence-search.test.ts` — audit and update any tests asserting blanket `**/build/**` ignoring.
- Add targeted tests covering source files under `src/build/`, `internal/build/`, `cmd/build/` vs generated output under root `build/` or `.min.js` / compiled artifacts.

## Verification Plan

- Run targeted unit tests (`bun test:changed`) and check no false positives on genuine compiled output in existing test fixtures.
- Confirm the previously hidden source path is now included in review batches without adding generated build noise.
