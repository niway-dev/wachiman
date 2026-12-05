# Context graph, unit 1: vendored parser and syntax index

Working document for the [context graph design](../specs/2026-12-05-context-graph-design.md). The shipping PR
deletes it. It sits here, not in a root `TASKS.md`, because the root is not an allowed top-level path.

## Done

- A. Vendored web-tree-sitter 0.25.10, the TypeScript, TSX and Go grammars, licences and `MANIFEST.json` in
  `src/vendor/tree-sitter/`; a test recomputes every sha256; `test/dependencies.test.ts` limits the importers
  to `src/syntax/`; `test/package.test.ts` checks the files are packed.

## Left

- B. `src/syntax/parser.ts`
- C. `src/syntax/queries.ts`
- D. `src/syntax/index.ts`

## Next step

B: lazy memoized parser init, `languageFor`, `parse` that never throws.
