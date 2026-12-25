# Code around the change: the record

What was tried to give the first reader the code it needs, what worked, what did not, and how it was measured.
It backs [the enclosing-code switch](../features/patrol.md#code-around-the-change).

Status, 2026-12-25: **experimental and off by default. Kept to be tried again, alone and together with other changes** (the owner's decision).

## In short

- **Sending the enclosing function has no proven gain.** The first run found 9 more bugs than the five questions alone, with 8 points more
  precision. The same engine run again found the same number as without it, with the same precision.
- **The five questions remain the gain over version 2 on Sonnet:** in all three runs that ask them, with or without this code, they found 21 to 23
  severe bugs against 16, for 23% to 31% less money.
- **Precision is what stops them on Sonnet.** Two of those three runs fell below the limit.

## How changes are measured

Trials run in [wachiman-benchmarks](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/PROTOCOL.md), which
holds the full rules and each result.

1. **Two groups of pull requests.** Ideas are tried on 40 (`work`: 269 known bugs, 50 of them severe, P0 or P1). The other 128
   (`confirm`) stay unread and are used once, for a final version.
2. **One change at a time,** as an engine commit plus its switches, against a named rival on the same model and effort.
3. **A free check first.** A script asks the engine for its prompts with a stand-in model, and counts how much text a change adds and
   how many needed places it holds.
4. **The rule is written before the run.** On `work` a change goes on if all bugs rise 3 points or more, severe bugs fall 5 at most
   and strict precision falls 3 at most; or if it costs 15% less, with all bugs down 3 at most and the same two limits.
5. **One review of one pull request,** to see that it works and what it costs. Then the 40, graded by the same grader.

Strict precision is the share of comments that match a known bug, so a right comment about an unlisted bug counts against it.
These are figures of a sample, not Validation Bench scores. The bug texts stay out of every repository. One pass on 40 pull requests
sees a real gain of 5 points in all bugs about one time in three, so a small difference proves little.

## The engines so far

The same 40 pull requests, one pass each, effort high, cost at list price without grading:

| Engine | Model | Severe, of 50 | All, of 269 | Strict precision | Comments | $ per review |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1.27.0 | Opus 5.5 | 23 | 69 | 36.1% | 183 | 0.85 |
| Version 2 | Opus 5.5 | 23 | 78 | 49.0% | 149 | 1.88 |
| 1.27.0's reader with the verifier and new questions | Opus 5.5 | 21 | 76 | 47.7% | 153 | 1.27 |
| One reader, four passes, no squad | Opus 5.5 | 28 | 84 | 53.0% | 149 | 1.23 |
| One reader, five questions, no squad | Opus 5.5 | 32 | 103 | 48.5% | 196 | 1.47 |
| Version 2 | Sonnet 5.5 | 16 | 51 | 46.7% | 105 | 0.84 |
| Five questions, no squad | Sonnet 5.5 | 21 | 70 | 39.0% | 172 | 0.59 |
| Five questions and enclosing code, no squad | Sonnet 5.5 | 23 | 79 | 47.0% | 164 | 0.58 |
| The same engine again | Sonnet 5.5 | 22 | 70 | 39.8% | 171 | 0.65 |

On the 128 `confirm` pull requests, with Opus, the five questions found 98 of 177 severe bugs against 74 for version 2, for 24% less.
On Sonnet they failed the rule on precision alone.

## Which unsent code each step would reach

Measured offline, with no model call. The severe bugs the five questions missed on Sonnet include 16 whose needed code was not all in the
prompt: 37 places. "Whole" counts the bugs whose places are all covered.

| Step, alone | Places, of 37 | Whole, of 16 | Text added |
| --- | ---: | ---: | ---: |
| **Enclosing function, production files only** | 12 | 3 | 37% |
| Window of 30 lines, no parser | 11 | 3 | 62% |
| Whole changed files | 14 | 4 | 678% |
| Whole changed files up to 600 lines | 4 | 1 | 68% |
| Definitions called by the new lines | 7 | 0 | 37% |
| Definitions called by the enclosing function | 12 | 1 | 84% |
| Call sites of the called names, all languages | 0 | 0 | 26% |
| Callers of the changed functions | 3 | 0 | 13% |
| Constants and types the new lines name | 0 | 0 | 22% |
| Rare names used other than as calls | 7 | 2 | 66% |
| The enclosing function and five more steps together | 18 | 5 | 269% |

The switch as built covers 11 places and the same 3 whole bugs, for 34% more text.

## What worked

- **The enclosing function gives the most coverage for its text.** It needs no new grammar: TypeScript, JavaScript and Go use the vendored
  tree-sitter grammars, other languages use the declaration line and its indentation or braces.
- **34% more text cost little.** The 40 reviews cost $23.31 and $25.93, against $23.52 without it. The turns went from 953 to 822 and 971, so the
  reader does not clearly save work.
- **Repeating the run, with its rule written first, stopped a false gain** from being adopted.

## What did not work

- **The first gain did not repeat.** The first run passed its rule against the five questions by one bug (9 more, 3.3 points; 8 would have failed;
  interval -1.3 to +8.2). The repeat, declared against version 2, stopped on precision: 39.8% against 46.7%.
- **One pass moves a lot by chance.** The same engine gave 79 and 70 bugs, and 47.0% and 39.8% precision. The two runs share 58 bugs and
  together reach 91.
- **The bugs won are not the ones the code was sent for.** Of the 3 severe bugs whose code became whole, the first run found none and the second one. Of
  the 5 severe bugs won in the first run, one had received part of its missing code.
- **The first gain passed its rule by one bug.** 9 more bugs are 3.3 points and 8 would be under 3. The interval was -1.3 to +8.2.
- **External contracts got no better:** 3 and 6 of 25 found, against 6. The code of a dependency is not in the checkout, so this switch cannot help.
- **Call search in more languages is not worth building yet:** it reached none of the 37 places.
- **A small size cap removes the gain:** with 16 KB per call the coverage falls to 7 of 37 places, for 10% more text.
- **A full symbol index is too slow for its use:** 11 to 15 s on a C++ repository. Searching with ripgrep and parsing only the hits took 0.3 to
  1.8 s and found 176 of 208 definitions.

## What changed in the engine

- `WACHIMAN_EXP_ENCLOSING_CODE` (`src/enclosing-code.ts`): each changed production file carries the outermost function around its changes, if
  that has under 250 lines, or a window of 15 lines. A file of up to 200 lines and 16 KB goes whole.
- The section stops at 256 KB per call, riskiest files first. Tests, documents and generated files are left out. Secrets are redacted and
  symlinks are not followed.
- It builds on an earlier draft, [the experimental review switches](https://github.com/niway-dev/wachiman/pull/553), without its sibling test
  names. Only the first reader gets it, not the verifier.

## Still open

- Whether it helps or gets in the way next to other changes. Try each combination against the same engine without this switch, and run both
  sides more than once.
- Whether the enclosing code adds a small gain. The five questions have one run without it, so a few points either way cannot be told apart.
- How to raise the precision of the five questions on Sonnet. Counted without comments on tests, docs and cleanup, the two runs reach 62.4%
  and 52.5%; version 2 counted the same way reaches 63.8%.
- More tree-sitter grammars, C++ first. Each needs its approval row in
  [runtime and dependencies](../features/runtime-and-dependencies.md).
- Changes in folders named `build`: today they can be taken for generated output and left out of the review.
