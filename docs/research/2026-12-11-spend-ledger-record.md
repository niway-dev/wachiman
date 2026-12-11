# The spend ledger: the record behind the decisions

This page keeps the owner's requirement, the account model in full, the rejected designs and the hosted
ledger's rationale behind [the spend ledger](../features/spend-ledger.md), close to the designs of
2026-11-06 and 2026-11-12. Sources and Free-plan figures are in
[prior art](2026-12-11-prior-art-behind-shipped-features.md#daily-spend-limit-what-the-state-of-the-art-does).

## The owner's requirement

Every earlier limit is local to what one run can read: `budget_usd` bounds a run, `auto_budget_usd`
bounds a pull request by summing the engine's own signed footers. Both work without a server because
the pull request is the shared state. A limit per day across every repository has no such state: each
run holds a `GITHUB_TOKEN` for its own repository only.

The owner's requirement (2026-11-05): $6 per day across all repositories, calendar day in UTC, and a
run that hits it must be a visible pipeline error, because a previous limiter "just passed". The owner
rejected reading the provider's bill (Anthropic's Cost API is organization-scoped, daily, and would need
an Admin key in every repository) and rejected a per-repository limit as the main number. The grace
rule: $0.30 left still runs; below one batch ($0.05) a run could only end in an engine error.

The hosted ledger is the one exception to "no hosted service, no server-side spend counter". The reason
is a new requirement that no server-less design can satisfy atomically, not cancelled runs: the
ceiling's reopen condition (cancelled runs spending more than 20 % of a ceiling) was not met.

## Every run counts

Automatic runs, `/wachiman review`, `/wachiman <question>` and thread runs all reserve. A money ceiling
that a comment can skip is not a ceiling; the owner keeps one explicit override, `/wachiman review --force`,
operator only, which is granted past the limit and settled like any run. `limit_mode: notice` exists
because a repository with a required check can choose the quiet mode.

## An unreachable ledger

Failing open when the ledger is down was rejected by the owner on 2026-11-06: a missed review was judged
cheaper than an unbounded day. The owner reversed that on 2026-11-12: on a Claude subscription an
overshoot costs plan usage, not cash, so a missed review is now costlier than a slightly late limit. The
review runs with no reservation and is recorded afterwards as `unreserved` if the ledger answers by the
end. Unreserved runs count in the day and week totals but are never refused, which is why the limit is
best-effort, not a hard maximum. A repository can still choose `ledger_unavailable: stop`.

## A second reusable workflow

A repository enrolled in a ledger calls a second reusable workflow that grants `id-token: write` in each
job, and the caller grants it too, because a called workflow cannot hold a permission its caller did not
grant. `review.yml` stays without the OIDC permission, so no existing caller of `review.yml` changes;
this replaced the first plan, in which the caller template itself grew `permissions: id-token: write`.
The workflow was first named `review-platform.yml`; it is now `wachiman-platform.yml`, generated from
`review.yml` by `scripts/generate-wachiman-platform.ts`, and `review-platform.yml` stays as a deprecated
name so existing callers keep working.

## The account model

A GitHub OIDC token proves `repository` and `repository_owner`; it carries no team or group. Any
grouping beyond the owner is therefore a table the ledger keeps, not something the token says. A hard
limit needs one place that decides atomically; a group that spans accounts spans stores, so a hard limit
per group would make every reservation coordinate several stores. The owner wanted to group
repositories by GitHub owner (`csdev19`, `niway-dev`), by an invented group ("open-source products"),
across owners, and later per team in a company with several IT areas and one cross-cutting admin.

1. **Three concepts.** An **organization** (optional) owns accounts, organization-wide tags and the
   organization report, and is where a cross-cutting admin lives. An **account** is the wallet: it holds
   the daily limit and an optional weekly limit, and is one serialized store. A **repository** is linked
   to exactly one account, by hand, and is proven by OIDC on every call. Linking may cross GitHub owners.
2. **Hard limits live where atomicity lives.** Per account (the daily and the weekly number) and per
   repository (a stricter number for one repository) are decided inside the account's store. Per
   organization is decided by a second reservation in the organization's store, released if the
   account's reservation fails; it is designed and not built until someone needs it. It costs a second
   call per run when enabled.
3. **Tags never limit.** A repository carries any number of tags; tags are scoped to the organization
   and cross accounts; reports and alerts group by them. A tag may have an alert threshold that
   notifies; it never stops a run. If a tag must stop runs, it becomes an account.
4. **The ledger is append-only and attributes spend to the account it happened in.** Moving a
   repository to another account, an account to another organization, or merging organizations changes
   pointers; history stays where it was recorded and reports include the moved entity from the day of
   the move. A repository rename changes nothing because the key is `repository_id`.
5. **Scale by accounts.** Each account is its own store; reservations never touch another account. The
   organization report sums one daily total per account. A company with many IT areas is many accounts
   under one organization.

Rejected:

- **A `team` attribute in the caller's yml.** Anyone can write someone else's team name.
- **A team UUID in the yml.** A leaked UUID is enough to join; the protection would have to be the
  OIDC-verified link anyway, so the UUID adds nothing the link does not.
- **Hard limits per tag.** Cross-store coordination on every reservation, for a case the owner can
  express as another account.
- **One global store for everyone.** Simple, but every customer shares one serialized queue and one
  storage limit, and a customer's data is not isolated.
- **Owner-only grouping** (`repository_owner` as the account). Cannot put `csdev19/x` and
  `niway-dev/y` in one wallet, which is the owner's own case.

The first version links repositories in a hand-edited account table; a console comes later and must
keep the three concepts and the `repository_id` keys so no migration is needed. Out of scope: limits per
tag, roles and sign-in, SSO and bulk linking for very large organizations, automatic linking from GitHub
App installation events. Reopen when a customer needs a hard limit on a set of repositories that must
stay in different accounts for another reason (design a cross-store reservation, with the organization
limit as the pattern), or when linking by hand becomes the main support cost (design GitHub App-based
linking).

## Identity by GitHub OIDC

Rejected: **a shared static secret instead of OIDC.** One leak lets anyone spend an account's balance;
OIDC costs one `permissions` line and nothing to distribute. The threat this answers: a stolen deploy
token or a leaked ledger URL does not let a stranger spend an account's balance, because without a GitHub
OIDC token from a linked repository the ledger refuses. GitHub, not the caller's yml, names the
repository, and a fork pull request never gets a token.

Rejected: **two small jobs around the model job that hold the `id-token` permission.** Cleaner, but it
costs passing the cost between jobs. The engine requests the token in-process before any model call,
and the agent's child process never sees `ACTIONS_ID_TOKEN_REQUEST_*` (they are not in the child
environment allowlist). Reopen when a review finds the in-process token reachable from the agent.

Reopen when GitHub changes the OIDC claims this relies on (`repository_id`, `job_workflow_ref`).

## The hosted ledger

The hosted ledger is a Cloudflare Worker with one SQLite-backed Durable Object per account. A Durable
Object is a single, globally unique instance per id and handles requests one at a time, which is what
makes a reservation atomic; the Free plan covers this volume by orders of magnitude.

Rejected:

- **Sum signed footers across repositories with a read token.** Needs a token that reaches every
  repository, a maintained list of repositories, one paginated read per active pull request, and still
  cannot reserve: two simultaneous runs both see the same balance. Also under-counts cancelled runs by
  construction.
- **A ledger in a private GitHub repository** (an issue per day, a comment per run). No infrastructure,
  but the same read-then-write race, a fine-grained token to distribute to every repository, and no
  atomic reservation.
- **Convex or a database behind a Worker.** More moving parts than one Durable Object for a counter and
  a few thousand rows a month. Reconfirmed by the owner on 2026-11-12, after the Worker also began
  holding per-call rows.

**Where the source lives.** The ledger's source was first planned to be public in this repository, so a
consumer could audit what decides whether its review runs. On 2026-11-12 the owner decided otherwise:
the hosted service that gates consumers' reviews stays closed, and the public contract
([ledger-api.md](../ledger-api.md)) is what a consumer can audit. This repository keeps what a consumer
executes: the engine's client (`src/ledger.ts`, `src/cost.ts`) and the local dashboard. Running one's own
ledger means implementing that contract; there is no reference deployment to copy. Reopen when:

- The owner decides to publish the ledger's source: the source and a deploy path return, and
  `docs/ledger-api.md` stays the contract it must meet.
- A second operator of the ledger appears (someone other than the owner runs one from
  `docs/ledger-api.md`): the account table format and the admin API then need a contract and a version.

**Retention.** Raw entries and their calls are kept 400 days (about 13 months, the owner's decision of
2026-11-12, first planned as 90), so a year-over-year comparison stays possible.

## Out of scope

- Reading or storing anything about the review's content: the ledger receives repository identity, run
  identity and dollars (and the per-call numbers of the cost line).
- A monthly limit, invoices, or reading the provider's bill.
- The web console and sign-in for people, bulk linking, SSO: a separate product.
- Making the ledger a required dependency for every consumer: without `ledger_url` the engine stays
  server-less.
- The Codex provider's own cost accounting: the ledger records what the engine reports.
