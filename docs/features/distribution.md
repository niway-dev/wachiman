---
title: Distribution
description: How a repository gets Wachiman reviews: the reusable workflow pinned by a ref (the floating major tag by default), the release and tag process, and what a rename does to callers. The npm package has its own page.
lastVerified: 2026-12-12
paths:
  - .github/workflows/review.yml
  - .github/workflows/release-please.yml
  - release-please-config.json
  - src/init
  - src/upgrade
  - templates/wachiman-review-caller.yml
---

## What it does

Wachiman reaches a repository in two ways. The main one is a caller workflow that calls the reusable
`review.yml` in this repository, so the engine runs in the consumer's own GitHub Actions with the consumer's
key. The other is [the npm package](npm-package.md), which installs the CLI for local reviews and brings
its own Bun. Setup is in [install.md](../install.md) and the release steps are in
[releasing.md](../releasing.md). This page keeps the rules behind them.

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
5. `wachiman upgrade` rewrites only exact release tags older than its target (`src/upgrade/pin.ts`). A major
   tag, a commit SHA or a branch is reported and left alone; `doctor` treats `@v1` as current. A breaking
   change ships as `v2`, and a `@v1` caller adopts it by editing its `uses:` line.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `wachiman init --version <ref>` | Unset: the caller gets `@v1` | Beats the bundled default for that init only. Accepts `vN`, `vX.Y.Z` or a 40-character SHA | The caller holds that ref; `upgrade` moves an older exact tag forward | Not planned; it is the way to hold one version |

## Contracts

- **Only the ref selects the version:** a consumer's reviews depend on the `@ref` in its caller and on nothing
  else. Severity rules and prompts live in `src/engine.ts` and ship with the engine; the caller has no input
  for them. A release does not change an exact tag or a SHA that a caller holds.
- **Exact tags stay put:** release automation never moves a `vX.Y.Z` tag, and the ruleset blocks it for
  everyone but repository admins. Only the major alias moves, and only for stable releases.
- **The repository and workflow paths are permanent:** callers name `niway-dev/wachiman` and
  `.github/workflows/review.yml` in `uses:`, and GitHub does not redirect `uses:` after a rename (the call
  fails with `repository not found`); web URLs and git operations are redirected.
- **Out of scope:** fork or untrusted pull requests; a hosted review service, queue or Marketplace listing (the
  optional [spend ledger](spend-ledger.md) is the one hosted piece and never sees the key or the review); policy
  from external URLs, executable extensions or outside a pull request; a blocking review.

## Decisions

- **A reusable workflow is the GitHub integration, not a composite action.** The caller owns the triggers, the
  secrets and the `permissions` ceiling. The engine runs in its own job, checked out from this repository and
  never from the reviewed head. Copying the files stays supported. *Rejected:* a composite action, which runs
  as steps inside the caller's job with its permissions and workspace and adds a second distribution surface;
  copying the kit as the main integration, acceptable for two repositories but a fix then needs a pull request
  in each one. *Reopen when:* a real need appears that the reusable workflow cannot meet.
  Evidence: [record](../research/2026-12-11-distribution-record.md#copying-the-kit).
- **The caller follows the floating major tag by default.** A fix reaches every caller without a pull request
  per release; the maintainer's own callers moved to `@v1` first. *Rejected:* an exact tag as the default,
  which made installs drift from the maintainer's own callers and left each security fix waiting for a pull
  request; a flag or prompt that asks every installer to choose (friction, and most installers cannot judge
  the trade-off then; the caller file states the default and how to hold a version). *Reopen when:* a release
  on the major tag breaks or misuses consumers, or a consumer's credentials are exposed through a moved
  `v1`; then make an exact tag the default again. Evidence: [record](../research/2026-12-11-distribution-record.md#the-floating-major-tag).
- **The caller holds the triggers, so it subscribes once to every event Wachiman can use.** A reusable
  workflow cannot declare triggers: `on:` lives only in the caller, so a new event is a manual edit in every
  consumer and a release bump alone does not turn it on. The reusable workflow decides per event through
  inputs and defaults (`review_on_push`), and the templates ship every event on; the price is a runner start
  for an event Wachiman ignores, with no model call. *Rejected:* a GitHub App and worker that receives
  webhooks and dispatches the consumer's workflow (it moves trigger policy into Wachiman but makes it an
  operated service holding an App private key). *Reopen when:* consumers' trigger edits become the main
  friction. Evidence: [record](../research/2026-12-11-distribution-record.md#why-the-triggers-live-in-the-caller).
- **The default ref is a literal checked by a test, not the CLI version.** A pre-release build would otherwise
  name a major tag that has no stable release yet. *Rejected:* deriving the ref from the CLI version at run
  time. *Reopen when:* the literal cannot be kept in step at a major bump.
- **The workflow path is not renamed with the product.** `review.yml` keeps its name although the public name
  is Wachiman, because callers pin it and GitHub would not redirect it; a person never reads the path in a run.
  *Rejected:* renaming the path; a new repository with the old one archived (splits issues, releases and
  history). *Reopen when:* a major release already requires every caller to edit `uses:`.
  Evidence: [record](../research/2026-12-11-distribution-record.md#renames-and-uses-references).
- **The review policy ships with the engine.** Prompts and severity rules change only through a release; a
  policy change never rides a tag move ([releasing.md](../releasing.md)). Whether a separately versioned policy
  is abandoned or deferred is open: [status unclear](../research/2026-12-11-distribution-record.md#status-unclear-owner-to-confirm).
  *Rejected:* a policy fetched from a URL at run time. *Reopen when:* a consumer needs to hold a policy apart
  from the engine version.
- **Version 2 ships first as beta pre-releases from `main`, until it is measured.** Its new defaults
  are built and tested, but their cost and catch rate on real pull requests are not measured.
  `v2.0.0-beta.N` goes out as a GitHub pre-release and to npm under `next`; 1.x continues on `release/v1`
  and keeps `latest` and the floating `v1`. A beta moves no floating tag, keeps `DEFAULT_WORKFLOW_REF` and
  the caller template on `v1`, and leaves the install docs alone ([procedure](../releasing.md#pre-releases-of-a-new-major)).
  The stable 2.0.0 release pull request makes exactly two edits: `DEFAULT_WORKFLOW_REF = "v2"` in
  `src/init/options.ts` and `@v1` to `@v2` in the caller template; the version pin tests tie both to the
  package major, and [upgrading.md](../upgrading.md) lists them. *Rejected:* a stable 2.0.0 at once
  (unmeasured defaults on every `@v2` caller); flipping the defaults inside 1.x (changes cost and comments
  for every `@v1` caller unasked). *Reopen when:* the betas measure well enough for 2.0.0, or badly enough to
  change the defaults. [Record](../research/2026-12-11-distribution-record.md#version-2-as-a-beta).

## Gotchas

- A beta tester pins an exact `v2.0.0-beta.N`, and defaults may change between betas; `@v1`, `wachiman init`
  and `npm install wachiman` move nobody to 2.0. A 1.x caller moved to `@v2` unedited fails: the removed
  `size_gate_usd` input is invalid, and a missing `actions: read` fails at startup, because a called workflow
  cannot hold a permission its caller lacks.
- An exact tag is not immutable against a repository admin, who can bypass the ruleset (see
  [releasing.md](../releasing.md)). A commit SHA is the stronger pin.
- If a new repository is ever created under an earlier name of this project (such as
  `niway-dev/agent-review`), GitHub's web and git redirects to `niway-dev/wachiman` stop.
- Renaming a caller file must be a `git mv`: a second caller beside the old one answers every pull request,
  and the repository pays twice.
