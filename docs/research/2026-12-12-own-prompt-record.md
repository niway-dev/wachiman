# Own review prompt: the record

This page keeps the reason, the evidence, the history, the rejected designs in full and the open owner
questions behind the [own review prompt](../features/own-prompt.md#decisions). Design and acceptance
criteria: [own review prompt spec](../specs/2026-12-03-own-review-prompt-design.md) (tracker NIW2-946).
Experiments and the products read: [research note](2026-12-03-own-prompt-and-a-second-reviewer.md).

## Why

Proposed on 2026-12-03. The owner reported that day that two developers who were shown the tool declined it
because they already have their own review prompts. What they do not have is what surrounds the prompt: the
split into batches, the budget gate, the merge of findings, priority, a review on each push, and resume of a
partial review. A developer who has a prompt sees Wachiman as one more prompt.

## Evidence

Two measurements in this repository suggest that where a question sits matters:

- Three lenses merged into one call caught 5 and 5 important held-out defects at 1.8 times the released
  engine's cost; the same three as separate calls caught 7 and 8 at 2.8 times. The arms differ in spend, have
  two runs each, and have no equal-spend control, which the third rule of the
  [K9 admission rule](2026-12-12-k9-units-record.md#the-eight-rules) asks for.
- Reordering the work inside patrol's prompt changed nothing detectable
  ([research, "Settled, do not rerun"](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#settled-do-not-rerun)).

Both are about Wachiman's own lenses, not about a repository's prompt. **Not measured:** whether a team's
text gains the same way from its own call. That measurement (experiment 1 of the research note) is what the
first reopen condition of the feature doc waits for, and what decides what the website may claim.

## Prior art

The review products read for the research note all merge a team's rules into their own prompt or rules
block. None was found that runs the team's prompt as a separate call.

## History

- **Original plan (2026-12-03): local first, Actions only on evidence.** The beside and instead roles were
  built in `wachiman local` first, because experiment 1 cannot run without them. The beside role was to reach
  GitHub Actions only if that experiment showed the beside call finds more than the same text in the focus
  file and more than patrol repeated at equal spend; the instead role was to stay local until a measurement of
  its own showed what a repository loses and gains by replacing patrol's task. Building before measuring was
  accepted because the experiment needs the roles.
- **Reversed 2026-12-06:** the owner made bring-your-own-prompt first-class in GitHub Actions for both roles,
  read at the base commit, without waiting for the measurement. The measurement still decides what the
  website may claim, not whether the roles exist. `prompt.paths` (beside only) was added the same day.
- The build was four layers: finding sources; beside, locally; instead, locally; Actions (risks medium,
  medium, medium, high).
- The first design expected that the comment would need a new place for the prompt's name and the
  per-finding mark, possibly amending [review comment](../features/review-comment.md). It did not: the notices,
  the footer and the "Raised by" row are existing slots. Marking by source needed
  [finding sources](../features/finding-sources.md) first; it is built.
- The first design said modes stay `patrol` and `detective`, and that an own prompt's cost sits outside
  detective's budget. Version 2 retired `detective` (`REVIEW_MODES = ["patrol"]` in `src/lenses.ts`); the own
  prompt still works with any mode.

## Rejected in full

- **A unit that carries its own prompt, model and provider.** One mechanism for own prompts, a second
  provider and cheap watchers. But the adapters fix the model when they are built, the estimate prices one
  model, and the Codex adapter has no spend cap and reads through a shell, so this is three changes of
  different size and risk, not one.
- **Let a repository edit or add K9 units.** It reuses the unit mechanism as is. But a unit is a claim
  Wachiman makes on held-out evidence within a budget; both the mode-setting and the admission decisions list
  per-unit configuration for consumers as a non-goal.

## Non-goals

- More than one own prompt per repository.
- A model or a provider chosen per call; a second provider in the same review
  ([providers](../features/providers.md) leaves that to a separate decision). Since then, named K9 units may run
  on Codex locally ([Codex provider](../features/codex-provider.md#decisions)); the own prompt still has no
  per-call provider.
- A catalogue of prompts, or sharing them between repositories.
- Any claim about how well a repository's own prompt reviews.

## Status unclear (owner to confirm)

1. **Own prompt in Actions on upgrade.** A `prompt` key set only for local runs starts working in Actions
   after an upgrade. The opt-in rule says upgrading alone never changes a repository's reviews, and no
   exception is named for this. Accept it as a named exception in
   [repository settings](../features/repository-settings.md#decisions), or was it covered by the version 2
   major?
2. **"A prompt per path".** `prompt.paths` scopes one prompt to some batches. Is that the answer to the reopen
   condition, or does it stay open?
3. **`detective` in the original text.** The decision named modes `patrol` and `detective`; only `patrol`
   exists (`src/lenses.ts`). The feature doc states the surviving form (works with any mode).
4. **Not traced:** how the `instead` role interacts with the [adaptive squad](../features/adaptive-squad.md).
