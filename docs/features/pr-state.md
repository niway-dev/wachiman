---
title: Review state and pr-state
description: One versioned state block in the signed footer of every review, and the read-only `wachiman pr-state` command that turns it into the next step for a coding agent.
lastVerified: 2026-12-12
paths:
  - src/review-state.ts
  - src/pr-state.ts
  - src/pr-state-wait.ts
  - src/engine.ts
---

## What it does

Coding agents drive pull requests that Wachiman reviews: they are woken on pull-request events, fix
findings, push and wait for the next review. To decide what to do they must learn whether Wachiman
reviewed the current head, whether that review was complete, partial or refused, and which findings
still wait for the author. The engine writes that as one `wachiman.review-state/1` block in the
signed footer of every review it posts, and `wachiman pr-state` reads it back as one
`wachiman.pr-state/1` object whose `next` is `wait`, `act`, `blocked`, `done` or `closed`. The
schemas, the rule table, the exit codes and `--wait` are in the [pr-state reference](../pr-state.md).

## How it works

1. `postReview` builds the block last, from the body and inline comments actually sent
   (`src/review-state.ts`), and appends it after the review signature and before the attempt line.
   If GitHub refuses the inline comments and they move into the body, the retried post carries a
   rebuilt block.
2. `wachiman pr-state <pr>` (`src/pr-state.ts`) reads the head, the engine's own reviews and their
   blocks, its own finding threads and the "Wachiman review" check run, and picks `next` from an
   ordered rule table in code. Exit codes: 0 done or closed, 20 act, 21 wait, 22 blocked, 1 GitHub
   error, 2 usage.
3. `--wait` (`src/pr-state-wait.ts`) repeats one state read per interval (at least 20 s) until
   `next` is not `wait` or the timeout (default 540 s) passes. An event from `gh event listen` only
   moves the next read earlier.
4. The shipped skills `wachiman-loop` and `wachiman-review` tell an agent woken on a pull request to
   run `wachiman pr-state <pr> --json` and follow `next` instead of reading the review's comments.

## Contracts

- **Trusted only in the signed footer:** a block counts only at the end of a body authored by the
  engine's own author and signed as a review (`SIGNED_FOOTER`, `readSignedStateBlock` in
  `src/engine.ts`). `wachi:state` text anywhere else is neutralised like every other marker, and the
  forgery tests cover it. The signed-footer pattern grows by one optional line.
- **Where it is written:** every review the engine POSTs, and the notices of an automatic run. A
  manual run's notice is unsigned and has none; a base-update line has one only when the earlier
  review had counts to carry over. Never on inline comments, replies or issue comments.
- **Counts, never text:** the block holds counts by severity and placement and
  `unthreaded_blocking`, never a finding's text or identity. Threads are identified by
  `wachi:finding` and the own author.
- **Size cap:** `MAX_STATE_BLOCK_CHARS` (2,000). Over it, optional fields go first and the counts
  stay; the block never fails a post.
- **A scoped review never decides the head's state.** Its threads are still listed.
- **Read-only:** `pr-state` never posts, resolves, replies or edits, and stores nothing. A field
  change needs a new schema version.

## Decisions

- **The state is one versioned block in the signed footer, written by the party that writes the
  markers.** The separate markers cannot carry the state: `wachiman sha=` is on reviews that covered a head
  only, notices have their own marker and no sha, `wachi:partial` is opaque, there is no engine
  version, and the headline "N finding(s)" counts findings that by design have no thread, so it
  differs from the inline comments on about half of reviews
  ([record](../research/2026-12-12-pr-state-record.md#evidence)).
  Agents and harnesses share no output format, so the reading must be deterministic. No token saving
  is claimed. *Rejected:* reading today's markers without a block (notices have no sha or reason,
  so `blocked`, `wait` and `done` cannot be told apart); reading the "N finding(s)" prose (only
  placement counts make the gap checkable); each finding's text or identity in the block (it grows
  with the review and duplicates the threads). *Reopen when:* the block's size or the extra footer
  line breaks a review post on a real pull request.
- **`pr-state` derives everything from GitHub on each call and is advisory.** The same posture as
  `wachiman loop` and [thread replies](thread-replies.md): it never acts, and the
  operator resolves threads. *Rejected:* a babysit or listener service in Wachiman (harnesses already
  wake agents and GitHub ships an event stream; the missing piece is Wachiman's state, not the wake;
  a hosted webhook receiver is outside what a consumer runs, and the one hosted exception, the spend
  ledger, never sees the key or the review, which a receiver would); a local database of pull-request rounds
  (it duplicates GitHub, goes stale on a push from another machine, fragments between worktrees and
  cannot be the authority on a thread; the history files and the loop already keep what never
  reaches GitHub). *Reopen when:* a harness or GitHub exposes a stable, structured review-state API
  that consumers can read without Wachiman's help.
- **`done` covers Wachiman's own review only.** It means a complete review of this head, no
  unresolved Wachiman finding thread, and no Blocker or Fix finding outside a thread. Other reviewers,
  CI and conflicts are not read. *Rejected:* a wider `done` that reads CI and mergeability (they have their
  own sources, and the owner scoped the command to Wachiman's review). *Reopen when:* consumers need CI and conflicts in the same answer often enough
  that a narrow `done` causes mistakes (measured by issues or reports, not assumed).
- **`--wait` polls and treats events as hints.** *Rejected:* `gh event listen` as the only wait (a
  preview behind a waitlist, drops events during a disconnect, reports nothing from before it
  started). *Reopen when:* (proposed) `gh event listen` is generally available and replays
  missed events.
- **The engine's own readers stay on the old markers; the block serves consumers.** The re-review
  starting point, the ceiling sum and the partial resume still read `wachiman sha=` and
  `wachi:partial`; only `pr-state` and the base-update line read blocks. The plan to move the readers
  after one minor release never ran; a test shows both encodings agree
  (`src/state-block.fake.test.ts`). *Rejected:* moving the readers in the same release as the block
  (changing both at once is an avoidable risk). *Reopen when:* (proposed) the owner decides whether to keep both
  encodings or move the readers ([record](../research/2026-12-12-pr-state-record.md#status-unclear-owner-to-confirm)).

## Gotchas

- `done` is not "ready to merge": CI, other reviewers and conflicts are not read.
- A review from an engine without the block reads as `legacy-markers`: with no open thread it is
  `done` with `why: clean_legacy`, so a caller can tell the counts are missing. Its notices carry no
  sha, so they are skipped and never read as `complete`.
- A rerun on the same head that is refused or partial makes the head `blocked`: the newest attempt
  decides, because it is what the operator asked for.
- An unthreaded Blocker or Fix finding has no thread to resolve: the agent fixes and pushes, and the
  same head stays `act`. An agent that decides such a finding is not its to fix stops and asks.
- `gh event listen` works on github.com only; on GitHub Enterprise Server `--wait` just polls.
