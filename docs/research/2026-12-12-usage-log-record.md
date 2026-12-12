# Usage log: the record behind the always-on decision

This record keeps the provenance of the [usage log](../features/usage-log.md#decisions) decisions, the
decisions as first written where the code later differed, and the consequences that are intent rather
than built behavior. The current behavior is in the feature doc and the user page
[usage-log.md](../usage-log.md).

## Provenance

- Proposed 2026-12-02; the owner accepted the decisions in the design conversation, and they took effect
  with the release that shipped stage 1 of the usage log. All of them are built.
- It amended the first [review history](../features/history.md#decisions) decision and the
  [local store](../features/local-store.md#contracts) rule "the run files stay the record".
- The design it followed is the stage 1 spec (2026-12-02), kept below as
  [the stage 1 design, section by section](#the-stage-1-design-section-by-section). It came from the
  [intake notes](#the-intake-2026-12-01) and the [base decisions](#the-base-decisions-2026-12-02); the
  wider picture, including what may later be sent, is in
  [designed, not built: stage 2](#designed-not-built-stage-2). Those four documents were deleted once
  this record held them.
- [Repository memory](../features/repository-memory.md) amended it: the drafting call of `memory seed` is
  also recorded ([memory seed issue](https://github.com/niway-dev/wachiman/issues/381)). Built:
  `src/memory/seed-command.ts` opens a usage run unless `GITHUB_ACTIONS` is `true`, with command `seed`.

## Why the log is not behind a setting

The [opt-in rule](../features/repository-settings.md#decisions) covers what could change a consumer's
reviews or fail their build. This log changes no review, nothing on standard output and no exit code,
never runs on GitHub Actions, and a write that fails is only a warning on standard error. A
per-repository switch would also bring back the lost spend the log exists to stop.

## What changed after the decision

- **Import.** The decision said existing run files are imported once, marked as imported, with what
  they lack left empty. The code made it a manual, repeatable command, `wachiman usage import`
  (`src/usage-admin.ts`, `src/usage/admin.ts`): each run file is added once and running it again adds
  nothing.
- **Status line.** The decision was written as "none is implemented"; stage 1 and the memory-seed
  amendment have since shipped.

## Consequences as written

- Every laptop run writes a few rows to a local SQLite file; the review itself is unchanged.
- Paths and branch names stay on the machine for up to a year, against 30 days for run files; project
  rows (repository key, root, name) stay until forget. None of it leaves the machine, and forget removes
  it, except a database set aside as damaged, which forget names for the user to delete.
- The package gained a store module built ahead of time (the zero-dependency amendment of 2026-12-02,
  now in [usage store build](../features/usage-store-build.md)).
- The local dashboard can answer spend questions across projects from one query. **Designed, not
  built:** on 2026-12-12 the dashboard still reads run files, not `usage.sqlite`.
- Reference pages that said a laptop run stores nothing without `--history` changed in the same release
  ([history](../features/history.md), [local store](../features/local-store.md)).

## The intake (2026-12-01)

Raw notes from the owner's dump of 2026-12-01, updated with the owner's answers the same day. Nothing
in them was decided or built at the time; they were meant to be challenged and turned into a design.

**The need.** Wachiman must record what every run costs, always, on every machine that runs it. It did
not: the figures that existed were a side effect of an opt-in history and of one dashboard command, so
most spend was never stored. The owner wanted a local SQLite log that is always on, plus, as a later and
separate stage, an opt-in upload of that log in batches to a remote store, without duplicates.

**What was found by reading the machines (2026-12-01):**

| Fact | Evidence |
| --- | --- |
| Only one of three machines had a SQLite index | M5: `~/.wachiman/index.sqlite` (1181 runs, `day` 5 to 24 Nov in UTC; file last modified 23 Nov 21:55 in the M5's local time, probably 24 Nov in UTC, not checked). kurapika: none. goodspeed: none |
| The run files were sparse where history is opt-in | M5 1509 files, goodspeed 19, kurapika 2 |
| The index is not a logger: a cache only `wachiman dashboard` rebuilds from run files ([local store](../features/local-store.md)) | Stale on the one machine that had it |
| The M5 index had no pulled ledger day files; this said nothing about what the laptops sent, and the index was stale | M5 `ledger_entries` empty; that table holds files downloaded by `wachiman ledger connect` and `ledger pull` |
| `wachiman loop` already wrote the history unconditionally (`src/loop/command.ts:324` set `history: true`), so "off means off" was already broken for that command | A Wachiman review of the notes |
| Telemetry upload was off | goodspeed `~/.wachiman/telemetry.json` was `{"choice":"no"}` |
| The M5 alone spent about $843.80 (API-price estimate) in 20 days, mostly Sonnet 5.5 | `runs` table of the M5 index |
| The $200 subscription and the Anthropic Console are different pools | Demo Shop Actions logs show `"auth":"oauth-token"`; the Console showed $0 spend |
| The local `runs` table had no credential column, so OAuth and API-key spend could not be split | Schema: `repo_key, saved_at, day, head_sha, model, effort, profile, cost_usd, findings, grade` |

**The owner's intent, as said:**

1. Always log. Wachiman acts as a logger first: when `claude -p` ends it reports what the call cost, and
   that figure must be stored every time. A missing log is a serious defect, not a missing feature.
2. Local mode: the engine writes to a SQLite database attached to its repository or home, with no
   network involved.
3. Remote mode: if, and only if, the user opts in to telemetry, the engine also sends the data over HTTP
   to a remote Wachiman. Without opt-in nothing is sent and nothing breaks; shared data goes to the
   owner's servers.
4. Two metric families, kept apart: local runs paid with an OAuth or subscription token, and production
   runs paid with an API key. OAuth figures are API-price estimates, not charges.
5. Upload rules: batches, no breaking the service, no duplicate rows when the same data is sent twice,
   safe to retry.
6. Storage tooling: Reylo or Drizzle, so one model serves SQLite locally and PostgreSQL remotely; Bun
   stays the runtime (the choice is in the [usage store build record](2026-12-11-usage-store-build-record.md#how-reylo-was-chosen-2026-12-01-to-2026-12-02)).
7. Two stages: stage 1 the local logger (this repository); stage 2 the remote store and Postgres, which
   the owner designs separately. This repository only needs the client side and the contract.
8. Centralise all machines (M5, kurapika, goodspeed, later the Mac mini) into one place.

**The owner's answers the same day** (recorded as said, no verdict):

- The history is mandatory, from now; it causes no problem because users do not send it anywhere by
  default. This reversed the opt-in of the review history and the local store stance. (The design
  later narrowed it: the new log is mandatory, the run files that quote code stay opt-in.)
- Measuring is one thing, sending another. Wachiman always measures and stores locally; "telemetry off"
  means only "nothing is sent to Niway's servers". The telemetry page must say so and the product must
  announce the change. The owner wants telemetry on for the owner's own machines.
- Scope: everything. Session costs, a project id, and a project name that can be assigned, with a
  database hierarchy that scales to any situation.
- A project id is required: Wachiman can run in worktrees, several projects, a monorepo, or a workspace
  of mini-projects that each have Wachiman, so "a project" must be planned before anything is built.
- SQLite is the engine (`bun:sqlite`); one file per project, one per machine, or one per worktree was
  left open.
- Reylo is preferred over Drizzle, subject to research.
- An Opus review would follow when there was credit again.

**Where the run file lived then:** one JSON file per review run, written only when history is on, at
`~/.wachiman/history/<repo-key>/runs/<timestamp>-<short-sha>.json`, where `<repo-key>` is the
repository name plus a hash; the SQLite index (`~/.wachiman/index.sqlite`) was one file per machine,
built from those files, and nothing wrote to it during a review, which is why most machines had almost
no data.

**What it contradicted** (each is now resolved as the feature docs describe):

| Existing decision | What it said | Conflict |
| --- | --- | --- |
| [Review history](../features/history.md): history is off unless asked for | Opt-in; off means off; run files hold quoted employer code in plaintext; a published guide promised "no history unless you turn it on" | An always-on log reverses it and would put that plaintext on every machine. Resolved: the log holds no code; run files stay opt-in |
| Review history consequences | A test asserts `~/.wachiman/history` is absent after a run without the flag, and GitHub mode (`review()`) never creates `~/.wachiman` | "Every machine that runs it" would include CI runners. Resolved: Actions is out |
| Architecture invariants: local state stays local | No export, upload or benchmark hook; export and sync are non-goals | Stage 1 plus an opt-in upload reverses both. Stage 1 sends nothing |
| Review history: the key is the remote, not the clone path | `<basename>-<hash8>` from the normalised `origin` URL, else the common git directory, so clones and worktrees share a history | Not a conflict: the baseline for project identity |
| Review history: retention 30 days, pruned only for the repository written | Pruned after 30 days; `history --forget` deletes on request | A log that must never be missing needs its own retention and forget rule. Resolved: 365 days, forget reaches the log |
| [Local store](../features/local-store.md#decisions): run files are the only record | SQLite as the record was rejected as a corruptible single file; reopen on slow rebuilds (not met) or one dashboard for laptop and GitHub reviews | The owner wants SQLite as the record or an always-written copy. Resolved: beside the run files |
| Architecture invariants: dependencies need the owner | Each approval a table line with exact version and allowed import location; none in code that sees the key or on Actions; `test/dependencies.test.ts` checked a fixed list of names (`chalk`, `@clack/*`) | A logger in the review path would import its storage library next to the key. Resolved by building the store ahead of time ([usage store build](../features/usage-store-build.md)) |
| [Telemetry](../features/telemetry.md#decisions): no account identifier, allowlisted summary | Never the SQLite index or history files; never repository names, remotes or paths; uploading the local SQLite history was rejected; only a resettable installation UUID | The intent uploads the local log in batches keyed by a project id and name. Open: needs a stage 2 amendment; how a batch upload relates to `wachiman.telemetry/1` (one summary per review) is open |
| The "no hosted service" non-goal (now in [distribution](../features/distribution.md)'s out-of-scope list) | Superseded only for the usage receiver and the spend ledger | A remote store taking batches of the log is a new receiver; whether the exception covers it is open |
| [Ledger HTTP contract](../ledger-api.md) | Record idempotent per repository, run id and run attempt; version 1 has no idempotency key for repeated jobs | A laptop log has no run id or attempt; it needs its own row identity (stage 2) |

**Its open questions, and how each was answered:**

1. Storage layout (one per project, one per machine, per worktree): one per machine (base decision 2).
2. Project identity (monorepo with several roots, workspace of mini-projects, no remote, a stored id, a
   display name; telemetry bars sending remotes and paths): a repository key plus the root of the
   `.wachiman.yml`, with an editable name (stage 1 decision 5).
3. Record or copy: beside the run files (base decision 6).
4. What is logged, also plain Claude Code sessions? The engine sees only its own calls, and the sessions
   that burn the subscription are outside it. Still open; out of stage 1.
5. Row identity for de-duplication and batches, with no account id and no CI run id: a UUID per row made
   on the machine (proposed for stage 2).
6. Reylo: checked and adopted ([usage store build record](2026-12-11-usage-store-build-record.md#how-reylo-was-chosen-2026-12-01-to-2026-12-02)).
7. Credential column: reuse `api-key`, `oauth-token`, `subscription` from the ledger contract, plus
   `unknown` for imported files. Built.
8. Backfill: import the existing run files (built, `wachiman usage import`); importing the M5 index was
   named too, and the runs never stored cannot be recovered.
9. Retention, content and scope: cost figures only, 365 days, forget reaches the log, Actions out.
10. Announcement of "off now means not sent, still stored locally": base decision 12 and the first-run
    notice.

**Out of scope of the intake:** the remote store, its Postgres schema and its web panel (the owner's own
design); enforcing spend limits; changing review behaviour. **Its next step,** as written: an Opus review
when credit was available, answers to the open questions, then the real spec, the decisions it amends or
reverses (the history decisions on opt-in, the record and retention, the local store's "run files stay
the record", the telemetry decisions and their Actions non-goal, and the dependency import rule), and
one tracker issue. The spec and its decisions followed on 2026-12-02.

## The base decisions (2026-12-02)

A working list that followed the intake. "Decided" meant the owner said it; none was built then. Stage
1's decisions are now in the [feature doc](../features/usage-log.md#decisions); the rest are stage 2
and are designed, not built.

| # | Topic | State then | Decision | Now |
| --- | --- | --- | --- | --- |
| 1 | Project identity | Decided | Three ids: a local id each machine creates for a project (a repository plus the folder of its `.wachiman.yml`; clones and worktrees of one remote share it) that never changes; a shared id generated once and stored in `.wachiman.yml`, so it is committed and survives clones; an upload-only id for anonymous telemetry (decision 8). The local id is linked to the shared id with the date the link starts, so adopting it later rewrites no row, and a "send from" date keeps earlier rows local. A renamed or removed `origin` was done on purpose and lived with, for now. Open: which command writes the shared id (only `wachiman init` writes that file; it is read from the base commit in Actions and from the merge-base locally, and it accepts six keys), and what a run does before the id is merged | Local id and upload id built; shared id and link not built (columns `shared_id`, `shared_since` unused) |
| 2 | File layout | Decided | Never inside the repository: the database is not committed and does not travel with the code. One file per machine under the Wachiman home (option A; the owner accepted either) | Built |
| 3 | What the log holds | Decided | Cost rows, not code, plus the size facts of each review and the Wachiman version, model and effort of every run, so figures stay comparable as the product changes | Built |
| 4 | Retention | Decided | One year by default, confirmed by the owner, with `--forget` kept. Open: what pruning and forget do with rows not sent yet, and with rows the receiver already has | Built locally; the sending part is stage 2 |
| 5 | Scope: GitHub Actions | Decided | A runner has no local disk to keep. Two independent switches: the team store (the team's dashboard, spend analysis and spend limit; proposed as the existing spend ledger with more fields) and telemetry (anonymous figures to Niway). Both off: nothing new is recorded; a configured spend ledger still records the run. Telemetry from Actions reverses the telemetry non-goal, its opt-in decision (CI never counts as a yes) and the CI exclusion in `docs/telemetry-api.md`; a repository would say yes with a `telemetry: on` workflow input | Not built |
| 6 | Record or copy | Decided | Beside: SQLite is the mandatory record of cost and size, with no code; the JSON run files stay opt-in because they quote code | Built |
| 7 | Row identity and upload | Proposed | See "Upload without duplicates" in stage 2 | Not built |
| 8 | What may be uploaded | Decided | The telemetry decisions are to be amended in stage 2: the log may be uploaded after opt-in, for the projects the user enabled. Only figures travel: costs, tokens, durations, sizes of changes, versions. In anonymous telemetry the project's name never does; the receiver gets a generated placeholder (two words, like `singing-frog`); the user sees real names in their own dashboard. The id that travels with it is an upload-only random id, never committed | Not built |
| 9 | How Reylo enters | Decided | Queries built ahead of time into one plain module the package publishes, so no preload runs beside the key and Actions never load it. The lab ran on Bun 1.4.5 only; the first unit repeated it on the pinned Bun and the floor before merging. The package's first build step | Built ([usage store build](../features/usage-store-build.md)) |
| 10 | Migrations | Decided | Reylo Migrate | Built |
| 11 | Backfill | Decided | Import the existing run files of every machine; it doubles as the first stress test of the migrations | Built as `wachiman usage import`, run by hand on each machine |
| 12 | Announcement | Decided | Say it plainly: on a laptop everything is stored on your machine and nothing is sent unless you turn it on; on GitHub Actions no local log is kept on the runner, a configured spend ledger or team store still records the run, and anonymous figures are sent only with `telemetry: on`. Present it as a feature: local data is what lets the user see their own spend | Laptop part built (notice, [usage-log.md](../usage-log.md)); the Actions part is stage 2 |
| 13 | Telemetry is per project | Decided | Accepting telemetry does not send everything; each project is marked as allowed to send or not, so a user can send only their own, or only the public ones | Column `send` exists, unused |
| 14 | Machine | Decided | A machine UUID with the machine's specs beside it (OS, architecture, CPU, memory). The telemetry decisions bar machine ids and allow only one resettable installation UUID created on yes; this UUID is created always, so it and the specs need the telemetry amendment before either is uploaded, including how coarse the specs must be | Built locally (`describeMachine` in `src/usage/identity.ts`); never sent |
| 15 | Project shape | Decided in principle | The tool adapts to what the developer has and restricts nothing. Many projects each with Wachiman is fine; two repositories of one product (an API and a web app) can be linked | Roots built; links not built (`group_name` unused) |
| 16 | Losing no call: writes are single short transactions in WAL mode, made by the process that ran the call, before it exits. A run that crashes or is killed leaves a pending row, which is itself information | Decided | The pending-row rule (feature doc) | Built |
| 17 | Review target | Decided | Each run records what it reviewed: a pull request (number, round, head commit), a branch against its base, one commit, a range, or the uncommitted working tree; a review of a finished pull request and of one commit are never mixed in the figures | Built (`target_kind`) |
| 18 | Team dashboard | Decided, shape open | A customer creates a project in the hosted product and their managers see it there, with real names: a second kind of sending, apart from anonymous telemetry | Not built |

**File layout options:**

| Option | Where | For | Against |
| --- | --- | --- | --- |
| A. One per machine (chosen) | `~/.wachiman/usage.sqlite` | One connection, cross-project questions are one query, one place to upload from, one migration | One damaged file affects everything; several processes write at once (WAL handles short writes) |
| B. One per project | `~/.wachiman/projects/<id>/usage.sqlite` | Deleting a project is deleting a folder; damage stays local | Comparing projects opens N files; every migration runs N times; the upload reads N files |

Option A puts the project in a column and the per-project send flag in a column of the project table.

**The hierarchy:** (1) machine: UUID plus specs; (2) project: the local id, the upload-only id, the
shared id when one is linked, an editable display name, the send flag; (3) root: the folder holding a
`.wachiman.yml` (a monorepo with three mini-projects that each have their own file is three projects;
one file at the top is one project; the tool follows what it finds); (4) link, optional: "this project
connects to that one" with a role (frontend, backend, shared), so an API and a web app in two
repositories read as one product, and a group name does the same for a workspace of repositories, never
required; (5) run, then call.

**What a row should hold, as asked** (the stage 1 schema is what was built; where the two differ, the
schema wins): per run, project, root, machine, Wachiman version, Claude Code version, model, effort,
credential (`api-key`, `oauth-token`, `subscription`, or `unknown` for an imported run file), command,
trigger, start and end time; size facts with no code: commits in the range, files changed, lines added
and removed, the final diff the review received (files and lines actually reviewed, files skipped and
why), batches, turns, findings; per model call, tokens in, out, cache read and cache write, cost,
whether the cost is known, duration, terminal reason. What the model went to read on its own (files
opened, searches made) was wanted but cannot be measured with the engine's output format, so stage 1
has no column for it. Fields confirmed beyond what run files held: the credential, tokens, duration and
terminal reason per call, commits in the range, lines added and removed, and findings counted by
severity and topic. A "trigger" column was asked for and not built.

**Three tiers of data** (decided by the owner on 2026-12-02: store everything locally, send less the
further the reader is from the project):

| Tier | Who reads it | Holds |
| --- | --- | --- |
| Local database (built) | The user | Everything above, plus file paths, the branch name and, when it can be resolved, the pull request the branch belongs to |
| Team project (not built) | The customer's managers | What the team chose to share, with real names: figures, paths, the branch, the pull request, and for each finding its title and a reference (path, line, link to the pull request). Never finding bodies, which quote code: GitHub stays their source. More if customers ask. Stage 1 stores no titles on the laptop, so titles reach a team store from Actions runs, or from a laptop only after stage 2 adds them; they are the one exception to "only figures travel", and only toward the team's own store, never to Niway |
| Anonymous telemetry (not built) | Niway | Figures only, a placeholder name, and ids that are random UUIDs; no path, branch name, title or finding text |

The two sending tiers are separate streams: Niway's own figures come only from the anonymous one, and
what a team stores is the team's data, not read for Niway's analytics. Every reference between rows is a
UUID. A branch keeps its name locally because the name says what the work was about; it is tied to its
pull request by the head commit (an Actions run knows the number and head commit, a laptop run the
branch and head commit). The public telemetry page is to list, field by field, what each tier sends and
what never leaves the machine, generated from the same allowlist the client uses, so it cannot drift.

**Two kinds of sending** (not built):

| | Anonymous telemetry | Team project |
| --- | --- | --- |
| Who reads it | Niway | The customer's own managers, in the hosted dashboard |
| Who turns it on | Each user, per project | Someone at the customer creates the project and the team joins it |
| Project identity sent | A placeholder name and an id that cannot be matched to a repository | An id all members share, so their rows join into one project |
| Real project name | Never sent | Shown to the customer's managers |

They are modes a team combines, not a fixed pair: keep every laptop log private and send only Actions
runs (the original idea), send both, or send nothing. Each source (each laptop's projects, each
repository's Actions runs) must be switchable on its own. Open: whether a team project's real name is
stored by the receiver or only an id with the name set in the dashboard; what Niway's own view shows for
a team project; whether the shared id in `.wachiman.yml` is the team id. A team that joins a project
chose to be seen together, so "project details never travel" applies to anonymous telemetry only.

**Closed on 2026-12-02:** the anonymous stream sends an upload-only project id, random and never
committed; a failed local write never stops a review (the spill file); a local project is identified by
its remote, as history does, and by the folder of its `.wachiman.yml`, so clones and worktrees of one
repository are one project and a monorepo can hold several.

**Still open then:** which project id an Actions run sends, having no local database; whether plain
Claude Code sessions are ever logged; the stage 2 decisions (the telemetry decisions: opt-in, no account
identifier, installation UUID, allowlisted summary, the Actions non-goal, and the local-mode promise if
it changes; the no-hosted-service rule for a new receiver; the history decisions on what may be sent;
a row identity in the ledger contract); what a team project sends as its id, and whether the shared id
is the team's id.

## Designed, not built: stage 2

Sending anything, to Niway or to a team, is stage 2. It needs its own amendment of the
[telemetry](../features/telemetry.md#decisions) decisions, which today exclude Actions telemetry and any
account identifier. The upload id per project and the unused `shared_id`, `shared_since`, `send`,
`send_from` and `uploaded_at` columns are there so a later upload rewrites no rows. This is the
architecture draft of 2026-12-02 (flows 1, 2, 5 and 7 are built for the laptop; 3, 4 and 6 are not, and
no decision for them is written).

| Where Wachiman runs | Where the log goes |
| --- | --- |
| A laptop | Always a local SQLite database (built). Rows of projects the user enabled are also sent, in batches (not built) |
| GitHub Actions | No local database. Two independent switches: the team's store (dashboard, spend analysis, spend limit) and anonymous telemetry for Niway. Both off: nothing new is recorded; a configured spend ledger still records the run, as today |

Three ids per project keep any later change from rewriting rows: a local id each machine creates and
never changes, an upload-only id that anonymous telemetry sends and that is never committed, and a
shared id committed in `.wachiman.yml` when a team adopts the project.

**Flow 1, a review on a laptop** (built up to the send step): resolve machine, project and root; insert
the run row (target, sizes, versions, state pending); insert each call row pending; call the model;
complete the call row (tokens, cost, duration, reason) or leave it pending if the process dies; repeat
per batch; complete the run row. Then, not built: if the project is enabled to send, the upload flow
runs after the review, never blocking it; otherwise the rows stay local.

**Flow 2, what a run records as its target** (built): a pull request (number, round, head commit), a
branch against its base, one commit, a range of commits, or the uncommitted working tree, plus size
facts (commits, files, lines added and removed, files reviewed, files skipped).

**Flow 3, a run on GitHub Actions** (not built). A runner sends to two places that have nothing to do
with each other, each behind its own switch: team store on, to the team's dashboard, spend analysis and
spend limit; telemetry on, to Niway's own figures; both off, nothing new is recorded and a configured
spend ledger still records.

| | Team store | Anonymous telemetry |
| --- | --- | --- |
| For | The team that owns the repository | Niway |
| Holds | The team tier, with real names | Figures and a placeholder name |
| Exists today | Partly: the spend ledger ([contract](../ledger-api.md)) already reserves before a run, settles after it with the calls, and enforces the limit | No: telemetry excludes CI |

The telemetry decisions rejected the spend ledger as the route for Niway's telemetry because the ledger
knows accounts; that stands. The team store is something else: the customer's own data, under the
customer's account, never read for Niway's figures, and stage 2's decision must say so explicitly. It is
proposed as the spend ledger with more fields, not a third receiver: it already has the repository's
identity, an idempotent record per run and attempt (version 1 cannot tell apart two jobs of one attempt;
see the contract's "Limit of version 1"), and the limit. Its contract promises that no pull request
title or finding text is sent and that it has no field to store one; the team tier's finding titles
break that promise, so stage 2 must change the contract openly, as an opt-in field, not quietly. Open:
which fields the contract gains, and whether a run killed between reserve and settle keeps any cost
(its reservation stays counted; the real amount is lost). Proposed: each call is sent when it ends, so a
cancelled run loses at most the call in flight; the ledger settles once, after the run, with all its
calls, so this needs a contract change, and until then a cancelled run loses its calls. A send that
fails logs a warning and never changes the review result. SQLite is never opened on this path. A
workflow input is the repository owner's explicit yes; the telemetry decision that CI never counts as a
yes must be amended for it. Open: which project id a runner sends, with no local database to hold a
local id or a link; the per-project send flag lives in the local database, so on Actions the workflow
input is the only gate.

**Flow 4, upload in batches without duplicates** (proposed, not built). Modelled on how error-reporting
services such as Sentry work, as far as the public SDK behaviour goes: the client creates the event's
id, keeps a queue on disk, sends in batches, and the server ignores an id it already has.

1. The client selects rows in a final state (`complete` or `failed`) with an empty `uploaded_at`, of
   enabled projects, after the project's send-from date; up to N rows, each with its own UUID, which is
   the row's identity forever on both sides.
2. It posts the batch (bounded size). The receiver inserts new ids and replaces a known id only when the
   incoming state is further along, so a batch sent twice changes nothing and a late completion still
   arrives; on 200 the client sets `uploaded_at` on those rows.
3. On 429 or 503 it obeys `Retry-After` and retries later with growing waits; with no network it leaves
   the rows and the next run tries again. The review never waits on the upload and never fails because
   of it. Only rows of projects marked to send leave the machine.

A pending row is never sent: its figures are not final, and a receiver would count a run in progress as
spend. A row left by a dead process becomes `failed` by the stale-run rule, and a late completion can
still turn it `complete`, so the receiver applies the same forward-only rule. On the machine, any change
to a sent row (a state that moves forward, or run totals recomputed by a late call) clears its
`uploaded_at`, so the next batch sends it again; stage 2 adds an `updated_at` to each row (stage 1 has
none), and for the same state the receiver keeps the later one. Both are stage 2 contract points.

**Flow 5, project identity.** Built: a local project row per repository and root, created once and never
changed, carried by every row. Not built: when `.wachiman.yml` holds a shared id, link the local id to it
with the date the link starts, and resolve rows to it. The owner's cases:

| Case | What happens | Rows rewritten |
| --- | --- | --- |
| A uses it alone, later the company adopts it | A shared id is committed; A's machine links its local id to it; B and C create their local ids and link the same way | None |
| A does not want to send earlier data | The project's "send from" date is set to the day of adoption; older rows stay local | None |
| A, B and C share a project | Each has their own local database; whether the receiver can join their rows depends on which id is sent (flow 6) | None |
| `origin` renamed or removed | Deliberate; no special handling for now | None |
| A fork or a copied `.wachiman.yml` carries the same shared id | Open; proposed: the shared id together with the remote decides, so a different remote is a different project | — |

**Flow 6, what may leave the machine** (not built). The telemetry model is figures that describe no
project: costs, tokens, durations, sizes of changes, versions, model, effort, credential kind, target
kind; never code, paths, remotes, branch names, pull request titles or the project's name. The
placeholder name (for example `acme-api` becomes `singing-frog`) is generated on the machine, so the real
name never travels; the receiver stores the placeholder and the figures, Niway sees the placeholder, and
the user's own view resolves it back locally. Closed on 2026-12-02: anonymous telemetry sends the
upload-only id. Open for stage 2: what a team project sends, and whether the shared id is the team's id
(one candidate, not a decision). The shared id is committed in `.wachiman.yml`, so for a public
repository anyone, the receiver included, can match it to the repository, and a placeholder derived from
it hides nothing:

| Option | Hides the project | Cost |
| --- | --- | --- |
| Send the shared id | No, for any repository whose `.wachiman.yml` the receiver can read | None: rows of A, B and C join into one project |
| Send an upload-only id kept in the local database, never committed | Yes | Each machine has its own, so the receiver cannot tell that A, B and C work on one project unless they share that id some other way |

"Project details never travel" is about anonymous telemetry, which uses the second option. The hosted
dashboard where a customer creates a project and their managers see it needs every member's rows
joined, so it would be the first option, chosen on purpose by that team, if stage 2 adopts it.

**Flow 7, backfill** (built as `wachiman usage import`): each run file is checked against SQLite;
present, it is skipped; absent, its run and calls are inserted, marked imported, with fields the old file
lacks left empty and credential `unknown`. Run by hand and safe to repeat; it was the first load test of
the migrations.

**Flow 8, Reylo measurements:** in the
[usage store build record](2026-12-11-usage-store-build-record.md#how-reylo-was-chosen-2026-12-01-to-2026-12-02).

## The stage 1 design, section by section

The stage 1 spec (2026-12-02, "draft for review", built in the release that shipped the log), kept here
because the code under `src/usage/` cites its sections by name ("usage log record, Forget" and so on).
Everything below is built unless marked otherwise; where the code later differed, the
[feature doc](../features/usage-log.md) and the code win. Since then `memory seed` records its drafting
call too (command `seed`; see Provenance).

### Its decisions, as designed

| # | Decision | Why |
| --- | --- | --- |
| 1 | One database per machine at `<home>/usage.sqlite`, opened in WAL mode with a busy timeout | Cross-project questions are one query; several Wachiman processes write short transactions |
| 2 | The log is mandatory on laptops and holds no code. Run files stay exactly as they are (written by `loop` always, by `local` only with history on, never by `ask`), because they quote code | The owner wants spend never lost; plaintext code on every machine by default was never asked for |
| 3 | A call's row is inserted `pending` before the provider runs and completed after | A killed run still leaves evidence |
| 4 | A failed write never stops or fails a review; the row goes to that process's spill file under `<home>/usage-spill/` and is imported the next time the database opens | The review is the product; the log must not break it |
| 5 | A project is a repository plus a root: the history repository key (normalised `origin`, else the git directory) and the folder that holds the `.wachiman.yml`. Clones and worktrees of one remote are one project; a monorepo with a file in three folders is three projects; a repository with no remote is still a project. Projects can be grouped later without changing rows | The tool follows whatever shape the developer has; the history key makes the backfill map one to one |
| 6 | Each project gets a random upload id, stored only in the database | Stage 2 sends it instead of anything committed; creating it now avoids rewriting rows later |
| 7 | The recorder is an optional dependency of the engine, set only by the laptop entry points | `runProvider` is shared with the Actions path, which must never open SQLite |
| 8 | Queries are `.sql` files loaded through Reylo, built before publishing; migrations are Reylo Migrate | Owner's choice; the runtime preload reads `DATABASE_URL` from the user's shell, so it is not used ([usage store build](../features/usage-store-build.md)) |
| 9 | Rows older than 365 days are pruned (`WACHIMAN_USAGE_DAYS`, as `WACHIMAN_HISTORY_DAYS` for run files); `history --forget` on a repository also deletes the usage rows of every project of that repository, whatever its root, and `--forget --all` deletes them all. Paths and branch names therefore live up to a year, against 30 days for run files: accepted, since they never leave the machine and forget removes them | Owner's value; one forget command must forget everything about a project |
| 10 | Existing run files are imported once, marked `imported` | The owner wants the old data, and it is the first load on the migrations (built as a repeatable command instead) |
| 11 | A value the engine already names (operation, credential, target kind, state) comes from one exported constant that the engine, the recorder and the tests share; the schema does not repeat the list | The first draft invented operation names the engine does not have; a new value must not need a migration |
| 12 | The package moves to the newest Bun (1.4.5 then), as the runtime the consumer gets and the one CI tests on | Owner's call: no reason to stay behind ([development toolchain record](2026-12-12-development-toolchain-record.md#moving-to-145)) |

### Open questions it had

1. Does Reylo's runner sit beside the credential? Answered: yes, inside the built module, which the lab
   showed imports only `bun:sqlite` and reads no environment; the owner accepted it.
2. Files the model opened by itself: not available. `claude -p` runs with `--output-format json`, which
   reports only a turn count; counting them needs the stream format. No column is created for a fact
   that cannot be measured; a later migration adds them when it can be.
3. The first-run notice: one line on standard error the first time the database is created, "Wachiman
   now keeps a local log of what each run costs, on this machine only. Nothing is sent. See
   docs/usage-log.md." Wording was the owner's. Built (`src/usage/notice.ts`, key `notice_shown_at`).

**Out of scope:** any upload, the outbox logic, telemetry and the team store (stage 2; `uploaded_at`
exists and stays empty); GitHub Actions (no row, no file, no import of the store); the shared id in
`.wachiman.yml` and links between projects (columns exist, nothing writes them); moving `wachiman
dashboard` from `index.sqlite` to this database (the old index keeps working untouched); plain Claude
Code sessions outside Wachiman.

**What existed before** (checked in the code then): every model call passed through `runProvider` in
`src/engine.ts`, which builds a `CallCost` (`src/cost.ts`) and prints the `wachiman-cost` line, with
calls that throw recorded at unknown cost; the credential was known per call (`provider.auth`:
`subscription` in local mode, `oauth-token` or `api-key` otherwise); the laptop entry points were
`runLocal`, `runLoop` (which calls `runLocal`) and `runAsk`, and the Actions entry point `review`; a run
knew its base and head commit, the commit count (`LocalRefs.depth`, stored nowhere) and lines added and
removed per file; the home is `wachimanHome(env)`, overridden by `WACHIMAN_HOME`; nothing set WAL or a
busy timeout, and `index.sqlite` was rebuilt whole by `refreshIndex`; the package had no TypeScript
dependency and no build script, and published `src/`.

### Schema

The spec summed itself up as: today a laptop run leaves a record only when it writes a run file, so most spend was never stored; after the change every `local`, `loop` and `ask` writes cost, tokens and size facts to `~/.wachiman/usage.sqlite`, before and after each model call, nothing is sent, and Actions runs are untouched. It drew an entity diagram of six tables (machines, projects, runs, calls, run_files, run_findings; a machine or project has many runs, a run many calls, file rows and finding counts); every column the spec listed exists in the built schema, which added more.

The statement is `src/usage/schema/schema.sql`; the fields are listed for users in
[usage-log.md](../usage-log.md). Design notes it does not show: all ids are UUIDs created on the
machine, times are UTC ISO 8601, money is USD as a real number. `machines` holds at most one row (the
`one` column). `projects.root` is the folder of the `.wachiman.yml` relative to the repository;
`group_name` lets several projects read as one product; `name` is an editable display name that starts
as the repository basename; `upload_id` is the only project id stage 2 may send anonymously;
`shared_id`, `shared_since`, `send` and `send_from` are for stage 2. `runs.round` is the loop round,
else empty; `pid` and `heartbeat_at` are the owning process and the last time it wrote for the run;
`cost_usd` is the sum of the calls whose cost is known and `unknown_cost_calls` counts the calls left
out. `calls.operation` is the engine's operation value, unchanged; `cost_usd` is empty when the cost is
unknown, and the cap the engine counts against budgets for such a call is not stored. `run_files` is
local only and never uploaded anonymously; `run_findings` holds counts only, while titles and bodies stay
in run files; `meta` holds one row per fact about the database (`last_prune_at`, `notice_shown_at`, and
later `forget_generation` and `forget_in_progress`).

No column carries a `CHECK` on a list of names: the names live in exported constants (decision 11). The
engine's operation union became a constant list in `src/cost.ts`, and credential, target kind and state
got the same (`src/usage/constants.ts`); `wachiman ask` therefore records `on-demand`, as its cost line
does. `target_kind` maps from the engine's values: `pull-request`, `working-tree`, and `branch` split by
`LocalRefs.mode` into `branch`, `commit` (`kind: "commit"`) and `range` (`kind: "from"`).

### How a run is recorded

1. The entry point opens the store, loading its module by dynamic import from a path held in a
   constant, so the root type check (which cannot type the `.sql` imports) does not follow it; the types
   the entry points use are in `src/usage/types.ts`, and `test/dependencies.test.ts` checks the loader's
   source for the path. Opening it: create the file with mode 0600 if missing, set `busy_timeout = 2000`
   first (so a second process waits instead of failing), then `journal_mode = WAL`, `synchronous =
   NORMAL` when WAL was granted, and `foreign_keys = ON`, run pending migrations, import spill files,
   and prune. With NORMAL on WAL a commit does not wait for an fsync: it survives a process crash or
   kill, and only power loss or an operating-system crash can drop the last commits, never corrupting the
   file. On the rollback journal NORMAL could corrupt the file on power loss, so there the default FULL
   stays. If the file system refuses WAL (some network home folders do), the store keeps SQLite's default
   journal and goes on: writes are slower under two processes, and one that still fails takes the spill
   path. SQLite ignores `ON DELETE CASCADE` unless `foreign_keys` is on for each connection, so without
   it a deleted run would leave its calls, files and finding counts behind.
   Two processes that open a new database together can each be told it is busy at once, without
   waiting, before it is in WAL mode, and the second one's migration can fail because the first already
   made the tables. So the open retries a busy answer until the busy timeout has passed, and runs the
   migrations again after any other failure, three attempts in all; the second run finds nothing left
   to do. The busy timeout is one deadline for the whole open (WAL, migrations, spill import, stale marks
   and prune together), so a lock that does not clear costs a review at most 2 seconds before the
   recorder spills. Each step, and each line of an imported spill file, gets what is left of that
   deadline as its busy timeout; once it has passed the open stops before the next file, line or step,
   leaves what it did not reach for the next open (a file it was importing stays under its claim name
   with its write time set old enough for the next open to take it at once, and is never renamed back,
   because the writer may have created a new file under the old name; the stale marks and the prune
   wait), and returns a connection set back to the full busy timeout.
   **Off the start-up path.** A review of about 100 ms measured 26 ms slower with the log, so part of the
   open is taken off the review's critical path. `runLocal` starts it after the checks that can throw
   (so its `finally` always closes it) and awaits it only where the run begins. The code in between is
   synchronous, so the store still loads and opens at that await; what runs beside it are the two git
   calls that identify the project, started at the open as child processes, in parallel. The store
   answers from those results; a call that could not start runs again, one that hung does not. With
   `deferTidy` the spill import, stale marks and prune run on the next turn of the event loop, while the
   review waits for its provider, or at close if they have not run; they keep the open's one deadline,
   so what it no longer covers waits for the next open. Each is safe after the run has begun: the stale
   marks skip a run whose process is alive, the prune removes only runs older than the retention, and
   the spill import's upsert only moves a row forward. Neither the timer nor close lets the clean-up
   throw: each step's failure is caught inside it, a failure of its own recovery is caught around it,
   so close never hides the review's result.
2. It resolves the machine row (created once) and the project row (by repository key and root), each
   with `INSERT ... ON CONFLICT DO NOTHING` followed by a `SELECT`, so two processes opening a new
   database together end with one row of each and both use it. Then it inserts the run as `pending` with
   its target and size facts. `runLoop` reviews by calling `runLocal`, so `runLocal` takes an optional
   usage context `{ command, round }`: `runLoop` passes `loop` and the round; without it the run is
   `local`. The git calls that find the repository key and the project root (the git directory, the
   `origin` URL and the top-level folder) share one 2-second budget, and a store runs them once per
   repository folder and config folder. A call that does not finish (a timeout or a spawn failure)
   leaves the identity unresolved: the run is not recorded, one warning is printed, nothing is cached,
   and the next run tries again. A folder that is not a repository is not recorded either, with the
   same warning. A call that finishes with "no remote" is an answer, and the key falls back to the git
   directory's path.
3. `runProvider` asks the recorder for a call id before `provider.run`, which inserts a `pending` call.
   After the call, or in the existing catch for a call that throws, it completes the row from the same
   `CallCost` the cost line uses. For a call that throws, `terminal_reason` is the fixed value
   `no result`, never the error's text, which can quote code; the cost line keeps its text. Any other
   terminal reason a provider reports that is not known is stored as `error`; the known values are
   `success`, `budget`, `turns`, `timeout`, `error` and `no result`.
4. At the end the entry point completes the run: state, stop reason, totals, file rows, finding counts.
   Only counts and file names are stored, never a finding's text. The run is `failed` when the review
   exits non-zero, `complete` otherwise, and keeps the review's stop reason either way.
5. A process that dies leaves `pending` rows (see "Runs that never finished").

### Totals when a cost is unknown

On a call, `cost_usd` is empty when its cost is unknown; on a run, `cost_usd` adds the known calls and
`unknown_cost_calls` counts the rest, so a run keeps its known spend (built: `recompute_run_totals.sql`).
A sum over calls skips the unknown ones, so a bare total would read lower than the truth with no sign of
it. **Designed, not built:** every query that totals cost also returns how many calls had
`cost_known = 0`, the dashboard shows that count beside the figure, and one shared `.sql` query does it
so no screen can forget. On 2026-12-12 no screen reads the log's totals (the dashboard still reads run
files), and the one reader, `todaySpendUsd` in `src/usage/today.ts` for
`WACHIMAN_LOCAL_DAILY_BUDGET_USD`, sums `runs.cost_usd` without the unknown count.

### Forget

Forget is a command the user runs on purpose, so unlike the review path it fails loudly. If the store
cannot be opened, or the delete does not commit, it exits non-zero with the reason and never reports
success; the run files are deleted only after the usage rows are, so a retry finishes both. A database
renamed aside as damaged is not opened; forget names it in its output so the user can delete it.

Spill files are never rewritten, because their writers may still append. Forget first adds one to the
`meta` key `forget_generation` in a write transaction. The spill importer reads that number once, when
its import begins, and checks it again inside each line's transaction; when it changed, the importer
stops the whole import without applying the line (a later file must not be read under the new number),
and releasing its claim tolerates the file being gone. `wachiman usage import` follows the same rule: it
reads the number once before it applies any run and, when a forget moved it, stops, says so on standard
error and exits 1; running the import again finishes it. That check only covers a forget that begins
while an import runs. For one already running, forget also sets the `meta` key `forget_in_progress`
(JSON `{all, repos}`: whether `--all` still has to be forgotten, and the repositories, each as a key and
the absolute `--repo-dir` path that forget used; clearing the last scope deletes the key), in the same
write transaction as the generation bump. Setting and clearing the marker each read, merge and write in
one transaction, so overlapping forgets cannot drop each other's repository. Any non-empty value that is
not a valid `{all, repos}` naming at least one scope (an old or damaged value) is treated as `--all`. The
marker is persistent and does not depend on any process being alive. It is cleared only by a forget that
finishes, meaning the usage rows and then the run files are deleted (`runForget`, after `runHistory`
succeeds): a finished `--all` clears everything, a finished repository forget removes only its own
entry. Every failure after the marker is set (`runHistory` failing or throwing, or the marker not
clearing) leaves it set, and forget says on standard error that some run files may still be on disk and
that `usage import` is refused until the forget is run again and succeeds. When forget set no marker (no
`usage.sqlite`, no spill files) its failure message instead says `usage import` can still import the
remaining run files, so run the forget again first. A second forget while the marker is set works as
any other. `wachiman usage import` refuses to start while the marker is set: it prints on standard error
that a forget did not finish, names each `wachiman history --forget --repo-dir <path>` to run again and,
always, `wachiman history --forget --all` as the way out when that checkout is gone, and exits 1; it
checks the marker again inside each line's transaction, as it does the generation. The marker is set
only when forget opens the database, so a forget on a machine with no `usage.sqlite` and no spill files
sets none. `drainSpill` applies without the check, because forget is the one that moved the number.
Forget then applies every spill file itself, claiming a plain file by rename first so later appends go
to a new file, importing a claimed file in place (a line applied twice changes nothing), and deleting
each file once applied; lines appended after the claim are new data and are not forgotten. Only then
does it delete the repository's projects and their runs in one transaction, and
`usage-spill/rejected.jsonl`. Forget creates `usage.sqlite` only when spill files wait for it.

### Retention setting

`WACHIMAN_USAGE_DAYS` reads like `WACHIMAN_HISTORY_DAYS` (`src/history/store.ts`): a whole number of
days, and `0` keeps forever. An invalid value never stops a review, unlike the history setting: the
store prints one warning and keeps 365.

### Pruning

Deleting old rows on every run would cost a scan each time, so it runs at most once a day: the open reads
`last_prune_at` from `meta`, and when it is missing or more than 24 hours old it deletes runs older than
the retention and writes the new time, in one transaction. Project and machine rows are never pruned.

### Runs that never finished

Every insert or completion of a call also sets the run's `heartbeat_at`. On open, a pending run and its
pending calls become `failed` with `cost_known = 0`, each such call adding one to the run's
`unknown_cost_calls`, when either holds: its `pid` is not a live process; or its `heartbeat_at` is more
than six hours old. The heartbeat catches a dead run whose pid the system gave to another process. A
live run is never caught by it unless one single model call lasts over six hours, because every call
renews the heartbeat; a loop that runs for days is many runs, one per review, each closed when its
review ends.

The pid check can be wrong in one direction that matters: two containers sharing the home folder do not
see each other's processes, so a live run can look dead. That is why the mark is never final. A
completion that arrives for a row already marked `failed` wins: the row becomes `complete` with its real
figures. A row only moves forward, `pending` to `failed` to `complete`, never back. A run's totals are
never added to in place: every change to one of its calls recomputes them from its calls in the same
transaction, so a late completion corrects them. A pending call that arrives under a run already marked
`failed` (a live process that looked dead) is failed by the next mark too, with its run's totals
recomputed.

### When a write fails

When a step throws (cannot open, disk full, still busy after the timeout, damaged file) the recorder
writes the row to a spill file, prints one warning per process on standard error, and returns. Nothing
the log prints ever goes to standard output, because `loop` parses the review's standard output as JSON.
If the spill write also fails, it prints the warning and returns. No path reaches the review's result or
exit code.

- **The store cannot even load** (the dynamic import fails): the entry point catches it, prints the one
  warning, and reviews with no recorder.
- **A lock that does not clear.** Each write waits at most the busy timeout (2 seconds). After the first
  timeout in a process, the recorder stops waiting and spills every later row of that process, so a
  stuck lock costs a review at most 2 seconds.
- **A damaged database.** When SQLite reports the file is not a database or is corrupt, the store renames
  it to `usage.sqlite.damaged-<date>`, creates a new one, prints one warning naming the renamed file, and
  goes on; nothing is deleted, so the user can recover it by hand. Two processes can meet the same
  damaged file: a process renames it only while the file at that path is still the one that failed to
  open, and otherwise opens the new file the other process made. The check and the rename are two
  calls, so a file replaced in the instant between them can still be moved aside; it is renamed, never
  deleted, so it stays recoverable.
- **An unreadable spill line** (cut short by a crash, or invalid JSON) is copied to
  `usage-spill/rejected.jsonl` and skipped; the rest of the file imports normally. A line that is well
  formed but fails to write for a reason other than its own content (a lock, a full disk, an I/O error)
  is not rejected: the import stops, the file stays, and the next open tries it again. A file that cannot
  be read for any reason but being gone also stays for the next open; the files after it are still
  imported.
- **One file per process:** `<home>/usage-spill/<pid>-<uuid>.jsonl`, mode 0600, in a directory with mode
  0700 re-applied on every write, as the history store does. No two processes ever write the same file,
  so nothing can append to a file another process is importing.
- **Each line is the whole row** as it stands at that moment, with its id and state, written with one
  open, append and close. A call's line also carries its run's row, and a run's line carries its project
  and machine rows, so no line depends on another or on what the database already holds.
- **Import is an upsert by id:** a missing id inserts the row; an existing id is replaced only when the
  line's state is further along. Within a line the machine and project are applied first, then the run,
  then the call, which keeps the foreign keys satisfied whatever the order of lines and files. So order
  does not matter, a completion whose insert was lost still creates the row, and importing a file twice
  changes nothing.
- **Which files:** a process imports its own file, and any other file whose `pid` is not alive or that
  is more than 24 hours old. Another process's file is always renamed first, then imported, then deleted
  once every line is in. Each line is its own transaction, because the upsert makes a repeated line
  harmless and the file is deleted only after its last line. The pid check can be wrong (a reused pid,
  or two containers that share the home folder and number their processes separately), and the rename
  makes that harmless: a writer still alive appends by path, so it starts a new file and no line is lost.
- **A project or machine that already exists:** a spilled project row is matched by repository key and
  root, a spilled machine row by being the one machine row. When the database already has it under
  another id (another process created it while this one could not write), the spilled run is pointed at
  the existing row and the spilled id is dropped. The upload id is never taken from a spill line.
- **Two importers, or a crash midway:** the rename gives the file a name no other rename can reach,
  `<pid>-<uuid>.jsonl.<claim-uuid>.importing`, with a new random uuid for each claim, so a claim never
  replaces an earlier one. When two processes try, one rename fails (the file is gone) and that process
  skips the file. A process that dies after the rename leaves a claimed file; any later open imports
  those older than ten minutes in place, counted from the rename (the importer sets the file's modified
  time when it renames it). A claimed file is never renamed back, since the writer may have created a new
  file under the old name; an import that stops early leaves it where it is with its modified time set
  back, so the next open takes it at once. Importing a file twice is harmless because of the upsert.

### Acceptance criteria

| # | Criterion |
| --- | --- |
| AC1 | After `wachiman local` with no history flag and an empty home, `usage.sqlite` exists with one machine, one project, one `complete` run and one `complete` call per provider call, and `history/` is absent |
| AC2 | The run row carries command, target kind, base and head commit, commits, files changed, lines added and removed, Wachiman version, model, effort, and the credential the provider reported |
| AC3 | Each call row's tokens, turns, duration and terminal reason equal the `CallCost` of that call; its cost too when known, else `cost_usd` empty and `cost_known` 0. A call the provider answers with an error result is `complete` with that terminal reason; a call is `failed` only when it throws or its process dies |
| AC4 | A provider that throws leaves a call `failed` with `cost_known = 0`; a process killed during a call leaves a `pending` run and call that the next open, finding the process gone, turns to `failed` with `cost_usd` empty |
| AC5 | With the database path unwritable, the review's output and exit code are identical to a run with a working database, one warning is printed, and the row is in that process's spill file; the next run with a working database imports it once and deletes the file; importing the same file twice leaves one row |
| AC6 | Two runs in two processes on one home at the same time both end with their rows stored |
| AC7 | Two clones and one worktree of the same remote produce one project row; a repository with a `.wachiman.yml` in two folders produces two; a repository with no remote produces one |
| AC8 | `wachiman loop` records one run per review it makes, with `command = loop` and the round; a round the loop retries after a failure leaves two runs with the same round, the first `failed`; `wachiman ask` records one run with `command = ask` |
| AC9 | The GitHub `review` entry point never loads the store module and creates no file under the home. `test/dependencies.test.ts` computes the static import closure: that of `src/engine.ts` and the providers contains no file under `src/usage/` and no `bun:sqlite`; the CLI's closure is checked for `src/usage/` only, because the history index already imports `bun:sqlite`; the laptop entry points load the store by dynamic import |
| AC10 | `wachiman usage import` reads every run file under `history/`, inserts each once with `imported = 1`, leaves fields the file lacks empty with `credential = 'unknown'`, and a second run inserts nothing |
| AC11 | A run older than 365 days (or `WACHIMAN_USAGE_DAYS`) is deleted with its calls by the first open after the daily prune is due; project and machine rows are never pruned. `history --forget` for a repository deletes every project row of that repository, whatever its root, with its runs, calls, file rows and finding counts |
| AC12 | No table holds code, finding titles or finding bodies |
| AC13 | The published package runs with no database reachable and with `DATABASE_URL` set to an unrelated value, without reading it |
| AC14 | The first creation of the database prints the notice once, on standard error; later runs print nothing. With `--format json`, standard output is byte for byte what it was without the log, with the notice and with a write warning |
| AC15 | Deleting a run by prune or forget leaves no row for it in `calls`, `run_files` or `run_findings` |
| AC16 | A pending run whose process is gone, or whose heartbeat is over six hours old, is `failed` after the next open; a run in a live process with a fresh heartbeat stays pending; a completion written to a `failed` row leaves it `complete` |
| AC17 | Every value of the engine's operation, credential and target-kind constants can be written to and read from the database unchanged |

### Units

| # | Unit | Covers | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Toolchain: Bun moved to the newest version, Reylo as a development dependency (and TypeScript 7.1 only if `bun check` cannot type the `.sql` imports), a build that turns the store and its `.sql` files into one plain module, that module in the published files, the dependency test and the dependency-rule amendment | AC13 | Medium: first build step of the package, on a beta compiler | — |
| 2 | Store module `src/usage/`: migrations, open with WAL, timeout and foreign keys, spill files, prune, stale runs | AC5, AC6, AC11 (prune), AC15, AC16 | Medium | 1 |
| 3 | Identity: machine row, project row from the repository key and root, upload id; the shared constants | AC7, AC17 | Low | 2 |
| 4 | Recorder: the optional engine dependency, pending and complete in `runProvider`, run rows in `runLocal`, `runLoop` and `runAsk`, size facts, the Actions guard test | AC1 to AC4, AC8, AC9, AC12 | High: touches the path every review takes | 3 |
| 5 | `wachiman usage import` | AC10 | Low | 3 |
| 6 | Forget, the first-run notice, `docs/usage-log.md`, every reference page that said a laptop run stores nothing unless history is on, the decision record | AC11 (forget), AC14 | Low | 4 |

The build order was the stage 1 plan, deleted when stage 1 shipped (git keeps it). The decisions it
created: the always-on log (amending the history opt-in rule and the local store's run-file record), the
dependency-rule amendment for the build step, Reylo's exact version and its import location, and the
toolchain amendment that moved the consumer runtime to the newest Bun. The telemetry decisions were not
touched, because nothing is sent. All took effect with the release that shipped stage 1.

### Review observations and how each was resolved (2026-12-02)

| # | Observation | Resolution |
| --- | --- | --- |
| 1 | The schema listed operation names the engine does not have | Decision 11: names come from the engine's constants; the schema repeats no list. AC17 |
| 2 | `ON DELETE CASCADE` was relied on but foreign keys were never turned on | `foreign_keys = ON` at every open. AC15 |
| 3 | "Prune once a day" had nowhere to keep the last time | The `meta` table and "Pruning" |
| 4 | The stale-run rule could fail a live run or keep a dead one | A heartbeat replaces a 24-hour rule, and a late completion wins. AC16 |
| 5 | The spill import could lose or misorder lines | One spill file per process, whole-row lines, upsert by id. AC5 |
| 6 | The architecture document still called closed questions open | Updated to the closed answers |
| 7 | Three documents gave two answers to "what is a project" | Decision 5: a repository plus a root, with optional grouping |
| 8 | The announcement said nothing is stored on GitHub Actions | Reworded: no local log on a runner; a configured spend ledger or team store still records the run |
| 9 | Columns existed for facts nothing can measure | Removed; a later migration adds them when they can be filled |
| 10 | The build was an unverified gate | Built and run in a lab |
| 11 | Moving Bun contradicted two decisions while the table said none | Decision 12 named both and what was still untested |
| 12 | The `projects` statement had a table constraint between columns, which SQLite rejects | Moved to the end |
| 13 | AC3 required a cost on calls whose cost is unknown, and no rule said when a call is `failed` | AC3 rewritten with both rules |
| 14 | The base decisions and the architecture listed facts this design cannot record | Both said those facts wait for the stream output format |
| 15 | "pid not alive" assumes every process sees the same pid numbers | Another process's spill file is always renamed before import |
| 16 | WAL can be refused on a network home folder | Fall back to the default journal; the spill path covers the rest |
| 17 | Two code line references were off | Corrected against the code |
| 18 | "One run per round" is false when the loop retries a round | AC8: one run per review, and what a retry leaves |
| 19 | A spilled call could arrive before its run and break the foreign key | Each call line carries its run's row |
| 20 | The stale-run rule trusted a pid check that can be wrong | The mark is never final: a late completion wins |
| 21 | The notice and warnings had no output channel, and `loop` parses standard output | Standard error only. AC14 |
| 22 | "Run files are opt-in" ignored that `loop` always writes them | Summary and decision 2 reworded |
| 23 | Decision and criteria numbers were out of order | Reordered |
| 24 | The spec said `ask` writes a run file with history on | It never does; corrected |
| 25 | "A loop that runs for days stays pending" contradicted one run per review | A long loop is many runs |
| 26 | AC9 misdescribed the dependency test, twice | It already follows static imports; unit 4 reuses that helper |
| 27 | Forget works per repository but a project is a repository plus a root | Decision 9: forget covers every root of the repository |
| 28 | Paths and branch names are kept a year here, 30 days in run files | Decision 9 states it and why it is accepted |
| 29 | The base decisions' field list no longer matched the schema | That list defers to the schema |
| 30 | Forget left the project row, and AC11 disagreed with decision 9 | Forget deletes the project rows too; prune never does |
| 31 | A sum of costs silently skips calls with unknown cost | "Totals when a cost is unknown" (its dashboard half is not built) |
| 32 | Two importers racing, or a crash after the rename, were unspecified | The `.importing` rule |
| 33 | The architecture summary said two ids per project; there are three | Corrected |
| 34 | Reference pages that call history opt-in were not in the update list | Added to unit 6 |
| 35 | `loop` rounds would be recorded as `local`, since `loop` calls `runLocal` | A usage context passed by `runLoop` |
| 36 | Open question 1 was already answered by the lab | Marked answered |
| 37 | A run's cost turned empty when one call's cost was unknown, losing the known spend | `cost_usd` keeps the known sum; `unknown_cost_calls` counts the rest |
| 38 | The spill directory had no permissions | 0700, re-applied on every write |
| 39 | Migrations ran before the busy timeout was set | Timeout first in the open sequence |
| 40 | A spilled run referenced project and machine rows the database might lack | A run's line carries them |
| 41 | Spec and plan disagreed on TypeScript 7.1 and on the notice wording | Both aligned to the plan |
| 42 | Several stage 2 passages were stale | Updated: three ids, the root, the losing-no-call decision, the ledger's settle-once contract, abandoned rows, what stays open for team projects |
| 43 | The plan missed the consumer workflows' Bun pins and the generated file's lint scope, and had an impossible test | Plan, unit 1 and unit 2 corrected |
| 44 | Forget had no failure rule | It fails loudly, deletes usage rows before run files, and covers spill files |
| 45 | A spilled project could collide with one created meanwhile | Matched by repository key and root; the spilled run is re-pointed |
| 46 | The build step contradicted the toolchain rule "no bundle, no build step" | The dependency-rule amendment named it |
| 47 | A killed run's calls were not counted as unknown cost, so it showed $0 as if known | Marking stale calls `failed` adds them to `unknown_cost_calls` |
| 48 | Two processes opening a new database could create two machine rows | One-row constraint and insert-or-ignore, for machine and project |
| 49 | Other stale passages (the "no output" wording, the toolchain header and non-goals, the upload diagram, target kinds, the Reylo base decision, the ledger's storage promise) | Each corrected; the ledger promise is named as a stage 2 change |
| 50 | A late completion left the run's totals wrong | Totals recomputed from the calls on every change |
| 51 | No rule for a damaged database or a broken spill line | Renamed aside and recreated; broken lines kept apart |
| 52 | Layers 3 and 4 could ship in different releases | The plan released the stack together |
| 53 | Retention setting values, a failed dynamic import and a stuck lock were unspecified | "Retention setting" and "When a write fails" |
| 54 | Forget did not cover damaged databases and rejected spill lines | It deletes rejected lines and names damaged files |
| 55 | `calls.files` and `calls.lines` had no source: `CallCost` carries neither | Removed, by the owner's rule for facts nothing fills |
| 56 | Calls failed by the stale rule were not marked `cost_known = 0` | They are |
| 57 | Decisions linked the plan, deleted when stage 1 ships, and gave different moments for taking effect | They link the design; all take effect with the release that ships stage 1 |

## Status unclear (owner to confirm)

- **Unknown-cost count on totals.** The design required every total to carry the count of calls with
  unknown cost, through one shared query; `todaySpendUsd` (the daily laptop budget) sums without it, and
  no screen reads the log's totals yet. Build the shared query when the dashboard moves to the log, or
  drop the rule?
- **Stage 2's open points**, none tracked by an open pull request on 2026-12-12: which project id an
  Actions run sends; whether plain Claude Code sessions are ever logged; what a team project sends as its
  id and whether the shared id is the team's id; how a fork or copied `.wachiman.yml` with the same
  shared id is told apart (proposed: shared id plus remote); which command writes the shared id and what
  a run does before it is merged; whether a team project's real name is stored by the receiver; what
  pruning and forget do with rows not sent yet or already received; how coarse machine specs must be
  before upload; how a batch upload relates to the per-review `wachiman.telemetry/1` summary.
- **Importing the M5 index**, named in the intake's backfill question, was not built; only run files are
  imported. Still wanted?
- **The trigger column.** The base decisions' row contents listed a "trigger" beside the command,
  without defining it; the built schema has `command` and `round` but no trigger. Still wanted, or is
  `command` enough?
