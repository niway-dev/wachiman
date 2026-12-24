---
title: Context graph
description: An outline built once per review from the parsed head, going from each changed symbol to what its changed lines use, the receiver's fields and locks, callers and tests, placed before every batch's prompt; on by default.
lastVerified: 2026-12-18
paths:
  - src/context-graph/
  - src/syntax/
  - src/evidence.ts
  - src/manifest-check.ts
  - src/prompt-dump.ts
---

## What it does

The evidence slice (6 KB, `sliceBytes` in `src/evidence.ts`) lists call sites of names the added lines call,
found by text match, one line per definition guess. Many misses need more: the definition or body of an
unchanged function, store or service the changed code uses. The context graph parses the head with vendored
tree-sitter and writes one PR-wide outline, from each changed symbol to what it uses, which every batch's
prompt carries in a `<context-graph>` block. An optional language server ties names tree-sitter cannot
([context graph language server](context-graph-lsp.md)). Evidence, the gate and how to add a language are in
the [record](../research/2026-12-12-context-graph-record.md).

## How it works

1. Index the tracked source files of the language families the change touches, at the head, leaving out
   dependency and vendored directories, root build output, generated files and declaration files
   (`src/context-graph/indexable.ts`). When the change touches no file of a supported language family,
   `runContextGraph` exits early without indexing or starting a language server. Files that fail to parse
   still contribute.
2. Map each hunk to its enclosing definition, plus definitions removed or added (`changed.ts`). A Go
   interface method signature is `interface_method`, never an enclosing definition. `rankChangedSymbols`
   orders them so the caps drop the least useful first: production functions and methods with a body, one
   per file per round (files with more changed lines first; in a file, most changed lines, edited before
   added, then line); then the rest of production; then tests.
3. For each changed symbol, in this order: the symbol, the bodies of what its changed lines use (including
   concrete production implementations of `interface_method` targets — via LSP `textDocument/implementation`
   when available, else up to 2 concrete production methods by name in the syntax index; types and files of mocks,
   fakes, stubs and spies, and test files, are not implementations (`isMockImplementation`), and a followed implementation is
   marked `(implements Interface.Method)` — and any
   `interface_method` call on the line immediately following an edited guard/stage line), the receiver's
   fields and, for a lock-type field (`sync.Mutex`, `sync.RWMutex`, `Mutex`), which methods lock it and
   whether the changed one does; callers that are not noise, production first; tests that name it (files
   matching the language's test pattern). Second-hop definitions and state writers follow within their caps
   (`build.ts`): what a used wrapper of 12 lines or fewer calls; for a repository field or module-level
   mutable variable (`let`/`var`) a changed condition tests, up to two production function/method writers
   per field — capped by distinct production write sites (`MAX_STATE_WRITE_SITES = 25`) rather than
   repo-wide reads/tests and ranked by fewest write sites first so core domain fields are not starved, and not
   searched at all for a field with 1000 or more references (`WRITER_REF_CEILING`) (a latency guard: unlike the write-site cap, it counts reads and tests); and
   for a repository-defined settling call (`delete`, `close`, `release`, `complete`, `forget`, ... in
   `SETTLE_CALLEE`, excluding tautological self-wrappers) on or within 12 lines of a changed line in the
   modified symbol, up to 4 other production call sites with the 6 lines before each, sorted with
   guard-asymmetric siblings first and marked `[GUARD ASYMMETRY]`, so a missing guard stands out. A used
   symbol the diff adds wholesale is marked `(in diff)` with no body, and a body already printed shows
   `(body shown above)`. A used body longer than 40 lines is shown as a skeleton of at most 25 lines
   (`skeletonOf`: the first line, then the lines that lock, spawn, write state, store, fail or call, in source
   order, with `// … N lines` for the gaps) marked `(skeleton)`; a body with no such line is still cut at 40.
   The tiers rank what locks, spawns, writes or stores first, then what fails, then any call, because those
   are the lines a review of a guard or a race needs and a 40-line prefix often misses. A whole skeleton
   ends without the `...` cut marker because it marks its own gaps; a smaller render shape (20 lines or
   fewer) cuts it again and the marker returns. Test doubles are matched by whole path segments (`mocks/`,
   `fakes/`, `testing/`, `testdata/`, `mock_x`, `x_mock.go`) so `ab-testing/` stays production, and by type
   name: `MockX`, `FakeX`, `StubX`, `SpyX`, `testX`, `XMock`, `XFake`, `XSpy`. `XStub` is not matched: a
   generated gRPC client stub is a real implementation.
4. Resolve a name in the same file, then the same package or directory (Go) or the imported module
   (TypeScript: relative and workspace imports, workspace package names and tsconfig `paths`, then directory
   name), then a unique global definition. An ambiguous name goes to the language server, else is listed with
   its candidates' locations only (`resolve.ts`). A Go standard-library member on a receiver of unknown type
   (`Stdin`, `Run`, `String`, ...: `GO_COMMON_UNTYPED_MEMBERS`) is not asked about when no candidate is in
   the same file or package. Each fact carries its provenance, `ast` or `lsp`.
5. Render the outline: lines cut to 160 characters, bodies to 40 lines, the block to
   `WACHIMAN_CONTEXT_GRAPH_BYTES`, trimmed from the end in the order changed symbols, used bodies, receiver
   fields, callers, tests (`render.ts`). Caps: symbols 24, uses 8, callers 6, tests 5, fields 24, language
   server questions 20, second hop 6 (`DEFAULT_GRAPH_CAPS`). The log says why the outline is empty or cut: no
   grammar for a changed language, the index time budget (with the files left unread), the byte budget, the symbol
   cap, a missing language server.
6. The block goes before every per-part block of each prompt, and the prompt tells the reviewer to start from
   it and read by line range what it still needs, instead of every changed file in full. The verifier gets the
   same block after its diff. `context-graph.json` is written beside `evidence.json` with a provenance per
   fact, and each review logs `context graph: N symbol(s), index X ms …` (`run.ts`).
7. With the graph on, a pull request larger than one batch groups files by graph proximity
   (`src/context-graph/affinity.ts`, `affinity` in `src/engine.ts`); a small one keeps one batch.
8. The same syntax index serves `memory check`, which asks whether an entry's named symbols exist
   (`src/memory/ast-assist.ts`).

## Contract hints

Behind `WACHIMAN_EXP_CONTRACT_HINTS` (off by default), two hints name where a change meets something its own diff
cannot show. Both are hints in the batch prompt; neither is a finding, because an engine-authored finding skips the
verifier ([pilot fixes spec](../specs/2026-12-18-reviewbench-pilot-fixes-design.md#decisions), decision 3).

- **Bridge and channel names with no other side.** The evidence step also extracts `window.<api>.<method>(` and
  `globalThis.<api>.<method>(` calls (DOM and Web builtins such as `window.location` are excluded) and
  `ipcRenderer` channels of any shape. When a text search finds none of them outside the batch and no line of the batch defines
  them, the slice starts with an `unmatched_bridges_or_channels` line, inside the same 6 KB cap. Too many names are cut by
  name, with the count of the ones left out. The search is textual: an alias or a generated file can hide the
  other side.
- **`<manifest-hints>`.** A pure check (`src/manifest-check.ts`) reads the `package.json` files at the head and
  lists, for imports the batch adds: a relative `require` or `import` of a file the importing package's explicit
  `files` allowlist does not publish, and a bare import no dependency field of the package or of the workspace
  root declares. Test files, type-only imports, Node builtins, aliases and dynamic requires are left out, and a private
  package is checked for dependencies only (it is never published, so its `files` list decides nothing). At most 10 hints and 1 KB (UTF-8 bytes), then a count of the rest.

## Contract trace

Behind `WACHIMAN_EXP_CONTRACT_TRACE` (off by default), the Patrol v2 prompt gains three bounded rules, 150 words at most in all.
The engine adds no search and no finding: the rules only change what the model is asked to read and report.

- **Trace one value.** In the flow questions, as item 5: for a new mutation, adapter, bridge call, config field or parser stage,
  follow one representative value from its writer through each guard to its reader, and cite both ends.
- **Check a mock against the real thing.** In the review task: when a test casts a mock (`as any`, `as unknown as`), read the real
  declaration it stands for.
- **Anchor on code, list the siblings.** In the review task: anchor a finding on the code line, not on a document that describes
  it, and list the sibling callers with the same defect in its body. The model finds them with `Grep`; the context graph is not
  widened.

Each rule asks for a reachable failure before it reports, so a create with no delete by design is not a finding. The rules reach
every Patrol v2 batch prompt in both layouts (one string, and the split prompt's task suffix); the pre-2.0 prompt, the squad and
K9 are unchanged. A repository's own `instead` prompt replaces the review task, so it keeps only the flow-question rule.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_CONTEXT_GRAPH` / `context_graph` | on | `local --context-graph` / `--no-context-graph`, then the variable, then `context_graph` in `.wachiman.yml`, then on. Both modes | The outline is built and added; evidence is trimmed for covered files | When its gate fails (see Decisions) |
| `WACHIMAN_CONTEXT_GRAPH_BYTES` | `24576` | Environment; only with the graph on | The byte budget of the rendered block | Not planned |
| `WACHIMAN_CONTEXT_LSP` | `auto` | Environment; only with the graph on | See [context graph language server](context-graph-lsp.md) | Not planned |
| `WACHIMAN_EXP_CONTRACT_HINTS` | off | Operator environment only, never `.wachiman.yml`; `1`/`true` on, any other value off. Both modes | The slice leads with unmatched bridges and channels, and the batch prompt gains `<manifest-hints>` | When a matched-base measurement promotes or rejects it |
| `WACHIMAN_EXP_CONTRACT_TRACE` | off | Operator environment only, never `.wachiman.yml`; `1`/`true` on, any other value off. Patrol v2 prompt, both modes | The flow questions gain a trace of one value from writer to reader, and the review task gains the mock-cast and anchor-and-siblings rules | When a matched-base measurement promotes or rejects it |
| `WACHIMAN_EXP_GRAPH_PLUS` | off | Operator environment only, never `.wachiman.yml`; `1`/`true` on, any other value off; only with the graph on. Both modes | Python is read too (`resolve-python.ts`); changed files are indexed whatever the time budget; a `constructor` is not matched by its bare name; type references count as uses and as callers of a changed class, interface or type (TypeScript); over the byte budget the used bodies are cut before a symbol is dropped, and the callers go last | When a matched-base measurement promotes or rejects it |
| `WACHIMAN_DUMP_PROMPTS` | unset | Environment, both modes | Every prompt sent is written to the directory (`src/prompt-dump.ts`) | Not planned |

## Contracts

- **Off means unchanged:** with the graph off or skipped, the prompt and the evidence are byte for byte what
  they were before the graph, the verifier's included. Any failure logs `context graph: skipped: <reason>` and
  the review goes on with the full evidence.
- **Evidence is trimmed only for covered files:** `<evidence>` keeps only the channel strings of a file the
  outline genuinely covers, because its plain calls are already in it and the graph's call links do not reach
  an IPC or event name (`planEvidence` in `src/evidence.ts`). A file is covered when tree-sitter parses it
  (TypeScript, TSX, JavaScript, Go), every changed symbol of it is in the outline (none past the symbol cap,
  none cut for the byte budget) and the budget kept what those symbols use, with at least the first lines of
  each used body. A file left out or trimmed, or with no grammar, keeps the full evidence
  (`src/context-graph-evidence.fake.test.ts`).

## Decisions

- **From changed code to what it uses, not to its consumers.** In a catalogue of 21 decisive sites from
  reference reviews, 11 were inside the diff and 6 needed the definition or body of an unchanged used function,
  store or service. *Rejected:* consumers first, the impact-evidence build (it found 0 of the 21 and gained
  nothing in a paid A/B; it answers "who breaks" when the misses needed "what does this call do").
- **One PR-wide outline before every batch's prompt.** The provider bills it as a cache read on each batch,
  and the model ignored code it had in 11 of the 21 sites. Related files share context, so with the graph on
  batches group by proximity: splitting by module separated caller and callee.
- **Vendored tree-sitter, not a binary.** web-tree-sitter 0.25.10 and official grammar WASM for TypeScript, TSX and Go
  under `src/vendor/tree-sitter/`, each pinned by sha256 in a manifest a test recomputes; measured in Bun with
  no `node_modules`; asked for by the owner on 2026-12-05 ([runtime and dependencies](runtime-and-dependencies.md)).
  *Rejected:* the ast-grep binary (about 9 MB per platform and a binary to download per runner; worth it only
  past about four languages); embeddings or a hosted index (a service would hold the consumer's code, and the
  consumer runs Wachiman with their own key and nothing else). The earlier signal, a Python, Java or Rust PR in
  a benchmark set, was met by the ReviewBench test-set pilot of 2026-12-18 (Java, Python and Rust PRs); grammars
  stay deferred until the language-agnostic contract hints and trace rule are measured, since they may recover
  those misses without a grammar per language ([pilot fixes spec](../specs/2026-12-18-reviewbench-pilot-fixes-design.md#decisions),
  decision 5). *Reopen when:* a language without a vendored grammar becomes most of the reviewed pull requests,
  or, after the contract-trace measurement, at least three uncredited high-severity findings in Python, Java or
  Rust PRs needed a used definition the graph would have supplied (add those grammars).
- **Contract hints are hints, behind a switch, and start from names the batch calls.** The pilot's misses at the edge of
  a change (an unregistered bridge method, a file the `files` list leaves out) are hard to see in a diff and cheap to
  check by text. *Rejected:* an engine-authored finding (it skips the verifier, and monorepo hoisting, aliases and
  optional plugins make a manifest an incomplete witness); running the extraction with the switch off (the
  12-symbol cap would then drop a name it used to keep, so the off state stays byte for byte). *Reopen when:* a
  matched-base measurement shows the hints misleading the review more often than they help.
- **Sibling callers come from a Patrol prompt rule, not from a wider graph.** The pilot's contract misses (a value written on
  one side and read on the other, a mock that hid a changed declaration, a defect repeated at sibling callers) are found by
  reading, and Patrol already has `Grep`. The rule keeps the "what it uses, not its consumers" decision above untouched: the
  engine adds no consumer sweep. *Rejected:* extending `siblingCallers` past the callees of a settle call (graph bytes grow on a
  large PR and the cap trims deep facts first); a dedicated consumer pass (rejected by this page and by [patrol](patrol.md#decisions));
  engine findings for the traced pairs (they would skip the verifier). *Reopen when:* the contract-trace measurement leaves at
  least three uncredited high-severity findings that a sibling-caller fact in the graph would have shown
  ([pilot fixes spec](../specs/2026-12-18-reviewbench-pilot-fixes-design.md#decisions), decision 4).
- **Names with 50 or more references are dropped, not capped:** 420 of 625 listed sites were under such names.
- **On by default before its gate ran.** The owner turned it on on 2026-12-06; the gate is a check on the
  default, not a condition for it, as for the [verifier](verify.md). *Reopen when:* the gate fails twice on
  different sets ([gate](../research/2026-12-12-context-graph-record.md#gate)).
- **Out of scope:** type inference beyond a language server's answer, cross-repository resolution, persisting
  the index between runs, languages other than TypeScript, TSX (with JavaScript) and Go (Python only behind
  `WACHIMAN_EXP_GRAPH_PLUS`; Java and Ruby not at all).
- **Python behind a switch, resolved only, never by a bare name.** A name is followed through the module's own
  definitions, its imports, `self`, `super()` and annotated or constructed receivers; a method call on a receiver
  nothing types is counted, not listed. *Rejected:* the unique-global-name fallback the other families use
  (short method names repeat across Python classes, so it would invent callers); a Python language server
  (one more binary per runner). Python files are never "covered", so `<evidence>` keeps searching their calls.
  *Reopen when:* a matched-base measurement promotes or rejects the switch.

## Gotchas

- JavaScript, JSX, MJS and CJS files are parsed with the TSX grammar (`EXTENSION_LANGUAGE` in
  `src/syntax/parser.ts`).
- About 0.9% of TypeScript files carry ERROR nodes; do not gate on `hasError`.
- `WACHIMAN_DUMP_PROMPTS` exists because a critique could not tell which block produced a catch. The files hold
  the diff: keep the directory out of anything you publish.
- Index time is added to every review with the graph on.
