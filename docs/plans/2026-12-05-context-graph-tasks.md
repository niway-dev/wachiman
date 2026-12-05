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

## Left

- D. `src/syntax/index.ts`

## Next step

D: `src/syntax/index.ts`.
