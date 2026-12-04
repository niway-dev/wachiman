# Two K9 questions from bugs another reviewer caught

- **Question:** two known bugs escaped Wachiman on public pull requests that another AI reviewer
  (Pullfrog) had flagged. Can one more question in an existing K9 unit catch each shape, at no extra
  model call?
- **Status:** the questions are added to `outside` and `twice` in [`src/lenses.ts`](../../src/lenses.ts).
  They are **tuned on the two cases below, not admitted** under the
  [rule for admitting K9 units](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md):
  no held-out cases, no repeated runs, no equal-cost control yet.
- **Date:** 2026-12-04

## The two misses

Five known bugs across three pull requests, replayed locally with Wachiman 1.24.0 in four arms
(Sonnet 5.5 and Opus 5.5, patrol and detective, one run each). Two were missed by most or all arms.

| Pull request | Bug | Arms that caught it | Shape |
| --- | --- | --- | --- |
| [oRPC #2549](https://github.com/middleapi/orpc/pull/2549) | An abort during the retry delay rejects with the previous server error, not the abort reason | 1 of 4 (Opus detective, through `twice`) | A new way to end an operation reuses an exit written for another cause, so the caller receives that other cause's error |
| [Reylo #715](https://github.com/reylosql/reylo/pull/715) | A named composite type is resolved by its name through `to_regtype`, so a changed `search_path` decodes against another schema's layout; the result OID was available | 0 of 4 | A lookup by a name whose meaning depends on the session, while an exact identifier was in hand and dropped |

## What changed

- **`outside`** gains one case in its list: a lookup by name whose meaning depends on the session or
  the environment (search path, default schema, working directory, current branch, locale), while the
  source supplied an exact identifier the code dropped. It fits the unit's existing question: a valid
  answer that is not the one the code assumes.
- **`twice`** gains one paragraph: for each new way an operation can end, follow it to what the
  caller receives and compare it with what the same cause produces on the existing paths. It fits the
  unit's first question: one rule (how a cause is reported) in two places.

Extending an existing unit adds no call; the prompt grows by a few lines. The effect on cost is
not measured: the rule's $1.20 budget is what detective adds over patrol, as a mean over repeated
runs on Sonnet 5.5, and this note has one run per arm and no before and after pair.

## Case ledger (rule 2)

These two cases were used to write the questions. They leave the test set of `outside` and `twice`:

| Unit | Design cases |
| --- | --- |
| `outside` | Reylo #715 at `9f530ac` |
| `twice` | oRPC #2549 at `cd52626` |

A catch on either case after this change shows the wording reaches the bug it was written for. It is
not evidence that the question generalizes.

## Smoke test

Detective with the edited units on both design cases, one run each, same commits, flags and engine
as the four earlier arms:

| Case | Sonnet 5.5 | Opus 5.5 |
| --- | --- | --- |
| oRPC #2549, abort reason | Caught (fix, medium), $0.15 | Caught (fix, high), $0.49 |
| Reylo #715, `search_path` | Missed, $1.31 | Caught (fix, medium), $1.86 |

Before the change, the oRPC bug was caught by 1 of 4 arms and the Reylo bug by none. On Opus, the
Reylo finding names the dropped result oid and proposes reading the layout by it, which is the fix the
project merged. Sonnet still missed it. The other known bugs of these cases were not lost: both Reylo
runs still report the cache race; Sonnet also reports the repeated aliases, Opus does not this run.

These are catches on the cases the wording was written from, one run each. One run before and one
after cannot separate the wording from run-to-run variation, so the table shows that the questions
can reach their bugs, not that they caused the catches or that they generalize.

## What admission still needs

- Held-out escaped bugs with each shape, counted first in the existing catalogues (the t3code
  catalogue has 73 of severity 3 to 5).
- Three runs per arm per case, against the units before this change and against the same extra
  spend used otherwise (rule 3).
- If the questions catch nothing on held-out cases, they are removed like any unit (rule 7).
