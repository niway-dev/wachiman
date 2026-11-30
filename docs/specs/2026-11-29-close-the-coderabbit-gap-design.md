# Close the gap with CodeRabbit on agent-orchestrator, one cause at a time

- **Status:** draft (2026-11-29). Tracker: [NIW2-924](https://linear.app/niway/issue/NIW2-924/wachiman-close-the-gap-with-coderabbit-on-agent-orchestrator-measured). Nothing in this spec is implemented; it is the starting point of the design conversation.
- **ADRs:** none yet.

## Summary (one minute)

On 24 CodeRabbit review events of OrchestratorInc/agent-orchestrator (React + Go), CodeRabbit raised
about twice the real defects Wachiman did, and v1.4.0, v1.9.0 and v1.17.0 are level, so the gap is old,
not a regression ([analysis](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md)).
The 47 defects only CodeRabbit raised fall into four patterns. This spec freezes those events and their
judged defects as a regression set, scores every next version on it with several runs, and tests one
cause per experiment: a larger context pack, repository memory, a timing check, and less style noise.
A change ships only if it moves its own pattern without losing serious bugs on Martian and kaipu.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| agent-orchestrator data | Four run sets, one run per version, each judged in its own pass | A frozen answer key of every judged real defect, each tagged with its pattern |
| Comparing a new version | Re-judge everything by hand | Score a version's runs against the key; a judge rules only on findings not already matched |
| Runs per version | 1 (one run is a sample: 9 defects in all three versions, 45 in their union) | 3, reported as median and union |
| Context pack | `evidence.json` capped at 16 KB, 6 KB inlined; truncated in 23 of 24 runs | Tested larger, behind an option, before any default changes |
| Repository memory | None for agent-orchestrator | Tested with a short memory written before the PRs it is scored on |
| Style findings | 47% to 63% of Wachiman's findings | Measured per experiment; a cut is its own experiment |

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | Freeze the 24 events and the judged defects as a regression set in wachiman-benchmarks | The next version needs a fixed target; without one each comparison is a new judging pass | — |
| 2 | Score recall per pattern, not only in total | Each experiment targets one pattern; a total hides which one moved | — |
| 3 | Three runs per version and per experiment | One run is a sample; the three versions agree on only 9 defects | — |
| 4 | One cause per experiment, behind an option, in the order of the patterns' size | A combined change cannot say which cause mattered | — |
| 5 | A change becomes a default only if Martian High/Critical recall and kaipu Medium+ known bugs do not drop | This set rewards volume of small defects; the other two guard the serious ones | — |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | The regression set: answer key, pattern tags, scorer, baseline of v1.22.x | AC1, AC2, AC3 | 🟢 Low | — |
| 2 | Experiment A, context pack (pattern 1) | AC4 | 🟡 Medium | 1 |
| 3 | Experiment B, repository memory (patterns 1 and 4) | AC5 | 🟡 Medium | 1 |
| 4 | Experiment C, timing check (pattern 2) | AC6 | 🟡 Medium | 1 |
| 5 | Experiment D, style noise | AC7 | 🟡 Medium | 1 |
| 6 | Second judge on the 4 doubtful pairs | AC8 | 🟢 Low | 1 |

## Open questions

1. **What the key holds.** Only the defects the judged pass found (CodeRabbit's real ones plus Wachiman's
   real ones), or also new real defects a later run finds, judged once and appended? Default: frozen key
   per date, new defects listed apart as "real, not in key", so totals stay comparable across versions.
2. **Which judge.** The same blind brief and model as the 2026-11-26 pass, or a cheaper one checked against
   it on a sample? Default: the same brief and model.
3. **Budget.** One run over the 24 events is about $8.50 on Sonnet 5.5 high (API-price estimate). The
   criteria need 18 runs: 3 for the baseline (AC3), 6 for experiment A at 2x and 4x (AC4), and 3 each for
   B, C and D (the baseline serves as their "without"). That is about $150 plus judging. Default: run the
   baseline and experiment A first (9 runs, about $77), and decide the rest on A's result.
4. **How large a context pack.** The cap that would have kept the decisive files in is unknown, because the
   run records do not list which files the model read. Default: log the files the pack kept and cut, then
   try 2x and 4x.
5. **Memory leakage.** A memory written today knows the answers. Default: write it only from PRs merged
   before the earliest scored event, and score only later events.
6. **Timing check shape.** A prompt question, a separate pass, or a flow question? Default: decide after A
   and B, because a separate pass costs turns on every review.
7. **Go.** A Go-only set is a separate piece of work. Default: out of scope here; count Go and TypeScript
   recall apart on this set.

## Out of scope

- Changing a published figure or the website before an experiment is scored.
- Matching CodeRabbit's volume of low-severity comments as a goal in itself.
- A Go-only benchmark set.
- Learning memory automatically from review replies.

## Failures this must protect against

- A larger context pack raises cost or turns per batch past the budget gate, and the review is skipped.
- More findings that are mostly style or false, which raises the count and lowers the share of real ones.
- A memory that leaks the answer of a scored event, so the recall gain is not real.
- The judge matching a reworded Wachiman finding to the wrong defect, or failing to match the same one.
- A gain on this set that costs High/Critical recall on Martian or Medium+ known bugs on kaipu.
- Run-to-run spread read as an improvement.

## Acceptance criteria

- [ ] **AC1** wachiman-benchmarks holds the answer key for the 24 events: one row per distinct real defect, with event, severity, every pattern it fits (1 to 4, or none for shared and Wachiman-only defects), language and the source comment.
- [ ] **AC2** One command scores a directory of Wachiman runs against the key and prints recall total, per pattern, per severity and per language, plus the findings it could not match.
- [ ] **AC3** v1.22.x has three scored runs on the set, recorded in `agent-orchestrator/history.md`, as the baseline for every experiment.
- [ ] **AC4** Experiment A reports pattern 1 recall, cost and turns for 2x and 4x context against the baseline, with three runs each.
- [ ] **AC5** Experiment B reports recall on events after the memory's cut-off date, with and without the memory, with three runs each.
- [ ] **AC6** Experiment C reports pattern 2 recall and cost per review against the baseline.
- [ ] **AC7** Experiment D reports the share of style findings and total real recall against the baseline.
- [ ] **AC8** A second judge has ruled on the 4 doubtful pairs, and the key records the ruling.

---

## Detail

### Where the numbers come from

- The gap, the four patterns and their counts: [why CodeRabbit found more](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md), judged on 2026-11-26.
- The three-version table: [results](https://github.com/niway-dev/wachiman-benchmarks/blob/main/results.md#three-versions-against-coderabbit-on-agent-orchestrator-2026-11-26-24-review-events).
- The runs: [agent-orchestrator run history](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/history.md). Four run sets, all on 2026-11-26: v1.17.0 first runs (8 of 34 valid CodeRabbit cases), then v1.17.0, v1.4.0 and v1.9.0 on every event.
- The events: `agent-orchestrator/replays/events.tsv` in wachiman-benchmarks (24 rows, base and head of the range CodeRabbit reviewed).
- The CodeRabbit-only defects with their pattern: `agent-orchestrator/replays/judging-2026-11-26/coderabbit-only-why.tsv`.

### The four patterns and the experiment each one gets

The counts add up to 65, not 47: one defect can fit more than one pattern (for example, a fact outside
the changed lines that Wachiman also stated more weakly). The key in AC1 records every pattern a defect
fits, and per-pattern recall counts a defect once in each of them.

| Pattern | Count | Example | Cause (hypothesis) | Experiment |
| --- | --- | --- | --- | --- |
| 1. Decisive fact outside the changed lines | 20 | [#9148](https://github.com/OrchestratorInc/agent-orchestrator/pull/9148#discussion_r4709941353): a new list is not cleared on harness change; the cleanup is in a file the PR did not touch | The context pack (`EVIDENCE_CAPS` in `src/evidence.ts`: 16 KB file, 6 KB slice) was truncated in 23 of 24 runs | A |
| 2. Two async steps interleave | 16 | [#8764](https://github.com/OrchestratorInc/agent-orchestrator/pull/8764#discussion_r4642390054): expiry checked before a long wait, not after | No step follows the order of events on purpose | C |
| 3. Outside rule, or failure between two steps | 12 | [#9086](https://github.com/OrchestratorInc/agent-orchestrator/pull/9086#discussion_r4698550172): state deleted and saved before the provider call | Platform knowledge and crash windows are not asked about | none yet |
| 4. Same function, weaker statement | 17 | [#9086](https://github.com/OrchestratorInc/agent-orchestrator/pull/9086#discussion_r4698550180): CodeRabbit saw a stopped device; Wachiman saw only that it was slow | Attention goes to tests and wording (38 of 64 findings) | B and D |

### Memory

3 of CodeRabbit's real, CodeRabbit-only defects say "Source: Learnings". Wachiman already reads team
memory from `.wachiman/memory/` (`src/engine.ts`, `src/cli.ts`), and agent-orchestrator had none, so
experiment B needs no engine change: it writes the memory file into the replay repository. The
[repository memory ADR](../adr/0056-repository-memory-lives-in-wachiman-memory-and-changes-only-through-one-draft-pull-request.md)
status line still says "Not implemented"; that line is stale and is not changed here.
