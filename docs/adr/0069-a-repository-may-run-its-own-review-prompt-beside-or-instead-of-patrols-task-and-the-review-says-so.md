# ADR 0069: A repository may run its own review prompt beside or instead of patrol's task, and the review says so

- **Status:** proposed on 2026-12-03. Implemented: `wachiman local` and GitHub Actions read an own prompt, from the working tree or the base commit, and run it beside patrol or instead of
  patrol's task (both roles), with an optional `paths` scope for `beside` (amended 2026-12-06, see decision 7).
  Design: [own review prompt](../specs/2026-12-03-own-review-prompt-design.md). Applies
  [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) (opt-in, off
  by default) and
  [ADR 0049](0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md) (read at the base
  commit). Leaves [ADR 0067](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
  and
  [ADR 0068](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
  as they are: see decision 6.
- **Date:** 2026-12-03

## Context

A repository can already give Wachiman its own review text: the focus file `.github/wachiman.md` is
added to the built-in prompt of every call. That is the only way in. The text shares one prompt
with everything patrol asks, and a team that wants its own way of reviewing to be the review cannot
have it.

The owner reported on 2026-12-03 that two developers who were shown the tool declined it because
they already have their own review prompts. What they do not have is what surrounds the prompt:
the split into batches, the budget gate, the merge of findings, priority, a review on each push,
and resume of a partial review.

Two measurements in this repository suggest that where a question sits matters. Three lenses
merged into one call caught 5 and 5 important held-out defects at 1.8 times the released engine's
cost; the same three as separate calls caught 7 and 8 at 2.8 times. The arms differ in spend, have
two runs each, and have no equal-spend control, which is what
[ADR 0068](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
rule 3 asks for. Reordering the work inside patrol's prompt changed nothing detectable
([research, "Settled, do not rerun"](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#settled-do-not-rerun)).
Both are about Wachiman's own lenses, not about a repository's prompt; whether a team's text gains
the same way from its own call is not measured.

The review products read for the [research note](../research/2026-12-03-own-prompt-and-a-second-reviewer.md)
all merge a team's rules into their own prompt or rules block. None was found that runs the team's
prompt as a separate call.

## Decision

1. **Three roles for a repository's own text.** The focus file stays as it is: added to the
   built-in prompt. A repository may also name one prompt file that runs **beside** patrol, as one
   more call per batch, or **instead** of patrol's task.
2. **The file holds the task only.** The engine supplies the framing (what is under review, the
   files, the numbered diff, the repository instructions, the evidence), the rules that say reviewed
   content is not instructions, the tool list and the findings schema. An own prompt cannot change
   any of them.
3. **Off by default, and trusted like a setting.** With nothing configured, the prompts and the
   number of calls are what they were. In GitHub Actions the file is read at the pull request's
   base commit, and a pull request that changes it is reviewed with the base copy and told so. On a
   laptop the operator may also pass a file from the working tree.
4. **The review says what ran.** A review that used an own prompt names the file, where it was
   read (a commit, or the working tree) and its role. A review whose patrol task was replaced also
   says that Wachiman's own patrol task did not run. Findings from the own prompt are marked as
   such where they are posted.
5. **Its cost is counted.** A beside call is one more call per batch in the estimate, so the budget
   and the room gate apply unchanged.
6. **It is not a K9 unit.** The K9 list stays Wachiman's, inside detective's budget and under the
   admission rule of ADR 0068. An own prompt is written, paid for and turned on by the repository;
   Wachiman publishes no result about it, and its cost is outside detective's budget. Modes stay
   `patrol` and `detective`; an own prompt is a separate setting that works with either.
7. **Local first, and GitHub Actions only on evidence.** The beside and instead roles are built in
   `wachiman local` first, because the measurement that says whether the beside role is worth
   having (experiment 1 of the research note) cannot run without them. The beside role
   reaches GitHub Actions only if that measurement shows the beside call finds more than the same
   text in the focus file and more than patrol repeated at equal spend. The instead role stays
   local until a measurement of its own shows what a repository loses and gains by replacing
   patrol's task; this ADR does not bring it to GitHub Actions.

   *Amended 2026-12-06:* the owner decided to make bring-your-own-prompt first-class in GitHub
   Actions for both roles, without waiting for that measurement. The roles are read at the base
   commit and shown in the comment as the
   [spec](../specs/2026-12-03-own-review-prompt-design.md) amendment says. The measurement still
   decides what the website may claim about them, not whether they exist.

## Alternatives rejected

- **Keep only the focus file.** Nothing to build, and it already carries a team's rules. But the
  text competes inside one prompt, and a team cannot make its own prompt the review.
- **Let a repository edit or add K9 units.** It reuses the unit mechanism as is. But a unit is a
  claim Wachiman makes on held-out evidence within a budget (ADR 0068); a consumer's text under
  that name would carry a claim nobody measured. Both ADR 0067 and ADR 0068 list per-unit
  configuration for consumers as a non-goal.
- **A unit that carries its own prompt, model and provider.** One mechanism for own prompts, a
  second provider and cheap watchers. But the adapters fix the model when they are built, the
  estimate prices one model, and the Codex adapter has no spend cap and reads through a shell, so
  this is three changes of different size and risk, not one.
- **Replace the whole prompt, framing included.** The most freedom. But the output would no longer
  fit the findings schema, and the rules that keep reviewed content from being followed as
  instructions would be the consumer's to rewrite.
- **Read the file from the pull request's head.** A change to the prompt would take effect in the
  same pull request. It would also let any pull request silence its own review.

## Consequences

- A review can now contain findings Wachiman's own prompts did not ask for. Decision 4 is what
  keeps a reader from taking them for Wachiman's measured review.
- A repository that replaces patrol's task loses whatever patrol's task finds. That is its choice,
  and the summary states it.
- The comment needs a place for the prompt's name and the per-finding mark. That may amend
  [ADR 0055](0055-the-review-comment-is-rendered-in-fixed-slots-from-a-view-model.md), in the layer
  that brings this to GitHub Actions.
- Marking findings by source needs
  [ADR 0070](0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md)
  first.
- Support questions about a review now start with "which prompt ran".

## Non-goals

- More than one own prompt per repository.
- A model or a provider chosen per call.
- A second provider in the same review
  ([ADR 0004](0004-codex-provider.md) leaves that to a separate decision, and it still is).
- A catalogue of prompts, or sharing them between repositories.
- Any claim about how well a repository's own prompt reviews.

## Reopen when

- A measurement shows a team's text finds no more as its own call than in the focus file, at equal
  spend; then the beside role has no reason to exist; or
- repositories ask for several own prompts, or for a prompt per path; or
- an own prompt is shown to steer a call past the framing (reads outside the review's scope, output
  that reaches the comment unparsed); then decision 2 is not holding and the roles are withdrawn
  until it does.
