---
title: Finding tracking
description: How a local history run decides that a finding is the same as an earlier one, and when an earlier finding is labelled probably fixed, not repeated or unknown.
lastVerified: 2026-12-11
paths:
  - src/history/match.ts
  - src/history/fingerprint.ts
  - src/history/index.ts
---

## What it does

When the [local review history](history.md) is on, each finding of a run is matched against the
findings the repository's earlier runs left open. A match is `open`; no match is `new`. An earlier
finding this run did not repeat is settled as `probably-fixed`, `not-repeated` or `unknown`. No model
decides any of this. The user guide is [local review](../local-review.md#keep-a-history-of-your-runs-optional).

## How it works

1. `reconcile` (`src/history/match.ts`) matches each finding to an open tracked finding by path, then by
   line hash, then by topic and title key. A rename is followed through `previous_filename`. A
   `line: 0` finding has no line hash, so it matches by topic and title only.
2. The line hash is SHA-256 of the cited line's text without whitespace, valid only when that text has
   at least 8 characters and occurs once in the file at that head. The title key is the title lowercased,
   backticks and punctuation removed, digit runs replaced by `#`, whitespace collapsed (`src/history/fingerprint.ts`).
3. Line-hash matching runs over every finding before title matching starts, and a matched tracked finding
   leaves the pool, so one old finding never satisfies two new ones.
4. A settled finding that matches again becomes `open` with a `reopened` count. A line match that changes
   topic keeps its first id and stores the latest topic.
5. Unmatched tracked findings are settled only when their file was reviewed and the last head they were seen
   at is an ancestor of this run's head. A finding with a cited line is `probably-fixed` when that line is gone
   from the new head, and `not-repeated` when it is still there. A `line: 0` finding settles by blob SHA: a
   changed file is `probably-fixed`, an unchanged one `not-repeated`. Anything else stays `unknown`.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| History on (`--history`, `WACHIMAN_HISTORY=1`) | off | See [history](history.md#modes--flags) | Every finding gets a label and an id | Not planned |

## Contracts

- **No model decides sameness:** identity is path plus line hash, or path plus topic plus title key.
  Severity and confidence are not part of it.
- **Partial coverage never settles a finding:** a file outside the expected batch, a skip, a path scope
  or a usage stop leaves its findings `unknown`. Working-tree runs settle nothing, because a working tree
  has no ancestor relation to a commit.
- **"Fixed" is inferred, never observed:** the label says `probably` because the fix is read from the
  finding's absence in a run that reviewed its file.

## Decisions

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
- **An absent finding is split into `probably-fixed` and `not-repeated` by whether its code changed.**
  `not-repeated` names a reviewer that stopped mentioning unchanged code, and its count is the first local
  measure of the reviewer's consistency. *Rejected:* one "absent" status, which hides that difference.
  *Reopen when:* the two counts are never read. Evidence: [record](../research/2026-12-11-history-record.md#what-not-repeated-measures).
- **A second run at the same head adds a file.** Two runs at one head are two samples, which is what shows
  a finding that comes and goes on unchanged code. *Rejected:* replacing the earlier file (one file per head),
  which loses that sample. The listing shows the head once with its run count; retention bounds the directory.
  *Reopen when:* re-runs after a usage stop make run counts misleading in practice.
  Evidence: [record](../research/2026-12-11-history-record.md#a-second-run-at-the-same-head-adds-a-file).

## Gotchas

- A line only identifies a finding when its text is at least 8 characters without whitespace and occurs
  once in the file; otherwise the finding can match only by title and topic (`src/history/fingerprint.ts`).
  The rule stops `}` or `return null;` from matching every such line in the file.
- A finding last seen on a working-tree run is never settled, so `unknown` is the expected label after
  an uncommitted review (`src/history/index.ts`, `isAncestor`).
- Matching never crosses files: a function extracted into another module is `probably-fixed` in the old
  file and `new` in the other ([record](../research/2026-12-11-history-record.md#what-matching-does-not-cover)).
