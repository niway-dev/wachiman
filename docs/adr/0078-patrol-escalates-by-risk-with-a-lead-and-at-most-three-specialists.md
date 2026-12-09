# ADR 0078: Patrol escalates by risk, with a lead and at most three specialists

- **Status:** accepted by the owner on 2026-12-06, as part of Wachiman v2.0.0
  ([#423](https://github.com/niway-dev/wachiman/issues/423)), including shipping the squad on by default. It is **an
  exception to** [ADR 0064, new review behavior is opt-in and off by
  default](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md): the squad is on
  by default. The reasons and the condition that reopens this are below. It builds on
  [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
  (`detective` keeps its fixed K9 units) and on
  [ADR 0076, patrol v2's hunk ledger](0076-patrol-v2-adds-a-checked-hunk-ledger-as-an-opt-in-review-mode.md)
  (its unproven claims are one of the signals). Source tracking is
  [ADR 0070](0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md).
- **Date:** 2026-12-06

## Context

`detective` adds three fixed K9 calls to every review, so a one-line documentation fix costs the same
extra money as a change to a payment path. `patrol` costs one call per batch and never looks twice at
a risky hunk. What is missing is a way to spend more only where the change is dangerous, and to
choose the question to ask from the change itself instead of from a fixed list.

An earlier experiment (a lead that reads the change and starts specialists) showed that the reasoning
works, but it was opt-in and ran only on an engine signal. This design keeps the lead and the
specialists and adds a gate in front of them, the K9 reasoning as playbooks, and the hunk ledger's
doubts as input.

## Decision

1. **One gate decides the tier before any call, at no cost** (`src/squad/gate.ts`). `light`: no lead,
   no specialist. `standard`: one lead call, at most 2 specialists. `exhaustive`: one lead call, at
   most 3 specialists, and an explicit instruction to name one task per distinct risk. The result,
   the log and the lead's prompt record the tier and every signal behind it.
2. **`light` is the default outcome.** Documentation, comments, tests, and any change with no
   structural signal get no extra call. Size alone is not a signal.
3. **`standard` fires on:** a blocker or fix claim the hunk ledger could not prove (a safe claim with
   no valid citation counts), an open contract, or a closed one worded as a window, race or silent
   loss (text that denies one, such as "no race", "closes the window" or "the window object", does not
   count; "does not close the window" does), a fired data-path question, a destructive-looking name called from outside the change, or
   parser, regex and state-machine code at 20 changed lines or more.
4. **`exhaustive` fires on any of:** a `.wachiman.yml` path rule of severity critical or high
   ([ADR 0058](0058-path-rules-in-wachiman-yml-read-from-the-base-commit.md)); a receiver field
   whose lock the changed method does not hold while other methods do and the changed method names a
   field that a lock holder also names (a `String()` or a getter on an unrelated field is not a
   danger); sibling callers of a
   destructive change; state the receiver writes from elsewhere; a security, authentication, billing,
   cryptography, migration, permission or persistence boundary (path words, symbol words or added
   lines); a change of 150 lines or more together with an open question.
5. **The lead picks a playbook per task** (`between`, `outside`, `twice`, `settle`, or `custom`), and
   the specialist gets that playbook's checklist. They are the four K9 bug shapes, written once in
   `src/squad/playbooks.ts`; `detective`'s units are unchanged.
6. **The cap is the pull request's: 3 specialists in all**, because the squad runs once per review,
   after every batch. Its cost comes out of the room the batches left, and with no room it is skipped.
7. **A squad call never fails the review.** A lead or specialist that errors, returns nothing usable
   or finds no room is a warning; the patrol findings stay.
8. **A specialist's `breaks` verdict is a finding** with source `squad:specialist`. A location in a
   file the change did not touch is allowed and is anchored `outside`.
9. **It is on by default for `patrol`.** (Before 2.0.0 it was on for `patrol` and `patrol-v2` and off for
   `detective`, which already ran the K9 units. Since [ADR 0080](0080-version-2-ships-as-a-beta-that-turns-the-new-review-capabilities-on-by-default-and-limits-spend-by-day.md)
   `patrol` is the only mode, and the squad is skipped only when `WACHIMAN_LENSES` selects internal K9 units.) The operator turns it
   off with `WACHIMAN_ADAPTIVE_SQUAD=0` (`WACHIMAN_EXP_LEAD` is the older name). The word `squad`, which
   [ADR 0067](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md) reserved for a
   multi-agent review mode, is taken by this feature: the product has no other mode with that name.
10. **The result's optional `escalation` field** (`tier`, `reason`, `signals`, `maxSpecialists`, and
    what the squad did) is additive to `wachiman.review-result/2`. `/1` omits it. Its `status` is a short
    phrase for how the squad ended (`the lead call failed`, `the lead gave no usable answer`, `the lead
    asked for no specialist`, `no task started at a file of the head`, `no budget left for the lead`,
    `no budget left for a specialist`, `no specialist gave a usable answer`, or the counts of breaks,
    safe and cannot-tell answers). When no specialist answered, the footer prints the tier, that phrase
    and the cost, because the lead may have been paid.

## Alternatives rejected

- **Off by default, as [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  asks.** Safest for consumers and the usual rule. Rejected for this feature because a `light` review
  is unchanged and free, and the benefit is on the risky changes where a missed defect costs most; an
  opt-in would leave those repositories unprotected until they find the switch.
- **Always run the lead.** Simpler. Rejected because a documentation change would pay for a call that
  answers "nothing to ask".
- **A per-batch cap.** Rejected: a large pull request would multiply the specialists with its size.
- **Size as a danger signal.** Rejected: a large mechanical change is not a risky one.

## Consequences

- A `standard` or `exhaustive` review costs one lead call plus up to three specialist calls more than
  before, taken out of the same total budget. A `light` one costs the same as before.
- The gate is deterministic and tested without a model; the signals are a heuristic, so a defect in a
  change the gate rates `light` is still left to patrol alone.
- Existing consumers see new findings and a `Squad:` footer note on risky changes after upgrading,
  which [ADR 0064 decision 2](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  calls a policy change.

## Explicit non-goals

- No `.wachiman.yml` key for the squad yet; the operator environment is the only switch.
- `detective` is unchanged and does not run the squad.
- The squad does not run code and does not change the verifier.

## Reopen when

- The owner rejects the default-on exception: switch it to off by default and add the settings key.
- Measured benchmark cost or false-positive rate on `standard` reviews is worse than the gate's
  tier choice justifies.
