# Own prompts, a second reviewer and cheap watchers: what is known and what to measure

Working record for the [own review prompt design](../specs/2026-12-03-own-review-prompt-design.md),
started 2026-12-03. It holds what the design left as experiments. Nothing in it is a product
decision. Add to it as measurements come in.

## Where this comes from

The owner reported on 2026-12-03 that two developers who were shown Wachiman declined it: both
have their own review prompts, and one coordinates Claude and Codex to review each other's work.
There is no other record of that conversation. Three ideas came out of it:

1. **Own prompt.** A repository runs its own prompt through the engine. Designed in the spec.
2. **A second reviewer.** Two reviewers on one change, the second on another provider (a "partner
   from another force"). Not designed; experiment 2 below.
3. **Cheap watchers.** Many calls on a small model, accepting more noise, and one reviewer that
   removes the noise afterwards. Not designed; experiment 3 below.

## What other review products do

Read from each vendor's documentation on 2026-12-03 by a research worker; the pages were not read
a second time. A blank means the page did not say.

| Product | Where a team's instructions live | Added or replacing | Read from |
| --- | --- | --- | --- |
| [CodeRabbit](https://docs.coderabbit.ai/guides/review-instructions) | `.coderabbit.yaml` path instructions, `.coderabbit/instructions/*.md`, `AGENTS.md`-style files | Added | |
| [Claude Code Review](https://code.claude.com/docs/en/code-review) | `REVIEW.md`, `CLAUDE.md` | Added, given to both the finding and the verifying agents | Base or default branch, never the pull request's changes |
| [GitHub Copilot code review](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review) | `.github/copilot-instructions.md`, `.github/instructions/**`, `AGENTS.md`, `CLAUDE.md`, `REVIEW.md` | Added | The pull request's head |
| Cursor Bugbot | `.cursor/BUGBOT.md`, merged with team and learned rules into one block | Added | Config from the base branch, linked rule files from the head |
| [Greptile](https://www.greptile.com/docs/code-review-bot/custom-context) | `greptile.json`, `.greptile/rules.md`; rules have an id and a severity | Added | |
| [PR-Agent](https://github.com/qodo-ai/pr-agent) | `.pr_agent.toml` | Added | Default branch; its docs warn against a branch taken from pull request input |
| [Sourcery](https://docs.sourcery.ai/reviews/review-rules/) | Rules in a dashboard | Added; a rule comment quotes its rule | |

What follows from it:

- Every product read merges a team's rules into its own prompt or rules block. None was found
  that runs the team's prompt as a separate call. The "beside" role of the design would be
  different from all of them.
- Only Sourcery was found to name, in the posted comment, the rule a finding came from. Greptile
  counts comments per rule in a dashboard.
- No vendor page says one review uses two providers. Copilot's highest level says "multiple
  high-reasoning models" and names none. The claim "no product can do this" is therefore not
  established; "none documents it" is.
- Reading instructions from the base branch is the careful choice, and not universal. Wachiman
  already reads its instruction files at the base commit.

Not confirmed: Graphite's reviewer (its rules page did not load); whether Sourcery, Greptile and
Codex read rules from the base or the head; model choice in CodeRabbit, Greptile and Sourcery.

## What this repository has already measured

From [what the reviewer lacks](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#settled-do-not-rerun),
on held-out defects of agent-orchestrator:

| Arm | Important defects per run | Union | Cost against the released engine |
| --- | --- | --- | --- |
| Released engine | 4, 6, 4 | 6 | 1 |
| Three lenses as separate Sonnet calls (v1) | 7, 8 | 10 | 2.8 times |
| The same three lenses merged into one call | 5, 5 | | 1.8 times |
| The same three lenses on Haiku 5.5 | 6, 6 | 7 | 1.4 times |
| GPT-6.1 Sol as the whole engine | 4 of 14 reviews finished before the account's usage limit | | about 3 times |

Reading it for the three ideas:

- **Own prompt.** A separate call beat the same text merged into one call, for Wachiman's own
  lenses. That supports a "beside" role and does not prove it for a team's prompt.
- **A second reviewer.** Not measured. The one Codex run did not finish.
- **Cheap watchers.** The Haiku arm ran the same three lens prompts on a smaller model. Per run it
  found 6 and 6 important defects (two runs, union 7). The released engine found 4, 6 and 4 (three
  runs, union 6), and the same lenses on Sonnet 7 and 8 (two runs, union 10). The unions come from
  different numbers of runs, so they do not show whether the Haiku lenses find defects the released
  engine misses. The source reads it differently, from the defect ids behind the unions and not from
  the unions themselves: in its reading the Haiku lenses mostly re-find what the normal call already
  finds in some runs and buy steadiness, not new defects ([the paragraph "Cheaper lens
  calls"](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#the-gap-stated-once-2026-11-30-read-this-first)).
  Treat it as that note's judgement, not a result of this one. The logical point holds in the
  form the numbers carry: a filter removes findings and cannot add a defect no watcher raised, and
  with the same three prompts the smaller model raised fewer distinct defects than Sonnet in the
  same number of runs (7 against 10). It does not test the idea as stated: many
  narrow tasks, smaller units of code, then a filter. The closest thing tried is the pipeline
  called Morel in the same note (many narrow hunters per 200-line unit, a challenge and a
  verifier): it caught as many target defects as the lenses, at about $11 per pull request with
  Opus hunters, not blind on the held-out set. Its all-Sonnet version was never run.
- The unions in the table come from unequal numbers of runs, so they are not directly comparable.

From outside: one study of 900 review sessions with 150 planted errors found a top-tier reviewer
on a different model not significantly different in F1 from a same-model reviewer, while the two
found partly different errors (Jaccard 41.2%)
([arXiv 2610.01471](https://arxiv.org/abs/2610.01471), cited in the
[findings verifier design](../specs/2026-11-08-findings-verifier-design.md)). Three more papers
turned up in the 2026-12-03 search and were not read: a claim that aggregating several reviews
raises F1 ([arXiv 2509.01494](https://arxiv.org/abs/2509.01494)), a claim that a smaller model
scored a higher F1 than a larger one ([arXiv 2606.15689](https://arxiv.org/abs/2606.15689)), and
a preprint on configuration files from an unmerged contribution loading as instructions
([arXiv 2606.09935](https://arxiv.org/abs/2606.09935)). Read them before citing them for a decision.

## Two reviews of the first proposal

The first proposal in the conversation was one mechanism for everything: a unit that carries its
own prompt, model and provider, with modes as presets. It was reviewed twice on 2026-12-03, by the
main session against the code and by an independent reviewer on another provider (GPT-6.2 Sol),
briefed without the main session's conclusions. Both rejected it as one change. What they found:

1. **It is three changes.** A prompt per call is small: a unit is already an id, a title and a
   task. A model per call is medium: adapters fix the model when built, the estimate prices one
   model (`estimateReview` in `src/estimate.ts`), and the scheduler splits a reservation evenly. A
   provider per call is large: the Codex adapter prices tokens after the fact, has a time limit but
   no spend or turn cap, and reads through shell commands in a sandbox checked on macOS only
   ([Codex adapter](../providers/codex.md)).
2. **Findings lose their source at the merge.** This became layer 1 of the design.
3. **Reading the prompt at the base commit protects who writes the task, not what the task makes
   the model read.** With Claude Code the tool list has no shell; with Codex it does. What a call
   may read has to be enforced outside the prompt
   ([ADR 0042](../adr/0042-what-a-run-may-read-depends-on-where-its-output-goes.md)).
4. **A noise filter is a new rule.** The verifier drops a finding only on a disproof whose path and
   line exist ([ADR 0027](../adr/0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md)).
   A reviewer that removes findings on judgment needs its own decision.
5. **Agreement is not yet evidence.** Marking a finding two calls agree on as more likely correct
   has to be measured first.
6. **The second-reviewer experiment first proposed had a confound.** It was to run the three
   lenses on Claude and the same three on Codex (six lens calls) and compare with detective (three
   lens calls), so a gain could come from more calls and not from a second provider. Experiment 2
   below adds the arms that separate the two.

The independent reviewer did not check: sandbox isolation on Linux runners, the cost of mixed
providers, whether agreement improves precision.

## Experiments

Rules for all of them, from
[ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md):
prompts frozen before the test; cases the prompt's author has not seen; blind scoring; at least
three runs per arm per case; a run that does not finish is counted and reported, not dropped; every
arm is compared with the same money spent on patrol again with findings merged. Report catches,
findings that match no known defect, and cost per extra catch.

None has started. Order matters: 0 is the baseline for 1 and 2.

### 0. The equal-spend control for today's units

Already owed by ADR 0068 rule 3 and deferred on 2026-12-03: patrol repeated with detective's extra
spend, findings merged, against detective. Without it no later arm can be told apart from "one
more attempt".

### 1. Does a team's prompt find more as its own call?

Needs layers 1 and 2 of the design.

| Arm | What runs |
| --- | --- |
| A | Patrol, the text in the focus file |
| B | Patrol, the text as an own prompt beside |
| C | Patrol twice, findings merged, no text (equal spend to B) |
| D | The text instead of patrol's task (needs layer 3) |

The text is a review prompt written by someone outside the project who has not seen the cases.
B must beat both A and C for the "beside" role to be worth shipping to GitHub Actions. D against
A says what a repository loses and gains by replacing patrol's task; the "instead" role stays
local until that is known. This is
also the open question 4 of the spec and the first reopen condition of
[ADR 0069](../adr/0069-a-repository-may-run-its-own-review-prompt-beside-or-instead-of-patrols-task-and-the-review-says-so.md).

### 2. Does a second provider find more than a second attempt?

Local only, on a research branch, with a switch that is not a product setting.

| Arm | What runs |
| --- | --- |
| A | Detective as released: patrol and three lenses on Claude |
| B | Patrol on Claude, the same three lenses on Codex (substitution: same number of calls) |
| C | Patrol on Claude, the three lenses on Claude and on Codex (the mixed pair) |
| D | Claude only, at C's spend: patrol repeated and merged, and the pass that turns a run's notes into findings |

B against A shows what changing the provider does at the same number of calls. C against D shows
whether a second provider beats a second attempt. Record for every finding whether one or both
providers raised it, and score whether agreement predicts a correct finding.

Before it can run: the Codex account must be able to finish the set (the last attempt finished 4 of
14 reviews), and the price table must have the model.

### 3. Do cheap watchers plus a filter beat fewer strong calls?

| Arm | What runs |
| --- | --- |
| A | Detective as released |
| B | Many narrow tasks per small unit of code on the small model, findings unfiltered |
| C | B, then one filtering call on a stronger model |
| D | The all-Sonnet version of the Morel pipeline, which was never run |

Report B and C apart: B's recall says whether the watchers see defects the lenses miss, and the
difference between B and C says what the filter costs in lost defects and saves in noise. If B's
recall is not above A's, the filter has nothing to rescue and the idea stops there.

## Not known

- Whether a team's own prompt behaves like Wachiman's lenses when it gets its own call.
- Whether the Codex sandbox holds on Linux runners; it is why a second provider is local only.
- What mixed providers cost per review.
- Whether agreement between two calls, on one model or two, predicts a correct finding.
