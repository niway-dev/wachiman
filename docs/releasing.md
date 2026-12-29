# Releasing

For the maintainer. A consumer's caller file names a tag of this repository's reusable workflow
(`review.yml@v1` by default, or an exact tag such as `review.yml@v1.3.0`), and that workflow runs
with the consumer's API key. So a tag is a trust decision: whoever controls it controls code that
runs with the key. Exact tags are meant never to move, and a repository ruleset enforces that for
everyone except repository admins. The floating `v1` tag is moved on purpose by each release (see
[Tag protection](#tag-protection-and-its-limits)).

Releases are automated with [release-please](https://github.com/googleapis/release-please). Your
job is to read and merge the release pull request. Merging it also publishes the npm package
`wachiman` (see [Publishing to npm](#publishing-to-npm)).

The latest release is the version in `.release-please-manifest.json` and the newest entry of
[CHANGELOG.md](../CHANGELOG.md); this page does not repeat it so that it cannot go stale. The
pre-release tags `v1.0.0-rc.1` and `v1.0.0-rc.2` stay as history and are never deleted.

## Tag protection and its limits

Two repository rulesets exist (they live in the repository's settings, not in this tree, so
re-read them with `gh api repos/niway-dev/wachiman/rulesets` before relying on this section; the
facts below were read on 2026-12-27):

| Ruleset | Applies to | Rules | Who can bypass |
| --- | --- | --- | --- |
| `main: changes only through pull requests` | `refs/heads/main`, `refs/heads/release/v1` | A pull request is required, with one approving review and a code owner review (a new push dismisses stale approvals); the CI status checks `security-gate`, `test`, `format`, `lint`, `typecheck`, `usage`, `actionlint` and `package` must pass; no deletion, no force-push | The repository role Admin, on pull requests only |
| `release tags: no update or deletion except by repository admins` | `refs/tags/v*` | No update, no deletion, no non-fast-forward | The repository role Admin, always |

What this means:

- A `v*` tag that exists cannot be moved or deleted by an account without the Admin role. That is
  what stands behind "an exact tag does not move".
- An account with the Admin role can bypass it, and so can anything that holds such an account's
  token. The release tokens (`RELEASE_PLEASE_TOKEN`, optionally `RELEASE_TAG_TOKEN`) are
  that kind of token, because they move the floating `v1` tag. So the guarantee is "protected
  from everyone except the maintainers", not "immutable". A consumer who needs more than that
  pins a commit SHA (below).
- The floating `v1` tag is outside that guarantee by design: it is the default that consumers
  follow, and it moves to each stable 1.x release ([distribution](features/distribution.md)).
- The ruleset has no rule restricting creation, so it does not stop someone with write access
  from creating a new `v*` tag that does not exist yet.
- Nothing here is a separate GitHub "immutable releases" setting; this page does not claim one.

Tracking issue for the floating tag: [#8](https://github.com/niway-dev/wachiman/issues/8).

## How a release happens

1. Changes land on `main` with Conventional Commit titles (see the README, "Commit messages").
2. On every push to `main`, `.github/workflows/release-please.yml` opens or updates one pull
   request titled `chore: release X.Y.Z`. It bumps `package.json` and adds a section to
   `CHANGELOG.md` from the commits since the last release. `feat:` is a minor bump, `fix:` a
   patch, and `feat!:` or a `BREAKING CHANGE:` footer a major one. The other types are listed in
   `release-please-config.json`; see release-please's documentation for which of them can start a
   release on their own.
3. You review the notes and merge that pull request.
4. On the merge, release-please creates the exact tag `vX.Y.Z` and a GitHub Release with the same
   notes.
5. In the same workflow run, four `verify-tests` jobs run the tagged commit's tests in parallel
   shards, as CI does; after all four pass, the `verify` job checks out the tagged commit, packs
   the tarball and installs it with and without Bun; then the `publish` job uploads that same
   tarball to npm (next section).
6. Only after verification and publication succeed, the `promote-alias` job moves the floating
   major tag (`v1`) to the release commit. Callers that follow `@v1`, the default, receive the
   release then. Callers that pin an exact tag or a SHA are not affected.

Configuration: `release-please-config.json` and `.release-please-manifest.json`. Besides
`package.json`, the manifest and `CHANGELOG.md`, release-please edits the exact example pins in
`docs/install.md`, `docs/upgrading.md` and `docs/cli.md` (an `extra-files` generic entry each), so
they move in the release pull request too: a block between `<!-- x-release-please-start-version -->`
and `<!-- x-release-please-end -->` on lines of their own, or a line that ends with
`<!-- x-release-please-version -->` (Markdown). Put the start and end markers on their own lines:
the updater ignores an end marker on the line of the start. `test/version-pins.test.ts` fails on an
exact pin that is neither marked nor allowlisted with a reason. Every other place that names a
version is updated by hand.

While a new major is in beta, the config marks the releases as pre-releases and the three install docs are
not in `extra-files`: a beta must not rewrite the install instructions, so their pins stay on the latest
stable release. See [Pre-releases of a new major](#pre-releases-of-a-new-major).

`DEFAULT_WORKFLOW_REF` in `src/init/options.ts` (what `wachiman init` writes) and the `uses:` line of
`templates/wachiman-review-caller.yml` are the major tag, `v1`. They are not rewritten by
release-please. Cutting a new major version means changing both by hand, in the stable release pull
request. A test fails when `DEFAULT_WORKFLOW_REF` is not the major of a stable `package.json` version, or,
for a pre-release version (one with a hyphen, such as `2.0.0-beta.1`), not the previous major: the beta
keeps new callers on `v1`.

## Publishing to npm

The package is `wachiman`. The
`verify-tests`, `verify` and `publish` jobs live in `release-please.yml` itself and run only when that run created
a release (`release_created`). They are in the same file because a workflow cannot `needs:` a job
of another file, and because a tag created with `GITHUB_TOKEN` does not start a workflow on
`push: tags`, so a separate release workflow would silently not run whenever the PAT is missing.
Nothing waits for a tag event.

The `verify-tests` and `verify` jobs re-run the tests and `scripts/verify-package.sh` on the tagged SHA; they replace a cross-workflow `needs:` on `ci.yml`, which a workflow cannot do.

| Job | What it does | Authority |
| --- | --- | --- |
| `verify-tests` | Four jobs, one per shard (`scripts/test-shard.ts`, as in `ci.yml`): checks out the tagged SHA, checks `package.json` name and version, checks every test file is in exactly one shard, runs that shard's tests | `contents: read` |
| `verify` | `needs: [release-please, verify-tests]`; checks out the tagged SHA, checks `package.json` name and version, runs `npm pack` and records the tarball's SHA-256, runs `scripts/verify-package.sh` on that tarball with and without Bun, checks the hash did not change, uploads the tarball | `contents: read` |
| `publish` | `needs: [release-please, verify]`; downloads that tarball, checks its SHA-256 against the one `verify` recorded, checks its version, requires npm 11.5.1 or later, runs `npm publish <tarball> --provenance --access public` (`--tag next` for a pre-release version) | `id-token: write`, environment `npm` |
| `promote-alias` | `needs: [release-please, verify-tests, verify, publish]`; stable releases only: moves the floating major tag to the tagged SHA ([The alias step](#the-alias-step)) | `contents: write`, environment `production` (the release token) |

There is no `NPM_TOKEN` secret. npm accepts the workflow's OpenID Connect identity
(trusted publishing), and the provenance statement names the workflow run and the tagged commit.
The artifact the tests ran is the artifact that is published.

One-time setup by the owner, not done by any code in this repository:

1. Create the GitHub environment `npm`. Do not add required reviewers: the job runs on every
   release and would wait for an approval.
2. Publish the name `wachiman` once by hand. **Done:** the name was unclaimed on 2026-11-09 (the
   registry answered 404), and the package is now on npm (`npm view wachiman version` answered
   1.16.0, published 2026-11-15). The instructions stay for the record, and for a repeat on a new
   registry: the owner ran `npm login`, then `npm publish` of the verified tarball from the release
   (or whatever npm required). npm's trusted-publisher setting lives on a package page, so it could
   not be configured before the package existed, and the workflow could not publish the first
   version before this step was complete.

3. On npmjs.com, in the package's settings, add a trusted publisher: GitHub Actions, repository
   `niway-dev/wachiman`, workflow file `release-please.yml`, environment `npm`.

Status: 1.10.0 was published by hand with `--provenance=false`. Its `publish` run will stay
failed because npm cannot publish an existing version again. The trusted publisher is configured;
a successful workflow publish of a later version validates it.

If `publish` fails after the tag exists (the registry was down, the trusted publisher was not set
yet), and that version is not already on npm, use "Re-run failed jobs" on that run: it publishes the same tarball from the same artifact
(kept 30 days). Do not move the tag. If the artifact has expired, ship a fix as a new release.
The re-run also runs `promote-alias` once `publish` succeeds, so do not re-run a run that is older
than the newest stable release of the same major: it would move the floating tag back.

Windows: CI has no Windows job (it was removed), so Windows is not tested; it is expected to work wherever Node and Bun run,
and the README and `docs/local-review.md` say so. Nothing about Windows is part of the release gate.

Contributors can check the package without publishing: `scripts/verify-package.sh` packs the
checkout, installs it into a temporary prefix with a closed registry and runs it
(`--without-bun` checks the missing-Bun message). No command in this repository writes to a
registry except the `publish` job.

## What release notes show

Only some commit types reach the notes. In `release-please-config.json`, `feat`, `fix`, `perf`,
`revert`, `refactor` and `security` are shown; `chore`, `docs`, `style`, `test`, `build` and `ci`
are hidden. A consumer reading the notes therefore does not see a change that was committed as
`docs:` or `ci:`, even when it changes something a consumer cares about: a workflow default, a
budget, a permission, the caller template, or a security statement.

When a release includes such a change, use a visible type for the commit (`fix:`, `feat:`), or
add a line to the release notes by hand. Do that last, right before merging the release pull
request: release-please regenerates the pull request when new commits land on `main`, so earlier
manual edits can be overwritten. The same pass is where to remove duplicate entries: the 1.3.0 section of
`CHANGELOG.md` lists each of its features twice.

## Announcing a notable release

Every released CLI can show a one-line update notice on a terminal ([cli.md](cli.md#update-notice)), but only for a
release that says it deserves one. The release says so with `wachimanRelease` in `package.json`, read from the npm
registry's manifest of the `latest` and `next` dist-tags:

```json
"wachimanRelease": {
  "version": "2.0.0-beta.5",
  "importance": "notable",
  "headline": "One line, at most 140 characters, plain text",
  "releaseUrl": "https://github.com/niway-dev/wachiman/releases/tag/v2.0.0-beta.5",
  "benchmarkUrl": "https://wachiman.dev/...",
  "postUrl": "https://wachiman.dev/..."
}
```

- Add it in the release pull request, last (release-please regenerates the pull request), and only for a `notable`
  release (a benchmark jump, a pre-release a tester should move to) or a `major` one (a new major version). Everything
  except `version` and `importance` is optional; `releaseUrl` defaults to the GitHub release of that version.
- `version` must equal the package `version` of the release. A routine release needs **no edit**: release-please bumps
  `version` and leaves the old object behind, the versions differ, and the object is ignored (the release counts as
  `routine`, with the generated GitHub link), so a stale headline never reaches the next release.
- Links must be `https` on `wachiman.dev` or under `github.com/niway-dev/wachiman/`; any other link is dropped. The
  headline loses control characters and is cut at 140 characters.
- A `routine` release shows in `wachiman upgrade --check` and never in the passive notice.

## The alias step

After a stable release of `1.x.y` passes `verify-tests`, `verify` and `publish`, the `promote-alias`
job runs, with `RELEASE_TAG_TOKEN` or, when that is not set, `RELEASE_PLEASE_TOKEN`:

```sh
git tag -f v1 <release-sha>
git push -f origin v1
```

It skips pre-releases (a tag containing `-`). Callers on the floating `@v1`, the default, get the new
release at once; callers that pin `@v1.x.y` or a SHA are not touched by this step.
If neither secret is set, or the push fails, the step does not fail the run: it prints a warning
and the two commands above in the run summary. Run them as a repository admin. This is the only
manual tag instruction.

If verification or publication fails, the job is skipped, so the alias stays on the previous
release and the run summary has no warning about it. Fix the cause and re-run the failed jobs. If
the version is already on npm and verification passed, so `publish` cannot succeed again, run the
two commands as a repository admin.

If the alias moved to a release that turns out to be bad, point it back with the same two
commands, using the SHA of the last good release, as a repository admin. Do not delete the bad
exact tag; ship the fix as a new release.

## Secrets (in the `production` environment, created by the owner)

| Secret | Used for | Without it |
| --- | --- | --- |
| `RELEASE_PLEASE_TOKEN` | Opens the release PR and creates the tag and Release, so that CI runs on the release PR (events made with `GITHUB_TOKEN` do not start workflows) | Falls back to `GITHUB_TOKEN`: the release PR still opens, but CI does not run on it, so close and reopen it, or push to it, to start checks |
| `RELEASE_TAG_TOKEN` (optional) | Overrides the token used to move the `v1` tag, for owners who want a separate, narrower one. When absent, `RELEASE_PLEASE_TOKEN` moves the tag | Nothing changes: `RELEASE_PLEASE_TOKEN` is used |

One secret, `RELEASE_PLEASE_TOKEN`, is enough. Because it moves a tag the ruleset protects, it must
be a fine-grained personal access token owned by a repository admin, with:

- Resource owner and repository access: only `niway-dev/wachiman`.
- Repository permissions: **Contents: Read and write**, **Pull requests: Read and write**
  (**Metadata: Read** is added automatically).
- A short expiry; put the renewal date in your calendar. An expired token shows up as the alias
  warning, not as a failed release.

Treat it as a credential that can move or delete release tags. These secrets belong to the
maintainer's release process; they do not appear in any consumer setup.

Add it under Settings, Environments, `production` (create it if missing), "Add environment
secret". The `release-please` and `promote-alias` jobs declare `environment: production`; repository-level secrets are still
readable, but an environment secret with the same name takes precedence. Do not add required
reviewers or a wait timer to this environment: `release-please` runs on every push to `main` and would block
on them.

## Rules

- `v1` moves only for backward-compatible releases: bug fixes and additions that keep every
  input, secret and behaviour of `v1.x` working. A breaking change is `feat!:` and makes the
  next release `2.0.0` (first as a beta, see
  [Pre-releases of a new major](#pre-releases-of-a-new-major)), which does not move `v1`; the alias
  step then creates and moves `v2` at the stable release.
- A policy change (what reviews ask for, default budgets that change cost, trigger or permission
  changes) never rides a tag move. Ship it under a new major version, or as a pull request to
  each consumer.
- Exact tags (`v1.3.0`) are never moved by policy, and the ruleset enforces that except for
  admins. Commit SHAs cannot move.
- Never create or edit `v*.*.*` tags by hand: release-please owns them.

## Pinning: what each reference gives a consumer

- `@v1` is the default and the recommendation. It follows every stable 1.x release without the
  consumer's consent, so a fix reaches consumers without a pull request per release. The cost is
  that a release runs with the consumer's key before the consumer has read it, and whoever can move
  `v1` changes what runs. A breaking change ships as `v2` and needs an edit ([distribution](features/distribution.md)).
- `@v1.2.3` is the opt-in to hold one version: protected by the `v*` ruleset (with the admin bypass
  above), readable in the caller, and updated through a Dependabot pull request that the consumer
  reads first when the consumer has Dependabot enabled for GitHub Actions. A consumer undoes a bad
  release by editing the tag back, without waiting for the maintainer.
- `@<40-character-sha>` is accepted by GitHub. It does not depend on any tag, so it holds even if
  a tag is moved or deleted, which the admin bypass makes possible. The cost is readability in the
  caller and the need to update it deliberately; this repository does the same for third-party
  actions and lets Dependabot rewrite the SHA together with a version comment.

## Hotfix

1. Branch from `main`, fix, and open a pull request titled `fix: ...`.
2. Merge it. The release pull request updates itself to the next patch version.
3. Merge the release pull request. `v1` moves to the fix for every caller that follows it. Dependabot
   offers the fix to each consumer that holds an exact tag and has it enabled.

If `main` has unreleased work that must not ship yet, hold the release PR unmerged only if the
other changes are already acceptable to ship, because it contains everything on `main`. While `main`
carries a new major, a 1.x fix is released from the maintenance branch instead: see
[Maintaining 1.x on release/v1](#maintaining-1x-on-releasev1).

## Pre-releases of a new major

A new major version ships first as betas from `main`, until its new defaults are measured. Wachiman 2.0
does this: `v2.0.0-beta.1`, `v2.0.0-beta.2` and so on, then the stable `2.0.0`.

**How a beta is cut.** `release-please-config.json` has, for the package, `"versioning": "prerelease"`,
`"prerelease": true` and `"prerelease-type": "beta"`. Release-please then proposes
`chore: release 2.0.0-beta.N` as usual, and merging it tags `v2.0.0-beta.N`, marks the GitHub Release as a
pre-release (a release with a pre-release version is flagged when `prerelease` is true), and runs the
same `verify-tests`, `verify` and `publish` jobs as for a stable release.

- **The first beta needed `"release-as": "2.0.0-beta.1"`, and it is removed.** From `1.26.0` the prerelease
  strategy computes `2.0.0-beta` with no number; the number appears only on the next bump, so `release-as`
  forced the exact first version. `v2.0.0-beta.1` is tagged and the option is gone, because it applies to every
  release pull request: left in, release-please would keep proposing `2.0.0-beta.1` again. The next `feat`,
  `fix` or breaking commit gives `beta.2`, then `beta.3`.
- **What a consumer pins.** An exact tag: `review.yml@v2.0.0-beta.N`. The reusable workflow checks the
  engine out at `job.workflow_sha`, so that pin runs the beta engine. There is no floating `v2` tag
  during the betas, and `@v1` never moves to a beta. The pins in `docs/install.md`,
  `docs/upgrading.md` and `docs/cli.md` are not in `extra-files` while the config is a pre-release
  config, so a beta pull request does not rewrite them (`test/version-pins.test.ts` fails if one is
  listed). The docs name a beta only as the placeholder `@v2.0.0-beta.N`.
- **The CLI.** `publish` uses `npm publish --tag next` for a version with a hyphen, so `latest` stays on
  1.x and `npm install -g wachiman@next` is the beta.
- **The floating tag does not move.** The alias step skips a tag that contains `-`, as it did for
  `v1.0.0-rc.1` and `v1.0.0-rc.2`.
- **New callers stay on 1.x.** `DEFAULT_WORKFLOW_REF` and the caller template stay on `v1` through
  every beta; the test accepts the previous major for a pre-release version and the package major for
  a stable one.

**Going stable (`2.0.0`).** In one pull request:

1. In `release-please-config.json` remove `"versioning"`, `"prerelease"` and `"prerelease-type"`, add
   `"release-as": "2.0.0"` (the stable version must not depend on which commits are left since the last
   beta), and add back the three `extra-files` entries (`docs/install.md`, `docs/upgrading.md`,
   `docs/cli.md`, each `{ "type": "generic", "path": ... }`). The markers are still in those files.
   Remove the `release-as` again in the first pull request after `v2.0.0` is tagged, for the reason above.
2. Merge it and read the release pull request that release-please opens: `chore: release 2.0.0`. In
   that release pull request, and nowhere before it, make the two edits: `DEFAULT_WORKFLOW_REF = "v2"` in
   `src/init/options.ts` and `@v1` to `@v2` in `templates/wachiman-review-caller.yml`. Update
   the render test that names the template pin with them.
3. Merge it. The alias step creates the floating `v2` tag. On `release/v1`, change the `tag=latest`
   line of the `publish` job to `release-v1` in a pull request there, before the next 1.x patch, so a 1.x
   release does not take `latest` back from 2.0.0 (npm refuses `v1` as a tag name, since it is a valid
   semver range). The CHANGELOG section of `2.0.0` covers only the
   commits since the last beta; the beta sections above it carry the rest.

## Maintaining 1.x on release/v1

While `main` carries 2.0, the 1.x line lives on the branch `release/v1`, cut from the tag `v1.26.0`.

- A fix lands on `main` first, then is cherry-picked into `release/v1` in a pull request that targets
  `release/v1` (a normal base branch, not a stack), with the same `fix:` or `feat:` title, so the
  1.x CHANGELOG describes it. A fix that only 1.x needs goes straight to `release/v1`.
- Release-please runs on pushes to `release/v1` with `target-branch` set to that branch. The copy of
  `release-please.yml` on the branch is the one that runs for those pushes. It opens
  `chore: release 1.x.y` against `release/v1`, which publishes to npm as `latest`, and moves the floating
  `v1` tag. As of 2026-12-27 that copy still moves `v1` in its `release-please` job, before
  verification and publication; the `promote-alias` job has to be ported to it.
- Its copy of the workflow uses its own concurrency group (`release-please-release-v1`), so a push to
  `main` cannot replace a 1.x release cut that is waiting.
- CI (`ci.yml`) runs for pull requests into `release/v1` (it has no branch filter) and for pushes to it.
- The ruleset `main: changes only through pull requests` covers `refs/heads/release/v1` too (see
  [Tag protection](#tag-protection-and-its-limits)): the branch runs the release secrets and
  `npm publish`. If the `production` or `npm` environment gets a deployment branch policy, it must
  allow `release/v1`.
- The `main` branch keeps its own `package.json` version (a beta of 2.0). The 1.x version lives on
  `release/v1` and in its tags; do not copy a 1.x version bump into `main`.
- A 1.x pull request never edits the beta configuration, and a beta pull request never edits `release/v1`.

## Before merging a release pull request

1. Confirm the release is backward compatible; if not, it is `2.0.0`.
2. Check that the caller template in `templates/` still matches the workflow's inputs.
3. Check that the marked pins in `templates/wachiman-review-caller.yml` and in the install docs
   name the release you are about to cut: release-please rewrites them in the release pull request.
4. Check that the defaults in `src/config.ts` and the reusable workflow's inputs still agree (the
   workflow passes its inputs, so the workflow defaults are the ones consumers get, except the batch
   limits and the turn cap, where `0` leaves the choice to the engine), and
   that the docs that quote them ([configuration](configuration.md), [costs](costs.md)) still
   match.
5. Read the release notes against the list in "What release notes show" above: anything that
   changes trust, spend, permissions or defaults must be visible to a consumer.
6. If the release changes the pinned Claude Code version (`claude_code_version`) or its checksum
   (`claude_code_sha256`), re-run the opt-in isolation harness against that binary
   (`test/provider-isolation.test.ts`, described in
   [the Claude Code provider](providers/claude-code.md)) and keep the version and hash together.
7. Check that CI is green on the release pull request. The release pull request of the stable first
   release of a new major makes two edits, `DEFAULT_WORKFLOW_REF` and the template's `uses:` line
   (see [Pre-releases of a new major](#pre-releases-of-a-new-major)); a beta release pull request makes
   neither.

## Consumer upgrades

What a consumer does with a new release is in [upgrading](upgrading.md); undoing one is editing
the pin to the previous exact tag (from `@v1`, that holds the version until a fix reaches `v1`).
