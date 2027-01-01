---
title: The usage store build
description: How the one built module of the package, the usage store, is produced from its `.sql` queries with Reylo, type-checked, committed and guarded in CI.
lastVerified: 2026-12-11
paths:
  - scripts/build-usage.ts
  - scripts/usage-bundle-size.ts
  - src/usage/sqlite-storage.ts
  - src/usage/store-entry.ts
  - src/usage/generated/
  - test/usage-build.test.ts
---

## What it does

The engine is TypeScript run directly by Bun, with no build step except this one. The usage store
(`src/usage/`) and its `.sql` queries are built ahead of time into one plain JavaScript module that the
package publishes. Which packages it may use is in [runtime and dependencies](runtime-and-dependencies.md).

## How it works

- **The build.** `bun run build:usage` (`scripts/build-usage.ts`) builds `src/usage/store-entry.ts`, its
  `.sql` queries and Reylo's migration runner with `Bun.build` and the `reylo/esbuild` plugin into
  `src/usage/generated/store.generated.js`, committed with Reylo's licence and a one-line
  `store.generated.d.ts` that re-exports `store-entry.ts` for the types. The `.generated.` name keeps it
  out of Wachiman's own review, which skips `**/*.generated.*`.
- **Its set-up.** Reylo reads each query's types from a database with the migrations applied, so the
  script applies `src/usage/schema/migrations/*.sql` to a throwaway database in a temp folder and deletes
  it and Reylo's `.cache` afterwards. It sets `REYLO_CONFIG` to `src/usage/.reylo.yaml` (which sets
  `dir: schema`) and `DATABASE_URL` to that database for its own process only, because the push hook
  allows no new top-level entry. It changes into the repository root first, since Bun writes each bundled
  file's path relative to the working directory into the output. Only a successful build replaces the
  committed files.
- **Type check.** `bun run check:usage` runs the same set-up, then `tsc` (TypeScript 7.1, the only
  compiler that runs Reylo's content mapper), and counts only diagnostics of files under `src/usage/` and
  of `scripts/usage-schema-fixture.ts`; the root `bun check`, which leaves `src/usage` out, judges the
  rest.
- **CI.** The `usage` job of `ci.yml` rebuilds the store and fails when anything under
  `src/usage/generated` changed. It also compares the built file's size with the base branch tip's
  (`scripts/usage-bundle-size.ts`) and fails above 20 % growth, unless the PR has the
  `usage-bundle-growth` label; with the label it still reports the growth.

## Contracts

- The built store imports no package, only `bun:sqlite` and `node:*`, and reads no environment: the
  caller passes the connection, `WACHIMAN_HOME` and the settings. A test checks it on every build. It
  does not require that `bun:sqlite` appears, because today the module imports nothing at all.
- The engine and the providers never load the store; only laptop entry points do, by dynamic import, so
  GitHub Actions never runs it.
- Reylo embeds migrations in a bundle only for a Durable Object's storage, so
  `src/usage/sqlite-storage.ts` shows a `bun:sqlite` database to the embedded runner in that shape. It
  hands a migration's whole text to `db.run`, so a multi-statement migration runs every statement; only
  the runner's own single `select` or `pragma` returns rows.
- Reylo's native engine (`@reylosql/engine-*`) and TypeScript's native compiler
  (`@typescript/typescript-*`) are installed for development only; neither is bundled or published.

## Decisions

- **The usage store is built ahead of time and committed.** The build is byte-reproducible (two
  checkouts at different paths gave the same bytes), so CI can compare it, and the package ships it with
  no build at install or publish time; `bun test` runs without a build. A lab build of 125 kB ran alone
  with no `node_modules`. *Rejected:* loading Reylo at run time; Reylo's runtime preload, which reads
  `DATABASE_URL` from the user's shell and opens that database. *Reopen when:* the built module imports
  anything besides `bun:sqlite` and `node:*`, reads the environment, or needs Reylo installed to run; or
  Reylo stops being maintained. Evidence: [record](../research/2026-12-11-usage-store-build-record.md#the-lab-run-2026-12-02).
- **A pinned TypeScript 7.1 checks the store in its own step.** `bun check` cannot type a `.sql` import
  (TS2307). *Rejected:* emitting declarations instead, which would leave the store's own code untyped.
  *Reopen when:* `bun check` can type `.sql` imports, or TypeScript 7.1 leaves beta and the pin can move.
  Evidence: [record](../research/2026-12-11-usage-store-build-record.md#why-a-pinned-typescript-71-checks-the-store).

- **The build leaves out Reylo's WebAssembly deploy engine.** Since 0.10, Reylo's `migrate()` for a
  client runs its deploy engine compiled to WebAssembly, and its default build of `#deploy-module`
  inlines it (about 1.2 MB). The store migrates through the synchronous storage runner, which never loads
  it, so `scripts/build-usage.ts` resolves `#deploy-module` to the stand-in Reylo ships for Workers
  (`DEPLOY_MODULE = null`). On 0.12.0 the store is 231 kB with it out and 1.47 MB with it in; import
  takes 5.8 ms against 7.2 ms, and migrating a new database takes the same 2.2 ms either way.
  *Rejected:* shipping the engine unused; staying on 0.9.0. *Reopen when:* the store migrates through a
  client `migrate()` instead of the storage runner, or Reylo renames `#deploy-module`.

## Gotchas

- Reproducibility was checked on Linux only; CI on Linux is the authority.
- If the byte comparison fails with no change to `src/usage/`, suspect the Bun that built it
  (`bun --version`), then the platform, then a stale `node_modules/reylo`; `git diff` on the generated
  file shows which moved (a path comment, a Reylo helper, or the embedded SQL). `reylo` and its native
  engine are exact pins and `typescript` takes no part in the build.
- The `usage` job reads the growth label from the push that started it: add the label, then push again.
  A re-run does not see it.
- `src/usage/` imports root modules (`repositoryKey`, the cost constants), so `tsc` checks them too and
  the root ratchet's known errors would fail the step; that is why `check:usage` filters by file. A new
  file outside `src/usage/` in `src/usage/tsconfig.json`'s `include` needs the same entry in the filter of
  `scripts/build-usage.ts`, or its errors are dropped.
- The `typescript` pin is a beta: its `contentMappers` entry needs `extensions: [".sql"]`, which the
  7.1.0-dev snapshot of 2026-11-18 did not support.
