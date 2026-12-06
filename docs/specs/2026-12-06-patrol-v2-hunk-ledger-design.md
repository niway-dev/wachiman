# Patrol v2: a checked hunk ledger as an opt-in review mode

## In one minute

`patrol` reviews a batch with one call. That call can spend its attention on true but minor
findings and skip some hunks (the changed blocks of a diff). This spec adds `patrol-v2`, a third
value of the `mode` setting. It changes that one primary call so the reviewer must account for every
hunk, check each hunk against a fixed list of invariants, and back any "safe" verdict with a line
that exists at the head. `patrol` stays the default, unchanged.

Nothing here is measured in production yet, and the evidence has limits (see Evidence). The spec
decides how `patrol-v2` is built, opted into, measured, and promoted or retired. It does not claim
that it finds more bugs in production.

| Decision | Why | ADR |
| --- | --- | --- |
| `mode` gets a third value, `patrol-v2`; `patrol` stays the default and unchanged | Consumers pay the same and see the same comments until they choose otherwise | [ADR 0076, patrol v2](../adr/0076-patrol-v2-adds-a-checked-hunk-ledger-as-an-opt-in-review-mode.md) (new), applies [ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) and extends [ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md) |
| `patrol-v2` changes the primary batch call; it is not `detective` | The omissions happen in that call; detective only adds calls beside it | ADR 0076 |
| Three mechanisms ship together: a hunk ledger, several claims per hunk with invariants, checked `safe` citations | The experiment's gains came from these together; each part is checkable | ADR 0076 |
| An `unproven` claim with a trigger and named evidence posts as a question one level lower | A real defect reasoned about but not reported was lost; a bare suspicion posts nothing | ADR 0076 |
| Mutation proof, the follow-up loop, execution in normal reviews, and the per-site sweep are not included | No attributed gain, or a change to the read-only guarantee | ADR 0076 |
| Promotion to default and retirement follow fixed numeric criteria | Decide the test before the result, so the result cannot move the bar | ADR 0076, uses [ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)'s $10 threshold |
| The verifier gets three non-refutation rules, as a bug fix | A verifier refutation on those grounds dropped a real finding | ADR 0076, bug fix under [ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) decision 6 |

**Open questions**

1. **Is `hunk_ledger` an acceptable name in JSON output?** [ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
   keeps research code names out of the product. A descriptive field name is proposed; the owner
   decides.
2. **Should `.wachiman.yml` in this repository opt into `patrol-v2` right away?** Under
   [ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
   decision 4, Wachiman's own repository dogfoods an opt-in behavior before recommending it to other
   consumers. That can be enabled in a follow-up commit once the owner accepts this ADR.

**Out of scope**

- Making `patrol-v2` the default, and the policy decision that would do it.
- `detective`, its K9 units, and the squad mode.
- Mutation proof, the `--resume` follow-up loop, `Bash` or subagents for normal reviews, and the
  per-site sweep.
- Rendering the ledger in the PR comment body. v1 logs coverage counts and returns the ledger in JSON.
- Counterpart retrieval: reviewing code outside the diff that a changed line depends on.

## Status and evidence

**Implementation status.** Implemented on branch `feat/hunk-ledger` behind the opt-in `patrol-v2`
mode, pending owner review, PR merge, and read-only benchmark measurement. Nothing here is on `main`
yet.

**Evidence, and what it does not show.**

- The v5 experiment ran on agent-orchestrator pull requests containing 33 CodeRabbit-found defects
  that `patrol` had missed (so `patrol` is 0 of 33 by selection). The v5 variant caught 21 of 33,
  up from 10 of 33 for v4. The experiment harness and notes live in `wachiman-benchmarks` PR 77.
- Twelve gains were attributed to mechanisms. All twelve used code execution, which production
  reviews do not have. The gains are therefore a claim about execution, not yet about a read-only
  reviewer.
- The experiment did not isolate the mechanisms. Each variant shipped several at once, so the
  contribution of each part is unknown. Measurement arm 3 below exists for this.
- The nine pull requests were already used to design the mechanisms. The experiment shows
  regression, not admission to a default. Admission needs held-out pull requests, as
  [ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
  requires for K9 units.
- Five clean pull requests were run as a smoke test. They show that the mode does not fail
  outright; they say little about wrong alarms over time.

## The names

| Name | What it is |
| --- | --- |
| **patrol** | The default mode: one review call per batch (unchanged) |
| **patrol-v2** | `patrol` with the hunk ledger in the same call. Opt-in |
| **detective** | Patrol plus K9 units, as [ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md) defines |
| **hunk ledger** | The structured `hunk_ledger` output of `patrol-v2`: one entry per hunk, with claims |
| **claim** | One non-trivial statement about a hunk, with a disposition |
| **disposition** | `finding`, `safe`, `trivial` or `unproven` |

## What patrol-v2 does

The batch prompt keeps all of `patrol`'s questions and adds the ledger section. The engine, not the
model, does the checks that can be made mechanically.

### 1. Hunk ledger

The engine enumerates `H1..Hn` from the `@@` headers of each file's patch in the batch. The prompt
lists those IDs. The output must contain a `hunk_ledger` array, with one item per hunk ID:

```json
{
  "hunk": "H3",
  "claims": [
    {
      "claim": "the retry counter is not reset when the lock is lost",
      "disposition": "finding",
      "evidence": ["src/sync.ts:88-91"],
      "why": "...",
      "if_true_severity": "",
      "missing_evidence": ""
    }
  ]
}
```

*(Illustrative shape; the field names are the schema's. The values are invented.)*

Every claim has all six properties, because the output schema is strict: every property is required,
and no `anyOf` is used. The engine checks that each expected hunk ID is present with at least one
claim. A hunk that is mechanical (a formatting change, a comment typo) gets one `trivial` claim with
a brief reason.

A file whose hunks are missing joins the batch's existing retry slot (`batchGaps`). There is one
retry budget for both causes, not two.

### 2. Several claims per hunk, with invariants

A hunk can hide more than one defect. The prompt asks for each non-trivial claim as its own entry,
and checks the hunk against six axes, whichever apply:

1. atomicity and ordering: partial failure between two writes, stale state;
2. ownership and lifecycle: leaks, closing something still in use;
3. bounds and edge inputs: empty, zero, off-by-one, missing keys;
4. cleanup and rollback: error paths, timers, temp files;
5. concurrency and races: re-entrancy, stale async completions, check-then-act;
6. identity and totals: deduplication keys, counts enforced in two places.

The prompt forbids merging two defects into one finding, whether they sit in one hunk or in two.
Each confirmed defect gets its own finding and its own `finding` claim.

### 3. Checked `safe` citations

A `safe` claim must cite at least one head location, `path:line` or `path:from-to`. The engine checks
the path and the line with the same line counter and path rules that `contracts.ts` uses. The claim
also needs a one-sentence `why` that says how that line blocks that claim.

A `safe` claim with a missing or invalid citation is downgraded by the engine to `unproven`.

**What this check does not do.** It catches a cited line that does not exist or that points outside
the repository. It does not catch a real guard that protects a different condition. A reviewer can
cite a true line and still be wrong about what it protects.

### 4. Promoting an `unproven` claim

A claim that stays `unproven` is not posted, unless it meets all of these:

- it was originally marked `unproven` by the model (a `safe` claim downgraded for a missing or
  invalid citation is recorded in the ledger and logged, never auto-promoted as a finding);
- `if_true_severity` is `blocker` or `fix`;
- `why` gives a concrete trigger condition;
- `missing_evidence` names the specific check that would settle it.

When all four hold, the engine posts the claim as a finding one step lower (`blocker` to `fix`,
`fix` to `consider`), with topic `question` and confidence `low`. If the batch already reported a
finding that overlaps the hunk, the engine does not add a second one. Claims that do not meet the
rule stay in the ledger, in the JSON result and the logs.

This rule comes from case 9076-C3 of the experiment, where a real defect was lost. A concern the
model can state precisely should reach the reader, at a lower severity. The same rule also exposes
suspicions to readers, which is the wrong-alarm risk measured below.

## The verifier rules

Independent of `patrol-v2`, the verifier of [ADR 0027](../adr/0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md)
gets three explicit rules on what does not refute a finding:

1. A sibling with the same code is not proof of safety.
2. A test that does not exercise the trigger does not refute the finding.
3. Restating the defect's premise does not refute it, unless the verdict names a blocking guard,
   caller or type.

They come from case 8714-C3, where the verifier dropped a finding on reasoning that these rules now
name. They are prompt instructions, so the engine cannot check them. The existing check that a
refutation cites a real path and line is unchanged. The verifier is still opt-in. The change is a bug
fix to an opt-in feature, so [ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
decision 6 exempts it from a flag, and it gets a changelog note.

## Setting and precedence

`mode` accepts `patrol`, `patrol-v2` and `detective`. The precedence is the same as for `detective`:

1. the one-review command: `/wachiman patrol-v2`, `/wachiman review --mode patrol-v2`, or
   `wachiman local --mode patrol-v2`;
2. the workflow input or `WACHIMAN_MODE`;
3. `mode` in `.wachiman.yml`, read at the base commit (or the merge-base locally);
4. `patrol`.

An unknown value falls back to `patrol` with a warning, as it does today.

## Output and footer

- `ReviewResultV2` gains an optional `hunkLedger` field: its entries, and counts of coverage,
  downgrades and promotions. `toResultV1` omits it, so v1 consumers see no change.
- The footer shows `Mode: patrol-v2` whenever `patrol-v2` runs. This differs from detective, whose
  footer shows a mode note only when a K9 unit ran ([ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)).
  The footer for `patrol` is unchanged.
- `FindingCall` gains `"patrol-v2"`, so each finding records that the mode produced it, as
  [ADR 0070](../adr/0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md) requires.

## Cost and budget

`patrol-v2` makes one primary call per batch, as `patrol` does. Its output is larger, and a retry
rereads the batch. The budget gate is the same as for `patrol`, and the estimate must count the
retry. **The token and retry cost is not measured** in this configuration. The first measurement must
report it, per review and per finding.

## Measurement and promotion

All measurements run read-only, the way production does.

**Arms.** Each run uses one of these arms, on the same held-out pull requests:

1. `patrol`, the baseline;
2. `patrol` run twice with findings merged, the equal-spend control;
3. `patrol-v2` with the full set of mechanisms;
4. `patrol-v2` with the citation check and promotion turned off, so the ledger and claims stand alone.

Arm 4 is a partial ablation, the kind the experiment lacked (Evidence). It separates the ledger and
claims from the two engine rules, but not the citation check from promotion. A ledger-only arm, or one
arm per rule, is added if the results need that split.

**Runs.** At least 3 runs per arm. The development benchmark (the nine pull requests) is used for
regression only. Admission needs fresh held-out pull requests, which must not be used to design the
mechanisms.

**Wrong alarms.** Count every finding that matches no known defect, per arm. Report the rate with the
catches. A `patrol-v2` rate far above `patrol` needs a larger gain to justify it.

**Cost per extra catch.** Extra spend over the baseline, divided by the extra defects caught. It must
be at most $10, as [ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
sets for K9 units. Benchmark cases all contain a bug; production reviews mostly do not, so this is
labelled a benchmark figure.

**Promote** only through a separate policy decision: at least 3 runs per arm, beating both `patrol`
and arm 2, at at most $10 per extra catch, with a stable false-alarm rate.

**Retire or reopen** if the read-only development benchmark gains fewer than 5 of 33 extra catches over
`patrol`, or if false alarms rise to an unacceptable level.

## Risks and limits

- **Read-only transfer is unverified.** The gains came from runs with code execution.
- **Regression, not admission.** The nine pull requests shaped the design.
- **Wrong alarms.** Unproven claims posted as questions expose hypotheses to readers. The rate is
  unknown until measured.
- **A guard for the wrong condition.** The citation check cannot tell which condition a guard protects.
- **Out-of-diff counterparts.** Defects that depend on code outside the diff are not covered. That
  needs a separate mechanism.
- **Cost is unmeasured.** Output and retries grow with the hunks.
- **Smoke tests are not evidence of stability.** Five clean pull requests show only that the mode runs.
- **Mechanisms are not isolated.** Arm 4 exists to test this.

## Work remaining

1. Run arms 1 to 4 on the development benchmark (regression) and fresh, held-out pull requests,
   read-only, at least 3 runs each. Record cost, retries, and wrong alarms.
2. Decide promotion to default (or retirement) against the criteria above once the read-only numbers
   are in.
3. Add the back-reference in [ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
   once [ADR 0076](../adr/0076-patrol-v2-adds-a-checked-hunk-ledger-as-an-opt-in-review-mode.md) is
   accepted.
