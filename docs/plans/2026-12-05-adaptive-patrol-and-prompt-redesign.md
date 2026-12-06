# Plan: prompt efficiency and adaptive patrol with Claude subagents

Status: five-plan suite audited at `8b3da39d` in
[PR #401](https://github.com/niway-dev/wachiman/pull/401). Historical benchmark baseline:
`0f4e6cd`, after the [context graph change](https://github.com/niway-dev/wachiman/pull/396).
Since then, `main` landed Plan 1 as `65856895` ([PR #408](https://github.com/niway-dev/wachiman/pull/408)),
`patrol-v2`'s checked hunk ledger and separate verifier non-refutation rules
([PR #411](https://github.com/niway-dev/wachiman/pull/411)), and context-graph improvements
([PR #404](https://github.com/niway-dev/wachiman/pull/404),
[PR #405](https://github.com/niway-dev/wachiman/pull/405)). PR 3 (Arm D, `WACHIMAN_EXP_PROMPT=v2`)
is implemented in [PR #412](https://github.com/niway-dev/wachiman/pull/412). Plan 1's $0 mock
measurements and one live one-PR A/B probe (2026-12-06) are recorded in
[Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md#live-gate): one run per arm cannot
establish a saving or a regression, and the removable system-prompt text is only ~693 tokens.

Each review experiment is opt-in and off by default. The
[review modes ADR](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
keeps released Patrol as the default and Detective as the blind K9 mode. The
[K9 admission ADR](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
governs changes to Detective and informs the Adaptive Patrol experiment. The
[context graph ADR](../adr/0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md)
has its own gate.

## Plan suite

| Document | Scope | Order |
| --- | --- | --- |
| [Cost backlog](2026-12-05-cost-optimization-issues.md) | Five cost issues, measured shares and conditional savings. | Reference across PRs |
| [Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md) | Static Claude instructions, shared batch layout and mock isolation. | **PR 1** |
| [Plan 2](2026-12-05-plan-2-multi-provider-native-adapters.md) | Experimental Codex instructions and command limit, then Gemini API. | **PR 2a / 2b** |
| [Plan 3](2026-12-05-plan-3-lean-prompt-and-adaptive-patrol.md) | Lean prompt, engine and native Adaptive Patrol, verifier and promotion. | **PR 3 / 4a / 4b / 5** |

## In one minute

On the `agent-orchestrator` comparison
([#327](https://github.com/niway-dev/wachiman/pull/327),
[why CodeRabbit found more](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md)),
CodeRabbit raised 55 real defects against Wachiman's 26 across 24 review events (34 accepted fixes
vs 8 caught + 1 partial in the first pass). Subsequent experiments established that `detective`
(patrol + 3 blind K9 calls per batch) narrows the recall gap (5/8 vs 2/8 on `fresh4`; 2/6 vs 0/6 on
`t3code` escaped bugs), but at 2.6x to 4x the cost ($0.98–$1.45/PR vs $0.37–$0.38/PR) and with high
minor-finding volume.

At the `0f4e6cd` baseline, the adapter sent scratch locations before the user prompt, and Patrol and
K9 rendered different framing. Measured cache writes reached 51k–81k tokens for Patrol and 169k–268k
for Detective. The trials did not isolate the default prompt, tool results, cwd or the effect of a
cold parallel launch. The review prompt also asks one call to read complete files, hunt bugs,
answer threads and produce report data under 1,731–2,689 words of prose. In the 24-event comparison,
38 of Wachiman's 64 findings concerned tests or documentation. In some misses the model described
the relevant path in a closed contract without reporting the defect.

---

## 1. Audit of the current engine (at `0f4e6cd`)

### 1.1 Adapter & prompt-cache audit (`src/providers/claude-code.ts`, `src/providers/locate.ts`)

Measured token usage from
[`2026-12-03-detective-vs-patrol`](https://github.com/niway-dev/wachiman-benchmarks/tree/main/2026-12-03-detective-vs-patrol)
(6 `t3code` escaped-bug PRs, Sonnet 5.5, effort `high`):

| Mode | Calls / PR | Turns / PR | `cacheWrite` tokens | `cacheRead` tokens | `output` tokens | Est. cost / PR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `patrol` | 1 | 11–30 | 51,571–81,067 | 275,788–1,283,751 | 12,080–24,474 | $0.30–$0.51 |
| `detective` | 4 | 25–101 | 168,751–267,703 | 521,673–2,629,584 | 26,190–44,211 | $0.80–$1.29 |

Observed in code and the loopback audit:

1. The adapter passes no custom system prompt and creates a fresh cwd for each call. Claude
   2.1.304/2.1.332 captured a shorter system block with the override while keeping structured
   output, and the first hardened requests did not display the process cwd in their system/user
   text. Measured on `claude` 2.1.336, the default system prompt is ~1,093 tokens and the static
   one is ~400, so the reduction is ~693 tokens. The original 12k–18k estimate is refuted.
2. `locatePrompt` starts the user prompt with head and scratch locations. Patrol and the K9
   builders diverge even with the graph enabled. `reviewBatch` starts the calls in parallel.
3. Actual Claude cache entries end at content-block boundaries. An identical substring inside a
   variable block is insufficient. Different tool schemas can also change everything that follows.
   See the [cache acceptance test in Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md#acceptance-before-spending-quota).

### 1.2 Prompt audit (`src/engine.ts`, `src/lenses.ts`, `src/evidence.ts`)

Rendered baseline sizes on `0f4e6cd` (excluding diff and repo instructions):

- `test/fixtures/batch-prompt-graph-off-minimal.txt`: **152 lines / 1,731 words / 9,928 bytes** (~2.5k tokens).
- `test/fixtures/batch-prompt-graph-off-full.txt`: **229 lines / 2,689 words / 15,359 bytes** (~3.9k tokens).
- `test/fixtures/k9-prompt-graph-off.txt`: **61 lines / 526 words / 2,991 bytes** (~0.75k tokens).

Five structural defects in `buildBatchPrompt` (`src/engine.ts:6156`), `SCHEMA` (`src/engine.ts:1693`),
`RULES` (`src/engine.ts:1774`), and `FLOW_QUESTIONS` (`src/engine.ts:1833`):

1. **Report fields may compete with defect search.** Requesting `contracts[]` (10-field objects),
   `risk_facts[]` (8 kinds), `judgement[]` (3 kinds), `files_reviewed[]`, `files_skipped[]`,
   `thread_replies[]`, and `summary` in the same pass turns the reviewer into a summarizer. On
   `9076-r3` and similar misses, the model read the decisive lines, documented them in a closed
   `contracts` entry, and left the failure window unreported.
2. **Explicit invitation to minor volume.** `buildBatchPrompt` states: *"Review every file of this
   part, including tests, stylesheets, documentation and messages: a test that asserts the wrong thing
   or a doc that says something false is a finding."* Combined with `consider` and `info` severities,
   38/64 findings concerned docs or tests in the `agent-orchestrator` benchmark. Reordering
   priorities inside the same prompt did not fix this
   ([2026-12-02-priority-order-in-patrol.md](../research/2026-12-02-priority-order-in-patrol.md):
   minor findings rose from 20 to 30 while important catches stayed flat).
3. **Forced full-file reads exhaust turns and budget.** *"Before you report a finding on a file, read
   that file in full... never shorten your reading to save effort"* forces 1,500–2,700-line reads
   (e.g., `ChatComposer.tsx`, `useConversation.ts`, `workspace.go`), saturating context and hitting
   `batch_budget_usd` ($0.75) before opening callees or sibling files where the real bug lives.
4. **Prose redundancy and contradictions in `RULES`:**
   - File list rendered twice when `part.total === 1`.
   - `contracts` format explained in `FLOW_QUESTIONS`, `renderDataPathQuestions`, and `--json-schema`.
   - `EVIDENCE_PARAGRAPH` repeats `FLOW_QUESTIONS` item 2.
   - Contradictory `question` severity (*"takes the severity of its worst plausible answer"*) vs
     `blocker` requirement (*"name the input, state or trust boundary that fails"*) vs `Evidence`
     downgrade rule.
   - Standalone line *"Report only code that contradicts an accepted decision record."*
     (`src/engine.ts:1811`) reads as restricting all findings to ADR violations.
5. **Coverage mismatch against PR #327's six gap kinds:**
   - **Kind 1 (fact outside changed hunks, 20/47 misses):** `src/evidence.ts` searched sibling callers
     and truncated 89%–98% of bytes in 23/24 runs. `context-graph` (`0f4e6cd`) now supplies callee
     bodies and receiver lock tables, but is still off by default and unmeasured.
   - **Kinds 2–6 (interleavings, crash/partial failure, external API rules, UI control vs handler,
     part-whole invariants):** Patrol only has 5 narrow regex-gated questions (`src/questions/`), and
     Detective runs 3 fixed blind calls on qualifying code batches regardless of whether the PR touches those
     surfaces (and still under-covers Kind 6 invariants).

### 1.3 Settled levers — do not rerun

Already measured and rejected (must not be re-tested unless the execution mechanism changes):

- Smaller batches (`WACHIMAN_BATCH_LINES=150`).
- Switching patrol or detective to Opus 5.5, or raising reasoning effort to `xhigh`.
- Priority ordering inside the existing monolithic patrol prompt (`2026-12-02-priority-order-in-patrol.md`).
- Merging all 3 K9 lenses into one call, or running K9 lenses on Haiku 5.5 or effort `medium`.
- Expanding K9 from 3 to 5 blind lenses (lens v2).
- Consumer-direction lookups (who calls changed definitions) as optional prompt context.
- Shared-state inventory pre-pass (`exp/state-pass`).

Measured 2026-12-06 and not a lever on its own:

- Static `--system-prompt` (Plan 1). It removes ~693 tokens (~$0.0017/call). A live one-PR A/B
  ran +36.6% higher in cost in one run; one run per arm cannot establish a saving or a regression.
  It keeps structured output and is not a standalone cost lever.
- The Claude cache boundary is one `text` block for the shared prefix and suffix. Cross-call
  diff-prefix reuse is not established.
- Under an attribution estimate (not per-block billing telemetry), ~75–80% of `cacheWrite` comes
  from files opened by `Read` over 21–24 turns. The primary cost levers are therefore targeted reads
  and fewer turns (PR 3 Arm D, PR 4a), not the system prompt.

Levers with **measured positive signal** to build on:

- Narrow single-question specialists (`detective`: 5/8 vs 2/8 on `fresh4`; 2/6 vs 0/6 on `t3code`).
- Lead/Architect dispatching up to 3 falsifiable specialist questions (offline 2026-12-05: +3/13 new
  escaped bugs, 0 likely-wrong alarms, $0.79/review).
- Callee-direction AST/LSP `context-graph` (`0f4e6cd`, pending benchmark gate).

---

## 2. Target architecture

- **Layer 1.** Static Claude system instructions and one shared batch prefix with the diff
  before per-call paths and tasks. Qualify the schema and tool surface against a real CLI mock.
  Treat reuse of those bytes on the provider side as a separate measurement.
- **Layer 2.** Lean Patrol uses the annotated diff, context graph and targeted reads to check
  a concrete failure. Retain the output and coverage fields that feed the report, risk,
  Confidence and a subsequent `ask`.
- **Layer 3.** Adaptive Patrol starts with a deterministic docs pre-gate and a tool-less Lead in
  the engine arm. The engine owns selection, reservations and a maximum of three specialists
  per PR. Qualify a native implementation only where equivalent count, accounting and isolation
  can be enforced. Keep the engine and native arm labels distinct.

## 3. Execution sequence

Dispatch one implementation agent at a time. Each handoff names its commit, changed behavior,
zero-cost checks and remaining paid gate. Use the current target base for implementation and
preserve the historical benchmark SHA for reproducibility. Keep the rollout and approval gates
from the [opt-in ADR](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
and the [review budget ADR](../adr/0062-a-review-the-run-cannot-pay-for-in-full-is-skipped-and-the-operator-approves-a-budget-for-one-head.md).

| PR | Branch or status | Scope | Exit evidence |
| --- | --- | --- | --- |
| 1 | [Merged in #408](https://github.com/niway-dev/wachiman/pull/408) | Repair the harness, then implement and dump the split request for local Claude behind `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1`. | Legacy golden tests, structured output and isolation, actual request blocks. The live cache probe has a separate spending gate. |
| 2a | `exp/codex-static-instructions` *(independent of Claude Arm D)* | Static instructions and bounded observed-command loop for local Codex. | Strict config, partial JSONL, stop reasons, process tree and cost. Native delegation stays off. |
| 2b | `exp/gemini-api-provider` *(independent of Claude Arm D)* | Explicit opt-in local Gemini API route. | Mock API contract and bounded read-tool isolation. CLI and Vertex qualification are separate from initial enablement. |
| 3 | [PR #412](https://github.com/niway-dev/wachiman/pull/412) (`exp/lean-adversarial-patrol-v2`) | Arm D behind operator-env `WACHIMAN_EXP_PROMPT=v2` (explicit experimental exception to ADR 0064 while measured). Preserves `patrol-v2` hunk ledger and separate verifier rules landed in [#411](https://github.com/niway-dev/wachiman/pull/411). | Flag-off golden tests, untrusted diff boundary, and preserved report, ask, coverage, hunk-ledger and Confidence fields. |
| 4a | `exp/adaptive-patrol-engine` | Arm E behind `WACHIMAN_EXP_ADAPTIVE_PATROL=engine`. | Deterministic zero-specialist gate, tool-less Lead, PR-wide cap, budget and failure fixtures. |
| 4b | `exp/adaptive-patrol-native` | Arm F behind `WACHIMAN_EXP_ADAPTIVE_PATROL=native`, Claude first. | Actual child isolation and enforceable total count and reservation. Keep providers without this evidence disabled. |
| 5 | `exp/adaptive-patrol-evidence` | Verifier replay, held-out results and promotion decision. | Evidence and approvals below. If promotion passes, document rollback and update the governing ADRs before changing defaults. |

Note: Plan 2 (PR 2a / 2b, Codex and Gemini adapters) is an independent track and does not block the
Claude Arm D (`PR 3`) or Adaptive Patrol (`PR 4a / 4b`) experiments.

## 4. Benchmark and promotion

Run unit, golden, fake-provider and real-CLI mock tests first for $0. Before every stage
that uses provider quota, submit the maximum planned calls, model, repetitions and priced cap
for owner approval. Start with the one-change cache probe and a one-batch docs control after
the relevant implementations exist. Screen on `fresh4` with one run per candidate, then
three runs only for candidates at or above 4/8 important defects. Promote no candidate from the
screen alone. Pin `WACHIMAN_DIR`, provider, model, effort, prompt revision, graph and LSP mode,
and execution environment. Keep Sonnet 5.5 at high effort for the primary comparisons.

**Matched-base isolation rule.** Because `main` has already moved past `0f4e6cd` (Plan 1 in #408,
`patrol-v2` and verifier non-refutation rules in #411, and context-graph changes in #404/#405),
never compare Arm D on a newer SHA against a historical `0f4e6cd` control to measure the prompt
effect. Pin every causal A/B (including Arm D) to **one engine SHA** with identical provider, model,
effort, review mode, `WACHIMAN_CONTEXT_GRAPH`, `WACHIMAN_CONTEXT_LSP` and
`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT`, toggling only the flag under test (`WACHIMAN_EXP_PROMPT` alone
for Arm D). Keep the historical `0f4e6cd` arms strictly for separate cross-version reference.

| Arm | Configuration | Purpose |
| --- | --- | --- |
| A *(historical)* | Historical Patrol at `0f4e6cd`, graph off. | Cross-version reference baseline. |
| B *(historical)* | Patrol at `0f4e6cd`, graph on. | Cross-version graph reference. |
| Control *(matched-base)* | Pinned current engine SHA (with PR #412), `WACHIMAN_EXP_PROMPT` unset, fixed mode/graph/LSP/static settings. | Matched-base control for Plan 1 and Arm D. |
| Split *(matched-base)* | `Control (matched-base)` toggling `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1` alone. | Isolate Plan 1 split layout at the same SHA. |
| D *(matched-base)* | `Control (matched-base)` toggling `WACHIMAN_EXP_PROMPT=v2` alone (run separately with graph off or graph on, holding graph identical in both arms). | Isolate lean prompt and targeted reading without confounding graph or engine changes. |
| C | Matched-base Patrol repeated and merged at comparable extra spend. | Test whether the same budget buys more from repeats. |
| C notes | Matched-base Patrol plus a second pass that turns its notes into findings at comparable spend. | Compare another use of the same budget. |
| Detective | Matched-base Patrol plus the currently released blind K9 units on qualifying batches. | Compare against the existing deeper mode. |
| E | D plus engine-controlled Lead and bounded specialists at the same SHA. | Measure adaptive dispatch, coverage and spend. |
| F | Qualified native Claude arm with the same rubric and effective limits at the same SHA. | Compare native synthesis, isolation and spend. |

### Plan 1 in the comparison

[Plan 1 merged into main](https://github.com/niway-dev/wachiman/pull/408) as
[`65856895`](https://github.com/niway-dev/wachiman/commit/65856895). When
`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` is unset or `0`, Wachiman uses the same review prompt
bytes, Claude CLI arguments and prompt dump format for the same inputs. The flag is read
from the operator environment. Setting it to `1` or `true` enables the experiment only
for local Claude Code reviews in Patrol and Detective. GitHub Actions and `patrol-v2`
keep their existing request paths.

Keep the flag off for baseline reruns and record the engine SHA and flags for each run.
Use the explicit opt-in for the Plan 1 comparison arm. The loopback probe confirmed
structured output and isolation. Claude Code sent the shared prefix and variable suffix
in a single user block with no cache marker at their boundary. The one-PR live probe (2026-12-06,
[Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md#live-gate)) found the split arm
+36.6% in cost on one run, with more turns and more cacheRead. Cross-call cache hits and live
review quality on the `fresh4` set remain unmeasured.

### Frozen cases and scoring

Use `fresh4` and the tuning examples from the
[gap analysis](https://github.com/niway-dev/wachiman/pull/327) for screening. For held-out
confirmation, freeze prompts before scoring and keep a ledger of cases seen during design,
including `9076` and the named escaped-bug examples. Cases whose failure paths informed the
design stay in tuning. Requalify unexposed cases from the prior splits or obtain fresh ones
before claiming held-out results. Include clean controls with one-batch docs, multi-batch docs
and superficially small code changes. Keep the labels blind and ask for a second human judgment
on disputed outcomes. Score coverage, important defects, false positives and minor volume
separately. Record a repeatable catch when it appears in at least two of three runs.

### Promotion gates

- Three or more runs per arm and held-out case. The candidate must add important captures
  on at least two distinct cases and preserve the repeatable important catches of A. Compare
  with Detective and the best of the matched-spend controls, with the differences in actual
  spend reported. Report the `fresh4` target of 5/8 as screening evidence.
- For a change to the K9 lineup, enforce the admission ADR's mean Detective increment of at
  most $1.20 and at most $10 per extra defect across the repeated runs, plus its one-unit-at-a-time
  removal rule. Those figures do not authorize spend. Adaptive targets remain at most 1.5× A
  on complex PRs and 0.8× A on clean/docs cases, with mean latency at most A.
- Confirm zero specialists on cases admitted by the pre-gate, no material precision
  regression, fewer low-value findings, complete accounting, and the isolation gate for each
  provider that ran. Report arm unavailability and incomplete runs.
- The graph must pass its own
  [design gate](../specs/2026-12-05-context-graph-design.md#gate).
  Changing released Patrol or introducing a new default requires an owner decision and an
  updated review modes ADR. Remove experimental switches only after promotion and rollback are
  documented. Keep verifier model selection opt-in until its frozen-findings replay passes.

## 5. Audit record

The audit changed no code. The focused provider, estimate, lens, prompt-dump and verifier suite
passed 165 tests. The existing opt-in isolation suite passed five and failed two before harness
correction. The Plan 1 mock confirmed structured output on the pinned Claude version and current
local versions. Plan 2 records which Codex and Gemini controls were observed and what child behavior
still requires evidence. The cost backlog distinguishes measured token totals from projections.
