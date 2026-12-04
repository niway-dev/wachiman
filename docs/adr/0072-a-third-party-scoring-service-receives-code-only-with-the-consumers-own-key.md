# ADR 0072: A third-party scoring service receives code only with the consumer's own key

- **Status:** proposed 2026-12-04. Not implemented. Design: [Jev finding ranker](../specs/2026-12-04-jev-finding-ranker-design.md).
  Tracker: [NIW2-951](https://linear.app/niway/issue/NIW2-951). Applies
  [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) and
  [ADR 0049](0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md). Meets the provider
  conditions of [ADR 0001](0001-distribution-and-trust.md) decision 7 (own structured output and own cost
  accounting; no tools, so no sandbox is needed).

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
2. The ranker is off by default. It turns on through the `ranker` setting, read at the base commit,
   so a pull request cannot turn it on for itself.
3. A local review ranks only with an explicit `--ranker jev` or `WACHIMAN_RANKER=jev`. A key that is
   merely present in the environment is not enough, because local reviews often run on code that must
   not leave the machine.
4. The state sent holds only the finding and the lines around its location: no diff, no other files and
   no repository name. The key is never logged or written to the result.
5. The endpoint is configurable (`WACHIMAN_RANKER_URL`). Any service that answers TypeSafe's request and
   response shape can stand in for it.
6. `SECURITY.md` names the service, what is sent, and what is known and unknown about its retention.

## Alternatives rejected

- **A key held by the maintainers, behind a hosted proxy.** Every consumer's code would pass through a
  service the consumer did not choose. It needs abuse limits and its own privacy terms, and it is a
  hosted service, which the public engine does not contain. The configurable endpoint (decision 5)
  leaves this open as a separate decision without changing the engine.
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
