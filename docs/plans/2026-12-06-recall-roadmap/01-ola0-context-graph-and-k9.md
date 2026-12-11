# Ola 0 — Deterministic fixes before measuring the Context Graph ($0)

Three independent, zero-token fixes to `origin/main` (`0f4e6cd`) identified by offline inspection of `previewContextGraph` and `src/engine.ts`.

---

## Change 1 — Fix `gopls` silent errors, Go stdlib filtering, and external LSP resolution

**Branch:** `fix/context-graph-lsp-and-stdlib`  
**Files:** `src/context-graph/lsp/client.ts`, `src/context-graph/resolve.ts`, `src/context-graph/build.ts`, `src/context-graph/run.ts`

### Root causes observed offline
1. `languageServerEnv()` hardcodes `GOTOOLCHAIN=local` with the default host `go` binary. When a repo's `go.work`/`go.mod` requires a newer Go version that is already cached in `$GOMODCACHE/golang.org/toolchain@v0.0.1-go<ver>.<goos>-<goarch>`, `go list` fails while `gopls` still answers `initialize`, returning `0` definitions and 100% silent errors.
2. `ServerProcess` sets `stdio: ["pipe", "pipe", "ignore"]` and `LspStats` drops error messages, hiding why requests failed.
3. `resolve.ts` has JS `GLOBALS` only, so untyped Go stdlib members (`cmd.Stdin`, `cmd.Dir`, `cmd.Env`, `cmd.Run`, `buf.String`) emit fake `{ ambiguous }` entries and burn the 20-call LSP budget.
4. `askResolver` treats an LSP location outside `root` (`../...`, i.e., stdlib or `node_modules`) the same as `null` (lookup failure), still emitting bogus repository candidates under `ambiguous:`.

### Required changes
1. **`src/context-graph/lsp/client.ts`:**
   - Add pure `requiredGoVersion(root, touchedFiles)` (checks `go.work`, nearest `go.mod` of touched Go files, then root `go.mod`) and `cachedGoToolchain(required, modCache, platform)` to locate an already-cached toolchain in `GOMODCACHE` with **zero network** (`GOPROXY=off`, `GOTOOLCHAIN=local`, `CGO_ENABLED=0` stay enforced).
   - Add `goWorkspaceRoots(root, touchedFiles)` so monorepos without a root `go.work` pass sub-module `go.mod` folders as `workspaceFolders` while keeping `toLocations` relative to `root`.
   - Add `firstRequestTimeoutMs` (default `8_000` ms) for the cold first query, keeping `requestTimeoutMs` (`2_000` ms) for subsequent calls.
   - Drain `stderr` into a bounded 1 KB ring buffer and record `LspStats.lastError` so `run.ts` logs the exact reason whenever `errors > 0`.
2. **`src/context-graph/resolve.ts`:**
   - Change `Resolver.definition()` return type to `{ kind: "local"; loc: Loc } | { kind: "external" } | null`.
   - Add `GO_COMMON_UNTYPED_MEMBERS` stoplist in `resolveName()`, applied **only** when `isGo && qualifier && !typed && !importedQualifier` and no candidate exists in the same file or package.
3. **`src/context-graph/build.ts` & `src/context-graph/run.ts`:**
   - In `resolverOf()`, classify locations outside `root` (`file.startsWith("..") || isAbsolute(file)`) as `{ kind: "external" }`.
   - In `build.ts`, when `askResolver` returns `{ kind: "external" }`, drop the reference cleanly instead of appending it to `symbol.ambiguous`.
   - Log `answered X local + Y external of Z ambiguous name(s)` plus `lastError` when `errors > 0`.

### Acceptance tests
- `bun test src/context-graph/ src/syntax/`
- Offline `previewContextGraph` on Go PRs requiring a cached toolchain reports `0 errors` and zero stdlib members in `ambiguous:`.

---

## Change 2 — Symbol ranking, diff-body deduplication, `stateWriters`, and `siblingCallers`

**Branch:** `fix/context-graph-selection-and-depth` (stacked on Change 1)  
**Files:** `src/syntax/queries.ts`, `src/syntax/index.ts`, `src/context-graph/changed.ts`, `src/context-graph/build.ts`, `src/context-graph/render.ts`

### Root causes observed offline
1. `changedSymbols()` sorts alphabetically by path and `DEFAULT_GRAPH_CAPS.symbols = 12` drops the tail. On a 21-file Go PR, 11 of 12 slots went to 1-line constants and interface method signatures, dropping all behavioral functions in files starting with `v`. On a TS PR, test helpers and constants dropped the changed handlers later in the file.
2. Wholesale added symbols in the diff are printed again in `uses:`, and shared callees are printed multiple times across symbols.
3. Single-hop `uses` misses external writers of fields checked in changed `if` guards, and does not compare sibling callers' pre-call guards on destructive/completion calls.

### Required changes
1. **`src/syntax/queries.ts` & `index.ts`:** distinguish Go `method_elem` as `kind: "interface_method"` (excluded from `enclosingDef` and `methodsByContainer`).
2. **`src/context-graph/changed.ts` & `build.ts`:**
   - Add deterministic `rankChangedSymbols()`:
     - **Tier 0:** non-test `function`/`method` with body (`endLine - startLine >= 2`), ordered **round-robin by file** (files sorted by total Tier-0 changed lines descending; within each file, by `changedLines.length` descending, modified before wholesale, then `startLine`).
     - **Tier 1:** production types/structs/interfaces/consts/vars/1-line helpers.
     - **Tier 2:** test-file symbols.
   - Raise `DEFAULT_GRAPH_CAPS.symbols` from `12` to `24` (letting `renderContextGraph`'s 24 KB `STEPS` trim gracefully from the tail).
3. **Deduplication (`build.ts` & `render.ts`):**
   - Mark `UseFact.inDiff = true` (empty body) when the target is a `wholesale: true` changed symbol in the same diff.
   - Track `renderedUses` in `render()` so shared external callees print their body once and `(body shown above)` on repeats.
4. **Bounded 2-hop / `stateWriters` (`build.ts` & `render.ts`):**
   - Up to `caps.hop2 = 6` per graph: expand short (`<= 12`-line) 1-hop delegators via AST, and for rare (`< commonRefs`) struct fields tested inside changed `if` conditions, include up to 2 external production writers/derivers (`stateWriters`).
5. **Deterministic `siblingCallers` (`build.ts` & `render.ts`):**
   - When a changed Tier-0 symbol calls a destructive/completion callee matching `SETTLE_CALLEE` (`Delete*`, `Remove*`, `Clear*`, `Complete*`, `Finish*`, `Close*`, `Drop*`, `Reset*`, `Release*`, `Mark*`, `Resolve*`, `Purge*`, `Cancel*`, `Forget*`), emit up to 4 sibling production call sites with up to 6 lines of preceding guard context (`if ...`) so missing guards stand out immediately.

### Acceptance tests
- `bun test src/syntax/ src/context-graph/`
- Offline `previewContextGraph` confirms production handlers, `siblingCallers`, and `stateWriters` reach the rendered `<context-graph>` within the 24 KB budget.

---

## Change 3 — Keep verified K9 out-of-batch findings and prioritize `k9:*` on severity ties

**Branch:** `fix/k9-findings-and-dedupe` (independent of Changes 1 and 2)  
**Files:** `src/engine.ts`, `src/engine.test.ts`, `src/review-core.fake.test.ts`

### Root causes observed in `origin/main`
1. `buildK9Prompt` instructs K9 units to report defects on *"code the diff now reaches"*, yet `batchFileFindings` (`src/engine.ts:6548`) silently drops every finding where `!batchFiles.has(f.path)` — throwing away valid findings on unchanged repository files (which the posting layer already supports via `anchor: "outside"` / `outsideDiff`).
2. `dedupeFindings` (`src/engine.ts:972`) keeps the first finding on equal `(path, line, topic, severity)`. Because `patrol` precedes K9 findings in the array, a weaker `patrol` finding overwrites a deeper `k9:*` finding on the same line.

### Required changes
1. **`batchFileFindings` (`src/engine.ts`):**
   - Pass `allPrFiles` (`ReviewContext.allFiles`, populated from `kept`).
   - Keep a finding if `batchFiles.has(f.path)` **or** if `!allPrFiles.has(f.path)` and `lineCounter(f.path)` confirms the unchanged file and line exist inside `headDir` (rejecting path traversal `..` and out-of-range lines).
   - Drop findings targeting *another* batch's changed file (`allPrFiles.has(f.path) && !batchFiles.has(f.path)`) or nonexistent path/line, and log the dropped counts explicitly.
2. **`dedupeFindings` (`src/engine.ts`):**
   - Keep severity strictly first (`blocker > fix > consider > info`).
   - On equal severity, break ties by source specificity (`k9:*` > `prompt` > `patrol` > `engine`; findings without `sources` default to `patrol` rank so legacy/unsourced ties still keep the first).
   - Within equal specificity, prefer higher `confidence` (`high > medium > low`); otherwise keep first.
   - Preserve `unionSources(old.sources, f.sources)` in arrival order ([finding sources](../../features/finding-sources.md)) without mutating input findings.

### Acceptance tests
- `bun test src/engine.test.ts src/review-core.fake.test.ts src/lenses.test.ts src/review-format/`
- Verified fake-provider tests for: unchanged file kept with `anchor: "outside"`, other-batch file dropped and logged, `../` path traversal dropped, and `k9:*` beating `patrol` on equal severity while preserving `sources: [patrol, k9]`.
