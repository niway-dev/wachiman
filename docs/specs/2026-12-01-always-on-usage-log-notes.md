# Always-on usage log: notes (raw intake, not a decision)

**Status:** notes from the owner's dump, 2026-12-01, updated with the owner's answers the same day. Nothing here is decided or built. It is
meant to be read, challenged and turned into a design.

## Summary

Wachiman must record what every run costs, always, on every machine that runs it. Today it does not:
the figures that exist are a side effect of an opt-in history and of one dashboard command, so most
spend was never stored. The owner wants a local SQLite log that is always on, plus (as a later, separate
stage) an opt-in upload of that log in batches to a remote store, without duplicates.

## What we found (2026-12-01, by reading the machines)

| Fact | Evidence |
| --- | --- |
| Only one of three machines has a SQLite index. | M5: `~/.wachiman/index.sqlite` (1181 runs, `day` 5–24 Nov in UTC; file last modified 23 Nov 21:55 in the M5's local time, which is probably 24 Nov in UTC, not checked). kurapika: none. goodspeed: none. |
| The history run files are sparse where history is opt-in. | M5 1509 files, goodspeed 19, kurapika 2. |
| The index is not a logger. It is a cache that only `wachiman dashboard` rebuilds from run files (the [local store](../features/local-store.md) feature doc). | Stale on the one machine that has it. |
| The M5 index has no pulled hosted-ledger day files. This says nothing about what the laptops sent, and the index is stale. | M5 `ledger_entries` is empty; that table holds files downloaded by `wachiman ledger connect` and `ledger pull`. |
| `wachiman loop` already writes the history unconditionally (`src/loop/command.ts:324` sets `history: true`), so "off means off" is already broken for that command. | Wachiman review of this note. |
| Telemetry upload is off. | goodspeed `~/.wachiman/telemetry.json` is `{"choice":"no"}`. |
| The M5 alone spent about $843.80 (API-price estimate) in 20 days, mostly Sonnet 5.5. | `runs` table of the M5 index. |
| The $200 subscription and the Anthropic Console are different pools. | Demo Shop Actions logs show `"auth":"oauth-token"`; the Console shows $0 spend. |
| The local `runs` table has no credential column, so OAuth and API-key spend cannot be split. | Schema: `repo_key, saved_at, day, head_sha, model, effort, profile, cost_usd, findings, grade`. |

## The owner's intent

1. **Always log.** Wachiman acts as a logger first. When `claude -p` ends it reports what the call cost;
   that figure must be stored every time. A missing log is a serious defect, not a missing feature.
2. **Local mode:** the engine writes to a SQLite database attached to its repository or home, with no
   network involved.
3. **Remote mode:** if (and only if) the user opts in to telemetry, the engine also sends the data over
   HTTP to a remote Wachiman. Without opt-in nothing is sent and nothing breaks. If the user shares,
   the data goes to the owner's servers.
4. **Two metric families, kept apart:** local runs paid with an OAuth/subscription token, and production
   runs paid with an API key. OAuth figures are API-price estimates, not charges.
5. **Upload rules:** batches, no breaking the service, no duplicate rows when the same data is sent twice,
   safe to retry.
6. **Storage tooling:** use one of Reylo (reylo.dev) or Drizzle ORM (orm.drizzle.team/benchmarks) so the
   same model serves SQLite locally and PostgreSQL remotely. Bun stays the runtime.
7. **Two stages.** Stage 1: the local logger (this repository). Stage 2: the remote store and Postgres,
   which the owner will design separately. This repository only needs the client side and the contract.
8. **Centralize all machines** (M5, kurapika, goodspeed, and later the Mac mini) into one place.

## Owner's answers (same day, recorded as said, no verdict)

- **The history is mandatory, from now.** It causes no problem because users do not send it anywhere by
  default. The owner wants it immediately and reverses the opt-in of ADR 0020 and the [local store](../features/local-store.md) feature doc stance.
- **Measuring is one thing, sending is another.** Wachiman always measures and always stores locally.
  "Telemetry off" means only "nothing is sent to Niway's servers". The telemetry page must say so, and the
  product must announce the change. The owner wants telemetry on for the owner's own machines.
- **Scope: everything.** Session costs, project id and a project name that can be assigned to Wachiman
  as the reader. The owner wants a database hierarchy that scales to any situation.
- **A project id is required.** Wachiman can run in worktrees, several projects, a monorepo, or a
  workspace with several mini-projects that each have Wachiman. The identity of "a project" must be
  planned carefully before anything is built.
- **SQLite is the engine** (`bun:sqlite`). The owner asked whether there should be one file per project,
  one index file per machine shared by all projects, or something per worktree. Open; see below.
- **Reylo is preferred over Drizzle**, subject to research. The owner will fork and read its code.
  Its author said (reported by the owner, not verified here): Reylo is almost entirely a build-time tool;
  at runtime it is bring-your-own-driver, so speed is the driver's; it adds custom decoding only for some
  (mostly older) drivers, with low single-digit-percent overhead; it recommends benchmarking against the
  current setup; and it compares itself favorably with Prisma's round trips.
- **Review by Opus later.** When there is credit again, the owner will send this to Opus for review.

## What the Reylo pages say (read 2026-12-01 at reylo.dev and reylo.dev/docs/migrate)

- A type-inference engine for SQL: `.sql` files with named parameters are imported into TypeScript with
  inferred parameter and result types; the homepage says it sends each query to a live development
  database and maps the database's type descriptors.
- Ships a migration CLI (`reylo migrate init|new|dev|deploy|status`, plain-SQL migrations, a lock file,
  refuses drops and ambiguous renames without a flag).
- Databases: PostgreSQL, MySQL, SQLite, ClickHouse. Listed drivers: `pg`, postgres.js, `mysql2`,
  `better-sqlite3`, `@clickhouse/client`.
- **Not stated on those pages:** `bun:sqlite` or Bun support, license, version or release dates, any
  performance figure, and whether type generation is build-time or runtime. Each must be checked in its
  repository before a choice.

## Where the run file lives today (for the owner's question)

A run file is one JSON file per review run, written only when history is on:
`~/.wachiman/history/<repo-key>/runs/<timestamp>-<short-sha>.json`, where `<repo-key>` is the repository
name plus a hash. The SQLite index (`~/.wachiman/index.sqlite`) is one file per machine today, built from
those files.

## Where this contradicts what is already decided

Status of the ADRs below: the [local store](../features/local-store.md) feature doc is `proposed`; check each one's status before treating it as settled.

| Existing decision | What it says | Conflict |
| --- | --- | --- |
| [review history](../features/history.md), "The history is off unless asked for" | The history is opt-in; off means off. Run files hold quoted employer code in plaintext. | An always-on log reverses it, and would put that plaintext on every machine. A published guide also promises "no history unless you turn it on". |
| [review history](../features/history.md), consequences | A test asserts `~/.wachiman/history` is absent after a run without the flag, and GitHub mode (`review()`) never creates `~/.wachiman`. | "On every machine that runs it" would include CI runners unless the scope says otherwise. |
| [architecture invariants](../architecture.md), "Local state stays local" | No export, upload or benchmark hook; export and sync are non-goals. | Stage 1 plus the opt-in upload reverses both. |
| [review history](../features/history.md), "The key is the remote, not the clone path." | The repo key is `<basename>-<hash8>` from the normalised `origin` URL, falling back to the common git directory, so clones and worktrees of one remote share a history. | Not a conflict: the baseline for the project identity question. |
| [review history](../features/history.md), "Retention is 30 days, pruned only for the repository being written." | History is pruned after 30 days by default; `history --forget` deletes on request. | A log that must never be missing needs its own retention and forget rule; otherwise old cost rows are deleted on the next save. |
| [local store](../features/local-store.md#decisions), decision 2 and its rejected alternative | Run files are the only record; SQLite as the record was rejected as a corruptible single file. | The owner wants SQLite as the record, or an always-written copy. Reopen conditions: slow rebuilds (not met) **or** the owner wants one dashboard for laptop and GitHub reviews (close to the centralizing goal; the owner judges it). |
| [architecture invariants](../architecture.md), "Dependencies need the owner" | No libraries unless the owner asks. Each approval is a table line with an exact version and an allowed import location, recorded before the code merges; dependencies stay out of code that sees the key and out of GitHub Actions; `test/dependencies.test.ts` fails when modules reachable from `src/cli.ts` import `chalk` or `@clack/*` (a fixed list of names, so a storage library would need the test changed). | A logger in the review path, always on, would import its storage library next to the key, so the import-location rule would have to change. This bears on the Reylo or Drizzle choice. |
| [the telemetry decisions](../features/telemetry.md#decisions) "No account identifier" and "An allowlisted summary" and a rejected alternative | The upload is an allowlisted summary, "never the SQLite index, history files, code, prompts, model output"; never repository names, remotes or paths; uploading the local SQLite history was rejected. Decision 3: only a resettable installation UUID. | **Conflicts.** The intent uploads the local log in batches keyed by a project id and a project name. The telemetry decisions need an amendment or reversal. How a batch upload relates to the existing `wachiman.telemetry/1` contract (`docs/telemetry-api.md`, one summary per review) is open. |
| The "No hosted service" non-goal, now in the out-of-scope list of [distribution](../features/distribution.md) | "No hosted service" is superseded only for the usage receiver (and by the spend ledger in [spend limits](../features/spend-limits.md)). | A remote store that takes batches of the local log is a new receiver; whether the existing exception covers it is open. |
| [Ledger HTTP contract](../ledger-api.md) | Record is idempotent per repository, run id and run attempt; version 1 has no idempotency key for repeated jobs. | A laptop log has no run id or attempt; it needs its own row identity. |

## Open questions

1. **Storage layout.** Options the owner named: one database per project; one per machine indexing all
   projects; something per worktree. Needs the project identity rule first.
2. **Project identity.** The baseline is ADR 0020's repo key (normalised `origin` URL, else the git
   directory). What changes for a monorepo with several Wachiman roots, a workspace of mini-projects,
   a repository with no remote, or a stored id in the repository? The telemetry decisions bar sending remotes and paths. Can the owner assign a display name?
3. **Record or copy.** Does SQLite replace the run files as the record (reverses the [local store](../features/local-store.md) feature doc decision 2), or
   is it written beside them on every run?
4. **What is logged.** Every Wachiman call, or also plain Claude Code sessions? The engine only sees its
   own calls; the sessions that burn the subscription are outside it.
5. **Row identity for de-duplication and batches.** Needs a key per cost row that is not an account id
   (the telemetry decisions), usable when a laptop has no CI run id or attempt.
6. **Reylo.** `bun:sqlite` support, license, maturity, build-time versus runtime, and a benchmark against
   `bun:sqlite` used directly and against Drizzle. Judge it against the ADR 0002 import rules above (build-time versus runtime). Fork and read before choosing.
7. **Credential column.** Reuse `api-key`, `oauth-token`, `subscription` from the ledger contract.
8. **Backfill.** Import the existing run files and the M5 index; the runs never stored cannot be recovered.
9. **Retention, content and scope.** Does the mandatory log keep cost figures only, or full run files with quoted code? Which retention and `--forget` rule applies? Does GitHub mode (CI) log too?
10. **Announcement.** How the change "off now means not sent, still stored locally" is announced to users
   and worded on the telemetry page.

## Out of scope here

- The remote store, its Postgres schema and its web panel (the owner's own design).
- Enforcing spend limits.
- Changing review behavior.

## Next step

Opus review when credit is available, answer the open questions, then write the real spec and the ADRs it
amends or reverses (0020 decisions 1, 2 and 8, the [local store](../features/local-store.md#contracts) rule "the run files stay the record", the [telemetry decisions](../features/telemetry.md#decisions) 1 to 4 and their Actions non-goal, and the 0002 import rule), and one tracker issue.
