# Detective on escaped bugs: a second measurement, on cases it was not designed on

- **Date:** 2026-12-03.
- **Question:** does v1.23.0's `detective` mode (patrol plus the three K9 units `between`, `outside`
  and `twice`, in [`src/lenses.ts`](../../src/lenses.ts)) catch more real escaped defects than
  `patrol` on a set the K9 units were not designed on?
- **Status:** worth measuring further, by a rule fixed before the runs. Not yet a settled result:
  six cases, one run each, and a margin that equals the threshold.
- **Full report, runs and blind scoring:**
  [wachiman-benchmarks, `2026-12-03-detective-vs-patrol/`](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-03-detective-vs-patrol/README.md),
  added by the [detective-against-patrol benchmark pull request](https://github.com/niway-dev/wachiman-benchmarks/pull/62)
  (the link resolves once it is merged).

## Summary

| | |
| --- | --- |
| Result | Detective caught **2 of 6** escaped bugs, patrol **0 of 6**, blind-scored. Detective was also partly right on 2 more cases, patrol on 1. |
| What it means for a user | Nothing changes for a normal user: patrol stays the default and is unchanged, and detective is opt-in. Detective is an initial improvement, not yet everything we want from the reviewer: a promising step. |
| Cost | About **$0.98 a review against $0.38**, 2.6 times as much (API-price estimate, Sonnet 5.5, effort high). The [review-modes spec](../specs/2026-12-02-review-modes-design.md) says "about 4x"; on these six cases it was 2.6x. |
| Time | Detective adds no time: the K9 units run in parallel with the patrol call. Mean engine time 137 s for patrol and 118 s for detective; the difference is run-to-run variance (detective faster on 4 of 6 cases, slower on 2), not a speed-up. |
| Margin | The decision rested on one judgment. On the ssh stale-PID case, patrol's finding mentioned the recycled PID as a side remark and was scored partial. Counted as caught, the difference is 1, which the rule calls inconclusive. |

## The set and the rule

Six cases from the `escaped` set of the t3code unit in wachiman-benchmarks: real defects in
pingdotgg/t3code that reached `main` with no comment from CodeRabbit or Macroscope at the pull
request that introduced them. Two per K9 unit, by the shape of the bug:

| K9 unit | Bug | Patrol | Detective |
| --- | --- | --- | --- |
| between | git spawns time out but are never force-killed, so a stuck process keeps its permit | missed | missed |
| between | live tool output charged to the stream budget before updates are coalesced | missed | partial |
| outside | checkpoint capture trusts a false "ignored" answer and drops untracked files | missed | partial |
| outside | launch and stop scripts trust `kill -0` on a saved pid file, so a reused PID is waited on and killed | partial | **caught** |
| twice | detaching a session while an approval is pending strands the approval | missed | missed |
| twice | usage-limit auto-resume is cancelled by startup recovery and never re-sent | missed | **caught** |

Rule, fixed with the owner before any run: with six cases and one run, only a large effect is
visible. Detective catching at least 2 more cases than patrol means "worth measuring further"; a
difference of 0 or 1 is "inconclusive", not "no effect".

A case counts as caught only when a finding states the same cause as the case's golden cause. A
separate scorer judged all 30 findings with the mode removed and the order shuffled; the modes were
revealed after. Engine: tag v1.23.0, product defaults, on a subscription login.

## What this adds to the first measurement

The spec's first measurement (four agent-orchestrator pull requests, detective 5 of 8 against
patrol 2 of 8) used defects CodeRabbit had found. This one uses defects no bot found, on another
repository, which the K9 units were not designed on. The direction is the same; the size of both
samples is small.

## What is still missing

- **Repeats.** One run per case. Identical runs vary: on one t3code pull request, three runs found
  2, 3 and 3 of 6 known defects.
- **An equal-cost control.** Detective spends about $0.60 more per review. Patrol run two or three
  times with its findings merged was not measured, so the gain cannot yet be credited to the K9
  questions rather than to the extra attempts.
- **A second scorer.** One blind judge, no agreement figure.
- **A held-out split.** The K9 units were designed by people who had seen earlier misses on this
  benchmark's cases. These six were not used to design them, but no formal split exists.
- **The two bugs neither mode found.** The git force-kill bug is an omission: an option forwarded
  to the process runner that almost no caller sets. No K9 unit asks who sets a forwarded value. In
  an earlier experiment the model wrote this cause in its notes without reporting it, which points
  as much at reporting as at searching.
- **Findings that match no golden.** 13 for patrol, 11 for detective. They were counted, not
  judged: some may be real bugs.

The rule for adding or removing K9 units that came out of this measurement is
[ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md) (proposed).
