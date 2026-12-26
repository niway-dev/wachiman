---
title: Finding tracking
description: Which earlier runs a local history run is compared with, when a finding is the same as an earlier one, and when an earlier finding is labelled probably fixed, not repeated or unknown.
lastVerified: 2026-12-26
paths:
  - src/history/match.ts
  - src/history/fingerprint.ts
  - src/history/index.ts
  - src/history/series.ts
  - src/history/diff-lines.ts
---

## What it does

When the [local review history](history.md) is on, each finding of a run is matched against the
findings earlier runs of the same branch left open. A match is `open`; no match is `new`. An earlier
finding this run did not repeat is settled as `probably-fixed`, `not-repeated` or `unknown`. No model
decides any of this. The user guide is [local review](../local-review.md#keep-a-history-of-your-runs-optional).

## How it works

1. The run's series (`resolveSeries`, `src/history/series.ts`) is `branch:<head ref>`; a working tree takes
   the branch checked out in it, or its own git directory when detached. The base is not part of it.
2. `reconcile` (`src/history/match.ts`) matches each finding to a tracked finding of the series by path,
   then by line hash, then by topic and title key, following renames since the head it was last seen at.
3. The line hash is SHA-256 of the cited line's text without whitespace, valid only when that text has
   at least 8 characters and occurs once in the file at that head. The title key is the title lowercased,
   backticks and punctuation removed, digit runs replaced by `#`, whitespace collapsed (`src/history/fingerprint.ts`).
4. Line-hash matching runs over every finding before title matching starts, and a matched tracked finding
   leaves the pool. A settled finding that matches again becomes `open` with a `reopened` count; a line
   match that changes topic keeps its first id and stores the latest topic.
5. An unmatched open finding is settled by the first rule that answers (`settleFinding`, `src/history/index.ts`):
   - a working-tree run, or a finding last seen on one: `unknown`;
   - this head is behind the head it was last seen at, or git cannot tell their order: `unknown`, and that
     run is not the "since the last run" one;
   - its file was deleted since then, although no batch holds a deleted file: `probably-fixed` when no line
     added since holds the cited line (the unique text, else that line of the old file; for `line: 0` or a
     blank line: no file was added and no old line of 8 characters or more, or any if none is that long),
     else `unknown`, because the code may have moved (`removedWithoutMove`, `src/history/diff-lines.ts`);
   - its file was not reviewed: `unknown`;
   - the cited code changed: `probably-fixed`. A unique line is searched by its text; a short or repeated
     one is followed through a whitespace-ignoring diff of the two blobs; `line: 0` compares the file's blob.
     When a removal or replacement could have taken another copy instead (some of a run of identical lines,
     or one of a repeated block), which copy survived is not known: `unknown`;
   - the code is unchanged: `not-repeated` if the run reviewed the same base and head again, or every line
     with the cited text is inside a hunk of its diff (`line: 0` needs neither), else `unknown`. Git failing
     is also `unknown`.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| History on (`--history`, `WACHIMAN_HISTORY=1`) | off | See [history](history.md#modes--flags) | Every finding gets a label and an id | Not planned |

## Contracts

- **No model decides sameness:** identity is path plus line hash, or path plus topic plus title key.
  Severity and confidence are not part of it.
- **Silence is not a fix:** a file outside the batch, a skip, a path scope or a usage stop leaves its
  findings `unknown`, unless the file was deleted. Working-tree runs settle nothing.
- **"Fixed" is inferred, never observed:** the label says `probably` because it is read from the code and
  the finding's absence, not from a check that the defect is gone.

## Decisions

- **Identity is by content, not by line number or model judgement.** Any edit above a finding shifts its
  line, and a model rewords titles between runs. *Rejected:* path plus line plus topic; title only; a model
  deciding sameness (paid, and not reproducible). *Reopen when:* the verdicts show the same defect labelled
  `new` run after run.
- **The line hash ignores topic; the title key does not.** The model's topic for one line flips between
  runs, and the title key is weaker, so it keeps the topic check. *Rejected:* a topic check on both tiers.
  *Reopen when:* a line match takes a different defect on the same line, or `not-repeated` counts show a
  third tier (context lines, or a model judgement) would pay for itself.
- **A finding is compared only inside its series, one per branch.** Branches, stacked layers and worktrees
  share one history, and a run of one says nothing about another. *Rejected:* an ancestor check alone (a
  lower layer of a stack is an ancestor of the upper one); base plus head (a restack or a retarget would
  lose the history). *Reopen when:* a finding must be followed across branches.
- **On a named branch only a run behind the finding's head is refused.** Amend, rebase and squash are
  normal work and leave the last head outside the new history. A run saved with no branch (`legacy:repo`)
  still needs that head as an ancestor. *Rejected:* requiring an ancestor everywhere (an amended fix stays
  `unknown`). *Reopen when:* unrelated work under one branch name settles findings.
- **`not-repeated` needs proof the reviewer could have repeated it.** A range review does not show lines far
  from its hunks. *Rejected:* `not-repeated` for any reviewed file whose line is still there (counts the
  reviewer as inconsistent about a line it never saw); one "absent" status (hides the difference).
  *Reopen when:* most absences are `unknown` and the count no longer measures consistency.
  Evidence: [record](../research/2026-12-11-history-record.md#what-not-repeated-measures).
- **Ambiguous evidence is `unknown`.** A move git does not report as a rename, a commit git cannot read
  or two copies of a line must not read as a fix. *Rejected:* trusting git's rename pairing and line
  alignment. *Reopen when:* most real fixes read as `unknown`.
- **A short or repeated line is followed through git, not the whole file.** *Rejected:* comparing the
  file's blob (any edit in the file released the finding). *Reopen when:* moved blocks read as fixed.
- **A second run at the same head adds a file.** Two runs at one head are two samples, which shows a
  finding that comes and goes on unchanged code. *Rejected:* replacing the earlier file. *Reopen when:*
  re-runs after a usage stop make run counts misleading.
  Evidence: [record](../research/2026-12-11-history-record.md#a-second-run-at-the-same-head-adds-a-file).

## Gotchas

- A line identifies a finding only when its text is at least 8 characters without whitespace and occurs
  once in the file; otherwise the finding can match only by title and topic (`src/history/fingerprint.ts`).
- The same defect found on two branches is two findings, each with its own id and verdict. Runs saved
  before series could give both one id: then only the series that reported it last can settle it.
- A working-tree run saved before runs carried a series is not compared with new runs.
- A branch name reused for new work continues the old series until retention removes it.
- `--commit <older commit>` names no branch, so its series is that short SHA: it is not compared with the
  branch's runs, and the report says there is no earlier comparable run for this change.
- A fix that only adds lines, such as a guard above the cited one, leaves that line unchanged: the label is
  `not-repeated` or `unknown`, never `probably-fixed`. Record a verdict.
- A settled finding keeps its label until a run reports it again, even if its code changes later.
- Matching never crosses files: a function extracted into another module is `probably-fixed` in the old
  file (`unknown` if that file is deleted) and `new` in the other ([record](../research/2026-12-11-history-record.md#what-matching-does-not-cover)).
