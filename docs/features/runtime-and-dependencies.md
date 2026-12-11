---
title: Runtime and dependencies
description: Why the engine is TypeScript on Bun, which packages it may use and where, and how the one built module (the usage store) is produced and checked.
lastVerified: 2026-12-11
paths:
  - package.json
  - test/dependencies.test.ts
  - src/vendor/tree-sitter/
  - src/wizard/style.ts
  - scripts/build-usage.ts
  - scripts/usage-bundle-size.ts
  - src/usage/sqlite-storage.ts
  - src/usage/generated/
---

# Runtime and dependencies

## What it does

The engine is TypeScript run directly by Bun, with no build step except one: the usage store.
The rule that gates every package is the "Dependencies need the owner" invariant in
[architecture.md](../architecture.md); this page holds its reasons, the import boundaries, and how
the usage store is built.

## How it works

- **Runtime.** Bun runs the TypeScript sources and the tests (`bun test`). The engine uses Bun APIs
  (`Bun.Glob`, `bun:sqlite`), so it does not run on plain Node. Bun's version is pinned in
  `package.json`, in CI and in the reusable workflow (`bun_version`), so a new Bun release cannot
  change behavior under a consumer unannounced. Contributors need Bun to run the tests.
- **Bun's own hazards.** Bun reads `bunfig.toml` (whose `preload` runs code) and `.env` from its
  working directory, so the workflow runs it from the engine's own checkout with
  `--no-env-file --config=bunfig.toml`, never from the reviewed head.
- **Approved packages** (one exact version each, no range):

| Package | Version | Why | Where it may be imported |
| --- | --- | --- | --- |
| `bun` | 1.4.5 | The runtime, installed by npm so `npm i -g wachiman` works ([distribution](distribution.md)) | Nowhere: `bin/wachiman.js` runs it |
| `chalk` | 5.6.2 | Colors for the interactive and help screens, instead of hand-written escape codes | `src/wizard/` only (`style.ts`) |
| `@clack/prompts` | 1.9.0 | The prompt screens of the launcher, `init` and `setup`, instead of hand-rolled arrow keys. Its own packages resolve within its version ranges; `bun.lock` is not committed | `src/wizard/` only (`ui.ts`, by dynamic `import()`) |
| `web-tree-sitter`, `tree-sitter-typescript` and `tree-sitter-go` grammars (vendored, not in `package.json`) | 0.25.10, 0.23.2, 0.25.0 | The parser for the context graph; runtime, types, WASM and licence under `src/vendor/tree-sitter/`, each file's sha256 in `MANIFEST.json` | `src/syntax/` only |
| `reylo` (dev) | 0.9.0 | Typed `.sql` queries and migrations for the usage log; the owner's choice. MIT; its licence ships beside the built module | `src/usage/` and the build script; reaches users only inside the built store |
| `typescript` (dev) | 7.1.0-beta | `bun check` cannot type a `.sql` import, and only TypeScript 7.1 runs Reylo's content mapper; it checks `src/usage/` alone (`bun run check:usage`) | `scripts/build-usage.ts` only |
| `@types/bun`, `@types/node` (dev) | 1.4.5, 26.6.6 | Type declarations for the checker | Type checking only |

- **Boundaries.** The engine, the providers and every module outside `src/wizard/` never import
  `chalk` or `@clack/*`, directly or through another module, and nothing reachable by static imports
  from `src/cli.ts` does; `src/cli.ts` loads the wizard by dynamic `import()` once it knows a
  terminal is attached. Actions run `bun src/cli.ts review …` with no `node_modules`, so `review`,
  `comment`, `threads` and `reset-confidence` work in a checkout where neither package is installed;
  only a terminal screen reports them missing, and `--yes` or flags skip it.
  `scripts/verify-package.sh` installs the packed tarball and loads the real packages from it.
- **Color.** `chalk` does not read `NO_COLOR`, so `src/wizard/style.ts` decides the level (not a
  terminal, `TERM=dumb`, or a non-empty `NO_COLOR` means none) and hands chalk that level.
- **The usage store build.** `bun run build:usage` (`scripts/build-usage.ts`) builds
  `src/usage/store-entry.ts`, its `.sql` queries and Reylo's migration runner with `Bun.build` and
  the `reylo/esbuild` plugin into `src/usage/generated/store.generated.js`, committed with Reylo's
  licence and a one-line `store.generated.d.ts` that re-exports `store-entry.ts` for the types. Reylo
  reads each query's types from a database with the migrations applied, so the script applies
  `src/usage/schema/migrations/*.sql` to a throwaway database in a temp folder and deletes it and
  Reylo's `.cache` afterwards. It sets `REYLO_CONFIG` to `src/usage/.reylo.yaml` and `DATABASE_URL`
  to that database for its own process only, because the push hook allows no new top-level entry.
  It changes into the repository root first, since Bun writes each bundled file's path relative to
  the working directory into the output. Only a successful build replaces the committed files.
- **Type check of the store.** `bun run check:usage` runs the same set-up, then `tsc`, and counts only
  diagnostics of files under `src/usage/` and of `scripts/usage-schema-fixture.ts`; the root `bun
  check` judges the rest.
- **CI.** The `usage` job of `ci.yml` rebuilds the store and fails when anything under
  `src/usage/generated` changed. It also compares the built file's size with the base branch tip's
  (`scripts/usage-bundle-size.ts`) and fails above 20 % growth, unless the PR has the
  `usage-bundle-growth` label.

## Contracts

- The built store imports no package, only `bun:sqlite` and `node:*`, and reads no environment: the
  caller passes the connection, `WACHIMAN_HOME` and the settings. A test checks it on every build.
- The engine and the providers never load the store; only laptop entry points do, by dynamic import,
  so GitHub Actions never runs it.
- Reylo 0.9.0 embeds migrations in a bundle only for a Durable Object's storage, so
  `src/usage/sqlite-storage.ts` shows a `bun:sqlite` database to the embedded runner in that shape. It
  hands a migration's whole text to `db.run`, so a multi-statement migration runs every statement;
  only the runner's own single `select` or `pragma` returns rows.

## Decisions

- **TypeScript on Bun.** One runtime already present in the maintainer's repositories and CI, a
  typed contract for the model's structured output and the configuration, a built-in test runner,
  and no build step. *Rejected:* Python (a second runtime, and a habit of reaching for packages that
  grows the code beside the key); Node without Bun (slower CI setup, needs a build step or extra
  tooling for TypeScript and tests); Go or Rust (a compiled artefact and release pipeline before a
  second maintainer would benefit). *Reopen when:* a provider adapter needs a runtime Bun cannot
  drive; a second maintainer prefers another stack and will carry the migration; or Bun's release
  cadence breaks the version pin repeatedly.
- **No library unless the owner asks for it.** The code that runs beside the model key should be
  this repository's source plus the runtime, with nothing transitive to audit. An approval is a row
  in the table above, recorded before the code that uses it merges; vendored artefacts also need a
  hash manifest. *Rejected:* admitting a package after a measured experiment, the earlier rule.
  *Reopen when:* a listed package has a vulnerability or a malicious release, its licence stops
  fitting the FSL terms, or the terminal screens are no longer worth a dependency tree.
- **The usage store is built ahead of time and committed.** The build is byte-reproducible (two
  checkouts at different paths gave the same bytes), so CI can compare it, and the package ships it
  with no build at install or publish time. *Rejected:* loading Reylo at run time; Reylo's runtime
  preload, which reads `DATABASE_URL` from the user's shell and opens that database; emitting
  declarations instead of a pinned compiler step, which would leave the store's own code untyped.
  *Reopen when:* the built module imports anything besides `bun:sqlite` and `node:*`, reads the
  environment, or needs Reylo installed to run; or Reylo stops being maintained.

## Gotchas

- Reproducibility was checked on Linux only; CI on Linux is the authority.
- If the byte comparison fails with no change to `src/usage/`, suspect the Bun that built it
  (`bun --version`), then the platform, then a stale `node_modules/reylo`; `git diff` on the
  generated file shows which moved (a path comment, a Reylo helper, or the embedded SQL). `reylo`
  and its native engine are exact pins and `typescript` takes no part in the build.
- The `usage` job reads the growth label from the push that started it: add the label, then push
  again. A re-run does not see it.
- A new file outside `src/usage/` in `src/usage/tsconfig.json`'s `include` needs the same entry in
  the filter of `scripts/build-usage.ts`, or its errors are dropped.
