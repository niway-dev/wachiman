# ADR 0067: Review depth is one mode setting, and patrol stays the default

- **Status:** accepted on 2026-12-02, implemented with this setting. Applies
  [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) (opt-in, off by
  default), [repository settings](../features/repository-settings.md) (read at
  the base commit) and
  [ADR 0062](0062-a-review-the-run-cannot-pay-for-in-full-is-skipped-and-the-operator-approves-a-budget-for-one-head.md)
  (the budget gate). Design: [review modes](../specs/2026-12-02-review-modes-design.md).
  It departs from ADR 0064 decision 2 (new behavior lives in the settings file only) by also adding
  a workflow input and `WACHIMAN_MODE`, because `mode` changes cost like `model` and `effort` do
  ([repository settings](../features/repository-settings.md)). ADR 0064 decision 4 (this repository turns a flag on first) is left to the owner: this
  change does not turn detective on in this repository's `.wachiman.yml`.
- **Date:** 2026-12-02
- **Amended 2026-12-02:**
  - K9 units run only on batches that contain at least one code file.
  - When a batch's review call fails, the K9 findings already paid for are still posted, and the
    batch's files are carried to the next review.
  - Budgets are unchanged per mode; the suggestion of 12 and 24 for detective is withdrawn.
  - A running review is not cancelled by a push; GitHub keeps one pending run. This amends
    [ADR 0011](0011-review-every-push-incrementally.md) decision 1 (see its amendment).

## Context

On four fresh agent-orchestrator pull requests with eight important defects, the released engine
caught 2 for $0.37 per pull request. Adding three focused calls per batch, each looking for one
shape of defect, caught 5 for $1.45 per pull request
([measurement](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md#fair-test-on-four-fresh-pull-requests-2026-12-02)).
Some owners will pay four times more to catch more than twice as many serious bugs; others will
not. Making the deeper review the default would raise every consumer's bill without asking.

## Decision

1. One setting, `mode`, chooses how deep a review goes. Values: `patrol` and `detective`.
2. `patrol` is the default and is the released engine, unchanged.
3. `detective` is patrol plus one extra call per batch for each defect shape (a "K9 unit"), on the
   review's model, merged into the same findings, judge and comment.
4. `mode` is read like `model` and `effort`: the one-review command, then the workflow input or
   `WACHIMAN_MODE`, then `.wachiman.yml` at the base commit, then `patrol`. An unknown value falls
   back to `patrol` with a warning.
5. The cost estimate counts every call the mode makes (K9 calls only for batches that will run
   them: a batch runs K9 units only when it has at least one code file), so the budget gate applies unchanged. A batch that runs K9 units makes 1 + the K9 units model calls, and the estimate carries that count only when some batch runs them, so a patrol estimate has none. Budgets are the same in both modes.
6. The comment footer names the mode, and only when a K9 unit ran: a patrol review, or a detective
   review in which no K9 unit ran, shows no mode note.
7. Product names are police names (patrol, detective, K9 unit, judge; `squad` was reserved and is now taken by the adaptive squad, [ADR 0078](0078-patrol-escalates-by-risk-with-a-lead-and-at-most-three-specialists.md)). Research code
   names do not appear in the product.

## Alternatives rejected

- **Make the lenses the default.** Better recall for everyone, but every consumer's cost rises
  about fourfold without consent. Contradicts ADR 0064.
- **One boolean per lens in `.wachiman.yml`.** Fine-grained, but asks the owner to understand each
  defect shape to choose cost. The lens list will change as research goes on; a mode name absorbs
  that change, a list of booleans breaks it.
- **A higher `effort` instead of a mode.** More effort spends more on the same many questions; the
  missed defects are shapes the call does not look for, not ones it looks at too briefly. Not
  measured head to head; a repeat run can test it.
- **A different, cheaper model for the K9 calls.** Not measured; out of scope until it is.

## Consequences

- Detective reviews of large pull requests hit the default `budget_usd` more often and are skipped
  with a priced comment until approved. The skip comment offers an approval command that keeps the
  mode. The worst case is the same as patrol's: `budget_usd` per review, `auto_budget_usd` per pull
  request.
- A new defect shape joins detective by changing the K9 list, which changes detective's cost and
  findings for every repository that chose it. Each such change gets a changelog line and a
  measurement in the research note; what that measurement must show is in
  [ADR 0068](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md).
- `WACHIMAN_LENSES` stays an undocumented experiment variable.

## Non-goals

- The multi-agent `squad` mode (the adaptive squad of ADR 0078 is not a mode: it runs inside `patrol` and `patrol-v2`).
- Per-lens configuration for consumers.
- Changing patrol.

## Reopen when

- Detective's extra cost falls under about 1.5× patrol (for example with a cheaper model for the K9
  calls), so it could become the default; or
- a repeat measurement shows detective does not catch clearly more important defects than patrol.
