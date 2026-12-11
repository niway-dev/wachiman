---
title: Reviews on push
description: Every push to an open pull request is reviewed for the commits that are new since the last reviewed head; a rebase with no content change costs no model call.
lastVerified: 2026-12-11
paths:
  - src/engine.ts
  - src/review-format
  - .github/workflows/review.yml
  - templates/wachiman-review-caller.yml
---

## What it does

After the first review, each push to an open pull request is reviewed for what it changed, not the
whole pull request. A rebase, or a merge of the base branch that brings no change of the author's,
posts one short line and calls no model. User rules and the opt-out: [reviews.md](../reviews.md#reviews-on-push),
[upgrading.md](../upgrading.md). Ceiling: [spend-limits.md](spend-limits.md); daily limit: [spend-ledger.md](spend-ledger.md). Thread
replies run apart from push reviews: [thread-replies.md](thread-replies.md).

## How it works

1. The caller runs the reusable workflow on `opened`, `ready_for_review` and `synchronize`. The
   `review` job skips drafts, forks, Dependabot, and a push when `review_on_push` is false.
2. A push waits `push_debounce_seconds` first. If the head has moved by then, the run stops before
   any model call, and the run for the newer push reviews it.
3. The engine reads the last reviewed commit from the previous review's signed marker. A run that
   checked out an older head stops before any model call if the pull request moved on (`WACHIMAN_EXPECTED_HEAD`).
4. If the compare of the last reviewed commit with the head is `ahead`, the candidates are the
   pull request's own files whose change differs from the one reviewed at that commit.
5. Otherwise the branch was rewritten (rebase, squash, force-push). `rebaseDelta` compares each file's
   change then and now: the same blob, or the same added and removed rows (`changeSignature`,
   which ignores context lines), counts as unchanged. Only different files are reviewed. If the old
   change cannot be read or lists 300 files or more, the whole pull request is reviewed.
6. When the head merged the base or a parent branch, `ownChangeSince` keeps only the rows the author
   wrote in each candidate file. A push whose compare lists every commit with one parent
   (`mergeCommits` is `none`) skips this narrowing, and its rows go to the model as they are.
7. If nothing is left, the engine posts "No new changes to review" (`baseUpdateNotice`), no cost line;
   its marker moves to the new head, so the next push compares with that head.
8. Otherwise the batches run; the headline names the changes since the last reviewed commit, with
   "(after a rebase)" when the content comparison chose the files.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `review_on_push` | `true` | Reusable-workflow input; the caller must also list `synchronize` | Push runs start. `false` skips them; `synchronize` alone does nothing | Never; it is the opt-out |
| `push_debounce_seconds` | `180` | Reusable-workflow input; only `synchronize` runs wait | A push waits this long before any model call; `0` starts at once | A burst of pushes is reviewed once without a wait |
| `auto_budget_usd` | `20` | Reusable-workflow input; per pull request, summed from signed automatic footers | Automatic runs stop at the ceiling with one notice; `/wachiman review` is not limited | Never; it is a safety fuse |

## Contracts

- **A push run reviews only its own head:** the engine stops before any model call when the pull
  request has moved past the head it checked out. An `opened` or `ready_for_review` run stops only
  when it finds a run for the newer head; if it cannot read the head or list runs, it reviews.
- **A running review is never cancelled by a newer push:** the `review` job's group uses
  `cancel-in-progress: false`. A started run finishes on its own commit.
- **A rebase with no content change calls no model:** that path returns before any model call and
  its marker carries no cost line, so the ceiling does not count it.
- **Doubt keeps the row:** when the change at the last review is unknown (unreadable, cut short, a
  missing patch, or a renamed file that matches no reviewed file), the file's whole current patch is
  sent, unnarrowed.
- **A restored line is the author's:** a line the reviewed change deleted and the head now adds back
  is kept as an added row. It is not dropped as base context, because it equals the base again
  (`deletedThen` in `ownChangeSince`).

## Decisions

- **Every push is reviewed, and only the commits since the last review.** A fix pushed after the
  first review can hold the bug, so every push is read; only the new commits are sent, so no code is
  paid for twice. *Rejected:* review on open and on `/wachiman review` only (a fix pushed after the
  first review was never read unless someone asked); a full review per push (each push pays again for
  code already reviewed). *Reopen when:* the measured cost per pull request doubles without new valid
  findings on later commits; then reconsider the `review_on_push` default, or a line threshold per push.
  Evidence: [record](../research/2026-12-11-review-on-push-record.md#why-every-push-is-reviewed).
- **A rewritten branch is compared by content, not by commit.** A rebase rewrites the SHAs but often
  not the change, so the content shows what is new. *Rejected:* a full review whenever the compare
  status is not `ahead` (a rebase pays for the whole pull request); a byte comparison of diffs (a
  rebase moves context lines and line numbers, so the same change looks different); posting nothing (the
  marker must move to the new head, or the next push compares again against a commit that may be gone).
  *Reopen when:* a rebase that changes behaviour is skipped by the content comparison.
- **After a merge, only the author's rows are sent.** The merged branch's lines were reviewed on their
  own branch, and GitHub accepts inline comments only on the pull request's own diff, so a finding on
  them cannot be posted. *Rejected:* the file's whole diff against the base (a two-line fix in a new
  500-line file would send 500 lines on every push); compare's patch unchanged (it carries the merged
  branch's lines, and a finding on them cannot be posted inline). *Reopen when:* a finding lands on a
  line the merged branch added, or an author's row is dropped. Evidence: [record](../research/2026-12-11-review-on-push-record.md#merge-narrowing-the-field-run-of-2026-11-02).
- **A push waits, then stops if overtaken; a started run is not cancelled.** The wait lets a burst
  settle so only its last head is read, and a run that has started finishes, because a cancelled run
  has already paid for its model calls and posts nothing. *Rejected:* `cancel-in-progress: true` (a
  cancelled run had already paid for its model calls, posted nothing, and did not count against the
  ceiling); no wait (every push in a burst pays for a review of a head that is already gone). *Reopen
  when:* a burst still produces more than one posted review of the same head, or a superseded run posts
  findings on a stale head. Detective mode makes a cancelled run about four times as expensive
  ([record](../research/2026-12-11-review-on-push-record.md#why-a-started-review-is-not-cancelled)).
- **The ceiling is summed from signed footers on the pull request.** The ceiling must hold for a
  repository that never configures the optional spend ledger, and the pull request already holds every
  posted footer. *Rejected:* a counter in a server or in a cache (it would be state outside the pull
  request, which the ceiling must not depend on). *Reopen when:* a pull request needs more than one
  ceiling, or a run must count against the ceiling before its footer is posted.

## Gotchas

- A caller on an old pin gets no push reviews. Bumping the pin does not add `synchronize`; the caller
  file must be edited ([upgrading.md](../upgrading.md)). `templates/wachiman-review-caller.yml` lists it.
- The newer-head check reads the workflow's runs with `actions: read`. Without that permission in the
  caller, the check warns "Newer run unknown" and the `opened` run reviews the head it checked out.
- Compare lists at most 300 files and 250 commits. When the commit list is cut short, the engine
  cannot rule out a merge, so it narrows the rows.
- The merge narrowing is covered by unit tests and a replay of recorded commits. No real-workflow
  run of it is recorded in this repository.
- After a rebase, a changed file is sent with its whole diff against the base; narrowing that path too is
  open ([record](../research/2026-12-11-review-on-push-record.md#merge-narrowing-the-field-run-of-2026-11-02)).
- The push review does not ask what a fix breaks. A "fix check" (`fix_check`, the previous version of
  each changed region, three questions) was designed and never built ([record](../research/2026-12-11-review-on-push-record.md#the-fix-check-designed-never-built)).
- The rewritten-branch comparison uses GitHub's compare and file API, not `git patch-id`. The review
  job checks out with `fetch-depth: 1` and `persist-credentials: false`, so the old change is not in
  the local history (`.github/workflows/review.yml`, `rebaseDelta` in `src/engine.ts`).
- A rebase onto a base that changes the meaning of unchanged lines is not re-reviewed. The added and
  removed rows are the same, so `changeSignature` counts the file as unchanged, even when the base
  change alters what those rows do (`rebaseDelta` in `src/engine.ts`).
