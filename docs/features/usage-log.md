---
title: Usage log
description: The always-on SQLite log on the developer's machine that records the cost, tokens and duration of every laptop run, and never touches the review.
lastVerified: 2026-12-22
paths:
  - src/local-usage.ts
  - src/usage-admin.ts
  - src/usage/store.ts
  - src/usage/database.ts
  - src/usage/spill.ts
  - src/usage/identity.ts
  - src/usage/admin.ts
  - src/usage/twins.ts
  - src/usage/constants.ts
  - src/usage/notice.ts
  - src/usage/rows.ts
  - src/usage/types.ts
  - src/usage/schema/schema.sql
  - src/ledger-sync/
---

## What it does

Before the log, a laptop run left a record only when it wrote a run file: `wachiman loop` always did,
`local` only with `--history`, `ask` never, so most laptop spend was never stored. Run files quote
code, so they stay opt-in ([history](history.md)). The usage log keeps figures instead of text: tokens,
cost, duration and stop reason per model call, and the size and target of each run, in one SQLite file
per machine. Every `local`, `loop`, `ask` and `memory seed` run writes a few rows; the review itself is
unchanged. It survives a run that dies, several processes at once and a disk that refuses a write. The
user page, with every stored and never-stored field, is [usage-log.md](../usage-log.md).

## How it works

1. A laptop entry point calls `openUsageRun` (`src/local-usage.ts`), the only module that loads
   `src/usage/`, by dynamic import. It starts the two identity git calls early; they share one
   2-second budget (`GIT_CAP_MS`), and clean-up is deferred off the start-up path (`deferTidy`).
2. The store opens `<home>/usage.sqlite` in a fixed order: busy timeout first (2 s), WAL,
   `synchronous = NORMAL` only when WAL took (`FULL` on a rollback journal), `foreign_keys = ON`;
   a busy file is retried until one 2-second deadline, other failures up to 3 attempts
   (`src/usage/database.ts`). A file that
   cannot be read is renamed `usage.sqlite.damaged-<date>` (with its `-wal` and `-shm`) and a new
   one is started.
3. Each call's row is inserted `pending` before the provider is called and completed after. A pending
   run whose process is gone, or whose heartbeat is over 6 hours old (`STALE_HEARTBEAT_MS`), is marked
   `failed`; a later completion still wins, because states only move forward
   (`pending`, `failed`, `complete`). Run totals are recomputed from the calls.
4. A write that fails goes to that process's spill file, `<home>/usage-spill/<pid>-<uuid>.jsonl`
   (folder 0700, files 0600), and is imported later by id; an importer claims a file by renaming it
   `.importing`, a claim older than 10 minutes counts as abandoned, and a line that cannot be imported
   goes to `rejected.jsonl` (`src/usage/spill.ts`). If the spill fails too, one warning on stderr.
5. Old rows are pruned at most once a day (`last_prune_at`), after `WACHIMAN_USAGE_DAYS` (default 365).
   `history --forget` also deletes the usage rows of every project of that repository; it bumps a
   `forget_generation` and leaves a `forget_in_progress` marker until it finishes, so an import racing
   it stops and `usage import` refuses to start meanwhile.
6. **Opt-in sync from `usage.sqlite`.** `wachiman ledger push` (alias `wachiman sync`) selects
   finished `complete`/`failed` runs with `uploaded_at IS NULL` whose project has `send` enabled
   (or all with mode `all`/`--all`), maps them through the allowlist in
   `src/ledger-sync/payload.ts` and posts batches split by 50 runs and 512 KiB of JSON to
   `POST /v1/ingest` (`src/ledger-sync/push.ts`). Only run ids confirmed in
   `accepted`/`updated`/`duplicate` get `runs.uploaded_at` and the sent calls' `calls.uploaded_at`
   set; calls past 200 per run are dropped from the body, counted and left unmarked.
   `wachiman ledger sync-config` stores `mode`, `auto` and an optional `machineLabel` in
   `<home>/ledger/sync.json` (mode 0600) and toggles `projects.send`. With `auto: true` and
   credentials present, outside `CI`/`GITHUB_ACTIONS`/`DO_NOT_TRACK`, `local`, `ask` and `loop` rounds trigger a
   best-effort sync after closing the usage run, bounded to 10 s; every failure is swallowed or
   logged once and never changes stdout, the review result or exit code. Explicit push is also
   suppressed when `DO_NOT_TRACK` is set.
7. `wachiman usage import` (`src/usage-admin.ts`, `src/usage/admin.ts`) adds each run file under
   `<home>/history/` once, marked imported, with what the file lacks left empty; running it again adds
   nothing. It applies the spill files first, skips a file whose `usageRunId` (the live run's id, written
   into the run file by `local` and `loop`) is in `runs`, and skips an older file that is the content
   twin of a live row (`src/usage/twins.ts`). `wachiman usage repair` deletes imported rows that already
   have a live twin.

## Contracts

- **Nothing reaches the review:** every store call is wrapped so a throw costs one stderr warning and a
  fallback; no path reaches the review's output or exit code, and the log prints nothing to stdout.
  The opt-in auto-sync hook after `local` and `ask` is likewise best-effort, bounded to 10 s, and
  never changes stdout, the review result or exit code (it may add one stderr line on failure).
- **Actions never loads it:** `test/dependencies.test.ts` keeps `src/usage/` out of the static import
  closure of the engine and providers. The build of the store module is in
  [usage store build](usage-store-build.md).
- **Names come from the engine:** commands (`local`, `loop`, `ask`, `seed`), operations (from `src/cost.ts`),
  target kinds, run states and credentials are exported from `src/usage/constants.ts` and shared by the engine, recorder and tests;
  the schema repeats no list. Stop reasons are `success`, `budget`, `turns`, `timeout`, `error`,
  `no result`.

## Decisions

- **One database per machine, never in a repository.** `<home>/usage.sqlite` (`~/.wachiman` unless
  `WACHIMAN_HOME`), mode 0600. *Rejected:* one database per repository (cross-project questions, the
  owner's first, would need a query per file, and a database in the checkout could be committed by
  mistake); a JSON lines file (completing a pending row means a rewrite, every question a full scan);
  extending `index.sqlite` (a cache rebuilt whole from run files cannot hold the only copy of a fact,
  see [local store](local-store.md)). *Reopen when:* one machine's database passes 100 MB in a year of
  normal use, or Bun drops or breaks `bun:sqlite`.
- **Upload source is `usage.sqlite`, never `history/*.json`.** Run files quote code and finding
  text; `usage.sqlite` is always on and holds only figures, closed words and names. A run is only
  sent by an explicit opt-in push or auto sync after a run, through the allowlisted
  `POST /v1/ingest` body; no branch, path, SHA, diff, finding text, email or token is included.
  *Rejected:* uploading run files (would send code); making uploads default or implicit on usage-log
  creation. *Reopen when:* local runs need finding-level verdicts synced, or the log stops holding
  the run fields a ledger needs.
- **Always on for the laptop entry points, no flag, no code.** It holds no code and no finding titles or
  bodies; run files stay as they are. It is exempt from the
  [opt-in rule](repository-settings.md#decisions) because it changes no review, nothing on stdout and no
  exit code, never runs on Actions, and a failed write is only a stderr warning; a per-repository switch
  would bring back the lost spend. *Rejected:* making run files mandatory (they quote code, and
  plaintext code on every machine was never asked for); an opt-in log per machine or repository (the
  old state, and why the spend was lost). *Reopen when:* a log write ever changes a review's output or
  exit code, or the owner decides the log should be opt-in after all.
- **A call is recorded before it runs.** *Rejected:* writing only at the end of a run (a run killed
  halfway, when cost matters most, would leave nothing). *Reopen when:* (proposed) the pending writes
  measurably slow a review.
- **A project is a repository key plus the folder of its `.wachiman.yml`**, the
  [history](history.md) repository key. Each project also gets a random upload id now, so a later
  upload rewrites no rows (`upload_id`, `shared_id` and `send_from` exist and are unused;
  `projects.send` is toggled by `wachiman ledger sync-config`, and `runs.uploaded_at` /
  `calls.uploaded_at` are the sync watermark).
- **Retention is 365 days, and forget reaches the log.** Paths and branch names stay up to a year,
  against 30 days for run files; project rows stay until forget.
- **Import is manual and repeatable**, not the one-time import first planned
  ([record](../research/2026-12-12-usage-log-record.md#what-changed-after-the-decision)).
- **Import never copies a run the log recorded live.** A run file carries the live run's id as an
  optional `usageRunId` (the run format stays `/1`); the import skips a file whose id is in `runs`.
  A file without one is matched to a live row by content: same repository key, same non-null head
  commit, same finding count, cost within $0.000001 and start within 2 seconds, over complete `local`
  and `loop` live rows, each live row used once, nearest start first. A row with an unknown head or
  finding count, a failed live run, or a live run with a call of unknown cost, never matches, so a
  duplicate that cannot be proven stays. Byte-identical run files are one candidate, and a live row that
  a file named by id is not offered to the others. The run files are read first, then the spill files of
  processes that are gone are applied (`local` ends its usage run before it saves the file, so a file
  read first is already in `runs` or in a spill file); the spill file of a process still running is
  skipped, so its live row can arrive later as a twin, which `usage repair` removes. A spill line is
  never applied over a forget.
  *Rejected:* matching on `started_at` alone (concurrent loop lenses collide); a hash of the live row
  (the file never held it). *Reopen when:* a twin is found outside the window, or two different runs
  match.
- **Repair is its own command, `wachiman usage repair`.** It deletes only imported rows (`imported = 1`)
  that have a live twin, by the same rule, and never a live row or a run file; the child tables go by
  cascade. *Rejected:* repairing inside `import` (the import only adds; a silent delete); a one-time
  migration at upgrade (no count shown, runs on every machine). *Reopen when:* users need it more than
  once.
- **Local by default; opt-in sync sends figures only.** The log sends nothing unless the developer
  connects a sync-scoped token and runs `wachiman ledger push`/`sync`, enables a project, or turns
  on `auto`; even then only the allowlisted figures leave the laptop (destination is the ledger the
  user connected, not Niway telemetry), and `DO_NOT_TRACK` blocks all uploads. Not goals: sending
  to Niway or a team; recording Actions runs (a runner keeps no disk); logging plain Claude Code
  sessions outside Wachiman. *Reopen when:* self-serve OAuth device flow ships, or local runs need
  finding-level verdicts synced.

## Gotchas

- A database set aside as damaged is not removed by forget; forget names it for the user to delete.
- Files the model opened and searches it made are not counted: the engine's output format reports
  only turns.
- When the project identity cannot be resolved (not a git repository, or git does not answer within
  2 seconds), the run is not recorded and one warning goes to stderr; the review goes on.
- The local dashboard still reads run files, not this log, so cross-project spend from one query is
  intended, not built; `WACHIMAN_LOCAL_DAILY_BUDGET_USD` does read it (`src/usage/today.ts`).
- A local run uploaded to the ledger is marked with `source: "local"` on `GET /v1/entries`; the
  read side skips it when building Actions rows so it is never double-counted or charged to the
  CI limit. Only ids confirmed by the ingest answer get their `uploaded_at` watermark, so a
  failed or interrupted push resends the rest idempotently.
