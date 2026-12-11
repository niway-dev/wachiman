# Distribution: the record behind the decisions

This page keeps the evidence and the longer reasoning behind the decisions in
[distribution](../features/distribution.md): how a caller pins Wachiman, why the reusable workflow and
its path stay fixed, and a design that was never built. The feature doc holds the current rules.

## The floating major tag

**The risk it accepts.** With `@v1`, a consumer consents once and then runs every later release unseen.
A compromise of the maintainer's release token (the shape of the `tj-actions/changed-files` incident of
March 2025) would reach every consumer in one tag move. With an exact tag, each release is a pull request
the consumer reads, and a bad release is rolled back by the consumer alone by editing the tag back to the
previous release. The maintainer applies the same rule to this repository's own dependencies (SHA pins
updated by Dependabot).

**Why it is the default anyway.** From 2026-10-26 an exact release tag was the recommended pin. The
maintainer then moved Wachiman's own review to `@v1` in
[PR #283](https://github.com/niway-dev/wachiman/pull/283), so that each stable 1.x release, security
fixes included, reaches the repository without a pull request per release. After that, the install
guide, `wachiman init` and the caller template still told everyone else to pin an exact tag, so installs
drifted from the maintainer's own callers and missed fixes. A caller now follows `@v1` by default;
pinning an exact tag (`@v1.22.2`) or a full commit SHA is the opt-in to hold one version (the
owner's decision of 2026-12-02).
[Issue #8](https://github.com/niway-dev/wachiman/issues/8) keeps tracking the floating-tag risk.

**Rejected: a flag or a prompt that asks every installer to choose.** It adds friction to the install,
and most installers cannot judge the trade-off at that point. The default is stated in the caller file
instead, with the way to hold a version.

**Reopen when** a release that reached `v1` breaks or misuses consumers (a regression that ships to
every `@v1` caller, or a release that exceeded its permissions): make an exact tag the default again. Or
when a consumer's credentials are exposed through a moved or compromised `v1` tag.

## Copying the kit

The tool began as a kit that was copied by hand into each repository that wanted reviews. Copies drift,
and every fix has to be applied once per repository. Keeping the copy as the main integration was
rejected: acceptable for two repositories, but fixes would need a pull request in each one. Copying the
files stays supported ([setup-copy.md](../setup-copy.md)).

## Renames and `uses:` references

GitHub's page on [renaming a repository](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)
says: "GitHub will not redirect calls to an action hosted by a renamed repository. Any workflow that uses
that action will fail with the error `repository not found`." Web URLs and git operations are
redirected. (Checked 2026-12-11.)

Consequences for Wachiman:

- When the project was renamed (`agent-review`, then `niway-dev/wachi-reviewer`, then
  `niway-dev/wachiman`), every caller had to change the repository part of its `uses:` line; its tag
  stayed as it was.
- If a new repository is ever created under an earlier name (for example `niway-dev/agent-review`),
  GitHub's web and git redirects to the renamed repository stop.
- The reusable workflow path (`.github/workflows/review.yml`) was not renamed when the public name
  became Wachiman. Callers pin it in `uses:`, and GitHub does not redirect it. The path is not something
  a person reads in a run.
- Creating a new repository and archiving the old one keeps old callers working, but splits issues,
  releases and history across two repositories. With two consumers, both the owner's, editing two
  `uses:` lines was cheaper.

## Why the triggers live in the caller

**The cost of having no server.** A reusable workflow cannot declare triggers: `on:` lives only in the
consumer's caller file. Every new event (`synchronize` for push reviews, `pull_request_review_comment` for
thread replies) is therefore a manual edit in every consumer repository, and a release bump alone does not
turn it on. kaipu-record needed its own change for push reviews (niway-dev/kaipu-record#477) and another
for thread replies.

**How Pullfrog avoids it.** Pullfrog's workflow in kaipu-record listens only to `workflow_dispatch`. Its
GitHub App receives the repository's webhooks on Pullfrog's server, which decides what to do and dispatches
the workflow through the API with a prompt; every Pullfrog run on kaipu-record#475 has
`event=workflow_dispatch` and a title such as "Review new commits on #475". Changing when Pullfrog reviews
is a change on its server, invisible to the repository.

**Accepted.** Wachiman keeps the caller model (no hosted review service). To keep later changes inside
Wachiman, the caller subscribes once to every event Wachiman can use, and the reusable workflow decides per
event through inputs and defaults, as `review_on_push` does. The price is a runner start for events
Wachiman ignores: seconds of Actions, no model call.

**The installer ships them on.** Reviewing every push is the expected behaviour, so both caller templates
(`templates/wachiman-review-caller.yml`, `templates/caller-workflow.yml`) list `synchronize` and
`pull_request_review_comment: created` by default. Opting out
is an input (`review_on_push: false`) or removing the event from the caller, never the default.

**If a GitHub App is built.** A small worker (for example a serverless function behind a GitHub App) would
receive the webhooks, apply the same rules (operator gate, reviewed-head gate, ceiling) and start the
consumer's workflow with `workflow_dispatch`, keeping the model call and the key in the consumer's Actions
as today. That moves trigger policy into Wachiman, and it also makes Wachiman an operated service holding an
App private key, which reopens the no-hosted-service rule. Not designed; this is the place to start if
consumers' trigger edits become the main friction.

## Version 2 as a beta

Proposed on 2026-12-06, accepted by the owner on 2026-12-09, and amended the same day to add the beta
rollout. Tracking issue: [niway-dev/wachiman#423](https://github.com/niway-dev/wachiman/issues/423).
The defaults version 2 turns on are in the [repository settings record](2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off);
this section keeps the release side.

Why a beta: the capabilities version 2 turns on are built and tested, but their cost and catch rate on
real pull requests have not been measured, so the release is not called proven. A beta lets testers pin
an exact tag while `@v1` and `latest` stay untouched. The stable `2.0.0` follows when the measurement
supports it. As of 2026-12-12 `package.json` is `2.0.0-beta.2`, and the tags `v2.0.0-beta.1` and
`v2.0.0-beta.2` exist.

Why the caller must edit its pin: version 2 removes `size_gate_usd` (input and `WACHIMAN_SIZE_GATE_USD` variable), the
`CLAUDE_REVIEW_*` variables and `WACHIMAN_REASONING_EFFORT`. A 1.x caller that still passes the
`size_gate_usd` input fails with "invalid input" on `@v2`, which is the point: the caller edit is the
migration step. A removed repository setting or variable that is still present prints one notice and is
ignored (`removedSettingNotices` in `src/config.ts`). Version 2 also needs `actions: read` for the daily
run limit, which the caller templates now grant.

Non-goals at the time: changing `@v1` or the 1.x line; measuring cost per catch of the new default on
production reviews (the data did not exist).

## Status unclear (owner to confirm)

**A review policy versioned separately from the engine.** The original trust design said: "The review
policy is versioned separately from the engine. The engine never picks a policy for the consumer; the
consumer declares which policy and version it uses, and an update is a pull request to the consumer that
shows the difference. An engine release or a floating tag never changes what reviews ask for." It
rejected "one version for engine and policy", because "a bug fix in the engine would silently change what
reviews ask for", and it expected "two release lines (engine, policy) [that] need a changelog each and a
compatibility note". It also rejected "a policy fetched from a URL at run time" (a moving, unreviewed input
to a job that holds the key), which still holds.

What the code shows now: the mechanism was never built. Severity rules and prompts live in
`src/engine.ts` and ship with the engine; the caller has no input for them, and the ref the caller names
selects both. [releasing.md](../releasing.md) keeps a weaker rule: a policy change (what reviews ask for,
default budgets that change cost, trigger or permission changes) never rides a tag move and ships under a
new major version or as a pull request to each consumer. With `@v1` the default, an engine release can
still change the prompts a minor release sends. Whether separate policy versioning is abandoned or only
deferred is not recorded.

Also open: when the stable `2.0.0` ships, and whether any beta has been measured on real pull requests.
No measurement of a beta is recorded in this repository.
