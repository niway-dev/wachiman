# Context graph, unit 1: vendored parser and syntax index

Working document for the [context graph design](../specs/2026-12-05-context-graph-design.md). The shipping PR
deletes it. It sits here, not in a root `TASKS.md`, because the root is not an allowed top-level path.

## Done

- A. Vendored web-tree-sitter 0.25.10, the TypeScript, TSX and Go grammars, licences and `MANIFEST.json` in
  `src/vendor/tree-sitter/`; a test recomputes every sha256; `test/dependencies.test.ts` limits the importers
  to `src/syntax/`; `test/package.test.ts` checks the files are packed.

- B. `src/syntax/parser.ts`: lazy memoized init, `languageFor`, `parse`, `loadGrammar`, `parserFailures`; the
  vendored folder is ignored by `bun lint` and `bun fmt`; `docs/on-your-machine.md` cites the vendored
  `fetch(` and the manifest host, and a test proves parsing never calls `fetch`.

- C. `src/syntax/queries.ts`: one query per language and `extractFacts` (defs with container and type text,
  calls and selectors with qualifier, imports with bindings).

- D. `src/syntax/index.ts`: `buildIndex(repoRoot, files, opts)` with defsByName, defsByFile, refsByName (with
  the enclosing definition), importsByFile, packageByFile (Go directory), `enclosingDef`, a time budget
  (`truncated`), a 512 KB file cap, `errorFiles` and `skipped`. Reads files through `readHeadLines` of
  `src/evidence.ts`.

## Unit 2 progress (src/context-graph/)

- Done: `changed.ts` (diff hunks to changed definitions), `resolve.ts` (`resolveName`, `Resolver`,
  `resolveModuleFiles`), `build.ts` (`buildContextGraph`), `render.ts` (`renderContextGraph` with a byte budget),
  with tests and shared fixtures in `testing.ts`.
- Left: the `src/engine.ts` switch, `context-graph.json` beside `evidence.json`, and the language-server
  client (`src/context-graph/lsp/`, another unit) plugging into `Resolver`.
- Next step: wire `buildIndex`, `buildContextGraph` and `renderContextGraph` behind `WACHIMAN_CONTEXT_GRAPH`.

## Left

- Unit 2: `src/context-graph/` (changed symbols, resolution, rendering) and the `src/engine.ts` switch.
- Known gap: `bun run check` fails on `TS2307` in `scripts/build-usage.ts` before and after this unit
  (needs the `reylo` development dependency); `bun run lint` prints "did not print JSON" under `bun run`
  here, while `bun scripts/ratchet.ts lint` passes (117 diagnostics, equal to the baseline).

## Next step

Wire `buildIndex` into the context graph in unit 2, behind `WACHIMAN_CONTEXT_GRAPH`.
