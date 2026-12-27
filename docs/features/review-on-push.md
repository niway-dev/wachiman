---
title: Reviews on push
description: Every push to an open pull request is reviewed, after a debounce, by a run that stops if overtaken and is never cancelled; what it sends is the incremental review.
lastVerified: 2026-12-12
paths:
  - src/engine.ts
  - src/review-format
  - .github/workflows/review.yml
  - templates/wachiman-review-caller.yml
---

## What it does

After the first review, each push to an open pull request is reviewed for what it changed, not the
whole pull request. What a re-review sends (the commits since, the content comparison after a
rebase, the author's rows after a merge, the files a partial review did not reach) is
[incremental review](incremental-review.md). User rules and the opt-out: [reviews.md](../reviews.md#reviews-on-push),
[upgrading.md](../upgrading.md). Ceiling: [spend-limits.md](spend-limits.md); daily limit: [spend-ledger.md](spend-ledger.md). Thread
replies run apart from push reviews: [thread-replies.md](thread-replies.md).

## How it works

1. The caller runs the reusable workflow on `opened`, `ready_for_review` and `synchronize`. The
   `review` job skips drafts, forks, Dependabot, and a push when `review_on_push` is false.
2. A push waits `push_debounce_seconds` first. If the head has moved by then, the run stops before
   any model call, and the run for the newer push reviews it.
3. The engine reads the last reviewed commit from the previous review's signed marker. A run that
   checked out an older head stops before any model call if the pull request moved on (`WACHIMAN_EXPECTED_HEAD`).
4. The [incremental review](incremental-review.md) decides which files and rows go to the model, and
   which marker the run leaves for the next push.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `review_on_push` | `true` | Reusable-workflow input; the caller must also list `synchronize` | Push runs start. `false` skips them; `synchronize` alone does nothing | Never; it is the opt-out |
| `push_debounce_seconds` | `180` | Reusable-workflow input; only `synchronize` runs wait | A push waits this long before any model call; `0` starts at once | A burst of pushes is reviewed once without a wait |

Push runs count against the per-pull-request ceiling, `auto_budget_usd`: its flag and decisions are in [spend limits](spend-limits.md).

## Contracts

- **A push run reviews only its own head:** the engine stops before any model call when the pull
  request has moved past the head it checked out. An `opened` or `ready_for_review` run stops only
  when it finds a run for the newer head; if it cannot read the head or list runs, it reviews.
- **A running review is never cancelled by a newer push:** the `review` job's group uses
  `cancel-in-progress: false`. A started run finishes on its own commit.

Rebase, doubt and restored-line contracts: [incremental review](incremental-review.md#contracts).

## Decisions

- **Every push is reviewed, and only the commits since the last review.** A fix pushed after the
  first review can hold the bug, so every push is read; only the new commits are sent, so no code is
  paid for twice. *Rejected:* review on open and on `/wachiman review` only (a fix pushed after the
  first review was never read unless someone asked); a full review per push (each push pays again for
  code already reviewed). *Reopen when:* the measured cost per pull request doubles without new valid
  findings on later commits; then reconsider the `review_on_push` default, or a line threshold per push.
  Evidence: [record](../research/2026-12-11-review-on-push-record.md#why-every-push-is-reviewed).
- **A push waits, then stops if overtaken; a started run is not cancelled.** The wait lets a burst
  settle so only its last head is read, and a run that has started finishes, because a cancelled run
  has already paid for its model calls and posts nothing. *Rejected:* `cancel-in-progress: true` (a
  cancelled run had already paid for its model calls, posted nothing, and did not count against the
  ceiling); no wait (every push in a burst pays for a review of a head that is already gone). *Reopen
  when:* a burst still produces more than one posted review of the same head, or a superseded run posts
  findings on a stale head. The retired detective mode made a cancelled run about four times as expensive
  ([record](../research/2026-12-11-review-on-push-record.md#why-a-started-review-is-not-cancelled)).
- **Command words:** `/wachiman` is the default (`DEFAULT_MENTION` in `src/engine.ts`); `/wachi` and
  `@claude` are always accepted, whatever `mention` says (`MENTION_ALIASES`); keywords match whole
  words. `@agent-review` is not accepted. A command on a quoted line (`>`) is ignored, so quoting a
  comment never starts a paid run. *Rejected:* `/wachi` as default (a second name needs a
  glossary); `@wachi` (it notifies an account); dropping old words. *Reopen when:* an old word collides
  with another tool, or a second user asks for a short command (add it as an alias, never the default).
  [Record](../research/2026-12-11-naming-record.md#the-command-words).

## Gotchas

- A caller on an old pin gets no push reviews. Bumping the pin does not add `synchronize`; the caller
  file must be edited ([upgrading.md](../upgrading.md)). `templates/wachiman-review-caller.yml` lists it.
- The newer-head check reads the workflow's runs with `actions: read`. Without that permission in the
  caller, the check warns "Newer run unknown" and the `opened` run reviews the head it checked out.
- The push review does not ask what a fix breaks. A "fix check" (`fix_check`, the previous version of
  each changed region, three questions) was designed and never built ([record](../research/2026-12-11-review-on-push-record.md#the-fix-check-designed-never-built)).
- Compare limits, merge narrowing and rebase gotchas: [incremental review](incremental-review.md#gotchas).
