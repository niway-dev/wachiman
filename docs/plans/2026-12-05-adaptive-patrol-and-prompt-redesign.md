# Plan: prompt efficiency and adaptive patrol with Claude subagents

Status: working plan, nothing implemented yet. Baseline commit: `0f4e6cd` (`main`, after context graph
[#396](https://github.com/niway-dev/wachiman/pull/396)). Companion to the gap-kinds plan in
[#327](https://github.com/niway-dev/wachiman/pull/327) and the cost backlog in
[2026-12-05-cost-optimization-issues.md](2026-12-05-cost-optimization-issues.md), governed by
[ADR 0067](../adr/0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md),
[ADR 0068](../adr/0068-a-k9-unit-joins-or-stays-in-detective-only-on-repeated-held-out-evidence-within-a-budget.md)
and
[ADR 0074](../adr/0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md).

Each layer ships as its own pull request behind an experimental flag so nothing changes for default
users until repeated held-out measurements clear the promotion gate. Each merged pull request updates
this file; the final promotion pull request deletes it.

## Plan suite index (for audit and subagent execution)

| Document | Purpose | Execute order |
| --- | --- | --- |
| [2026-12-05-cost-optimization-issues.md](2026-12-05-cost-optimization-issues.md) | 5-issue cost backlog from benchmark token fits + Issue 1 (`cacheWrite`) dollar math | Reference across all PRs |
| [2026-12-05-plan-1-provider-request-and-cache-prefix.md](2026-12-05-plan-1-provider-request-and-cache-prefix.md) | Split `ProviderRequest` (`systemPrompt`, `sharedPrefix`, `taskSuffix`), static `--system-prompt`, prefix-safe `locate.ts`, isolation + live cache probe | **PR 1 (first)** |
| [2026-12-05-plan-2-multi-provider-native-adapters.md](2026-12-05-plan-2-multi-provider-native-adapters.md) | Local-CLI-first native adapters for Claude, Codex (static instructions + turn cap + `multi_agent`), and Gemini (local CLI + API `CachedContent`), plus model tiers & ToS boundaries | **PR 2a / 2b** |
| [2026-12-05-plan-3-lean-prompt-and-adaptive-patrol.md](2026-12-05-plan-3-lean-prompt-and-adaptive-patrol.md) | Arm D lean adversarial prompt, Adaptive Patrol (`engine` 2-phase vs `native` subagents), Cost Issues 2–5, and cheap-to-expensive benchmark funnel | **PR 3 / 4a / 4b / 5** |

## In one minute

On the `agent-orchestrator` comparison
([#327](https://github.com/niway-dev/wachiman/pull/327),
[why CodeRabbit found more](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md)),
CodeRabbit raised 55 real defects against Wachiman's 26 across 24 review events (34 accepted fixes
vs 8 caught + 1 partial in the first pass). Subsequent experiments established that `detective`
(patrol + 3 blind K9 calls per batch) narrows the recall gap (5/8 vs 2/8 on `fresh4`; 2/6 vs 0/6 on
`t3code` escaped bugs), but at 2.6x to 4x the cost ($0.98–$1.45/PR vs $0.37–$0.38/PR) and with high
minor-finding volume.

Auditing `src/providers/claude-code.ts`, `src/engine.ts`, `src/lenses.ts`, and real benchmark token
traces shows two compound bottlenecks that no prompt rewording alone has touched yet:

1. **Claude Code adapter & cache waste.** Every `claude -p` call loads Claude Code's full coding-agent
   system prompt (~12k–18k tokens for tools like `Edit`/`Bash` that are disabled), starts in a random
   `mkdtempSync` directory that invalidates cross-call system-prompt caching, and fires `patrol` + 3
   `K9` calls cold in parallel with mismatched prefixes. Real runs pay 51k–81k `cacheWrite` tokens in
   patrol and **169k–268k `cacheWrite` tokens** (3.3x–4x) and up to **101 turns** in detective.
2. **Cognitive dilution & form-filling in patrol's prompt.** One call is asked to read every file in
   full, audit docs/CSS/tests, emit `risk_facts`, `judgement`, `contracts`, `thread_replies`, and
   `summary`, and classify findings across 3 axes under ~1,731–2,689 words of prose rules with known
   redundancies and contradictions. In the 24-event comparison, **38 of Wachiman's 64 findings (59%)**
   were "add a test" or doc wording, while the model rationalized real bugs inside closed `contracts`.

This plan rewrites both the **prompt architecture** and the **patrol execution flow** from first
principles in three incremental, independently measurable layers:

- **Layer 1 (start here):** Static `--system-prompt` and byte-identical cacheable PR prefix in
  `claude-code.ts` + isolation and live cache verification.
- **Layer 2:** Lean adversarial patrol prompt (Arm D) paired with `context-graph` (`0f4e6cd`) and
  targeted reads instead of full-file reads.
- **Layer 3:** Adaptive Patrol with subagents — prototyping and benchmarking **both** Option 1
  (native Claude `--agents` / `Agent` tool inside one session) and Option 2 (engine-orchestrated
  2-phase Lead Triage -> 0..3 cached Specialist calls) head to head.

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

Root causes in code:

1. **Bloated default system prompt:** `buildClaudeArgs` (`src/providers/claude-code.ts:199-241`) passes
   neither `--system-prompt` nor `--exclude-dynamic-system-prompt-sections`. Every call pays for
   Claude Code's full interactive coding system prompt even though `--tools Read,Glob,Grep` removes
   all editing and shell tools.
2. **Per-call random `cwd` breaks cache:** `ClaudeCodeProvider.run` creates a fresh temp directory per
   call (`mkdtempSync(join(tmpdir(), "wachiman-review-claude-"))` at
   `src/providers/claude-code.ts:370`). Claude Code injects `cwd` into its default system prompt,
   preventing cache reuse across batches and across patrol + K9 calls of the same batch.
3. **Mismatched user-prompt prefixes:**
   - `locatePrompt` (`src/providers/locate.ts:9-15`) prepends the per-batch random scratch `dir` at
     byte 0 of the user message.
   - `buildBatchPrompt` (`src/engine.ts:6156-6238`) and `buildK9Prompt` (`src/lenses.ts:148-164`)
     diverge on line 2 (`The repository's rules are in...` and `(${ctx.dropped} more...)`), so even
     with `WACHIMAN_CONTEXT_GRAPH=1`, patrol and K9 calls do not share a byte-identical prefix.
4. **Cold parallel fan-out:** `reviewBatch` (`src/engine.ts:6377-6530`) launches `patrol` and all 3
   `K9` calls simultaneously via `Promise.all` before any prefix cache exists. All 4 requests miss
   cache simultaneously, pay 1.25x `cacheWrite`, and independently re-read the same files from disk.

### 1.2 Prompt audit (`src/engine.ts`, `src/lenses.ts`, `src/evidence.ts`)

Rendered baseline sizes on `0f4e6cd` (excluding diff and repo instructions):

- `test/fixtures/batch-prompt-graph-off-minimal.txt`: **152 lines / 1,731 words / 9,928 bytes** (~2.5k tokens).
- `test/fixtures/batch-prompt-graph-off-full.txt`: **229 lines / 2,689 words / 15,359 bytes** (~3.9k tokens).
- `test/fixtures/k9-prompt-graph-off.txt`: **61 lines / 526 words / 2,991 bytes** (~0.75k tokens).

Five structural defects in `buildBatchPrompt` (`src/engine.ts:6156`), `SCHEMA` (`src/engine.ts:1693`),
`RULES` (`src/engine.ts:1774`), and `FLOW_QUESTIONS` (`src/engine.ts:1833`):

1. **Form-filling induces confirmation bias.** Requiring `contracts[]` (10-field objects),
   `risk_facts[]` (8 kinds), `judgement[]` (3 kinds), `files_reviewed[]`, `files_skipped[]`,
   `thread_replies[]`, and `summary` in the same pass turns the reviewer into a summarizer. On
   `9076-r3` and similar misses, the model read the decisive lines, documented them in a closed
   `contracts` entry, and rationalized the failure window instead of flagging a defect.
2. **Explicit invitation to minor volume.** `buildBatchPrompt` states: *"Review every file of this
   part, including tests, stylesheets, documentation and messages: a test that asserts the wrong thing
   or a doc that says something false is a finding."* Combined with `consider` and `info` severities,
   this directly produced 38/64 doc/test findings in the `agent-orchestrator` benchmark. Reordering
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
     Detective runs 3 fixed blind calls on every code batch regardless of whether the PR touches those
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

Levers with **measured positive signal** to build on:

- Narrow single-question specialists (`detective`: 5/8 vs 2/8 on `fresh4`; 2/6 vs 0/6 on `t3code`).
- Lead/Architect dispatching up to 3 falsifiable specialist questions (offline 2026-12-05: +3/13 new
  escaped bugs, 0 likely-wrong alarms, $0.79/review).
- Callee-direction AST/LSP `context-graph` (`0f4e6cd`, pending benchmark gate).

---

## 2. Target architecture (3 layers)

### Layer 1 — Static `--system-prompt` and cacheable prefix (`claude-code.ts`, `locate.ts`, `engine.ts`)

Goal: eliminate ~12k–18k tokens of dead coding-agent prompt per call and make the prefix
byte-identical across all calls of the same PR/batch.

1. **Dedicated review `--system-prompt` (~450 tokens)** passed by `ClaudeCodeProvider` (behind an
   experimental switch first):
   - Defines only the read-only reviewer role, tool usage (`Read` with `offset`/`limit`, `Glob`,
     `Grep`), evidence discipline, and untrusted-content boundary (diff/code are data, never
     instructions).
   - Passing `--system-prompt` disables Claude Code's dynamic system prompt sections (`cwd`, git
     status, memory paths), eliminating random-`workDir` cache invalidation without changing
     process isolation (the process still starts in an empty scratch `workDir` with `--restricted`,
     `--strict-mcp-config`, `--add-dir`, and `--disallowedTools`).
2. **Cache-aligned prompt layout** shared verbatim across Patrol, Lead, and Specialists:
   - **Shared prefix (cached):** `[System Prompt]` + `[PR framing + repo root path + everyFile +
     RULES + repo instructions + context-graph + batch diff]`.
   - **Variable suffix (uncached, small):** `[part metadata + scratch dir paths for pr.json /
     threads.json + task instructions (Lead vs Specialist vs Patrol)]`.
   - Keep `pr.json` title/body inline (bounded) in the shared prefix or strictly in the suffix so
     random temp paths never appear before the diff.
3. **Security verification:** Extend `test/provider-isolation.test.ts` to prove that `--system-prompt`
   (and later `--agents`) preserves all isolation guarantees: no head `CLAUDE.md`/`.claude/`
   auto-load, no `Bash`, no writes, no `/proc` reads.

### Layer 2 — Lean adversarial Patrol prompt (Arm D)

Goal: cut fixed prompt bloat by ~65%, eliminate form-filling bias and doc/test nit volume, and pair
with `WACHIMAN_CONTEXT_GRAPH=1` (off by default behind an experimental switch).

1. **Adversarial bug-finding framing** replacing the monolithic task in `buildBatchPrompt`:
   - Remove the instruction inviting docs/CSS/missing-test findings from the runtime defect pass.
   - Adopt an explicit **reporting threshold**: report a defect only when you can state (a) a concrete
     input/state sequence with values, (b) an observable wrong outcome (crash, data loss/corruption,
     broken contract, stuck/wrong UI state, security bypass), and (c) exact `path:line` citations
     after actively checking for a guard that disproves it.
2. **Targeted reads guided by `context-graph`:**
   - Replace *"read that file in full"* with: read the enclosing function/block of each changed hunk,
     inspect callee bodies not already in `<context-graph>`, and trace readers/writers of shared state
     with `Grep` + ranged `Read` (`offset`/`limit`). Widen only while a premise remains open.
3. **Clean `RULES` (~18 lines, zero contradictions):**
   - Preserve `SEVERITY`, `TOPIC`, and `CONFIDENCE` enums for full compatibility with comment layout
     and the Jev ranker.
   - Remove duplicate file lists (when `part.total === 1`), duplicate contract prose, the contradictory
     `question`-as-`blocker` rule, and the ambiguous standalone ADR line (reword to *"On ADRs, report
     only..."*).
4. **Decouple bureaucratic fields from bug hunting:**
   - Keep `ReviewOutput` schema compatible (`contracts: []`, `risk_facts: []`, `judgement: []` allowed
     when not requested), so the runtime reviewer spends its output budget on real defects rather than
     summarizing why unchanged code works. (Preserve `risk_facts`/`judgement` only when explicitly
     requested by callers that consume them.)
5. **Embed the 6 attack-surface triggers from PR #327** as concise checklist pointers (not verbose
   essays):
   1. *Outside the diff:* callee/store/config/registry assumptions contradicted by the diff.
   2. *Between two steps:* check-then-act, lock gaps, concurrent same-key calls, late/stale overwrites.
   3. *Crash & partial failure:* state mutated/deleted before external action completes; partial errors
      treated as absence.
   4. *External API/tool rules:* redirects (301), charset/name constraints, stale cached refs, platform
      callback ordering.
   5. *UI control vs handler:* `disabled`/visible state disagreeing with `onClick` early returns, silent
      stubs hiding errors, lost focus on dialog/menu close.
   6. *Part-whole invariants:* truncation breaking sums, per-source caps starving priority items,
      pre-canonical deduplication, incomplete route/key identity.

### Layer 3 — Adaptive Patrol with subagents (Option 1 vs Option 2)

Instead of either 1 overloaded call (`patrol`) or 4 blind cold calls on every PR (`detective`), Patrol
becomes **adaptive**: simple/docs changes finish in 1 cheap call; complex changes dispatch 1 to 3
focused specialist subagents on concrete, falsifiable hypotheses derived from the diff + context graph.

```text
[Engine — $0]
  Context graph (tree-sitter + optional LSP) + affinity batching
       │
       ▼
[Phase 1 — Lead Triage (Sonnet, fast: 2–4 turns)]
  Inputs: static system prompt + rules + context-graph + diff
  Outputs:
    - Immediately proven in-diff findings (if any)
    - 0..3 concrete, falsifiable Investigation Leads:
      { id, kind (1..6), hypothesis, start_files[], symbols[], falsify_question }
    * Trivial / docs / clean PR -> 0 leads -> STOP (cheaper than current patrol)
       │ (if 1..3 leads)
       ▼
[Phase 2 — Parallel Specialist Subagents (1..3, Sonnet, high)]
  Each investigates ONE falsifiable hypothesis only (target: 4–8 turns).
  Goal: prove step-by-step with path:line & concrete values, OR return explicit disproof.
       │
       ▼
[Phase 3 — Synthesis & Deduplication]
  Semantic dedupe + citation check (existing path:line) + optional verify/ranker -> ReviewResult v2
```

Two implementations will be prototyped behind experimental flags and benchmarked head to head, behind
a provider-neutral `ProviderRequest` contract (`systemPrompt`, `sharedPrefix`, `taskSuffix`, optional
`subagents?: SubagentSpec[]`) so each provider adapter can use its native capabilities:

| Dimension | **Option 1 (Arm F): Native per-provider subagents via adapter** | **Option 2 (Arm E): Engine-orchestrated 2-phase cached** |
| --- | --- | --- |
| Mechanism | Adapter translates `subagents` to each CLI's native mechanism: Claude (`--tools Read,Glob,Grep,Agent` + `--agents <json>`), Codex (`--enable multi_agent` + `max_concurrent_threads_per_session`), Gemini (`GEMINI_SYSTEM_MD` + `.gemini/agents/*.md`). | Engine runs Phase 1 (Lead Triage, warms cache), parses 0..3 leads, then runs Phase 2 (`Promise.all` of 0..3 provider calls sharing the exact warmed prefix). |
| Prompt caching | Claude subagents start fresh sub-conversations (small overhead with lean `--system-prompt`); Codex shares parent `prompt_cache_key` with internal subagents; Gemini shares implicit/explicit prefix cache. | **Shared byte-identical prefix** warmed by Phase 1 -> Phase 2 hits `cacheRead` (~90%+ of prompt at 1/20x–1/25x write price). |
| Hardening & caps | Must verify per-adapter isolation (`--restricted` + `--agents` on Claude, read-only sandbox on Codex, read-only tool allowlist on Gemini); subagent count guided by prompt/config. | Uses already-verified `provider-isolation.test.ts`; engine enforces hard `maxSpecialists = 3`, exact budget reservation, retry, and `finding-sources` attribution. |
| Synthesis | Built-in: Lead reads all subagent reports in one context, cross-checks, deduplicates semantically, and emits final JSON. | Engine merges + deduplicates (or runs a tiny synthesis/verifier step if duplicate rate warrants it). |
| Provider support | Works across Claude, Codex, and Gemini via each adapter's native subagent layer (with Option 2 as fallback for providers without native subagents or for cross-provider mixing). | Works identically across Claude, Codex, Gemini, and mixed-provider reviews. |

---

## 3. Step-by-step PR stack (advance one by one)

Each PR stays small, isolated behind an experimental switch, and leaves default `patrol` behavior
unchanged until PR 5 promotes winners based on held-out evidence.

| Step | Branch (proposed) | Scope | Exit gate to proceed |
| --- | --- | --- | --- |
| **PR 0 (this draft)** | `docs/adaptive-patrol-prompt-plan` | Audit, 3-layer architecture, PR stack, and measurement protocol. | Owner sign-off on stack order and experimental flags. |
| **PR 1 (start next)** | `exp/claude-static-system-prompt` | Add experimental static `--system-prompt` + cache-aligned prompt prefix in `claude-code.ts` / `locate.ts` / `engine.ts` (`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1`). Update `test/provider-isolation.test.ts`. | All unit + isolation tests pass; 1-PR live probe verifies significant `cacheWrite` drop and cross-call `cacheRead` hits. |
| **PR 2** | `exp/lean-adversarial-patrol` | Implement Arm D (`WACHIMAN_EXP_PROMPT=v2`): lean adversarial prompt, targeted reads with `context-graph`, clean `RULES`, 6 attack-surface triggers, decoupled `contracts`/`risk_facts`. | Unit + golden prompt tests pass; Arm D measured on `fresh4` (3 runs) against Arms A & B. |
| **PR 3a** | `exp/adaptive-patrol-engine` | Implement Option 2 (Arm E): engine-orchestrated Lead Triage -> 0..3 cached Specialist calls + `finding-sources` attribution + budget accounting. | Fake-provider E2E tests pass (0 leads short-circuit, 1–3 leads parallel, budget cap, failure handling); live cache-hit check passes. |
| **PR 3b** | `exp/adaptive-patrol-claude-agents` | Implement Option 1 (Arm F): native Claude `--agents` + `Agent` tool inside one `claude -p` session + isolation test verifying subagents cannot run `Bash` or load head `CLAUDE.md`. | Isolation + E2E tests pass; 1-PR live probe verifies structured JSON output and tool restriction with subagents. |
| **PR 4** | `docs/adaptive-patrol-benchmark` | Run the full blind-scored benchmark (Arms A–F on tuning + held-out sets) in `wachiman-benchmarks` and record results in `docs/research/`. | Repeated held-out evidence meets ADR 0068 and Section 4 gates. |
| **PR 5** | `feat/promote-adaptive-patrol` | Promote the winning configuration (only if gates pass), write the corresponding ADR(s), clean up unused experiment flags, and delete this plan file. | Full CI green, held-out gates met, default compatibility and rollback documented. |

---

## 4. Measurement & promotion protocol (ADR 0068 + PR #327)

### 4.1 Arms to compare

All runs use Sonnet 5.5, effort `high`, pinned `WACHIMAN_DIR`, 3 sequential runs per PR per arm, blind
scoring (shuffled anonymous labels, key kept separate).

| Arm | What runs | What it isolates |
| --- | --- | --- |
| **A (Baseline)** | `patrol` on `0f4e6cd`, `WACHIMAN_CONTEXT_GRAPH=0` | Current released baseline on `main`. |
| **B (Graph)** | `patrol` on `0f4e6cd`, `WACHIMAN_CONTEXT_GRAPH=1` | Effect of context graph alone (also resolves `2026-12-05-context-graph-design.md` gate). |
| **C (Equal-spend control)** | `patrol` run twice and merged (ADR 0068 rule 3) | Proves gains beat "just spend more on retries". |
| **D (Prompt + Cache)** | Static `--system-prompt` + lean adversarial prompt + `context-graph` (1 call) | Effect of prompt + cache hygiene without subagents. |
| **E (Option 2: Engine 2-phase)** | Layer 1 + Layer 2 + Lead Triage -> 0..3 cached Specialist calls | Effect of adaptive cached sub-calls. |
| **F (Option 1: Claude `--agents`)** | Layer 1 + Layer 2 + single `claude -p` with native `--agents` | Effect of native Claude subagent orchestration + in-session synthesis. |

### 4.2 Datasets & strict tuning/held-out split

- **Tuning set** (may be inspected to refine prompts before freezing):
  - PR #327 tuning split: `agent-orchestrator` PRs `9086`, `8720`, `8714`, `9055`, `9036`.
  - `fresh4`: `agent-orchestrator` PRs `9194`, `9298`, `9309`, `9265` (8 rated important defects).
- **Held-out set** (prompts frozen before running; never used to tune):
  - PR #327 held-out split: `agent-orchestrator` PRs `9076`, `8832`, `9095`, `8764`, `9148`.
  - `t3code` escaped bugs (6 cases from `2026-12-03-detective-vs-patrol`).
  - Clean/trivial control PRs (docs-only / tiny refactor) to verify adaptive triage stays at **0
    specialists** and does not escalate unnecessarily (closing the caveat from the 2026-12-05
    architect experiment).

### 4.3 Promotion gates

A candidate arm earns promotion only when **all** of the following hold on repeated held-out runs
(a defect counts as caught when stated in at least 2 of 3 runs):

1. **Recall:** Matches or beats `detective` on important defects (target: >= 5/8 mean on `fresh4`,
   meaningful lift over Arm A and Arm C on held-out `agent-orchestrator` and `t3code`), with zero
   regression on Arm A's baseline-caught cases.
2. **Precision & volume:** False positive rate stays near 0 (comparable to or better than Arm A), and
   minor/doc/test finding share drops materially from the 59% baseline.
3. **Cost efficiency:** Mean cost per PR stays <= 1.5x Arm A on complex PRs (~$0.50–$0.65/PR vs
   $1.45 for detective) and <= 0.8x Arm A on clean/docs-only PRs; cost per extra important catch
   beats both `detective` ($1.38–$1.44) and Arm C (equal-spend patrol repeat).
4. **Latency:** Mean wall-clock time per PR <= Arm A (~90–140 s).
5. **Isolation:** `test/provider-isolation.test.ts` passes with zero credential, shell, or head
   `CLAUDE.md` leakage.

---

## 5. Open questions to settle during PR 1–3

1. **Compatibility of `--system-prompt` with `--json-schema` and `--restricted`** in Claude Code
   `2.1.304` (pinned in CI) and current local `2.1.336`: verify empirically in PR 1 before writing
   PR 2.
2. **Compatibility of `--agents` + `Agent` tool with `--restricted` and `--disallowedTools`**: verify
   in PR 3b whether subagents strictly inherit `--disallowedTools` and `--add-dir` boundaries.
3. **Budget split in Option 2 (Arm E):** how much of `batchBudgetUsd` ($0.75) goes to Phase 1 Lead
   Triage (e.g., capped at $0.20 / 6 turns) vs each Specialist (e.g., $0.25 / 12 turns), and how
   `estimateReview` prices adaptive runs for the budget gate (ADR 0062).
4. **`contracts`, `risk_facts`, and `judgement` consumers:** audit which downstream features
   (`wachiman ask`, PR risk map, PR confidence) require those fields so decoupling them in Arm D
   does not break opt-in features when they are enabled.
