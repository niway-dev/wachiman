# ADR 0072: A third-party scoring service receives code only with the consumer's own key

- **Status:** accepted 2026-12-04 by the owner, including sending excerpts of this repository's own reviews to TypeSafe. Implemented by the ranker layers stacked on this design; not on `main` until they merge. Design: [Jev finding ranker](../specs/2026-12-04-jev-finding-ranker-design.md).
  Tracker: [NIW2-951](https://linear.app/niway/issue/NIW2-951). Applies
  [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) and
  [ADR 0049](0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md), with two named
  exceptions to ADR 0064: decision 3 here makes local reviews ignore the setting that ADR 0064 decision 3
  reads from the merge-base, and the design adds a workflow input, an environment variable and a CLI
  flag where ADR 0064 decision 2 keeps the existing ones as they are. Both exist because this setting
  sends code off the machine. Meets the provider
  conditions of [ADR 0001](0001-distribution-and-trust.md) decision 7 (own structured output and own cost
  accounting; no tools, so no sandbox is needed).
- **Date:** 2026-12-04

## Context

The ranker of [ADR 0071](0071-an-optional-ranker-orders-consider-findings-and-collapses-the-likely-minor-ones.md)
sends each Consider finding and 61 lines of the cited file to TypeSafe's API. Until now, the only
services that received a consumer's code were the review model providers, reached with the consumer's
own credentials (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`). TypeSafe's data retention and
training policy was not found in its public docs on 2026-12-04.

There were two ways to pay for Jev: the consumer's own TypeSafe key, or a key held by the tool's
maintainers behind a hosted proxy. The price is not the issue, at about $0.0004 per pull request.
The issue is who receives the code and on whose terms.

## Decision

1. The engine calls a third-party scoring service only with a key the consumer supplies
   (`TYPESAFE_API_KEY`, a workflow secret or an environment variable). Without the key, the ranker does
   not run.
2. The ranker is off by default. In CI it turns on through the workflow input, the environment, or the
   `ranker` setting in `.wachiman.yml` read at the base commit, so a pull request's edit to that file
   cannot turn it on. The input and the secret come from the caller workflow; the reusable workflows pass no endpoint, so CI uses the default URL. A pull
   request that edits its caller can change them, which is the trust
   [ADR 0001](0001-distribution-and-trust.md) (Residual risk) already accepts for the Anthropic key.
3. A local review ranks only with an explicit `--ranker jev` or `WACHIMAN_RANKER=jev`, and ignores
   `ranker` in `.wachiman.yml`. A key in the environment, or a committed setting, is not enough, because
   local reviews often run on code that must not leave the machine.
4. The state sent holds only the finding and the lines around its location: no diff, no other files and
   no repository name. The lines are read from the git object at the reviewed commit (the index for a
   local `--working-tree staged` review; for `--working-tree all`, only a regular file inside the
   repository that git tracks, never a symlink or an untracked or ignored file). A path outside
   the repository sends the finding alone. The key is never logged or written to the result.
5. The endpoint is configurable through the environment only (`WACHIMAN_RANKER_URL`), never through
   `.wachiman.yml`. Any service that answers TypeSafe's request and response shape can stand in for
   it. The URL must be `https`; plain `http` is accepted only on loopback (`localhost`, `127.0.0.1`, `[::1]`), for tests,
   the loopback rule the ledger read and telemetry follow. A URL with a user name or password, or any other URL, makes no call, and a redirect is refused, because the key and the code would travel in
   clear text.
6. `SECURITY.md` and `docs/on-your-machine.md` name the service, what is sent, the URL override, the
   local opt-in, and what is known and unknown about its retention.

## Alternatives rejected

- **A key held by the maintainers, behind a hosted proxy.** Every consumer's code would pass through a
  service the consumer did not choose. It needs abuse limits and its own privacy terms, and it is a
  hosted service, which the public engine does not contain. The configurable endpoint (decision 5)
  leaves this open as a separate decision without changing the engine; using it from the reusable workflows would add a workflow input, decided then.
- **On whenever a key is present.** A developer with a key in their shell would send employer code from
  a local review without deciding to.
- **Send the whole diff for better context.** It sends far more code, for a gain nobody measured. The
  benchmark's evidence uses 61 lines.

## Consequences

- Few consumers have a TypeSafe key, so adoption starts small.
- The workflows accept a third optional secret. The caller templates document it.
- The consumer's TypeSafe account bears the Jev cost. Wachiman counts it in the cost line and the ledger
  like any other call.

## Non-goals

- Deciding whether a hosted ranker should exist, or who would run it.
- Vetting TypeSafe's legal terms for the consumer.

## Reopen when

- TypeSafe publishes a retention or training policy that conflicts with decision 4's assumption that
  sending 61 lines is acceptable for an opted-in consumer; or
- a hosted endpoint is offered and consumers ask for it in place of their own key.
