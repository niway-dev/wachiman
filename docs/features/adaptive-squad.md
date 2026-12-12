---
title: Adaptive squad
description: After patrol's batches, a free gate rates the change light, standard or exhaustive, and only a risky change gets one lead call and up to five specialists per pull request, by risk.
lastVerified: 2026-12-12
paths:
  - src/squad
---

## What it does

Patrol spends one call per batch and never looks twice at a risky hunk. The adaptive squad spends more only
where the change is dangerous, and picks the question from the change instead of from a fixed list. After
every batch has run, a deterministic gate rates the whole change; a `light` change costs nothing more, and a
`standard` or `exhaustive` one gets a lead call that names tasks and up to two, three, four or five
specialists that check them. It is on by default and is not a mode: it runs inside [patrol](patrol.md). Evidence and history:
[record](../research/2026-12-12-adaptive-squad-record.md).

## How it works

1. The squad runs once per review, after all batches and before the confidence rule, the verifier and the
   anchors (`src/engine.ts`), with the room the batches left (`batchTotal - spent`).
2. The gate (`assessEscalation`, `src/squad/gate.ts`) costs nothing. A change with no production code
   (documentation, tests, translations, styles) is `light`. Otherwise any danger signal makes it
   `exhaustive`, any other structural signal `standard`, and none `light`, whatever its size. A test file (including `_test.go`, `test_*.py` and `e2e/`) and a generated
   file (`*.sql.go`, `*.pb.go`, `*.gen.go`, `*_generated.*`, `*.min.js`) are not production code: they raise no
   signal (a `.wachiman.yml` path rule that names a generated file still fires), and a change made only of them
   is `light`.
3. `standard` signals: an `unproven` blocker or fix claim of the hunk ledger (a `safe` dismissal without a
   valid citation counts); an open contract, or a closed one worded as a window, race or silent loss
   (`brief`, `narrow`, `window` but not "window object", `race`, `best-effort`, `silently`; a denial such as
   "no race" or "closes the window" does not count, "does not close the window" does); a fired data-path
   question; a destructive-looking name called from outside the change (a name that starts with `delete`, `clear`,
   `complete`, `reset`, `remove`, `drop`, `close`, `destroy`, `purge`, `cancel`, `abort`, `forget`, `release`,
   `evict`, `finish` or `resolve`, the context graph's settling verbs, without `mark` and with `abort`); parser, regex or state-machine
   code, asked only at 20 changed production lines or more (`SMALL_CHANGE_LINES`).
4. `exhaustive` signals: a `.wachiman.yml` path rule of severity critical or high
   ([repository settings](repository-settings.md)); a receiver field whose lock the changed method does not
   hold while other methods do, when the changed method names a field a lock holder names (a `String()` or
   a getter on an unrelated field is not a danger); sibling callers of a destructive change (a symbol that "settles through" its own name is a wrapper restating
   itself and is dropped); state the
   receiver writes from elsewhere; a security, authentication, billing, cryptography, migration,
   permission or persistence boundary (path, symbol or added-line words); and at least 150 changed
   production lines (`LARGE_CHANGE_LINES`) together with an open contract or at least two unproven claims.
   Every signal line is kept once, and the dangers come ahead of the standard signals.
   An `exhaustive` change is **high risk** in up to three ways: at least 5 distinct danger signals
   (`HIGH_RISK_DANGER_SIGNALS`), at least 400 changed production lines (`HIGH_RISK_LINES`) together with a
   danger signal, or a file under a `critical` path rule. It may use 3 specialists, plus one for each way, up to
   the pull request's 5 (`specialistCap`).
5. The lead (`src/squad/prompts.ts`, at most 10 turns, budget the smaller of one call's budget and the room)
   names tasks, each with a playbook: `between`, `outside`, `twice`, `settle` (the four K9 shapes, written
   once in `src/squad/playbooks.ts`) or `custom`. `exhaustive` tells it to name one task per distinct risk.
6. Specialists run in parallel, each with an equal share of the room left, and answer `breaks`, `safe` or
   `cannot_tell`. A `breaks` answer becomes a finding; findings on files the change touched but the review
   left out are dropped, the rest merge through deduplication.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_ADAPTIVE_SQUAD` | on | Operator environment only (`WACHIMAN_EXP_LEAD` is the older name); no `.wachiman.yml` key. Skipped when `WACHIMAN_LENSES` selects K9 units; the `repro` unit of `--exec` does not count | The gate runs after the batches, and a risky change gets the lead and specialists. `0` or `false` turns it off | Not planned |
| `WACHIMAN_LEAD_MAX_TASKS` | `5` | Operator environment. A positive integer, never above 5 | Lowers the most specialists one pull request may use; a tier's own cap is never raised | Not planned |

## Contracts

- **Read-only:** the squad runs no code and does not change the verifier.
- **Caps:** `light` 0 specialists, `standard` at most 2, `exhaustive` at most 3 (`TIER_MAX_TASKS`), 4 or 5 when
  the change is high risk (`specialistCap`); 5 per pull request in all (`PR_SPECIALIST_CAP`, `MAX_TASKS`). No room left means the squad, or the next specialist, is skipped.
- **It never fails the review:** a lead or specialist that errors, returns nothing usable or finds no room is
  a warning, and so is a throw of the whole step; the patrol findings stay.
- **Findings:** a specialist's `breaks` verdict has source `squad:specialist`
  ([finding sources](finding-sources.md)). A location in a file the change did not touch is allowed and is
  anchored `outside`.
- **Result and footer:** the optional `escalation` field (`tier`, `reason`, `signals`, `maxSpecialists`, and
  what the squad did) is additive to `/2`; `/1` omits it. Its `status` is one phrase: "the lead call
  failed", "the lead gave no usable answer", "the lead asked for no specialist", "no task started at a file
  of the head", "no budget left for the lead", "no budget left for a specialist", "no specialist gave a
  usable answer", or the counts of breaks, safe and cannot-tell answers (`src/squad/run.ts`). When no
  specialist answered, the `Squad:` footer prints the tier, that phrase and the cost, because the lead may
  have been paid. The log and the lead's prompt record the tier and every signal.

## Decisions

- **On by default, an accepted exception to the opt-in rule.** A `light` review is unchanged and free, and
  the benefit is on the risky changes where a missed defect costs most. Accepted by the owner on
  2026-12-06 with the [version 2 tracking issue](https://github.com/niway-dev/wachiman/issues/423).
  *Rejected:* off by default as the [opt-in rule](repository-settings.md#decisions) asks (it would leave risky
  repositories unprotected until they find the switch). *Reopen when:* the owner rejects the exception
  (switch it off and add a settings key), or measured cost or false positives on `standard` reviews are worse
  than the tier choice justifies.
- **A free gate decides before any call.** *Rejected:* always running the lead (a documentation change would
  pay for a call that answers "nothing to ask"); size as a danger signal (a large mechanical change is not
  risky). Evidence: an ungated lead escalated on 26 of 26 runs
  ([record](../research/2026-12-12-adaptive-squad-record.md#evidence-before-the-gate)). *Reopen when:* the same
  measurement as the exception above.
- **The ceiling is 5, and only a high-risk `exhaustive` change reaches above 3.** `light` stays 0, `standard` 2
  and a normal `exhaustive` 3; a change with a cluster of danger signals, 400 or more changed production lines
  plus a danger, or a `critical` path rule may use 4 or 5, still bounded by `WACHIMAN_LEAD_MAX_TASKS` and the
  room left. *Rejected:* a flat 5 on every `exhaustive` change (a small change would pay for questions it has
  no risk to ask). *Reopen when:* the cost of clean or routine pull requests rises by more than 20%.
- **Tests and generated files carry no signal.** `fileKind` and the evidence module's `isTestFile` agree on
  what a test is, and `isGeneratedFile` of the context graph decides what is generated, so `store_test.go` and
  `queries.sql.go` no longer fire a migration or state-handling danger. A path rule the repository wrote still
  fires on a generated file: it named that file on purpose. `fileKind` is shared, so the change also reaches
  the risk score and batch order, which code batches get a context graph, and the squad's annotated diff: a
  Go, Python or `e2e/` test now counts as a test there too. *Rejected:* keeping the gate's own
  list of test paths (it had drifted). *Reopen when:* a user wants a test-only Go pull request to run the squad.
- **The cap is the pull request's, not the batch's.** The squad runs once per review, after every batch, and
  its cost comes out of the room the batches left. *Rejected:* a per-batch cap (specialists would multiply
  with the pull request's size). *Reopen when:* the same measurement as the exception above.

## Gotchas

- A `standard` or `exhaustive` review costs one lead call plus up to five specialist calls more (three for a normal one), out of the
  same total budget; a `light` one costs the same as before. The estimate does not count the squad.
- The signals are a heuristic: the gate is deterministic and tested without a model, and a defect in a change
  it rates `light` is left to patrol alone.
- Existing consumers see new findings and a `Squad:` footer note on risky changes after upgrading to v2.
- With `WACHIMAN_EXP_PROMPT=v1` there is no ledger, so no unproven claims reach the gate.
