# 02 — Skip struct fields and built-in members before LSP and ambiguous lists

Priority `P0` · Depends on `01` · Branch `fix/context-graph-skip-fields-common-members`

## Problem

Two resolution bugs fill `<context-graph>` with noisy `ambiguous:` entries and exhaust the 20-question LSP cap (`DEFAULT_GRAPH_CAPS.resolverCalls`) before real methods can be resolved:
1. **Struct fields / property selectors are resolved and sent to LSP even though `uses` throws them away.** `build.ts:378` discards `target.kind === "field"`, yet `resolve.ts:236-238` keeps `d.kind === "field"` whenever `qualifier` is non-null. When two structs share a field name (`Attempts`, `Stage`, `Mode`, `SessionID`, `sendMu`, `Type`, `Key`, `number`, `text`, `clipboardData`, `files`), `resolveName` returns `{ ambiguous: [...] }` and `build.ts:364` spends one of its 20 LSP calls on it before line 378 discards any field result. On `fresh4` PR `9194`, this generated 48 `ambiguous` entries and starved `gopls` before real methods (`HasLiveChatController`, `DeleteSessionVersionMove`, `ProbeFencedRuntime`) were reached.
2. **Missing standard-library untyped members.** `GO_COMMON_UNTYPED_MEMBERS` (`src/context-graph/resolve.ts:65-77`) omits Go `database/sql` methods (`QueryContext`, `ExecContext`, `Next`, `Scan`, etc.), and TypeScript/JavaScript has no `TS_COMMON_UNTYPED_MEMBERS` counterpart at all. On `fresh4` PRs `9265` and `9309`, untyped JS/DOM calls (`.join`, `.find`, `.push`, `.replace`, `.test`, `.focus`, `.select`) matched unrelated functions/methods across the repository and printed as `ambiguous:`.

Verified on `c1311c95`:
- `src/syntax/queries.ts:33`: `Occurrence["kind"]` is the exact two-member union `"call" | "selector"` (inherited by `Ref` in `src/syntax/index.ts:20`).
- `src/context-graph/resolve.ts:28-33` (`ResolveOptions`): `{ types?: Record<string, string>; line?: number }`.
- `src/context-graph/resolve.ts:65-77` (`GO_COMMON_UNTYPED_MEMBERS`): Go-only set; checked at lines 260-264.
- `src/context-graph/resolve.ts:236-267`: `all` filter (lines 236-238), `typed` narrowing (lines 241-255), `importedQualifier` (line 259), Go untyped-member guard (lines 260-264), multi-container ambiguity check (lines 265-266).
- `src/context-graph/build.ts:355-378`: calls `resolveName(index, ref.name, ref.qualifier, ref.file, { types, line: ref.line })` for every `ref` in `ownRefs`, then calls `askResolver` on `{ ambiguous }`, then discards `target.kind === "field"` at line 378.

## Scope

In scope:
- Extend `ResolveOptions` in `src/context-graph/resolve.ts:28-33` with `excludeFields?: boolean` and `refKind?: "call" | "selector"`.
- Filter out `d.kind === "field"` in `resolve.ts:236-238` when `opts.excludeFields` is `true`.
- Add 14 `database/sql` methods to `GO_COMMON_UNTYPED_MEMBERS` (`src/context-graph/resolve.ts:65-77`).
- Add `TS_COMMON_UNTYPED_MEMBERS` (65-member closed set below) in `src/context-graph/resolve.ts`.
- After `typed` narrowing (`resolve.ts:255`) and `importedQualifier` (`resolve.ts:259`):
  - For TS qualified calls (`!isGo && qualifier && !typed && !importedQualifier && opts.refKind === "call"`), drop top-level definitions (`d.container === null`) living outside `fromFile` and `importedSet`; return `null` if `all.length === 0`.
  - Apply the `TS_COMMON_UNTYPED_MEMBERS` locality guard right after `GO_COMMON_UNTYPED_MEMBERS`: when `!isGo && qualifier && !typed && !importedQualifier && TS_COMMON_UNTYPED_MEMBERS.has(name)`, return `null` if no candidate in `all` lives in `fromFile` or `importedSet`.
- In `src/context-graph/build.ts:358`, pass `{ types, line: ref.line, excludeFields: true, refKind: ref.kind }` to `resolveName`.

Out of scope:
- Changing `callersFor` (`build.ts:640-672`) or `calleeOf` (`build.ts:431-436`).
- Changing `stateWritersFor` or `lockInfo` (issue `03`).
- Installing or configuring `typescript-language-server` (issue `05`).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/context-graph/resolve.ts:28-33,65-78,236-267` | Add `excludeFields?: boolean` and `refKind?: "call" \| "selector"` to `ResolveOptions`; add 14 `database/sql` names to `GO_COMMON_UNTYPED_MEMBERS`; add `TS_COMMON_UNTYPED_MEMBERS`; filter `field` when `opts.excludeFields`; add TS qualified-call top-level filter and TS untyped-member guard right after `importedQualifier` at line 259 |
| Modify | `src/context-graph/build.ts:358` | Pass `{ types, line: ref.line, excludeFields: true, refKind: ref.kind }` to `resolveName` |
| Modify | `src/context-graph/resolve.test.ts` | Add tests for `excludeFields`, `database/sql` members, `TS_COMMON_UNTYPED_MEMBERS`, and qualified TS call ignoring unimported top-level functions |
| Modify | `src/context-graph/build.test.ts` | Add test asserting multi-struct field selectors neither emit `ambiguous` nor invoke `resolver.definition` |

Contract — exact additions to `GO_COMMON_UNTYPED_MEMBERS` (`src/context-graph/resolve.ts:65-77`):
`"Query"`, `"QueryContext"`, `"QueryRow"`, `"QueryRowContext"`, `"Exec"`, `"ExecContext"`, `"Next"`, `"Scan"`, `"Begin"`, `"BeginTx"`, `"Commit"`, `"Rollback"`, `"Prepare"`, `"PrepareContext"`.

Contract — exact closed `TS_COMMON_UNTYPED_MEMBERS` set (`src/context-graph/resolve.ts`):
```ts
const TS_COMMON_UNTYPED_MEMBERS = new Set([
  // Array / Iterable
  "join", "find", "findIndex", "push", "pop", "shift", "unshift", "map", "filter", "reduce",
  "forEach", "some", "every", "includes", "indexOf", "lastIndexOf", "slice", "splice", "concat",
  "flat", "flatMap", "sort", "reverse",
  // String / RegExp
  "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "match", "matchAll",
  "startsWith", "endsWith", "toLowerCase", "toUpperCase", "substring", "padStart", "padEnd",
  "repeat", "test", "exec",
  // Map / Set / Promise / Object
  "get", "set", "has", "delete", "add", "clear", "keys", "values", "entries",
  "then", "catch", "finally", "toString", "valueOf",
  // DOM / UI events & elements
  "focus", "blur", "select", "click", "preventDefault", "stopPropagation",
  "addEventListener", "removeEventListener", "querySelector", "querySelectorAll",
]);
```

Exact ordering in `resolveName` (`src/context-graph/resolve.ts:236-267`):
1. At lines 236-238:
   ```ts
   let all = (index.defsByName.get(lookup) ?? []).filter((d) => {
     if (opts.excludeFields && d.kind === "field") return false;
     return qualifier ? true : d.kind !== "method" && d.kind !== "interface_method" && d.kind !== "field";
   });
   ```
2. Lines 241-259 (`typed` narrowing and `const importedQualifier = ...`) stay in place.
3. Right after `importedQualifier` (before line 265's multi-container ambiguity check):
   - Keep the Go guard (`resolve.ts:260-264`).
   - For TS (`!isGo && qualifier && !typed && !importedQualifier`):
     ```ts
     const importedSet = new Set(imports.flatMap((i) => resolveModuleFiles(index, fromFile, i.module)));
     if (opts.refKind === "call") {
       all = all.filter((d) => d.container !== null || d.file === fromFile || importedSet.has(d.file));
       if (all.length === 0) return null;
     }
     if (TS_COMMON_UNTYPED_MEMBERS.has(name)) {
       const near = all.some((d) => d.file === fromFile || importedSet.has(d.file));
       if (!near) return null;
     }
     ```

Reuse: `resolveModuleFiles` in `src/context-graph/resolve.ts:131-146` and the `GO_COMMON_UNTYPED_MEMBERS` pattern at `resolve.ts:260-264`.

| Edge case | Expected behavior |
| --- | --- |
| Go struct field holding a function value (`cfg.OnError`), or plain fields (`m.Stage`, `s.sendMu`) | `excludeFields: true` drops `d.kind === "field"` -> returns `null` (0 LSP calls, not in `ambiguous`); `stateWritersFor` reads `refsInFile` directly and is unaffected |
| Go package-qualified variable or function value (`pkg.DefaultHandler`, `d.kind === "var"` or `"function"`) | Kept, because `d.kind !== "field"` |
| Go `db.QueryContext()` where receiver is typed (`db *MyStore`) | `typed === true`, so `GO_COMMON_UNTYPED_MEMBERS` does not drop it; returns `{ def: MyStore.QueryContext }` |
| TS `store.find()` where `Store` is imported by `fromFile`, `store` is untyped, and another unimported class `Other` also defines `find` | `near === true`, so `TS_COMMON_UNTYPED_MEMBERS` does NOT drop it; falls through to line 265 and returns `{ ambiguous: [Store.find, Other.find] }` (or `{ def: Store.find }` when `Store.find` is the only class method) |
| TS `items.join(",")` where an unimported file defines `export function join()` | Dropped by both `opts.refKind === "call"` top-level filter and `TS_COMMON_UNTYPED_MEMBERS`; returns `null` |
| `resolveName` called without `excludeFields` or `refKind` | Both default to `undefined`/`false`, preserving backwards compatibility for all existing callers and tests |

Concrete test fixture hints:
- `resolve.test.ts` AC1: Go repo with `struct A { Stage string }` and `struct B { Stage string }`; call `resolveName(index, "Stage", "x", "pkg/c.go", { excludeFields: true })` and assert `null` (while `{ excludeFields: false }` returns `{ ambiguous: [...] }`).
- `build.test.ts` AC2: Go repo with two structs `A` and `B` in `pkg/work` each declaring `Stage string` and `Sync() error` (note: `Sync` is NOT in `GO_COMMON_UNTYPED_MEMBERS`), and a changed function `Check(a any, b any)` with `_ = a.Stage` followed by `_ = b.Sync()`, with `caps: { resolverCalls: 1 }` and a spy `resolver`. Assert `resolver` is called once (for `Sync`, not `Stage`) and `Stage` is not in `symbol.ambiguous`.
- `resolve.test.ts` AC3: Go repo with `pkg/other/db.go` defining `type FakeDB struct{}; func (FakeDB) QueryContext() {}; func (FakeDB) Scan() {}`; in `pkg/app/app.go`, assert `resolveName(index, "QueryContext", "db", "pkg/app/app.go")` and `resolveName(index, "Scan", "rows", "pkg/app/app.go")` return `null`.
- `resolve.test.ts` AC4: TS repo with `src/unrelated.ts` (`class Other { join() {}; find() {}; push() {}; focus() {} }`), `src/store.ts` (`export class Store { find() {} }`), `src/plain.ts` (imports nothing; assert untyped `arr.join`, `arr.find`, `arr.push`, `el.focus` all return `null`), and `src/app.ts` (imports `Store` from `./store`; assert untyped `store.find` returns `{ ambiguous: [...] }` and typed `{ types: { s: "Store" } }` for `s.find` returns `{ def }` for `Store.find`).
- `resolve.test.ts` AC5: TS repo with `src/a.ts` (`export function customOp() {}`), `src/b.ts` (`export function customOp() {}`), and `src/app.ts` (imports neither); call `resolveName(index, "customOp", "obj", "src/app.ts", { refKind: "call" })` and assert `null`.

Decisions:
- Settled: run the TS qualified-call top-level filter and `TS_COMMON_UNTYPED_MEMBERS` guard **after** `typed` narrowing and `importedQualifier` (lines 241-259) so typed receivers and namespace imports resolve normally first.

## Acceptance criteria

- [ ] **AC1** (mechanical) `resolveName` with `{ excludeFields: true }` filters out `d.kind === "field"` and returns `null` when all candidates for a qualified selector are fields — test `"excludeFields drops struct fields so multi-struct fields are neither uses nor ambiguous"` in `src/context-graph/resolve.test.ts`
- [ ] **AC2** (judgment) `buildContextGraph` emits no `ambiguous` entry and makes 0 `resolver.definition` calls for field selectors shared by two structs, preserving a `resolverCalls: 1` budget for an actual ambiguous method call — test `"struct field selectors do not burn resolver calls or appear as ambiguous"` in `src/context-graph/build.test.ts`
- [ ] **AC3** (mechanical) `GO_COMMON_UNTYPED_MEMBERS` includes all 14 `database/sql` methods (`Query`, `QueryContext`, `QueryRow`, `QueryRowContext`, `Exec`, `ExecContext`, `Next`, `Scan`, `Begin`, `BeginTx`, `Commit`, `Rollback`, `Prepare`, `PrepareContext`) and returns `null` for untyped `db.QueryContext`/`rows.Scan` with no same-package candidate — test `"database/sql untyped members resolve to nothing outside the package"` in `src/context-graph/resolve.test.ts`
- [ ] **AC4** (judgment) `TS_COMMON_UNTYPED_MEMBERS` returns `null` for untyped `arr.join`, `arr.find`, `arr.push`, `el.focus` when no candidate is in `fromFile` or an imported module, while returning `{ def }` or `{ ambiguous }` when a candidate is imported or on a typed receiver — test `"TS common untyped members drop unrelated candidates but keep imported or typed ones"` in `src/context-graph/resolve.test.ts`
- [ ] **AC5** (judgment) A qualified TS call (`refKind: "call"`) on an untyped, non-imported qualifier excludes top-level functions in unimported files — test `"qualified TS call does not treat unimported top-level functions as ambiguous candidates"` in `src/context-graph/resolve.test.ts`

## Verification

```sh
bun test src/context-graph
```

Before the fix:
- `"struct field selectors do not burn resolver calls or appear as ambiguous"` fails because `buildContextGraph` calls `resolver.definition` on `Stage` and exhausts `resolverCalls: 1`.
- `"TS common untyped members drop unrelated candidates but keep imported or typed ones"` fails because `resolveName` returns `{ ambiguous: [...] }` for `items.find(...)`.
After the fix, `bun test src/context-graph` exits `0` with 0 failures.

## Stop and escalate if

- Any existing test in `src/context-graph/resolve.test.ts` or `src/context-graph/build.test.ts` expects a qualified TS `call` to match a top-level function in an unimported file.
- `Ref["kind"]` in `src/syntax/queries.ts:33` has gained variants beyond `"call" | "selector"`.
