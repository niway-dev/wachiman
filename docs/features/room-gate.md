---
title: Room gate
description: Before any model call, Wachiman prices the whole review and skips one the run cannot pay for in full; the operator can approve a budget for one head.
lastVerified: 2026-12-12
paths:
  - src/estimate.ts
  - src/engine.ts
  - src/local.ts
---

## What it does

A run's budgets bound what it spends, not what it would need to be complete. The room gate asks that
second question before any model call: it estimates the whole review from the diff and compares it with
the room the run may spend. Above the room, Actions reviews nothing, spends nothing and posts one
priced comment that says what lifts the skip; the operator can approve a budget for that one head.
`wachiman local` only warns. The ceiling and the ledger that make up the room are in
[spend limits](spend-limits.md) and [spend ledger](spend-ledger.md); the user rules are in
[costs.md](../costs.md#the-room-gate).

## How it works

1. The estimate: the files the run would send (after exclusions, scope and the binary split; for a
   push its delta plus carried files) are planned with `planBatches` exactly as the review would,
   times a measured per-batch figure (`PER_BATCH_USD` in `src/estimate.ts`, never above
   `batch_budget_usd`). No model is called.
2. The ceiling is read first: with less than $0.05 left, an automatic run posts the "Automatic
   reviews paused" notice of [spend limits](spend-limits.md), which names the operator's command.
3. The room is what the batches would get (`batchRoom`): `min(budget_usd, ceiling left)` for an
   automatic run, `budget_usd` or the approved budget for the operator's, less the reserves taken
   first (the verifier's budget, at most half the total; memory matching, at most a quarter of what is
   left; on a full review with PR Confidence, the claims call).
4. Above the room, Actions posts no review, writes no marker and spends nothing. One issue comment
   (`<!-- wachi:size-gate -->`, `sizeGateBody`) gives the estimate, the room, the head it was estimated
   on and what lifts it, and is edited in place on later skips. A skipped pull request has no marker,
   so its next push estimates it whole again.
5. The ledger is asked last, just before the first paid step, so its grant is known only after the
   reservation. When the room of the grant is below the estimate, the run settles $0.00, makes no
   call and posts the same comment, naming the grant and `--force`.
6. An approved run (`/wachiman review --budget N --head <sha>`, checked by `checkApproval`) uses `N` as
   its `budget_usd`; the gate compares the estimate with `N`'s room, and the footer names the approved
   budget.
7. `wachiman local` never refuses or prompts: when the estimate is above `budget_usd` less the
   reserves, it prints one warning on stderr and continues to that budget (`sizeWarning`).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `approve_max_usd` | `20` | Workflow input or `WACHIMAN_APPROVE_MAX_USD`. The operator's `--budget N --head <sha>` on one head | An approval above it is refused; a skip whose budget would be above it offers no command | Never; it bounds the largest approval |

## Contracts

- **No value is unlimited:** the most one run may spend is `budget_usd`, or the operator's approved `N`,
  itself a finite number above 0 and at most `approve_max_usd`. The ledger still applies to both;
  `--force` is the only way past it ([spend ledger](spend-ledger.md)).

## Decisions

- **Price the whole review before spending; the gate is the room.** Budgets bound what a run spends;
  nothing bounded what it would need to be complete. A partial review of a pull request many times the
  budget reads a fraction chosen by file names, pays in full and reads as "reviewed"; the owner judged
  that worse than no review with a clear price. The gate is the room the run may spend, not its own
  dollar figure: a separate gate either equals the room or skips reviews the run could pay for, so
  `size_gate_usd` stopped gating and was removed in v2.0.0. *Rejected:* keeping the partial review
  between the budget and a higher gate (it reads the riskiest batches, but at about 1.4 times the room
  a partial review is nearly certain: pull request 287 paid in full for under half its files; the
  owner accepts losing borderline reviews because the operator can approve each with one command); a
  cap by changed lines or files (a line costs more on Opus, about 1.6 times Sonnet per batch, and
  lockfiles, generated files and binaries drop before batching; owners think in `*_usd`); an unlimited
  value (`none`, `0`, `-1`: a wrong value in a shared workflow has no bound, an explicit number keeps
  a worst case); dropping or grouping formatting-only changes before estimating (a change that looks
  like formatting can still break something, and the model reads what it is asked to; the gate, not a
  filter, bounds cost). Not covered: filtering by content, approval by anyone but the operator, a
  monthly or per-repository limit, any change of a budget default. *Reopen when:* the estimate is off
  by more than 40% on several pull requests near the room, the default model or effort changes, or
  owners report skipped reviews they wanted (above all between the run budget and the old $6 gate).
  Evidence: [record](../research/2026-12-12-spend-limits-record.md#the-room-gate-evidence-and-alternatives).
- **The skip names what lifts it, and the operator approves one head.** The smallest term of the room
  decides: the ceiling, while `budget_usd`'s room covers the estimate, is lifted by a plain
  `/wachiman review`, which the ceiling does not bound; the run budget, with or without a short
  ceiling, by `/wachiman review --budget <N> --head <short sha>`, `N` being 1.5 times the estimate (the
  first gate's margin) raised until the batches' share after reserves covers it, in whole dollars
  (`approvalBudget`), offered only at or below `approve_max_usd` (else: raise it, or review paths); the
  ledger grant only by `--force`, since `--budget` cannot lift a ledger limit. `--budget` is honoured
  only on the operator's comment, for the current head. The first gate refused to ask in the pull
  request because anyone who comments could approve spending the owner's key; that objection is about
  who approves, and only the configured `operator` starts a review from a comment, a login `--force`
  already trusts past the ledger. *Rejected:* approval by reaction or by any OWNER, MEMBER or
  COLLABORATOR (wider than today's authority; membership is not a delegation of the owner's key);
  approval only by editing `budget_usd` in the workflow (still possible, but a commit to the shared
  workflow for a one-off review). *Reopen when:* (proposed) a second person must approve spend on the
  same repository, or approvals are often refused because a push moved the head.

## Gotchas

- The per-batch figures are code constants (`src/estimate.ts`): update them when the default model or
  effort changes. The estimate is a gate, not a quote (about ±40%): a pull request just above the room
  whose real cost would fit is skipped, and one that passes can still end partial and is resumed.
- Every pull request estimated above the room gets a comment and no review until the operator
  approves or a smaller change is pushed. It reads `blocked`, `review_missing` in
  [pr-state](pr-state.md), because the gate posts an issue comment, not a review.
- The budget is soft: a call can finish above its cap, and the comment says the run may pass the
  approved figure by about one call.
- An approval is for one head: `--head` needs at least 7 characters of it, and a push makes the run
  refuse (the next automatic run estimates the new head); `--budget` must be a plain decimal (`NaN`,
  `Infinity`, `1e3`, `0x10` are refused). A comment from anyone but the operator is ignored.
- A rerun on a complete head spends nothing; after a partial review it resumes the unread files and
  may spend up to `N` again, because a rerun is the operator's own action. Over the 10,000-character
  marker cap (about 110 files, `MAX_PARTIAL_MARKER_CHARS`) no marker is written and a rerun reviews
  the whole pull request; the partial comment says so ([incremental review](incremental-review.md)).
- Files changed only by formatting commits are reviewed at full price. A cheaper route by
  `.git-blame-ignore-revs` is designed, not built (open pull request 299;
  [record](../research/2026-12-12-spend-limits-record.md#designed-not-built-format-routing-by-git-blame-ignore-revs)).
- The skip comment is not edited when a later review passes the gate; it stays as the record of the
  skip (the size-gate comment is only written by a skip).
