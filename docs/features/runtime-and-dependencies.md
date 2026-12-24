---
title: Runtime and dependencies
description: Why the engine is TypeScript on Bun, which packages it may use and where, and why each was approved. The one built module has its own page.
lastVerified: 2026-12-11
paths:
  - package.json
  - test/dependencies.test.ts
  - src/vendor/tree-sitter/
  - src/wizard/style.ts
---

## What it does

The engine is TypeScript run directly by Bun, with no build step except one:
[the usage store build](usage-store-build.md). The rule that gates every package is the
"Dependencies need the owner" invariant in [architecture.md](../architecture.md); this page holds its
reasons and the import boundaries.

## How it works

- **Runtime.** Bun runs the TypeScript sources and the tests (`bun test`). The engine uses Bun APIs
  (`Bun.Glob`, `bun:sqlite`), so it does not run on plain Node. Bun's version is pinned in
  `package.json`, in CI and in the reusable workflow (`bun_version`), so a new Bun release cannot
  change behavior under a consumer unannounced. Contributors need Bun to run the tests; the format,
  lint and typecheck tools are in [development toolchain](development-toolchain.md).
- **Bun's own hazards.** Bun reads `bunfig.toml` (whose `preload` runs code) and `.env` from its
  working directory, so the workflow runs it from the engine's own checkout with
  `--no-env-file --config=bunfig.toml`, never from the reviewed head.
- **Approved packages** (one exact version each, no range):

| Package | Version | Why | Where it may be imported |
| --- | --- | --- | --- |
| `bun` | 1.5.0 | The runtime, installed by npm so `npm i -g wachiman` works ([npm package](npm-package.md)) | Nowhere: `bin/wachiman.js` runs it |
| `chalk` | 5.6.2 | Colors for the interactive and help screens, instead of hand-written escape codes | `src/wizard/` only (`style.ts`) |
| `@clack/prompts` | 1.9.0 | The prompt screens of the launcher, `init` and `setup`, instead of hand-rolled arrow keys. Its own packages resolve within its version ranges; `bun.lock` is not committed | `src/wizard/` only (`ui.ts`, by dynamic `import()`) |
| `web-tree-sitter`, `tree-sitter-typescript`, `tree-sitter-go` and `tree-sitter-python` grammars (vendored, not in `package.json`) | 0.25.10, 0.23.2, 0.25.0, 0.25.0 | The parser for the context graph; runtime, types, WASM and licence under `src/vendor/tree-sitter/`, each file's sha256 in `MANIFEST.json` | `src/syntax/` only |
| `reylo` (dev) | 0.9.0 | Typed `.sql` queries and migrations for the usage log; the owner's choice. MIT; its licence ships beside the built module | `src/usage/` and the build script; reaches users only inside the built store |
| `typescript` (dev) | 7.1.2 | `bun check` cannot type a `.sql` import, and only TypeScript 7.1 runs Reylo's content mapper; it checks `src/usage/` alone (`bun run check:usage`) | `scripts/build-usage.ts` only |
| `@types/bun`, `@types/node` (dev) | 1.5.0, 26.6.6 | Type declarations for the checker | Type checking only |

- **Boundaries.** The engine, the providers and every module outside `src/wizard/` never import
  `chalk` or `@clack/*`, directly or through another module, and nothing reachable by static imports
  from `src/cli.ts` does; `src/cli.ts` loads the wizard by dynamic `import()` once it knows a
  terminal is attached. Actions run `bun src/cli.ts review …` with no `node_modules`, so `review`,
  `comment`, `threads` and `reset-confidence` work in a checkout where neither package is installed;
  only a terminal screen reports them missing, and `--yes` or flags skip it.
  `scripts/verify-package.sh` installs the packed tarball and loads the real packages from it.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `NO_COLOR` (non-empty) | unset | Environment; terminal screens only. `chalk` does not read it, so `src/wizard/style.ts` decides the level and hands chalk that level | No color | Permanent (a standard) |
| `TERM=dumb` | the terminal's | Environment; terminal screens only. Output that is not a terminal also means no color | No color, and ASCII glyphs instead of symbols | Permanent (a standard) |

## Contracts

- Vendored files count as dependencies for review and licensing: each needs an approval row, a sha256
  in its `MANIFEST.json` and a licence file.
- Every dependency must be compatible with the Apache-2.0 license; one under the AGPL, GPL or SSPL
  conflicts with it ([CONTRIBUTING.md](../../CONTRIBUTING.md)).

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
  fitting the Apache-2.0 terms, or the terminal screens are no longer worth a dependency tree.
  Evidence: [record](../research/2026-12-11-runtime-and-dependencies-record.md#how-the-dependency-rule-changed).
- **Provider adapters are TypeScript too.** Every adapter is a TypeScript module behind the
  `ProviderAdapter` interface (`src/providers/types.ts`), so one runtime drives them all. *Rejected:* a
  second implementation language for adapters. *Reopen when:* a provider adapter needs a runtime Bun
  cannot drive.

- **The runner is one input, `runs_on`, defaulting to `ubuntu-latest`.** A caller with no hosted
  minutes, or with its own machines, routes the review there without forking the workflow, and a
  caller that sets nothing keeps GitHub's runner. One string serves the three jobs because each
  event starts at most one of them, so one relay label in the caller covers the run. *Rejected:* a
  JSON label list per job (more quoting for every caller, and no caller needs a label set);
  hardcoding `ubuntu-latest` (the review cannot run where the caller's other jobs run). *Reopen
  when:* a caller needs a label set such as `[self-hosted, linux, arm64]`, or a job needs a
  different runner from the other two.

## Gotchas

- `chalk` does not read `NO_COLOR` on its own (checked on 5.6.2 and 6.0.1); `src/wizard/style.ts` must
  keep deciding the level, so the packages never decide whether color is allowed.
- `@clack/prompts` pulls `@clack/core`, `sisteransi`, `fast-string-width`, `fast-string-truncated-width`
  and `fast-wrap-ansi` within its own version ranges, and `bun.lock` is not committed, so those resolve at
  install time. All are MIT-licensed.
