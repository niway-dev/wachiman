# Local usage log, stage 1: every laptop run is recorded in SQLite

**Status:** draft for review, 2026-12-02. Not built. It turns the laptop part of the
[base decisions](2026-12-02-usage-log-base-decisions.md) into something that can be planned. The flows
are drawn in the [architecture document](2026-12-02-usage-log-architecture.md).

## Summary

Today a laptop run leaves a record only when history is on, so most spend was never stored. After this
change every `wachiman local`, `loop` and `ask` writes its cost, tokens and size facts to
`~/.wachiman/usage.sqlite`, always, before and after each model call. Nothing is sent anywhere. GitHub
Actions runs are not touched.

```mermaid
erDiagram
    machines ||--o{ runs : "ran on"
    projects ||--o{ runs : "belongs to"
    runs ||--o{ calls : "made"
    runs ||--o{ run_files : "touched"
    runs ||--o{ run_findings : "found"

    machines {
        text id PK "random UUID"
        text os
        text arch
        text cpu
        int memory_gb
    }
    projects {
        text id PK "random UUID"
        text repo_key UK "from the git remote"
        text name "editable"
        text upload_id UK "random, never committed"
    }
    runs {
        text id PK "random UUID"
        text project_id FK
        text machine_id FK
        text command "local, loop, ask"
        text target_kind "branch, commit, range, working-tree, pull-request"
        text base_sha
        text head_sha
        int commits
        int files_changed
        int lines_added
        int lines_removed
        text wachiman_version
        text model
        text credential "api-key, oauth-token, subscription, unknown"
        text state "pending, complete, failed"
        real cost_usd
        text started_at
        text ended_at
    }
    calls {
        text id PK "random UUID"
        text run_id FK
        text operation
        text state "pending, complete, failed"
        int turns
        int duration_ms
        int input_tokens
        int output_tokens
        int cache_read_tokens
        int cache_write_tokens
        real cost_usd
        text terminal_reason
    }
    run_files {
        text run_id FK
        text path "local only"
        int lines_added
        int lines_removed
        int reviewed
    }
    run_findings {
        text run_id FK
        text severity
        text topic
        int count
    }
```

The diagram shows the main columns; the full statement is under "Schema". Where each fact comes from in
the code is under "What exists today".

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | One database per machine at `<home>/usage.sqlite`, opened in WAL mode with a busy timeout | Cross-project questions are one query; several Wachiman processes write short transactions | New: "the usage log is always on" |
| 2 | The log is mandatory on laptops and holds no code. Run files stay opt-in and unchanged, because they quote code | The owner wants spend never lost; plaintext code on every machine by default was never asked for | New ADR amends [ADR 0020](../adr/0020-an-opt-in-on-laptop-review-history-with-deterministic-finding-tracking.md) (scope of decision 1) and [ADR 0035](../adr/0035-a-rebuildable-sqlite-index-beside-the-run-files.md) decision 2 |
| 3 | A call's row is inserted as `pending` before the provider runs and completed after | A killed run still leaves evidence | New ADR |
| 4 | A failed write never stops or fails a review. The row is appended to `<home>/usage-spill.jsonl` and imported the next time the database opens | The review is the product; the log must not break it | New ADR |
| 5 | A project is the repository key of ADR 0020 decision 4 (normalised `origin`, else the git directory), so clones and worktrees of one remote are one project | It is what history already uses, so the backfill maps one to one | Reuses ADR 0020 decision 4 |
| 6 | Each project gets a random upload id, stored only in the database | Stage 2 sends it instead of anything committed; creating it now avoids rewriting rows later | New ADR |
| 7 | The recorder is an optional dependency of the engine, set only by the laptop entry points | `runProvider` is shared with the Actions path, which must never open SQLite | New ADR |
| 8 | Queries are `.sql` files loaded through Reylo, built before publishing; migrations are Reylo Migrate | Owner's choice. The runtime preload reads `DATABASE_URL` from the user's shell, so it is not used | Amends [ADR 0002](../adr/0002-typescript-on-bun-zero-dependencies.md): a build step, a new dependency line, and its import location |
| 9 | Rows older than 365 days are pruned; `history --forget` also deletes the project's usage rows | Owner's value. One forget command must forget everything about a project | New ADR; ADR 0020 decision 8 keeps its 30 days for run files |
| 10 | Existing run files are imported once, marked `imported` | The owner wants the old data, and it is the first load on the migrations | none |

## Open questions

1. **Does Reylo's runner sit beside the credential?** The laptop path holds the user's signed-in session.
   ADR 0002 keeps dependencies out of code that sees the key. Unit 1 must show which Reylo modules the
   built output imports at run time, and the ADR 0002 amendment decides if that is acceptable.
2. **Files the model opened by itself.** Not available: `claude -p` runs with `--output-format json`
   (`src/providers/claude-code.ts:236`), which reports only a turn count. Counting them needs the stream
   format. No column is created for a fact that cannot be measured; a later migration adds them when
   it can be.
3. **The first-run notice.** Proposed: one line the first time the database is created, "Wachiman now
   keeps a local log of what each run costs. Nothing is sent. See docs/usage-log.md." Wording is the owner's.

## Out of scope

- Any upload, the outbox logic, telemetry and the team store (stage 2; `uploaded_at` exists and stays empty).
- GitHub Actions: no row, no file, no import of the store.
- The shared id in `.wachiman.yml` and links between projects (columns exist; nothing writes them).
- Moving `wachiman dashboard` from `index.sqlite` to this database. The old index keeps working untouched.
- Plain Claude Code sessions outside Wachiman.

## What exists today (checked in the code)

- Every model call passes through `runProvider` (`src/engine.ts:6065`), which builds a `CallCost`
  (`src/cost.ts:59`) and prints the `wachiman-cost` line. Calls that throw are recorded with unknown cost.
- The credential is already known per call: `provider.auth`, `subscription` in local mode
  (`src/local.ts:463`), `oauth-token` or `api-key` otherwise (`src/providers/claude-code.ts:115`).
- Laptop entry points: `runLocal` (`src/local.ts:572`), `runLoop` (`src/loop/command.ts:243`, which calls
  `runLocal`), `runAsk` (`src/local-ask.ts:146`). The Actions entry point is `review` (`src/engine.ts:4686`).
- A run knows its base and head commit, the commit count (`LocalRefs.depth`, not stored anywhere) and
  lines added and removed per file (`ReviewFile.additions`, `deletions`).
- The home directory is `wachimanHome(env)` (`src/accounts/config.ts:124`), overridden by `WACHIMAN_HOME`.
- Nothing sets WAL or a busy timeout; `index.sqlite` is rebuilt whole by `refreshIndex` (`src/store/index.ts:337`).
- The package has no TypeScript dependency and no build script; it publishes `src/`.

## Schema

All ids are UUIDs created on the machine. Times are UTC, ISO 8601. Money is USD as a real number.

```sql
CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  os TEXT, arch TEXT, cpu TEXT, memory_gb INTEGER
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL UNIQUE,      -- ADR 0020 decision 4
  name TEXT NOT NULL,                 -- editable display name; starts as the repository basename
  upload_id TEXT NOT NULL UNIQUE,     -- random; the only project id stage 2 may send anonymously
  shared_id TEXT, shared_since TEXT,  -- stage 2
  send INTEGER NOT NULL DEFAULT 0, send_from TEXT,  -- stage 2
  created_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  machine_id TEXT NOT NULL REFERENCES machines(id),
  root TEXT NOT NULL DEFAULT '',      -- folder of the .wachiman.yml, relative to the repository
  command TEXT NOT NULL,              -- local | loop | ask
  round INTEGER,                      -- loop round, else NULL
  target_kind TEXT NOT NULL,          -- branch | commit | range | working-tree | pull-request
  pr_number INTEGER, branch TEXT,
  base_sha TEXT, head_sha TEXT,
  commits INTEGER, files_changed INTEGER, lines_added INTEGER, lines_removed INTEGER,
  files_reviewed INTEGER, files_skipped INTEGER,
  wachiman_version TEXT NOT NULL,
  provider TEXT NOT NULL, provider_version TEXT,
  model TEXT, effort TEXT, profile TEXT,
  credential TEXT NOT NULL,           -- api-key | oauth-token | subscription | unknown
  state TEXT NOT NULL,                -- pending | complete | failed
  pid INTEGER,                        -- the process that owns a pending run
  stop TEXT, risk_level TEXT, findings INTEGER,
  cost_usd REAL, cost_known INTEGER,  -- cost_usd is NULL when any call's cost is unknown
  started_at TEXT NOT NULL, ended_at TEXT,
  imported INTEGER NOT NULL DEFAULT 0,
  uploaded_at TEXT
);
CREATE INDEX runs_project_started ON runs(project_id, started_at);
CREATE INDEX runs_head ON runs(head_sha);

CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  operation TEXT NOT NULL,            -- review | verify | ask | comment
  label TEXT, model TEXT,
  files INTEGER, lines INTEGER,
  state TEXT NOT NULL,                -- pending | complete | failed
  turns INTEGER, duration_ms INTEGER,
  input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  cost_usd REAL, cost_known INTEGER, terminal_reason TEXT,  -- cost_usd NULL when unknown; the cap the
                                      -- engine counts against budgets for such a call is not stored
  started_at TEXT NOT NULL, ended_at TEXT,
  uploaded_at TEXT
);
CREATE INDEX calls_run ON calls(run_id);

CREATE TABLE run_files (              -- local only; never uploaded anonymously
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  lines_added INTEGER, lines_removed INTEGER,
  reviewed INTEGER NOT NULL,
  PRIMARY KEY (run_id, path)
);

CREATE TABLE run_findings (           -- counts only; titles and bodies stay in run files
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  severity TEXT NOT NULL, topic TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (run_id, severity, topic)
);
```

`target_kind` maps from today's values: `pull-request`, `working-tree`, and `branch` split by
`LocalRefs.mode` into `branch`, `commit` (`kind: "commit"`) and `range` (`kind: "from"`).

## How a run is recorded

1. The entry point opens the store: create the file with mode 0600 if missing, run pending migrations,
   set `journal_mode = WAL` and `busy_timeout = 2000`, import the spill file if one exists, prune if the
   last prune was more than a day ago.
2. It resolves the machine row (created once) and the project row (by repository key), then inserts the
   run as `pending` with its target and size facts.
3. `runProvider` asks the recorder for a call id before `provider.run`, which inserts a `pending` call.
   After the call, or in the existing catch for a call that throws, it completes the row from the same
   `CallCost` the cost line uses.
4. At the end the entry point completes the run: state, stop reason, totals, file rows, finding counts.
5. A process that dies leaves `pending` rows. The next open marks a pending run and its pending calls as
   `failed` when the run's `pid` is not a live process, or when it started more than 24 hours ago.

When a step throws (cannot open, disk full, still busy after the timeout, damaged file): the recorder
writes the same row as one JSON line to `usage-spill.jsonl`, prints one warning per process, and returns.
If the spill write also fails, it prints the warning and returns. No path reaches the review's result or
exit code.

The spill file is created with mode 0600 and each line is one append, so two processes cannot interleave
within a line. A line is an insert or a completion of a row, with the row's id. To import, a process
renames the file to `usage-spill.importing.<pid>` first, so only one process imports it; it applies the
lines in file order, an insert ignored when the id exists and a completion applied to that id; then it
deletes the renamed file. A renamed file left by a dead process is imported by the next open.

## Acceptance criteria

| # | Criterion |
| --- | --- |
| AC1 | After `wachiman local` with no history flag and an empty home, `usage.sqlite` exists with one machine, one project, one `complete` run and one `complete` call per provider call, and `history/` is absent. |
| AC2 | The run row carries command, target kind, base and head commit, commits, files changed, lines added and removed, Wachiman version, model, effort, and the credential the provider reported. |
| AC3 | Each call row's tokens, cost, turns, duration and terminal reason equal the `wachiman-cost` line of that call. |
| AC4 | A provider that throws leaves a call in state `failed` with `cost_known = 0`; a process killed during a call leaves a `pending` run and call that the next open, finding the process gone, turns to `failed` with `cost_usd` empty. |
| AC5 | With the database path unwritable, the review's output and exit code are identical to a run with a working database, one warning is printed, and the row is in the spill file. The next run with a working database imports it once and empties the file. |
| AC6 | Two runs in two processes on one home at the same time both end with their rows stored. |
| AC7 | Two clones and one worktree of the same remote produce one project row. |
| AC8 | `wachiman loop` records one run per round with `command = loop` and the round number; `wachiman ask` records one run with `command = ask`. |
| AC9 | The GitHub `review` entry point never loads the store module and creates no file under the home. Today's scan in `test/dependencies.test.ts` looks only for two package names, so unit 4 adds a case: the static import closure of `src/engine.ts` and the providers contains no file under `src/usage/` and no `bun:sqlite`; the laptop entry points load the store by dynamic import. |
| AC10 | `wachiman usage import` reads every run file under `history/`, inserts each once with `imported = 1`, leaves fields the file lacks empty with `credential = 'unknown'`, and a second run inserts nothing. |
| AC11 | A run older than 365 days (or `WACHIMAN_USAGE_DAYS`) is deleted with its calls on the next open; `history --forget` for a project deletes its runs, calls, file rows and finding counts. |
| AC12 | No table holds code, finding titles or finding bodies. |
| AC13 | The published package runs with no database reachable and with `DATABASE_URL` set to an unrelated value, without reading it. |
| AC14 | The first creation of the database prints the notice once; later runs print nothing. |

## Units

| # | Unit | Covers | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Toolchain: Reylo and TypeScript 7.1 as development dependencies, a build that turns `.sql` files into plain modules, the built output added to the published files, the dependency test and the ADR 0002 amendment | AC13 | High: first build step of the package, on a beta compiler | — |
| 2 | Store module `src/usage/`: migrations, open with WAL and timeout, the spill file, prune | AC5, AC6, AC11 (prune) | Medium | 1 |
| 3 | Identity: machine row, project row from the repository key, upload id | AC7 | Low | 2 |
| 4 | Recorder: the optional engine dependency, pending and complete in `runProvider`, run rows in `runLocal`, `runLoop` and `runAsk`, size facts, the Actions guard test | AC1 to AC4, AC8, AC9, AC12 | High: touches the path every review takes | 3 |
| 5 | `wachiman usage import` | AC10 | Low | 3 |
| 6 | Forget, the first-run notice, `docs/usage-log.md`, the new ADR | AC11 (forget), AC14 | Low | 4 |

Unit 1 is a gate. If the built output needs Reylo modules that cannot sit beside the credential, or the
build cannot run on the pinned Bun, stop and return to the owner before unit 2: the fallback is the same
schema and `.sql` files run through `bun:sqlite` directly.

## ADRs this creates

- **New:** "The usage log is always on and stays on the machine" (decisions 1 to 7 and 9; amends ADR 0020
  and ADR 0035 as listed).
- **Amendment to ADR 0002:** the build step, Reylo's exact version and its import location.
- ADR 0065 (telemetry) is not touched in this stage, because nothing is sent.

The owner asked for an Opus review before the ADRs are written; they are drafted in unit 6 and unit 1,
after that review.
