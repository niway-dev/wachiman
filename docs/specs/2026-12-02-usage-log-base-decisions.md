# Usage log: base decisions (working list)

**Status:** working list, 2026-12-02. It follows the
[intake notes](2026-12-01-always-on-usage-log-notes.md). "Decided" means the owner said it; it is not
built. The ADRs for stage 1 (the local record) are proposed: [the usage log decisions](../features/usage-log.md#decisions)
and its amendments. Those for stage 2 (sending) are not written. "Proposed" is a proposal the owner has not accepted.

## Summary

Wachiman always measures and stores what it spends in a local SQLite database, on every laptop. Sending
it anywhere is a separate, opt-in step, chosen per project. The query layer is Reylo on `bun:sqlite`.

## Decisions

| # | Topic | State | Decision |
| --- | --- | --- | --- |
| 1 | Project identity | Decided | Three ids: the local id and shared id below, and an upload-only id for anonymous telemetry (decision 8). A local id each machine creates for a project (a repository plus the folder of its `.wachiman.yml`; clones and worktrees of one remote share it) and never changes, and a shared id generated once and stored in `.wachiman.yml`, so it is committed and survives clones. The local id is linked to the shared id with the date the link starts, so adopting the shared id later rewrites no row, and a "send from" date keeps earlier rows local. If someone renames or removes `origin`, they did it on purpose and live with the result, for now. Open: which command writes the id (today only `wachiman init` writes that file, it is read from the base commit in Actions and from the merge-base locally, and it accepts six keys), and what a run does before the id is merged. |
| 2 | File layout | Decided | Never inside the repository: the database is not committed and does not travel with the code. One file per machine under the Wachiman home (option A; the owner accepted either). See "File layout". |
| 3 | What the log holds | Decided | Cost rows, not code. What becomes mandatory is this log; whether the run files, which quote code, stay opt-in is part of decision 6. Plus the size facts of each review (see "What a row holds") and the Wachiman version, model and effort of every run, so figures stay comparable as the product changes. |
| 4 | Retention | Decided | One year by default, confirmed by the owner, with `--forget` kept. Open: what pruning and `--forget` do with rows not sent yet, and with rows the receiver already has. |
| 5 | Scope: GitHub Actions | Decided | A runner has no local disk to keep. It has two independent switches. The team store keeps the run for the team's own dashboard, spend analysis and spend limit; it is proposed as the existing spend ledger with more fields. Telemetry sends anonymous figures to Niway. With both off nothing new is recorded; a spend ledger the repository already configured still records the run, as today. Telemetry from Actions reverses the telemetry non-goal "telemetry from Actions runs", its "Opt-in only" decision (CI never counts as a yes) and the CI exclusion in `docs/telemetry-api.md`; a repository says yes with a `telemetry: on` input in its workflow. |
| 6 | Record or copy | Decided | Beside. SQLite is the mandatory record of cost and size, with no code. The JSON run files stay as they are, opt-in, because they quote code. |
| 7 | Row identity and upload | Proposed | See "Upload without duplicates". |
| 8 | What may be uploaded | Decided | The [telemetry decisions](../features/telemetry.md#decisions) are to be amended in stage 2 (not written yet): the usage log may be uploaded after opt-in, for the projects the user enabled. Only figures travel: costs, tokens, durations, sizes of changes, versions. In anonymous telemetry the project's name never does; the receiver gets a generated placeholder name (two words, like `singing-frog`). The user sees real names in their own dashboard. The id that travels with the placeholder is an upload-only random id, never committed. |
| 9 | How Reylo enters | Decided | The owner trusts and adopts Reylo. Queries are built ahead of time into one plain module that the package publishes, so no preload runs beside the key and Actions never load it. A lab build showed the built file imports only `bun:sqlite` and reads no environment variable; see the [stage 1 design](2026-12-02-local-usage-log-design.md). The lab ran on Bun 1.4.5 only; unit 1 repeats it on the pinned Bun and on the floor before merging. This adds the package's first build step; the "The usage store is built ahead of time and committed" decision in [how the usage store is built](../features/usage-store-build.md#decisions) covers it. |
| 10 | Migrations | Decided | Reylo Migrate. |
| 11 | Backfill | Decided | Import the existing run files of every machine. It doubles as the first stress test of the migrations. |
| 12 | Announcement | Decided | Say it plainly: on a laptop everything is stored on your machine and nothing is sent unless you turn it on; on GitHub Actions no local log is kept on the runner; a configured spend ledger or team store still records the run, and anonymous figures are sent only with `telemetry: on`. Present it as a feature, because local data is what lets the user see their own spend. |
| 13 | Telemetry is per project | Decided | Accepting telemetry does not send everything. Each project is marked as allowed to send or not, so a user can send only their own, or only the public ones. |
| 14 | Machine | Decided | A machine UUID, with the machine's specs stored beside it (OS, architecture, CPU, memory). The telemetry decision "No account identifier" bars machine ids, and "A random installation UUID" allows only one random installation UUID that is created on yes and can be reset. This UUID is created always and stored with specs, so it and the specs need the telemetry amendment before either is uploaded; how coarse the specs must be is part of it. |
| 15 | Project shape | Decided in principle | The tool adapts to what the developer has and restricts nothing. Many projects each with Wachiman is fine. Two repositories of one product (an API and a web app) can be linked. See "Hierarchy". |
| 16 | Losing no call | Decided ([the usage log decisions](../features/usage-log.md#decisions) decisions 3 and 4) | See "Losing no call". |
| 17 | Review target | Decided | Each run records what it reviewed: a pull request (number, round, head commit), a branch against its base, one commit, a range, or the uncommitted working tree. A review of a finished pull request and a review of one commit are never mixed in the figures. |
| 18 | Team dashboard | Decided, shape open | A customer can create a project in the hosted product and their managers see it there, with real names. This is a second kind of sending, apart from anonymous telemetry to Niway. See "Two kinds of sending". |

The flows these decisions produce are drawn in the [architecture document](2026-12-02-usage-log-architecture.md).

## What exists today

A run file is one JSON file per review, at `~/.wachiman/history/<repo-key>/runs/<timestamp>-<sha>.json`.
It holds the findings and the cost. It is written only when history is on (and by `wachiman loop`).
`~/.wachiman/index.sqlite` is a cache that `wachiman dashboard` rebuilds from those files; nothing writes
to it during a review. That is why most machines have almost no data.

## What a row holds

This is the list of what was asked for. What stage 1 stores is the schema in the
[stage 1 design](2026-12-02-local-usage-log-design.md); where the two differ, the schema is right.

Per run: project, root, machine, Wachiman version, Claude Code version, model, effort, credential
(`api-key`, `oauth-token`, `subscription`, or `unknown` for an imported run file), command (local, loop, ask), trigger, start and end time.

Size facts of the change, with no code:

- commits in the range, files changed, lines added and removed;
- the final diff the review received: files and lines actually reviewed, and files skipped and why;
- what the model went to read on its own (files opened, searches made): wanted, but not measurable
  with the output format the engine uses today, so stage 1 has no column for it;
- batches, turns, findings.

Per model call: tokens in, out, cache read and cache write, cost, whether the cost is known, duration,
terminal reason.

## File layout

| Option | Where | For | Against |
| --- | --- | --- | --- |
| A. One per machine | `~/.wachiman/usage.sqlite` | One connection, cross-project questions are one query, one place to upload from, one migration | One damaged file affects everything; several processes write at once (SQLite WAL mode handles short writes) |
| B. One per project | `~/.wachiman/projects/<id>/usage.sqlite` | Deleting a project is deleting a folder; damage stays local | Comparing projects opens N files; every migration runs N times; the upload reads N files |

Chosen: A, with the project as a column and the per-project send flag as a column of the project table.

## Hierarchy

1. **Machine:** UUID plus specs.
2. **Project:** the local id of decision 1, the upload-only id, the shared id from `.wachiman.yml` when
   one is linked, a display name the user can edit, and the send flag.
3. **Root:** the folder holding a `.wachiman.yml`. A monorepo with three mini-projects that each have their
   own file is three projects; one file at the top is one project. The tool follows what it finds.
4. **Link (optional):** "this project connects to that one", with a role (frontend, backend, shared), so
   an API and a web app in two repositories read as one product. A group name does the same for a
   workspace of repositories. Never required.
5. **Run**, then **call**.

## Three tiers of data

Decided by the owner on 2026-12-02: store everything locally, and send less the further the reader is
from the project.

| Tier | Who reads it | Holds |
| --- | --- | --- |
| Local database | The user | Everything in "What a row holds", plus file paths, the branch name and, when it can be resolved, the pull request the branch belongs to |
| Team project | The customer's managers | What the team chose to share, with real names: figures, paths, the branch, the pull request, and for each finding its title and a reference (path, line, link to the pull request). Never finding bodies, which quote code: GitHub stays the source for them. More can be added if customers ask. Stage 1 stores no titles on the laptop (the [stage 1 design](2026-12-02-local-usage-log-design.md), AC12), so titles reach a team store from Actions runs, or from a laptop only after stage 2 adds them; they are the one exception to "only figures travel", and only toward the team's own store, never to Niway |
| Anonymous telemetry | Niway | Figures only, a placeholder name, and ids that are random UUIDs. No path, branch name, title or finding text |

The two sending tiers are separate streams. Niway's own figures come only from the anonymous one; what a
team stores for its dashboard is the team's data and is not read for Niway's analytics.

Every reference between rows is a UUID. A branch keeps its name locally because the name says what the
work was about. A branch is tied to its pull request by the head commit: an Actions run knows the pull
request number and the head commit, and a laptop run knows the branch and the head commit.

The public telemetry page lists, field by field, what each tier sends and what never leaves the machine,
and it is generated from the same allowlist the client uses, so the page cannot drift from the code.

Fields confirmed for the log beyond what the run files hold today: the credential, tokens and duration
and terminal reason per call, commits in the range, lines added and removed, and findings counted by severity and topic.

## Two kinds of sending

| | Anonymous telemetry | Team project |
| --- | --- | --- |
| Who reads it | Niway | The customer's own managers, in the hosted dashboard |
| Who turns it on | Each user, per project | Someone at the customer creates the project and the team joins it |
| Project identity sent | A placeholder name and an id that cannot be matched to a repository | An id all members share, so their rows join into one project |
| Real project name | Never sent | Shown to the customer's managers |

These are modes a team combines, not a fixed pair. A team may keep every laptop log to itself and send
only its GitHub Actions runs, which was the original idea; or send both; or send nothing. The design must
let each source (each laptop's projects, each repository's Actions runs) be turned on by itself.

Open: whether a team project's real name is stored by the receiver or only an id with the name set by the
customer in the dashboard; what Niway's own view shows for a team project; and whether the shared id in
`.wachiman.yml` is this team id. A team that joins a project has chosen to be seen together, so the
"project details never travel" claim applies to anonymous telemetry only.

## Upload without duplicates

This is how error-reporting services such as Sentry do it, as far as the public SDK behavior goes: the
client creates the event's id, keeps a queue on disk, sends in batches, and the server ignores an id it
already has. Proposed, the same shape:

- Every run and call gets a UUID when it is created on the machine. That id is the row's identity forever.
- An outbox: each row has an `uploaded_at` that is empty until the server confirms it.
- The client sends batches of bounded size. The server inserts a new id and replaces a known one only when
  its state is further along, so a batch sent twice changes nothing and a late completion still arrives.
- A batch that fails is sent again later, with growing waits; a 429 or 503 is obeyed. The review never
  waits on the upload and never fails because of it.
- Only rows of projects marked to send leave the machine.

## Losing no call

Decided ([the usage log decisions](../features/usage-log.md#decisions) decisions 3 and 4): write the call's row before the model call starts, marked pending, and complete it when the
call ends. A run that crashes or is killed leaves a pending row, which is itself information. Writes are
single short transactions in WAL mode, made by the process that ran the call, before it exits.

Settled: WAL allows one writer at a time, so a second process waits up to a busy timeout. A write that
still fails (busy, disk full, damaged file) never stops a review: the row is appended to a plain spill
file and imported later. The stage 1 design has the detail.

## Reylo: what was checked

- Forked and run on this date with `bun:sqlite`: setup, run, type check and tests pass on `reylo@0.9.0`
  (MIT).
- It requires TypeScript 7.1, which its own README calls beta, for type checking only. This repository
  would move to that version.
- Its bundler plugins read each query's types from a live database while building. For SQLite that is a
  file created by `reylo migrate dev`, cheap in CI. PostgreSQL later needs a real database in CI.
- On Cloudflare Workers with a Durable Object, its docs describe queries on the object's SQLite storage
  and migrations embedded in the bundle. The standard Wrangler bundler takes no plugins, so a Worker needs
  either Vite or a custom build step, and a rule so `.sql` files are not treated as text. Read from its
  docs, then its own example was run locally: type check, six tests inside the Workers runtime and a
  build pass. Not deployed.
- Its runtime preload reads `DATABASE_URL` from the environment and tries to open that database; measured
  figures and the comparison with a build step are in the architecture document.
- Not confirmed: whether an older Cloudflare test pool works with it.

## Closed on 2026-12-02

- The anonymous stream sends an upload-only project id, random and never committed.
- A failed local write never stops a review; the row goes to a spill file and is imported later.
- A local project is identified by its remote, as history does today, and by the folder of its
  `.wachiman.yml`, so clones and worktrees of one repository are one project and a monorepo can hold
  several.

The laptop part is specified in the [stage 1 design](2026-12-02-local-usage-log-design.md).

## Still open

- Which project id an Actions run sends, having no local database.
- Whether plain Claude Code sessions, which the engine does not see, are ever logged.
- The ADRs for stage 2: the telemetry decisions (opt-in, no account identifier, installation UUID, allowlisted summary, the Actions non-goal, and the local-mode promise if the
  published local-mode promise changes), ADR 0001 (a new receiver), ADR 0020 decisions 2 and 8 for
  anything sent, and a row identity in the ledger contract. Stage 1's ADRs are written (see the status line).
- What a team project sends as its id, and whether the shared id is the team's id.
