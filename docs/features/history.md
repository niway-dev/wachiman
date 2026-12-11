---
title: Local review history
description: The opt-in review history on the laptop, the deterministic matching that labels findings new, open, probably fixed or not repeated, and the history command.
lastVerified: 2026-12-11
paths:
  - src/history
  - src/local.ts
  - src/cli.ts
---

## What it does

With `--history` (or `WACHIMAN_HISTORY=1`), `wachiman local` keeps each run under `~/.wachiman/history`
and labels every finding as `new` or `open`, and an earlier finding the run did not repeat as
`probably-fixed`, `not-repeated` or `unknown`. `wachiman history` lists those findings and records
your verdict on each. Nothing leaves the machine. Commands: [cli.md](../cli.md#history); guide:
[local review](../local-review.md#keep-a-history-of-your-runs-optional). This page keeps the rules behind them.

## How it works

1. `local` reads the history settings before it builds anything. Off, it never opens or creates the store.
2. After the review and before the snapshot is removed, `saveRun` (`src/history/index.ts`) reads the
   repository's earlier runs and the developer's verdicts.
3. The repository key is `<basename>-<hash8>`, the hash of the credential-stripped `origin` URL, or of the
   common git directory when there is no `origin` (`repositoryKey`, `src/history/store.ts`).
4. `reconcile` (`src/history/match.ts`) matches each finding to an open tracked finding by path, then by
   line hash, then by topic and title key. No model is asked. A rename is followed through
   `previous_filename`. A `line: 0` finding has no line hash, so it matches by topic and title only.
   A settled finding that matches again becomes `open` with a `reopened` count.
5. Unmatched tracked findings are settled only when their file was reviewed and the last head they were seen
   at is an ancestor of this run's head. A finding with a cited line is `probably-fixed` when that line is gone
   from the new head, and `not-repeated` when it is still there. A `line: 0` finding settles by blob SHA: a
   changed file is `probably-fixed`, an unchanged one `not-repeated`. Anything else stays `unknown`.
6. The run is written as one immutable JSON file under `<key>/runs/`, through a temp file, fsync and rename.
   Then runs older than the retention are pruned for this repository only.
7. `history` replays the run files in order, then applies the verdicts from the append-only `verdicts.jsonl`
   and prints the state. Verdict words are `correct`, `partial`, `wrong`, `intentional` and `not-important`.
8. `history --forget` deletes one repository's directory (runs, verdicts, loop state `loops/`, memory use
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
  `~/.wachiman/history`. GitHub mode never imports `src/history`. The usage log `~/.wachiman/usage.sqlite`
  is a separate store and is still written on every local run, `--history` or not (`src/local-usage.ts`).
- **Local only:** the store has no export, upload or sync (an explicit export would be needed before local
  runs of an owned repository join the benchmarks). Directories are 0700 and files 0600, set on every save.
- **A failed save does not fail a review:** the error is printed as `history: this run was not saved`
  and the review result stands (`src/local.ts`).
- **Partial coverage never settles a finding:** a file outside the expected batch, a skip, a path scope
  or a usage stop leaves its findings `unknown`. Working-tree runs settle nothing, because a working tree
  has no ancestor relation to a commit.
- **Unreadable is moved, never overwritten:** a damaged run file is renamed `<name>.unreadable-<seconds>`;
  a file of another `wachiman.history-run/` version is skipped and left in place (`src/history/store.ts`).
- **Verdicts never change a review:** a finding marked `wrong` is still reported when the reviewer repeats it.

## Decisions

- **The history labels; it never changes what is reviewed.** A `--history` run reviews the whole range, like
  any local run. *Rejected:* skipping files whose blob is unchanged since the last run with no finding open,
  which saves most of a second run's cost but changes the batch lists and the prompt, so it breaks parity
  with GitHub mode and needs its own design. *Reopen when:* the owner wants a history run to skip unchanged
  files (the review-loop proposal asks for it).
- **The history is off unless asked for.** The owner's rule for local review is that nothing is kept
  without a choice, and the review text quotes employer code. *Rejected:* on by default with an opt-out
  (keeps code text on disks where the developer did not ask for it). *Reopen when:* the owner asks for a
  default-on history.
- **One immutable file per run; state is replayed, not stored.** A corrupt run loses one run, and no
  command depends on a shared index. *Rejected:* an index file updated on every run (one file every
  command depends on). *Reopen when:* listing a repository becomes slow because of its run count.
- **The key is the remote, not the clone path.** Clones and worktrees of one remote share a history, and
  a moved clone keeps it. *Rejected:* a clone-path key (two worktrees get two histories); a bare hash
  (the directory names become unreadable). *Reopen when:* two clones of one remote must keep separate
  histories.
- **Identity is by content, not by line number or model judgement.** Any edit above a finding shifts its
  line, and a model rewords titles between runs. *Rejected:* path plus line plus topic (every finding
  looks new after an unrelated edit); title only (rewording flips a defect between `new` and
  `probably-fixed`); a model deciding sameness (paid, and not reproducible). *Reopen when:* the verdicts
  show the same defect labelled `new` run after run.
- **The line hash ignores topic; the title key does not.** The model's topic for one line flips between
  runs (a real run saw `bug` and `cleanup` on one line). The title key is weaker, so it keeps the topic
  check. *Rejected:* a topic check on both tiers (the same line is reported as new). *Reopen when:* a
  line match takes a different defect on the same line, or `not-repeated` counts on real repositories show
  the two tiers mislabel often enough that a third tier (context lines, or a model judgement) pays for itself.
- **A finding is settled only on its own line of history.** The key has no branch, so a finding seen on
  another branch says nothing about this one. *Rejected:* settling without the ancestor check (a finding
  seen on a feature branch would read as fixed on main). *Reopen when:* the key gains a branch.
- **Verdicts are recorded and shown, never used to hide a finding.** A persistent false positive must stay
  visible to be counted. *Rejected:* suppressing `wrong` findings (learned behaviour, which goes through
  the repository memory proposal path). *Reopen when:* the team wants suppression as a reviewed change.
- **Retention is 30 days, pruned only for the repository being written.** It keeps the laptop's copy of
  employer code short-lived without deleting the history of repositories the developer did not touch.
  *Rejected:* pruning every repository on each save (deletes data the developer did not touch); keeping
  everything (code text accumulates). *Reopen when:* the owner sets a different retention policy.
- **`--forget` removes the usage-log rows too, and keeps the run files if the usage log cannot be
  cleared.** One command clears what a repository left on the laptop, and a failed clear is reported,
  never half done. *Rejected:* forgetting only the history (leaves usage rows for a repository that no
  longer has history). *Reopen when:* the usage log gets its own forget command.

## Gotchas

- Changing a repository's `origin` URL changes its key, so the next run starts an empty history under a
  new directory (`repositoryKey`, `src/history/store.ts`).
- A line only identifies a finding when its text is at least 8 characters without whitespace and occurs
  once in the file; otherwise the finding can match only by title and topic (`src/history/fingerprint.ts`).
- A finding last seen on a working-tree run is never settled, so `unknown` is the expected label after
  an uncommitted review (`src/history/index.ts`, `isAncestor`).
- Run files quote your code (mode 0600, 30 days by default): treat them like a `--output` report.
- `--forget` exits 1 and removes nothing when the usage log cannot be cleared; fix it and rerun (`src/usage-admin.ts`).
- `wachiman loop` always turns the history on (`history: true` in `src/loop/command.ts`), whatever
  `--history` or `WACHIMAN_HISTORY` say.
