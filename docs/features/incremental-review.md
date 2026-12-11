---
title: Incremental review
description: A re-review sends only what changed since the last reviewed head, compares a rewritten branch by content, keeps only the author's rows after a merge, and resumes the files a partial review did not reach.
lastVerified: 2026-12-12
paths:
  - src/engine.ts
  - src/formats.ts
  - docs/formats/review-input.v1.schema.json
  - docs/formats/review-input.v2.schema.json
---

## What it does

When a pull request was reviewed before, the next unscoped run (a push, or `/wachiman review`)
reviews only what changed since the last reviewed head, plus the files a partial review did not
reach. A rebase or a merge of the base that brings none of the author's changes posts one short line
and calls no model. GitHub mode only: local runs, the verifier and the CLI surface are unchanged.
When a push is reviewed at all is [reviews on push](review-on-push.md); user rules are in
[reviews.md](../reviews.md#reviews-on-push) and [costs.md](../costs.md).

## How it works

1. `lastReviewState` reads the previous review's signed footer: the plain marker gives the head, a
   partial marker the head plus the files not reviewed (`rest`) and those already tried (`tried`).
   `lastReviewedSha` returns only the head, so the thread-only run works with either marker.
2. If the compare of that head with the current one is `ahead`, the candidates are the pull
   request's files whose change differs from the one reviewed at that head.
3. Otherwise the branch was rewritten (rebase, squash, force-push). `rebaseDelta` compares each file's
   change then and now: the same blob, or the same added and removed rows (`changeSignature`, which
   ignores context lines), counts as unchanged; only different files are reviewed. If the old change cannot be read or lists 300 files
   or more, the whole pull request is reviewed.
4. When the head merged the base or a parent branch, `ownChangeSince` keeps only the rows the author
   wrote. A compare whose commits all have one parent (`mergeCommits` is `none`) skips this.
5. Files in `rest` still in the pull request and not excluded are carried: each is sent once, with
   its whole diff against the base, even if it also changed, and the prompt says which files are
   carried and why (`ReviewInput.since.carried`).
6. If nothing is left, "No new changes to review" (`baseUpdateNotice`) is posted with no cost line,
   and its marker moves to the new head. Otherwise the batches run; the headline names the commits
   since, "(after a rebase)" when the content comparison chose the files, and "the N files the
   previous review did not reach" when files were carried. A complete review's body is unchanged.
7. The run then writes the plain marker if every file was reviewed, or a new partial marker at the
   new head listing this run's not-reviewed files.

## Contracts

- **The marker means complete** (an [architecture invariant](../architecture.md)): a partial,
  unscoped review writes `<!-- wachi:partial sha=<head> state=<base64url> -->` instead of the plain
  marker. The state is base64url JSON `{"r": [files], "t": [indexes into r]}`, so any file name
  GitHub allows round-trips and nothing in it can close the comment.
- **Read only from the signed footer**, like the plain marker. The footer is never cut when the body
  is fitted to `MAX_BODY_CHARS`, so the marker survives.
- **A scoped review writes neither marker:** it read only the paths asked for, so the last unscoped
  review's head and list stay.
- **Carried files keep the early exits shut:** "Already reviewed", "Rebased, no new changes" and
  "Brought up to date" do not fire while carried files remain. A carried file that left the pull
  request or is excluded now is dropped silently; exclusions, the binary split, budgets and the
  ceiling apply as before. The ceiling reads a partial review's cost line like any signed review.
- **The partial marker is at most 10,000 characters** (`MAX_PARTIAL_MARKER_CHARS`, about 110 files
  of 65 characters, a sixth of the body limit). Beyond it no marker is written and a warning is logged.
- **A rebase with no content change calls no model:** that path returns before any model call and its
  marker carries no cost line, so the ceiling does not count it.
- **Doubt keeps the row:** when the change at the last review is unknown (unreadable, cut short, a
  missing patch, or a renamed file that matches no reviewed file), the whole current patch is sent.
- **A restored line is the author's:** a line the reviewed change deleted and the head adds back is
  kept as an added row, not dropped as base context (`deletedThen` in `ownChangeSince`).
- `since.carried` is optional and additive in review-input versions 1 and 2.

## Decisions

- **A partial review records the files it did not reach, and the next run resumes them.** Before, a
  partial review wrote no marker, so each push reran from batch 1, stopped at the same place, and the
  files at the end of the queue were never read. *Rejected:* the plain marker on a partial review
  (unreached files are never reviewed unless they change: "partial" silently becomes "done", the worst
  outcome for a reviewer); the old behaviour (every push repays files already read and stops at the
  same budget until the ceiling); the list outside the review, in a comment, label or check run
  (another permission, another reader, another thing to keep in sync). *Reopen when:* the 10,000
  character limit is hit on a real pull request (the warning is in the log).
  Evidence: [record](../research/2026-12-12-review-on-push-record.md#why-a-partial-review-resumes-pull-request-591).
- **A file gets two tries; a file never reached has no limit but the ceiling.** A file the run never
  reached (reason `not reached: …`: a batch skipped for budget, a call stopped on its budget, a
  provider rejection) stays in `rest`, because no model has seen it. A file sent to a model that came
  back not reviewed joins `rest` and `tried`; a second failure drops it, named "Not reviewed after two
  tries" with the `review <paths>` hint, and the operator asks for it by path. *Rejected:* retrying a
  file that failed twice automatically (out of scope by design: the operator asks for it by path). *Reopen when:* more than a
  few percent of resumed runs end with a file "Not reviewed after two tries".
- **A rewritten branch is compared by content, not by commit.** A rebase rewrites the SHAs but often
  not the change. *Rejected:* a full review whenever the compare is not `ahead` (a rebase pays for the
  whole pull request); a byte comparison of diffs (a rebase moves context lines and line numbers);
  posting nothing (the marker must move, or the next push compares against a commit that may be
  gone). *Reopen when:* a rebase that changes behaviour is skipped by the content comparison.
- **After a merge, only the author's rows are sent.** The merged branch's lines were reviewed on their
  own branch, and GitHub accepts inline comments only on the pull request's own diff. *Rejected:* the
  file's whole diff against the base (a two-line fix in a new 500-line file sends 500 lines on every
  push); compare's patch unchanged (it carries the merged branch's lines). *Reopen when:* a finding
  lands on a line the merged branch added, or an author's row is dropped.
  Evidence: [record](../research/2026-12-11-review-on-push-record.md#merge-narrowing-the-field-run-of-2026-11-02).

## Gotchas

- A push after a partial review costs at least the carried files, even when it changes no file:
  intended, they were never reviewed. A pull request with more than about 110 unread files falls back
  to a full review on the next push.
- A file renamed after it was left unread appears under its new name and is reviewed as a changed
  file with the diff since, not its whole diff.
- A resumed run, like any incremental or scoped one, gets no PR Confidence grade (`src/engine.ts`).
- Compare lists at most 300 files and 250 commits; when the commit list is cut short the engine cannot
  rule out a merge, so it narrows. Merge narrowing is covered by unit tests and a replay of recorded
  commits; no real-workflow run of it is recorded here.
- After a rebase a changed file is sent with its whole diff against the base; narrowing that path too
  is open ([record](../research/2026-12-11-review-on-push-record.md#merge-narrowing-the-field-run-of-2026-11-02)).
- The comparison uses GitHub's compare and file API, not `git patch-id`: the review job checks out with
  `fetch-depth: 1` and `persist-credentials: false`, so the old change is not in local history.
- A rebase onto a base that changes the meaning of unchanged lines is not re-reviewed: the added and
  removed rows are the same, so `changeSignature` counts the file as unchanged.
