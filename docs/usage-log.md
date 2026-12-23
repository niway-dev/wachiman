# The usage log

Every `wachiman local`, `wachiman loop`, `wachiman ask` and `wachiman memory seed` (its drafting call) records what the run cost and how big it
was, in one SQLite file on your machine. You do not turn it on. Nothing in it is sent anywhere unless you connect a sync-scoped ledger token and explicitly run `wachiman ledger push` (or `wachiman sync`) inside a repository with a GitHub `origin` remote (when `DO_NOT_TRACK` is unset); the ledger then accepts and stores the batch only if that repository is linked and approved on your account (`403 not_linked` stores nothing), and even then only the allowlisted figures for that repository leave your machine.

The decisions are in [the usage log feature doc](features/usage-log.md#decisions).
The design is the [stage 1 design in the usage log record](research/2026-12-12-usage-log-record.md#the-stage-1-design-section-by-section).

## What is stored

The log keeps figures and names, never review text. It has these tables.

- **`machines`.** One row for this computer: operating system, architecture, processor name and
  memory in whole gigabytes.
- **`projects`.** One row for each repository and folder of a `.wachiman.yml`: the repository key
  (made from the `origin` URL with credentials removed, or from the git directory when there is no
  remote), the folder of the `.wachiman.yml` relative to the repository, and a display name that
  starts as the repository's folder name. It also holds a random upload id that nothing uses yet.
- **`runs`.** One row for each run. It holds the command (`local`, `loop`, `ask` or `seed`), the loop round,
  what was reviewed (`branch`, `commit`, `range`, `working-tree` or `pull-request`), the branch name
  and the base and head commit, the commit count, files changed, lines added and removed, files
  reviewed and skipped, the Wachiman version, provider, model and effort, the credential
  (`api-key`, `oauth-token`, `subscription` or `unknown`), the state (`pending`, `complete` or
  `failed`), the stop reason, the number of findings, the cost, the start and end times, and the
  `uploaded_at` watermark set only for ids the ledger confirmed on sync.
- **`calls`.** One row for each model call: the operation, model, tokens (input, output, cache read
  and cache write), turns, duration, cost, and why the call ended.
- **`run_files`.** The path of each file in the review, its lines added and removed, and whether it
  was reviewed.
- **`run_findings`.** How many findings there were for each severity and topic. Only counts.
- **`meta`.** Facts about the database itself: when it was last pruned, when the first-run notice was
  shown, and a counter that `history --forget` moves (see [Forget](#forget)).

A call is written as `pending` before the model runs and completed after, so a run that is killed
still leaves its spend. A run whose process is gone, or whose last write is over six hours old, is
marked `failed` the next time the log opens, and each of its unfinished calls counts as a call with
an unknown cost. A later completion for the same run still replaces that mark.

When a call's cost is unknown (the call threw, or its process died), its cost is empty. A run's cost
adds up the calls whose cost is known, and the run keeps a count of the calls it left out. A total
that skips them reads lower than the truth, so a figure computed from the log should carry that
count.

The figures are the same estimates as the `wachiman-cost` line, API-equivalent estimates from
Claude Code, not a bill. See [costs](costs.md).

## What is never stored

- **Code.** No diff, no file content, no prompt, no model answer.
- **Finding titles and bodies.** They quote code, so they stay in the
  [run files](local-review.md#keep-a-history-of-your-runs-optional), and only for runs that write one.
- **Error text.** When a call throws, its reason is the fixed value `no result`, never the error's
  message, which can quote code. Any other reason a provider reports that Wachiman does not know is
  stored as `error`.

File paths and branch names are stored, because they are how you find a run again. Keep that in mind
before you share the file.

## Where it lives

`<home>/usage.sqlite`, where `<home>` is `~/.wachiman` unless `WACHIMAN_HOME` names another folder.
Wachiman creates it with mode 0600, and never inside a repository. SQLite also keeps
`usage.sqlite-wal` and `usage.sqlite-shm` beside it while the file is in use. If the file system
refuses write-ahead logging, Wachiman keeps SQLite's default journal and goes on.

## How long it is kept

365 days. Set `WACHIMAN_USAGE_DAYS` to another whole number of days, or to `0` to keep everything.
A value that is not a whole number never stops a review: Wachiman prints one warning and keeps 365.

Deleting old rows on every run would cost a scan each time, so pruning runs at most once a day: when
the log opens and its last prune is missing or over 24 hours old, it deletes runs older than the
limit, with their calls, files and finding counts. Project and machine rows are never pruned. The
prune can wait for a later run when the database is busy.

## Forget

`wachiman history --forget` deletes what Wachiman keeps for the repository you are in. It
also covers the usage log: every project row of that repository, whatever its folder, with its runs,
calls, file rows and finding counts. `--all` does the same for every repository, together with all of
`~/.wachiman/history`. Neither deletes the `usage.sqlite` file, the machine row, or the
`notice_shown_at` entry, so the notice does not come back.

Forget is a command you run on purpose, so it fails loudly. If the log cannot be opened or the
delete does not commit, it exits 1 with the reason and the run files are kept. It deletes the usage
rows before the run files, so running it again finishes both.

Rows that were waiting in spill files (see below) would otherwise come back, so forget first applies
every spill file and removes it, then deletes the rows. It also removes `usage-spill/rejected.jsonl`.
A line a running review appends after that is new data and is kept. Forget creates `usage.sqlite` only
when spill files are waiting for it.

If the database was damaged, Wachiman renamed it to `usage.sqlite.damaged-<date>` and created a new
one. Forget does not open that file. It names it in its output, so you can delete it yourself.

To remove everything by hand instead, with no Wachiman running, delete `usage.sqlite`,
`usage.sqlite-wal` and `usage.sqlite-shm`, and the `usage-spill/` folder: a spill file left behind
would bring its rows back on the next run. Or use `wachiman history --forget --all`.

## Import what you already have

`wachiman usage import` reads every run file under `<home>/history/` and adds each one to the log
once, marked as imported. What a run file does not hold is left empty, and its credential is
`unknown`. A run file does not say which command wrote it or what kind of target it reviewed, so
`command` is `local` for every imported run, and the target kind comes from the run's change
(`working-tree`, `pull-request`, otherwise `branch`). Running it again adds nothing. A record that
cannot be mapped is skipped and named on standard error; the rest still import, and the command
prints how many it imported, how many were already there and how many it skipped. A run file that
cannot be parsed at all is renamed to `<file>.unreadable-<time>`, and a file written by another
version of Wachiman is warned about and left in place, as `wachiman history` does; neither is counted
as skipped. If a `history --forget` runs while the import is going, the import stops, says so on
standard error and exits 1; run it again to finish. While a forget has not finished, `usage import` refuses to
start: it says so on standard error, names the `wachiman history --forget --repo-dir <path>` to run again (and
`wachiman history --forget --all` for when that checkout is gone) and exits 1. A forget
that fails after it removed the usage rows (for example, a run folder it cannot delete) leaves
that block in place, even after the process exits, because some run files may still be on disk and an import
would bring them back. Run the same forget again until it succeeds; that lifts the block. If the forget
failed before `usage.sqlite` existed there is no block, so run the forget again before any import.

### What counts as already in the log

A run is not imported when the log already holds it. That is true of a run you imported before, and
of a run Wachiman recorded live when it ran, which a run file would otherwise copy:

- **A run file written by this version or a later one** names the live run it came from. If the log has
  that run, the file is skipped. This is exact.
- **An older run file** carries no such name, so it is compared with the live runs by content. It is
  skipped when a live run of the same repository has the same head commit, the same number of
  findings and the same cost (to within a millionth of a dollar), and started within two seconds of
  it. Each live run matches at most one file, so two reviews of one commit that ran at the same moment
  stay two runs. A live run that failed, or whose cost is partly unknown, never matches, so the import
  never drops spend it cannot show is a duplicate.
- Before it compares, the import applies any [spill files](#when-a-write-fails) so a live run that was
  still waiting there counts.

### Repair a log that already has duplicates

An import made on 1.24.0, after reviews that version had already recorded, copied those reviews into
the log a second time, and spend totals read from `runs` count them twice.
`wachiman usage repair` deletes each imported run that has a live twin by the rule above, with its
calls, files and finding counts, and prints how many runs it deleted and how much spend they had added.
It never touches a live run or a run file, it deletes nothing else, and running it again deletes
nothing. It refuses to start while a `history --forget` has not finished, like the import. Run it once
on a machine that imported while the live log was on; after it, `wachiman usage import` is safe to run again.

## When a write fails

A failed write never changes a review's output or exit code. Nothing the log prints goes to
standard output, because `loop` reads that output as JSON.

- If the log cannot be written (the file is locked for over two seconds, the disk is full, the file
  is damaged), the run's row is appended to a spill file,
  `<home>/usage-spill/<pid>-<id>.jsonl`, in a folder with mode 0700 and files with mode 0600. Wachiman
  prints one warning on standard error. The next run that can open the database imports the file
  and deletes it. Importing the same file twice changes nothing.
- After the first lock timeout in a process, that process stops waiting and spills every later row,
  so a stuck lock costs a review at most about two seconds.
- A line in a spill file that cannot be read (cut short by a crash, or not JSON) is copied to
  `<home>/usage-spill/rejected.jsonl` and skipped. The rest of the file imports.
- A damaged database is renamed to `usage.sqlite.damaged-<date>` and a new one is created. Nothing is
  deleted, so you can recover the old file by hand.

## The first-run notice

The first time the log is created, Wachiman prints one notice on standard error that it keeps this
log on your machine and sends nothing. It does not print it again, unless a damaged database was replaced by a new one. If the log is locked when the notice would be recorded, it waits for a later run. With `--format json`, standard
output is exactly what it was without the log.

## What it does not do

- **It sends nothing by default.** There is no upload, no background sync and no network request until you connect a sync-scoped token and explicitly run `wachiman ledger push`/`sync` inside a repository with a GitHub `origin` remote (non-GitHub repositories are refused locally before any request, and unlinked or unapproved GitHub repositories are refused by the ledger with `403 not_linked`, storing nothing). An uploaded batch contains only allowlisted figures for that repository, never code, paths, branches, commits, finding text or tokens; local runs reach the ledger with `source: "local"` and never count against its CI limits.
- **GitHub Actions never writes it.** The review that runs in a workflow does not load the log and
  creates no file under the Wachiman home. A configured [spend ledger](ledger-api.md) still records
  those runs, as before.
- **It does not replace the run files.** `wachiman local --history`, `wachiman loop` and
  `wachiman history` work as they did. The [dashboard](local-dashboard.md) still reads the run
  files, not the usage log.
