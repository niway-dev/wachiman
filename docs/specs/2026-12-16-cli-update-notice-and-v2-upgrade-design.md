# CLI update-notice banner and v2 prerelease `wachiman upgrade`

- **Status:** in progress (2026-12-16). Tracker: [#488](https://github.com/niway-dev/wachiman/issues/488).
- **Decisions:** [distribution](../features/distribution.md#decisions) and [on-your-machine](../on-your-machine.md).

## Summary (one minute)

Wachiman `v2.0.0-beta.N` ships on npm under the `next` dist-tag, while `src/upgrade/pin.ts` and `src/upgrade/command.ts` currently accept only `X.Y.Z` stable tags and always query `latest`. Users on `v2.0.0-beta.4` cannot upgrade to `v2.0.0-beta.5` with `wachiman upgrade`, `wachiman doctor` skips their `workflow-pin` check, and nobody running the CLI learns when a notable beta or stable `v2.0.0` lands.

This design splits into two stacked layers. Layer 1 upgrades `src/upgrade/pin.ts`, `src/upgrade/command.ts`, and `src/doctor/checks.ts` to full SemVer 2.0.0 pre-release support, adds `--next`, auto-routes pre-release installs across `next` and `latest` (graduating cleanly to `latest` once stable `2.0.0` overtakes the beta), and guards `@v1` callers from ever being told to pin nonexistent `@v2` before stable ships. Layer 2 adds a passive, non-intrusive `stderr` update notice after interactive `local`, `doctor`, and `status` runs, reading structured `wachimanRelease` metadata directly from `https://registry.npmjs.org/wachiman/{latest,next}` (zero non-registry servers, 24h cache in `~/.wachiman/update-check.json`, strict timeout and suppression gates, never auto-updating).

## What changes

| Thing | Today | After |
| --- | --- | --- |
| `parseTag` / `compareVersions` (`src/upgrade/pin.ts`) | Only `X.Y.Z`; rejects pre-releases | SemVer 2.0.0 stable + pre-release (`v2.0.0-beta.2 < v2.0.0-beta.10 < v2.0.0`), still rejecting `-dev-` builds |
| `wachiman upgrade` | Only queries `latest`; refuses `--to v2.0.0-beta.N`; leaves pre-release pins alone | Adds `--next` (works with `--check`), accepts pre-release `--to`, auto-follows `next` for pre-release installs and graduates to `latest` when stable overtakes `next`, updates older pre-release workflow pins |
| `wachiman doctor` `workflow-pin` | Skips when installed CLI is `2.0.0-beta.4` | Compares pre-release installs and pins; never tells `@v1` callers to pin nonexistent `@v2` during beta |
| Release metadata | Only `wachimanDataCollection` in `package.json` | Adds `wachimanRelease` (`version`, `importance`, `headline`, `releaseUrl`, `benchmarkUrl`, `postUrl`) with version-match anti-staleness and host allowlist |
| Passive update notice | None | Left-rail `stderr` notice after interactive `local`/`doctor`/`status` for `notable`/`major` releases, cached 24h in `~/.wachiman/update-check.json`, 1500 ms total timeout / 300 ms fast-command cap, zero background processes |

## Layers

| Layer | Branch | Goal | Release strategy | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 1 | `feat/upgrade-v2-prerelease` | SemVer 2.0.0 pre-release support in `pin.ts`, `wachiman upgrade --next` + channel graduation, and `doctor` `workflow-pin` pre-release handling | `safe` (additive flag & pre-release parsing; stable `latest` path unchanged) | AC1, AC2, AC3, AC4 |
| 2 | `feat/cli-update-notice` | `wachimanRelease` metadata contract, `~/.wachiman/update-check.json` cache, non-blocking npm registry fetch, `stderr` banner on `local`/`doctor`/`status`, and docs/egress updates | `safe` (passive stderr notice only on interactive TTY, opt-out via env/flag/`DO_NOT_TRACK`, swallows all errors) | AC5, AC6, AC7, AC8 |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Publish release metadata in `package.json` (`wachimanRelease`) and fetch `GET https://registry.npmjs.org/wachiman/{latest,next}` directly. | Source: issue #488 and `wachimanDataCollection` precedent. Single-tag npm endpoint returns ~2–3 KB JSON with custom fields intact (unlike abbreviated manifest) and avoids GitHub API's 60 req/hr unauthenticated limit and subprocess `npm` startup cost. Zero non-registry servers contacted. Rejected: GitHub Releases API; full packument; `npm view` subprocess for passive check. | npm changes single-tag endpoint shape or private registries need passive checks | `docs/features/distribution.md`, `docs/on-your-machine.md` |
| 2 | Default-on with opt-out for interactive TTY `local`/`doctor`/`status` (`WACHIMAN_NO_UPDATE_CHECK=1`, `--no-update-check`, `DO_NOT_TRACK=1`, `CI`, `GITHUB_ACTIONS`, non-TTY, `--format json`, `--json`, source/dev installs all disable both fetch and output). | Your call. Reaching existing `v2.0.0-beta.4` and `v1` users for milestone releases requires default-on; no user/repo data or installation ID leaves the machine (only anonymous `GET` to `registry.npmjs.org`). Rejected: explicit opt-in via `wachiman init` (existing users never see notices). | Users report unexpected npm registry egress or want a persistent `wachiman update-check off` command | `docs/on-your-machine.md`, `docs/cli.md` |
| 3 | Passive banner shows only for releases tagged `importance: "notable"` or `"major"` (while `wachiman upgrade --check` always shows every newer release). | Your call. Avoids nag fatigue during routine bugfix/beta patches while ensuring benchmark jumps and `v2.0.0` stand out. Rejected: notifying on every patch release. | Maintainer forgets to tag releases and wants every version announced | `docs/releasing.md`, `docs/cli.md` |
| 4 | Both passive `stderr` banner (throttled to once per 24h per target version) and enriched on-demand `wachiman upgrade --check [--next]`. | Your call. Passive discovery for milestone releases plus explicit on-demand inspection without adding a redundant top-level command. Rejected: on-demand only (misses passive discovery). | Banner frequency proves noisy even at 24h per version | `docs/cli.md` |
| 5 | Require `wachimanRelease.version === pkg.version`; mismatch silently degrades to `importance: "routine"`, no headline/extra URLs, and auto-derived GitHub release URL. | Your call. `release-please` bumps `package.json` automatically; without a version guard, routine releases would inherit stale headlines and benchmark URLs from an earlier release. Rejected: requiring manual cleanup on every routine release. | Release automation starts generating `wachimanRelease` automatically | `docs/releasing.md` |
| 6 | In-process concurrent `fetch()` with `AbortController` (`1500 ms` total timeout, `300 ms` exit wait cap on fast commands, 24h TTL, 1h failure backoff); no detached background process. | Source: `docs/on-your-machine.md` ("No background process"). Preserves the zero-daemon guarantee while adding 0 ms on `local` and cache hits and at most 300 ms once per 24h on fast commands. Rejected: detached child worker (`update-notifier` style). | Fast commands need strictly 0 ms on cold cache miss | `docs/on-your-machine.md` |
| 7 | `wachiman upgrade` auto-targets `next` when installed on a pre-release, and graduates to `latest` when stable `latest` overtakes `next` (by SemVer 2.0.0 or when stable matches the pre-release's `major.minor.patch`). | Source: issue #488. Ensures beta testers move `beta.4 -> beta.5 -> 2.0.0` with plain `wachiman upgrade` and never get stuck on `next` after `2.0.0` ships. Rejected: requiring `--next` on every beta upgrade. | Multiple concurrent pre-release lines exist | `docs/upgrading.md`, `docs/cli.md` |
| 8 | Left-rail `stderr` banner (`│` in `#FFE600`, ASCII `|` and `->` on `TERM=dumb`, plain on `NO_COLOR`), taking `Paint` from `src/wizard/tone.ts` without importing `chalk`. | Source: owner approved Mockup A; `test/dependencies.test.ts` forbids static `chalk` imports outside `src/wizard/`. No right border keeps URLs unbroken and clickable at any width. Rejected: full ASCII box borders. | Terminal UI moves to a shared frame component | `docs/cli.md` |

## Out of scope

- Auto-updating the CLI or modifying workflow files without explicit `wachiman upgrade`.
- Contacting any hosted service beyond `registry.npmjs.org`.
- Updating separate marketing/website privacy pages (tracked separately outside this repository).
- Supporting `pnpm`/`yarn`/`volta` automated CLI installs in `wachiman upgrade` (existing refusal + `--repo-only` guidance stays).

## Failures this must protect against

- A `-dev-<sha>` build (`1.15.0-dev-abc1234`, `2.0.0-beta.4-dev-abc1234`) parsed as a release tag or triggering upgrade/notice flows.
- Lexical pre-release comparison treating `v2.0.0-beta.10` as older than `v2.0.0-beta.2`, or treating `v2.0.0-beta.5` as newer than `v2.0.0`.
- `wachiman doctor` or `wachiman upgrade` telling a `@v1` caller to edit their workflow to nonexistent `@v2` while installed on a `2.0.0-beta.N` pre-release.
- A stale `wachimanRelease` object in `package.json` firing a `notable` banner with an old benchmark URL on a later routine release.
- Untrusted registry JSON injecting ANSI escape sequences or non-allowlisted phishing URLs into the user's terminal.
- A slow or unreachable npm registry delaying command exit past the timeout budget, breaking offline runs, or leaking unhandled rejections.
- Passive update notices leaking into `stdout`, `--format json`, `--json`, pipes, `CI`, `GITHUB_ACTIONS`, or `DO_NOT_TRACK=1`.
- Static `chalk` imports violating `test/dependencies.test.ts` or undocumented egress/hosts failing `test/egress.test.ts`.

## Acceptance criteria

### Layer 1 — v2 prerelease `wachiman upgrade` & `doctor`
- [ ] **AC1** `parseTag` and `compareVersions` in `src/upgrade/pin.ts` implement SemVer 2.0.0 precedence for stable and pre-release tags (`v2.0.0-beta.2 < v2.0.0-beta.10 < v2.0.0`) while rejecting `-dev-` builds and malformed tags.
- [ ] **AC2** `rewritePins` updates older pre-release workflow pins (`@v2.0.0-beta.4` -> `@v2.0.0-beta.5` or `@v2.0.0`), never downgrades, and leaves `@v1`, SHAs, and branches untouched (never recommending nonexistent `@v2` during beta).
- [ ] **AC3** `wachiman upgrade` supports `--next` (including `--check --next`), `--to v2.0.0-beta.N`, auto-targets `next` when installed on a pre-release, and automatically graduates to `latest` once stable `2.0.0` overtakes `next`.
- [ ] **AC4** `wachiman doctor`'s `workflow-pin` check compares pre-release installs and pins accurately and never suggests `@v2` while installed on a `2.0.0-beta.N` pre-release.

### Layer 2 — CLI update-notice banner & `wachimanRelease` metadata
- [ ] **AC5** `wachimanRelease` metadata (`version`, `importance`, `headline`, `releaseUrl`, `benchmarkUrl`, `postUrl`) is parsed with strict version-match anti-staleness, control-char/ANSI stripping, and HTTPS host allowlisting (`github.com/niway-dev/wachiman/*` and `wachiman.dev`).
- [ ] **AC6** Passive update check fetches `https://registry.npmjs.org/wachiman/{latest,next}` in-process (no background daemon), caches in `~/.wachiman/update-check.json` (mode `0600`, 24h TTL, 1h failure backoff, 24h per-version display throttle), enforces `1500ms` total timeout and `300ms` exit cap on fast commands, and swallows all errors.
- [ ] **AC7** Passive banner renders on `stderr` after interactive `local`, `doctor`, and `status` only for `notable`/`major` releases (using `Paint` via dynamic `src/wizard/style.ts` import so `test/dependencies.test.ts` passes), honors `NO_COLOR` and `TERM=dumb`, and is completely suppressed (no network call, no output) for `CI`, `GITHUB_ACTIONS`, non-TTY, `--format json`/`--json`, `--no-update-check`, `WACHIMAN_NO_UPDATE_CHECK`, `DO_NOT_TRACK`, and source/dev builds.
- [ ] **AC8** `docs/on-your-machine.md`, `docs/cli.md`, `docs/upgrading.md`, `docs/releasing.md`, `src/help.ts`, and `test/egress.test.ts` are updated and all repo checks pass.
