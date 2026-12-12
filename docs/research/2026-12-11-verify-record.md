# The verifier: the record behind the decisions

This page keeps the measurements, the rejected designs and the measurement protocol behind
[the verifier](../features/verify.md): why one more model call tries to refute every finding, why it is
on by default, and how it was meant to be measured. Text is close to the design of 2026-11-08.
The verifier rules that came with result `/2` (limits, accounting, snapshots, admission, status words)
are in the [verifier record of 2026-12-12](2026-12-12-verify-record.md).

## Why a verifier: the Martian bench of 2026-11-07

On Martian's 50-PR bench (2026-11-07, one run, same judge for every row) Wachiman on Opus 5.5 found
63.6% of the golden comments, more than qodo (56.1%) and augment (59.0%), at 38.7% precision against
their 57 to 63%: 174 false positives, 1.5 wrong findings per right one. On Haiku the same recall came
with 314. Across runs Wachiman posted 1.5 to 3 wrong findings for every right one.

The owner's experience matched: the cost of a wrong finding is the author's time, and it is what makes
a review feel unmanageable. The owner's decision of 2026-11-08: "we keep a verifier, even if it raises
the price a little; not seeing false positives makes the review manageable", and "I want it inside the
process, because it will run in a GitHub Action".

Every deterministic check the pipeline can make on a finding was already made: the cited line exists,
paths are relative, duplicates collapse, low confidence becomes a question, engine notices are worded
by code. What is left wrong is wrong in its premise ("this value can be null here", when it cannot), and
only reading the code decides that.

## The measured verified run, and the default since then

On the 50-PR Martian run, Haiku as the reviewer plus the Opus verifier cost $28.62 versus $25.01 for
Opus alone, with 302 versus 174 false positives. The experiment did not justify that configuration
(Haiku reviewer, verifier on). On 2026-11-09 the owner had turned the verifier on by default and made
Haiku 5.5 at effort `high` the default reviewer, before the arm 2 gate ran; on 2026-11-10 Opus 5.5 at effort `high` became the default reviewer
again, with verification opt-in.

This was an arm with a Haiku proposer. The arm the gate was written for (an Opus proposer with an Opus
verifier, "arm 2") has no recorded run in this repository.

Current state: since v2.0.0 the verifier is on by default again. The reusable workflow's `verify` input
defaults to `true` (`.github/workflows/review.yml`), and `src/config.ts` treats an unset
`WACHIMAN_VERIFY` as on. A provider with no default verifier model (Codex) runs without it unless
`WACHIMAN_VERIFIER_MODEL` is set. The default reviewer is now `claude-sonnet-5-5` (`DEFAULT_MODELS` in
`src/providers/index.ts`) and the default verifier `claude-opus-5-5`, a pairing no recorded bench run
has measured. The Martian result above is the only measured evidence on a verified configuration, and
it was negative.

## Rejected designs

- **Several voters per finding** (Anthropic's pipeline: hunters, then a group that votes). Multiplies the
  cost of exactly the pull requests with findings. One careful reader per finding is the affordable form.
- **A verifier only in the benchmark harness.** The owner rejected it: the measurement must run the
  product, so the Action and the local CLI get the same step.
- **Keep or drop with no evidence** (the field prototype, crysk's bare verdicts). A drop nobody can
  audit cannot be measured, and the owner found it too thin.
- **Degrade, never delete.** Protects real bugs the verifier misses, but the goal is not to see wrong
  findings. The compromise is a deletion that needs evidence code can check; doubt still degrades.

## Budget: the reserve is a floor, not a cap

The reserve `verify_budget_usd` (default $1.00, at most half of `budget_usd`) is taken from
`budget_usd` before the batches start, so the verifier always has money when the batches end. It is a
floor, not the call's cap: the call may spend everything the batches left, which is the reserve plus
what they did not use (`src/engine.ts` passes `totalBudget - spent - matchReserve`). It counts against
`auto_budget_usd` like every automatic call. The field prototype, a nightly run on kaipu-record since
2026-11-06 (Haiku proposes, one Opus and one Sonnet call per pull request judge every candidate), had a
$1.50 cap and no call reached it (max $0.80). Its Opus verifier cost $0.21 to $0.80 per pull request. At most half, so that a small budget still runs a batch: a review without findings has
nothing to verify.

## Which runs it covers

Every review that produced candidates: first reviews, push re-reviews, `/wachiman review` and `local`.
Re-reviews are half the live bill and post findings too. Not thread-reply runs: thread replies post no
findings. Contracts and `info` notices are not verified either.

## Why every severity above `info`, blockers included

The Martian plan said `fix` and `consider`. crysk runs its refuter only on blocker/critical and lost
zero real bugs to it, but nothing says a `blocker` is less often wrong than a `fix`. So every severity
above `info` is verified by default, and the result records the verdict per severity so a bench run can
tell whether verifying `blocker` pays. `inconclusive` does not degrade `consider`: `consider` already
means "may decline" and the confidence rule leaves it alone.

## Why Opus is the default verifier

The role that decides is never cheapened. Cross-model research found that a lightweight reviewer of
another model scores no higher than the same model reviewing itself (arXiv 2610.01471, in
[prior art](2026-12-11-prior-art-behind-shipped-features.md#findings-verifier-sources-and-unverified-claims)).
The field run showed Sonnet keeping half of what Opus keeps (16% against 35% of candidates, at 24%
against 49% of the proposer's cost), and nobody has judged which kept set is right.

## Three grounds that never refute

Decided with the hunk ledger (patrol's checked claims, 2026-12-06), but independent of it: the verifier
prompt may not call a finding refuted because a sibling with the same code is fine, because a test does
not exercise the trigger, or because it restates the defect without naming a blocking guard, caller or
type. At the time verification was opt-in, so this was a bug fix to an already opt-in feature, which the
opt-in rule's exemption list exempts from a flag; it still needed a changelog note. The rules are prompt
instructions (`src/verify.ts`); the engine cannot check them. They came from case 8714-C3 of the hunk
ledger experiment, where the verifier dropped a real finding on reasoning these rules now name. The existing
check that a refutation cites a real path and line was left unchanged. Expected consequence, not measured:
consumers with verification on see more findings posted for the same diff, wherever the verifier would
otherwise have refuted on the banned grounds. Re-implementing the context graph inside the verifier prompt
was named a non-goal of version 2.

## No retry

The verifier call gets no retry at all, not even the rate-limit backoff the batches get. A
rate-limited verifier fails open: the review is posted unverified. After the provider refused a batch
(billing, auth, rate limit), the verifier is not called.

## Low confidence has two sources

Findings at `low` confidence come from the model and also from the verifier (an `inconclusive`
verdict). Precision per confidence level therefore measures two sources; the footer and the JSON
`verification` block say which.

## Measurement protocol (not run)

- Arm 2 runs the product with `--verify`, reviewer Opus 5.5 `high`, verifier Opus 5.5 `high`. Its row
  in the bench history reports, next to the baseline: recall, precision, F1, F2, false positives,
  High+Critical found, `$/PR median` with the verifier's share, and the number of goldens that were in
  a refuted finding (from the `verification` block).
- Gate: false positives down at least 30%, High+Critical within 3 of the baseline, one run; a second
  run before any default changes. Run-to-run variance on this bench is 1 to 3 High/Critical goldens.
- Arm 3 then swaps the proposer for Haiku with the same verifier.
- Pilot size: 50 PRs is one full arm (about $25 on Opus plus about $7 for the verifier at the field
  run's ratio). Run the 20 Cal.com and Sentry PRs first (the tuning half), then the full 50 if the gate
  looks reachable.
- Tuning, if any, happens on Cal.com and Sentry and is judged on Grafana, Keycloak and Discourse.
- Over a month of real use, judge whether dropped findings were wrong more often than kept ones.
