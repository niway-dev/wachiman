# Local usage log, stage 1: every laptop run is recorded in SQLite

**Status:** draft for review, 2026-12-02. Not built. It turns the laptop part of the
[base decisions](2026-12-02-usage-log-base-decisions.md) into something that can be planned. The flows
are drawn in the [architecture document](2026-12-02-usage-log-architecture.md).

## Summary

Today a laptop run leaves a record only when it writes a run file, which `wachiman loop` always does,
`local` does only with history on and `ask` never does, so most spend was never stored. After this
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
        text repo_key "from the git remote"
        text root "folder of .wachiman.yml"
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
| 2 | The log is mandatory on laptops and holds no code. Run files stay exactly as they are (written by `loop` always, by `local` only when history is on, never by `ask`), because they quote code | The owner wants spend never lost; plaintext code on every machine by default was never asked for | New ADR amends [review history](../features/history.md) (scope of "The history is off unless asked for") and [local store](../features/local-store.md#decisions) decision 2 |
| 3 | A call's row is inserted as `pending` before the provider runs and completed after | A killed run still leaves evidence | New ADR |
| 4 | A failed write never stops or fails a review. The row is appended to a spill file of that process under `<home>/usage-spill/` and imported the next time the database opens | The review is the product; the log must not break it | New ADR |
| 5 | A project is a repository plus a root: the repository key of [review history](../features/history.md) (normalised `origin`, else the git directory) and the folder that holds the `.wachiman.yml`. Clones and worktrees of one remote are one project; a monorepo with a file in three folders is three projects; a repository with no remote is still a project. Projects can be grouped later without changing rows | The tool follows whatever shape the developer has. The repository key is what history already uses, so the backfill maps one to one | Reuses ADR 0020 decision 4 |
| 6 | Each project gets a random upload id, stored only in the database | Stage 2 sends it instead of anything committed; creating it now avoids rewriting rows later | New ADR |
| 7 | The recorder is an optional dependency of the engine, set only by the laptop entry points | `runProvider` is shared with the Actions path, which must never open SQLite | New ADR |
| 8 | Queries are `.sql` files loaded through Reylo, built before publishing; migrations are Reylo Migrate | Owner's choice. The runtime preload reads `DATABASE_URL` from the user's shell, so it is not used | Amends [architecture invariants](../architecture.md): a build step, a new dependency line, and its import location |
| 9 | Rows older than 365 days are pruned (`WACHIMAN_USAGE_DAYS` changes the number, as `WACHIMAN_HISTORY_DAYS` does for run files); `history --forget` works on a repository, so it also deletes the usage rows of every project of that repository, whatever its root, and `--forget --all` deletes them all. Paths and branch names therefore live up to a year on the machine, against 30 days for run files: accepted, since they never leave it and forget removes them | Owner's value. One forget command must forget everything about a project | New ADR; [review history](../features/history.md), "Retention is 30 days, pruned only for the repository being written." keeps its 30 days for run files |
| 10 | Existing run files are imported once, marked `imported` | The owner wants the old data, and it is the first load on the migrations | none |
| 11 | A value the engine already names (operation, credential, target kind, state) comes from one exported constant that the engine, the recorder and the tests share. The schema does not repeat the list | The first draft of this spec invented operation names the engine does not have. A new value must not need a migration | none |
| 12 | The package moves to the newest Bun (1.4.5 on this date), as the runtime the consumer gets and the one CI tests on | Owner's call: no reason to stay behind. The lab below ran on it; the engine's own test suite has not been run on it yet, and unit 1 does that first | Amends the [development toolchain](../features/development-toolchain.md) rule that the consumer runtime did not change ([record](../research/2026-12-12-development-toolchain-record.md#moving-to-145)) and the 1.3.4 pin of ADR 0028 |

## Open questions

1. **Does Reylo's runner sit beside the credential?** Answered: yes, inside the built module, which the
   lab showed imports only `bun:sqlite` and reads no environment. The owner accepted it; the
   "The usage store is built ahead of time and committed" decision in [how the usage store is built](../features/usage-store-build.md#decisions) records it.
2. **Files the model opened by itself.** Not available: `claude -p` runs with `--output-format json`
   (`src/providers/claude-code.ts:236`), which reports only a turn count. Counting them needs the stream
   format. No column is created for a fact that cannot be measured; a later migration adds them when
   it can be.
3. **The first-run notice.** Proposed: one line the first time the database is created, "Wachiman now
   keeps a local log of what each run costs, on this machine only. Nothing is sent. See docs/usage-log.md." It goes to standard
   error. Wording is the owner's.

## Out of scope

- Any upload, the outbox logic, telemetry and the team store (stage 2; `uploaded_at` exists and stays empty).
- GitHub Actions: no row, no file, no import of the store.
- The shared id in `.wachiman.yml` and links between projects (columns exist; nothing writes them).
- Moving `wachiman dashboard` from `index.sqlite` to this database. The old index keeps working untouched.
- Plain Claude Code sessions outside Wachiman.

## What exists today (checked in the code)

- Every model call passes through `runProvider` (`src/engine.ts:6065`), which builds a `CallCost`
  (`src/cost.ts:60`) and prints the `wachiman-cost` line. Calls that throw are recorded with unknown cost.
- The credential is already known per call: `provider.auth`, `subscription` in local mode
  (`src/local.ts:463`), `oauth-token` or `api-key` otherwise (`src/providers/claude-code.ts:115`).
- Laptop entry points: `runLocal` (`src/local.ts:572`), `runLoop` (`src/loop/command.ts:243`, which calls
  `runLocal`), `runAsk` (`src/local-ask.ts:146`). The Actions entry point is `review` (`src/engine.ts:4686`).
- A run knows its base and head commit, the commit count (`LocalRefs.depth`, not stored anywhere) and
  lines added and removed per file (`ReviewFile.additions`, `deletions`).
- The home directory is `wachimanHome(env)` (`src/accounts/config.ts:124`), overridden by `WACHIMAN_HOME`.
- Nothing sets WAL or a busy timeout; `index.sqlite` is rebuilt whole by `refreshIndex` (`src/store/index.ts:353`).
- The package has no TypeScript dependency and no build script; it publishes `src/`.

## Schema

All ids are UUIDs created on the machine. Times are UTC, ISO 8601. Money is USD as a real number.

```sql
CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  one INTEGER NOT NULL DEFAULT 1 UNIQUE CHECK (one = 1),  -- at most one row
  created_at TEXT NOT NULL,
  os TEXT, arch TEXT, cpu TEXT, memory_gb INTEGER
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,             -- review history: "The key is the remote, not the clone path."
  root TEXT NOT NULL DEFAULT '',      -- folder of the .wachiman.yml, relative to the repository
  group_name TEXT,                    -- optional; several projects read as one product
  name TEXT NOT NULL,                 -- editable display name; starts as the repository basename
  upload_id TEXT NOT NULL UNIQUE,     -- random; the only project id stage 2 may send anonymously
  shared_id TEXT, shared_since TEXT,  -- stage 2
  send INTEGER NOT NULL DEFAULT 0, send_from TEXT,  -- stage 2
  created_at TEXT NOT NULL,
  UNIQUE (repo_key, root)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  machine_id TEXT NOT NULL REFERENCES machines(id),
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
  pid INTEGER, heartbeat_at TEXT,     -- the owning process, and the last time it wrote for this run
  stop TEXT, risk_level TEXT, findings INTEGER,
  cost_usd REAL NOT NULL DEFAULT 0,   -- sum of the calls whose cost is known
  unknown_cost_calls INTEGER NOT NULL DEFAULT 0,  -- calls left out of cost_usd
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
  operation TEXT NOT NULL,            -- the engine's Operation value, unchanged (src/cost.ts:24)
  label TEXT, model TEXT,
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

CREATE TABLE meta (                   -- one row per fact about the database itself
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);                                    -- keys: last_prune_at, notice_shown_at

CREATE TABLE run_findings (           -- counts only; titles and bodies stay in run files
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  severity TEXT NOT NULL, topic TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (run_id, severity, topic)
);
```

No column carries a `CHECK` on a list of names. The names live in exported constants (decision 11): the
engine's `Operation` union becomes a constant list in `src/cost.ts`, and credential, target kind and
state get the same. `wachiman ask` therefore records `on-demand`, as its cost line does.

`target_kind` maps from today's values: `pull-request`, `working-tree`, and `branch` split by
`LocalRefs.mode` into `branch`, `commit` (`kind: "commit"`) and `range` (`kind: "from"`).

## How a run is recorded

1. The entry point opens the store, loading its module by dynamic import from a path held in a constant, so the root type check (which cannot type the `.sql` imports) does not follow it; the types the entry points use are in `src/usage/types.ts`, and `test/dependencies.test.ts` checks the loader's source for the path. Opening it: create the file with mode 0600 if missing, set `busy_timeout = 2000`
   first (so a second process waits instead of failing), then `journal_mode = WAL`, `synchronous = NORMAL`
   when WAL was granted, and `foreign_keys = ON`, run pending migrations, import spill files, and prune.
   With NORMAL on WAL a commit does not wait for an fsync: it survives a process crash or kill, and only
   power loss or an operating-system crash can drop the last commits, never corrupting the file. On the
   rollback journal NORMAL could corrupt the file on power loss, so there the default FULL stays.
   If the file system refuses WAL (some network home folders do), the store keeps SQLite's default
   journal and goes on: writes are then slower under two processes, and one that still fails takes the
   spill path. SQLite ignores `ON DELETE CASCADE` unless `foreign_keys` is turned on for each connection, so without
   it a deleted run would leave its calls, files and finding counts behind.
   Two processes that open a new database together can each be told it is busy at once, without waiting, before it is in WAL mode, and the second one's migration can fail because the first has already made the tables. So the open retries a busy answer until the busy timeout has passed, and runs the migrations again after any other failure, three attempts in all; the second run finds nothing left to do. The busy timeout is one deadline for the whole open (WAL, migrations, spill import, stale marks and prune together), so a lock that does not clear costs a review at most 2 seconds before the recorder spills. Each step, and each line of an imported spill file, gets what is left of that deadline as its busy timeout; once the deadline has passed the open stops before the next file, line or step, leaves what it did not reach (a file it was importing stays under its claim name with its write time set old enough for the next open to take it at once, and is never renamed back, because the writer may have created a new file under the old name; the stale marks and the prune wait) for the next open, and returns a connection that is set back to the full busy timeout.

   Off the start-up path: a ~100 ms review measured 26 ms slower with the log, so part of the open is
   taken off the review's critical path. `runLocal` starts it after the checks that can throw (so its
   `finally` always closes it) and awaits it only where the run begins. The code in between is
   synchronous, so the store still loads and opens at that await; what runs beside it are the two git
   calls that identify the project, started at the open as child processes, in parallel. The store
   answers them from those results; a call that could not start runs again, one that hung does not. With `deferTidy` the spill import, stale marks and prune run on the next turn of the event
   loop, while the review waits for its provider, or at close if they have not run; they keep the
   open's one deadline, so what it no longer covers waits for the next open. Each is safe after the run
   has begun: the stale marks skip a run whose process is alive, the prune removes only runs older than
   the retention, and the spill import's upsert only moves a row forward. Neither the timer nor close lets
   the clean-up throw: each step's failure is caught inside it, and a failure of its own recovery is
   caught around it, so close never hides the review's result.
2. It resolves the machine row (created once) and the project row (by repository key and root), each
   with `INSERT ... ON CONFLICT DO NOTHING` followed by a `SELECT`, so two processes opening a new
   database together end with one row of each and both use it. Then it
   inserts the run as `pending` with its target and size facts. `runLoop` reviews by calling `runLocal`,
   so `runLocal` takes an optional usage context `{ command, round }`: `runLoop` passes `loop` and the
   round, and without it the run is `local`.
   The git calls that find the repository key and the project root (the git directory, the `origin` URL and the top-level folder) share one 2-second budget, and a store runs them once per repository folder and config folder. A call that does not finish (a timeout or a spawn failure) leaves the identity unresolved: the run is not recorded, one warning is printed, nothing is cached, and the next run tries again. A folder that is not a repository is not recorded either, with the same warning. A call that finishes with "no remote" is an answer, and the key falls back to the git directory's path.
3. `runProvider` asks the recorder for a call id before `provider.run`, which inserts a `pending` call.
   After the call, or in the existing catch for a call that throws, it completes the row from the same
   `CallCost` the cost line uses. For a call that throws, `terminal_reason` is the fixed value `no result`, never the error's text, which can quote code; the cost line keeps its text. Any other `terminal_reason` a provider reports is stored as `error`; the known values are `success`, `budget`, `turns`, `timeout`, `error` and `no result`.
4. At the end the entry point completes the run: state, stop reason, totals, file rows, finding counts. Only counts and file names are stored, never a finding's text. The run is `failed` when the review exits non-zero, `complete` otherwise, and keeps the review's stop reason either way.
5. A process that dies leaves `pending` rows. See "Runs that never finished".

### Totals when a cost is unknown

On a call, `cost_usd` is NULL when its cost is unknown; on a run, `cost_usd` adds the known calls and
`unknown_cost_calls` counts the rest, so a run keeps its known spend. A sum over calls skips the unknown ones, so a bare total would read lower than the truth
with no sign of it. Every query that totals cost also returns how many calls had `cost_known = 0`, and
the dashboard shows that count beside the figure. One shared `.sql` query does it, so no screen can
forget.

### Forget

Forget is a command the user runs on purpose, so unlike the review path it fails loudly. If the store
cannot be opened, or the delete does not commit, it exits non-zero with the reason and never reports
success; the run files are only deleted after the usage rows are, so a retry finishes both. A database
renamed aside as damaged is not opened; forget names it in its output so the user can delete it.

Spill files are never rewritten, because their writers may still append. Forget first adds one to the
`meta` key `forget_generation` in a write transaction. The spill importer reads that number once, when
its import begins, and checks it again inside each line's transaction; when it changed, the importer
stops the whole import without applying the line (a later file must not be read under the new number),
and releasing its claim tolerates the file being gone. `wachiman usage import` follows the same rule: it
reads the number once before it applies any run, and when a forget moved it, stops, says so on standard
error and exits 1; running the import again finishes it. That check only covers a forget that begins while
an import runs. For one that is already running, forget also sets the `meta` key `forget_in_progress`
(JSON `{all, repos}`: whether `--all` still has to be forgotten, and the repositories, each as a key and the
absolute `--repo-dir` path that forget used; clearing the last scope deletes the key), in the same write transaction as the generation bump. Setting and clearing the marker each read,
merge and write in one transaction, so overlapping forgets cannot drop each other's repository. Any
non-empty value that is not a valid `{all, repos}` naming at least one scope (an old or damaged value) is
treated as `--all`. The marker is persistent: it does not depend on any process being alive. It is cleared
only by a forget that finishes, meaning the usage rows and then the run files are deleted (`runForget`,
after `runHistory` succeeds): a finished `--all` clears everything, a finished repository forget removes
only its own entry. Every failure after the marker is set (`runHistory` failing or throwing, or the marker
not clearing) leaves it set, and forget says on standard error that some run files may still be on disk and
that `usage import` is refused until the forget is run again and succeeds. When forget set no marker (no
`usage.sqlite`, no spill files) its failure message instead says `usage import` can still import the
remaining run files, so run the forget again first. A second forget while the marker is set works as any
other. `wachiman usage import` refuses to start while the marker is set: it prints on standard error that
a forget did not finish, names each `wachiman history --forget --repo-dir <path>` to run again and, always,
`wachiman history --forget --all` as the way out when that checkout is gone, and exits 1; it checks the
marker again inside each line's transaction, as it does the generation. The marker is only set when forget
opens the database, so a forget on a machine with no `usage.sqlite` and no spill files sets none.
`drainSpill` applies without the check, because forget is the one that moved the number. Forget then
applies every spill file itself, claiming a plain file by rename first so later appends go to a new
file, importing a claimed file in place (a line applied twice changes nothing), and deleting each file
once applied; lines appended after the claim are new data and are not forgotten. Only then does it
delete the repository's projects and their runs in one transaction, and `usage-spill/rejected.jsonl`.
Forget creates `usage.sqlite` only when spill files wait for it.

### Retention setting

`WACHIMAN_USAGE_DAYS` reads like `WACHIMAN_HISTORY_DAYS` (`src/history/store.ts`; [review history](../features/history.md), "Retention is 30 days, pruned only for the repository being written."
still uses its older name): a whole number of
days, and `0` keeps forever. An invalid value never stops a review, unlike the history setting: the
store prints one warning and keeps 365.

### Pruning

Deleting old rows on every run would cost a scan each time, so it runs at most once a day: the open reads
`last_prune_at` from `meta`, and when it is missing or more than 24 hours old it deletes runs older than
the retention and writes the new time, in one transaction.

### Runs that never finished

Every insert or completion of a call also sets the run's `heartbeat_at`. On open, a pending run and its
pending calls become `failed` with `cost_known = 0`, each such call adding one to the run's `unknown_cost_calls`, when
either holds:

- its `pid` is not a live process; or
- its `heartbeat_at` is more than six hours old. This catches a dead run whose pid the system gave to
  another process. A live run is never caught by it unless one single model call lasts over six hours,
  because every call renews the heartbeat. A loop that runs for days is many runs, one per review, each
  closed when its review ends.

The pid check can be wrong in one direction that matters: two containers sharing the home folder do not
see each other's processes, so a live run can look dead. That is why the mark is never final. A completion that arrives for a row already marked `failed` wins: the row becomes `complete` with its
real figures. A row only moves forward, `pending` to `failed` to `complete`, and never back. A run's
totals (`cost_usd`, `unknown_cost_calls`) are never added to in place: every change to one of
its calls recomputes them from its calls in the same transaction, so a late completion corrects them. A pending call that arrives under a run already marked `failed` (a live process that looked dead) is failed by the next mark too, with its run's totals recomputed.

### When a write fails

When a step throws (cannot open, disk full, still busy after the timeout, damaged file) the recorder
writes the row to a spill file, prints one warning per process on standard error, and returns. Nothing
the log prints ever goes to standard output, because `loop` parses the review's standard output as JSON. If the spill write also
fails, it prints the warning and returns. No path reaches the review's result or exit code.

- **The store cannot even load** (the dynamic import fails): the entry point catches it, prints the
  one warning, and reviews with no recorder.
- **A lock that does not clear.** Each write waits at most the busy timeout (2 seconds). After the first
  timeout in a process, the recorder stops waiting and spills every later row of that process, so a
  stuck lock costs a review at most 2 seconds.

- **A damaged database.** When SQLite reports the file is not a database or is corrupt, the store
  renames it to `usage.sqlite.damaged-<date>`, creates a new one, prints one warning naming the renamed
  file, and goes on; nothing is deleted, so the user can recover it by hand. Two processes can meet
  the same damaged file: a process renames it only while the file at that path is still the one that
  failed to open, and otherwise opens the new file the other process made. The check and the rename are two calls, so a file replaced in the instant between them can still be moved aside; it is renamed, never deleted, so it stays recoverable by hand.
- **An unreadable spill line** (cut short by a crash, or invalid JSON) is copied to
  `usage-spill/rejected.jsonl` and skipped; the rest of the file imports normally. A line that is
  well formed but fails to write for a reason other than its own content (a lock, a full disk, an
  I/O error) is not rejected: the import stops, the file stays, and the next open tries it again. A file that cannot be read for any reason but being gone also stays, and the next open tries it again; the files after it are still imported.

- **One file per process:** `<home>/usage-spill/<pid>-<uuid>.jsonl`, mode 0600, in a directory with
  mode 0700 that is re-applied on every write, as the history store does. No two processes ever
  write the same file, so nothing can append to a file another process is importing.
- **Each line is the whole row** as it stands at that moment, with its id and state, written with one
  open, append and close. A call's line also carries its run's row, and a run's line carries its project and machine rows, so
  no line depends on another or on what the database already holds.
- **Import is an upsert by id:** a line whose id is missing inserts the row; a line whose id exists
  replaces it only when its state is further along (rule above). Within a line, the machine and project are applied first, then the run, then the call, which keeps the foreign keys satisfied whatever the order
  of lines and files. So order does not matter,
  a completion whose insert was lost still creates the row, and importing a file twice changes nothing.
- **Which files:** a process imports its own file, and any other file whose `pid` is not alive or that
  is more than 24 hours old. Another process's file is always renamed first, then imported, then
  deleted once every line is in. Each line is its own transaction, because the upsert makes a
  repeated line harmless and the file is deleted only after its last line. The pid check can be wrong (a reused pid, or two containers
  that share the home folder and number their processes separately), and the rename makes that
  harmless: a writer that is still alive appends by path, so it starts a new file and no line is lost.
- **A project or machine that already exists:** a spilled project row is matched by repository key
  and root, a spilled machine row by being the one machine row. When the database already has it under
  another id (another process created it while this one could not write), the spilled run is pointed
  at the existing row and the spilled id is dropped. The upload id is never taken from a spill line.
- **Two importers, or a crash midway:** the rename gives the file a name no other rename can reach,
  `<pid>-<uuid>.jsonl.<claim-uuid>.importing` with a new random uuid for each claim, so a claim never
  replaces an earlier one. When two processes try, one rename fails (the file is gone) and that process
  skips the file. A process that dies after the rename leaves a claimed file; any later open imports
  those older than ten minutes in place, counted from the rename (the importer sets the file's modified
  time when it renames it). A claimed file is never renamed back, since the writer may have created a
  new file under the old name; an import that stops early leaves it where it is with its modified time
  set back, so the next open takes it at once. Importing a file twice is harmless because of the upsert.

## Acceptance criteria

| # | Criterion |
| --- | --- |
| AC1 | After `wachiman local` with no history flag and an empty home, `usage.sqlite` exists with one machine, one project, one `complete` run and one `complete` call per provider call, and `history/` is absent. |
| AC2 | The run row carries command, target kind, base and head commit, commits, files changed, lines added and removed, Wachiman version, model, effort, and the credential the provider reported. |
| AC3 | Each call row's tokens, turns, duration and terminal reason equal the `CallCost` of that call. Its cost equals it too when the cost is known; when it is not, `cost_usd` is NULL and `cost_known` is 0. A call the provider answers with an error result is `complete` with that terminal reason; a call is `failed` only when it throws or its process dies. |
| AC4 | A provider that throws leaves a call in state `failed` with `cost_known = 0`; a process killed during a call leaves a `pending` run and call that the next open, finding the process gone, turns to `failed` with `cost_usd` empty. |
| AC5 | With the database path unwritable, the review's output and exit code are identical to a run with a working database, one warning is printed, and the row is in that process's spill file. The next run with a working database imports it once and deletes the file; importing the same file twice leaves one row. |
| AC6 | Two runs in two processes on one home at the same time both end with their rows stored. |
| AC7 | Two clones and one worktree of the same remote produce one project row; a repository with a `.wachiman.yml` in two folders produces two; a repository with no remote produces one. |
| AC8 | `wachiman loop` records one run per review it makes, with `command = loop` and the round number; a round the loop retries after a failure leaves two runs with the same round number, the first one `failed`; `wachiman ask` records one run with `command = ask`. |
| AC9 | The GitHub `review` entry point never loads the store module and creates no file under the home. `test/dependencies.test.ts` already computes the static import closure of a file and uses it to keep `chalk` and `@clack/*` out of what the review paths load; unit 4 adds a case with the same helper: the static import closure of `src/engine.ts` and the providers contains no file under `src/usage/` and no `bun:sqlite` (the CLI's closure is checked for `src/usage/` only, because the history index already imports `bun:sqlite`); the laptop entry points load the store by dynamic import. |
| AC10 | `wachiman usage import` reads every run file under `history/`, inserts each once with `imported = 1`, leaves fields the file lacks empty with `credential = 'unknown'`, and a second run inserts nothing. |
| AC11 | A run older than 365 days (or `WACHIMAN_USAGE_DAYS`) is deleted with its calls by the first open after the daily prune is due (it runs at most once a day); project and machine rows are never pruned. `history --forget` for a repository deletes every project row of that repository, whatever its root, with its runs, calls, file rows and finding counts. |
| AC12 | No table holds code, finding titles or finding bodies. |
| AC13 | The published package runs with no database reachable and with `DATABASE_URL` set to an unrelated value, without reading it. |
| AC14 | The first creation of the database prints the notice once, on standard error; later runs print nothing. With `--format json`, standard output is byte for byte what it was without the log, with the notice and with a write warning. |
| AC15 | Deleting a run by prune or forget leaves no row for it in `calls`, `run_files` or `run_findings`. |
| AC16 | A pending run whose process is gone, or whose heartbeat is over six hours old, is `failed` after the next open; a run in a live process with a fresh heartbeat stays pending; a completion written to a `failed` row leaves it `complete`. |
| AC17 | Every value of the engine's operation, credential and target-kind constants can be written to and read from the database unchanged. |

## Units

| # | Unit | Covers | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Toolchain: Bun moved to the newest version, Reylo as a development dependency (and TypeScript 7.1 only if `bun check` cannot type the `.sql` imports), a build that turns the store and its `.sql` files into one plain module, that module added to the published files, the dependency test and the ADR 0002 amendment | AC13 | Medium: first build step of the package, on a beta compiler; the built output itself was checked | — |
| 2 | Store module `src/usage/`: migrations, open with WAL, timeout and foreign keys, spill files, prune, stale runs | AC5, AC6, AC11 (prune), AC15, AC16 | Medium | 1 |
| 3 | Identity: machine row, project row from the repository key and root, upload id; the shared constants | AC7, AC17 | Low | 2 |
| 4 | Recorder: the optional engine dependency, pending and complete in `runProvider`, run rows in `runLocal`, `runLoop` and `runAsk`, size facts, the Actions guard test | AC1 to AC4, AC8, AC9, AC12 | High: touches the path every review takes | 3 |
| 5 | `wachiman usage import` | AC10 | Low | 3 |
| 6 | Forget, the first-run notice, `docs/usage-log.md`, every reference page that says a laptop run stores nothing unless history is on, the new ADR | AC11 (forget), AC14 | Low | 4 |

Unit 1 was first written as a gate with two unknowns. Both were checked in a lab on 2026-12-02, with
`reylo@0.9.0` on Bun 1.4.5, building Reylo's own Bun example through `Bun.build` and the `reylo/esbuild`
plugin:

| Question | Result |
| --- | --- |
| Does the built file need Reylo installed to run? | No. One file ran alone in an empty folder with no `node_modules` |
| What does it import? | Only `bun:sqlite` |
| Does it read `DATABASE_URL` or any environment variable? | No. The text is absent from the file, and it ran the same with the variable unset and set to an unrelated database |
| Does it start a worker thread or load the native engine? | No |
| Size | 125 kB for three queries, almost all of it Reylo's runner, so more queries add little |

So the build does remove the risk found in the preload. What unit 1 still has to settle: where the built
file lives in the package and that the published tarball contains it, that the type check on a beta
TypeScript 7.1 runs in CI, and that the build needs a SQLite file made by `reylo migrate dev` first. If
one of those cannot be made to work, the fallback is the same schema and `.sql` files run through
`bun:sqlite` directly.

## ADRs this creates

- **New:** [the usage log is always on and stays on the machine](../features/usage-log.md#decisions).
  It amends the "The history is off unless asked for" rule of [review history](../features/history.md) and the [local store](../features/local-store.md) feature doc decision 2.
- **Amendment to ADR 0002:** the build step for the store module, Reylo's exact version and where it may
  be imported.
- **Amendment to the [development toolchain](../features/development-toolchain.md)** rule that the consumer runtime did not change, and with it the Bun pin of ADR 0028: the consumer runtime moves to
  the newest Bun.
- The telemetry decisions are not touched in this stage, because nothing is sent.

All of them are proposed and take effect when stage 1 merges. The build order is
the stage 1 plan, which was deleted when stage 1 shipped (git keeps it).

## Review observations and how each was resolved (2026-12-02)

| # | Observation | Resolution |
| --- | --- | --- |
| 1 | The schema listed operation names the engine does not have | Decision 11: the names come from the engine's own constants and the schema repeats no list. AC17 |
| 2 | `ON DELETE CASCADE` was relied on but foreign keys were never turned on | `foreign_keys = ON` at every open. AC15 |
| 3 | "Prune once a day" had nowhere to keep the last time | The `meta` table, and the "Pruning" section |
| 4 | The stale-run rule could fail a live run or keep a dead one | A heartbeat replaces the 24-hour rule, and a late completion wins. "Runs that never finished", AC16 |
| 5 | The spill import could lose or misorder lines | One spill file per process, whole-row lines, upsert by id. "When a write fails", AC5 |
| 6 | The architecture document still called closed questions open | Its notes were updated to the closed answers |
| 7 | Three documents gave two answers to "what is a project" | Decision 5: a repository plus a root, flexible by design, with optional grouping. The other two documents now say the same |
| 8 | The announcement said nothing is stored on GitHub Actions | Reworded: no local log on a runner; a configured spend ledger or team store still records the run |
| 9 | Columns existed for facts nothing can measure | Removed; a later migration adds them when they can be filled |
| 10 | The build was an unverified gate | Built and run in a lab; results under "Units" |
| 11 | Moving Bun contradicted two ADRs while the table said "ADR: none" | Decision 12 now names both and what is still untested |
| 12 | The `projects` statement had a table constraint between columns, which SQLite rejects | Moved to the end |
| 13 | AC3 required a cost on calls whose cost is unknown, and no rule said when a call is `failed` | AC3 rewritten with both rules |
| 14 | The base decisions and the architecture still listed facts this design cannot record | Both now say those facts wait for the stream output format |
| 15 | "pid not alive" assumes every process sees the same pid numbers | Another process's spill file is always renamed before import |
| 16 | WAL can be refused on a network home folder | Fall back to the default journal; the spill path covers the rest |
| 17 | Two code line references were off | Corrected against the code |
| 18 | "One run per round" is false when the loop retries a round | AC8 says one run per review, and what a retry leaves |
| 19 | A spilled call could arrive before its run and break the foreign key | Each call line carries its run's row |
| 20 | The stale-run rule trusted a pid check that can be wrong | Stated why the mark is never final: a late completion wins |
| 21 | The notice and warnings had no output channel, and `loop` parses standard output | Standard error only. AC14 |
| 22 | "Run files are opt-in" ignored that `loop` always writes them | Summary and decision 2 reworded |
| 23 | Decision and criteria numbers were out of order | Reordered |
| 24 | The spec said `ask` writes a run file with history on | It never does; summary and decision 2 corrected |
| 25 | "A loop that runs for days stays pending" contradicted one run per review | Reworded: a long loop is many runs |
| 26 | AC9 misdescribed the dependency test, twice | Checked in the code: it already follows static imports; unit 4 reuses that helper |
| 27 | Forget works per repository but a project is a repository plus a root | Decision 9: forget covers every root of the repository |
| 28 | Paths and branch names are kept a year here, 30 days in run files | Decision 9 states it and why it is accepted |
| 29 | The base decisions' list of fields no longer matched the schema | That list now defers to this schema |
| 30 | Forget left the project row, and AC11 disagreed with decision 9 | AC11: forget deletes the project rows too; prune never does |
| 31 | A sum of costs silently skips calls with unknown cost | "Totals when a cost is unknown": every total carries the count of unknown calls |
| 32 | Two importers racing, or a crash after the rename, were unspecified | "When a write fails": the `.importing` rule |
| 33 | The architecture summary said two ids per project; there are three | Corrected |
| 34 | Reference pages that call history opt-in were not in the update list | Added to unit 6 |
| 35 | `loop` rounds would be recorded as `local`, since `loop` calls `runLocal` | A usage context passed by `runLoop`. "How a run is recorded", step 2 |
| 36 | Open question 1 was already answered by the lab | Marked answered, pointing at the ADR 0002 amendment |
| 37 | A run's cost turned NULL when one call's cost was unknown, losing the known spend | `cost_usd` keeps the known sum; `unknown_cost_calls` counts the rest |
| 38 | The spill directory had no permissions | 0700, re-applied on every write |
| 39 | Migrations ran before the busy timeout was set | Timeout first in the open sequence |
| 40 | A spilled run referenced project and machine rows the database might lack | A run's line carries them |
| 41 | Spec and plan disagreed on TypeScript 7.1 and on the notice wording | Both aligned to the plan |
| 42 | Several stage 2 passages in the base decisions and architecture were stale | Updated: three ids, the root, decision 16, the ADRs written, the ledger's settle-once contract, abandoned rows, and what stays open for team projects |
| 43 | The plan missed the consumer workflows' Bun pins, the generated file's lint scope, and had an impossible test | Plan, unit 1 and unit 2 corrected |
| 44 | Forget had no failure rule | "Forget": it fails loudly, deletes usage rows before run files, and covers spill files |
| 45 | A spilled project could collide with one created meanwhile | Matched by repository key and root; the spilled run is re-pointed |
| 46 | The build step contradicted ADR 0028 decision 1 ("no bundle, no build step") | The ADR 0002 amendment now names it |
| 47 | A killed run's calls were not counted as unknown cost, so it showed $0 as if known | Marking stale calls `failed` adds them to `unknown_cost_calls` |
| 48 | Two processes opening a new database could create two machine rows | One-row constraint and insert-or-ignore, for machine and project |
| 49 | Other stale passages (the usage-log decision "no output", the development-toolchain header and non-goals, flow 4 diagram, target kinds, base decision 9, the ledger's storage promise) | Each corrected; the ledger promise is named as a stage 2 change |
| 50 | A late completion left the run's totals wrong | Totals are recomputed from the calls on every change |
| 51 | No rule for a damaged database or a broken spill line | Renamed aside and recreated; broken lines kept apart |
| 52 | Layers 3 and 4 could ship in different releases | The plan releases the stack together |
| 53 | Retention setting values, a failed dynamic import and a stuck lock were unspecified | "Retention setting" and "When a write fails" |
| 54 | Forget did not cover damaged databases and rejected spill lines | It deletes rejected lines and names damaged files |
| 55 | `calls.files` and `calls.lines` had no source: `CallCost` carries neither | Removed, by the owner's rule for facts nothing fills |
| 56 | Calls failed by the stale rule were not marked `cost_known = 0` | They are |
| 57 | ADRs linked to the plan, which is deleted when stage 1 ships, and gave different moments for taking effect | ADRs link the design; all take effect with the release that ships stage 1 |
