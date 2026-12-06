# ADR 0077: The verifier's model may be set in `.wachiman.yml`, read from the base commit

- **Status:** proposed 2026-12-06, implemented by the pull request that adds the verifier context graph. Reverses one rejected
  alternative and one non-goal of [ADR 0049](0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md);
  everything else in that ADR stands.
- **Date:** 2026-12-06

## Context

ADR 0049 kept the verifier's model out of the settings file: it would be "a third spend knob in a
file a repository edits freely". Its reopen condition says another spend setting needs its own
decision about where it is read from. This is that decision.

The reason to reopen: the verifier runs on its own model (`claude-opus-5-5` by default, effort
`high`, [ADR 0027](0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md)),
and a cheaper one such as `claude-sonnet-5-5` is a real choice now that the verifier also receives the
context graph. A repository that makes that choice had only a workflow input and an environment
variable, so a laptop run (`wachiman local`) and the pull request run could disagree.

## Decision

1. `.wachiman.yml` accepts `verifier_model`, with the same validation as `model`: a non-empty name,
   and on Claude Code a name that is not a known Claude model is skipped with a warning.
2. It is read from the base commit in Actions and the merge-base locally, never from the head, so a
   pull request cannot change its own verifier by editing the file (the rule of ADR 0049).
3. Precedence, highest first: `--verifier-model` (`wachiman local`), `WACHIMAN_VERIFIER_MODEL` or the
   workflow input, `.wachiman.yml`, `claude-opus-5-5`. The workflow input now defaults to empty, so the
   file can apply in Actions.
4. The file is read for it only when verification is on.
5. The default model does not change.

## Alternatives rejected

- **Keep it an input and a variable only.** Two places that cannot see each other, and a laptop run
  that does not match the pull request.
- **Change the default to a cheaper model.** No benchmark says it is as good; that is a separate
  decision.

## Consequences

- A repository can set the verifier's cost in the committed file, with the same trust model as
  `model`: an edit applies to pull requests opened after it merges.
- A workflow that passes `verifier_model` explicitly keeps exactly what it had.

## Non-goals

- No other verifier setting in the file (the severity floor, the budget): they stay variables.
- No change to the verifier's effort, always `high`.

## Reopen when

- A benchmark shows a cheaper verifier model should be the default: change the default instead.
