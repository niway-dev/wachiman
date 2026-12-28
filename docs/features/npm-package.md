---
title: The npm package
description: How the npm package `wachiman` installs the CLI for local reviews, brings its own Bun, and runs it through a Node launcher; how it is published; and the contributor source install.
lastVerified: 2026-12-11
paths:
  - bin
  - src/install-kind.ts
  - scripts/verify-package.sh
  - scripts/install-local.sh
  - test/launcher.test.ts
---

## What it does

The npm package `wachiman` installs the CLI for local reviews and brings its own Bun, so a user needs
only Node. Contributors run a clone instead. The GitHub integration (the reusable workflow, tags and
releases) is in [distribution](distribution.md); setup is in [local-review.md](../local-review.md).

## How it works

1. The package depends on the `bun` package at exactly `1.5.0`, the version CI tests.
   `bin/wachiman.js` runs the engine's `src/cli.ts` with the Bun that `bin/launcher-args.js` finds.
2. The launcher tries the bundled `bin/bun.exe` first, then a Bun on `PATH` with absolute entries only. A
   candidate counts only if `--version` exits 0 within 15 seconds and reports 1.5.0 or later.
3. The launcher runs `--no-env-file --config=<package>/bunfig.toml`, changes no environment variable,
   translates none into a flag, forwards SIGTERM and SIGHUP, and exits with the child's code (128+n for
   signal n). With no usable Bun it prints one of three messages (no Bun found, a Bun that did not run,
   a Bun older than 1.5.0 named by version), each with the install commands, and exits 2.
4. `npm i -g wachiman`, `bun add -g wachiman` and `npx wachiman` are the install paths, written to work
   in Git Bash and in PowerShell.
5. Before publishing, the release workflow runs the tagged commit's tests, packs the tarball and installs
   it with and without Bun (`scripts/verify-package.sh`). The publish job uploads that same tarball.
6. Contributors run a clone. `scripts/install-local.sh` links `bin/wachiman` to `~/.local/bin/wachiman`
   and the skills into each agent's skills directory; it never touches `~/.wachiman` and refuses to run
   from a linked worktree. `bin/wachiman` runs `src/cli.ts` with the `bun` on `PATH`.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_DIR` | unset: the clone the `bin/wachiman` link points to | Environment; the contributor entry point `bin/wachiman` only, not the npm launcher | `bin/wachiman` runs the engine from that clone; without `src/cli.ts` there it exits 2 | Not planned |

## Contracts

- **The published package is the tested tarball:** the publish job runs on the release tag, needs the CI
  job on the tagged SHA, and uploads the tarball CI installed, with npm trusted publishing
  (`id-token: write`, provenance). Its SHA-256, recorded when it is packed, is checked before the upload
  and again before `npm publish`. No `NPM_TOKEN` exists.
- **The launcher's Bun is never from the repository under review:** candidates come from the package's
  own dependency, resolved from the launcher's location, or from absolute `PATH` entries. The working
  directory is never searched.
- **The package ships only its runtime files:** `package.json` `files` lists the launcher, `src/`,
  `skills/`, `templates/`, `bunfig.toml` and the licence; no tests and no install hook of Wachiman's own.
  The built usage store is committed ([how](usage-store-build.md)).
- **Out of scope:** compiled binaries or executables for any OS; Homebrew, winget, Scoop, Docker;
  auto-update or an update check; downloading or installing Bun from the launcher; verifying the Bun
  binary's checksum beyond what npm and the `bun` package do.

## Decisions

- **The package installs its own Bun through the `bun` dependency.** A user needs no second install or
  new terminal. *Rejected:* a standalone Windows executable (a second launch path, embedded assets and a
  release job, with three Windows-only failures nobody could explain); a separate Bun install first (kept
  as the fallback); a launcher that downloads Bun (a network step Wachiman would own); per-platform
  compiled binaries through npm optional packages (a six-target matrix, signing on two platforms, a
  second packaging layout); a Node-compatible build (a bundler, a dependency, a second runtime to test).
  *Reopen when:* a user without Node needs an install (start from the recorded Windows failures); or the
  missing-Bun case becomes the main support cost (then consider a launcher-side download with a
  checksum, or per-platform optional packages). Evidence: [record](../research/2026-12-11-npm-package-record.md#rejected-designs).
- **The launcher trusts only a Bun that answers `--version`.** A file that exists is not proof: an
  install with `--ignore-scripts` leaves a placeholder. *Rejected:* a `bin` pointing at `src/cli.ts` with
  a shebang (on Windows it depends on npm's shim parsing it, and there is no place for the isolation
  flags). *Reopen when:* npm stops running dependency install scripts, and the `PATH` fallback becomes
  the main path.
- **The source install stays for contributors.** Running unreleased source is how the owner develops.
  *Rejected:* retiring the source installer after one release. *Reopen when:* nobody develops from a
  clone any more.
- **Publishing is tokenless.** The registry trusts this workflow's OIDC identity, so there is no secret
  to leak. *Rejected:* an `NPM_TOKEN` secret. *Reopen when:* trusted publishing cannot work from this
  repository; then publish with a token under a protected environment and say so in the README.
- **Windows has no CI job and no executable.** The launcher and the bundled Bun should work there, but
  nothing tests it. *Rejected:* a `windows-latest` job, which failed for runner-speed reasons unrelated to
  the product. *Reopen when:* the owner approves a Windows job again; WSL is an interim option, not a
  silent replacement of scope. Evidence: [record](../research/2026-12-11-npm-package-record.md#the-windows-executable-that-was-abandoned).
- **The Bun floor is 1.5.0 everywhere.** The same value is the launcher's minimum, the `bun` pin, the
  `engines` field and CI's `bun-version` (`test/launcher.test.ts`). A Bun upgrade is a deliberate commit
  and needs a package release to ship. *Rejected:* 1.3: on a Mac with Bun 1.3.14, three SQLite write-lock
  tests and the notice lock test failed (a second process wrote while the first held the lock; 1.4
  returns busy). Moved from 1.4.5 to 1.5.0 with CI, so the floor stays the version CI tests.
  *Reopen when:* the cause inside Bun 1.3 is confirmed and 1.3 passes the same tests.
  Evidence: [record](../research/2026-12-11-npm-package-record.md#the-bun-floor-13-to-145).

## Gotchas

- An install with `--ignore-scripts` leaves `bin/bun.exe` as a placeholder that exists but cannot run
  (in bun@1.3.4 an empty file, `ENOEXEC`). Only the `--version` probe in `bin/launcher-args.js` shows
  it; `scripts/verify-package.sh --without-bun` covers that case. pnpm 10 blocks dependency build scripts
  by default (documented, not tested here).
- The `bun` package's `postinstall` downloads the platform binary from its own package, outside npm
  provenance. Wachiman's provenance covers Wachiman's files, not that binary.
- Installing downloads Bun: 23 to 42 MB compressed, 60 to 115 MB unpacked, measured for Bun 1.3.4.
- The probe waits 15 seconds, so a slow first start reports "did not run", not "too old", and says to
  retry.
- The `exe` branch of `src/install-kind.ts` stays in the type, but nothing builds that layout.
