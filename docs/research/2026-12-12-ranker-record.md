# Finding ranker: the record

This page keeps the evidence, the threshold rule, the history, the unbuilt half and the open owner questions
behind the [finding ranker](../features/ranker.md#decisions) and the
[ranker service](../features/ranker-service.md#decisions). The design's details and acceptance criteria (the
Jev finding ranker spec of 2026-12-04) are kept below in [design details](#design-details). Measurements of the shipped
threshold: [agreement note](2026-12-04-jev-ranker-agreement.md).

## Status and consent

Both decisions (the ranker, and the rule that a third-party scoring service receives code only with the
consumer's own key) were accepted on 2026-12-04 by the owner, **including sending excerpts of this
repository's own reviews to TypeSafe**: this repository runs it (`ranker: jev` in `.wachiman.yml`, with a
`TYPESAFE_API_KEY` secret). Implemented and off by default. Tracker:
[NIW2-951](https://linear.app/niway/issue/NIW2-951).

When written, the ranker amended three rules, all now reflected in their docs: the trial rule of
[finding priority](../features/finding-priority.md) that "the order of findings is unchanged" (for Consider
only); the comment layout design decision ([review comment record](2026-12-12-review-comment-record.md)) that Blocker and Fix findings are listed in the body whatever their anchor (with Consider collapsed above eight rows), size fitting
of slot 6 and the 422 details paragraph; and the [review comment](../features/review-comment.md) decision
"Fixed slots, a named drop order". It also added two named exceptions to the opt-in rule
([repository settings](2026-12-12-repository-settings-record.md)), whose first text called them "Not
implemented"; they are built (`src/repo-settings.ts`, `src/ranker/settings.test.ts`).

## Evidence

- **The problem.** A cheap reviewer (Haiku 5.5 high) finds as many known bugs as Opus on the Martian benchmark,
  at about half the cost, but only 26% of what it posts matches one. Of 85 audited judge false positives, 2
  were wrong, 34 were real defects missing from the golden list, 47 were true but minor and 2 could not be
  verified (wachiman-benchmarks `martian/analysis/2026-11-11-scorer/audit/README.md`). An earlier experiment
  in the same folder set the direction: "findings are never dropped or capped", and a cheap second pass moves
  the likely minor ones to a "needs human verification" section. A Haiku scorer there reached AUC 0.825 on
  audited labels at about $0.009 per pull request; Jev costs about 1/20 of that, with code context.
- **Jev.** TypeSafe's decision model scores one finding plus the code around it for about 1,600 input tokens.
  Ranked with severity, its scores separate golden findings from judge false positives better than severity
  alone on 9 of 9 held-out runs and on a second set of 10 non-Martian pull requests
  (niway-dev/wachiman-benchmarks#65, `2026-12-04-jev-router/noise-filter/`).
- **Held-out numbers** (9 Martian runs, frozen prompts). Pooled AUC: baseline 0.680, R1 0.746 (+0.066, 95% CI
  0.036-0.100), R2 0.727 (+0.047, CI 0.019-0.078); both beat the baseline 9 of 9. High/Critical: 0.724,
  0.802, 0.810. Second set (10 agent-orchestrator pull requests, 189 findings, model judge): 0.657, 0.827,
  0.898. A bottom-30% R2 cut hid 12.0% of goldens and 5.3% of High/Critical goldens and raised precision from
  37.8% to 47.1%. Every golden that a 30% cut hid had been filed `consider` (on Opus high, 19 of 117 goldens
  at the R2 cut); at a 30% cut, hiding would have lost 4 of the 34 audited real defects and 3 High golden bugs
  on the Opus arm.
- **Cost.** 1,623 billed input tokens per finding at $0.042 per million input (output free): about 9,800
  tokens and $0.0004 per pull request.
- **Not measured** at design time: a per-PR rule, human labels; about half the benchmark's code came from the
  pull request's current head (on the exact-commit subset R1 still beat the baseline 9 of 9, +0.057).
  Run-to-run variance was measured later (see the gate).

## Why R2 over R1

R1 gained more against Martian goldens (+0.066 against +0.047), which include typos and dead code. R2
penalises typos and dead code on purpose; against "runtime defect" labels R2 is better (0.898 against 0.827),
and that is the question a "Probably minor" section asks. Both scores come from one call and both are stored,
so R1 can be measured later.

## Gate and threshold rule

The gate before wiring: stop if Spearman agreement was below 0.8 on exact-commit findings, if a section changed
between repeat calls more than 1 time in 10, or if no threshold moved at least 20% of held-out findings while
hiding no more goldens and High/Critical goldens than the run-level R2 30% cut (12.0% and 5.3%). The threshold
is the highest that moves at most 30% of all findings under that bound. Result (the agreement note): passed;
Spearman 0.994 on 1,338 exact-commit findings; 0 of 50 changed section across 3 calls; T = 5.1 moved 732
findings, 27.4% of 2,670 and 49.7% of 1,472 eligible Consider, hiding 11.7% of goldens and 3.8% of
High/Critical goldens. The first layer shipped a provisional 5.

## How it was built

Layer 1: the rule, the client, the state builder, the result fields, the `/2` schema with a validation test,
`scripts/ranker-replay.ts` over a documented JSONL, and the TypeSafe row that `test/egress.test.ts` needs.
1b: the benchmarks exporter. 1c: agreement and variance, about $0.25 of Jev. 2: rendering. 3: wiring, not
released on the floating tag until this repository ran it; layers 3 and 4 in one release. 4: validation on
demo-shop, then dogfood. Few consumers have a TypeSafe key, so adoption starts small; the workflows accept a
third optional secret, and the caller templates document it (`templates/wachiman-review-caller.yml`).

## Design details

Kept from the Jev finding ranker spec (2026-12-04), tracker [NIW2-951](https://linear.app/niway/issue/NIW2-951),
for what the feature docs do not already state.

- **Evidence sources.** All figures come from niway-dev/wachiman-benchmarks#65, folder
  `2026-12-04-jev-router/noise-filter/`: `heldout/README.md` (the 9 judged Martian runs Jev never saw),
  `second-set/README.md`, `what-is-hidden/README.md`. The earlier scorer experiment is
  `martian/analysis/2026-11-11-scorer/README.md` in wachiman-benchmarks; its words were "findings are never
  dropped or capped; a second cheap pass sends each Opus finding either to the main section or to a 'needs
  human verification' section".
- **The replay (AC2).** `bun scripts/ranker-replay.ts <jsonl> --scope run` reproduces the held-out pooled
  AUCs (R1 0.746, R2 0.727, baseline 0.680, within ±0.002); `--scope pr --threshold T` reports the goldens,
  High/Critical goldens and precision hidden for each T. The JSONL format is documented, and a benchmarks
  exporter (layer 1b) writes it from the cached Jev answers and run labels.
- **The provisional threshold (AC7).** The gate's variance check ran 3 repeat calls on 50 states at the
  provisional T = 5, the replay's candidate: it moved 26% of the held-out findings, close to the benchmark's
  30% share. T was chosen only after agreement and variance were known; the golden bound was a constraint T
  was fitted under, a stop only when no T met it with a 20% share. AC16: the share is over all findings,
  every severity (the benchmark's denominator), and T is a code constant linked to its report.
- **Status order.** No key gives `no-key`; an endpoint refused by the URL rule gives `failed` with no call,
  whatever the findings; no eligible finding gives `none` with no call; otherwise all scored is `ran`, some
  unscored `partial`, all unscored `failed`. The 60-second cap is one deadline for the git reads and the calls:
  a finding not read before it is not sent, and the calls get the time the reads left.
- **Result placement.** The per-finding fields go on the finding and the run-level object under `execution`,
  the two places where readers accept unknown fields (`docs/formats/README.md`); `/1` drops them as it drops
  `priority` and `arm`; the schema test validates a result with and without them. The rule's name and prompt
  version are stored so that results from two releases stay comparable if the rule changes.
- **Ledger (AC6).** One summed row per run means a settle's 200-call limit is never approached;
  `docs/ledger-api.md` needed no change; the line's existing readers (the spend ceiling's sum, the model reader
  and the benchmark parser) read a line from a ranked run unchanged (tests over a fake Jev server).
- **Rendering.** Rows are numbered after ordering, so a finding's number can differ between a run with the
  ranker and one without. The per-finding `section` field lets a later analysis split a calibration cell if
  the two groups turn out to differ.
- **The URL override** (`WACHIMAN_RANKER_URL`) serves local runs and a consumer's own workflow that runs the
  CLI; the reusable workflows pass none, so CI always uses the default endpoint.
- **Failures the design protects against**, each held by a contract in the feature docs: a mistyped `http://`
  endpoint sending key and code in clear text; a pull request turning the ranker on through `.wachiman.yml`; a
  local review of employer code sending fragments because a key is set or a committed file says `jev`; text
  in the pull request steering Jev to score a real finding low (bounded, no adversarial case built); a cited
  path escaping the repository or following a committed symlink; collapsed findings answered nowhere; the
  priority trial's answered rates shifting; a Blocker, Fix or security finding collapsed; a clean pull request
  losing findings to a percentile cut; Jev slow or down hanging or changing the review; a failed call dropping
  its finding; the key in a log, result or comment; a cited line outside the file making the state builder
  throw; Jev cost missing from the cost line or ledger; size fitting dropping "Probably minor" before lower
  slots or dropping a never-dropped slot; the rule silently changing between releases.
- **Layer 4 (AC10, AC14).** Haiku 5.5 high runs with and without the ranker on the demo-shop scenarios were
  to report findings per section, planted bugs in each section and cost; then this repository turned
  `ranker: jev` on (done: AC14). Layer 2's `calibrate` half waited for niway-dev/wachiman#318.

## Designed, not built: the calibrate half

The blind sample of `calibrate --judge` was to keep drawing collapsed findings, and `calibrate` was to show
`section: minor` as its own row with the same outcomes. No `calibrate` command exists in `src/`
(niway-dev/wachiman#318). Built: `memory report` shows the minor row (`src/memory/report.ts`).

## Prior art and the service

CodeRabbit has `reviews.profile: quiet`; Greptile a `strictness` setting and a `collapsible` confidence
section; Qodo PR-Agent drops findings below a score threshold (setting names from third parties, unverified);
Cursor Bugbot filters in its pipeline and reports no precision or recall. This design relocates and does not
remove. Jev's API: `POST /v1/systemone`, a `score` question with 2 to 10 ordered criteria, an answer with
`score`, `probabilities` and `confidence`, 64k context (docs.typesafe.ai). TypeSafe's data retention and
training policy was not found in its public docs on 2026-12-04. Related rules: severity, the verifier drops
only with a disproof ([verify](../features/verify.md)), and the priority design rejects dropping or capping.

## Open questions and non-goals

- Whether to show Jev's `confidence` field: not measured, not used.
- Non-goals: learning the threshold from developer replies; ranking files or routing pull requests (earlier
  routing experiments are separate); deciding whether a hosted ranker should exist, or who would run it;
  vetting TypeSafe's legal terms for the consumer; Niway paying for Jev; dropping, capping or re-labelling;
  scoring Blocker or Fix; Jev as a verifier.

## Status unclear (owner to confirm)

1. **`calibrate --judge`** does not exist (niway-dev/wachiman#318). Keep it as designed, not built, as above?
2. **The demo-shop validation (AC10).** No report of the Haiku-high runs with and without the ranker is in
   this repository. Did it run, and where is it?
