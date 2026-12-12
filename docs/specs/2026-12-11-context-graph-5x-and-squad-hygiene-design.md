# Context graph 5x: resolve what the guard protects, render what contradicts, and keep the squad gate honest

- **Status:** proposed (2026-12-11); the layers land in separate PRs, L2 (AC4-AC7) in [#465](https://github.com/niway-dev/wachiman/pull/465). Tracker: [#463](https://github.com/niway-dev/wachiman/issues/463). Related: [#460](https://github.com/niway-dev/wachiman/issues/460) (v2 recall gates), [#423](https://github.com/niway-dev/wachiman/issues/423) (Wachiman v2.0.0).
- **Kind:** feature / bug. **Size:** L (4 layers). **Base:** `origin/main` (`18f5743d`).

## Summary (one minute)

**Repository:** `wachiman` (public): engine context graph, LSP client, hunk ledger, and adaptive squad gate all run in the consumer's local/CI environment with their own key.
**Kind:** `feature` / `bug` · **Size:** `L` (4 stacked/parallel PR layers) · **Base:** `origin/main` (`18f5743d`)
**Related:** #460 (v2 recall gates), #423 (Wachiman v2.0.0), PR #340 (draft, stays draft until gap closes)

Auditing Wachiman v2 (`v2.0.0-beta.3`) against `fresh4` showed that Patrol v2's hunk ledger delivered 3 of 4 reference catches while `<context-graph>` + the adaptive squad left three structural bottlenecks unsolved:
1. **Indexing & resolution blind spots:** `stateWritersFor` drops widely-read domain fields (`refs.length >= 50` including reads/tests, dropping fields like `StaleBinary` with 150 total refs but only a handful of production writers), `calleeOf` stops at `interface_method` because `LanguageServerClient` does not query `textDocument/implementation`, `stateWritersFor` ignores module-level `let`/`var` state, and `siblingCallersFor` ignores unchanged settling calls inside modified functions.
2. **Passive 24 KB dump & attention anchoring:** `render.ts` spends its 24 KB budget on 40-line routine helper bodies and trims `hop2`/`stateWriters` past symbol #4 (`DEEP_SYMBOLS = 4`), emits nothing when expansion stops (silent truncation/omission), and never surfaces computed structural contradictions (guard asymmetry on siblings, TOCTOU yield windows) or requires Patrol's hunk ledger to account for them.
3. **Squad signal noise & rigid 3-specialist cap:** `TEST_PATH` in `src/engine.ts:827` omits `_test.go` and `test_*.py` (unlike `isTestFile` in `src/evidence.ts:62`), and generated `*.sql.go` files pass `fileKind === "code"`, flooding `gate.ts` with test/generated danger signals alongside self-wrapper tautologies (`DeleteX settles through DeleteX`). Meanwhile `DESTRUCTIVE_NAME` omits `forget`/`release`/`evict`/`finish`/`resolve`, and a fixed `PR_SPECIALIST_CAP = 3` starves large, multi-risk `exhaustive` PRs.

This issue tracks **Phase 1 ($0 implementation + offline audit)** in 4 clean `cs-cook` layers, feeding into **Phase 2 (rapid kill-test: 2x diagnostic on `fresh4` + 2x A/B on 4 unseen `agent-orchestrator` PRs, sequential, blind-scored in one shuffled batch)**.

## Assumptions

| # | Assumption | Source |
| --- | --- | --- |
| A1 | `v2.0.0-beta.3` plus `fresh4` is the baseline; Phase 1 costs $0 (offline audit only). | Issue #463 |
| A2 | LSP stays opt-in and off in CI `auto` mode; every new graph capability must work from the AST alone. | `docs/on-your-machine.md` |
| A3 | The graph is deterministic and byte-stable; new fields sort by file, line, then name. | Shared invariants below |
| A4 | Track A (`L1`) owns `src/engine.ts`, `src/squad/*` and `src/config.ts`; `L2` and `L3` never touch them. | Decision 1 |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Split Phase 1 into 4 layers across 2 conflict-free tracks (`L1` independent; `L2 → L3 → L4` stacked) | Source: `cs-cook` sequential low-context rule. Zero file overlap between `L1` (`src/engine.ts`, `src/squad/*`, `src/config.ts`) and `L2` (`src/context-graph/*`). | Never (delivery structure) | This issue |
| 2 | Raise `PR_SPECIALIST_CAP` / `MAX_TASKS` / `WACHIMAN_LEAD_MAX_TASKS` ceiling from `3` to `5`, scaling dynamically only on high-risk `exhaustive` PRs | Your call. Standard stays `2`, normal `exhaustive` stays `3`; `4–5` unlocks only when deduplicated danger clusters `>= 5`, or `>= 400` prod lines + danger signals, or a `critical` path rule, still bounded by USD budget. Rejected: flat cap of 5 on every `exhaustive` PR (wastes spend on small PRs). | Clean-PR or routine-PR squad cost rises > 20% | `docs/features/adaptive-squad.md` |
| 3 | Unify `fileKind` test detection (`src/engine.ts:827`) with `isTestFile` (`src/evidence.ts:62`) and exclude generated files (`isGeneratedFile`) from `gate.ts` production signals | Source: verified bug on `origin/main` (`_test.go` and `*.sql.go` currently fire `migration boundary` and `state handling` danger signals in `gate.ts`). | A user explicitly wants test-only Go PRs to run the squad | `docs/features/adaptive-squad.md` |
| 4 | Filter `stateWritersFor` by production write sites (`<= 20`) instead of total repo-wide `refs.length >= 50` | Your call. Core domain state fields have many test/read refs but few production write/derivation sites. Rejected: raising global `commonRefs` (would flood `callers`). | Graph build time exceeds budget on large repos | `docs/features/context-graph.md` |
| 5 | Pierce `interface_method` via LSP `textDocument/implementation` + in-memory AST fallback (`methodsByContainer`, cap `<= 2` non-mock prod impls) | Your call. Keeps graph useful even when LSP is off (CI `auto` mode) while giving exact resolution when `gopls` / `ts-ls` is active. | AST structural fallback produces false impls > 10% | `docs/features/context-graph.md` |
| 6 | Render a never-truncated `<structural-anomalies>` block at top of `<context-graph>` + actionable `unexpanded:` Frontier Breadcrumbs | Your call. Counteracts attention anchoring and tells Patrol/Specialists exactly what contradicts and what was not expanded. | Prompt tokens or false alarms regress in Phase 2 | `docs/features/context-graph.md` |
| 7 | Downgrade `safe` hunk-ledger dismissals to `unproven` when the hunk carries a graph anomaly/asymmetric sibling/external state writer and cites only lines inside the hunk | Your call. Attacks "looked and accepted without checking the other side" deterministically at $0. Rejected: downgrading every `safe` hunk (would flood squad on clean PRs). | Clean-PR escalation exceeds 20% in offline audit | `docs/features/patrol.md` |
| 8 | Keep `WACHIMAN_EXP_GRAPH_V2` default `on` (with `0`/`false` kill-switch for clean A/B) | Your call. Enables clean kill-test comparison against `v2.0.0-beta.3` without touching unrelated defaults. | Phase 2 kill-test fails to beat baseline | `docs/features/context-graph.md` |

## Open questions

- Does the AST `methodsByContainer` fallback produce false implementations above 10% on Go repositories with embedded interfaces? Measured in the `L4` offline audit; reopens decision 5.
- Is `<= 20` production write sites the right cap for very large monorepos? Reopens decision 4 if graph build time leaves its budget.

## Out of scope

- Squad gate hygiene and the dynamic specialist cap (`L1`, a parallel branch).
- Hunk-ledger downgrade and gate consumption of anomalies (`L4`).
- The Phase 2 kill-test spend.

---

## Shared Invariants (Must Not Break)

- **Zero new runtime dependencies** in `package.json` (`bun test test/dependencies.test.ts` stays green).
- **Security boundary (`docs/on-your-machine.md`):** LSP never executes `node_modules` from inside the reviewed checkout; `WACHIMAN_CONTEXT_LSP=auto` stays off in CI.
- **Deterministic, byte-stable rendering:** no timestamps or non-deterministic map iteration in `<context-graph>`.
- **Graph-off golden prompts remain byte-for-byte identical** (`src/engine.context-graph-prompt.test.ts`, `src/lean-prompt-v2.fake.test.ts`).
- **Police naming only** in prompts, docs, and logs (`patrol`, `detective`, `K9 unit`, `squad`, `judge`).
- **Never merge** any PR autonomously; every PR stops at `cs-cook`'s Ready state.

---

## Layers

| Layer | Track & Dep | Branch | Scope & Exact Files | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| **L1** | Track A (`None`, base `origin/main`) | `fix/squad-gate-hygiene-and-dynamic-cap` | Fix `TEST_PATH` in `src/engine.ts:827` (`_test.go`, `test_*.py`, `e2e/`), exclude `isGeneratedFile` in `src/squad/gate.ts`; align `DESTRUCTIVE_NAME` (`gate.ts:39`) with `SETTLE_CALLEE` (`forget`, `release`, `evict`, `finish`, `resolve`); drop self-wrapper tautologies (`enclosing === callee`) & deduplicate signals; risk-scaled dynamic specialist cap (`light: 0`, `standard: 2`, normal `exhaustive: 3`, high-risk/large `exhaustive`: `4–5` when `>= 5` unique danger clusters or `>= 400` prod lines + danger or `critical` path rule); raise `PR_SPECIALIST_CAP` / `MAX_TASKS` / `WACHIMAN_LEAD_MAX_TASKS` max to `5` (`src/squad/gate.ts`, `src/squad/prompts.ts`, `src/squad/run.ts`, `src/config.ts`, tests, `docs/features/adaptive-squad.md`). | `AC1`, `AC2`, `AC3`, `AC11` |
| **L2** | Track B (`None`, base `origin/main`) | `feat/context-graph-5x-resolution` | Commit full GSD spec in `docs/specs/2026-12-11-context-graph-5x-and-squad-hygiene-design.md` as first commit. Add `implementation(file, line, character)` (`textDocument/implementation`) to `src/context-graph/lsp/client.ts`, `resolve.ts`, `run.ts`. Upgrade `src/context-graph/build.ts`: (a) write-scoped production cap (`<= 20`) in `stateWritersFor` instead of `refs.length >= 50`, (b) module-level `let`/`var` mutable state in `stateWritersFor`, (c) interface piercing via LSP `implementation` + AST `methodsByContainer` fallback (`<= 2` non-mock prod impls), (d) compressed call/mutation skeleton (~25 lines) when concrete callee > `bodyLines: 40`, (e) whole-function `siblingCallersFor` + self-wrapper filter + deterministic `guardAsymmetry` (`missingGuards: string[]`), (f) deterministic TOCTOU async-yield / post-unlock stale-read `anomalies`, (g) explicit `frontier: FrontierHint[]` breadcrumbs when expansion stops. | `AC4`, `AC5`, `AC6`, `AC7`, `AC11` |
| **L3** | Track B (stacked on **L2** via `gh stack`) | `feat/context-graph-5x-render` | Upgrade `src/context-graph/render.ts` & `src/prompt-v2.ts` & `docs/features/context-graph.md`: (a) render never-truncated `<structural-anomalies>` header at top of `<context-graph>`, (b) invert budget trimming priority so anomalies, state writers, guard-asymmetric siblings, and concrete interface impls outlive routine helper bodies (and raise `DEEP_SYMBOLS`), (c) render compressed callee skeletons and `unexpanded:` Frontier Breadcrumbs, (d) update `reviewTaskV2(true)` to instruct Patrol to reconcile every listed anomaly and follow frontier breadcrumbs when a premise is open (keeping `reviewTaskV2(false)` byte-identical). | `AC8`, `AC11` |
| **L4** | Integration (after **L1** + **L3**) | `feat/context-graph-5x-ledger-and-gate` | Wire `ContextGraph` `anomalies` & `guardAsymmetry` into `src/hunk-ledger.ts`, `src/squad/gate.ts`, `src/engine.ts`: (a) cross-boundary citation check in `hunk-ledger.ts` downgrades `safe` dismissals to `unproven` when the hunk carries a graph anomaly/asymmetric sibling/external state writer and cites only lines inside the hunk, (b) `gate.ts` ranks `guardAsymmetry` and TOCTOU `anomalies` first in `danger` signals and keeps `consider`-severity `unproven` claims on anomaly/destructive hunks, (c) run **$0 offline audit** (`context-graph` + `assessEscalation`) on `fresh4` + 4 unseen `agent-orchestrator` PRs + 6 clean merged PRs and record results in the PR. | `AC9`, `AC10`, `AC11`, `AC12` |

---

## Acceptance Criteria

- [ ] **AC1 (`L1`):** `fileKind` classifies `*_test.go`, `test_*.py`, and `e2e/` as `"test"` (matching `isTestFile`), and `gate.ts` excludes both test files and `isGeneratedFile` (`*.sql.go`, `*.pb.go`, etc.) from production signals (`migration boundary`, `state handling`, `graphDanger`, `graphCallers`).
- [ ] **AC2 (`L1`):** `DESTRUCTIVE_NAME` in `src/squad/gate.ts` includes `forget`, `release`, `evict`, `finish`, `resolve` (case-insensitive boundary match); self-wrapper tautologies (`X settles through X`) are dropped; duplicate signals are deduplicated.
- [ ] **AC3 (`L1`):** Dynamic specialist cap scales `light: 0`, `standard: 2`, normal `exhaustive: 3`, and high-risk/large `exhaustive: 4–5` (`PR_SPECIALIST_CAP = 5`, `MAX_TASKS = 5`, `WACHIMAN_LEAD_MAX_TASKS` max `5`, default behavior unchanged for small/standard PRs); intentional cap-assertion updates in `src/config.test.ts:182`, `src/squad/adaptive.fake.test.ts:343`, `src/squad/gate.test.ts:162,613`, `src/squad/run.test.ts:156` are documented in the PR.
- [ ] **AC4 (`L2`):** `stateWritersFor` does not discard guarded struct fields solely because repo-wide `refs.length >= 50`; it caps by production write sites (`<= 20`) scoped to the resolved struct/container, and also tracks module-level mutable `let` / package `var` variables tested in changed guards.
- [ ] **AC5 (`L2`):** `LanguageServerClient` exposes `implementation(file, line, character)` (`textDocument/implementation`), wired through `Resolver`/`resolverOf`; when `definition` hits an `interface_method`, `build.ts` resolves up to 2 non-mock production implementations (LSP first, AST `methodsByContainer` fallback) and emits a compressed call/mutation skeleton (~25 lines) when a concrete callee exceeds `bodyLines`.
- [ ] **AC6 (`L2`):** `siblingCallersFor` scans settling calls across the whole modified function (not only added lines), drops self-wrapper tautologies, and computes deterministic `guardAsymmetry` (`missingGuards`) when `>= 1` sibling guards the call with a predicate absent before the changed call.
- [ ] **AC7 (`L2`):** `build.ts` emits deterministic TOCTOU / async-yield stale-read `anomalies` and explicit `frontier` breadcrumbs whenever expansion is skipped or capped (high-ref field, >2 interface impls, truncated body, cap reached).
- [ ] **AC8 (`L3`):** `render.ts` emits a never-truncated `<structural-anomalies>` section at the top of `<context-graph>`, prioritizes anomalies / state writers / guard-asymmetric siblings / concrete impls over routine helper bodies under the 24 KB budget, renders skeletons and `unexpanded:` breadcrumbs, and keeps graph-off golden prompts byte-identical.
- [ ] **AC9 (`L4`):** `hunk-ledger.ts` downgrades a `safe` dismissal to `unproven` when the hunk overlaps a symbol with a graph anomaly, guard-asymmetric sibling, or external state writer and cites only lines inside that hunk (no citation to callee/sibling/writer outside the hunk).
- [ ] **AC10 (`L4`):** `gate.ts` consumes `guardAsymmetry` and `anomalies` from `ContextGraph`, puts them first in `danger` signals, and preserves `consider`-severity `unproven` claims on destructive/anomaly hunks.
- [ ] **AC11 (All layers):** `bun test` (context-graph, squad, hunk-ledger, prompt, dependencies, security boundary tests) and typecheck/lint pass with 0 failures on every PR; each PR passes `cs-review-loop` and `pr_body.py check --pr`.
- [ ] **AC12 (`L4`, $0 offline gate before Phase 2 spend):** Offline preview on `fresh4` confirms `StaleBinary` writer + `(*Service).StartChat` + `RetryVersionMoves` guard asymmetry + `9265` escalation + zero `_test.go`/`*.sql.go` danger noise; offline preview on 6 clean merged PRs confirms escalation rate `<= 20%`.

---

## Phase 2 Handoff (After Phase 1 Merges/Stands Ready)

Once **AC12** passes at $0, run the **rapid kill-test (~$25–$30)**:
- **2x** new arm on `fresh4` (diagnostic vs `v2.0.0-beta.3`, always reported as `X de 8` alongside `patrol 2` and `detective 5`).
- **2x** baseline (`v2.0.0-beta.3`) vs **2x** new arm on **4 unseen `agent-orchestrator` PRs** (2 Go + 2 TS from the uninspected pool).
- Sequential 1-by-1 runs on Sonnet, blind-scored in one shuffled batch with Haiku/Sonnet judge, counted directly from `verdicts.tsv`.

