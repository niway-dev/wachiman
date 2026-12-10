# 01 — Keep test and generated symbols out of the body budget and LSP quota

Priority `P0` · Depends on `None` · Branch `fix/context-graph-budget-tests`

## Problem

Changed test functions and generated files (`*.sql.go`) bloat `<context-graph>` and evict production context:
- `factsFor` (`src/context-graph/build.ts:330-415`) expands up to 8 `uses` (40 lines each) and spends global `resolverCalls` (cap 20) even for tier-2 test symbols. On `fresh4` PR `9298`, one test function (`TestOpenCodeV2CatalogKeyIsImportedThroughItsCLI`) contributed 174 of 253 `useBodyLines` (69%), pushing the outline to 26,944 bytes.
- When over 24 KB, `renderContextGraphWithMeta` (`src/context-graph/render.ts:271-297`) cuts symbols past 12 as `"trailing symbols"` and then runs `STEPS` (`render.ts:232-246`), whose first two cuts drop `tests` and `callers` from **all** production symbols before dropping tier-2 test symbols.
- `GENERATED` (`src/context-graph/indexable.ts:6`) does not match `*.sql.go` (sqlc output), and `symbolTier` (`src/context-graph/changed.ts:203-207`) ranks changed generated files as tier-0 production logic. On `fresh4` PR `9194`, 4 generated `*.sql.go` symbols took tier-0 slots, expanded `uses`, and contributed to 58,328 untrimmed bytes.

Verified on `c1311c95`:
- `src/context-graph/indexable.ts:6`: `const GENERATED = [/\.pb\.go$/, /_generated\.[^/]+$/, /\.gen\.go$/, /\.min\.js$/];`
- `src/context-graph/changed.ts:203-207` (`symbolTier`): returns `2` only for `isTestFile(s.def.file)`, `0` for functions/methods >= 3 lines, `1` otherwise.
- `src/context-graph/build.ts:330-415` (`factsFor`): computes `logic = symbolTier(symbol) === 0` only at line 392 (after the `uses` and `askResolver` loop at lines 351-390 and before `receiverFor` at line 406).
- `src/context-graph/render.ts:232-246` (`STEPS`), `258-265` (`coveredFilesOf`), and `271-297` (`renderContextGraphWithMeta`).

## Scope

In scope:
- Export `isGeneratedFile(file: string): boolean` from `src/context-graph/indexable.ts`, adding `/\.sql\.go$/` to `GENERATED`.
- Demote generated files to tier 2 in `src/context-graph/changed.ts` (`symbolTier`), alongside `isTestFile`.
- In `src/context-graph/build.ts` (`factsFor`), skip `uses`, `ambiguous`, `askResolver`, `receiver`, `hop2`, `stateWriters`, and `siblingCallers` for tier-2 symbols (`symbolTier(symbol) === 2`), keeping only their `changed:` header, `changedLines`, `callers`, and `tests`.
- In `src/context-graph/render.ts`:
  - Add `nonProdSymbols: boolean` to `Shape` (`true` in `FULL`).
  - In `renderContextGraphWithMeta`, when `bytesOf(text) > budgetBytes`, drop tier-2 symbols (`nonProdSymbols: false`, note `"test and generated symbols"`) **before** both the `FULL_DETAIL_SYMBOLS` (12) trailing-symbols loop (`render.ts:277-281`) and `STEPS` (`render.ts:282`), only recording `"test and generated symbols"` when rendering with `nonProdSymbols: false` actually changes the output.
  - Exclude tier-2 files (`isTestFile(file) || isGeneratedFile(file)`) from `coveredFilesOf` so `<evidence>` does not skip their searches on the assumption that the outline carried their uses.

Out of scope:
- Changing `resolveName` or `GO_COMMON_UNTYPED_MEMBERS` / `TS_COMMON_UNTYPED_MEMBERS` (issue `02`).
- Changing `stateWritersFor` or `lockInfo` logic (issue `03`).
- Changing `DEFAULT_BUDGET_BYTES` (24 KB) or `DEFAULT_GRAPH_CAPS.symbols` (24).
- Filtering out `isTestFile` from `indexableFiles` (production `callers` and `tests naming it` require test files indexed).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/context-graph/indexable.ts:6-23` | Add `/\.sql\.go$/` to `GENERATED`, export `isGeneratedFile(file: string): boolean`, and call it at line 21 |
| Modify | `src/context-graph/changed.ts:1-15,203-207` | Import `isGeneratedFile` from `./indexable.ts`; return `2` in `symbolTier` when `isTestFile(s.def.file) \|\| isGeneratedFile(s.def.file)` |
| Modify | `src/context-graph/build.ts:330-415` | Compute `const tier = symbolTier(symbol);` at the start of `factsFor`; when `tier === 2`, return early with `{ name: def.name, kind: def.kind, container: def.container, ...span(def), signature: signatureOf(def), changedLines: symbol.lines, wholesale: symbol.wholesale, provenance: "ast", receiver: null, uses: [], usesOmitted: 0, ambiguous: [], ...callersFor(def), hop2: [], stateWriters: [], siblingCallers: [] }` without running `ownRefs`, `askResolver`, `receiverFor`, `secondHops`, `stateWritersFor`, or `siblingCallersFor`; at line 392 use `const logic = tier === 0;` |
| Modify | `src/context-graph/render.ts:16-41,200-297` | Import `isTestFile` (`../evidence.ts`) and `isGeneratedFile` (`./indexable.ts`); add `nonProdSymbols: boolean` to `Shape` (`true` in `FULL`); filter tier-2 symbols in `render` when `!shape.nonProdSymbols` (falling back to `kept` if filtering would leave 0 symbols); apply `nonProdSymbols: false` right before `render.ts:277` when over budget; delete `isTestFile(f) \|\| isGeneratedFile(f)` in `coveredFilesOf` |
| Modify | `src/context-graph/indexable.test.ts` | Add test `"drops *.sql.go generated files unless changed"` |
| Modify | `src/context-graph/changed.test.ts` | Add test `"anything in a generated file is tier 2, whatever its kind"` |
| Modify | `src/context-graph/build.test.ts` | Add test `"test and generated symbols do not expand uses or spend resolver calls"` |
| Modify | `src/context-graph/render.test.ts` | Add tests `"drops test and generated symbols before production tests and callers, and keeps test-only graphs non-empty"` and `"excludes test and generated files from coveredFiles"` |

Contract:
```ts
// src/context-graph/indexable.ts
const GENERATED = [/\.pb\.go$/, /_generated\.[^/]+$/, /\.gen\.go$/, /\.sql\.go$/, /\.min\.js$/];
export function isGeneratedFile(file: string): boolean {
  return GENERATED.some((pattern) => pattern.test(file));
}
```
```ts
// src/context-graph/render.ts
const isNonProd = (file: string) => isTestFile(file) || isGeneratedFile(file);
// In render(graph, shape, trimmed):
const kept = graph.symbols.slice(0, shape.symbols);
const filtered = shape.nonProdSymbols ? kept : kept.filter((s) => !isNonProd(s.file));
const shown = filtered.length > 0 ? filtered : kept;
shown.forEach((symbol, i) => rows.push(...symbolLines(symbol, shape, printed, i)));
// omitted counts symbols past shape.symbols, excluding tier-2 symbols already dropped by nonProdSymbols:
const tailDropped = shape.nonProdSymbols
  ? graph.symbols.length - kept.length
  : graph.symbols.slice(kept.length).filter((s) => !isNonProd(s.file)).length;
const omitted = graph.symbolsOmitted + tailDropped;
```
In `renderContextGraphWithMeta` (right before the `while (... > FULL_DETAIL_SYMBOLS)` loop at line 277):
```ts
if (bytesOf(text) > budgetBytes) {
  const next = { ...shape, nonProdSymbols: false };
  if (render(graph, next, "") !== render(graph, shape, "")) {
    shape = next;
    dropped.push("test and generated symbols");
    text = render(graph, shape, note());
  }
}
```
And in the `while` loop at line 277, guard against counting already-hidden tier-2 symbols toward `FULL_DETAIL_SYMBOLS`:
```ts
const visibleCount = (s: Shape) => {
  const k = graph.symbols.slice(0, s.symbols);
  const f = s.nonProdSymbols ? k : k.filter((sym) => !isNonProd(sym.file));
  return f.length > 0 ? f.length : k.length;
};
while (bytesOf(text) > budgetBytes && visibleCount(shape) > FULL_DETAIL_SYMBOLS) {
  const current = Math.min(shape.symbols, graph.symbols.length);
  // Step down to the last visible production symbol index when nonProdSymbols is false.
  let nextLimit = current - 1;
  if (!shape.nonProdSymbols) {
    while (nextLimit > 0 && isNonProd(graph.symbols[nextLimit - 1]!.file)) nextLimit--;
  }
  shape = { ...shape, symbols: Math.max(1, nextLimit) };
  if (!dropped.includes("trailing symbols")) dropped.push("trailing symbols");
  text = render(graph, shape, note());
}
```
In `coveredFilesOf(graph, shape)`:
- Compute `covered` from `shown`, keep the existing two deletion loops (`for (const symbol of graph.symbols.slice(rendered)) covered.delete(symbol.file);` and `for (const file of graph.omittedFiles) covered.delete(file);`), and also delete every `f` in `covered` where `isNonProd(f)`.

Reuse: `isTestFile` from `src/evidence.ts` (already imported in `changed.ts` and `build.ts`).

| Edge case | Expected behavior |
| --- | --- |
| PR changes only test files (zero production symbols) | `factsFor` emits test symbols with `uses: []`, `receiver: null`, 0 resolver calls; over budget, `filtered.length === 0` falls back to `kept`, `render(graph, next, "") === render(graph, shape, "")` is `true`, `"test and generated symbols"` is not noted, and the outline stays non-empty |
| PR has 15 symbols (10 production + 5 test/generated) and exceeds 24 KB | `nonProdSymbols: false` drops the 5 test/generated symbols first (leaving 10 <= 12), so the `FULL_DETAIL_SYMBOLS` loop does not run and production `tests`/`callers` are preserved |
| PR has no test or generated symbols and exceeds 24 KB | `render(graph, next, "") === render(graph, shape, "")`, so `"test and generated symbols"` is NOT noted and trimming proceeds identically to `c1311c95` |
| Unchanged `*.sql.go` file in repository | `indexableFiles` excludes it from indexing; changed `*.sql.go` stays indexed (because `keep.has(file)` is true) and is ranked tier 2 |
| Test or generated file rendered under budget | Excluded from `coveredFilesOf` so `<evidence>` keeps searching it |

Concrete test fixture hints:
- `build.test.ts` AC3: repo with `pkg/a/a.go` (defining `Helper()`), `pkg/b/b.go` (also defining `Helper()` so an unqualified `Helper()` call from another package is ambiguous), `pkg/c/c_test.go` (changed `TestFoo` calling `Helper()`), and `pkg/c/queries.sql.go` (changed `ListItems` calling `Helper()`), with a spy `resolver` counting `definition` calls and returning `{ kind: "local", loc: { file: "pkg/a/a.go", line: 3 } }`. Assert `resolverCalls === 0`, and both changed symbols have `uses: []`, `ambiguous: []`, `receiver: null`.
- `render.test.ts` AC4: build a `ContextGraph` with 1 production symbol (with `callers` and `tests`) + 2 test symbols; compute `prodOnlyBytes = Buffer.byteLength(renderContextGraph({ ...g, symbols: [prod] }), "utf8")` and pass `budgetBytes = prodOnlyBytes + 96` (comfortably fits `prod` plus the ~64-byte trimmed note, while still too small for `prod` plus 2 test symbols). Assert output drops test symbols, keeps production `callers:` and `tests naming it:`, and contains `dropped test and generated symbols`. Also pass a test-only graph with a small budget and assert it renders at least 1 symbol.
- `render.test.ts` AC5: build a `ContextGraph` with 3 symbols in `src/a.ts`, `src/a.test.ts`, and `gen/queries.sql.go` (under default 24 KB budget). Assert `renderContextGraphWithMeta(g).coveredFiles` equals `new Set(["src/a.ts"])`.

Decisions:
- Settled: run `nonProdSymbols: false` before the `FULL_DETAIL_SYMBOLS` (12) trailing-symbol cut and before `STEPS`, so test/generated symbols never evict production symbols or production `callers`.

## Acceptance criteria

- [ ] **AC1** (mechanical) `isGeneratedFile("a/b/foo.sql.go")` returns `true`, `isGeneratedFile("a/b/foo.go")` returns `false`, and `indexableFiles` drops unchanged `*.sql.go` while keeping changed `*.sql.go` — test `"drops *.sql.go generated files unless changed"` in `src/context-graph/indexable.test.ts`
- [ ] **AC2** (mechanical) `symbolTier` returns `2` for functions >= 3 lines in `*.sql.go` and `*.pb.go` files — test `"anything in a generated file is tier 2, whatever its kind"` in `src/context-graph/changed.test.ts`
- [ ] **AC3** (judgment) `buildContextGraph` returns `uses: []`, `ambiguous: []`, `receiver: null`, `hop2: []`, `stateWriters: []`, `siblingCallers: []` for changed symbols in test and `*.sql.go` files, and invokes `resolver.definition` 0 times for them — test `"test and generated symbols do not expand uses or spend resolver calls"` in `src/context-graph/build.test.ts`
- [ ] **AC4** (judgment) `renderContextGraphWithMeta` drops test and generated symbols before trailing production symbols or production `tests`/`callers`, notes `"test and generated symbols"` only when at least one was dropped, and never empties a test-only graph — test `"drops test and generated symbols before production tests and callers, and keeps test-only graphs non-empty"` in `src/context-graph/render.test.ts`
- [ ] **AC5** (judgment) `coveredFilesOf` excludes test and generated files even when rendered under budget while keeping truncation and `omittedFiles` exclusions — test `"excludes test and generated files from coveredFiles"` in `src/context-graph/render.test.ts`

## Verification

```sh
bun test src/context-graph src/context-graph.fake.test.ts src/context-graph-evidence.fake.test.ts
```

Before the fix:
- `"drops *.sql.go generated files unless changed"` fails because `isGeneratedFile` is not exported and `indexableFiles` keeps `*.sql.go`.
- `"test and generated symbols do not expand uses or spend resolver calls"` fails because `buildContextGraph` calls `resolver.definition` and populates `uses` for `TestFoo` and `ListItems`.
After the fix, the command exits `0` with 0 failures.

## Stop and escalate if

- Any existing test in `src/context-graph.fake.test.ts` or `src/context-graph-evidence.fake.test.ts` asserts that a test or generated file must appear in `coveredFiles`.
- `src/context-graph/build.ts` or `src/context-graph/render.ts` differs from `c1311c95` around `factsFor` or `renderContextGraphWithMeta`.
