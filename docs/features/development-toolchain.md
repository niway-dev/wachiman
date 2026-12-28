---
title: Development toolchain
description: How contributors and CI format, lint and typecheck this repository with Bun's own tools at pinned versions, with a ratchet that holds existing debt at its count, plus the CI install and test-sharding scripts.
lastVerified: 2026-12-12
paths:
  - bunfig.toml
  - tsconfig.json
  - scripts/ratchet.ts
  - scripts/ratchet-baseline.json
  - scripts/test-shard.ts
  - scripts/security-gate.ts
  - scripts/ci-install.sh
  - .github/workflows/ci.yml
  - .git-blame-ignore-revs
---

## What it does

Bun is the whole development toolchain: `bun fmt` (Prettier-compatible output), `bun lint` (ESLint
and typescript-eslint rules, ESLint plugins) and `bun check` (a typechecker reading `tsconfig.json`).
One binary and one config file cover all three. A ratchet lets them enforce from the first day
although the code already had lint diagnostics and type errors. The runtime consumers get is in
[runtime and dependencies](runtime-and-dependencies.md); history and numbers are in the
[record](../research/2026-12-12-development-toolchain-record.md).

## How it works

- **Config.** `bunfig.toml` holds `[fmt]`, `[lint]` and `[lint.rules]`; the root `tsconfig.json`
  sets `strict` over `src/`, `scripts/` and `test/`, with exact dev dependencies `@types/bun` and
  `@types/node` (without them `bun check` cannot see `Bun`, `bun:test` or `node:` modules).
- **Pinned versions through `bunx`.** `fmt`, `check` and `lint` run on `bunx bun@1.5.0`, the first
  stable Bun that ships `bun lint`.
  `package.json` and `scripts/ratchet.ts` name the versions and a test fails if they disagree, so
  neither the developer's Bun nor CI's changes the result.
- **Formatter scope.** JavaScript, TypeScript, JSON and YAML at print width 140, no import sorting.
  Markdown, TOML, `fixtures/` directories, `templates/`, `.claude/`, `src/usage/generated/` and
  `src/vendor/` are left alone: tests compare them byte for byte or programs read them as they are.
- **Lint rules.** Bun's recommended set plus `no-empty` and `max-depth` (4, ESLint's default), both
  errors.
- **The ratchet.** `scripts/ratchet.ts` counts `bun lint` diagnostics by rule and file and
  `bun check` errors by code and file, and compares them with `scripts/ratchet-baseline.json`. A
  count that rises or appears fails, naming the rule and file. A fall passes and is reported. A tool
  that crashes exits 2 and never passes as clean. `bun run lint` and `bun run check` are the
  ratcheted gates; `lint:raw` and `check:raw` show everything; `ratchet:update` rewrites the
  baseline.
- **CI** (`.github/workflows/ci.yml`). `format`, `lint` and `actionlint` run beside `security-gate`;
  the test shards, `typecheck`, `usage` and `package` wait for `security-gate`. Actions are pinned
  by SHA. The aggregate `test` check means the shards passed.
- **Security gate.** The `security-gate` job runs `scripts/security-gate.ts` over every tracked file, and
  the test shards, `typecheck`, `usage` and `package` jobs wait for it: when it fails they are skipped
  and `test` fails. The rules are in the script; what it protects is in [SECURITY.md](../../SECURITY.md).
  Accented Latin and CJK letters are allowed in tests and fixtures, and U+FE0F after an emoji, because
  existing files use them. On a pull request the job first runs the base commit's copy of the script
  against the tree (`--root`), which also rejects any count in `scripts/ratchet-baseline.json` higher
  than the base commit's (`--base-baseline`), then runs the pull request's copy. So a pull request
  that loosens a rule, raises a count, or moves a file that still has counted diagnostics to a new
  path fails that check: fix the diagnostics, or an admin merges past it.
- **Test shards.** `scripts/test-shard.ts` packs test files greedily, slowest first, into four
  shards by the recorded seconds in `scripts/test-timings.json`; a file with no timing gets the
  median. `--check` fails unless every test file is in exactly one shard.
- **Local test run.** `bun run test` runs the files on one worker process per core, with a 30 second
  limit per test. A bare `bun test` still runs them one after another. The CI shards call `bun test` themselves
  and stay serial inside each shard, with Bun's 5 second limit, so a test that became slow can pass here
  and fail there.
- **Changed tests only.** `bun run test:changed` runs the test files whose imports reach a file
  changed since the merge base with `origin/main`, committed or not. It is for repeated runs while
  editing. Bun follows imports only, so a test that spawns the CLI or reads a file by path is not
  selected: the full `bun run test` before a push and the CI shards stay the gate.
- **Bounded install.** Every CI `bun install` runs through `scripts/ci-install.sh`: each attempt is
  stopped after 90 seconds (killed 10 seconds later), with one retry, because an install once hung
  on "Resolving dependencies" until the job timed out. It is frozen when a lockfile exists and
  otherwise resolves the exact pins.

## Contracts

- The `[fmt]` and `[lint]` sections of the shipped `bunfig.toml` are development settings only. The
  engine runs with `bun --no-env-file --config=<engine bunfig.toml>`, which ignores them, and the
  file carries no `preload` and no `env`, so the reviewed checkout stays isolated.
  `test/bun-isolation.test.ts` runs the real CLI with the shipped config to prove it.
- `@types/*` are development dependencies only and never published (the package `files` list is
  unchanged; the runtime keeps `bun`, `chalk` and `@clack/prompts`); `@types/bun` matches the Bun
  version consumers run.
- The baseline is the gate. `ratchet:update` records a rise as readily as a fall, so a change to
  `scripts/ratchet-baseline.json` is reviewed as closely as code; a rise is debt accepted on purpose.
- A pull request that fixes a counted diagnostic runs `bun run ratchet:update` and commits the
  lower baseline ([CONTRIBUTING.md](../../CONTRIBUTING.md)).

## Decisions

- **Bun's own tools, not a second ecosystem.** Bun already ships all three tools in the binary the
  repository runs on. *Rejected:* Biome (its own config, rule names and plugin model beside Bun);
  oxlint with oxfmt (two more binaries to keep current, same plugin API as `bun lint`); ESLint with
  Prettier (a large package tree in an engine that avoids dependencies, two config files, slower;
  Bun accepts ESLint plugins and Prettier options anyway). *Reopen when:* `bun fmt` and Prettier
  diverge on a file in a way that matters to a contributor's editor.
- **Exact pins, run through `bunx`, one stable release for all three tools.** A moving version changes
  results with no change in the repository. Lint ran on a canary until Bun 1.5.0 shipped `bun lint` in
  a stable release. *Rejected:* the latest canary for lint. *Reopen when:* a Bun upgrade changes a
  tool's counts with no change in the repository. The `bunx` indirection can go while the runtime is on
  the same version.
- **Exact `@types/*` pins.** `@types/bun` depends on `bun-types`, which takes any `@types/node`, and
  `bun.lock` is not committed, so an unpinned release could change type errors with no change here.
  A test requires every dev dependency to be exact. *Rejected:* ranges. *Reopen when:* (proposed)
  the repository commits a lockfile.
- **A ratchet instead of fixing everything first.** None of the three tools has a baseline mode.
  *Rejected:* fixing every violation in the adoption change (a large, risky edit beside new
  tooling); `bun lint --suppress-all` (canary-only, ESLint's file format, no per-file counts for the
  typecheck). *Reopen when:* the baseline reaches zero for a tool; then drop that part of the
  ratchet and run the plain tool.
- **The base commit's gate judges a pull request.** A pull request can otherwise weaken the gate or
  raise the ratchet baseline and pass the check that should stop it. *Rejected:* `pull_request_target`
  (it hands secrets to untrusted input, and the gate forbids it); only a code-owner review (a raised
  count is easy to miss in a large diff). *Reopen when:* legitimate rises or moved files need an admin
  merge often enough to be a burden.
- **Width 140, no import sorting.** The code already ran wide; at 80 nearly every file would
  change. *Rejected:* the default width. *Reopen when:* (proposed) a contributor's editor setup
  needs another width; changing it is another formatting commit.
- **No custom lint rules, type-aware lint, `bun test --check` or pre-commit hook yet.** None was
  needed when the toolchain landed. *Rejected:* adding them up front. *Reopen when:* an unwanted
  pattern recurs (add a custom rule through the ESLint plugin API).
- **`bun run test` is parallel, one worker per core, with a 30 second limit per test.** One after
  another, the suite took 227 s on a 16-core laptop; in parallel it takes about 27 s. Bun's default limit
  of 5 s failed tests that only waited for a busy CPU. *Rejected:* `--no-isolate` (the run did not
  finish); `--isolate=modules` (223 s); a fixed worker count (8 workers were slower and do not fit other
  machines); `--timings` (no gain, and a second timings file to keep fresh); changing the CI shards
  in the same step (four small runners, already split by time). *Reopen when:* a test passes alone and
  fails in the parallel run more than once, or the CI shards become the wait.
- **`test:changed` is a second script, not the default.** One full parallel run takes about 390 CPU-seconds
  and 3.7 GB at its peak; after an edit to one of three central files, the changed run took 222 to 324
  CPU-seconds and 1.4 to 1.6 GB. It ends only a little sooner, or not at all: the saving is for the other work
  on the machine. *Rejected:* making `bun run test` select by default, because the import
  graph cannot see spawned processes or files read by path. *Reopen when:* CI catches failures that
  `test:changed` missed often enough that people stop trusting it.
- **Status checks.** `main` has no required-status-check list. *Reopen when:* (proposed) one is
  added; then `format`, `lint` and `typecheck` belong in it.

## Gotchas

- Only `--config=<path>` replaces the head's `bunfig.toml`. `-c <path>` and `-c=<path>` do not: the
  head's `preload` still ran, on 1.3.4 and 1.4.5. Every workflow keeps the long form.
- Renaming or moving a file with a baseline entry looks like a rise at the new path: update the
  baseline in that pull request.
- A fall is not a failure, so until the baseline is updated a fixed count can come back unseen.
- The first `bunx bun@<version>` run needs network; Bun caches it afterwards.
- A formatting commit is hidden from `git blame` through `.git-blame-ignore-revs`, and its SHA
  survives only a merge commit: merge such a pull request with "Create a merge commit". Locally,
  `git config blame.ignoreRevsFile .git-blame-ignore-revs` turns it on.
- The slowest file is the shortest the parallel run can be. `src/local.test.ts` alone took 33 s before
  it was split into `src/local*.test.ts`: put new CLI tests in the smallest file that fits the topic.
- Test files run at the same time, so a test must not count files in the shared temp directory: another
  file's folders are there too. Use `withPrivateTmp` (`test/support/private-tmp.ts`).
- A test that runs a tool with a temporary `HOME` must put the real binary on `PATH`. A mise shim finds
  no tools under that `HOME` and starts to download them: the language-server tests started a 67 MB
  Go download per server, stopped only by the 5 s limit.
- `scripts/test-shard.ts` exists because Bun 1.3.4 had no `--shard`. Bun 1.5.0 has `--shard` with
  `--timings`; sharding was not refactored onto it.
