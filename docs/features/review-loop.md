---
title: Review loop
description: `wachiman loop` runs one local review round per call and says whether the agent should keep fixing; the CLI keeps the books and never edits code.
lastVerified: 2026-12-19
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

1. `--base <ref>` starts a loop: round 1 reviews the whole range from that ref. A later call
   continues the branch's loop, with or without `--base`, when the loop has the same base (compared
   as the commit the branch forked from) and its last round's head is still an ancestor of HEAD; it
   reviews the commits since that head, as an ordinary range review, even after the loop converged
   (a new pass). Another base, or a rebase that dropped the last round, starts a fresh loop with
   `--base` and says why. Commit the fix first; uncommitted work is not reviewed.
2. The review is `runLocal` itself, asked for result `/2` with [history](history.md) on, so account
   rules, prompt and history are those of `wachiman local`. Result `/2` carries each finding's
   history id, the name the agent and the CLI share.
3. A round with no new commit makes no model call: it re-reads the verdicts and reports again.
4. The loop sets each finding's status from the round's own result and the code: reported again is
   `open`; in a file the round read, not reported and its cited text gone is `probably-fixed`, text
   still there is `not-repeated` (still counts); a file the round did not read keeps its status.
5. `evaluate` (`stop-rule.ts`, pure) keeps the loop open while a Blocker or Fix is `new`, `open` or
   `not-repeated`, not refuted by the verifier, and not judged `wrong` with a reason.
6. A round prints, as terminal text or JSON (`wachiman.loop-round/1`): the round number, the findings
   that keep it open with their ids, released findings with why (`probably-fixed`, `refuted`,
   `judged wrong`), the notes that never count, memory candidates worth asking the owner about, and
   the outcome line. `--format markdown` prints the summary (step 8) instead.
7. Loop state (`wachiman.loop-state/2`: base, the round cap and where the current pass began, every
   round's head and what its review reported about itself, the findings seen with the round that
   first reported each) lives per branch beside the history, under `<repo-key>/loops/`;
   `history --forget` deletes it. A `/1` state still reads and is written back as `/2`; its rounds
   carry no review data.
8. `summary.ts` (pure) renders the state and the verdicts as the "Review summary — local" comment;
   `--summary` prints it without a round. `publish.ts` posts it with `gh` when asked (`--publish`
   or `publish_loop_summary: true` at the merge-base), creating the comment or editing the one the
   signed-in account posted before.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--max-rounds <n>` | `3` | Per call | Rounds of one pass (since the loop last converged or started) before it stops with `round cap` | Never |
| `--summary` | off | Per call | Prints the summary of the loop; no round, no model call, nothing written | Never |
| `--publish` / `--no-publish` | off | Flag, then `publish_loop_summary` in `.wachiman.yml` at the merge-base, then off | Posts or edits the summary comment on the branch's open pull request | Never |
| `--agent <name>` | `WACHIMAN_AGENT`, else none | Per call | The summary names the agent as its poster instead of the user | Never |

The other flags (`--max-depth`, `--format terminal|json|markdown`, `--profile`,
`--verify`/`--no-verify`, `--distributed-repo`/`--no-distributed-repo`, `--sibling`) mean what they
mean for `local`; `markdown` is the summary.

## Contracts

- **Never edits code.** The README promise that Wachiman changes no code stays true. The loop runs
  no tests or builds between rounds; any command a review runs runs in its snapshot copy
  ([exec](../exec.md)).
- **Exit codes:** `0` converged, `10` findings still open, `11` stopped without converging
  (`round cap`, `review failed`), `2` usage, `130` interrupted. With `--summary`, `0` printed and
  `1` printed but the publish failed. `local` keeps its own codes.
- **Every stop prints its reason and is never an approval.** A failed review call is retried once;
  a second failure stops with `review failed` and the round is not recorded.
- **Consider and Info never keep it open;** they are listed as notes.
- **Judged `wrong` needs a reason:** without one the finding still counts; with one it is released
  and listed in the outcome for the owner.
- **Round data is copied, never estimated.** A round whose result lacks a figure records no review
  data and the summary says `not recorded`, never zero. A skipped or failed verifier is recorded as
  such, never as the verifier that ran.
- **Publishing is opt-in and narrow.** Off by default; it edits only a comment of the signed-in
  account that starts with the summary marker, never targets a fork's pull request, never publishes
  findings that came from a non-public sibling, and a failure never changes a round's exit code.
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
- **The loop decides release itself, not from history statuses.** The history is shared by the
  whole repository, so a review on another branch could settle the loop's findings; the history only
  supplies ids. An unfixed finding at unchanged lines is often not reported by a round that reads
  only the fix commits, so silence there is not evidence of a fix.
  *Reopen when:* (proposed) `not-repeated` findings keep loops open after the owner confirms the fix.
- **Only Blockers and Fixes count; three rounds by default.** A loop that chases every note never
  ends; the top two levels are what the author is expected to act on in this pull request. Other
  tools cap at three to five rounds and report that the first round carries most of the value
  ([prior art](../research/2026-12-12-review-loop-record.md#round-cap-prior-art)). *Rejected:* no
  cap (one pull request was reported with over 50 rounds before its author stopped it); counting
  every severity. *Reopen when:* repair rounds rarely pass one (lower the cap); or findings agents
  judged `wrong` are mostly real when the owner checks (stop counting an agent's judgement).
- **A loop continues across passes; the cap counts one pass.** Re-running after a convergence, on
  the same base with the last round still in the history, opens a new pass of the same loop, so the
  summary totals every round and every dollar of the branch. *Rejected:* a new loop per `--base`
  (the old behavior: the totals restarted and the summary undercounted the work); one cap over the
  whole life of the loop (a long branch would hit it after legitimate passes). A rebase or another
  base starts fresh, because the old ranges no longer describe the branch. *Reopen when:* (proposed)
  agents need a whole-range re-review on the same base and ask for an explicit restart flag.
- **The summary is rendered by code from the loop state.** Agents miscount rounds, ranges and cost
  when they write the summary in prose, and a hand-written comment cannot be edited in place
  reliably. *Rejected:* a template the agent fills in (same miscounting); summarising from the
  history (shared by every branch, so it would mix in reviews outside the loop). *Reopen when:*
  (proposed) a remote, pull request summary needs the same table, then share the renderer under a
  second marker kind.
- **Publishing is opt-in, read from the merge-base, through `gh`.** The comment goes out under the
  developer's GitHub account, so it is their choice; the setting is read where the branch started so
  a change cannot turn publishing on for itself, as for `model` and `effort`. *Rejected:* publishing
  by default (posts under a personal account without asking); a Wachiman token (the loop is local and
  has no credentials of its own). *Reopen when:* (proposed) teams ask for the summary on every pull
  request, then consider a default in the reusable workflow instead.

## Gotchas

- **Converged is not a full re-read.** After round 1 only fix commits are read; the outcome says
  "Converged on incremental rounds ... Interactions between a fix and code outside those commits
  were not re-read."
- **A short, repeated or missing cited line** makes the loop fingerprint the file's blob instead, so
  any edit to that file releases the finding (an accepted limit).
- **An agent can end the loop by judging findings `wrong`.** The reason is required and every such
  finding is listed for the owner.
- The local dashboard shows the loop's stop reason as "not recorded".
- **No restart on the same base.** `--base` with the loop's own base continues it; to re-read the
  whole range, use another base ref or rebase.
