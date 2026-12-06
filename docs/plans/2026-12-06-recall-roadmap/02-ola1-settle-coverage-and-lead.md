# Ola 1 — `settle` K9 unit, mandatory `checked_sites`, and Lead Detective (`squad`)

Two independent opt-in recall levers built on top of Ola 0's Context Graph.

---

## Spec 04 — `settle` K9 unit + mandatory `checked_sites` coverage in K9 schema

**Branch:** `feat/k9-settle-and-coverage`  
**Flags (both off by default):** `WACHIMAN_LENSES=all+settle`, `WACHIMAN_K9_COVERAGE=1`  
**Files:** `src/lenses.ts`, `src/engine.ts`, `src/lenses.test.ts`, `src/review-core.fake.test.ts`, `src/providers/codex.test.ts`

### 1. `settle` K9 unit ("Released or marked done too early")
- Add `EXPERIMENTAL_K9_UNITS` in `src/lenses.ts` (so `mode: detective` keeps its 3 default units until `settle` passes the gate).
- Task asks the model to inspect every delete, clear, release, or completion of a protective record (journal/outbox row, retry marker, lock/lease, queue entry, dirty/in-flight flag), prove whether the protected work is actually safe on every path (including crash/restart between steps), and compare sibling callers' guards (paired directly with Ola 0's `siblingCallers` and `stateWriters`).
- Add an optional deterministic per-batch trigger `applies?: (addedLines: readonly string[]) => boolean` on `K9Unit` so `settle` skips batches with no delete/clear/release/complete/close/reset/cancel tokens (zero wasted cost on pure UI/copy batches).

### 2. Mandatory `checked_sites` coverage rows (Gap 2: premature closure)
- When `WACHIMAN_K9_COVERAGE=1`, pass `K9_SCHEMA` (adding required `checked_sites: [{ symbol, path, line, worst_case, outcome, evidence }]`, compatible with Codex strict JSON schema) to K9 calls.
- Require one row per changed production function (up to 15) before returning `findings: []`; `"safe"` requires citing the exact preventing `file:line` in `evidence`.
- Never post `checked_sites` in GitHub comments; record counts in logs/JSON for auditability.

### Anti-overfitting evaluation gate
1. Catch ≥ 1 of the two `9194` journal defects (confirming mechanism), **and**
2. Catch ≥ 1 new real defect on an unseen set (`t3code` escaped bugs or 4 fresh unseen PRs) with ≤ 1 false positive per PR and incremental cost ≤ $0.45/PR.

---

## Spec 05 — Lead Detective (`squad` ligero) with two-layer clean-PR gate

**Branch:** `feat/lead-detective-squad`  
**Flag (off by default):** `WACHIMAN_EXP_LEAD=1`  
**Files:** `src/squad/gate.ts`, `src/squad/prompts.ts`, `src/squad/run.ts`, `src/engine.ts` (+ unit tests)

### Motivation
An offline experiment on 13 escaped `t3code` bugs (`wachiman-benchmarks#72`) showed a lead call dispatching up to 3 narrow specialist calls caught **3 of 13 new bugs per repetition** (0 likely-wrong alarms) at **$0.79/review**, but escalated on 26/26 runs without a clean-change control.

### Two-layer clean-PR escalation gate
1. **Layer 1 — Deterministic engine pre-gate (`src/squad/gate.ts`, $0):** skip the Lead completely if the PR has 0 changed Tier-0 production symbols, `< 20` production lines with 0 structural signals, or none of:
   - an unheld receiver lock or `siblingCallers` or `stateWriters` in the Context Graph,
   - an open `patrol` contract (or closed contract noting a window/race/loss),
   - a fired `DataPathQuestion`,
   - ≥ 150 changed production lines or parser/regex/state-machine tokens.
2. **Layer 2 — Two-sided falsifiable evidence (`LEAD_SCHEMA`, `maxTurns: 10`):** replace subjective danger scores with `escalate: boolean` and up to 3 `tasks` (hard-capped in code), each naming both `start` (`file:line` in diff) and `other_side` (concrete symbol/file outside that hunk), plus a falsifiable `question` and `hypothesis`.
   - Specialists run in parallel sharing the cached `<context-graph>` prefix and return `"breaks" | "safe" | "cannot_tell"`. Only `"breaks"` verdicts with valid `file:line` in `headDir` become `Finding`s (`sources: [{ call: "squad:specialist" }]`, `anchor: "outside"` allowed for unchanged files).

### Evaluation gate
- **Clean-PR control (10 clean PRs):** escalation rate ≤ 20%, 0 false positives, mean extra cost ≤ $0.08/clean PR.
- **Recall (`fresh4` + `t3code`):** ≥ 5 of 8 on `fresh4` and ≥ 4 of 13 on `t3code` at lower cost than fixed `detective`.
