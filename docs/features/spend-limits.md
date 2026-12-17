---
title: Spend limits
description: What stops Wachiman from overspending in Actions, chiefly the per-pull-request ceiling on automatic runs; the room gate and the daily and weekly limit have their own pages.
lastVerified: 2026-12-12
paths:
  - src/engine.ts
  - src/config.ts
  - src/cli.ts
  - src/local.ts
---

## What it does

Two limits stop Wachiman from overspending in GitHub Actions. The first is a ceiling per pull request:
automatic runs on one pull request together may spend `auto_budget_usd` ($20 by default), counted from
the engine's own signed footers. The second is an optional daily and weekly dollar limit across an
account's repositories, kept by a spend ledger the engine asks before each run. The operator's review
is outside the ceiling but inside the ledger limit. The ledger, its account model and its decisions are in
[spend ledger](spend-ledger.md); the [room gate](room-gate.md), which prices a review before it starts
and skips one the run cannot pay for, has its own page. The user rules are in
[costs.md](../costs.md#the-spend-limit), the keys in [configuration.md](../configuration.md), and the wire
contract in [ledger-api.md](../ledger-api.md); this page keeps the rules behind them.

## How it works

1. Before any model call, `ceilingRoom` sums what the pull request's automatic runs already spent.
   Only the cost lines of footers posted by `github-actions[bot]` count (`automaticSpend`).
2. A run gets at most the ceiling's room left. When less than the smallest batch ($0.05,
   `MIN_BATCH_USD`) is left, the engine posts one "Automatic reviews paused" notice, which names the
   operator's command, and starts no call. The ceiling is read before the room gate.
3. Thread runs take the same ceiling check, except the operator's `/wachiman review`, which is outside
   it (`isAutomatic` is false for the `comment` trigger). The operator's question answer reserves from the
   ledger but has no ceiling check; other askers are held to `ask_ceiling_usd` ([ask](ask.md)).
4. With `ledger_url` set, the run is also capped by the ledger's grant ([spend ledger](spend-ledger.md)).
5. The [room gate](room-gate.md) then compares the review's estimate with what is left of the run's
   budget, the ceiling and the grant, and skips a review that does not fit.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `auto_budget_usd` | `20` | Workflow input or env var; not read from `.wachiman.yml`. Automatic runs on one pull request, summed from signed automatic footers | The ceiling applies and a run gets at most what is left; at the ceiling, automatic runs stop with one notice. `/wachiman review` is not limited | Never; it is a safety fuse |
| `max_daily_runs` | `20`; `0` is unlimited | Workflow input. One repository, automatic runs only, per UTC day | The run that would exceed it posts one "Daily run limit reached" notice per pull request and day and starts no call; `/wachiman review` and `--force` bypass it | When the count proves wrong (see Decisions) |
| `WACHIMAN_LOCAL_DAILY_BUDGET_USD` | unset | `wachiman local` only, per UTC day, read from the [usage log](usage-log.md) | Exit 3 with nothing run once today's spend reaches it; an unreadable log warns and reviews anyway | Not planned |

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
- **Automatic runs are limited by a daily count, not by a per-run guess.** `max_daily_runs` counts the
  pull request runs this workflow started since 00:00 UTC through the GitHub API with the job's own token
  (`dailyRunsReached`, `src/engine.ts`), excluding the current run and runs whose conclusion is `skipped`,
  `cancelled`, or `stale` so drafts, filtered branches, and cancelled runs do not consume the quota. The
  reusable workflow checks the limit (`wachiman check-daily-limit`) before the push debounce wait and tool
  installs, and the engine checks again before any model call. The notice names the configured
  `max_daily_runs` cap rather than the raw workflow-run count (so runs stopped after the limit do not show
  a rising number) and carries a `wachi:daily-runs:<date>` marker so it is posted once per pull request
  and day. It needs `actions: read`, which the caller templates grant. It fails open: a failed read posts
  one warning and the review runs. *Rejected:* counting in the hosted ledger (a service call per run,
  while GitHub already knows the count and it is the consumer's own data); querying per-run job details
  (N API calls per run would risk `GITHUB_TOKEN` rate limits on busy repositories); failing closed (a
  GitHub outage would stop every review). *Reopen when:* runs stopped after the limit or skipped by
  `skip_branch_prefixes` meaningfully skew quota recovery after raising `max_daily_runs` mid-day.
- **The per-run budgets are fuses, and the cost model is "measure everything".** Since v2 `budget_usd` is
  10, `auto_budget_usd` 20 and `batch_budget_usd` 1.5, so a runaway is bounded and a normal pull request is
  never skipped for cost; a team controls spend with the daily limits and sees it in the usage log and the
  footer's cost by phase. The estimates in `src/estimate.ts` stayed as they were: no measurement separates
  light batches from code batches, so a new one would be a guess. A repository that upgrades pays more
  per review, since the context graph and the verifier add calls. *Rejected:* per-run gates as the main
  control (a guess is less useful than a measurement and a limit by day). *Reopen when:* the usage log
  shows a median review cost on `@v2` a typical consumer cannot afford; tune the capability that adds the
  most cost per catch first. [Record](../research/2026-12-12-spend-limits-record.md#version-2-daily-limits-and-fuses).

## Gotchas

- Cancelled and throwing runs count in opposite directions on purpose. The footer ceiling misses them
  (`automaticSpend`, `src/engine.ts`); the ledger keeps a reservation counted until a later attempt settles it
  ([spend ledger](spend-ledger.md#gotchas)).
- `max_daily_runs` is a count of automatic runs, not dollars, and it has its own notice
  ([costs.md](../costs.md#the-daily-run-limit)).
- Formatting commits are reviewed at full price; routing files changed only by commits listed in
  `.git-blame-ignore-revs` to a cheaper model is designed, not built (open pull request 299;
  [record](../research/2026-12-12-spend-limits-record.md#designed-not-built-format-routing-by-git-blame-ignore-revs)).
