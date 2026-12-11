---
title: Spend limits
description: What stops Wachiman from overspending in Actions, chiefly the per-pull-request ceiling on automatic runs; the daily and weekly limit has its own page.
lastVerified: 2026-12-12
paths:
  - src/engine.ts
  - src/config.ts
  - src/cli.ts
  - src/estimate.ts
---

## What it does

Two limits stop Wachiman from overspending in GitHub Actions. The first is a ceiling per pull request:
automatic runs on one pull request together may spend `auto_budget_usd` ($20 by default), counted from
the engine's own signed footers. The second is an optional daily and weekly dollar limit across an
account's repositories, kept by a spend ledger the engine asks before each run. The operator's review
is outside the ceiling but inside the ledger limit. The ledger, its account model and its decisions are in
[spend ledger](spend-ledger.md). The user rules are in
[costs.md](../costs.md#the-spend-limit), the keys in [configuration.md](../configuration.md), and the wire
contract in [ledger-api.md](../ledger-api.md); this page keeps the rules behind them.

## How it works

1. Before any model call, `ceilingRoom` sums what the pull request's automatic runs already spent.
   Only the cost lines of footers posted by `github-actions[bot]` count (`automaticSpend`).
2. A run gets at most the ceiling's room left. When less than the smallest batch ($0.05) is left, the
   engine posts one notice and starts no call.
3. Thread runs take the same ceiling check, except the operator's `/wachiman review`, which is outside
   it (`isAutomatic` is false for the `comment` trigger). The operator's question answer reserves from the
   ledger but has no ceiling check; other askers are held to `ask_ceiling_usd` ([ask](ask.md)).
4. With `ledger_url` set, the run is also capped by the ledger's grant ([spend ledger](spend-ledger.md)).
5. Before any model call, the room gate estimates the whole review: the files the run would send
   (after exclusions, scope and the binary split; for a push its delta plus carried files) are planned
   with `planBatches` exactly as the review would, times a measured per-batch figure (`PER_BATCH_USD`
   in `src/estimate.ts`, never above `batch_budget_usd`). No model is called. Above the room, Actions
   posts no review, writes no marker and spends nothing; one issue comment (`<!-- wachi:size-gate -->`)
   gives the estimate and is edited in place on later skips. User rules:
   [costs.md](../costs.md#the-room-gate).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `auto_budget_usd` | `20` | Workflow input or env var; not read from `.wachiman.yml`. Automatic runs on one pull request, summed from signed automatic footers | The ceiling applies and a run gets at most what is left; at the ceiling, automatic runs stop with one notice. `/wachiman review` is not limited | Never; it is a safety fuse |

## Contracts

- **Only footers count toward the ceiling:** the footer is the one per-pull-request counter. A cancelled
  run, or one that throws after its calls, posts no footer and counts as zero.

## Decisions

- **Two limits with two scopes.** A ceiling per pull request counts footers in the repository, and a
  daily and weekly limit counts across repositories in the ledger. *Rejected:* a per-run cap only,
  which lets twenty pushes spend twenty caps; and pausing after N reviewed commits, which does not bound
  cost. *Reopen when:* cancelled runs spend more than 20 % of the ceiling on typical pull requests; then
  count spend somewhere a cancelled run can still write. The daily and weekly limit's own decisions are in
  [spend ledger](spend-ledger.md#decisions).
- **The ceiling is summed from signed footers on the pull request.** The ceiling must hold for a
  repository that never configures the optional spend ledger, and the pull request already holds every
  posted footer. *Rejected:* a counter in a server or in a cache (it would be state outside the pull
  request, which the ceiling must not depend on). *Reopen when:* a pull request needs more than one
  ceiling, or a run must count against the ceiling before its footer is posted.
- **The ceiling covers automatic runs; the operator's review is outside it.** An operator who asks for
  a review must be able to continue after a ceiling notice. *Rejected:* a ceiling the operator's
  command obeys too, which leaves the notice with no way forward. *Reopen when:* most ceiling notices
  are followed by an operator review within minutes; the default is then wrong.
- **Price the whole review before spending, and skip what the run cannot finish.** Budgets bound
  what a run spends; nothing bounded what it would need to be complete. On a pull request many times
  the budget, a partial review reads about a tenth of the change, chosen by file names, pays in full
  and reads as "reviewed"; the owner judged that worse than no review with a clear price.
  *Rejected:* keeping the partial review (some value on the riskiest batches, finished over pushes by
  the [incremental review](incremental-review.md), but it spends the whole ceiling on a fraction);
  a cap by changed lines or files (simpler and exact, but a line costs more on Opus, about 1.6 times
  Sonnet per batch, and lockfiles, generated files and binaries drop before batching; owners already
  think in `*_usd`); an unlimited value (`none`, `0`, `-1`: a wrong value in a shared workflow has no
  bound, an explicit number keeps a worst case). *Reopen when:* field runs show the estimate off by
  more than 40% on several pull requests near the gate, the default model or effort changes, or owners
  report skipped pull requests they expected to be reviewed at default settings.
  Evidence: [record](../research/2026-12-12-spend-limits-record.md#why-price-before-reviewing).

## Gotchas

- Cancelled and throwing runs count in opposite directions on purpose. The footer ceiling misses them
  (`automaticSpend`, `src/engine.ts`); the ledger keeps a reservation counted until a later attempt settles it
  ([spend ledger](spend-ledger.md#gotchas)).
- `max_daily_runs` is a count of automatic runs, not dollars, and it has its own notice
  ([costs.md](../costs.md#the-daily-run-limit)).
- The per-batch figures are code constants (`src/estimate.ts`): update them when the default model or
  effort changes. The estimate is a gate, not a quote (about ±40%), so a pull request just above the
  room whose real cost would fit is skipped; the comment gives the step to review it.
- The skip comment is not edited when a later review passes the gate; it stays as the record of the
  skip (`src/engine.ts`, the size-gate comment is only written by a skip).
