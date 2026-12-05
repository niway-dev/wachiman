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

## Unit 3 progress (engine wiring)

- Done: `WACHIMAN_CONTEXT_GRAPH`, `WACHIMAN_CONTEXT_GRAPH_BYTES`, `WACHIMAN_DUMP_PROMPTS` in `src/config.ts` and
  `docs/configuration.md`; `src/prompt-dump.ts` called from `runProvider`; `src/context-graph/run.ts`
  (`runContextGraph`: tracked files, index, one language server per language, graph, render, the log line);
  `buildBatchPrompt` places the PR-wide blocks first when it is given a graph block; `reviewChange` builds the graph
  once and each batch writes `context-graph.json` into its run dir; tests, including
  `src/context-graph.fake.test.ts` (end to end with the fake provider).
- Left: K9 units use `buildK9Prompt`, which has no graph block yet; `planBatches` grouping by graph proximity;
  the prompt dump covers `reviewChange` and any caller whose deps carry `config`, not the `ask` paths.
- Next step: decide whether K9 prompts get the block, then the measurement in the spec's Gate.

## Left

- Unit 2: `src/context-graph/` (changed symbols, resolution, rendering) and the `src/engine.ts` switch.
- Known gap: `bun run check` fails on `TS2307` in `scripts/build-usage.ts` before and after this unit
  (needs the `reylo` development dependency); `bun run lint` prints "did not print JSON" under `bun run`
  here, while `bun scripts/ratchet.ts lint` passes (117 diagnostics, equal to the baseline).

## Next step

See the unit 3 progress above.

## Unit 4 progress

- Step 1 done: `scripts/context-graph-preview.ts` (flags `--repo --base --head --lsp --bytes --out`) over
  `src/context-graph/preview.ts` (`previewContextGraph`: `localFiles` between the merge-base and the head, the review's
  `DEFAULT_EXCLUDE` and `splitUnreviewable`, a head snapshot, then `runContextGraph`). Tested on a git fixture.
- Step 2 done: `src/context-graph/indexable.ts` (`indexableFiles`) keeps dependency, build, vendored and generated
  files and `*.d.ts` out of the index, except files the change touches; `runContextGraph` applies it.
- Step 3 done: `buildK9Prompt` takes `graph` (paragraph and block, joined). With it the framing, every-file list, rules,
  paragraph and block come first, so every K9 call of the change shares one prefix (across units and batches); without
  it the prompt is byte for byte the old one (`test/fixtures/k9-prompt-graph-off.txt`).
- Step 4 done: `src/context-graph/affinity.ts` (`fileAffinity`: changed symbol's file to the files it uses, its receiver's
  file and its shown callers, files of the change only) and a fourth `planBatches` parameter. With it a batch takes the
  most tied file that fits, then the next in order; limits are never broken; no edge or no parameter is the old loop.
  `reviewChange` builds the graph before `planBatches` when the switch is on (graph off: the order is unchanged).
- Left: the estimate (`estimateReview`) still plans without the graph, so its batch count can differ by a file or two;
  measurement in the spec's Gate; the `ask` paths do not dump prompts.
- Next step: the Gate measurement with `scripts/context-graph-preview.ts` and a provider run.
- Index only the grammar families of the changed files (`src/context-graph/run.ts`): a Go change no longer parses the TypeScript files, and the reverse. Log line format unchanged; the file count drops.
- Definitions nested in a function or method body (Go and TypeScript) are dropped at extraction (`src/syntax/queries.ts`): not changed symbols of their own, not in `defsByName`; their lines belong to the enclosing function.
