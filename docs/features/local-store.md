---
title: Local store
description: A SQLite index rebuilt from the local history, loop state and pulled ledger files, read only by `wachiman dashboard`, which writes one static page or JSON.
lastVerified: 2026-12-12
paths:
  - src/store/
---

## What it does

The owner wanted to see on the laptop what reviews cost, how many findings they captured, how review
loops behave and how the PR Confidence trial is going. Per-run files are right for listing one
repository's runs and slow for questions across repositories and time, so `wachiman dashboard`
answers from an index. It writes one static HTML file or prints `wachiman.dashboard/1` JSON. A laptop
that never connects a spend ledger sees only one extra line on the page saying how to connect.
Figures, page and exit codes for users: [the local dashboard](../local-dashboard.md). Built as
slice 3 (pull request 189) of [issue 181](https://github.com/niway-dev/wachiman/issues/181).

## How it works

1. `refreshIndex` (`src/store/index.ts`) checks `<home>/index.sqlite`: the schema version
   (`PRAGMA user_version`), `PRAGMA quick_check`, one probe query per table, and a signature of the
   source files stored in the index.
2. Anything off (missing, corrupt, another schema version, older than its sources) deletes and
   rebuilds the whole index by replaying the [history](history.md) run files and `verdicts.jsonl`,
   the [review loop](review-loop.md) state files, and the pulled ledger day files of the
   [spend report](spend-report.md), with Bun's built-in `bun:sqlite` (the package takes no library unless the owner asks, see
   [runtime and dependencies](runtime-and-dependencies.md)).
3. The rebuild writes `index.sqlite.tmp-<pid>`, then renames it into place at mode 0600; a failed
   rebuild leaves the old index. Temporary files a crashed rebuild left for over a day are removed.
   A missing-file error during the scan or replay reruns the refresh once.
4. `dashboard` reads the figures and the spend report from the index and renders `html.ts` (no
   script, `default-src 'none'`) or JSON. One index covers every repository, so the page can compare
   them.

## Contracts

- **The run files stay the record.** The index holds nothing that cannot be rebuilt; deleting it
  loses nothing.
- **Only `dashboard` reads it.** `history`, `local` and `loop` replay the files, and `status` reads the
  ledger day files directly; their output is the same with the index present, deleted or corrupt.
- **Rebuilt, never repaired.** A schema change bumps `INDEX_SCHEMA_VERSION`; another version is
  rebuilt, never read.
- **No public schema for the index.** The tables are internal; only the `--json` output has a
  published schema (`docs/formats/dashboard.v1.schema.json`). No query language.
- **Sends nothing:** no `claude`, no GitHub and no network, unless `--refresh` pulls a connected
  ledger. It enforces no spend limit ([spend limits](spend-limits.md) do).

## Decisions

- **A cache beside the run files, not a new record.** *Rejected:* SQLite as the record replacing the
  run files (the one corruptible file the history design rejected, and it gives up files a developer
  can read and delete by hand); no index, replaying on every call (fine for one repository, but every
  cross-repository question reads every run file); a Python script with its own database (natural
  outside the product, but a runtime the package does not install and a second reader of the run
  format); a hosted dashboard (Wachiman runs no service). *Reopen when:* rebuilding takes long enough
  on real histories that the index must be updated in place; or Bun's built-in SQLite changes in a
  way the version pin cannot absorb.
- **Two SQLite files, kept apart.** The always-on [usage log](../usage-log.md) (`usage.sqlite`) is a
  second record of figures the run files never held (per-call tokens, cost, duration, target, size);
  it is never rebuilt and this index does not read it. This index stays a cache of the run files.
  *Rejected:* one database for both (the usage log would become rebuildable, which it cannot be, or
  the index would become a record). *Reopen when:* the dashboard is moved onto the usage log.

## Gotchas

- **Two readers of the run format** (the history replay and the indexer) share its types; change
  them together.
- **No WAL, no busy timeout:** the index is replaced whole by rename, never written in place.
- **A loop state file that does not parse** is skipped with a warning and the index is stored with a
  signature that never matches, so every call rebuilds and warns until the file is fixed or removed.
- **The loop stop reason and PR Confidence grades** are usually `not recorded`: the loop state keeps
  only `open` or `converged`, and graded reviews run on GitHub, which never writes the local history.
