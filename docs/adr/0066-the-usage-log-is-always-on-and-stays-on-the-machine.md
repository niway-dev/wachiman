# ADR 0066: The usage log is always on and stays on the machine

- **Status:** proposed 2026-12-02. The owner accepted these decisions in the design conversation; none
  is implemented. They take effect with the release that ships stage 1 of the usage log. It amends decision 1 of
  [ADR 0020](0020-an-opt-in-on-laptop-review-history-with-deterministic-finding-tracking.md) and
  decision 2 of [ADR 0035](0035-a-rebuildable-sqlite-index-beside-the-run-files.md). The design it
  follows is the [stage 1 spec](../specs/2026-12-02-local-usage-log-design.md); the wider picture,
  including what may later be sent, is in the [base decisions](../specs/2026-12-02-usage-log-base-decisions.md).
  Amended by [ADR 0075](0075-memory-seed-is-a-memory-source-and-conventions-reach-the-prompt-only-in-scope.md)
  (decision 2: `memory seed`'s drafting call is also recorded); amendment pending implementation in the
  memory seed stack (see the [memory seed issue](https://github.com/niway-dev/wachiman/issues/381)).
- **Date:** 2026-12-02

## Context

A laptop run leaves a record only when it writes a run file: `wachiman loop` always does, `local` only
with `--history`, and `ask` never. Most laptop spend was therefore never stored, and the owner could not
answer what Wachiman costs on their own machines. The run files cannot simply become mandatory: they
quote code, and ADR 0020 keeps them opt-in for that reason.

What is missing is a record of figures, not of review text: tokens, cost, duration and stop reason per
model call, and the size and target of each run. That record has to survive a run that dies, several
Wachiman processes at once, and a disk that refuses a write, without ever changing a review's result.

Why it is not behind a `.wachiman.yml` setting, as [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
asks of new behavior: ADR 0064 covers what could change a consumer's reviews or fail their build. This log
changes no review, nothing on standard output and no exit code, never runs on GitHub Actions, and a write that fails is
only a warning on standard error. A per-repository switch would also bring back the lost spend this ADR
exists to stop.

## Decision

1. **One database per machine**, `<home>/usage.sqlite` (`~/.wachiman` unless `WACHIMAN_HOME`), mode
   0600, never inside a repository. It is opened with WAL, a busy timeout and `foreign_keys = ON`.
2. **Always on for the laptop entry points** (`local`, `loop`, `ask`), with no flag. It holds no code,
   no finding titles and no finding bodies. Run files stay as they are.
3. **A call is recorded before it runs.** Its row is inserted as `pending` before the provider is
   called and completed after. A pending run whose process is gone, or whose heartbeat is over six
   hours old, is marked `failed`; a later completion still wins, because a row only moves forward.
4. **The log never touches the review.** A write that fails goes to a spill file of that process and
   is imported later by id; if that also fails, one warning on standard error. No path reaches the
   review's output or exit code, and nothing the log prints goes to standard output.
5. **A project is a repository plus a root**: the repository key of ADR 0020 decision 4 and the folder
   of the `.wachiman.yml`. Each project also gets a random upload id now, so a later upload rewrites no
   rows.
6. **GitHub Actions never opens the store.** The recorder is an optional dependency that only the
   laptop entry points set, and they load it by dynamic import. A test keeps the store out of the
   static import closure of the engine and the providers.
7. **Names come from the engine.** Operation, credential, target kind and state are exported
   constants shared by the engine, the recorder and the tests; the schema repeats no list.
8. **Retention is 365 days** (`WACHIMAN_USAGE_DAYS`), pruned at most once a day. `history --forget`
   also deletes the usage rows of every project of that repository.
9. **Existing run files are imported once**, marked as imported, with what they lack left empty.
10. **Nothing is sent.** Sending is a later stage and needs its own amendment of
    [ADR 0065](0065-usage-metrics-are-sent-only-after-opt-in-and-never-carry-an-account-identifier.md).

## Alternatives rejected

- **Make the run files mandatory.** They quote code, and plaintext code on every machine by default was
  never asked for.
- **Keep the log opt-in, per machine or per repository (ADR 0064).** That is today's situation, and it is
  why the spend was lost.
- **A JSON lines file instead of SQLite.** Appends are easy, but completing a pending row means a
  rewrite, and every question becomes a full scan in code.
- **Extend `index.sqlite`.** ADR 0035 makes it a cache rebuilt whole from the run files; a record that
  is the only copy of its facts cannot live in a file that is thrown away.
- **One database per repository.** Cross-project questions, the owner's first question, would need one
  query per file, and a database inside the checkout could be committed by mistake.
- **Write only at the end of a run.** A run killed halfway, which is when cost matters most, would leave
  nothing.

## Consequences

- Every laptop run writes a few rows to a local SQLite file; the review itself is unchanged.
- Paths and branch names stay on the machine for up to a year, against 30 days for run files; project
  rows (repository key, root, name) stay until forget. None of it leaves the machine, and forget
  removes it, except a database set aside as damaged, which forget names for the user to delete.
- The package gains a store module built ahead of time (the ADR 0002 amendment of 2026-12-02).
- The local dashboard can answer spend questions across projects from one query.
- Reference pages that say a laptop run stores nothing without `--history` must change in the same
  release.

## Non-goals

- Sending anything, to Niway or to a team. That is stage 2.
- Recording runs on GitHub Actions locally; a runner keeps no disk.
- Logging plain Claude Code sessions that do not go through Wachiman.
- Counting the files the model opened or the searches it made; the output format the engine uses does
  not report them.

## Reopen if

- A write of the log ever changes a review's output or exit code.
- The database of one machine passes 100 MB in a year of normal use.
- Bun drops or breaks `bun:sqlite`.
- The owner decides the log should be opt-in after all.
