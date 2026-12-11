---
title: Distribution
description: How consumers get Wachiman: the reusable workflow pinned by a ref (the floating major tag by default), the release and tag process, the npm package whose Node launcher runs a bundled Bun, and the contributor source install.
lastVerified: 2026-12-11
paths:
  - .github/workflows/review.yml
  - .github/workflows/release-please.yml
  - release-please-config.json
  - bin
  - src/init
  - src/upgrade
  - src/install-kind.ts
  - scripts/verify-package.sh
  - scripts/install-local.sh
  - templates/wachiman-review-caller.yml
---

## What it does

Wachiman reaches a repository in two ways. The main one is a caller workflow that calls the reusable
`review.yml` in this repository, so the engine runs in the consumer's own GitHub Actions with the consumer's
key. The other is the npm package `wachiman`, which installs the CLI for local reviews and brings its own Bun.
Setup is in [install.md](../install.md) and the release steps are in [releasing.md](../releasing.md). This
page keeps the rules behind them.

## How it works

1. `wachiman init` writes the caller file. Its `uses:` line is
   `niway-dev/wachiman/.github/workflows/review.yml@<ref>`, where the ref is `DEFAULT_WORKFLOW_REF` in
   `src/init/options.ts` (the literal major tag) unless `--version` gives one.
2. That literal is not derived from the CLI version. `src/init/options.test.ts` checks it against
   `package.json`: a stable version names its own major, and a pre-release names the major before it.
3. release-please (`.github/workflows/release-please.yml`, `release-please-config.json`) opens a release pull
   request. On merge it creates the exact tag `vX.Y.Z` and a GitHub Release.
4. The same workflow then moves the floating major tag to the release commit. It skips pre-releases, whose
   tags contain a hyphen. The `v*` ruleset forbids moving a tag except by a repository admin, so the step
   needs an admin's token; without it the step only warns.
5. Before publishing, the workflow runs the tagged commit's tests, packs the tarball and installs it with and
   without Bun (`scripts/verify-package.sh`). The publish job uploads that same tarball.
6. `wachiman upgrade` rewrites only exact release tags older than its target (`src/upgrade/pin.ts`). A major
   tag, a commit SHA or a branch is reported and left alone; `doctor` treats `@v1` as current.
7. The npm package `wachiman` depends on the `bun` package at exactly `1.4.5`, the version CI tests.
   `bin/wachiman.js` runs the engine's `src/cli.ts` with the Bun that `bin/launcher-args.js` finds.
8. The launcher tries the bundled `bin/bun.exe` first, then a Bun on `PATH` with absolute entries only. A
   candidate counts only if `--version` exits 0 within 15 seconds and reports 1.4.5 or later.
9. The launcher runs `--no-env-file --config=<package>/bunfig.toml`, changes no environment variable, forwards
   SIGTERM and SIGHUP, and exits with the child's code (128+n for signal n). With no usable Bun it prints the
   install commands and exits 2. It downloads nothing.
10. Contributors run a clone instead. `scripts/install-local.sh` links `bin/wachiman` to
    `~/.local/bin/wachiman` and the skills into each agent's skills directory; it never touches `~/.wachiman`
    and refuses to run from a linked worktree. `bin/wachiman` runs `src/cli.ts` with the `bun` on `PATH`, from
    the clone named by `WACHIMAN_DIR` or the one the link points to.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `wachiman init --version <ref>` | Unset: the caller gets `@v1` | Beats the bundled default for that init only. Accepts `vN`, `vX.Y.Z` or a 40-character SHA | The caller holds that ref; `upgrade` moves an older exact tag forward | Not planned; it is the way to hold one version |

## Contracts

- **Only the ref selects the version:** a consumer's reviews depend on the `@ref` in its caller and on nothing
  else. Severity rules live in `src/engine.ts`, and the caller has no input for them. A release does not
  change an exact tag or a SHA that a caller holds.
- **Exact tags stay put:** release automation never moves a `vX.Y.Z` tag, and the ruleset blocks it for
  everyone but repository admins. Only the major alias moves, and only for stable releases.
- **The published package is the tested tarball:** the publish job uploads the tarball that CI installed, with
  npm trusted publishing (`id-token: write`, provenance). No `NPM_TOKEN` exists.
- **The launcher's Bun is never from the repository under review:** candidates come from the package's own
  dependency or from absolute `PATH` entries. The working directory is never searched.
- **The package ships only its runtime files:** `package.json` `files` lists the launcher, `src/`, `skills/`,
  `templates/`, `bunfig.toml` and the licence; no tests. The built usage store is committed ([how](runtime-and-dependencies.md)).
- **Out of scope:** fork or untrusted pull requests; a hosted review service, queue or Marketplace listing (the
  optional [spend ledger](spend-limits.md) is the one hosted piece and never sees the key or the review); policy
  from external URLs, executable extensions or outside a pull request; a blocking review.

## Decisions

- **A reusable workflow is the GitHub integration, not a composite action.** The caller owns the triggers, the
  secrets and the `permissions` ceiling. The engine runs in its own job, checked out from this repository and
  never from the reviewed head. Copying the files stays supported. *Rejected:* a composite action, which runs
  as steps inside the caller's job with its permissions and workspace and adds a second distribution surface.
  *Reopen when:* a real need appears that the reusable workflow cannot meet.
- **The caller follows the floating major tag by default.** A fix reaches every caller without a pull request
  per release. *Rejected:* an exact tag as the default, which made installs drift from the maintainer's own
  callers and left each security fix waiting for a pull request. *Reopen when:* a release on the major tag
  breaks or misuses consumers; then make an exact tag the default again.
- **The default ref is a literal checked by a test, not the CLI version.** A pre-release build would otherwise
  name a major tag that has no stable release yet. *Rejected:* deriving the ref from the CLI version at run
  time. *Reopen when:* the literal cannot be kept in step at a major bump.
- **The npm package installs its own Bun through the `bun` dependency.** A user needs no second install or new
  terminal. *Rejected:* a standalone Windows executable (a second launch path, embedded assets and a release
  job, with Windows-only failures nobody could explain); a separate Bun install first; a launcher that
  downloads Bun (a network step Wachiman would own). *Reopen when:* a user without Node needs an install, or
  the missing-Bun case becomes the main support cost.
- **The launcher trusts only a Bun that answers `--version`.** A file that exists is not proof: an install
  with `--ignore-scripts` leaves a placeholder. *Rejected:* a `bin` pointing at `src/cli.ts` with a shebang
  (no place for the isolation flags). *Reopen when:* npm stops running dependency install scripts, and the
  `PATH` fallback becomes the main path.
- **Publishing is tokenless.** The registry trusts this workflow's OIDC identity, so there is no secret to
  leak. *Rejected:* an `NPM_TOKEN` secret. *Reopen when:* trusted publishing cannot work from this repository;
  then publish with a token under a protected environment and say so in the README.
- **Windows has no CI job.** The launcher and the bundled Bun should work there, but nothing tests it.
  *Rejected:* a `windows-latest` job, which failed for runner-speed reasons unrelated to the product. *Reopen
  when:* the owner approves a Windows job again.
- **The Bun floor is 1.4.5 everywhere.** The same value is the launcher's minimum, the `bun` pin, the
  `engines` field and CI's `bun-version`. *Rejected:* 1.3, whose SQLite write-lock tests failed on 1.3.14
  while 1.4 returns busy; the cause inside Bun 1.3 is not confirmed. *Reopen when:* that cause is confirmed
  and 1.3 passes the same tests.

## Gotchas

- An install with `--ignore-scripts` leaves `bin/bun.exe` as a placeholder that exists but cannot run. Only
  the `--version` probe in `bin/launcher-args.js` shows it; `scripts/verify-package.sh --without-bun` covers
  that case.
- The `bun` package's `postinstall` downloads the platform binary from its own package, outside npm
  provenance. Wachiman's provenance covers Wachiman's files, not that binary.
- The probe waits 15 seconds, so a slow first start reports "did not run", not "too old", and says to retry.
- An exact tag is not immutable against a repository admin, who can bypass the ruleset (see
  [releasing.md](../releasing.md)). A commit SHA is the stronger pin.
