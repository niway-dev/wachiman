# ADR 0068: A K9 unit joins or stays in detective only on repeated held-out evidence, within a budget

- **Status:** accepted on 2026-12-03, with the owner's numbers: a $1.20 budget (rule 1) and a $10
  threshold (rule 5). No unit has been admitted or removed under it yet. Refines
  [ADR 0067](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md), whose
  consequences say a new K9 unit needs "a measurement in the research note" without saying which.
- **Date:** 2026-12-03
- **Amended 2026-12-03:** the owner set the budget at $1.20 and the threshold at $10, to be revisited
  as measurements come in.

## Context

Detective runs patrol's call plus one extra call per batch for each K9 unit (today `between`,
`outside` and `twice`, in [`src/lenses.ts`](../../src/lenses.ts)). Each unit asks about one shape of
defect, and each adds about $0.20 to a review on Sonnet 5.5: on six t3code reviews, patrol cost about
$0.38 a review and detective about $0.98
([detective on escaped bugs](../research/2026-12-03-detective-on-escaped-bugs.md)).

Every escaped bug suggests a new question. The git force-kill bug that neither mode found on
2026-12-03 is an omission: an option forwarded to a process runner that almost no caller sets, and no
unit asks who sets a forwarded value. Adding a unit for each such miss would make detective grow
without bound in cost, while each new unit adds less.

The owner's position: 10 or 20 units are acceptable if each is worth its cost; unbounded growth is
not, and a unit needs evidence to be added.

What the measurements so far say about evidence:

- **One run is a sample.** Three identical runs on one t3code pull request found 2, 3 and 3 of 6
  known defects, and missed a serious one once.
- **Small margins rest on judgments.** In the 2026-12-03 measurement, detective's lead of 2 cases
  depended on one borderline finding.
- **The current units were designed by people who had seen earlier misses** on the same benchmark
  cases. No formal split between cases used to design and cases used to test exists.
- **The model sometimes sees a cause and does not report it.** On the git force-kill bug, an earlier
  experiment wrote the cause in its notes and never made it a finding. A unit is not the only
  possible fix for a miss.

An adversarial review of a first version of this rule (one unique catch on held-out cases admits a
unit; zero unique catches removes it) found it insufficient: a single catch can be luck, the rule set
no bound, and it never compared a unit with other ways of spending the same money. This decision
includes those corrections.

## Decision

1. **Detective has a budget, not a unit count.** Detective may add at most **$1.20** to a review on
   top of patrol, at the default model (Sonnet 5.5, effort high), measured as the mean over the
   admission runs. Units fit inside it; when it is full, a new unit enters only by replacing a weaker
   one. With about $0.20 a unit, $1.20 holds about six; today's three units use about $0.60. Room in
   the budget is a ceiling, not a target.
2. **A unit enters only on held-out cases.** The unit's prompt is frozen before the test. The test
   cases are real escaped bugs that were not used to design it. A ledger records which cases each
   unit's authors saw; a case used to design or tune a unit leaves that unit's test set.
3. **It must beat the best other use of the same money, not only patrol.** On the same cases, the
   candidate is compared with patrol plus the current units, and with the same extra spend used in
   other ways: patrol run again with findings merged, and a second pass that turns the run's own notes
   into findings. It enters only if it catches more than the best of those.
4. **The evidence is repeated.** At least three runs per arm per case, and catches on at least two
   different cases. One catch on one case never admits a unit, and one run with no catch never
   removes one.
5. **Cost per extra catch stays at or under $10.** It is the candidate's extra spend over the
   repeated runs divided by the extra defects it catches (illustration: $20 extra spend and 2 extra
   catches is $10, admitted; $20 and 1 catch is $20, refused, even with room in the budget). It is
   computed from the repeated runs. Until production data exists, it is labelled a benchmark figure:
   benchmark cases all contain a bug, production reviews mostly do not.
6. **Noise and severity count.** A candidate's findings that match no known defect are counted and
   reported with its catches; a unit that adds many such findings needs a larger gain. A decision
   that turns on a borderline verdict gets a second, human judgment.
7. **Units leave one at a time.** To test whether a unit still earns its place, remove it alone,
   measure the rest on fresh held-out cases with repeated runs, and decide; then the next. A unit
   whose catches the others already make reliably may leave; a unit with no unique catch in one run
   is not removed for that alone.
8. **The three current units were admitted before this rule.** They stay until the first full
   measurement under it, which tests each of them like a candidate.

## Alternatives rejected

- **A fixed number of units, one in only when one out.** Simple and bounded, but the owner accepts
  10 or 20 units when each pays; a count would block a good unit for a reason unrelated to its value.
  A budget bounds the same thing (cost) without that.
- **Evidence alone, no budget.** Each unit could pass on its own test while detective's total cost
  still rises with every round. The budget is the only part that bounds growth directly.
- **One unique catch on held-out cases admits; zero removes.** Run-to-run variance makes both
  decisions noisy, and it credits the unit for what may be just one more attempt.
- **Add a unit for each important miss.** It tunes detective to the cases already seen, which is
  the contamination rule 2 exists to prevent, and grows cost without a bound.

## Consequences

- Admitting a unit costs real money. A rough estimate, not measured: 18 cases, three runs, three
  arms is about 160 review runs, on the order of $130 at today's prices. That cost is part of the
  brake.
- More held-out cases are needed. The t3code unit has 18 valid escaped cases; its catalogue has 73
  escaped bugs of severity 3 to 5, not all turned into cases. Each design round consumes some of them.
- The research note that ADR 0067 requires for each change to the K9 list must show the comparisons
  of rule 3, the repeated runs of rule 4 and the case ledger of rule 2.
- Pending measurements, deferred by the owner on 2026-12-03:
  - the equal-cost control of rule 3 for the current units (patrol repeated with the same extra
    spend, findings merged);
  - a count, in the t3code catalogue, of how many of the 73 escaped bugs have the "option nobody
    sets" shape, before any unit is designed for it.

## Non-goals

- Designing a new unit, including one for the "option nobody sets" shape.
- Changing patrol, or which mode is the default (ADR 0067).
- Per-unit configuration for consumers (ADR 0067 non-goal).

## Reopen when

- The budget or the threshold proves too tight (no candidate could ever pass) or too loose (units
  pass that the owner would not pay for); the owner chose both to see how they behave; or
- production data on reviewed pull requests (verdicts on detective's findings) is available, so cost
  per extra catch can be computed on real reviews instead of benchmark cases; or
- a cheaper way to add a question (one call asking several shapes, or a router that runs a unit only
  on diffs that match its shape) makes the per-unit cost small enough that the budget stops being
  the binding limit; or
- the repeated-run requirement proves unaffordable for every candidate, so no unit could ever be
  admitted.
