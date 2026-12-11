---
title: Spend limits
description: What stops Wachiman from overspending in Actions, chiefly the per-pull-request ceiling on automatic runs; the daily and weekly limit has its own page.
lastVerified: 2026-12-11
paths:
  - src/engine.ts
  - src/config.ts
  - src/cli.ts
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
   it (`isAutomatic` is false for the `comment` trigger). A question answer reserves from the ledger but
   has no ceiling check.
4. With `ledger_url` set, the run is also capped by the ledger's grant ([spend ledger](spend-ledger.md)).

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

## Gotchas

- Cancelled and throwing runs count in opposite directions on purpose. The footer ceiling misses them
  (`automaticSpend`, `src/engine.ts`); the ledger keeps a reservation counted until a later attempt settles it
  ([spend ledger](spend-ledger.md#gotchas)).
- `max_daily_runs` is a count of automatic runs, not dollars, and it has its own notice
  ([costs.md](../costs.md#the-daily-run-limit)).
