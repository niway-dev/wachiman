# Review loop: round-cap prior art and the unbuilt final full pass

This record holds the evidence and the open design behind the [review loop](../features/review-loop.md)
feature doc: what other tools do about round caps, the final full pass that was designed but not
built, the failures the loop guards against and how the shipped code differs from the first design.
Design of 2026-11-11, amended 2026-11-12.

## Round-cap prior art

Researched 2026-11-11.

- Macroscope CLI has an `autoloop` capped at five cycles
  (<https://macroscope.com/blog/introducing-macroscope-cli>).
- Anthropic asks the author to reconsider after three rounds
  (<https://claude.dev/blog/solving-code-review-at-anthropic/>).
- Cursor Bugbot Autofix stops after three runs per pull request per day, per a staff reply on the
  forum (<https://forum.cursor.com/t/bugbot-autofix-stopping-mid-pr/161079>).
- One pull request was reported with more than 50 review rounds before its author stopped it; this
  is why "no cap, loop until clean" was rejected.

These tools report that the first round carries most of the value.

## Designed, not built: a final full pass

A converged loop reviewed the whole range once (round 1) and only the fix commits after it, so
interactions between a fix and code outside the fix range are not re-read. The design asked whether
the loop should end with a full pass; the default was no, with the outcome saying "converged on
incremental rounds", which the code prints. Slice: the loop. Reopen: converged loops are later
found to hide a defect a full pass would catch; then make the final full pass the default.

## How the code differs from the first design

- The first design released a `not-repeated` finding when the history said its lines changed. The
  amendment of 2026-11-12 moved the decision into the loop, from the round's own result and the
  code, because a review on another branch shares the history and could settle the loop's findings.
  States written by the first version still carry `linesChanged` and are read for compatibility.
- The design was recorded as not implemented; it shipped in `src/loop/`.
- Not in the design: a round with no new commit makes no model call; a round lists memory
  candidates; the loop takes `--verify`, `--distributed-repo` and `--sibling` like `local`.

## Failures the design guards against

Risks, not incidents: an agent marking findings `wrong` to make the loop converge (a reason is
required and each is listed for the owner); a loop that never ends (the round cap); a loop that
reports "converged" after only reviewing fix commits (the outcome says so; final full pass above).

## Acceptance criteria

Covered by `src/loop/stop-rule.test.ts` and `src/loop/loop.test.ts` with no model call: a seeded
Blocker exits 10 with its id; a fixing commit is reviewed alone and exits 0; the call past the cap
exits 11 with `round cap`; a finding judged `wrong` with a reason is released and listed; a Blocker
at an unchanged line in a changed file stays open; it is released when a later commit changes its
lines and that round does not report it; a review that fails twice exits 11 with `review failed`.

## Status unclear (owner to confirm)

- Whether the final full pass should become the default; no evidence either way is recorded.

## Provenance

Part of the design tracked in [issue 181](https://github.com/niway-dev/wachiman/issues/181), with
PR Confidence and the local store.
