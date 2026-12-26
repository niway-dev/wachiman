---
title: Local review history
description: The opt-in review history on the laptop, how each run is stored, and the `wachiman history` command; how findings are matched across runs is in finding tracking.
lastVerified: 2026-12-26
paths:
  - src/history/index.ts
  - src/history/store.ts
  - src/history/command.ts
  - src/history/types.ts
  - src/local.ts
  - src/cli.ts
---

## What it does

With `--history` (or `WACHIMAN_HISTORY=1`), `wachiman local` keeps each run under `~/.wachiman/history`
and labels every finding as `new` or `open`, and an earlier finding the run did not repeat as
`probably-fixed`, `not-repeated` or `unknown`. `wachiman history` lists those findings and records
your verdict on each. Nothing leaves the machine. Commands: [cli.md](../cli.md#history); guide:
[local review](../local-review.md#keep-a-history-of-your-runs-optional). This page keeps the rules of the store;
how findings are matched and labelled is in [finding tracking](finding-tracking.md).

## How it works

1. `local` reads the history settings before it builds anything. Off, it never opens or creates the store.
2. After the review and before the snapshot is removed, `saveRun` (`src/history/index.ts`) reads the
   repository's earlier runs and the developer's verdicts, and compares only with the runs of its own
   series, one per branch ([finding tracking](finding-tracking.md)).
3. The repository key is `<basename>-<hash8>`, the hash of the credential-stripped `origin` URL, or of the
   common git directory when there is no `origin` (`repositoryKey`, `src/history/store.ts`).
4. [Finding tracking](finding-tracking.md) labels each finding `new` or `open` and settles the earlier
   ones as `probably-fixed`, `not-repeated` or `unknown`. No model is asked.
5. The run is written as one immutable JSON file, `<key>/runs/<time>-<nonce>-<sha7>.json`, through a temp
   file, fsync and rename; it carries its series as an optional `series`. Then runs older than the
   retention are pruned for this repository only.
   The file carries the usage-log id of the run as an optional `usageRunId` (absent when the run was not
   recorded there), so `wachiman usage import` can tell the run is already in the log
   ([usage log](usage-log.md#decisions)).
6. `history` replays the run files in order, then applies the verdicts from the append-only `verdicts.jsonl`
   and prints the state. Verdict words are `correct`, `partial`, `wrong`, `intentional` and `not-important`.
7. `history --forget` deletes one repository's directory (runs, verdicts, loop state `loops/`, memory use
   `memory-use.json`) and the matching usage-log rows, or everything with `--all`.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--history` on `local` | off | Either this flag or `WACHIMAN_HISTORY=1` turns it on | Run files are written and the report gets the labels | Not planned |
| `WACHIMAN_HISTORY=1` | off | Read by `historySettings`; `local` only, never by GitHub mode | Same as `--history` for every run | Not planned |
| `WACHIMAN_HISTORY_DAYS` | `30` | Read only when the history is on; `0` keeps everything; a non-number is an error | Older runs of the written repository are pruned at save time | Not planned |
| `WACHIMAN_HOME` | `~/.wachiman` | Must be absolute; the store is its `history/` child | The store moves with it | Not planned |

## Contracts

- **Off means off:** without the flag or `WACHIMAN_HISTORY=1`, `local` touches nothing under
  `~/.wachiman/history`. GitHub mode never imports `src/history`: it has its own state on the pull request,
  and a runner's home is discarded after the job ([record](../research/2026-12-11-history-record.md#why-github-mode-has-no-history)). The usage log `~/.wachiman/usage.sqlite`
  is a separate store and is still written on every local run, `--history` or not (`src/local-usage.ts`).
- **Local only:** the store has no export, upload or sync (an explicit export would be needed before local
  runs of an owned repository join the benchmarks). Directories are 0700 and files 0600, set on every save.
- **A failed save does not fail a review:** the error is printed as `history: this run was not saved`
  and the review result stands (`src/local.ts`).
- **Unreadable is moved, never overwritten:** a damaged run file is renamed `<name>.unreadable-<seconds>`;
  a file of another `wachiman.history-run/` version is skipped and left in place (`src/history/store.ts`).
- **Verdicts never change a review:** a finding marked `wrong` is still reported when the reviewer repeats it.

## Decisions

- **The history labels; it never changes what is reviewed.** A `--history` run reviews the whole range, like
  any local run. *Rejected:* skipping files whose blob is unchanged since the last run with no finding open,
  which saves most of a second run's cost but changes the batch lists and the prompt, so it breaks parity
  with GitHub mode and needs its own design. *Reopen when:* a run must skip unchanged files and a range
  review cannot meet the need; the [review loop](review-loop.md) met it with range reviews instead.
- **The history is off unless asked for.** The owner's rule for local review is that nothing is kept
  without a choice, and the review text quotes employer code. *Rejected:* on by default with an opt-out
  (keeps code text on disks where the developer did not ask for it). *Reopen when:* the owner asks for a
  default-on history.
- **One immutable file per run; state is replayed, not stored.** A corrupt run loses one run, and no
  command depends on a shared index. *Rejected:* an index file updated on every run (one file every
  command depends on). *Reopen when:* listing a repository becomes slow because of its run count.
- **Runs in parallel share the directory without a lock.** Two worktrees of one repository write one
  history. Each write has its own temp and run file name, a file another process pruned is skipped, and
  pruning keeps a verdict newer than the cutoff and leaves `verdicts.jsonl` alone if it grew meanwhile.
  A residual race remains: a verdict appended between that size check and the rewrite is lost.
  *Rejected:* a lock file (a killed run leaves it behind and blocks the next one). *Reopen when:* a run
  or a verdict is lost to a concurrent write.
- **The key is the remote, not the clone path.** Clones and worktrees of one remote share a history, and
  a moved clone keeps it. *Rejected:* a clone-path key (two worktrees get two histories); a bare hash
  (the directory names become unreadable). *Reopen when:* two clones of one remote must keep separate
  histories.
- **Verdicts are recorded and shown, never used to hide a finding.** A persistent false positive must stay
  visible to be counted. *Rejected:* suppressing `wrong` findings (learned behaviour, which goes through
  the repository memory proposal path). *Reopen when:* the team wants suppression as a reviewed change.
- **Retention is 30 days, pruned only for the repository being written.** It keeps the laptop's copy of
  employer code short-lived without deleting the history of repositories the developer did not touch.
  *Rejected:* pruning every repository on each save (deletes data the developer did not touch); keeping
  everything (code text accumulates). *Reopen when:* the owner sets a different retention policy.
- **Verdicts use the precision words.** A local count stays comparable with the GitHub one
  ([precision](../precision.md)). *Rejected:* a `--reject` flag with its own words (a second vocabulary
  for one judgement). *Reopen when:* the local and GitHub verdict counts need different words.
  Evidence: [record](../research/2026-12-11-history-record.md#the-verdict-vocabulary).
- **The run file format is internal and versioned, with no public schema.** Only this engine reads it,
  and the `ReviewResult` it wraps already has a schema. A change to the line-hash or title-key rule is a
  new format version. *Rejected:* a public JSON Schema (a compatibility promise for an internal file).
  *Reopen when:* another tool must read run files. Evidence: [record](../research/2026-12-11-history-record.md#the-history-file-format).
- **`--forget` removes the usage-log rows too, and keeps the run files if the usage log cannot be
  cleared.** One command clears what a repository left on the laptop, and a failed clear is reported,
  never half done. *Rejected:* forgetting only the history (leaves usage rows for a repository that no
  longer has history). *Reopen when:* the usage log gets its own forget command.

## Gotchas

- Changing a repository's `origin` URL changes its key, so the next run starts an empty history under a
  new directory (`repositoryKey`, `src/history/store.ts`).
- Run files quote your code (mode 0600, 30 days by default): treat them like a `--output` report.
- `--forget` exits 1 and removes nothing when the usage log cannot be cleared; fix it and rerun (`src/usage-admin.ts`).
- `wachiman loop` always turns the history on (`history: true` in `src/loop/command.ts`), whatever
  `--history` or `WACHIMAN_HISTORY` say.
