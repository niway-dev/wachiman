# Plan: Stop Skipping Source Folders Named `build` During Review

Status: **implemented** (PR 4 of 4 from the 2026-12-26 severe-recall track).

## Problem

`src/engine.ts` included `"**/build/**"` in `DEFAULT_EXCLUDE`, `src/fidelity/rules.ts` treated any `build/` segment as generated, and `src/evidence.ts` / `src/evidence-search.ts` excluded `build/` at any depth during call-site search. That dropped real hand-written source directories named `build` — such as `internal/build/`, `src/build/`, `cmd/build/`, or `packages/cli/build/` — as if they were compiled output.

Meanwhile, `src/context-graph/indexable.ts` already distinguishes root build output (`build/`) from nested source packages (see `src/context-graph/indexable.test.ts`, which keeps `internal/build/plan.go` and `web/build/index.ts` while ignoring `build/gen.go`).

## Solution

Align review filtering, PR-confidence generated-path rules, and call-site evidence search with `indexable.ts` so only repository-root `build/` is excluded by default:

- `src/engine.ts` — change `"**/build/**"` to `"build/**"` in `DEFAULT_EXCLUDE`.
- `src/fidelity/rules.ts` — move `"build"` from `GENERATED_DIRS` to `GENERATED_ROOT_DIRS` so nested source folders named `build/` are not silently excused as generated files.
- `src/evidence.ts` & `src/evidence-search.ts` — split `"build"` into `EXCLUDED_ROOT_DIRS`, excluding `:(exclude)build/*` in `git grep` and `--glob !/build/` in `rg` while keeping nested `build/` packages searchable with byte-identical parity between both backends.
- `docs/configuration.md` — document root-only `build/**` and how to exclude nested committed build output via `WACHIMAN_EXCLUDE`.
- Tests in `src/engine.test.ts`, `src/fidelity/rules.test.ts`, `src/pr-confidence.fake.test.ts`, `src/evidence.test.ts`, and `src/evidence-search.test.ts`.
