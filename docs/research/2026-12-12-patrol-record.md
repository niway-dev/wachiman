# Patrol v2 and the hunk ledger: the record

This page keeps the reasons, the evidence, the history and the unmet measurements behind the hunk ledger
decisions in [patrol](../features/patrol.md#decisions). The design detail of the patrol v2 hunk ledger spec
(2026-12-06) that the feature doc does not state is kept below in
[design detail](#design-detail-and-the-measurement-plan).

## Why a ledger

`patrol` made one review call per batch. That call answers many questions at once, so it can spend its
attention on true but minor findings and never look at some hunks (the changed blocks of a diff). The
mode setting of 2026-12-02 ([K9 units record](2026-12-12-k9-units-record.md#history-of-the-mode-setting))
answered this with extra calls, one per defect shape, at about four times the cost, and left the primary
call unchanged. The hunk ledger changes the single primary batch call instead, because that is where the
omissions happen.

## Evidence

A different mechanism was measured in the v5 experiment (`wachiman-benchmarks` PR 77) on
agent-orchestrator pull requests containing 33 CodeRabbit-found defects that `patrol` had missed (0 of 33
for `patrol` by selection). It changes the primary call: the reviewer accounts for every hunk, lists each
non-trivial claim against a fixed set of invariants, and must cite a head line for any claim it calls
safe. The v5 variant caught 21 of 33, up from 10 of 33 for the v4 variant. Twelve gains were attributed to
mechanisms, and all twelve came from runs where the reviewer executed code.

Production Wachiman is read-only, in both `wachiman local` and the GitHub Actions workflow: it has `Read`,
`Glob` and `Grep`, and no `Bash`. The gains therefore may not transfer. The experiment's nine pull
requests also already shaped the design, so they are regression evidence, not a fair admission test.

What was left out, and why (the numbers behind the "only these three mechanisms" decision):

- **Mutation proof** produced no attributed gain, certified two real bugs as safe, and drove most of the
  2.4 to 3 times cost increase of the experiment variant.
- **The `--resume` follow-up loop** ran 0 times in 26 reviews.
- **`Bash` or subagents in normal reviews** would turn a read-only reviewer into one that runs code in
  every consumer's CI; the read-only guarantee needs its own decision ([bounded local execution](../features/exec.md)
  holds it).
- **The per-site sweep** was not included either.

## History: from opt-in mode to the default

Proposed on 2026-12-06 as `patrol-v2`, a third value of `mode` (`REVIEW_MODES = ["patrol", "patrol-v2",
"detective"]`), opt-in under the opt-in rule ([repository settings](../features/repository-settings.md#decisions)),
with `patrol` the unchanged default. A repository opted in through the mode precedence: `/wachiman
patrol-v2` or `/wachiman review --mode patrol-v2` (and `wachiman local --mode patrol-v2`), then the
workflow input or `WACHIMAN_MODE`, then `mode: patrol-v2` in `.wachiman.yml` at the base commit; a pull
request could not switch its own review to it. It ran no K9 units unless `WACHIMAN_LENSES` named some, and
the footer was to show `Mode: patrol-v2` whenever it ran, an exception to the "mode note only when a K9
unit ran" rule.

Rejected at the time:

- **Make `patrol-v2` the default now.** It would change every consumer's cost and comments without asking,
  which the opt-in rule forbids; the read-only recall and the real cost were not measured. Version 2 later
  made it the default anyway, as a beta "until measured" (2026-12-09).
- **Put the mechanisms inside `detective`.** Detective was patrol plus K9 units, and its future was under
  separate evaluation. The mechanisms change the primary call, so adding them to detective would mix two
  separate effects in one measurement.

The owner's acceptance of the opt-in proposal was never recorded; the version 2 decision, accepted on
2026-12-09, made the ledger part of the default `patrol`, which supersedes the opt-in value, the footer
rule (no `Mode:` note appears for a default review, `modeNote` in `src/lenses.ts`) and "patrol stays
unchanged". The words `patrol-v2` and `detective` still parse, as `patrol`, with one notice each.

Non-goals of the proposal that still hold: rendering the ledger in the comment body; mutation proof, the
follow-up loop, execution in normal reviews and the per-site sweep; measuring cost per catch on production
reviews (production data does not exist yet). Non-goals made moot: making it the default or removing
`patrol` (version 2 did the first); changing `detective` (retired).

## Promotion criteria, not met before the 2.0 beta

Fixed in advance on 2026-12-06, before any result:

- **Promote to default** only through a separate policy decision. It needed at least 3 runs per arm on
  held-out, read-only pull requests, beating both `patrol` and an equal-spend control (`patrol` run twice
  with findings merged), at most $10 of extra spend per extra real catch (the K9 admission rule's
  threshold, [K9 units record](2026-12-12-k9-units-record.md#admission-rule)), and a stable rate of wrong
  alarms.
- **Retire or reopen** if the read-only development benchmark gains fewer than 5 of 33 extra catches over
  `patrol`, or if false alarms rise to an unacceptable level.

Version 2 promoted the ledger without this measurement. The criteria stay as the measurement the beta
owes; the retirement threshold is the *Reopen when* of the ledger decision in
[patrol](../features/patrol.md#decisions).

Reopen conditions of the proposal, current form:

- The read-only regression benchmark gains fewer than 5 of 33 extra catches over `patrol`, or the
  false-alarm rate is unacceptable: retire the ledger.
- Measurement shows that the gains need execution: the read-only assumption needs its own decision before
  the mechanism can be trusted.
- Production verdicts on ledger findings are available, so cost per extra catch can be measured on real
  reviews.
- The promotion criteria are met: moot, the ledger is already the default.

## Consequences recorded at the time

- Wrong alarms may rise. A `fix` or `blocker` claim that is only a suspicion is posted as a question one
  level lower, so the reader sees it as uncertain. How often that happens was to be measured, not assumed;
  it has not been.
- The citation check is mechanical. It catches a cited line that does not exist, but not a real guard that
  protects a different condition. A reviewer can cite a true line and still be wrong.
- Output grows with the number of hunks and claims, and a retry rereads the batch. The cost was not
  measured in the configuration that ships. Missing hunks join the existing batch retry, so one retry
  budget covers both causes.
- The verifier's three non-refutation rules were decided in the same proposal and ship independent of the
  ledger ([verifier record](2026-12-11-verify-record.md#three-grounds-that-never-refute)).

## Design detail and the measurement plan

- **Status when proposed.** Implemented on branch `feat/hunk-ledger` behind the opt-in `patrol-v2` mode,
  pending owner review, merge and the read-only measurement; nothing was on `main` then.
- **More limits of the evidence.** The experiment did not isolate the mechanisms: each variant shipped several
  at once, so each part's contribution is unknown (arm 4 below exists for this). Five clean pull requests ran
  as a smoke test: they show the mode does not fail outright and say little about wrong alarms over time.
  Smoke tests are not evidence of stability.
- **Claim shape.** Every claim has six properties (`claim`, `disposition`, `evidence`, `why`,
  `if_true_severity`, `missing_evidence`), all required, because the output schema is strict and uses no
  `anyOf`. The engine checks that each expected hunk ID is present with at least one claim; a mechanical hunk
  (formatting, a comment typo) gets one `trivial` claim with a brief reason.
- **The axes, with their examples:** atomicity and ordering (partial failure between two writes, stale state);
  ownership and lifecycle (leaks, closing something still in use); bounds and edge inputs (empty, zero,
  off-by-one, missing keys); cleanup and rollback (error paths, timers, temp files); concurrency and races
  (re-entrancy, stale async completions, check-then-act); identity and totals (deduplication keys, counts
  enforced in two places). The prompt forbids merging two defects into one finding whether they sit in one
  hunk or two; each confirmed defect gets its own finding and its own `finding` claim.
- **Citations.** `path:line` or `path:from-to`, checked with the same line counter and path rules as
  `src/contracts.ts`; the check also catches a citation pointing outside the repository.
- **Why promotion exists:** case 9076-C3 of the experiment, where a real defect was reasoned about but not
  reported. A concern the model can state precisely should reach the reader, at a lower severity; a bare
  suspicion posts nothing. Only a claim the model itself marked `unproven` can be promoted: a `safe` claim
  downgraded for its citation is recorded in the ledger and logged, never promoted.
- **Output as designed.** v1 of the ledger logged coverage counts and returned the ledger in JSON, without
  rendering it in the comment.
- **Cost as designed.** One primary call per batch, larger output, and a retry that rereads the batch; the
  budget gate as for `patrol`, and "the estimate must count the retry". The estimate was left unchanged
  ([patrol gotchas](../features/patrol.md#gotchas)), so that sentence is not built. The token and retry cost
  is not measured; the first measurement must report it per review and per finding.
- **The measurement plan, not run.** All read-only, on the same held-out pull requests, at least 3 runs per
  arm: (1) `patrol`, the baseline; (2) `patrol` run twice with findings merged, the equal-spend control; (3)
  `patrol-v2` with every mechanism; (4) `patrol-v2` with the citation check and promotion off, so the ledger
  and claims stand alone. Arm 4 is a partial ablation: it separates the ledger and claims from the two engine
  rules, not the citation check from promotion; a ledger-only arm, or one arm per rule, is added if the
  results need that split. The nine development pull requests serve regression only; admission needs fresh
  held-out pull requests not used to design the mechanisms. Wrong alarms: every finding that matches no known
  defect, per arm, reported with the catches; a rate far above `patrol` needs a larger gain. Cost per extra
  catch: extra spend over the baseline divided by extra defects caught, at most $10, labelled a benchmark
  figure (benchmark cases all contain a bug; production reviews mostly do not). Work left: run arms 1 to 4 on
  the development benchmark and on held-out pull requests and record cost, retries and wrong alarms; then
  decide against the criteria above.
- **Out of scope and a risk:** counterpart retrieval, reviewing code outside the diff that a changed line
  depends on. Defects that depend on such code were not covered and needed a separate mechanism (the
  [context graph](../features/context-graph.md) has since added used definitions to every prompt).
- **Open question then, now moot:** should this repository's `.wachiman.yml` opt into `patrol-v2` at once,
  since the opt-in rule asks Wachiman's own repository to dogfood an opt-in behavior first? Version 2 made the
  ledger the default.
- The verifier's three non-refutation rules came from case 8714-C3, where the verifier dropped a finding on
  that reasoning ([verifier record](2026-12-11-verify-record.md#three-grounds-that-never-refute)).

## Status unclear (owner to confirm)

- The research-names rule keeps research code names out of the product. The model writes a `hunk_ledger`
  array in its structured output, and the result carries it as `hunkLedger` (`src/formats.ts`). Is a
  descriptive field name acceptable? Never answered ([naming record](2026-12-11-naming-record.md#police-names)).
- Does the version 2 beta measurement cover the promotion criteria above?
