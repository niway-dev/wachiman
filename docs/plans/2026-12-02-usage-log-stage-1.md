# Plan: usage log, stage 1 (the local SQLite record)

Working document. The PRs below link it, and the last one deletes it.

- **What to build:** [stage 1 spec](../specs/2026-12-02-local-usage-log-design.md): schema, how a run is
  recorded, the spill rules, AC1 to AC17, and units 1 to 6.
- **Why:** [ADR 0066](../adr/0066-the-usage-log-is-always-on-and-stays-on-the-machine.md), plus the
  2026-12-02 amendments of ADR 0002 (build step, Reylo), ADR 0061 (newest Bun), ADR 0020 and ADR 0035.
- **Starts from:** `main` after the design PR (specs, ADRs, this plan) merges.

## Shape: four stacked PRs

Built with `gh stack`, one worktree under `.claude/worktrees/usage-log-stage-1`, branch prefix
`feat/usage-log-`. Each layer passes CI and a local Wachiman review on its own.

| Layer | Units | What a reviewer sees | Worker | Reviewer |
| --- | --- | --- | --- | --- |
| 1 | 1 | Bun 1.4.5 everywhere, Reylo, the build of the store module, its guard test. No behavior change | Sonnet high | Sonnet medium |
| 2 | 2, 3 | `src/usage/`: open, migrations, spill, prune, stale runs, identity, shared constants. Not wired in yet | Sonnet high | Sonnet high |
| 3 | 4 | The recorder in `runProvider`, `runLocal`, `runLoop`, `runAsk`, and the Actions guard. Laptop runs start writing | Sonnet high | Sonnet high |
| 4 | 5, 6 | `wachiman usage import`, forget, the notice, `docs/usage-log.md`, reference pages. Deletes this plan | Sonnet medium | Sonnet medium |

Units 5 and 6 can run in parallel once layer 3 is green. The stack merges as one: no release is cut
between layer 3 and layer 4, so no published version logs runs before the notice and the docs exist. The main session (Opus) reviews each layer
against its acceptance criteria before it is pushed, and the whole stack before it is marked ready.

## Unit 1: toolchain

Do first, in this order, and stop at the first failure:

1. Move `bun` and `@types/bun` to 1.4.5 in `package.json`, and every Bun pin: the development workflows
   (`ci.yml`, `release-please.yml`, `cli-bench.yml`, `pipeline-bench.yml`) and the ones consumers run
   (the `bun_version` default of `review.yml`, `review-platform.yml` and `wachiman-platform.yml`, and
   `templates/caller-workflow.yml`). Find them all with `git grep -n '1\.3\.4' -- ':!docs' ':!CHANGELOG.md'`: on 2026-12-02 that also lists
   `wachiman-memory.yml`, `SECURITY.md`, `scripts/` (`cli-bench.ts`, `test-shard.ts`, `verify-package.sh`),
   four tests and `.claude/skills/verify/SKILL.md`. Each one is either moved or left with a reason.
   Recheck the two behaviors measured on 1.3.4: the `[fmt]` and `[lint]` sections of the shipped
   `bunfig.toml` are ignored when the engine runs, and the `-c=<path>` form in the workflows still
   replaces the head's config. Run the whole suite. If it
   fails on 1.4.5 for reasons unrelated to this work, stop and report: the ADR 0061 amendment depends on it.
2. Add `reylo` 0.9.0 as an exact development dependency. Write `src/usage/schema/` migrations with Reylo
   Migrate and one `.sql` query, and build `src/usage/` into one module with `Bun.build` and the
   `reylo/esbuild` plugin.
3. **Where the built module lives.** A new top-level folder (`dist/`) is not allowed in this repository
   (the push hook rejects it). Default: commit it as `src/usage/generated/store.generated.js`, and add a CI step
   that rebuilds it and fails if the bytes differ. This keeps `bun test` and the published `src/` working
   with no build at install or publish time. Add `src/usage/generated/**` to the `ignorePatterns` of
   `[fmt]` and `[lint]` in `bunfig.toml`, to the scope of `bun check` and the ratchet, and to the paths
   the repository's own Wachiman review skips, so generated code is never formatted, linted or reviewed. If the build is not byte-reproducible, build it in the
   release workflow instead, keep it out of git, and prove with `npm pack --dry-run` that the tarball
   contains it.
4. **Type checking `.sql` imports.** The repository type-checks with `bun check`, not `tsc`. Find out if
   `bun check` sees the types of `.sql` imports. If not, either check `src/usage/` with TypeScript 7.1 as a
   separate step (exact version, added to the ADR 0002 table) or have the build emit declarations. Pick
   the one with fewer moving parts and say why.
5. **Guard test** (`test/usage-build.test.ts`): the built module imports no package, only `bun:sqlite` and `node:*`;
   it contains no `process.env`, `Bun.env`, `DATABASE_URL`, `worker_threads` or `child_process`; it runs from a copy in
   an empty folder with `DATABASE_URL` set to an unrelated value (AC13). Run it on 1.4.5 and on 1.3.4
   (the `engines.bun` floor); if 1.3.4 fails, raise the floor (ADR 0028 amendment).
6. The shipped `bunfig.toml` gets no `preload`.

Done when: suite green on 1.4.5, the guard test passes, and the choices in steps 3 and 4 are written in
the PR description.

## Unit 2: store

`src/usage/store.ts` over the built module. Open sequence, spill, prune and stale runs exactly as the
spec's "How a run is recorded", "Pruning", "Runs that never finished" and "When a write fails".
Every public function catches and never throws to its caller. Tests use `WACHIMAN_HOME` in a temporary
folder (as `fixtureHome()` in `test/support/dashboard-fixture.ts` does). Covers AC5, AC6, AC11 (prune),
AC15, AC16.

Tests that must exist: `usage.sqlite` unusable while the home is writable (a directory at that path:
spill written, warning on stderr once, nothing on stdout); the whole home unwritable (no spill, one
warning, the review unaffected);
two processes writing at once (`Bun.spawn`); a spill file imported twice; a call line whose run line
is in another file; a renamed `.importing` file left by a dead importer; a stale run completed late.

## Unit 3: identity and constants

Machine row (created once, random UUID, OS, architecture, CPU, memory), project row by repository key
(reuse `repositoryKey` from `src/history/store.ts`) and root, upload id. Turn the engine's `Operation`
type in `src/cost.ts` into an exported constant list with the type derived from it, and do the same for
credential, target kind and run state. Covers AC7, AC17.

## Unit 4: recorder

The highest risk: it touches the path every review takes.

- An optional `usage` dependency on the engine's `Deps`; `runProvider` (`src/engine.ts`) asks it for a
  call id before `provider.run` and completes the call from the same `CallCost` the cost line uses,
  including in the existing catch.
- `runLocal` opens the store by dynamic import, records the run, and takes an optional usage context
  `{ command, round }` that `runLoop` passes. `runAsk` records `ask`.
- The Actions guard: a case in `test/dependencies.test.ts` that reuses its static-closure helper to keep
  `src/usage/` and `bun:sqlite` out of what `src/engine.ts` and the providers load (AC9).
- A test that `--format json` output is byte for byte the same with and without the log (AC14 part).
- Existing tests that assert a laptop run creates nothing under the home (search tests that set
  `WACHIMAN_HOME` and call `existsSync`, for example in `src/local-ask-distributed.test.ts`): each now
  allows `usage.sqlite` and still forbids `history/` without `--history`.

Covers AC1 to AC4, AC8, AC9, AC12.

Progress (a root `TASKS.md` is not an allowed top-level path, so it is kept here):

- Done: `CoreDeps.usage` and the `runProvider` begin and end, in the catch too (`src/engine-usage.test.ts`).
- Done: `src/local-usage.ts` (dynamic load, run mapping), `src/usage/types.ts` (the types the root type check can follow).
- Done: `runLocal` and `runLoop` record (tests in `src/local.test.ts`, `src/loop/loop.test.ts`).
- Done: `runAsk` records `ask` (`src/local-ask.test.ts`).
- Done: the Actions guard cases in `test/dependencies.test.ts`.
- Done: the `--format json` byte test and the home-touching tests (`src/local.test.ts`, `src/local-ask.test.ts`).
- Done: startup cost on the `local review` benchmark path cut: stale marking takes no write lock when nothing is stale, and the project identity takes two git calls instead of three. Left: the store import (about 5 ms) and per-statement first-use cost.
- Left: nothing in unit 4; units 5 and 6 are separate.

## Unit 5: import

`wachiman usage import`: reads every run file under `history/`, inserts each once with `imported = 1`
and `credential = 'unknown'`; a second run inserts nothing. Covers AC10.

## Unit 6: forget, notice, docs

- `history --forget` also deletes the project rows of that repository and their runs; `--all` deletes all.
- The first-run notice, once, on stderr, stored in `meta.notice_shown_at`. Proposed wording, which the
  owner may change in the PR: "Wachiman now keeps a local log of what each run costs, on this machine
  only. Nothing is sent. See docs/usage-log.md."
- `docs/usage-log.md`: what is stored, where, for how long, how to forget, what is never stored.
- Every reference page that says a laptop run stores nothing without `--history` (search `README.md`,
  `docs/`, `SECURITY.md`).
- Delete this plan.

Covers AC11 (forget), AC14.

## Brief rules for every worker

- Read the spec sections named for the unit, not the whole conversation. The spec is the contract; when
  the code disagrees with it, stop and report instead of choosing.
- No dependency beyond the ADR 0002 table. No `--no-verify`.
- End with: done, partial or blocked; tests run and their result; anything the spec did not decide.
