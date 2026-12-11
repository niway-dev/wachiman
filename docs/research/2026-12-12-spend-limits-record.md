# Pricing a review before spending: the record

This page keeps the evidence, the first form of the gate and its provenance behind the decision
"Price the whole review before spending" in [spend limits](../features/spend-limits.md). The user
rules (estimate, room, comment, approval) are in [costs.md](../costs.md#the-room-gate).

## Why price before reviewing

The example that prompted the gate was
[pingdotgg/t3code#28845](https://github.com/pingdotgg/t3code/pull/28845): +46,074/−12,632 lines in
606 files. Macroscope refused it before reviewing ("would cost an estimated $35.38, which exceeds
your per-review limit of $15.00").

Wachiman started reviewing it. It spent up to `budget_usd` ($3) on the riskiest batches, listed the
rest as not reviewed, and with partial resume the next pushes would have continued until
`auto_budget_usd` ($6) stopped them. On a pull request this size that is about a tenth of the change,
chosen by a path heuristic, paid in full, and presented as a review. The owner judged that worse than
saying up front that the pull request is too large and what it would cost.

The budgets bound what a run spends; nothing bounded what a run would need to spend to be complete.
Those are two questions and need two settings.

The per-batch figures (mean cost of one batch call at high effort): Sonnet $0.32 (42 batch calls,
single batches $0.20 to $0.58, not tracking line count, so a flat figure per batch is as good as a
per-line one on this data), Opus $0.50 (66 rows), Haiku $0.28 (21 calls). The data comes from a
handful of repositories; another codebase, a lower effort, retries and the verifier move the real
figure. Sources are listed in `src/estimate.ts` and [costs.md](../costs.md#the-estimate).

Consequences accepted at the time: a pull request above the gate costs one runner job of a few
seconds and one comment, no model call, and its author learns why there is no review and what it would
cost. Lowering the error needs more measured runs. The verifier, the PR Confidence claims call and
thread replies are not estimated: they are small and bounded by their own budgets.

## The first form: a fixed dollar gate (replaced)

As accepted on 2026-11-12, the gate was a setting, `size_gate_usd` (then `AGENT_REVIEW_SIZE_GATE_USD`),
default $6, a finite number above 0. The effective gate was never below what the run might spend:
`max(size_gate_usd, budget_usd)` for `/wachiman review` and
`max(size_gate_usd, min(budget_usd, auto_budget_usd))` for an automatic run, because a run that may
pay for the whole estimate should get the whole review. Around it:

- The comment asked for one change: set `budget_usd` to 1.5 times the estimate, rounded up, then
  comment `/wachiman review`; for automatic push reviews also raise `auto_budget_usd`.
  `size_gate_usd` was for an owner who wanted another gate without raising a run budget.
- No unlimited value: every setting was a number, so a typo could not become unbounded spend.
- Between the run budget and the gate nothing changed: the run got a partial review, resumed on the
  next push.
- The gate was checked before the ceiling, so a skip never posted the "Automatic reviews paused"
  notice.
- `wachiman local` printed one warning line when the estimate passed `max(size_gate_usd, budget_usd)`
  and continued.
- An owner who had `budget_usd` above $6 already had the gate at that budget.
- Asking in the pull request before reviewing was rejected: anyone who can comment could approve
  spending the owner's key, and it needed new authority rules.

Why it changed: the
[room-gate decision](../adr/0062-a-review-the-run-cannot-pay-for-in-full-is-skipped-and-the-operator-approves-a-budget-for-one-head.md)
replaced the fixed gate with the room the run may spend, skipped the partial review between budget
and gate, checks the ceiling first, and lets the operator approve a budget for one head with
`--budget N --head` (`src/engine.ts`). `size_gate_usd` was removed in v2.0.0 and is ignored with a
notice (`src/config.ts`); the local warning threshold is now `budget_usd` less the reserves
(`src/local.ts`). The 1.5 margin survives in `approvalBudget` (`src/engine.ts`).

## Provenance

Accepted on 2026-11-12 by the owner, branch `feat/review-cost-gate`. Out of scope at the time: a
monthly or per-repository limit (the daily and weekly ledger now exists, [spend ledger](../features/spend-ledger.md)),
a change to any budget default, editing the skip comment after a later review passes, and refusing or
prompting locally.
