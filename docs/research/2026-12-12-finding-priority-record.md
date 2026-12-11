# Finding priority: evidence, design of layers 2 and 3, and history

This record backs [finding priority](../features/finding-priority.md). It holds the sample behind
table v1, the weak points the design answered, prior art, the calibration and prompt layers that
are designed but not built, the failures the design guards against, and the questions still open.

## Status

- Layer 1 is built: `src/priority.ts` (table v1 of seeds, `priorityOf` with floors, `armFor`), the
  Priority and Track record rows, the counts by word and the trial flag. It was stacked on the
  inline finding table ([#266](https://github.com/niway-dev/wachiman/pull/266)) and built in
  [#267](https://github.com/niway-dev/wachiman/pull/267).
- Layers 2 (`wachiman calibrate`) and 3 (the prompt test) are designed, not built.
- Trackers: [NIW2-873](https://linear.app/niway/issue/NIW2-873/wachiman-a-calibrated-finding-priority-must-should-could-fyi-instead)
  (the priority) and [NIW2-874](https://linear.app/niway/issue/NIW2-874/wachiman-measure-what-happens-to-each-finding-per-severity-confidence)
  (measuring what happens to each finding).
- Design source: `docs/specs/2026-11-18-calibrated-finding-priority-design.md`. The before and
  after labels: [mockup](https://claude.ai/artifact/5KzGQKtSXYGP5m9VBkr1oK).

## Why the old word misled

The old word was derived from severity alone: Important for Blocker and Fix, Nit for Consider and
Info, Pre-existing for that origin. Confidence and topic played no part. It followed Claude Code's
review format. The model rarely uses Fix, so most findings an author acts on arrived as "Nit", and a
reader who saw only "Nit" concluded the review was not worth its cost, even when most of those
findings were fixed. The word must say how much a finding matters and how sure the model is, as two
separate things.

## Evidence: the sample behind table v1

Five days of remote reviews (2026-11-14 to 2026-11-18) on one private product repository, 63 pull
requests, counts only. "Fixed" and "declined" come from the author's reply on each thread; findings
with no reply are excluded from the rate.

| Severity · confidence | Answered | Fixed | Declined |
| --- | --- | --- | --- |
| Consider · high | 56 | 95% | 5% |
| Consider · medium | 96 | 71% | 29% |
| Consider · low | 25 | 56% | 44% |
| Fix, any confidence | 11 | 73% | 27% |

By topic group, Consider findings about defects (bug, security, perf) were fixed 61% of the time,
tests 82%, docs and cleanup 80%. The model labelled 11 of 231 remote findings Fix, and 52 Consider
findings had topic `bug`.

Limits: one repository, one model configuration, mostly agent authors. "Fixed" is a reply that says
so, not a checked commit, and it measures compliance, not whether acting was warranted. Unanswered
findings are excluded. That is why v1 is only a seed.

Seed choices: Consider at high confidence maps to Should by the owner's choice, not by fit (its 95%
measures compliance). Consider at medium confidence was fixed 71% but seeds Could while nothing is
judged. The topic split (defect Considers fixed 61%, below tests and docs) was not enough to seed by
topic. The seed for an unknown cell is Could.

## Weak points and answers

The design was attacked by a second model on another provider, given only the claim and the facts.

| Weak point | Answer |
| --- | --- |
| A fix rate measures compliance, not whether to act | Fit the table to blind judgements; show `fixed` for what it is |
| A table from one repository is not portable | Provenance per cell; another configuration falls back to the seed |
| 20 outcomes is not precision; edges flip | At least 5 PRs, the Wilson interval, a word moves up on the lower end and down on the upper end |
| The word changes the behaviour it learns from | Blind judgements and an A/B arm |
| A cell average hides stakes | Severity and topic floors; a rate only raises |
| "No added rounds or cost" was a property of the code | Narrowed to "no extra model call"; rounds measured in the A/B |

## Why not Claude Code's three words

Claude Code tags each finding Important, Nit or Pre-existing, and its write-up gives one reason: "so
a bug the PR didn't introduce doesn't look like the author's fault"
([Solving code review at Anthropic](https://claude.dev/blog/solving-code-review-at-anthropic/)).
Their pipeline drops style, diagnostics and cleanup findings and caps nits before posting, so their
Nit is a small residue. Wachiman posts every Consider, so the same word covered most of what it
posts. The pre-existing reason stays valid and moved to its own badge. The same write-up sorts
every comment by how the author responded (fixed, wrong, intentional, didn't matter); `calibrate`
is designed to use the same outcomes.

## State of the art

| Tool | How it ranks | Derived or chosen |
| --- | --- | --- |
| [CodeQL](https://codeql.github.com/docs/writing-codeql-queries/metadata-for-codeql-queries/) | `problem.severity` and `precision` kept apart; both decide display; `security-severity` from CVSS | Derived from query metadata |
| [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html) | `level` category plus `rank` 0-100 for priority within it | Emitted by the tool |
| [Semgrep](https://docs.semgrep.dev/contributing/contributing-to-semgrep-rules-repository) | Severity beside `confidence`, `likelihood`, `impact` | Chosen by the rule author |
| [SonarQube](https://docs.sonarsource.com/sonarqube-server/latest/user-guide/rules/overview/) | Software quality × impact severity, from impact and likelihood | Assigned per rule |
| [CodeRabbit](https://docs.coderabbit.ai/change-stack/findings.md) | Type (Nitpick is a type), severity, category, effort; "read the labels together" | Chosen by the model |
| [Conventional Comments](https://conventionalcomments.org/) | Label plus decoration: blocking, non-blocking, if-minor | Chosen by the reviewer |
| [Google Tricorder](https://www.cs.umd.edu/class/spring2019/cmsc414/papers/tricorder-building-a-program-analysis-ecosystem.pdf) | Analyzers demoted when developers take no positive action on too many findings | Calibrated from outcomes, per analyzer |

Mature tools keep confidence apart from priority, and only a few derive the headline. None prints a
per-finding priority calibrated from outcomes; layer 2 is new ground and must be measured as such.

## Designed, not built

Layer 2, `wachiman calibrate`:

1. **Outcome report.** Per cell: n, fixed %, declined %, wrong %, unanswered %, split by owner and
   agent authors, from local history, verdicts and PR threads. A fixture with the sample's counts
   must print exactly the sample's table.
2. **Fit to warranted action.** `calibrate --judge` draws a random blind sample, unanswered findings
   included, hides the word, and stores each judgement ("would you act on this?"). The table is
   fitted to those judgements; fix, decline and no-answer rates are reported beside it, never
   fitted.
3. **Judging sample.** Default 40 findings per release, stratified over the seven cells whose word
   can move (Consider and Fix at high, medium and low; Blocker at low), about five each. Blocker at
   high and medium (always Must) and Info (always FYI) are not sampled. Cells whose fix rates
   disagree most with their seed are judged first. Judgements accumulate across releases, so a cell
   becomes eligible after about four releases. Revisit the size after the first measurement run.
4. **Rank and bands.** The rank is 100 × the lower end of the cell's 90% Wilson interval on the
   judged "would act" proportion. Should is 60 and above, Could 25-59, FYI below 25. Must is not a
   band: it is every Blocker at high or medium confidence, whatever its rate.
5. **Eligibility and movement are separate.** A cell is eligible with n ≥ 20 judgements, across
   releases, from at least 5 PRs on a matching configuration. An eligible word keeps its band until
   the interval leaves it: it moves up only when the lower end's band is higher, and down only when
   the upper end's band is lower. Twenty correlated outcomes near an edge would otherwise flip words
   between releases.
6. **Provenance check.** Each cell records the model family and prompt version it was measured on,
   because a cell's contents change when either changes. A review on another configuration shows
   `not measured for this configuration` and the seed word. The `Provenance` type exists in
   `src/priority.ts`; nothing checks it yet.
7. **Proposal and release routine.** `calibrate --propose` writes table vN+1 as a file diff and
   changes nothing the engine reads until it is committed in a reviewed PR. `calibrate` becomes part
   of the release routine; a release with no new table says so. Each release costs the owner a
   blind judging pass, and without it the table does not move.
8. **Track record with numbers.** Once outcomes are counted, the row reads
   `fixed <p>% of <n> answered · <k> PRs · seed` or `calibrated vN`, from the repository's own
   outcomes only, never phrased as "should act". `calibrate` reports decline and no-answer rates
   beside it.
9. **Topic as a key.** Topic groups (defect: bug, security, perf; policy: rules, adr; quality:
   tests, docs, cleanup; question) become a key only for a split cell that is measured.
10. **Per-repository tables** only once their cells reach the minimum sample.

Layer 3, the prompt: the test that separates Fix from Consider, measured on the benchmark before
and after. Merge it only if the share of Fix among findings later fixed rises and the share of Fix
later declined stays at most one third.

Expected impact: the word only renders titles and needs no extra model call. The gain expected is
triage: findings authors act on almost always stop reading as Nit, and a Could is visibly
optional. Authors may spend more on a Should, so rounds and commits after a PR opens are measured in
the A/B against the measurement baseline (NIW2-874), not assumed.

Also designed, not built:

- **A Track record row in the review body.** The design put the word and Track record on the line
  of a finding with no inline thread. The body line shows the word only; the Track record text
  appears in inline tables and under "Probably minor".
- **A count at high confidence.** The design had every review open its findings with one line of
  what was reviewed: counts per priority and at high confidence. Only the per-word counts exist
  (the "Findings" row of "At a glance"); no count at high confidence is built.
- **"Not measured" for a finding with no confidence.** The design showed such a finding as not
  measured. The cell choice is built (the medium cell, floors included, `priorityOf`); the
  "not measured" display is not. The only display string is the track-record text.

## Failures this must protect against

- A Blocker at high or medium confidence shown as anything but Must.
- A low-confidence Fix or Blocker (posted as a question) shown above Could.
- A cell below the minimum shown with a rate as if measured.
- `tier` changing value for an existing `/2` consumer.
- A pre-existing Blocker losing its origin badge or its Must.
- The table changing mid-release because `calibrate` ran.
- Agent fixes inflating a cell until it climbs a band.
- A fix rate shown or used as "the author should act".
- Unanswered findings dropped from the denominator, hiding the ones nobody wanted.
- A table measured on one model or prompt applied to another as if measured.
- A cell flipping words between releases on noise near a band edge.
- A frequent, cheap cleanup cell ranked above a defect Fix.

Layer 1 acceptance, covered by tests: every cell of `priorityOf`; the Priority row and the Severity
cell without the tier word; `parseInlineTable` and the label parser read severity, topic and
confidence with and without the tier word; `legacyFindingComment` drops both new rows; the counts
by the arm's word; priority computed after verification (a finding the verifier lowers gets its
final priority); `/1` downgrade; Pre-existing keeps its badge and priority; no finding below its
floor.

## Corrections to the original design

- The design said the trial arm is "assigned at random". The code hashes `<repo>#<number>`
  (`armFor`), as the later trial-flag decision chose: a push never changes it and nothing is stored.
- The design said "the order of findings is unchanged" in both arms. The opt-in ranker
  (`WACHIMAN_RANKER=jev`) now reorders Consider findings; both arms still get the same order.

## Status unclear (owner to confirm)

- Is the trial still running, and has the A/B been read (NIW2-873, NIW2-874)? The flag's retire
  condition depends on it.
- Has the first measurement run (NIW2-874) happened, so the judging sample size can be revisited?
