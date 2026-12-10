# 03 — Scope state writers by receiver type and tighten unheld-lock detection

Priority `P0` · Depends on `02` · Branch `fix/context-graph-accurate-signals`

## Problem

Two graph-derived danger signals (`src/squad/gate.ts:199-236`) fire false positives on real PRs because `src/context-graph/build.ts` matches fields by bare name without checking struct ownership or lock consistency:
1. **`stateWritersFor` (`src/context-graph/build.ts:470-544`) collides across unrelated structs and packages.** It collects bare field names from guarded lines, queries **all** `d.kind === "field"` declarations repo-wide (`index.defsByName.get(field)`), and scans every file referencing any of those types or the bare field name. On `fresh4` PR `9298`, `catalogProviders` testing `cached.modTime` pulled in `hermes.go:219` (`binaryIdentity{modTime: ...}`). On `fresh4` PR `9194`, `recoverVersionMoves` testing `move.Attempts` pulled in `lifecycle/reactions.go:1154` (`reactionPayload{Attempts: ...}`).
2. **`lockInfo` (`src/context-graph/build.ts:609-638`) treats any field mentioned inside any lock-holding method as lock-guarded.** It sets `changedUses` whenever `holders.some((m) => mentions(m, name)) && mentions(changed, name)` — ignoring whether other methods access `.name` unlocked and whether `.name` is ever mutated. On `fresh4` PR `9298`, immutable `Service.dataDir` fired `unheld lock: StartLoginWithOptions uses dataDir without holding keysMu`. On `fresh4` PR `9194`, injected `store` fired `unheld lock: hibernateChat uses store without holding findMu`.

Verified on `c1311c95`:
- `src/context-graph/build.ts:333-343`: `factsFor` builds `types: Record<string, string>` (receiver, parameter types, and `goLocalTypes`).
- `src/context-graph/build.ts:394`: calls `stateWritersFor(def, symbol.lines, hop2)` without passing `types`.
- `src/context-graph/build.ts:470-544` (`stateWritersFor`): collects `fields = new Set<string>()` (discarding `ref.qualifier`), queries `index.defsByName.get(field)` repo-wide, and adds every `r.file` from `refsByName.get(field)` at line 490.
- `src/context-graph/build.ts:609-638` (`lockInfo`): computes `changedUses` from `holders.some((m) => mentions(m, name)) && mentions(changed, name)`.
- `src/context-graph/resolve.ts:164-178`: defines `goDirsFor` and `typeNameOf` (currently unexported).
- `src/context-graph/testing.ts:18-47` (`GO_FILES`): `Store` has `mu sync.Mutex`, `keys map[string]string`; `Set` locks `mu` and writes `s.keys[k] = v`; `Get` locks `mu` and reads `s.keys[k]`; `Redact` edits line 24 inside `for k := range s.keys` without holding `mu`.

## Scope

In scope:
- Export `goDirsFor` and `typeNameOf` from `src/context-graph/resolve.ts:164-178` so `build.ts` reuses them directly.
- Update `stateWritersFor` in `src/context-graph/build.ts:394,470-544`:
  - Pass `types: Readonly<Record<string, string>>` from `factsFor`.
  - Collect unique `(field, qualifier)` pairs from guarded selector refs instead of bare field names.
  - Resolve container type `T` for each `qualifier` (returning `null` immediately if `types[simple] === EXTERNAL_TYPE`).
  - Narrow `decls` (`d.kind === "field"`) by `d.container === T` when `T` is resolved; otherwise narrow to `def.file`, `samePkg`, Go imported packages (`goDirsFor`), or TS imported files (`resolveModuleFiles`), and skip if `new Set(decls.map((d) => d.container)).size > 1`.
  - Build the candidate `files` set strictly from the matched `decls`: each `decl.file`, its Go package directory (if Go), files referencing `decl.container` (`index.refsByName.get(decl.container)`), and for TS (`!decl.file.endsWith(".go")`), files in `index.refsByName.get(field)` that import `decl.file` (via `resolveModuleFiles`). Remove the unfiltered `for (const r of refs) files.add(r.file)` line (`build.ts:490`).
  - Reject a candidate composite-literal write line when the matched `container` `C` is unique and either the line itself or the nearest enclosing unclosed struct literal within 8 lines above constructs a different named Go struct (matching `([A-Za-z_]\w*)\{` excluding Go keywords `if|else|for|switch|select|func|struct|interface|map|chan|case|default|return|defer|go|type`, where name !== `C` and no `\bC\{` intervenes).
- Update `lockInfo` in `src/context-graph/build.ts:609-638` to require both:
  1. Lock-protection consistency across `otherUsers`: `unheldUsers <= Math.floor(otherUsers.length * 0.2)`.
  2. Mutation evidence on `.name` in at least one method of `holderUsers` or in `changed`.

Out of scope:
- Modifying `src/squad/gate.ts` (fixing upstream `ContextGraph` facts fixes the squad signals automatically).
- Modifying `lockInfo.heldBy` or `lockInfo.changedHolds`.
- Restricting `mentions(changed, name)` to exact `changedLines` (rejected because `GO_FILES` `Redact` edits a line inside `for k := range s.keys`).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/context-graph/resolve.ts:164,174` | Add `export` to `goDirsFor` and `typeNameOf` |
| Modify | `src/context-graph/build.ts:10,394,470-544` | Import `goDirsFor`, `resolveModuleFiles`, `typeNameOf` from `./resolve.ts`; pass `types` to `stateWritersFor`; resolve qualifier container type; scope `decls` and `files`; add single- and multi-line Go struct-literal mismatch guard |
| Modify | `src/context-graph/build.ts:609-638` | Add `otherUsers` consistency check and `mutates(m, name)` check to `changedUses` in `lockInfo` |
| Modify | `src/context-graph/build.test.ts` | Add the 3 tests for `stateWriters` scoping and `lockInfo` filtering |

Contract — `resolveQualifierType` and `stateWritersFor` (`src/context-graph/build.ts`):
```ts
function resolveQualifierType(qualifier: string, def: Def, types: Readonly<Record<string, string>>): string | null {
  const simple = /^[A-Za-z_$][\w$]*$/.test(qualifier) ? qualifier : null;
  if (simple && Object.hasOwn(types, simple)) {
    return types[simple] === EXTERNAL_TYPE ? null : types[simple]!;
  }
  if (simple === "this") return def.container;
  const tail = qualifier.split(".").pop()!;
  const samePkg = (f: string) => (index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"))) === (index.packageByFile.get(def.file) ?? def.file.slice(0, def.file.lastIndexOf("/")));
  const named = (index.defsByName.get(tail) ?? []).filter((d) => (d.kind === "field" || d.kind === "var") && d.typeText);
  const here = named.filter((d) => d.file === def.file);
  const pool = here.length > 0 ? here : named.filter((d) => samePkg(d.file));
  const resolved = new Set(pool.map((d) => typeNameOf(d.typeText)).filter((t): t is string => t !== null));
  return resolved.size === 1 ? [...resolved][0]! : null;
}
```
- Collecting pairs: `const guarded = new Map<string, { field: string; qualifier: string }>()` keyed by `${ref.name}\0${ref.qualifier}`; sort by `field`, then `qualifier`. Maintain `const seenByField = new Map<string, Set<string>>()` outside the pair loop so per-field writer deduplication (`keyOf(w.enclosing)`) and the per-field cap of 2 writers (`build.ts:514`) apply across all pairs sharing `field`.
- For each `{ field, qualifier }`:
  - `const simple = /^[A-Za-z_$][\w$]*$/.test(qualifier) ? qualifier : null;`
  - If `simple && types[simple] === EXTERNAL_TYPE`, `continue` (skip external stdlib receivers completely instead of falling into the untyped `inScope` branch).
  - `const containerType = resolveQualifierType(qualifier, def, types);`
  - `allDecls = (index.defsByName.get(field) ?? []).filter((d) => d.kind === "field")`.
  - If `containerType`: `decls = allDecls.filter((d) => d.container === containerType)`.
  - Else: compute `inScope`: `def.file`, `samePkg(d.file)`, Go `importedDirs` (`for (const i of index.importsByFile.get(def.file) ?? []) goDirsFor(index, i.module)`), or TS `importedFiles` (`resolveModuleFiles`). Keep `decls = allDecls.filter(inScope)`. If `new Set(decls.map((d) => d.container)).size > 1`, skip.
  - Candidate `files` to scan (note: `GO_QUERY` in `src/syntax/queries.ts:85-100` does not emit `refsByName` for Go `qualified_type` such as `domain.SessionVersionMove{...}`, so Go files importing `d`'s package MUST be included via `index.importsByFile` + `goDirsFor`):
    - For each `d` in `decls`:
      - Add `d.file`.
      - If `d.file.endsWith(".go")`:
        - Let `dPkg = index.packageByFile.get(d.file)`; for every `[f, p]` in `index.packageByFile.entries()`, if `p === dPkg` add `f`.
        - For every `[f, imps]` in `index.importsByFile.entries()`, if `f.endsWith(".go") && imps.some((imp) => dPkg !== undefined && goDirsFor(index, imp.module).has(dPkg))`, add `f`.
      - If `d.container`: for every `r` in `index.refsByName.get(d.container) ?? []`, add `r.file`.
      - If `!d.file.endsWith(".go")`: for every `r` in `index.refsByName.get(field) ?? []`, if `(index.importsByFile.get(r.file) ?? []).some((i) => resolveModuleFiles(index, r.file, i.module).includes(d.file))`, add `r.file`.
  - Keep existing `build.ts:480-486` (`skip`, `hop2Left <= 0`, `caps.commonRefs`), `495-509` (line scanning loop), and `510-541` (sorting, windowing, `takeHop2`) intact, replacing per-field `seen` with `seenByField.get(field)` and applying `wrongStructLiteral` inside the line-scanning loop when `expectedContainer` is non-null.
  - Struct-literal guard `wrongStructLiteral(text: string[], idx: number, field: string, expectedContainer: string)` — invoked **only** when `text[idx]` matches a composite-literal key (`new RegExp("(?:^|[\\s{,(])" + escapeRe(field) + "\\s*:(?!=)")`, never on dot assignments `x.Field = 1`):
    - Let `expectedRe = new RegExp("\\b" + escapeRe(expectedContainer) + "\\{")`.
    - Let `STRUCT_KEYWORDS = new Set(["if", "else", "for", "switch", "select", "func", "struct", "interface", "map", "chan", "case", "default", "return", "defer", "go", "type"])`.
    - Helper `hasOtherStructLiteral(s: string)`: matches all `/\b([A-Za-z_]\w*)\{/g` in `s`; returns `true` if any match has `!STRUCT_KEYWORDS.has(name)` and `name !== expectedContainer` and `!expectedRe.test(s)`.
    - First inspect the prefix of `text[idx]` strictly before `${field}:`: if `hasOtherStructLiteral(prefix)`, return `true`.
    - Otherwise scan backwards from `j = idx - 1` down to `Math.max(0, idx - 8)` starting with `depth = 0`, stopping on a blank line or `/^\s*func\b/`: count `}` (`depth++`) and `{` (`depth--`) on `text[j]`. On the first line where `depth < 0`, if `hasOtherStructLiteral(text[j])`, return `true` (reject); otherwise `break`.

Contract — `lockInfo` (`src/context-graph/build.ts:609-638`):
```ts
const mutates = (m: Def, name: string) => {
  const esc = escapeRe(name);
  const body = (linesOf(m.file) ?? []).slice(m.startLine - 1, m.endLine).join("\n");
  return new RegExp(
    `\\.${esc}(?:\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)|\\[[^\\]]+\\]\\s*=|\\.(?:set|delete|clear|push|pop|splice|add|Set|Delete|Store|Add|Put|Remove|Append)\\()|\\bdelete\\([^\\n]*\\.${esc}\\b`,
  ).test(body);
};
```
For each non-lock field `name`:
- `otherUsers = methods.filter((m) => keyOf(m) !== keyOf(changed) && mentions(m, name))`
- `holderUsers = otherUsers.filter((m) => firstLock(m) !== null)`
- `unheldUsers = otherUsers.length - holderUsers.length`
- Include `name` in `changedUses` iff `mentions(changed, name) && holderUsers.length > 0 && unheldUsers <= Math.floor(otherUsers.length * 0.2) && (holderUsers.some((m) => mutates(m, name)) || mutates(changed, name))`.

Reuse: `goDirsFor`, `resolveModuleFiles`, `typeNameOf` from `src/context-graph/resolve.ts`; `types` map from `factsFor` (`build.ts:333-343`).

| Edge case | Expected behavior |
| --- | --- |
| Existing `GO_FILES` (`testing.ts:18-47`: `Store.mu`, `Store.keys`, `Set`, `Get`, `Redact`) | `otherUsers` = 2 (`Set`, `Get`), `unheldUsers` = 0 <= 0, `mutates(Set, "keys")` = `true` -> `changedUses` stays `["keys"]` |
| Immutable `dataDir string` read by 3 `keysMu`-holding methods and 2 unlocked methods, never mutated | Fails both consistency (`2 > 1`) and mutation (`false`) -> omitted from `changedUses` |
| Injected `store` read by 1 `findMu`-holding method and 3 unlocked methods, never mutated | Fails both consistency (`3 > 0`) and mutation (`false`) -> omitted from `changedUses` |
| Map field read under lock in 5 methods (mutated in 1), read unlocked in 1 legacy helper, and now read unlocked in `changed` | `otherUsers` = 6, `unheldUsers` = 1 <= `floor(6 * 0.2) = 1`, `mutates` = `true` -> kept in `changedUses` |
| `cached.modTime` tested in `pkg/auth/catalog.go`, while `pkg/other/other.go` has `binaryIdentity{modTime: ...}` | `decls` scoped to `cacheEntry` in `pkg/auth`; `pkg/other/other.go` is never matched |
| `move.Attempts` tested in `pkg/mgr/recovery.go` (`move` untyped from `range`, `domain.SessionVersionMove` imported), while `pkg/lifecycle/reactions.go` has multi-line `reactionPayload{\n  Attempts: 1,\n}` | `goDirsFor` finds `SessionVersionMove.Attempts` in `pkg/domain`; `pkg/store/move_store.go` (references `SessionVersionMove`) is matched; `pkg/lifecycle/reactions.go` is not matched (both excluded from `files` and rejected by multi-line struct-literal guard) |
| `types[simple] === EXTERNAL_TYPE` (e.g., `cmd` from `exec.Command`) | Pair is skipped immediately in `stateWritersFor` (does not fall into `inScope` or `field`/`var` lookup) |

Concrete test fixture hints (write `check` and `recover` across >= 3 lines so `symbolTier === 0` exercises `stateWritersFor`):
- AC1: `pkg/auth/catalog.go` (`type cacheEntry struct { modTime int64 }` + multi-line changed `func check(c cacheEntry) bool` with `if c.modTime > 0`), `pkg/other/other.go` (`type binaryIdentity struct { modTime int64 }` + `func probe() binaryIdentity { return binaryIdentity{modTime: 1} }`). Assert `stateWriters` is `[]`.
- AC2: `pkg/domain/move.go` (`type SessionVersionMove struct { Attempts int }`), `pkg/store/move_store.go` (`func Save() domain.SessionVersionMove { return domain.SessionVersionMove{Attempts: 1} }`), `pkg/lifecycle/reactions.go` (`type reactionPayload struct { Attempts int }; func Persist() reactionPayload { return reactionPayload{\n\tAttempts: 1,\n} }`), `pkg/mgr/recovery.go` (imports `pkg/domain`, multi-line changed `func recover(m domain.SessionVersionMove) bool` with `if m.Attempts > 0`). Assert `stateWriters` contains `pkg/store/move_store.go` and does NOT contain `pkg/lifecycle/reactions.go`.
- AC3: Go struct `Service` with `keysMu sync.Mutex`, `dataDir string`, `cache map[string]string`; `Save` locks `keysMu`, reads `s.dataDir`, writes `s.cache[k] = v`; `Load` locks `keysMu`, reads `s.cache[k]`; `ReadDir` reads `s.dataDir` unlocked; changed `Start` reads both `s.dataDir` and `s.cache` unlocked. Assert `changedUses` is `["cache"]` (not `["cache", "dataDir"]`).

Decisions:
- Settled: export `goDirsFor` and `typeNameOf` from `src/context-graph/resolve.ts` instead of duplicating them in `build.ts`.

## Acceptance criteria

- [ ] **AC1** (judgment) `stateWritersFor` does not match a same-named field write on a different struct in another package — test `"stateWriters ignores same-named fields on unrelated structs in other packages"` in `src/context-graph/build.test.ts`
- [ ] **AC2** (judgment) `stateWritersFor` finds a cross-package writer of the matching struct type while rejecting a multi-line struct literal of a different struct — test `"stateWriters keeps writers of the matching struct across packages and skips other struct literals"` in `src/context-graph/build.test.ts`
- [ ] **AC3** (judgment) `lockInfo` omits immutable or widely unlocked fields from `changedUses` while flagging mutated fields consistently guarded by the lock — test `"lockInfo ignores unmutated or widely unlocked fields and still flags genuinely guarded fields"` in `src/context-graph/build.test.ts`
- [ ] **AC4** (mechanical) Existing `GO_FILES` lock test (`src/context-graph/build.test.ts:21-50`) and `src/squad/gate.test.ts` pass unmodified — verified by `bun test src/context-graph src/squad/gate.test.ts src/context-graph.fake.test.ts`

## Verification

```sh
bun test src/context-graph src/squad/gate.test.ts src/context-graph.fake.test.ts
```

Before the fix:
- `"stateWriters ignores same-named fields on unrelated structs in other packages"` fails because `stateWriters` includes `pkg/other/other.go`.
- `"lockInfo ignores unmutated or widely unlocked fields and still flags genuinely guarded fields"` fails because `changedUses` includes `"dataDir"`.
After the fix, the full command exits `0` with 0 failures.

## Stop and escalate if

- Any existing test in `src/context-graph/build.test.ts` fails after adding the `stateWritersFor` or `lockInfo` filters.
- `src/context-graph/build.ts` changed `stateWritersFor` or `lockInfo` in issues `01`-`02`.
