# Close the gap with CodeRabbit on agent-orchestrator, one missed defect at a time

- **Status:** draft (2026-11-29). Tracker: [NIW2-924](https://linear.app/niway/issue/NIW2-924/wachiman-close-the-gap-with-coderabbit-on-agent-orchestrator-measured). Four engine units are built on their own branches and pull requests; none is a default until the scoring in AC3 says so.
- **ADRs:** none yet.

## Summary (one minute)

On 24 CodeRabbit review events of OrchestratorInc/agent-orchestrator (React + Go), CodeRabbit raised
about twice the real defects Wachiman did, and v1.4.0, v1.9.0 and v1.17.0 are level, so the gap is old,
not a regression ([analysis](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md)).
Instead of large experiments, this spec takes the 47 defects only CodeRabbit raised one by one, finds
why Wachiman missed each, and fixes the causes that repeat. Root-cause analysis of 37 of them (10 held
out) found that the code was nearly always reachable: no question made the model reason about that
class of defect, the evidence pack on Go code is filled with `Lock`, `Unlock` and `Fatalf`, and three
times the model wrote the defect into a closed contract and filed nothing. Four units fix those causes.
Each is scored against the 47 with three runs, the held-out 10 included, before it becomes a default.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| How a missed defect is studied | A pattern count over all 47 | One row per defect: where the decisive fact was, what Wachiman said nearby, the cause, the unit that targets it |
| Evidence pack on Go | Ranks member calls first, stop lists are JS-centric, receiver methods missed, call sites in path order | Go stop list, receiver methods, ranking by usefulness and rarity, call sites by locality |
| Two-calls-in-flight question | Fires only on ts/js/py lines with `await` | Fires on Go lines too (goroutines, locks, `*Locked` helpers) |
| Closed contract that names a loss | Dismissed as "brief" or "narrow window" | Filed as a low-confidence question when no finding covers it |
| Questions for diff shapes | Five data-path questions | Plus guard symmetry, reset on key change, wait-guard liveness, crash window |
| Runs per version | 1 | 3, reported as median and union |

## Decisions

| # | Decision | Options considered | Chosen, and why | Assumed? | ADR |
| --- | --- | --- | --- | --- | --- |
| 1 | How to study the gap | Four large experiments (context, memory, timing, noise); one defect at a time | One defect at a time: each case names its cause, and re-running one event costs about $0.35, not $8.50 | No, the owner chose it | — |
| 2 | Guard against learning the answers | Use all 47; hold out a random 10 | Hold out 10 (seed 20261129), never read during analysis, scored apart | Yes | — |
| 3 | Shape of the fixes | One combined change; one branch per cause | One branch per cause, each its own pull request off `main`, so each can be kept or dropped alone | Yes | — |
| 4 | Runs per version | 1; 3 | 3, because one run is a sample: the three earlier versions agree on only 9 defects | Yes | — |
| 5 | When a unit becomes a default | When it merges; when it is scored | The units merge as code paths; a later release note claims a gain only after the scoring in AC3, and only if Martian High/Critical and kaipu Medium+ do not drop | Yes | — |
| 6 | Pull requests stacked on this design | Stacked with `gh stack`; independent off `main` | Independent: the four units do not touch the same lines and the spec changes no code | Yes | — |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Per-defect root-cause table and holdout | AC1 | 🟢 Low | — |
| 2 | Evidence pack ranking for Go | AC2 | 🟡 Medium | 1 |
| 3 | Two-calls-in-flight question on Go | AC2 | 🔴 High | 1 |
| 4 | Contract lapses become findings | AC2 | 🟡 Medium | 1 |
| 5 | Four diff-shape questions | AC2 | 🟡 Medium | 1 |
| 6 | Baseline and integrated scoring, three runs each | AC3, AC4 | 🟢 Low | 2 to 5 |

## Open questions

1. **Judge.** The same blind brief and model as the 2026-11-26 pass. A reworded Wachiman finding may be
   matched to the wrong defect; the judge records its match and its reason, so a wrong match can be read.
2. **Noise.** New questions can raise style or false findings. The scoring counts them per run.
3. **Go knowledge.** One case (9095-r2-i05) needs knowledge outside the repository and is not fixable by
   the engine.
4. **The evidence pack barely reaches the prompt, on TypeScript too.** Measured on 2026-11-29 with the
   engine's own functions on a small demo project: all 12 batches came out `truncated`, and the slice in
   the prompt held 2% to 11% of the call-site evidence found. In one batch 29 of 41 symbols were never
   searched, the pricing function among them. Layer 2 ranks symbols for Go only and leaves the caps of 12
   symbols, 2 call sites per symbol in the prompt and 6 KB in place. Whether layer 2 widens to every
   language and to how the prompt budget is spent is not decided. Numbers and limits:
   [what the reviewer lacks](../research/2026-11-29-what-the-reviewer-lacks.md#the-evidence-pack-what-the-engine-collects-and-what-reaches-the-prompt).
5. **Capabilities the four units do not add.** A classification of 108 misses across five benchmark sets
   puts 41 under "the decisive code was never opened" and 21 under "opened and accepted". Three earlier
   prompt-only experiments did not move those two groups. Three capabilities are proposed and none is
   decided: a reference map computed by the engine with the sites handed over as obligations (needs the
   owner's yes, by name, to vendored tree-sitter), execution in local mode so a suspicion is proven, and
   a repository memory kind "invariant" mined from past fixes. They are tried one at a time, each with its
   own experiment, after this spec's scoring. The living record is
   [what the reviewer lacks](../research/2026-11-29-what-the-reviewer-lacks.md).

## Out of scope

- Changing a published figure or the website before the scoring is done.
- Matching CodeRabbit's volume of low-severity comments as a goal in itself.
- A Go-only benchmark set.
- A question that needs the removed lines (replaced predicate), filter asymmetry, and type-assertion
  call sites: follow-up issues.

## Failures this must protect against

- New questions that raise the count with style or false findings.
- A gain on the analyzed 37 that does not appear on the held-out 10, which would mean the fixes learned
  the answers.
- A gain on this set that costs High/Critical recall on Martian or Medium+ known bugs on kaipu.
- Run-to-run spread read as an improvement.

## Acceptance criteria

- [ ] **AC1** A per-defect table lists every analyzed CodeRabbit-only defect with the cause and the unit that targets it; the 10 held-out defects are listed and were not analyzed.
- [ ] **AC2** Each unit has its own pull request with tests, offline evidence on the targeted events, and no new noise on Wachiman's own pull requests.
- [ ] **AC3** v1.20.1 (one run), v1.22.2 (three runs) and the integrated branch (three runs) are judged against the CodeRabbit-only and shared defects, reported per pattern, severity, language and holdout, with noise and cost, in `agent-orchestrator/history.md`.
- [ ] **AC4** The report says, for each unit, whether its targeted defects moved, and which defects are still missed and why.

---

## Detail

### Where the numbers come from

- The gap, the four patterns and their counts: [why CodeRabbit found more](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md), judged on 2026-11-26.
- The three-version table: [results](https://github.com/niway-dev/wachiman-benchmarks/blob/main/results.md#three-versions-against-coderabbit-on-agent-orchestrator-2026-11-26-24-review-events).
- The runs: [agent-orchestrator run history](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/history.md). Four run sets, all on 2026-11-26: v1.17.0 first runs (8 of 34 valid CodeRabbit cases), then v1.17.0, v1.4.0 and v1.9.0 on every event.
- The events: `agent-orchestrator/replays/events.tsv` in wachiman-benchmarks (24 rows, base and head of the range CodeRabbit reviewed).
- The CodeRabbit-only defects with their pattern: `agent-orchestrator/replays/judging-2026-11-26/coderabbit-only-why.tsv`.

### The four patterns and the unit that targets each

The counts add up to 65, not 47: one defect can fit more than one pattern.

| Pattern | Count | Example | Cause found | Unit |
| --- | --- | --- | --- | --- |
| 1. Decisive fact outside the changed lines | 20 | [#9148](https://github.com/OrchestratorInc/agent-orchestrator/pull/9148#discussion_r4709941353): a new list is not cleared on harness change; the cleanup is in a file the PR did not touch | On Go the evidence pack is filled with lock and test helpers; call sites are picked in path order and only two are inlined | Evidence pack ranking |
| 2. Two async steps interleave | 16 | [#8764](https://github.com/OrchestratorInc/agent-orchestrator/pull/8764#discussion_r4642390054): expiry checked before a long wait, not after | The two-calls-in-flight question matched only ts/js/py with `await`, so it never fired on Go | Two-calls question on Go, wait-guard liveness |
| 3. Outside rule, or failure between two steps | 12 | [#9086](https://github.com/OrchestratorInc/agent-orchestrator/pull/9086#discussion_r4698550172): state deleted and saved before the provider call | No question asks what happens if the process stops between two writes | Crash-window question |
| 4. Same function, weaker statement | 17 | [#9086](https://github.com/OrchestratorInc/agent-orchestrator/pull/9086#discussion_r4698550180): CodeRabbit saw a stopped device; Wachiman saw only that it was slow | The model wrote the loss into a closed contract and called it "brief" or "narrow" (3 verified) | Contract lapses, guard symmetry, reset on key change |

### The wider diagnosis

This spec covers one set. [What the reviewer lacks](../research/2026-11-29-what-the-reviewer-lacks.md) is the
living document for all five sets: the capability gaps, the evidence-pack measurement, the proposals that
are not units here, and a log updated after each experiment.

### What the root-cause analysis ruled out

- **Budget and turns.** The runs used 4 to 30 turns of a 40-turn limit, and every one ended in success.
- **Finding caps and dedupe.** No missed defect was raised and then dropped.
- **Judge artifacts.** Four cases (8764-r1-i06, 8764-r1-i03, 9036-r1-i02, 9055-r5-i06) were found by
  Wachiman in a reworded form the judge did not merge; they are not engine misses.

### Memory

3 of CodeRabbit's real, CodeRabbit-only defects say "Source: Learnings". Wachiman already reads team
memory from `.wachiman/memory/` (`src/engine.ts`, `src/cli.ts`). Memory is not one of the four units: the root-cause analysis gave every analyzed miss a cause in the
review itself (questions, evidence, contracts), so whether memory would add recall is not measured here. The
[repository memory ADR](../adr/0056-repository-memory-lives-in-wachiman-memory-and-changes-only-through-one-draft-pull-request.md)
status line still says "Not implemented"; that line is stale and is not changed here.
