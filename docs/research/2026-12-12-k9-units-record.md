# K9 units: the record

This page keeps the evidence, the history of the retired `detective` mode, the admission rule for K9
units and the Codex K9 experiment behind the K9 decisions in [patrol](../features/patrol.md#decisions)
and [Codex provider](../features/codex-provider.md#decisions). The K9 units are an internal research
hook since version 2; nothing here is a documented setting.

## History of the mode setting

Design: the review modes spec of 2026-12-02, kept in full below under
[the mode as designed](#the-mode-as-designed-2026-12-02). Accepted on 2026-12-02. One setting, `mode`, chose how deep a review went, with two values: `patrol`
(the default, the released engine unchanged) and `detective` (patrol plus one extra call per batch for
each defect shape, a "K9 unit", on the review's model, merged into the same findings, judge and
comment). It applied the opt-in rule ([repository settings](../features/repository-settings.md#decisions)),
read the setting at the base commit, and kept the budget gate ([room gate](../features/room-gate.md)).

It departed from the opt-in rule's "new behavior lives in the settings file only" clause by also adding a
workflow input and `WACHIMAN_MODE`, because `mode` changes cost like `model` and `effort` do. The opt-in
rule's "this repository turns a flag on first" clause was left to the owner: the change did not turn
detective on in this repository's `.wachiman.yml`.

Amended on 2026-12-02:

- K9 units run only on batches that contain at least one code file (still true, `k9UnitsForBatch`).
- When a batch's review call fails, the K9 findings already paid for are still posted, and the batch's
  files are carried to the next review (still true).
- Budgets were the same in both modes; the suggestion of $12 and $24 budgets for detective was
  withdrawn. The budgets of the day were $0.75 per batch, $3 per review and $6 per pull request; version
  2 raised them to the fuses of $1.5, $10 and $20 (`src/config.ts`).
- A running review is not cancelled by a push; GitHub keeps one pending run. This amended the reviews on
  push decision ([review on push](../features/review-on-push.md#decisions)).

Consequences while detective existed: detective reviews of large pull requests hit the default
`budget_usd` more often and were skipped with a priced comment until approved; the skip comment offered
an approval command that kept the mode. The worst case was patrol's: `budget_usd` per review,
`auto_budget_usd` per pull request. A new defect shape joined detective by changing the K9 list, which
changed detective's cost and findings for every repository that chose it; each such change needed a
changelog line and a measurement in a research note (the admission rule below says what it must show).
`WACHIMAN_LENSES` stayed an undocumented experiment variable.

Non-goals of the mode setting: the multi-agent `squad` mode (the adaptive squad that later took the name is
not a mode: it runs inside `patrol`); per-lens configuration for consumers; changing patrol (superseded:
version 2 made `patrol` Patrol v2).

Version 2 retired the mode on 2026-12-09 ([patrol](../features/patrol.md#decisions)): `REVIEW_MODES` is
`["patrol"]`, `detective` parses as `patrol` with one notice, and the K9 machinery stays behind
`WACHIMAN_LENSES` as a research hook with no documented setting and no stability promise.

### Evidence for the mode

On four fresh agent-orchestrator pull requests with eight important defects, the released engine caught 2
for $0.37 per pull request. Adding three focused calls per batch, each looking for one shape of defect,
caught 5 for $1.45 per pull request
([measurement](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md#fair-test-on-four-fresh-pull-requests-2026-12-02)).
Some owners will pay four times more to catch more than twice as many serious bugs; others will not.
Making the deeper review the default would have raised every consumer's bill without asking.

The full table, one run per arm, Sonnet 5.5 on both Wachiman arms:

| Mode | Important defects caught (of 8) | Cost for the four pull requests | Per pull request |
| --- | --- | --- | --- |
| patrol (the released engine) | 2, plus 1 partly | $1.47 | $0.37 |
| detective | 5, plus 1 partly | $5.78 | $1.45 |
| Pullfrog, for reference (Opus 5.5) | 2, plus 2 partly | $6.25 | $1.56 |

One run each, so the gap may be smaller or larger on a repeat; the owner settled on 2026-12-02 that it was
not repeated before shipping the setting. Each extra important defect caught cost about $1.44. Over the four
pull requests the K9 units returned 4 important, 11 minor, 0 false and 2 unclear findings: the cost is
volume, not noise. Why it worked: the normal call spends most of its output on true but minor findings; the
serious defects it misses come in a few shapes it does not look for on its own, and a call that looks only
for that shape finds them. A second measurement on six t3code bugs no bot found
([detective on escaped bugs](2026-12-03-detective-on-escaped-bugs.md)): detective 2 of 6, patrol 0 of 6, at
2.6 times the cost, on units not designed on those bugs; worth measuring further, with a thin margin. The
goal the mode served was the [close the CodeRabbit gap design](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/specs/2026-11-29-close-the-coderabbit-gap-design.md).

Variants measured and rejected, so nobody runs them again (details in the
[research note](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md#names-of-the-arms-2026-11-30)):
the three K9 tasks in one call (1 more important defect per review instead of 3); K9 units on Haiku 5.5
(re-found what patrol already finds, twice the findings); K9 units at effort medium (closed in 2 to 4 turns,
found almost nothing); five K9 units; smaller batches; Opus 5.5 and xhigh effort for patrol.

### The mode as designed (2026-12-02)

Kept so the history is complete; `detective` is retired and only the K9 hook below survives in code.

- **The units.** `between`: something happens between two steps (a second call at the same time, a crash
  between two writes, a late callback). `outside`: an outside answer that is valid but not what the code
  assumes (a redirect, a stale local copy, two sources with the same derived key). `twice`: one rule enforced
  in two places that disagree, a missing capability that leaves a silent empty state, focus lost after a
  dialog. `settle`: a record deleted or marked done before the work it protects is safe (a journal row, a
  retry marker, a lock, a temporary file); the owner settled on 2026-12-02 that it waited for the next
  version of detective. Each unit was told that another reviewer covers everything else and that it looks
  for one kind of defect only. The K9 calls ran side by side with the review call, over the same diff and
  checkout, and their findings joined the same judge (when on), deduplication and comment.
- **Settings.** `mode: detective` in `.wachiman.yml`, read at the base commit so a pull request could not
  switch its own review; an unknown value was ignored with a warning and the review ran as patrol. The caller
  workflow's `mode` input became `WACHIMAN_MODE`. Precedence, highest first: a command on one pull request
  (`/wachiman detective`, short for `/wachiman review --mode detective`; `detective` a subcommand like
  `review`, under the `/wachiman` name); the input or `WACHIMAN_MODE`; the file at the base commit;
  `patrol`. Locally `wachiman local --mode detective` or `WACHIMAN_MODE=detective`. The command was the cheap
  way to try it: the repository stayed on patrol and the owner paid four times only where they chose
  (decided by the owner on 2026-12-02). Today these words still parse, as `patrol`, with a notice
  ([configuration](../configuration.md#review-modes)).
- **Budgets and the gate.** Both modes shared `batch_budget_usd` (0.75, capping each call, K9 included),
  `budget_usd` (3) and `auto_budget_usd` (6); K9 calls counted against all three, and the per-call cap is
  soft for Claude, so a review could pass either by one call's overshoot. Measured: $1.45 per pull request on
  average over four, $2.75 on one large pull request, both under $3. The room gate counted K9 calls only for
  batches that would run them: a pull request patrol would review for $0.90 was estimated at about $3.60 in
  detective and skipped with a priced comment whose approval command kept the mode,
  `/wachiman detective --budget N --head <sha>`. Near the review's budget, a batch whose room could not fund
  its K9 units at the start floor but could fund the review call ran the review call alone (`skipK9`, still
  true).
- **Later pushes.** Every call of a batch read only what changed since the last reviewed commit, and the K9
  units ran again on that new part; after a rebase, files whose change differs were read with their whole
  pull-request diff, and an uncomparable last reviewed commit meant a whole review
  ([incremental review](../features/incremental-review.md)).
- **The comment and the record.** The footer was to read `Mode: detective (patrol + 3 K9 units)` next to the
  cost; a patrol footer was unchanged (today: `patrol + N K9 units[, M K9 calls dropped]`, only when a unit
  ran). Findings were not labelled by the call that found them (since then [finding
  sources](../features/finding-sources.md) records it, and only own-prompt findings are marked). The run's
  cost included every call, and the `/2` result recorded `provider.mode` and `provider.k9Units` (still in
  `src/formats.ts`).
- **Compatibility.** A repository that set nothing ran today's engine; the one change it saw was that a push
  no longer cancelled a running review. Turning detective off was deleting one line. The opt-in rule asked for
  an off-state test (no `mode`: exactly one model call per batch, no K9 prompt built) and a changelog line.
- **Implementation sketch, as built then.** `src/lenses.ts` held the units and their prompt, the mode fixed the
  list and `WACHIMAN_LENSES` still replaced it; `mode` joined the `.wachiman.yml` reader (base commit), the
  `mode` input of `review.yml`, `review-platform.yml` and the generated `wachiman-platform.yml`, `--mode` on
  the CLI and the `/wachiman review` parser, and the `/wachiman detective` subcommand; the estimate added K9
  calls for batches that would run them; the footer and run record named the mode; docs gained a "Review
  modes" section in `docs/configuration.md`, the input row and a detective section in `docs/costs.md` (that
  section is gone with the mode). Tests: the off-state test; precedence (command, input, file, default); an
  unknown value falls back to patrol with a warning; the estimate counts K9 calls only on batches with code.
- **Out of scope then:** the multi-agent `squad` (name reserved, not designed); choosing lenses one by one in
  `.wachiman.yml`; changing patrol's prompts, model or price; a different model for the lens calls.
- **Open question then:** does an order of priorities inside patrol's single call (runtime defects first,
  then contracts and tests that assert the wrong thing, then documentation and style) change the share of
  important findings at patrol's price? Answered by
  [a priority order in patrol](2026-12-02-priority-order-in-patrol.md): no detectable effect on catches
  (8 of 24 against 7 of 24), more minor findings.

### How the K9 hook handles failure, time and cost (current)

These rules hold today for units selected with `WACHIMAN_LENSES` (`reviewBatch`, `settleK9Calls`,
`reviewBatchBackingOff` in `src/engine.ts`); code comments point here.

- **Time.** The K9 calls run in parallel with the review call, so wall-clock time grows little: 73 to 177 s
  against 53 to 165 s per pull request in the 2026-12-02 measurement.
- **Failures.** Each K9 call is capped by `batch_budget_usd`. A unit that fails or is cut at its cap is
  dropped; its cost still counts and the footer says how many K9 calls were dropped. When the batch's review
  call fails, returns nothing or is cut at its cap, the K9 findings already paid for are still posted and the
  batch's files do not count as reviewed: they are carried to the next review for the review pass they
  missed. K9 findings never mark a file as reviewed; only the review call does. The K9 calls are settled
  before the review call's outcome is handled, so their cost counts whatever happens to it.
- **Retries.** The retry of a batch's unaccounted-for files runs no K9 units. After a rate limit, the one
  retry runs the review call again and only the units that failed or gave no output; a unit cut at its cap is
  not rerun (it would meet the same cap) and stays dropped.
- **Scope.** K9 units run only on batches with at least one code file, never on a batch of documentation and
  tests alone, and never on replies to review threads.

Known limits recorded on 2026-12-02 (not re-measured since; the last one is still described in
[reviews on push](../features/review-on-push.md#how-it-works)):

- Nothing records which files each K9 unit covered, so a dropped unit's files are not revisited.
- A rebase, or a last reviewed commit that cannot be compared, can make a re-review read the whole pull
  request without warning before it spends.
- The spend of a run that posts nothing (a failed post) is not counted against `auto_budget_usd`.
- A call cut at its cap that the gap retry runs again gets a second full cap.
- A run started by `opened` or `ready_for_review` does not wait; it stops when the engine sees the head moved
  and a run of the newer head exists, and a push that lands after that check, before the engine reads the
  head, can still leave it reading the older commit's files. The window is seconds long.

### Designed, not built

- Showing the mode in the dashboard and the spend ledger, to see what detective cost over time, was
  follow-up work; neither shows it (`src/usage/` records the model, not the mode). Moot since the mode was
  retired, unless the K9 hook returns as a setting.
- Whether this repository turned detective on first was left to the owner; it never did.

### Alternatives rejected for the mode setting

- **Make the lenses the default.** Better recall for everyone, but every consumer's cost rises about
  fourfold without consent; it contradicted the opt-in rule.
- **One boolean per lens in `.wachiman.yml`.** Fine-grained, but asks the owner to understand each defect
  shape to choose cost. The lens list changes as research goes on; a mode name absorbs that change, a
  list of booleans breaks it.
- **A higher `effort` instead of a mode.** More effort spends more on the same many questions; the missed
  defects are shapes the call does not look for, not ones it looks at too briefly. Not measured head to
  head; a repeat run can test it.
- **A different, cheaper model for the K9 calls.** Not measured; out of scope until it is. This is still an
  open lever.

### Reopen conditions of the mode setting

- Detective's extra cost falls under about 1.5x patrol (for example with a cheaper model for the K9
  calls), so it could become the default; or
- a repeat measurement shows detective does not catch clearly more important defects than patrol.

Both are now the conditions under which the K9 hook would be measured again for a default role.

## Admission rule

Accepted on 2026-12-03, with the owner's numbers: a $1.20 budget (rule 1) and a $10 threshold (rule 5),
to be revisited as measurements come in (amended the same day to set them). No unit has been admitted or
removed under it. It refined the mode setting, whose consequences said a new K9 unit needs "a measurement
in the research note" without saying which. Since version 2 it governs the units of the research hook,
not of a mode (see "Status unclear").

### Why a rule

Each unit asks about one shape of defect, and each adds about $0.20 to a review on Sonnet 5.5: on six
t3code reviews, patrol cost about $0.38 a review and detective about $0.98
([detective on escaped bugs](2026-12-03-detective-on-escaped-bugs.md)). The units were `between`,
`outside` and `twice` (`K9_UNITS` in `src/lenses.ts`).

Every escaped bug suggests a new question. The git force-kill bug that neither mode found on 2026-12-03
is an omission: an option forwarded to a process runner that almost no caller sets, and no unit asks who
sets a forwarded value. Adding a unit for each such miss would make the units grow without bound in cost,
while each new unit adds less. The owner's position: 10 or 20 units are acceptable if each is worth its
cost; unbounded growth is not, and a unit needs evidence to be added.

What the measurements said about evidence:

- **One run is a sample.** Three identical runs on one t3code pull request found 2, 3 and 3 of 6 known
  defects, and missed a serious one once.
- **Small margins rest on judgments.** In the 2026-12-03 measurement, detective's lead of 2 cases depended
  on one borderline finding.
- **The current units were designed by people who had seen earlier misses** on the same benchmark cases.
  No formal split between design cases and test cases exists.
- **The model sometimes sees a cause and does not report it.** On the git force-kill bug, an earlier
  experiment wrote the cause in its notes and never made it a finding. A unit is not the only possible fix
  for a miss.

An adversarial review of a first version of the rule (one unique catch on held-out cases admits a unit;
zero unique catches removes it) found it insufficient: a single catch can be luck, the rule set no bound,
and it never compared a unit with other ways of spending the same money. The rule includes those
corrections.

### The eight rules

1. **A budget, not a unit count.** The units may add at most **$1.20** to a review on top of patrol, at the
   default model (Sonnet 5.5, effort high), measured as the mean over the admission runs. Units fit inside
   it; when it is full, a new unit enters only by replacing a weaker one. At about $0.20 a unit, $1.20
   holds about six; the three current units use about $0.60. Room in the budget is a ceiling, not a
   target.
2. **A unit enters only on held-out cases.** The unit's prompt is frozen before the test. The test cases
   are real escaped bugs that were not used to design it. A ledger records which cases each unit's authors
   saw; a case used to design or tune a unit leaves that unit's test set.
3. **It must beat the best other use of the same money, not only patrol.** On the same cases, the candidate
   is compared with patrol plus the current units, and with the same extra spend used in other ways:
   patrol run again with findings merged, and a second pass that turns the run's own notes into findings.
   It enters only if it catches more than the best of those.
4. **The evidence is repeated.** At least three runs per arm per case, and catches on at least two
   different cases. One catch on one case never admits a unit, and one run with no catch never removes one.
5. **Cost per extra catch stays at or under $10.** It is the candidate's extra spend over the repeated runs
   divided by the extra defects it catches (illustration: $20 extra spend and 2 extra catches is $10,
   admitted; $20 and 1 catch is $20, refused, even with room in the budget). It is computed from the
   repeated runs. Until production data exists, it is labelled a benchmark figure: benchmark cases all
   contain a bug, production reviews mostly do not.
6. **Noise and severity count.** A candidate's findings that match no known defect are counted and reported
   with its catches; a unit that adds many such findings needs a larger gain. A decision that turns on a
   borderline verdict gets a second, human judgment.
7. **Units leave one at a time.** To test whether a unit still earns its place, remove it alone, measure the
   rest on fresh held-out cases with repeated runs, and decide; then the next. A unit whose catches the
   others already make reliably may leave; a unit with no unique catch in one run is not removed for that
   alone.
8. **The three current units were admitted before this rule.** They stay until the first full measurement
   under it, which tests each of them like a candidate. No such measurement has run, so they still stand.

`settle` and `repro` were added later as experimental units outside `all` (`EXPERIMENTAL_K9_UNITS` in
`src/lenses.ts`), so they never entered the default set and were never admitted under this rule.

### Alternatives rejected for the admission rule

- **A fixed number of units, one in only when one out.** Simple and bounded, but the owner accepts 10 or 20
  units when each pays; a count would block a good unit for a reason unrelated to its value. A budget
  bounds the same thing (cost) without that.
- **Evidence alone, no budget.** Each unit could pass on its own test while the total cost still rises with
  every round. The budget is the only part that bounds growth directly.
- **One unique catch on held-out cases admits; zero removes.** Run-to-run variance makes both decisions
  noisy, and it credits the unit for what may be just one more attempt.
- **Add a unit for each important miss.** It tunes the units to the cases already seen, which is the
  contamination rule 2 exists to prevent, and grows cost without a bound.

### Consequences of the admission rule

- Admitting a unit costs real money. A rough estimate, not measured: 18 cases, three runs, three arms is
  about 160 review runs, on the order of $130 at the prices of 2026-12-03. That cost is part of the brake.
- More held-out cases are needed. The t3code unit has 18 valid escaped cases; its catalogue has 73 escaped
  bugs of severity 3 to 5, not all turned into cases. Each design round consumes some of them.
- The research note for each change to the K9 list must show the comparisons of rule 3, the repeated runs
  of rule 4 and the case ledger of rule 2.

Non-goals: designing a new unit, including one for the "option nobody sets" shape; changing patrol, or which
mode is the default; per-unit configuration for consumers.

### Open measurements

Deferred by the owner on 2026-12-03, still not run:

- the equal-cost control of rule 3 for the current units (patrol repeated with the same extra spend,
  findings merged);
- a count, in the t3code catalogue, of how many of the 73 escaped bugs have the "option nobody sets" shape,
  before any unit is designed for it.

### Reopen conditions of the admission rule

- The budget or the threshold proves too tight (no candidate could ever pass) or too loose (units pass that
  the owner would not pay for); the owner chose both to see how they behave; or
- production data on reviewed pull requests (verdicts on K9 findings) is available, so cost per extra catch
  can be computed on real reviews instead of benchmark cases; or
- a cheaper way to add a question (one call asking several shapes, or a router that runs a unit only on
  diffs that match its shape) makes the per-unit cost small enough that the budget stops being the binding
  limit. The `applies` trigger of `settle` (`SETTLE_TRIGGER` in `src/lenses.ts`) is such a router, for one
  unit; or
- the repeated-run requirement proves unaffordable for every candidate, so no unit could ever be admitted.

## Codex K9 units

Proposed on 2026-12-06, renumbered and rebased on 2026-12-09 onto version 2. Built behind
`WACHIMAN_K9_PROVIDERS` (`src/config.ts`; `reviewBatch` and `settleK9Calls` in `src/engine.ts`;
`openK9Providers` in `src/local.ts`). Off by default and experimental: the decision gate below decides
whether it stays. The current rules are in [Codex provider](../features/codex-provider.md#decisions).

### Evidence and hypothesis

A review that selects the K9 units with `WACHIMAN_LENSES` runs a review call and up to three K9 units per
batch, all on the primary provider. On one 13-bug benchmark catalogue, the detective mode of version 1 on
Sonnet and on Opus each found defects the other missed, so one model misses what another finds. Mixing a
second model family in the same review is the hypothesis to test.

Codex is a candidate second family, and it has a property the review call lacks: a K9 unit's output has no
free-form `contracts` section, so a defect the model sees must go into `findings`. The costs are real: a
Codex subscription has narrower quotas than the primary's, so a Codex call can fail mid-review, and a Codex
call has no per-call spend cap, so only time bounds it.

Non-goals: making it the default, or allowing it in GitHub mode or CI; Claude units on another model or
account, or more than one secondary provider; choosing units or providers by measurement at run time.

### Decision gate (not run)

The variable stays only if a measured comparison shows that a Codex unit adds at least one important
defect that the primary alone misses in two runs, with at most one extra false positive. Otherwise the
variable is removed. No such comparison is recorded.

## Status unclear (owner to confirm)

- The admission rule governs units of a mode that no longer exists. Keep it as the rule for the research
  hook (as this record and [patrol](../features/patrol.md#decisions) now state)? May the undocumented
  `WACHIMAN_LENSES` hook appear in a feature doc at all, given version 2's "no documented setting"? The
  docs mention it only as an internal hook with no stability promise.
- Is the Codex K9 variable kept until its decision gate is measured?
- The K9 admission measurements, the Codex K9 gate and the hunk ledger's promotion criteria
  ([patrol record](2026-12-12-patrol-record.md#promotion-criteria-not-met-before-the-20-beta)) were never
  run. Does the version 2 beta measurement cover any of them?
