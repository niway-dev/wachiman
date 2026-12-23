---
title: Spend ledger
description: The optional daily and weekly dollar limit across an account's repositories, the account model behind it, and how a run reserves and settles with the spend ledger service.
lastVerified: 2026-12-22
paths:
  - src/ledger.ts
  - src/cost.ts
  - src/engine.ts
  - src/cli.ts
---

## What it does

With `ledger_url` set, every GitHub Actions run asks a spend ledger before it spends: the ledger keeps a
daily and an optional weekly dollar limit across an account's repositories and records every run. The
per-pull-request ceiling is in [spend limits](spend-limits.md), the user rules in
[costs.md](../costs.md#the-spend-limit), the keys in [configuration.md](../configuration.md), and the wire
contract in [ledger-api.md](../ledger-api.md). Evidence: [record](../research/2026-12-11-spend-ledger-record.md).

## How it works

1. **The account model.** An account is the wallet: it holds the daily and the optional weekly limit and is
   one serialized store. A repository is linked to exactly one account in the ledger's configuration, keyed
   by `repository_id` (a rename changes nothing) and proven by the OIDC token on every call; linking may
   cross GitHub owners. An optional organization groups accounts; its limit is designed, not built. Tags
   group a repository's spend in reports (`by_tag`) and cross accounts, but never limit a run.
2. Spend stays with the account it happened in: moving a repository to another account moves the pointer,
   and past entries stay where they were recorded.
3. The engine asks the ledger last, just before its first paid step, so a failed GitHub read leaves no
   reservation (`spendReserve`). Outside Actions it skips the ledger. The job needs an OIDC token for the
   ledger's URL (`requestIdToken`), so `wachiman-platform.yml` grants `id-token: write`.
4. The ledger grants the least of: the run's wanted budget, the repository's own daily and weekly numbers,
   and what is left of the account's daily and weekly limits. The run's budget is capped at that grant and
   at the [ceiling](spend-limits.md) room. A grant below $0.05 makes no model call and settles at $0.00.
   A day is a UTC calendar day and a week runs Monday to Sunday UTC. A run counts in the day and week in
   which it reserved, whenever it settles.
5. A refusal for a limit posts one notice per period per pull request, then the job exits 3 (`fail`)
   or 0 (`notice`) as `limit_mode` says (`src/cli.ts`).
6. After the last call, `spendSettle` sends the spent amount and the per-call numbers. The ledger's
   signed receipt goes into the footer.
7. **Laptop runs are uploaded on demand and never count against a limit.** A developer may connect
   a sync-scoped token and explicitly run `wachiman ledger push`/`sync` inside a linked GitHub
   repository (when `DO_NOT_TRACK` is unset) to send finished laptop runs for that repository only
   from `usage.sqlite` to `POST /v1/ingest`. Unlinked or unapproved repositories are refused with
   `403 not_linked`, and `local`, `loop`, and `ask` never sync automatically. The ledger stores
   accepted runs as `source: "local"`; they never count against the daily or weekly CI spend limits,
   and `GET /v1/entries` may return them beside Actions entries with the additive `source` field
   ([ledger-api.md](../ledger-api.md#local-run-sync-post-v1ingest)).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `ledger_url` | empty | Workflow input; the ledger's base URL, also the OIDC audience. Must be `https://` (`localhost` allowed for tests) | Every Actions run reserves and settles. Empty means no ledger call | Permanent setting |
| `daily_budget_usd`, `weekly_budget_usd` | unset (`0`) | Repository. Can only lower the account's limit | Sent with each reservation; the grant is the least of them | Permanent setting |
| `limit_mode` | `fail` | Repository. Applies to a limit refusal | `fail` exits 3 (red job). `notice` exits 0 after the comment | Permanent setting |
| `limit_bypass` | `false` | Repository, at its own risk | No reservation and no record; the footer says the limit was bypassed | Permanent setting |
| `ledger_unavailable` | `run` | Repository. Applies only when the ledger cannot be reached | `stop` exits 3 before any model call. `run` reviews unreserved and records afterwards: counted in the totals, never refused | Permanent setting |

## Contracts

- **The ledger is optional:** without `ledger_url` nothing is sent and the engine stays server-less.
- **The limit is best-effort, not a hard maximum:** a grant is one ledger answer, so two runs cannot both
  receive the same room. A call can still overshoot its own cap, a run the ledger never reserved is never
  refused, and a failed settle keeps the reserved amount counted.
- **An unreachable ledger never blocks by default:** with `ledger_unavailable: run`, the run goes on with
  no reservation, so no limit can refuse it. If the ledger answers by the end, it records the run as
  `unreserved`, which counts in the day and week totals ([ledger-api.md](../ledger-api.md#post-v1record)).
- **Configuration failures always stop the run:** a repository the ledger does not know, a rejected
  identity, or a job without an OIDC token exits 3 with no model call, whatever `ledger_unavailable` says.
- **Identity comes from GitHub:** the OIDC token names the repository by `repository_id`; neither a
  workflow file nor a body can name another account. A fork pull request has no token.
- **`--force` is operator-only:** only a comment trigger sends `forced` (`src/engine.ts`). The ledger
  grants past its limit, and the run settles and is footered like any other, with a forced line.
- **Only numbers leave the runner:** repository and run identity, dollars, the per-call model, turns,
  token and cost rows, one `jobKey` per engine process and, for a review, finding counts by severity.
  No prompts, diffs, finding text, paths or keys ([ledger-api.md](../ledger-api.md#additions-to-version-1)).
  `cleanReview` rebuilds the counts from known fields, so nothing else can ride along.
- **The review counts are best-effort and never gate the run:** a run with no output, a thread reply
  and an answer send none; a ledger drops a malformed one and the settle still succeeds. The signed
  receipt payload does not change.
- **The receipt is verifiable:** `verifyReceipt` in `src/ledger.ts` checks the ledger's Ed25519
  signature. The model cannot write a receipt into the footer.
- **Out of scope:** limits, billing and accounting listed in the [record](../research/2026-12-11-spend-ledger-record.md#out-of-scope).

## Decisions

- **The limit lives in a ledger service with atomic reservations.** Each account is one serialized store,
  so two runs cannot both see the same balance. *Rejected:* summing footers across repositories (cannot
  reserve, misses cancelled runs); a ledger in a private repository (no atomic reservation); the provider's
  cost API (organization-scoped, needs an admin key in each repository); a database behind the service
  (more moving parts). *Reopen when:* a consumer asks for a daily limit with no service at all; then a
  private-repository ledger can become an opt-in, documented as racy.
  Evidence: [record](../research/2026-12-11-spend-ledger-record.md#the-hosted-ledger).
- **Accounts are the only wallet, and tags only report.** Hard limits live where atomicity lives. *Rejected:*
  team or tag limits (every reservation would coordinate several stores); a team name or UUID in the
  workflow (anyone can write it); one store for everyone (one queue, no isolation); the GitHub owner as the
  account (cannot join two owners in one wallet). *Reopen when:* a customer needs a hard limit on
  repositories that must stay in different accounts, or linking by hand becomes the main support cost.
  Evidence: [record](../research/2026-12-11-spend-ledger-record.md#the-account-model).
- **Identity is a GitHub OIDC token, never a shared secret.** One leaked secret would let anyone spend an
  account's balance. *Rejected:* a static secret; two jobs around the model job holding the permission.
  *Reopen when:* the agent can reach the in-process token, or GitHub changes `repository_id` or
  `job_workflow_ref`. Evidence: [record](../research/2026-12-11-spend-ledger-record.md#identity-by-github-oidc).
- **Every run counts, the operator's review included.** A ceiling a comment can skip is not a ceiling;
  `--force` is the one explicit override. *Rejected:* exempting commands. *Reopen when:* operators use `--force`
  on most limit refusals. Evidence: [record](../research/2026-12-11-spend-ledger-record.md#every-run-counts).
- **An unreachable ledger lets the run go on, unreserved, by default.** On a Claude subscription an
  overshoot costs plan usage, not cash, so a missed review costs more than a late limit. *Rejected:*
  failing closed by default. *Reopen when:* over a month, more than 10 % of runs on a repository set to
  `stop` exit 3 for availability alone; then add a short grace cache or revisit the default. [Record](../research/2026-12-11-spend-ledger-record.md#an-unreachable-ledger).
- **Enrolled callers use `wachiman-platform.yml`, which grants `id-token: write`.** `review.yml` keeps no
  OIDC permission, so no existing caller changes. *Rejected:* the permission in `review.yml` and every
  caller. *Reopen when:* every caller enrolls. [Record](../research/2026-12-11-spend-ledger-record.md#a-second-reusable-workflow).
- **A limit refusal turns the job red by default.** A previous limiter "just passed" unseen. *Rejected:* a
  green job with only a comment; `notice` stays for repositories with a required check. *Reopen when:* the
  owner drops the requirement that an overrun must be visible in the pipeline.
- **Only GitHub Actions jobs reserve.** A laptop has no OIDC token; its `WACHIMAN_LEDGER_URL` is
  used for reading entries and, only when the developer explicitly connects a sync token and runs
  `wachiman ledger push`/`sync` inside a linked GitHub repository, uploading finished runs for that
  repository to `POST /v1/ingest`. Uploaded local runs never count against the limit. *Rejected:*
  reserving from a laptop; counting uploaded local runs against the CI limit (would mix a laptop's
  spend into the shared Actions budget). *Reopen when:* the ledger can verify a person's identity
  for a local run, or a local run needs its own hard limit.
- **Local runs are marked `source: "local"` and excluded from limits.** The read side can keep
  laptop and Actions figures side by side without double-counting or shrinking the CI limit.
  *Rejected:* a separate local-only route or store. *Reopen when:* a ledger needs local spend to
  enforce a limit, or the dashboard must read remote laptop runs from another machine.
- **The hosted ledger's source is not in this repository; its contract is.** The service that gates
  reviews stays closed, and [ledger-api.md](../ledger-api.md) is what a consumer audits. *Rejected:* a
  public ledger directory. *Reopen when:* the owner publishes the source, or a second operator needs a
  versioned account table and admin API. Evidence: [record](../research/2026-12-11-spend-ledger-record.md#the-hosted-ledger).

## Gotchas

- A thread run reserves too, and its grant is also capped by the ceiling room. A question answer
  reserves against the daily and weekly limits only (`src/engine.ts`, thread and answer paths).
- The footer's "Not counted against the spend limit" (`LEDGER_NOT_COUNTED_NOTE`) means only "not gated".
- No receipt without a settle: if the settle call fails, the review is still posted, with no receipt, and
  the job summary says the reservation stays counted (`spendSettle`).
- A cancelled run's reservation stays counted until a later attempt settles it: the ceiling's opposite bias.
- Laptop ingest is strictly on-demand for the current linked GitHub repository: a read-only token
  is refused with `403 forbidden`, an unlinked or unapproved repository is refused with
  `403 not_linked`, non-GitHub repositories and `DO_NOT_TRACK` are refused locally before any
  network call, and `local`/`loop`/`ask` never sync automatically.
