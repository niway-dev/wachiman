# ADR 0076: Patrol v2 adds a checked hunk ledger as an opt-in review mode

- **Status:** proposed on 2026-12-06. The owner's acceptance is pending, and nothing here is on
  `main` yet. It applies [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  (opt-in, off by default) and reads the mode the way
  [ADR 0049](0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md) does (the base
  commit). It adds a third value to the mode setting of
  [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md),
  and changes that ADR's footer rule for the new value only. Design:
  [patrol v2 hunk ledger](../specs/2026-12-06-patrol-v2-hunk-ledger-design.md).
- **Date:** 2026-12-06

## Context

`patrol` makes one review call per batch. That call answers many questions at once, so it can spend
its attention on true but minor findings and never look at some hunks (the changed blocks of a diff).
[ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
answers this with extra calls, one per defect shape, at about four times the cost. It leaves the
primary call unchanged.

A different mechanism was measured in an experiment (the v5 experiment, `wachiman-benchmarks` PR 77)
on agent-orchestrator pull requests containing 33 CodeRabbit-found defects that `patrol` had missed
(0 of 33 for `patrol` by selection). It changes the primary call: the reviewer accounts for every
hunk, lists each non-trivial claim against a fixed set of invariants, and must cite a head line for
any claim it calls safe. The v5 variant caught 21 of 33, up from 10 of 33 for the v4 variant. Twelve
gains were attributed to mechanisms, and all twelve came from runs where the reviewer executed code. Production Wachiman is read-only, in both `wachiman local` and
the GitHub Actions workflow: it has `Read`, `Glob` and `Grep`, and no `Bash`. The gains therefore
may not transfer. The experiment's nine pull requests also already shaped the design, so they are
regression evidence, not a fair admission test.

## Decision

1. **`patrol-v2` is a third value of `mode`:** `REVIEW_MODES = ["patrol", "patrol-v2", "detective"]`.
2. **`patrol` stays the default and does not change.** Its prompt, output schema, findings and cost are
   the same in Actions and in `wachiman local`. This follows [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
   and [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md).
3. **A repository opts in through the existing precedence:** `/wachiman patrol-v2` or
   `/wachiman review --mode patrol-v2` (and `wachiman local --mode patrol-v2`), then the workflow input
   or `WACHIMAN_MODE`, then `mode: patrol-v2` in `.wachiman.yml` at the base commit. A pull request
   cannot switch its own review to `patrol-v2`.
4. **`patrol-v2` is not `detective`.** It changes the single primary batch call, where the omissions
   happen. It runs no K9 units, unless the internal `WACHIMAN_LENSES` variable names some. Detective
   stays patrol plus K9 units.
5. **Three mechanisms ship inside `patrol-v2`, and only these:**
   - a hunk ledger: the engine lists the hunks `H1..Hn` of each batch from the `@@` headers of the
     patch, and the output must cover every one;
   - several claims per hunk, checked against six invariant axes, with a ban on merging two defects
     into one finding;
   - a ban on weak dismissals: a claim may be `safe` only with a head citation, checked by the engine,
     and a one-sentence reason that names the line.
6. **An `unproven` claim is promoted to a question only with a concrete trigger and named evidence.**
   When the model gives both a trigger condition and the missing evidence for an `unproven` claim with
   `if_true_severity` of `blocker` or `fix`, the engine posts it as a finding one step lower
   (`blocker` to `fix`, `fix` to `consider`), with topic `question` and confidence `low`. An
   unqualified `unproven` claim stays in the ledger and posts nothing.
7. **Not in `patrol-v2`:** mutation proof, the `--resume` follow-up loop, `Bash` or subagents for normal
   reviews, and the per-site sweep. Mutation proof produced no attributed gain and certified two real
   bugs as safe, and it drove most of the 2.4 to 3 times cost increase. The follow-up loop ran 0 times
   in 26 reviews. Giving normal reviews execution changes the read-only guarantee, which needs its own
   decision.
8. **Promotion and retirement are fixed in advance.**
   - **Promote to default** only through a separate policy decision (as [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
     requires). It needs at least 3 runs per arm on held-out, read-only pull requests, beating both
     `patrol` and an equal-spend control (`patrol` run twice with findings merged). It also needs
     at most $10 of extra spend per extra real catch, as [ADR 0068, the K9 admission rule](0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
     uses, and a stable rate of wrong alarms.
   - **Retire or reopen** if the read-only development benchmark gains fewer than 5 of 33 extra catches
     over `patrol`, or if false alarms rise to an unacceptable level.
9. **The verifier gets three non-refutation rules, independent of `patrol-v2`.** The verifier of
   [ADR 0027, the verifier](0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md)
   may not call a finding refuted because a sibling with the same code is fine, because a test does not
   exercise the trigger, or because it restates the defect without naming a blocking guard, caller or
   type. This is a bug fix to an already opt-in feature, so [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
   decision 6 exempts it from a flag. It still needs a changelog note. The rules are prompt
   instructions: the engine cannot check them.
10. **Output.** `ReviewResultV2` carries an optional `hunkLedger` summary: its entries, and counts of
    coverage, downgrades and promotions. The v1 result omits it. The comment body does not render the
    ledger. The footer shows `Mode: patrol-v2` whenever `patrol-v2` runs. This changes
    [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
    decision 6 for that value only, which shows the mode note only when a K9 unit ran. `FindingCall`
    gains `"patrol-v2"`, so each finding records its source, as [ADR 0070](0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md) requires.

## Alternatives rejected

- **Make `patrol-v2` the default now.** It would change every consumer's cost and comments without
  asking, which [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  forbids. The read-only recall and the real cost are not yet measured.
- **Put the mechanisms inside `detective`.** Detective is patrol plus K9 units, and its future is under
  separate evaluation. The mechanisms change the primary call, so adding them to detective would
  mix two separate effects in one measurement.
- **Ship the full experiment variant.** Its mutation proof and follow-up loop added cost without an
  attributed gain. Rejected, as decision 7 records.
- **Give normal reviews `Bash` to get execution.** It would turn a read-only reviewer into one that
  runs code in every consumer's CI. This needs an ADR of its own.

## Consequences

- Wrong alarms may rise. A `fix` or `blocker` claim that is only a suspicion is posted as a question
  one level lower, so the reader sees it as uncertain. How often that happens is measured, not
  assumed.
- The citation check is mechanical. It catches a cited line that does not exist, but not a real guard
  that protects a different condition. A reviewer can cite a true line and still be wrong.
- Output grows with the number of hunks and claims, and a retry rereads the batch. The cost is not
  measured in the configuration that ships. Missing hunks join the existing batch retry, so one retry
  budget covers both causes.
- The verifier rules drop fewer findings. Consumers who turned on verification will see more
  findings posted, for the same diff, when the verifier would otherwise refute on the banned grounds.
- `patrol-v2` gets its own footer rule, so the footer behavior differs by mode.
- The name `hunk_ledger` appears in JSON output. [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
  keeps research code names out of the product. Whether a descriptive field name is acceptable is an
  open question for the owner.

## Non-goals

- Making `patrol-v2` the default, or removing `patrol`.
- Changing `detective` or its K9 units.
- Rendering the ledger in the comment body.
- Mutation proof, the follow-up loop, execution in normal reviews, and the per-site sweep.
- Measuring cost per catch on production reviews. Production data does not exist yet.

## Reopen when

- The read-only regression benchmark gains fewer than 5 of 33 extra catches over `patrol`, or the
  false-alarm rate is unacceptable: retire the mode or keep it off.
- The promotion criteria in decision 8 are met: write the separate policy decision.
- Measurement shows that the gains need execution: the read-only assumption needs its own decision
  before the mechanism can be trusted.
- Production verdicts on `patrol-v2` findings are available, so cost per extra catch can be measured
  on real reviews.
