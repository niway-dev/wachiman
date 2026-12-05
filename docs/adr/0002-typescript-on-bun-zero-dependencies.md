# ADR 0002: TypeScript on Bun, no runtime dependencies

- **Status:** accepted
- **Date:** 2026-10-25

## Context

The engine began inside TypeScript and Bun monorepos and kept that stack when it was extracted into
this repository. The question "why not Python?" will be asked, so the answer is recorded here. The
engine runs in the consumer's CI with a model API key, so the amount and origin of the code that
runs beside the key matters as much as the language.

## Decision

The engine is written in TypeScript and runs on Bun. It has no runtime dependencies: `package.json`
declares none, and there is no `node_modules` to install for a review to run. Tests use `bun test`.

Reasons:

- **One runtime already present** in the maintainer's repositories and CI, so the engine adds no
  second toolchain to them.
- **A typed contract** for the structured output the model returns and for the configuration.
- **A built-in test runner**, and Bun runs TypeScript directly, so there is no build step.
- **The smallest possible set of code that runs with the key.** With no dependencies, the code
  that sees `ANTHROPIC_API_KEY` is this repository's own source plus the runtime, with no
  transitive packages to audit or pin.

## Alternatives rejected

- **Python.** Equally capable. It adds a second runtime to repositories that are otherwise
  Bun-based, and the usual habit of reaching for packages would grow the code that runs with the
  key.
- **Node without Bun.** Slower CI setup, and no built-in TypeScript execution or test runner, so
  it needs a build step or extra tooling.
- **Go or Rust.** A compiled artefact and a release pipeline before there is a second maintainer
  who would benefit from them.

## Consequences

- Bun-specific hazards must be handled explicitly. Bun reads `bunfig.toml` (whose `preload` runs
  code) and `.env` from its working directory; the reusable workflow handles this by running Bun
  from the engine's own checkout with `--no-env-file --config=bunfig.toml` (see
  [architecture](../architecture.md) and [SECURITY.md](../../SECURITY.md)).
- Bun's version is pinned in the workflow (`bun_version`) and in CI, so a new Bun release cannot
  change behaviour under a consumer unannounced.
- Contributors need Bun installed to run the tests.
- The engine uses Bun APIs (`Bun.Glob`), so it does not run on plain Node.

## Non-goals

- A second implementation language for provider adapters. Adapters are TypeScript modules behind
  the `ProviderAdapter` interface.

## Reopen if

- A provider adapter needs a runtime that Bun cannot drive.
- A second maintainer prefers another stack and is willing to carry the migration.
- Bun's release cadence breaks the version pin repeatedly.

## Amendment 2026-10-31

The owner relaxed the rule: a dependency may enter when a measured experiment shows it improves
reviews and the artefact is pinned by hash with a manifest. First candidate: vendored tree-sitter
WASM for the risk map ([spec](../specs/2026-10-31-flow-questions-and-evidence-design.md),
decision 14). `package.json` stays free of runtime dependencies; vendored files count as
dependencies for review and licensing purposes.

## Amendment 2026-11-09

The npm package `wachiman` declares exactly one runtime dependency: the official `bun` package,
pinned to one version, so that npm installs the runtime ([ADR 0028](0028-the-npm-package-installs-bun-itself-behind-a-node-launcher-and-no-windows-executable.md)).
Everything else stays as decided: the engine has no dependency of its own, and the statements above
that `package.json` declares none now read "none besides `bun`".

## Amendment 2026-11-13

The owner changed the rule for libraries. Where the 2026-10-31 amendment let a dependency in after a
measured experiment, the rule is now: **no libraries unless the owner explicitly asks for one.** An
agent never adds a dependency on its own judgment, however small, and a request in a session is
recorded here before the code that uses it merges. Vendored artefacts keep the hash-and-manifest
condition of the 2026-10-31 amendment.

Each approval is a line in the table below: the package, one exact version (no range), why the
owner asked for it, and where it may be imported. A future approval adds a line; nothing else
grants a dependency. Statements above that `package.json` declares "none" or "none besides `bun`"
now read "none beyond this table".

| Package | Version | Why | Where it may be imported |
| --- | --- | --- | --- |
| `bun` | 1.3.4 | The runtime, installed by npm so `npm i -g wachiman` works ([ADR 0028](0028-the-npm-package-installs-bun-itself-behind-a-node-launcher-and-no-windows-executable.md)) | Nowhere: `bin/wachiman.js` runs it, no source file imports it |
| `chalk` | 5.6.2 | Colors for the interactive and help screens, in place of hand-written escape codes | Files under `src/wizard/` only (`style.ts`) |
| `@clack/prompts` | 1.9.0 | The prompt screens (intro, select, text, confirm, spinner, note) of the launcher, `init` and `setup`, in place of hand-rolled arrow-key rendering. Its own packages (`@clack/core`, `sisteransi`, `fast-string-width`, `fast-string-truncated-width`, `fast-wrap-ansi`) resolve at install time within its own version ranges; `bun.lock` is not committed | Files under `src/wizard/` only (`ui.ts`, through a dynamic `import()`) |
| `web-tree-sitter` (vendored, not in `package.json`) | 0.25.10 | Asked by the owner on 2026-12-05: the parser for the context graph ([ADR 0074](0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md)). The runtime, its type declarations, the runtime WASM and a licence file, under `src/vendor/tree-sitter/`; every file is listed in its `MANIFEST.json` with its sha256 | Files under `src/syntax/` only |
| `tree-sitter-typescript` grammars (vendored WASM) | 0.23.2 | Same request: TypeScript and TSX grammars | Loaded by `src/syntax/` only |
| `tree-sitter-go` grammar (vendored WASM) | 0.25.0 | Same request: Go grammar | Loaded by `src/syntax/` only |

The dependency stays out of the code that sees the key, and out of GitHub Actions:

- The review engine, the providers and every other module outside `src/wizard/` never import
  `chalk` or `@clack/*`, directly or through another module. `test/dependencies.test.ts` fails
  when they do, and when anything reachable by static imports from `src/cli.ts` does.
- `src/help.ts`, `src/init/` and `src/setup/` reach the packages only through `src/wizard/`, and
  `src/cli.ts` loads that code with a dynamic `import()` after it knows a terminal is attached.
  Actions run `bun src/cli.ts review ...` with no `node_modules` and consumer repositories copy
  the engine, so `review`, `comment`, `threads` and `reset-confidence` must keep working in a
  checkout where neither package is installed. A clone that never ran `bun install` still runs
  every command; only a terminal screen reports that the packages are missing, and `--yes` or flags
  skip it.
- `scripts/verify-package.sh` installs the packed tarball and loads the real packages from it.

`chalk` does not read `NO_COLOR` on its own (checked on 5.6.2 and 6.0.1). `src/wizard/style.ts`
decides the color level (terminal, `NO_COLOR` non-empty, `TERM=dumb`) and hands chalk that level, so
the packages never decide whether color is allowed.

**Reopen if** a listed package has a vulnerability or a malicious release (remove or pin past it),
if its license stops fitting the FSL terms of [ADR 0013](0013-license-fsl-1-1-alv2.md), or if the
terminal screens are no longer worth carrying a dependency tree.

## Amendment 2026-12-02: a build step for the usage store, and Reylo

**Status:** proposed; takes effect with the release that ships stage 1 of the usage log ([design](../specs/2026-12-02-local-usage-log-design.md)); unit 1 builds it. The owner asked for Reylo by name in the design conversation of 2026-12-02 and chose to build it
ahead of time rather than load it at run time.

The [always-on usage log](0066-the-usage-log-is-always-on-and-stays-on-the-machine.md) keeps its queries
in `.sql` files loaded through Reylo. Two parts of this ADR change, for the store module only, and with them decision 1 of
[ADR 0028](0028-the-npm-package-installs-bun-itself-behind-a-node-launcher-and-no-windows-executable.md)
("no bundle, no build step"), which now reads "no build step besides the store module's":

1. **One build step.** The store module (`src/usage/`) and its `.sql` files are built ahead of time into
   one plain JavaScript module, which the package publishes. The built file is committed as
   `src/usage/generated/store.generated.js` (the `.generated.` name keeps it out of Wachiman's own review, which already skips `**/*.generated.*`), with Reylo's licence text beside it, and the `usage` job of `ci.yml` rebuilds
   it (`bun run build:usage`) and fails when `git status --porcelain` shows any changed or new file under `src/usage/generated`. Unit 1 chose this
   because the build is byte-reproducible: the same bytes came out of two checkouts at different paths, built
   from different working directories (`scripts/build-usage.ts` changes into the repository root, because Bun
   writes each bundled file's path, relative to the working directory, into the output). It was checked on
   Linux only; a rebuild on another operating system is not yet shown to match, and CI on Linux is the
   authority. The package already publishes `src/`, so the file ships with no build at install or publish
   time, and `bun test` runs without a build. Everything else still runs from
   `src/` as it is. Reylo's runtime preload is never used: it reads `DATABASE_URL` from the user's shell
   and tries to open that database.
2. **Reylo's runner ships inside the built module.** It is code that runs beside the signed-in session
   on a laptop, so it is listed below. A test checks the built module on every build: it imports no
   package, only `bun:sqlite` and Node built-ins (`node:*`), and it contains no read of the environment;
   the store receives `WACHIMAN_HOME` and its settings from the caller, as `wachimanHome(env)` does. The engine and the providers never load
   it; only the laptop entry points do, by dynamic import, so GitHub Actions never runs it.

**Size guard.** The `usage` CI job compares the built file's size with the base branch tip's
(`scripts/usage-bundle-size.ts`) and fails when it grows by more than 20%; the PR label
`usage-bundle-growth` lets a legitimate Reylo upgrade through, and the job still reports the growth. The job reads
the label from the push that started it, so add the label and then push again; a re-run does not see it.

Checked in a lab on 2026-12-02 (`reylo@0.9.0`, Bun 1.4.5, Reylo's own Bun example): one built file of
125 kB, importing only `bun:sqlite`, ran alone with no `node_modules`, the same with `DATABASE_URL`
unset and set to an unrelated database.

**How the build runs.** `bun run build:usage` (`scripts/build-usage.ts`) builds `src/usage/store-entry.ts`,
its `.sql` queries and Reylo's migration runner with `Bun.build` and the `reylo/esbuild` plugin. Reylo
reads each query's types from a SQLite database with the migrations applied, so the script applies
`src/usage/schema/migrations/*.sql` to a throwaway database in a temp folder and deletes it, and Reylo's
`.cache`, afterwards. Reylo expects `.reylo.yaml` and its `reylo/` folder beside `package.json`, and the
push hook allows no new top-level entry, so the script sets `REYLO_CONFIG` to `src/usage/.reylo.yaml`
(which sets `dir: schema`) and `DATABASE_URL` to the throwaway database, for its own process only. Only a
successful build replaces the committed files. `bun run check:usage` runs the same set-up and then `tsc`. `src/usage/` imports a few root modules (`repositoryKey`, the cost constants), so `tsc` also checks them, and the root ratchet's known errors would fail the step: `check:usage` prints and counts only diagnostics of files under `src/usage/` and of `scripts/usage-schema-fixture.ts`, which `src/usage/tsconfig.json` also includes, and the root `bun check` stays the judge of the rest. A new file outside `src/usage/` in that `include` needs the same entry in the filter of `scripts/build-usage.ts`, or its errors are dropped.
Reylo's licence text is copied next to the built file, as its MIT licence asks. The build also writes `store.generated.d.ts` beside it, one line that re-exports `store-entry.ts`, so `src/usage/store.ts` imports the built file with the types Reylo derives from the queries and the compiler never needs a hand-written copy.

| Package | Version | Why | Where it may be imported |
| --- | --- | --- | --- |
| `reylo` | 0.9.0 | Typed `.sql` queries and migrations for the usage log; the owner's choice. MIT, compatible with the FSL terms of [ADR 0013](0013-license-fsl-1-1-alv2.md); its licence text ships beside the built module | `src/usage/` and the build script that runs its plugin, as a development dependency; its runner reaches users only inside the built store module |
| `bun` | 1.4.5 (was 1.3.4) | The runtime, moved to the newest version ([ADR 0061 amendment](0061-bun-is-the-development-toolchain-with-a-ratchet-for-what-already-exists.md)) | Unchanged: nowhere |
| `typescript` | 7.1.0-beta | `bun check` cannot type a `.sql` import (TS2307, also with `contentMappers` in the tsconfig), and only TypeScript 7.1 can run Reylo's content mapper. It checks `src/usage/` alone, through `bun run check:usage`; the root `tsconfig.json` leaves `src/usage` out of `bun check` and the ratchet. A separate step with one pinned compiler has fewer moving parts than emitting declarations, which would leave the store's own code untyped. Apache-2.0. A beta on this date: its `contentMappers` entry needs `extensions: [".sql"]`, which the 7.1.0-dev snapshot of 2026-11-18 did not | The build script `scripts/build-usage.ts` only, as a development dependency; never in `src/` |

Reylo 0.9.0 embeds migrations in a bundle only for a Durable Object's storage: `migrate(db)` on any other
connection reads a `reylo/` folder at run time instead. `src/usage/sqlite-storage.ts` therefore shows a `bun:sqlite`
database to the embedded runner in the storage shape; it hands a migration's whole text to `db.run`, so a
multi-statement migration runs every statement, and only the runner's own single `select` or `pragma` returns rows. The built module also imports nothing at all today
(the caller passes the connection in), so the dependency test requires "no package other than `bun:sqlite`
and `node:*`", not that `bun:sqlite` appears. Reylo's native engine (`@reylosql/engine-*`, an optional
dependency of `reylo`, which 0.9.0 pins to exactly 0.9.0 for every platform) and TypeScript's native compiler (`@typescript/typescript-*`) are installed by those two
packages for development only; neither is bundled or published.

If the `usage` job's byte comparison fails with no change to `src/usage/`, the compiler is not what drifted:
`reylo` and its engine are exact pins, and `typescript` takes no part in the build. Suspect the Bun that built it
(`bun --version` against 1.4.5), then the platform (a build on another operating system is not shown to
match), then a stale `node_modules/reylo`; `git diff` on the generated file shows which of those moved
(a path comment, a Reylo helper, or the embedded SQL).

**Reopen if** the built module ever imports anything besides `bun:sqlite`, reads the environment, or
needs Reylo installed to run; or Reylo stops being maintained.
