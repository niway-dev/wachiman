---
title: Thread replies
description: How Wachiman answers replies in its own review threads, what it may say, and why it never resolves a thread.
lastVerified: 2026-12-11
paths:
  - src/engine.ts
  - src/cli.ts
  - .github/workflows/review.yml
---

## What it does

When someone replies in a review thread that Wachiman opened, Wachiman answers in that thread. It
says the finding appears addressed at a cited line, or that it still applies and why. It never
resolves the thread: the owner does that. The operator's reply starts a thread-only run, and a push
review also answers the replies it finds. The user view is in [reviews.md](../reviews.md); this page
keeps the rules behind it.

## How it works

1. The `threads` job of `review.yml` starts on a new review comment. It runs for a reply written by
   an operator (any login in the comma-separated `operator` list), and for a comment that begins
   with the mention (`/wachi`, `/wachiman`, `@claude`) from an operator or, with `askers: write`,
   from a collaborator. A bot comment, or a head from a fork, never starts it.
2. `routeMode` in `src/cli.ts` sends a mention-prefixed question to the question path. Any other
   comment runs `threadReplies` in `src/engine.ts`.
3. `threadReplies` makes no model call unless the author's login is one of the `operator` logins
   (exact, case-insensitive membership), and unless the last reviewed commit is the head. If the
   head moved, the review of that push answers the replies.
4. `pendingThreads` picks the threads to answer: unresolved threads Wachiman opened, whose latest
   comment is from OWNER, MEMBER or COLLABORATOR, and that hold fewer than two Wachiman replies.
5. One model call answers all of them. It sees each thread's latest reply and the numbered code
   around the finding at the head. It replies "appears addressed in `path:line`" with citations, or
   "still applies because ...". Its prompt says to write "read", never "tested".
6. The engine drops a reply for a comment id it did not hand over, a citation that does not exist,
   an "addressed" reply with no citation, or an empty reply.
7. Before posting, the engine reads the head and the pending threads again. A reply whose head moved
   or whose thread got a newer comment is not posted.
8. The first reply carries the run's cost line, flagged so the pull request's automatic ceiling
   counts it. The other replies repeat the total without the flag.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `threads_budget_usd` (workflow input, `WACHIMAN_THREADS_BUDGET_USD`) | 0.25 | Input sets the variable; the default applies when unset | Caps the one model call of a thread run. The room left under the pull request's ceiling also caps it | Thread runs are priced per reply, not per call |
| `askers` | `operator` | Workflow input, shared with questions | `write` lets collaborators start a mention-prefixed comment in a thread. A plain reply still starts a run only for an operator (any login in the comma-separated `operator` list) | No caller needs anyone but the operator to ask |

## Contracts

- **Replies from people with access only:** the model reads replies from OWNER, MEMBER and
  COLLABORATOR only. A stranger's reply on a public repository never reaches the model
  (`openBotThreads`). Other bots' comments are never read.
- **An operator starts a run:** a reply starts a thread run only when one of the logins in the
  comma-separated `operator` list wrote it. The engine checks the same login list before it reads
  anything.
- **Only threads the engine handed over:** a reply for a comment id the model made up is dropped,
  and each thread gets at most one reply per run.
- **Never resolve:** no code path in `src/` calls a resolve mutation. The thread stays open for the
  owner.
- **Two Wachiman replies per thread:** the count comes from the thread's own comments that carry the
  reply signature. When one reply is left, the prompt tells the model to end it with what Wachiman is
  waiting for from the owner.

## Decisions

- **A reply is answered without waiting for a push.** An author who answers a finding and pushes nothing
  would otherwise get no answer, while competing reviewers answer within minutes. *Rejected:* reading
  replies only in the next push review (a reply without a push stays unanswered). *Reopen when:* the
  operator marks thread-run replies wrong more often than review findings; then stop answering without
  a push. Evidence: [record](../research/2026-12-11-thread-replies-record.md#why-replies-are-answered-without-a-push-kaipu-record-475).
- **Report, never resolve.** The reply often comes from an agent acting as the owner. A model that
  judged a fix "done" and that agent can share the same mistake, and a wrong resolve hides a finding
  the reviewer exists to show. *Rejected:* resolving on the model's judgment, as Pullfrog does (fewer
  open threads, but one wrong resolve hides a finding); resolving on an operator `Verdict:` reply
  (not built; verdicts only feed the precision count). It gives up a short thread list: the owner, or the
  owner's reply agent, resolves what the model reports as addressed. *Reopen when:* a sample of 50 or more
  model-judged "appears addressed" replies shows under about 5% wrong; then consider automatic
  resolution for that case, possibly as a team opt-in. Evidence: [record](../research/2026-12-11-thread-replies-record.md#why-wachiman-never-resolves-a-thread).
- **Two replies per thread, counted from the thread.** The cap ends agent-to-agent loops across
  pushes, and the thread is the one state a cancelled run cannot leave stale. *Rejected:* a cap per
  round (two agents can still alternate across pushes); a counter in Wachiman's marker (it drifts
  when a run is cancelled between the reply and the marker). *Reopen when:* real recurrences go
  unanswered after the cap; then reset the count when the thread's lines change.
- **Only an operator's reply starts a run.** `operator` accepts one GitHub login or a
  comma-separated list with no spaces, each matched exactly. On a public repository, a reply from anyone else would
  spend the owner's key. *Rejected:* any commenter (a stranger could spend the key); collaborators'
  replies are read inside runs the operator starts. *Reopen when:* a team needs collaborator replies
  answered without the operator present; that needs its own trust decision.
- **A human thread is answered only when its comment invokes the mention.** The owner wanted to ask
  from the review panel (direction of 2026-11-11); the answer is the [ask](ask.md) path, in that
  thread, and resolving stays out. The false-resolution and two-reply signals were not met.
  *Rejected:* never answering human threads (no way to ask about a line). *Reopen when:* (proposed)
  mention-invoked answers in human threads are marked wrong more often than review findings.
- **A thread run answers only a reviewed head and never cancels a review.** An unreviewed head is left
  to its push review, which reads the same replies. The thread group is separate, so a reply cannot
  cancel the review of a push that arrived seconds earlier (an author's agent replies about 13 s after it pushes). *Rejected:* one concurrency group for
  reviews and thread runs. *Reopen when:* replies on unreviewed heads go unanswered in practice.
- **A thread run counts against the pull request's automatic ceiling.** A thread that keeps getting
  replies could otherwise spend without limit. See [spend limits](spend-limits.md). *Rejected:* a
  separate budget per thread run, which would not bound a pull request with many threads. *Reopen
  when:* ceiling notices show thread runs are most of a pull request's automatic spend.

## Gotchas

- `.github/workflows/wachiman-platform.yml` (generated by `scripts/generate-wachiman-platform.ts`) and
  `review-platform.yml` (its deprecated name, kept for existing callers) hold copies of the threads job.
  Change `review.yml`.
- A caller written before the `pull_request_review_comment` trigger starts no thread run. See
  [upgrading.md](../upgrading.md#answering-thread-replies-without-a-push-pull_request_review_comment).
- That a same-repository `pull_request_review_comment` run receives the repository's secrets is
  documented by GitHub but not verified on a real install ([record](../research/2026-12-11-thread-replies-record.md#status-unclear-owner-to-confirm)).
- A `Verdict:` reply does nothing to a thread. It only feeds the precision count in
  `src/precision.ts`.
- A run that posts nothing still costs money, and its spend appears in no footer. The log line
  "which no footer records" in `threadReplies` says so, and the ceiling undercounts it.
- Replies made through the API show in the timeline as empty "reviewed" entries (see
  [reviews.md](../reviews.md)).
- The group `wachiman-review-threads-<pr>` never cancels. GitHub keeps one pending run for it, and
  that run handles every pending thread, so a dropped pending run loses no reply.
