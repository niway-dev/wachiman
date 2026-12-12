# Risk map and ask: evidence, prior art and open items

This record holds the evidence, prior art, guarded failures and open items behind the
[risk map](../features/risk-map.md) and [ask](../features/ask.md) feature docs. Both came from one
design of 2026-11-11 (issue #170, the owner's direction that day: few developers write down how
dangerous a finished feature is, and Wachiman has just read the whole change).

The design was written on Claude Fable 5.2. The risk map was built on branch `feat/risk-map-core`
and the stack after it. It reused the severity labels, the rule that the model proposes and the
engine decides, the per-PR ceiling, one core behind ports with the local promise, history, and
result `/2` ([review core](../features/review-core.md)); it amended one non-goal of
[thread replies](../features/thread-replies.md) so that ask can reply in threads. Before it,
`answer` forced English (`src/engine.ts:3612` at the time). The design placed the map as one
section at the top of the review; it now lives as glance-table rows
([risk map](../features/risk-map.md)).

## Risk map prior art

Researched 2026-11-11, read on the linked pages unless marked.

- **CodeRabbit** posts a walkthrough with a files table, an "estimated review effort" 1-5 and a
  "Merge Risk" level, and does not publish how the risk is computed
  ([docs](https://docs.coderabbit.ai/pr-reviews/walkthroughs)). Chat is by `@coderabbitai`
  mention ([docs](https://docs.coderabbit.ai/guides/commands)).
- **Greptile** shows a 0-5 merge-confidence score
  ([docs](https://www.greptile.com/docs/code-review/first-pr-review)). Its own account of an
  LLM-assigned severity score is that the ratings were nearly random
  ([blog](https://greptile.com/blog/make-llms-shut-up)); this is why the model never picks the
  level.
- **Anthropic** internally sets a risk tier per change with a classifier and ties it to how many
  people approve; explainers are written on request
  ([post](https://claude.dev/blog/solving-code-review-at-anthropic/)).
- No tool found publishes a reading order or a "what to keep in mind" list, and no study was found
  on whether reviewers use risk or effort scores.
- Before the map, the engine already scored files by path (`RISK_RULES`, `riskScore`) to order
  batches, and showed the result only as a "Highest risk" number in a collapsed table. That path
  score now feeds the map's path level.

## Ask prior art

- **Qodo** scopes chat by where the comment is written (a finding, a line, the pull request) and
  needs the tag in every message
  ([docs](https://docs.qodo.ai/code-review/chat-with-qodo-in-your-pull-requests.md)).
- **Graphite** has a chat panel on the pull request page, with line selection
  ([docs](https://graphite.com/docs/graphite-chat)).
- **Anthropic's Code Review** product runs only for commenters with write access and has neither a
  risk map nor questions ([docs](https://code.claude.com/docs/en/code-review)).
- Reports of comment-triggered prompt injection against review bots exist but were not read at the
  source ([Kudelski](https://kudelskisecurity.com/research/careful-where-you-code-multiple-vulnerabilities-in-ai-powered-pr-agent),
  unchecked).

What the design takes from others: scope follows where you comment; write access as the outer
limit; a named level with reasons. What it does differently: the level is a rule over checked
facts, and answers are built on the review result.

## What sets ask apart

The owner asked what Wachiman adds over asking a chat agent about a diff. A fixed format alone adds
little: a saved prompt gives the same sections. Three things a chat agent does not have:

1. **The review that already ran:** findings with their verification and origin, the contracts
   block ("what the change connects to"), the risk map, coverage and, locally, the history.
2. **Checked references.** A finding is dropped when its line is not in the diff; an answer's
   reference can point at any line of the head, so `checkRefs` checks it against the head
   snapshot's line count instead.
3. **One result on two surfaces**, with a deterministic scope (`--base`, `--from`, `--commit`) and
   a capped cost.

Every ask decision is there to keep one of these three. Before this design, a non-review mention
was answered with one call over the title, body and diff, operator only, free text, always in
English, blind to the review, and the local CLI could not ask.

## Failures the design guards against

All of these were risks when designed, not observed events.

- The map says "medium" on every pull request and stops being read (reopen signal: the same level
  on over 60% of 50 reviewed pull requests).
- A low level is shown while files were not reviewed (guarded: unreviewed files make the level a
  floor).
- A fact or an answer cites a file or line that does not exist (guarded: anchoring and `checkRefs`).
- The map adds a block of text to a one-line change (guarded: two lines with no facts).
- Adding risk facts to the batch schema lowers recall or precision of findings (open: see the
  Martian run below).
- Someone without authority triggers paid runs by commenting, or many questions exhaust the
  budget (guarded: `askers` and the per-PR ask ceiling).
- Text in a question, a pull request body or the code steers the answer into leaking a secret
  (guarded: `neutralise`, `refuseLeak`, and the withheld-answer note for non-operators).
- An answer contradicts an open finding without mentioning it (prompt instruction only).
- The local command makes a GitHub request (guarded: `wachiman ask` has no `gh` path).

## Open: the Martian run

Designed, not run. Risk facts were added to the existing batch schema, so they could lower finding
quality. Protocol from the design's acceptance criteria: one Martian benchmark run with risk facts
in the schema must land within the spread of two baseline runs on F1, and the three numbers are
recorded in the benchmarks repository's `martian/history.md`. No such run is recorded there as of
2026-12-12. If it falls outside the spread, the facts move to one separate capped call (the
rejected "separate call that writes the map").

## Calibration status

`HIGH_PATH_WEIGHT` (8), `MEDIUM_PATH_WEIGHT` (6) and the kind-to-level table are uncalibrated
defaults (`src/risk.ts`). The design required calibrating them on real merged pull requests of
consumer repositories before release; no calibration is recorded. The built-in `RISK_RULES`
defaults were written for one consumer and became visible to users with the map; repository path
rules now override them per repository.

## Acceptance criteria of the design

Kept as the test plan the shipped code was built against: a pure level function with a test per
rule; a map with level, reason and existing `path:line` when a `RISK_RULES` path is touched; a
dropped fact counted in the run log; two lines with no facts and no rule match; "Read first" in
every review with a reviewed file; "at least" on a partial review; `riskMap` in `/2` and not in
`/1`; the Martian run above; the ask prompt carrying the latest findings and map; a line-comment
answer in its thread with no thread resolved; a removed-reference notice; `askers` gating as in
the feature doc; a ceiling refusal that spends nothing; `wachiman ask` completing with a throwing
`gh` stub and stating no review was used; the five walkthrough sections in order.

## Out of scope

- Approving, blocking or requiring reviewers from the level; any tie to branch protection.
- Several verifiers voting on a finding, a round cap, bug-class fixes: ideas from the same source,
  each its own design.
- Diagrams, a side panel, visual explainers.
- Questions from people without write access, from forks, or from bots.
- A numeric risk or effort score.
- `REVIEW.md` or another repository review policy (then a proposal; repository settings and memory
  now cover that ground, unconfirmed).

## Status unclear (owner to confirm)

- **Language of the risk map.** The design's default was the language of the question for `ask`,
  with the risk map staying English. The ask half is kept; whether the model-written fact sentences
  of the risk map should stay English is unrecorded (the engine's own strings are English).
- **Ask in a real workflow.** When ask shipped (stack `feat/ask-core`,
  `feat/ask-line-comments-and-askers`, `feat/local-ask`) it had not yet run in a real workflow or
  against a real provider. Nothing in the code or docs records that it has since.
- **Calibration and the Martian run** (issue #170): both above are unrecorded; confirm whether they
  are still owed before the map's level is relied on.
