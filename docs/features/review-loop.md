---
title: Review loop
description: `wachiman loop` runs one local review round per call and says whether the agent should keep fixing; the CLI keeps the books and never edits code.
lastVerified: 2026-12-26
paths:
  - src/loop/
  - skills/wachiman-loop/SKILL.md
---

## What it does

`wachiman loop` lets a developer's coding agent review its own change on the laptop, fix what
Wachiman finds and run again until nothing serious is left. Each call is one round: a local review,
a comparison with the rounds before it, and an outcome the caller can branch on. The agent fixes
between calls; the CLI keeps the round count, the open findings, the retries and the stop rule. The
`wachiman-loop` skill tells the agent what to do between rounds (the loop is useless without it),
including when to ask the owner and how to record [repository memory](repository-memory.md).

## How it works

1. `--base <ref>` starts a loop: round 1 reviews the whole range from that ref. A call without
   `--base` continues the branch's open loop and reviews the commits since the previous round's
   head, as an ordinary range review. Commit the fix first; uncommitted work is not reviewed.
2. The review is `runLocal` itself, asked for result `/2` with [history](history.md) on, so account
   rules, prompt and history are those of `wachiman local`. Result `/2` carries each finding's
   history id, the name the agent and the CLI share.
3. A round with no new commit makes no model call: it re-reads the verdicts and reports again.
4. The loop sets each finding's status from the round's own result and the code: reported again is
   `open`; its file deleted, and the code not moved elsewhere, is `probably-fixed`; in a file the round read, not reported and its cited
   line edited or gone is `probably-fixed`, still there is `not-repeated` (still counts); a file the
   round did not read keeps its status. The line is judged as [finding tracking](finding-tracking.md)
   judges it, from the head and path it was last reported at; where the history would say `unknown` for
   ambiguous evidence, the loop keeps the status.
5. `evaluate` (`stop-rule.ts`, pure) keeps the loop open while a Blocker or Fix is `new`, `open` or
   `not-repeated`, not refuted by the verifier, and not judged `wrong` with a reason.
6. A round prints, as terminal text or JSON (`wachiman.loop-round/1`): the round number, the findings
   that keep it open with their ids, released findings with why (`probably-fixed`, `refuted`,
   `judged wrong`), the notes that never count, memory candidates worth asking the owner about, and
   the outcome line.
7. Loop state (`wachiman.loop-state/1`: base, every round's head, the findings seen) lives per branch
   beside the history, under `<repo-key>/loops/`; `history --forget` deletes it.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--max-rounds <n>` | `3` | Per call | Rounds before the loop stops with `round cap` | Never |

The other flags (`--max-depth`, `--format terminal|json`, `--profile`, `--verify`/`--no-verify`,
`--distributed-repo`/`--no-distributed-repo`, `--sibling`) mean what they mean for `local`.

## Contracts

- **Never edits code.** The README promise that Wachiman changes no code stays true. The loop runs
  no tests or builds between rounds; any command a review runs runs in its snapshot copy
  ([exec](../exec.md)).
- **Exit codes:** `0` converged, `10` findings still open, `11` stopped without converging
  (`round cap`, `review failed`), `2` usage, `130` interrupted. `local` keeps its own codes.
- **Every stop prints its reason and is never an approval.** A failed review call is retried once;
  a second failure stops with `review failed` and the round is not recorded.
- **Consider and Info never keep it open;** they are listed as notes.
- **Judged `wrong` needs a reason:** without one the finding still counts; with one it is released
  and listed in the outcome for the owner.
- **Local only:** no loop in GitHub mode, which [already reviews every push](review-on-push.md), and it never decides a change is ready to merge.

## Decisions

- **One round per call, the books in tested code.** *Rejected:* a Python script inside the skill
  (quicker, but needs a runtime the npm package does not install, and reads the result format by
  hand, so a format change breaks it with no compiler error); the agent keeping the books (counting
  rounds and matching findings in prose is what agents get wrong, and it costs tokens every round);
  the CLI applying fixes (a reviewer that writes code is a different product). Own exit codes,
  because `local` exits 0 whenever a review ran. *Reopen when:* (proposed) agents routinely
  misread the round output and loop past a stop.
- **Later rounds are range reviews; nothing is skipped by history.** The prompt stays the one GitHub
  mode uses. *Rejected:* skipping files whose blob is unchanged per the history (changes what the
  model is asked and breaks prompt parity). *Reopen when:* converged loops are later found to hide a
  defect a full pass would catch; then make a final full pass the default
  ([designed, not built](../research/2026-12-12-review-loop-record.md#designed-not-built-a-final-full-pass)).
- **The loop decides release itself, not from history statuses.** The history supplies ids and
  cited-line fingerprints. It keeps one series per branch, which a plain review of that branch also
  writes, and it marks an unchanged line `unknown` when the diff did not show it. An unfixed finding
  at unchanged lines is often not reported by a round that reads only the fix commits, so silence is
  not evidence of a fix: in the loop that line stays `not-repeated`.
  *Reopen when:* (proposed) `not-repeated` findings keep loops open after the owner confirms the fix.
- **Only Blockers and Fixes count; three rounds by default.** A loop that chases every note never
  ends; the top two levels are what the author is expected to act on in this pull request. Other
  tools cap at three to five rounds and report that the first round carries most of the value
  ([prior art](../research/2026-12-12-review-loop-record.md#round-cap-prior-art)). *Rejected:* no
  cap (one pull request was reported with over 50 rounds before its author stopped it); counting
  every severity. *Reopen when:* repair rounds rarely pass one (lower the cap); or findings agents
  judged `wrong` are mostly real when the owner checks (stop counting an agent's judgement).

## Gotchas

- **Converged is not a full re-read.** After round 1 only fix commits are read; the outcome says
  "Converged on incremental rounds ... Interactions between a fix and code outside those commits
  were not re-read."
- **A fix that only adds lines**, such as a guard above the cited one, leaves that line unchanged: the
  finding stays `not-repeated` until the line changes or a verdict releases it.
- **A `line: 0` finding** compares the file's blob, so any edit to the file releases it.
- **An agent can end the loop by judging findings `wrong`.** The reason is required and every such
  finding is listed for the owner.
- The local dashboard shows the loop's stop reason as "not recorded".
