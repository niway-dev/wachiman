---
title: Adaptive squad
description: After patrol's batches, a free gate rates the change light, standard or exhaustive, and only a risky change gets one lead call and at most three specialists per pull request.
lastVerified: 2026-12-12
paths:
  - src/squad
---

## What it does

Patrol spends one call per batch and never looks twice at a risky hunk. The adaptive squad spends more only
where the change is dangerous, and picks the question from the change instead of from a fixed list. After
every batch has run, a deterministic gate rates the whole change; a `light` change costs nothing more, and a
`standard` or `exhaustive` one gets a lead call that names tasks and up to three specialists that check
them. It is on by default and is not a mode: it runs inside [patrol](patrol.md). The exception is the
[one-reader default](patrol.md#one-reader): on `claude-code` with a Claude Opus or Sonnet 5.6 review model the
five-question one reader runs without the squad unless the operator set `WACHIMAN_ADAPTIVE_SQUAD` (or
`WACHIMAN_EXP_LEAD`), which wins. The default engine model is Opus 5.6, so a user who never picks a model
runs without the squad; every other model, Sonnet 5.5 included, keeps it on. Evidence and history:
[record](../research/2026-12-12-adaptive-squad-record.md).

## How it works

1. The squad runs once per review, after all batches and before the confidence rule, the verifier and the
   anchors (`src/engine.ts`), with the room the batches left (`batchTotal - spent`).
2. The gate (`assessEscalation`, `src/squad/gate.ts`) costs nothing. A change with no production code
   (documentation, tests, translations, styles) is `light`. A generated file
   (`isGeneratedFile`: `*.sql.go`, `*.pb.go`, `*_generated.*`, `*.gen.go`, `*.min.js`) is not production code here, except
   to a `.wachiman.yml` path rule, which the maintainers wrote on purpose. A signal line is recorded once. Otherwise any danger signal makes it
   `exhaustive`, any other structural signal `standard`, and none `light`, whatever its size.
3. `standard` signals: an `unproven` blocker or fix claim of the hunk ledger (a `safe` dismissal without a
   valid citation counts), or an `unproven` `consider` claim (not downgraded) whose explanation touches a
   stateful, async or destructive boundary (`BOUNDARY_CLAIM_WORDS`); an open contract, or a closed one worded
   as a window, race or silent loss (`brief`, `narrow`, `window` but not "window object", `race`,
   `best-effort`, `silently`; a denial such as "no race" or "closes the window" does not count, "does not
   close the window" does); a fired data-path question, unless it sets `escalates: false` (the questions behind `WACHIMAN_EXP_OBLIGATIONS`,
   [review questions](review-questions.md#obligations)); a destructive-looking name called from outside the
   change (`DESTRUCTIVE_NAME`, aligned with the context graph's settling calls); parser, regex, state-machine
   code, or an `await` followed by a destructive call in added lines, asked only at 20 changed production
   lines or more (`SMALL_CHANGE_LINES`).
4. `exhaustive` signals: a `.wachiman.yml` path rule of severity critical or high
   ([repository settings](repository-settings.md)); a receiver field whose lock the changed method does not
   hold while other methods do, when the changed method names a field a lock holder names (a `String()` or
   a getter on an unrelated field is not a danger); sibling callers of a destructive change (with
   guard-asymmetric siblings ranked first); state written elsewhere (struct fields or module-level mutable
   variables); a security, authentication, billing, cryptography, migration, permission or persistence
   boundary (path, symbol or added-line words); and at least 150 changed production lines
   (`LARGE_CHANGE_LINES`) together with an open contract or at least two unproven claims.
5. Deterministic direct dispatch (`buildDirectTaskPlan`, `src/squad/direct.ts`) runs before the lead at $0.
   Ultra-high-precision structural hazards from the context graph — a guard-asymmetric sibling caller
   (`settle`) or an unheld receiver lock on a mutated field (`between`) — are `pinned`. When pinned hazards
   exist and there are no open contracts or severe (`blocker`/`fix`) unproven claims requiring lead
   synthesis, the squad bypasses the lead call completely ($0 routing) and dispatches the deterministic tasks
   directly. All broader signals (parser/regex code, `await` before a destructive call, plain state writers,
   closed-contract window language, open contracts, unproven claims) go through the lead so it can answer
   `escalate: false` ($0 specialists) when a pull request has no real risk. When the lead runs alongside
   pinned hazards, pinned tasks are merged ahead of lower-priority lead tasks so they cannot be crowded out.
6. The lead (`src/squad/prompts.ts`, at most 10 turns, budget the smaller of one call's budget and the room;
   Codex uses `WACHIMAN_MAX_TURNS` instead because it counts individual shell commands)
   names tasks, each with a playbook: `between`, `outside`, `twice`, `settle`, `spec` (parser/regex/grammar
   edge cases), `omission` (forwarded option, reset or cleanup omitted on another path) — written once in
   `src/squad/playbooks.ts` — or `custom`. `exhaustive` tells it to name one task per distinct risk.
7. Specialists run in parallel (each capped at 18 turns, `SPECIALIST_MAX_TURNS`, or `WACHIMAN_MAX_TURNS`
   on Codex, with its diff scoped to the
   files named in `start`, `other_side` and `open_also` up to 24 KB, `SPECIALIST_DIFF_CHARS`, and instructed
   to use ranged reads), each with an equal share of the room left, and answer `breaks`, `safe` or
   `cannot_tell`. A `breaks` answer becomes a finding; findings on files the change touched but the review
   left out are dropped, the rest merge through deduplication. Specialists run on the primary provider
   by default; see [Role routing](#role-routing) for another local provider and its one fallback.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_ADAPTIVE_SQUAD` | on, except off with the one-reader default unless set | Operator environment only (`WACHIMAN_EXP_LEAD` is the older name); no `.wachiman.yml` key. The one-reader default turns it off unless either name is set, and the explicit value wins. Skipped when `WACHIMAN_LENSES` selects K9 units unless `WACHIMAN_EXP_SQUAD_WITH_LENSES=1`; the `repro` unit of `--exec` does not count | The gate runs after the batches, and a risky change gets the lead and specialists. `0` or `false` turns it off | Not planned |
| `WACHIMAN_LEAD_MAX_TASKS` | `3` | Operator environment. A positive integer, never above 3 | Lowers the most specialists one pull request may use; a tier's own cap is never raised | Not planned |
| `WACHIMAN_EXP_SQUAD_WITH_LENSES` | off | Operator environment; `1`/`true` keeps Adaptive Squad alongside `WACHIMAN_LENSES` K9 units | Keeps the squad running when K9 lenses are selected; the default K9-lens skip stays unchanged | When the benchmark probe retires the switch |
| `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` / `_MODEL` / `_EFFORT` | primary provider, primary model and effort | Operator environment, `wachiman local` only; below it `~/.wachiman/config.json` `roles.squadSpecialist`, never `.wachiman.yml` | Routes specialists to another local provider; see [Role routing](#role-routing) | Not planned |

## Role routing

`WACHIMAN_SQUAD_SPECIALIST_PROVIDER`, `_MODEL` and `_EFFORT` route adaptive squad specialists to
another local provider in `wachiman local`. The same role can be stored under
`~/.wachiman/config.json` `roles.squadSpecialist`; precedence is whole-role explicit env >
`config.json roles` > primary. A same-provider specialist follows the primary model and effort
unless `_MODEL` or `_EFFORT` names its own (or stored roles supply them, with stored model and
effort explicit); an inherited primary model carrying a `#variant` is reduced to its base model
when `_EFFORT` is explicit, so the requested effort applies. Cross-provider specialists default to
the other provider's default model, and per-call cost rows record the specialist's model.

An unavailable provider degrades the specialist to the primary under
`WACHIMAN_ON_PROVIDER_UNAVAILABLE=warn`; `fail` exits 2. When a specialist call on another provider
fails, errors, or returns no structured answer (never after a budget stop), it retries once on the
primary with the remaining budget (`budgetUsd - failedCost`, skipped if below `MIN_BATCH_USD`),
logs one warning, and folds the failed call's cost and usage into the totals. Findings from either
call name the provider and model that answered in `sources`; the same rule applies to a verifier
routed to another provider. The specialist is not opened when `WACHIMAN_LENSES` selects K9 units
and `WACHIMAN_EXP_SQUAD_WITH_LENSES` is not set.

## Contracts

- **Read-only:** the squad runs no code and does not change the verifier.
- **Caps:** `light` 0 specialists, `standard` at most 2, `exhaustive` at most 3 (`TIER_MAX_TASKS`); 3 per pull
  request in all (`PR_SPECIALIST_CAP`). No room left means the squad, or the next specialist, is skipped.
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
- **Off with the one-reader default unless the operator sets it.** The measured pair that made
  the [five-question one reader the default for Claude Opus and Sonnet 5.6](patrol.md#one-reader) ran without the squad
  ([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md)).
  The default engine model is Opus 5.6, so a user who never picks a model runs without the squad; every
  other model, Sonnet 5.5 included, keeps it on. *Rejected:* running the squad with the default one reader (not
  the measured pair); turning it off for every model (the others keep it). *Reopen when:* a trial measures the
  one reader with the squad, or the owner changes the default pair.
- **A free gate decides before any call.** *Rejected:* always running the lead (a documentation change would
  pay for a call that answers "nothing to ask"); size as a danger signal (a large mechanical change is not
  risky). Evidence: an ungated lead escalated on 26 of 26 runs
  ([record](../research/2026-12-12-adaptive-squad-record.md#evidence-before-the-gate)). *Reopen when:* the same
  measurement as the exception above.
- **The cap is the pull request's, not the batch's.** The squad runs once per review, after every batch, and
  its cost comes out of the room the batches left. *Rejected:* a per-batch cap (specialists would multiply
  with the pull request's size). *Reopen when:* the same measurement as the exception above.
- **An operator switch allows the squad beside K9 lenses.** `WACHIMAN_EXP_SQUAD_WITH_LENSES=1`
  keeps Adaptive Squad enabled alongside `WACHIMAN_LENSES` when explicitly requested, so a Heavy
  probe can combine Frontier Patrol, Adaptive Squad and one DeepSeek K9 unit; the default K9-lens
  skip is unchanged and every other value stays off/invalid. *Rejected:* silently enabling both
  for every `WACHIMAN_LENSES` caller. *Reopen when:* the benchmark probe finishes and either
  promotes a Heavy second-opinion trigger or retires the switch.
- **Specialists may route to another local provider with one fallback to primary.** Routing adds
  cost or latency only on stages the consumer opted into, sends code only to providers they chose,
  falls back once to the primary within remaining budget, and attributes findings and cost rows to
  the answering provider/model. *Rejected:* silently failing the whole review or falling back to
  an unapproved provider. *Reopen when:* benchmark measurements remove the cross-provider benefit
  or a provider needs a different fallback policy.

## Gotchas

- A `standard` or `exhaustive` review costs one lead call plus up to three specialist calls more, out of the
  same total budget; a `light` one costs the same as before. The estimate does not count the squad.
- The signals are a heuristic: the gate is deterministic and tested without a model, and a defect in a change
  it rates `light` is left to patrol alone.
- Existing consumers see new findings and a `Squad:` footer note on risky changes after upgrading to v2.
- With `WACHIMAN_EXP_PROMPT=v1` there is no ledger, so no unproven claims reach the gate.
