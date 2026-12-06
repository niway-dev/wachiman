# Plan 3: Lean adversarial prompt, Adaptive Patrol, and Cost Issues 2–5

Status: ready for independent audit (Codex) before implementation.
Target PRs: **PR 3** (Arm D lean adversarial prompt), **PR 4a/4b** (Adaptive Patrol Option 2 engine
2-phase & Option 1 native adapter subagents), **PR 5** (Verifier Sonnet check + benchmark & gate).
Companion to
[2026-12-05-plan-1-provider-request-and-cache-prefix.md](2026-12-05-plan-1-provider-request-and-cache-prefix.md),
[2026-12-05-plan-2-multi-provider-native-adapters.md](2026-12-05-plan-2-multi-provider-native-adapters.md),
and
[2026-12-05-cost-optimization-issues.md](2026-12-05-cost-optimization-issues.md).

---

## 1. Goals (recall first, then cost)

1. **Recall:** Close the gap against CodeRabbit ([#327](https://github.com/niway-dev/wachiman/pull/327),
   6 gap kinds) — reach >= 5/8 important defects on `fresh4` and lift held-out `agent-orchestrator` +
   `t3code` escaped-bug recall above both `patrol` and equal-spend repeated `patrol` (ADR 0068).
2. **Cost (Issues 2–5):** Eliminate the remaining 50% of waste after Plan 1 (`cacheWrite`):
   - **Issue 2:** Cut inflated `output` tokens (33%–40% of spend) and turn counts (19–52+ turns) by
     removing bureaucratic JSON form-filling from bug hunting.
   - **Issue 3:** Replace forced full-file reads (`read that file in full`) with targeted reads
     anchored by `context-graph` (`0f4e6cd`).
   - **Issue 4:** Replace unconditional 4-call fan-out (`detective`) with adaptive 0..3 specialists
     (0 specialists on trivial/docs/clean PRs).
   - **Issue 5:** Benchmark Sonnet vs Opus for `src/verify.ts` (Opus verifier costs $0.16–$0.75/call).

---

## 2. Part A — Lean adversarial Patrol prompt (Arm D, `WACHIMAN_EXP_PROMPT=v2`)

Built on top of Plan 1 (`systemPrompt` + `sharedPrefix` + `taskSuffix`) and `WACHIMAN_CONTEXT_GRAPH=1`:

### 2.1 What gets removed or decoupled from the runtime bug-hunting pass

1. **Remove minor-noise invitation:** delete *"Review every file of this part, including tests,
   stylesheets, documentation and messages: a test that asserts the wrong thing or a doc that says
   something false is a finding"* from the runtime bug pass (caused 38/64 doc/test findings in
   `agent-orchestrator`). Keep wrong test assertions in scope only when they mask a runtime defect.
2. **Decouple bureaucratic output fields from the bug hunter:**
   - Do not ask the runtime bug pass to fill `contracts[]`, `risk_facts[]`, or `judgement[]` unless a
     caller explicitly enabled a downstream consumer (`WACHIMAN_CONFIDENCE` or risk-map consumers).
   - Schema stays 100% compatible (`contracts: []`, `risk_facts: []`, `judgement: []` valid).
   - Eliminates confirmation bias (rationalizing bugs inside closed `contracts`) and cuts `output`
     tokens directly.
3. **Replace `read that file in full` with graph-guided targeted reads:**
   - Instruct the model: *"Start from `<context-graph>` and the diff hunks. Read the enclosing
     function/block of each changed hunk, callee bodies absent from the graph, and other
     readers/writers of shared state using `Grep` and ranged `Read` (`offset`/`limit`). Before
     reporting a finding, actively search for a guard, validation, or caller that disproves it. Never
     read a large file top-to-bottom unless a premise remains open."*
   - Note: earlier `lean-patrol` E1/E2 lost minor bugs when tested *without* `context-graph` and
     *without* Plan 1's static system prompt; here `context-graph` already supplies the surrounding
     callee bodies and receiver lock tables for $0.
4. **Compress `RULES` (~65 lines -> ~18 lines) with zero contradictions:**
   - Keep `SEVERITY` (`blocker`/`fix`/`consider`/`info`), `TOPIC`, and `CONFIDENCE` enums intact.
   - Fix known contradictions (`2026-12-02-priority-order-in-patrol.md`):
     - Deduplicate file list when `part.total === 1`.
     - Remove duplicate contract prose already enforced by `--json-schema`.
     - Resolve `question` vs `blocker` rule: an unconfirmed premise is always `topic: "question"` at
       `consider` (or `fix` only if a concrete worst-case failure path is cited), never `blocker`
       without proof.
     - Clarify ADR rule: *"On ADRs, report only code that contradicts an accepted decision record."*
   - Add an explicit **reporting threshold**: report only if you can name (a) concrete input/state
     sequence with values, (b) observable wrong outcome (crash, data loss/corruption, stale/broken
     state, wrong host/target, security bypass, broken UI handler/focus), and (c) exact `path:line`
     citations read from code.

### 2.2 Compact 6-surface attack checklist (PR #327)

Included concisely (~120 words) in the task prompt (never referencing any specific repository):

1. **Outside the diff:** callee, store, config, root, or sibling registry/list whose contract
   contradicts the changed lines.
2. **Between two steps:** check-then-act, lock gap, concurrent same-key calls, late/stale response
   overwriting newer state.
3. **Crash & partial failure:** state deleted/persisted before an external action completes; partial
   failure treated as empty/stopped.
4. **External API/tool rules:** HTTP redirects (301), API character/size limits, stale cached refs,
   platform callback/lifecycle order.
5. **UI control vs handler:** enabled/visible control whose handler returns early, silent stub hiding
   an error a sibling throws, lost keyboard focus on dialog/menu close.
6. **Part-whole invariants:** independent truncation breaking totals, per-source cap starving later
   priority items, dedupe before canonical name resolution, incomplete route/cache key identity.

---

## 3. Part B — Adaptive Patrol with subagents (`WACHIMAN_EXP_ADAPTIVE_PATROL=engine|native`)

Two variants sharing the exact same Lead Triage rubric and Specialist falsification contract:

### 3.1 Lead Triage output schema (for `engine` mode / Option 2)

Phase 1 (Lead Triage, capped at **6 turns / $0.20** on Sonnet or strong tier):
- Receives `STATIC_REVIEW_SYSTEM_PROMPT` + `sharedPrefix` (warms the cache!) + triage `taskSuffix`.
- Returns:
  - `immediate_findings: Finding[]` — defects already 100% proven from the diff + context graph.
  - `danger: 0 | 1 | 2 | 3` — calibrated with explicit **0-escalation rule**: docs-only, pure rename,
    formatting, or self-contained changes with no external state/async/API/UI surface MUST output
    `danger <= 1` and `leads: []`.
  - `leads: InvestigationLead[]` (hard-capped in engine code to **0..3**):
    ```ts
    interface InvestigationLead {
      id: string;
      surface: "outside" | "between" | "crash" | "external-api" | "ui-handler" | "invariant";
      hypothesis: string;       // concrete failure scenario with values
      start_files: string[];    // exact files/paths to inspect first
      symbols: string[];        // exact functions/types/locks to trace
      falsify_question: string; // single yes/no falsifiable question
    }
    ```

### 3.2 Specialist execution (0..3 in parallel)

- **In `engine` mode (Option 2 — Arm E):**
  - If `leads.length === 0`: **stop immediately** (1 fast call, ~$0.12–$0.18 total!).
  - If `1..3` leads: engine launches `Promise.all` of 1..3 specialist calls sharing the **exact
    warmed `sharedPrefix`**, each capped at **10–12 turns / $0.25**, with a ~150-token `taskSuffix`
    asking it to prove or refute that single `InvestigationLead` with `path:line` evidence.
  - Each finding is stamped in `finding-sources.ts` with `adaptive:lead` or `adaptive:<surface>`.
- **In `native` mode (Option 1 — Arm F):**
  - Engine passes `subagents: SubagentSpec[]` (3 specialist profiles covering surfaces 1–6) and
    `maxSubagents: 3` on `ProviderRequest`.
  - Each provider adapter (`claude-code`, `codex`, `gemini`) runs a single lead session that spawns
    0..3 native subagents in parallel and synthesizes/deduplicates findings in-session before emitting
    `ReviewOutput`.

### 3.3 Budget accounting & `estimateReview` (`src/estimate.ts`)

- Ensure `batchBudgetUsd`, `budgetUsd`, and `autoBudgetUsd` account for Lead + worst-case `3`
  specialists in `estimateReview` (so the ADR 0062 budget gate never silently overspends), while actual
  spend is billed only for specialists actually launched (0 on clean PRs).
- If remaining room covers Lead only, skip specialists and log clearly (mirroring existing `skipK9`
  behavior in `src/engine.ts:3978`).

---

## 4. Part C — Cost Issue 5: Verifier model benchmark (`src/verify.ts`)

Currently `DEFAULT_VERIFIER_MODEL = "claude-opus-5-5"` (`src/config.ts:188`), costing `$0.16–$0.75`
per call. Before enabling verification in any adaptive mode:
- Replay saved findings from `fresh4` and `t3code` through `verify.ts` with `claude-opus-5-5` vs
  `claude-sonnet-5-5` (using the frozen-findings replay path) and measure:
  1. True positives wrongly refuted (must stay 0).
  2. False positives caught.
  3. Cost per verify call (expected ~50% drop on Sonnet).

---

## 5. Benchmark & promotion sequence (zero wasted subscription quota)

Run experiments strictly in this cheap-to-expensive funnel so any weak arm is killed early:

1. **Step 0 ($0):** Unit tests, golden prompt diffs, isolation tests (Claude/Codex/Gemini), and fake
   provider E2E tests.
2. **Step 1 (~$1):** Live 1-PR cache probe for Plan 1 (`cacheWrite` drop + Call 2 `cacheRead` hit) +
   1 clean/docs PR probe verifying `leads: []` (0 specialists).
3. **Step 2 (~$6–$10):** Screening on `fresh4` (4 PRs, 8 defects, 1 run first, then 3 runs only for
   arms that clear >= 4/8):
   - Compare **A (Patrol baseline)**, **B (Patrol + context-graph)**, **D (Plan 1 + Lean prompt)**,
     **E (Adaptive Engine 2-phase)**, **F (Adaptive Native Subagents)**.
4. **Step 3 (held-out confirmation, ADR 0068):** Only the top 1–2 surviving arms run 3x on the frozen
   held-out split (PR #327 held-out 5 PRs + 6 `t3code` escaped bugs + 3 clean control PRs) against
   Arm A and Arm C (equal-spend patrol x2), blind-scored.

---

## 6. Questions for the Codex audit before coding

1. Which downstream features in `src/engine.ts` (`wachiman ask`, risk map, PR confidence, history)
   read `contracts`, `risk_facts`, or `judgement` from `ReviewOutput`, and what is the cleanest guard
   so Arm D omits them only when no consumer needs them?
2. On the 2026-12-05 Architect experiment, the lead escalated on 26/26 buggy PRs; what concrete
   deterministic pre-gate (e.g., diff has only docs/tests/config, or < N code lines with no async/
   lock/API/UI tokens) should backstop the LLM's `danger` score so clean PRs are guaranteed to cost
   1 call?
3. In Option 2 (`engine` 2-phase), does deduplicating `immediate_findings + specialist_findings` with
   the existing `dedupeFindings` (`src/engine.ts:915`) leave near-duplicate findings across different
   lines, or do we need a lightweight dedupe/merge step (and does Option 1 native in-session synthesis
   beat it cleanly)?
4. Is the 6-turn / $0.20 cap on Phase 1 Lead Triage too tight for a 1,000-line batch with
   `context-graph`, or should Phase 1 forbid `Read` calls altogether (pure diff + context-graph triage
   in 1–2 turns, delegating all file reads to Specialists)?
