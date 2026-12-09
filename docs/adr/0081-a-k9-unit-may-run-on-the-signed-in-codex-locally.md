# ADR 0081: A K9 unit may run on the signed-in Codex, locally

- **Status:** proposed on 2026-12-06 (renumbered and rebased on 2026-12-09 onto version 2). Implemented behind `WACHIMAN_K9_PROVIDERS` in `src/config.ts`,
  `src/engine.ts` (`reviewBatch`, `settleK9Calls`) and `src/local.ts` (`openK9Providers`). Off by
  default. Experimental: the decision gate below decides whether it stays.
- **Date:** 2026-12-06
- **Relates to:** [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  (opt-in, off by default), [ADR 0068](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
  (K9 units and their admission), [ADR 0080](0080-version-2-ships-as-a-beta-that-turns-the-new-review-capabilities-on-by-default-and-limits-spend-by-day.md)
  (version 2: `detective` is retired, the K9 units run when `WACHIMAN_LENSES` selects them, and the signed-in Codex needs no switch), [ADR 0070](0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md)
  (sources: the engine stamps the call, provider and model), [ADR 0073](0073-the-local-review-may-run-on-the-signed-in-codex-behind-an-experimental-switch.md)
  (the signed-in Codex).

## Context

A review that selects the K9 units with `WACHIMAN_LENSES` runs a review call and up to three K9
units per batch, all on the primary provider. On one 13-bug benchmark catalogue, the detective mode
of version 1 on Sonnet and on Opus each found defects the other missed, so one model misses what
another finds. Mixing a second model family in the same review
is the hypothesis to test.

Codex is a candidate second family, and it has a property the review call lacks: a K9 unit's
output has no free-form `contracts` section, so a defect the model sees must go into `findings`.
The costs are real. A Codex subscription has narrower quotas than the primary's, so a Codex call
can fail mid-review, and a Codex call has no per-call spend cap (ADR 0073), so only time bounds it.

## Decision

1. **The operator names the units.** `WACHIMAN_K9_PROVIDERS` takes `unit=provider:model` pairs,
   for example `outside=codex:gpt-6.1-sol`. A unit not named runs on the primary, as before. Only
   `codex` is accepted as the other provider.
2. **Local only.** `loadConfig` refuses the variable with a usage error (exit 2) from any caller
   other than `wachiman local`, so a CI run stays on one provider and one key
   ([SECURITY.md](../../SECURITY.md)). `ask` and `memory seed` do not open it either. A Codex unit
   needs no switch of its own: the signed-in Codex has needed none since version 2 (ADR 0080), and
   its sign-in is lent under the same rules as ADR 0073.
3. **A time limit for Codex units.** A Codex unit's call is capped at 300 seconds, or a lower
   `WACHIMAN_CALL_TIMEOUT_S` the operator set.
4. **A failed Codex call falls back once.** When a Codex unit's call throws, returns an error (for
   example a quota), or returns no structured output (the adapter marks that as an error result),
   the same unit runs once more on the primary, and the log says so. Its cost counts.
5. **Sources name what ran.** Each K9 finding's `sources` entry carries the provider and model of
   the adapter whose answer it came from (ADR 0070), so a finding from the fallback is stamped with
   the primary.

## Alternatives rejected

- **Run the whole review on both families and merge.** It doubles the cost of every batch and adds
  duplicate noise that the deduplication has to reconcile.
- **Make the Codex provider the primary.** That already exists (`WACHIMAN_PROVIDER=codex`, ADR 0073)
  and loses the primary's review call, which the experiment does not change.
- **Allow it in CI.** It would send a second provider's key path into a consumer's Actions job,
  which breaks the one-key promise in [SECURITY.md](../../SECURITY.md).
- **Allow a Claude unit on another model.** It would need the account wiring of the primary, which
  a K9 unit does not have. Not needed for the hypothesis.

## Consequences

- The code of each Codex unit's prompt goes to OpenAI through the developer's ChatGPT account, not
  Anthropic. The stderr line `k9 providers: ...` names each unit's provider before any call.
- Every Codex unit is one more call, with no spend cap of its own. Its cost is the adapter's price
  estimate on a ChatGPT sign-in, as ADR 0073 describes.
- A quota failure costs the failed Codex call and one primary call, so a quota-limited run is more
  expensive than a clean one, not cheaper.
- Parallel calls still share one Codex refresh token (ADR 0073).
- Error classification in the Codex adapter is not part of this decision: the fallback acts on any
  error result, so the cause shows only in the log text.

## Non-goals

- Making it the default, or allowing it in GitHub mode or CI.
- Claude units on another model or account, or more than one secondary provider.
- Choosing units or providers by measurement at run time.

## Decision gate

The variable stays only if a measured comparison shows that a Codex unit adds at least one important
defect that the primary alone misses in two runs, with at most one extra false positive. Otherwise
remove the variable and this ADR is superseded.

## Reopen if

- The decision gate fails.
- Codex changes how it refreshes its sign-in, or the sign-in rules of ADR 0073 change.
- A consumer asks for it in CI. That needs its own ADR about keys before any code.
