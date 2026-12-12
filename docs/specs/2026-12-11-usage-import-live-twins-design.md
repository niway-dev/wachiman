# `usage import` must not duplicate runs the recorder already logged

- **Status:** implemented (2026-12-12). Tracker: [#372](https://github.com/niway-dev/wachiman/issues/372).
- **Decisions:** [the usage log feature doc](../features/usage-log.md#decisions) (`usage import` adds each run file once).

## Summary (one minute)

A run that 1.24.0 recorded live gets a random UUID; the same run's history file carries no id, so
`wachiman usage import` gives it a SHA-256 of the file and inserts a second row. Spend read from the
log is inflated (19 of 211 imported runs, about $3.50, on one machine). The fix has three parts. New
run files carry the live run's id (`usageRunId`), so the import skips them exactly. Older files are
matched by content against live rows (same repository, head commit, finding count, cost, and start
within 2 seconds, each live row used at most once). A new `wachiman usage repair` removes imported rows that
already have a live twin in a log damaged by an earlier import, says how many, and leaves live rows
and run files alone. This unblocks the dashboard issue ([#373](https://github.com/niway-dev/wachiman/issues/373)),
whose spend figures read `runs.cost_usd`.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Run file written by `local` / `loop` | No link to the usage log | Carries `usageRunId`, the live run's id (format stays `wachiman.history-run/1`; the field is optional) |
| `usage import`, file with `usageRunId` | Inserts an imported row | Skipped when that id is in `runs` |
| `usage import`, file without it | Inserts an imported row | Skipped when a live row is its content twin |
| `usage import`, rows waiting in spill files | Not applied first | Applied first, so a live row still in a spill file counts |
| Log already holding twins | Nothing removes them | `wachiman usage repair` removes imported twins of live rows and prints how many and how much spend |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Both fixes of the issue: the id in the file for new runs, content match for old files. | Source: issue #372 ("likely both"). The id is exact but cannot reach files already on disk. | A format change drops optional fields from run files | `docs/features/usage-log.md`, `docs/features/history.md` |
| 2 | The id is an optional top-level field `usageRunId` of the run file; the format string stays `/1`. | Your call. Same rule the run format already uses for `siblings`: an older file simply lacks it. Rejected: `/2` (every reader would have to branch for one optional string). | A reader needs to require it | `docs/features/history.md` |
| 3 | Content key of a twin: same `repo_key`, same non-null `head_sha`, same finding count, `cost_usd` equal within 0.000001, and `started_at` within 2000 ms; live rows are `imported = 0`, `command` in (`local`, `loop`), `state = complete`. One live row twins at most one candidate, nearest start first. | Your call. The issue found these four equal and starts under 0.1 s apart; the cost and finding count tell concurrent lenses apart; one-to-one pairing keeps two identical runs as two rows. A run whose cost is partly unknown does not match, so the rule never hides spend it cannot prove is a duplicate. The 2 s window is wide enough for the 0.1 s seen and narrow enough that equal cost to six decimals needs the same run. Rejected: matching on `started_at` alone (collides for loops); an id-free hash (the file lacks the live id). | A twin is found outside 2 s, or two different runs match | `docs/features/usage-log.md` |
| 4 | Repair is its own command, `wachiman usage repair`, not part of `import`. | Your call. Import only adds today and its page says so; a command that deletes rows should be asked for by name. It reuses the content rule of decision 3 between imported and live rows. Rejected: repairing inside every `import` (silent deletion); a one-time migration (it would run on every machine at upgrade, with no count shown). | Users routinely need it more than once | `docs/features/usage-log.md`, `docs/usage-log.md`, `docs/cli.md` |
| 5 | Repair deletes only imported rows (`imported = 1`) that have a live twin; their calls, files and finding counts go with them by foreign-key cascade. It never touches live rows or run files, and refuses while a forget has not finished, like import. | Source: issue acceptance ("never touches live rows or run files"). | None | `docs/features/usage-log.md` |
| 6 | The import applies the spill files before it matches. | Your call. A live row that only reached a spill file would otherwise be imported and then arrive as a twin. Uses `importSpill`, the path that skips files of live processes and never applies a line over a forget. | Spill handling changes | `docs/features/usage-log.md` |
| 7 | The new queries are plain SQL in `src/usage/admin.ts` and `src/usage/twins.ts`, not new `.sql` files. | Your call. Admin runs only on explicit commands, so it does not need the compiled store; adding `.sql` files would require rebuilding the committed generated module for no gain. | Admin queries are needed by the recorder | none |

## Out of scope

- The dashboard (#373).
- Collapsing duplicates that came from something other than the import (two live rows).
- Backfilling `usageRunId` into run files already on disk (the files are never rewritten).

## Failures this must protect against

- A live row and its run file imported as two rows.
- Two live runs on one head, same millisecond: an import turns them into four, or the matcher collapses them to one.
- A repair that deletes a live row, a run file, or an imported row with no live twin.
- A repair run twice, or after a clean import, changing anything.
- A spill file holding the live row, imported before the row lands.

## Acceptance criteria

- [x] **AC1** A run recorded live with history on is saved with `usageRunId` equal to its `runs.id`; a run with history on and no usage log leaves the field out.
- [x] **AC2** After recording a run live and saving its run file, `usage import` leaves one row for it and counts it as already in the log.
- [x] **AC3** Two live runs on the same head started in the same millisecond with the same findings and cost, then an import of their two files (with or without `usageRunId`): two rows.
- [x] **AC4** A run file without `usageRunId` whose content matches a live row (decision 3) is skipped; one that differs in head, findings, cost or by more than 2 s is imported.
- [x] **AC5** `usage repair` removes the imported twin of a live row, keeps the live row and the total `cost_usd` of the unique runs, prints how many rows and how much spend, and a second repair removes nothing.
- [x] **AC6** `usage repair` leaves an unrelated imported run, every live row and every run file untouched.
- [x] **AC7** A live row only in a spill file is applied before the import matches.
- [x] **AC8** `docs/usage-log.md` "Import what you already have" says what counts as already in the log and documents `usage repair`; `docs/cli.md`, the help page and the feature docs agree.

---

## Root cause (evidence)

- `src/usage/admin.ts` `importedId(run)` is a SHA-256 of the run file's JSON; the import loop skips a file only when `getRunState(id)` finds that id. The recorder's id comes from `newId()` (`randomUUID`) in `beginRun`, and `src/local.ts` calls `usage.begin(...)` then `saveRun(...)` without passing the id on, so the file cannot name its live row.
- Reproduction is a test: insert a live row (`imported = 0`) for a head, write the matching history file, import, and count rows. It gives two rows before the fix.

## How it is proven

Tests in `src/usage/admin.test.ts` (import, repair, spill), `src/history/store.test.ts` or `index.test.ts` (the field is written), and `src/local-usage.test.ts` / `test/` for the recorder id accessor. The original surface (a real 1.24.0 database) is not available here; a database built by the pre-fix import is created in the test by importing files without ids.
