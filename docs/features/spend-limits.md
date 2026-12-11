---
title: Spend limits
description: What stops Wachiman from overspending in Actions, a per-pull-request ceiling on automatic runs and a daily and weekly limit kept by the spend ledger service.
lastVerified: 2026-12-11
paths:
  - src/engine.ts
  - src/ledger.ts
  - src/cost.ts
  - src/config.ts
  - src/cli.ts
---

## What it does

Two limits stop Wachiman from overspending in GitHub Actions. The first is a ceiling per pull request:
automatic runs on one pull request together may spend `auto_budget_usd` ($20 by default), counted from
the engine's own signed footers. The second is an optional daily and weekly dollar limit across an
account's repositories, kept by a spend ledger the engine asks before each run. The operator's review
is outside the ceiling but inside the ledger limit. The user rules are in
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
4. With `ledger_url` set, the engine asks the ledger last, just before its first paid step, so a failed
   GitHub read leaves no reservation (`spendReserve`). Outside Actions it skips the ledger. The job needs
   an OIDC token for the ledger's URL (`requestIdToken`), so `wachiman-platform.yml` grants `id-token: write`.
5. The ledger grants the least of: the run's wanted budget, the repository's own daily and weekly
   numbers, and what is left of the account's daily and weekly limits. The run's budget is capped at
   that grant. A grant below $0.05 makes no model call and settles at $0.00. A day is a UTC calendar
   day and a week runs Monday to Sunday UTC. A run counts in the day and week in which it reserved,
   whenever it settles.
6. A refusal for a limit posts one notice per period per pull request, then the job exits 3 (`fail`)
   or 0 (`notice`) as `limit_mode` says (`src/cli.ts`).
7. After the last call, `spendSettle` sends the spent amount and the per-call numbers. The ledger's
   signed receipt goes into the footer.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `auto_budget_usd` | `20` | Workflow input or env var; not read from `.wachiman.yml`. Automatic runs on one pull request | The ceiling applies and a run gets at most what is left | Permanent setting |
| `ledger_url` | empty | Workflow input; the ledger's base URL, also the OIDC audience. Must be `https://` (`localhost` allowed for tests) | Every Actions run reserves and settles. Empty means no ledger call | Permanent setting |
| `daily_budget_usd`, `weekly_budget_usd` | unset (`0`) | Repository. Can only lower the account's limit | Sent with each reservation; the grant is the least of them | Permanent setting |
| `limit_mode` | `fail` | Repository. Applies to a limit refusal | `fail` exits 3 (red job). `notice` exits 0 after the comment | Permanent setting |
| `limit_bypass` | `false` | Repository, at its own risk | No reservation and no record; the footer says the limit was bypassed | Permanent setting |
| `ledger_unavailable` | `run` | Repository. Applies only when the ledger cannot be reached | `stop` exits 3 before any model call. `run` reviews and records afterwards, uncounted | Permanent setting |

## Contracts

- **Only footers count toward the ceiling:** the footer is the one per-pull-request counter. A cancelled
  run, or one that throws after its calls, posts no footer and counts as zero.
- **The ledger limit is best-effort, not a hard maximum:** a grant is one ledger answer, so two runs
  cannot both receive the same room. A call can still overshoot its own cap, a run the ledger never
  reserved is never refused, and a failed settle keeps the reserved amount counted.
- **An unreachable ledger never blocks by default:** with `ledger_unavailable: run`, the run goes on.
  The ledger records it afterwards if it answers, and the record is not counted against the limit.
- **Configuration failures always stop the run:** a repository the ledger does not know, a rejected
  identity, or a job without an OIDC token exits 3 with no model call, whatever `ledger_unavailable`
  says.
- **Identity comes from GitHub:** the OIDC token names the repository by `repository_id`; neither a
  workflow file nor a body can name another account.
- **Accounts are the only wallet:** tags never limit a run, and the organization limit is not built.
- **`--force` is operator-only:** only a comment trigger sends `forced` (`src/engine.ts`). The ledger
  grants past its limit, and the run settles and is footered like any other, with a forced line.
- **Only numbers leave the runner:** repository and run identity, dollars, and the per-call model,
  turns, token and cost rows. No prompts, diffs, findings or keys ([ledger-api.md](../ledger-api.md)).
- **The receipt is verifiable:** `verifyReceipt` in `src/ledger.ts` checks the ledger's Ed25519
  signature. The model cannot write a receipt into the footer.

## Decisions

- **Two limits with two scopes.** A ceiling per pull request counts footers in the repository, and a
  daily and weekly limit counts across repositories in the ledger. *Rejected:* a per-run cap only,
  which lets twenty pushes spend twenty caps; and pausing after N reviewed commits, which does not bound
  cost. *Reopen when:* cancelled runs spend more than 20 % of the ceiling on typical pull requests; then
  count spend somewhere a cancelled run can still write.
- **The ceiling covers automatic runs; the operator's review is outside it.** An operator who asks for
  a review must be able to continue after a ceiling notice. *Rejected:* a ceiling the operator's
  command obeys too, which leaves the notice with no way forward. *Reopen when:* most ceiling notices
  are followed by an operator review within minutes; the default is then wrong.
- **A daily and weekly limit lives in a ledger service with atomic reservations.** Each account is one
  serialized store, so two runs cannot both see the same balance. *Rejected:* summing footers across
  repositories with a read token, which cannot reserve and misses cancelled runs; a ledger in a private
  repository, which has no atomic reservation; the provider's cost API, which is organization-scoped
  and needs an admin key in each repository. *Reopen when:* a consumer asks for a daily limit with no
  service at all; then a private-repository ledger can become an opt-in, documented as racy.
- **Accounts are the only wallet, and tags only report.** *Rejected:* team or tag limits, because every
  reservation would then coordinate several stores, and a team name in a workflow file can be written
  by anyone. *Reopen when:* a customer needs a hard limit on repositories that must stay in different
  accounts; design a cross-account reservation then.
- **An unreachable ledger lets the run go on, uncounted, by default.** On a Claude subscription an
  overshoot costs plan usage, not cash, so a missed review costs more than a late limit. *Rejected:*
  failing closed by default, which stops every review while the ledger is down. It gives up a limit
  that holds during an outage. *Reopen when:* over a month, more than 10 % of runs on a repository set
  to `stop` exit 3 for availability alone; then add a short grace cache or revisit the default.
- **A limit refusal turns the job red by default.** *Rejected:* a green job with only a comment, which
  lets an overrun pass without anyone seeing it in the pipeline. It gives up a green check for a run
  that stopped on a limit. *Reopen when:* the owner drops the requirement that an overrun must be visible in the pipeline.
- **Only GitHub Actions jobs reserve.** A laptop has no OIDC token, and its `WACHIMAN_LEDGER_URL` is
  the read side (`wachiman ledger`). *Rejected:* reserving from a laptop. It gives up counting a person's
  local runs. *Reopen when:* the ledger can verify a person's identity for a local run.

## Gotchas

- Cancelled and throwing runs count in opposite directions on purpose. The footer ceiling misses them
  (`automaticSpend`, `src/engine.ts`); the ledger keeps a reservation counted until a later attempt settles it.
- A thread run reserves too, and its grant is also capped by the ceiling room. A question answer
  reserves against the daily and weekly limits only (`src/engine.ts`, thread and answer paths).
- `max_daily_runs` is a count of automatic runs, not dollars, and it has its own notice
  ([costs.md](../costs.md#the-daily-run-limit)).
- No receipt without a settle: if the settle call fails, the review is still posted, with no receipt, and
  the job summary says the reservation stays counted (`spendSettle`).
