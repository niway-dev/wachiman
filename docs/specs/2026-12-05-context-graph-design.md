# Context graph for review batches

Status: building, behind `WACHIMAN_CONTEXT_GRAPH` (off by default). Nothing here is the default until the
measurement in "Gate" passes.

## In one minute

Today each batch gets its diff, the PR's file list and a 6 KB evidence slice: call sites of names the added
lines call, found by text match, one line per definition and never its body. The impact-lookups catalogue
showed why that misses: of 21 decisive sites, 11 were already inside the diff and 6 needed the **definition
or body of something the changed code uses**. Lookups went the other way, from a changed definition to its
users, and a paid A/B of that direction found no gain.

The context graph turns this around. A vendored tree-sitter parser indexes the checked-out head, and for each
symbol the PR changes it lists, in a compact outline: the changed symbol and its enclosing type, the bodies of
what the changed lines use (callees, the receiver's fields and locks, types), the few callers that are not
noise, and the tests that name it. A language server, when one is on the PATH, resolves the names tree-sitter
cannot tie to one definition. The outline is one block per PR, placed before every per-part block so the
provider can bill it as cache across batches.

| Decision | Why | ADR |
| --- | --- | --- |
| Direction: from changed code to what it uses, then callers | 6 of 9 missed sites outside the diff needed a used definition's body; consumer lookups gained nothing | [0074](../adr/0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md) |
| Parser: vendored web-tree-sitter 0.25.10 WASM, grammars for TypeScript, TSX and Go, pinned by sha256 | Measured in Bun with no `node_modules`; Go and TS cover the benchmark sets; the owner asked for it on 2026-12-05 | [0002](../adr/0002-typescript-on-bun-zero-dependencies.md) (approval rows), 0074 |
| Language server optional, found on PATH (`gopls`, `typescript-language-server`), never installed by Wachiman | Resolves overloads and imports tree-sitter cannot; not guaranteed on a runner; installing one is a dependency | 0074 |
| One PR-wide outline before every per-part block | The model ignored code it had (11 of 21); a stable prefix is billed as cache read on each batch | none |
| Drop names with 50 or more matches instead of capping them | 420 of 625 listed sites were under such names | none (from the catalogue note) |
| Small PRs (under the batch limits) keep one batch; with the graph on, larger PRs group files by graph proximity | Related files in one call share context; splitting by module separated caller and callee | none |
| Off by default, `WACHIMAN_CONTEXT_GRAPH=1` | Same prompt bytes when off, so baselines stay comparable | none |
| `WACHIMAN_DUMP_PROMPTS=<dir>` writes every prompt sent | The split-patrol critique could not tell which block produced a catch | none |

Open questions:

1. Whether the outline should replace the evidence slice or sit beside it. First build: beside it; the
   measurement compares both.
2. Python, Java and Rust grammars: added when a PR in that language enters a benchmark set.

Out of scope for this stack: Jev as a router between models (it ranks findings today; routing needs a labelled
set first), sending docs-only batches to a cheaper model (separate change, cost only), installing language
servers on the runner, type inference beyond what a language server answers.

## Gate

Measured serially on the fresh4 set (4 agent-orchestrator events, 8 reference defects), patrol on Sonnet 5.5,
scored blind as before. Baseline patrol 2 of 8, detective 5 of 8.

- Continue toward default: patrol with the graph reaches 4 of 8 or more, cost per run at most 1.5x patrol.
- Stop: 3 of 8 or less. Record it in `docs/research/` and leave the switch off.

## What the outline looks like

Illustrative, for a Go change that adds a field read under a mutex:

```
<context-graph pr="…" head="36e8b25">
changed: func (k *KeyStore) Redact(s string) string   pkg/opencode/opencode_key.go:140-160
  receiver KeyStore  opencode_key.go:20-31
    mu   sync.Mutex      ← held by: Set (L44), Get (L58); NOT held by: Redact (changed)
    keys map[string]string
  uses:
    capStderr(b []byte, n int) []byte   pkg/opencode/stderr.go:12-25
      | func capStderr(b []byte, n int) []byte {
      |   if len(b) > n { return b[:n] }
      |   return b
      | }
  callers (2 of 2):
    runner.go:88   out := ks.Redact(string(capStderr(stderr, 4096)))
    runner_test.go:41  (test)
  tests naming it: TestRedactKey (opencode_key_test.go:30)
</context-graph>
```

Lines are cut to 160 characters, bodies to 40 lines, the whole block to a byte budget
(`WACHIMAN_CONTEXT_GRAPH_BYTES`, default 24 KB). When the budget is hit, the order of what is kept is: changed
symbols, used bodies, receiver fields, callers, tests.

## How it is built

1. **Index.** Parse the tracked source files of the language families the change touches at the head, leaving
   out dependency and vendored directories, generated files and declaration files (measured 1267 TS files in
   640 to 889 ms). Our own queries per language capture definitions (functions, methods, types, struct
   fields, interfaces, consts), calls and selector expressions, and imports. Files that fail to parse still
   contribute what parsed (0.9% of TS files carry ERROR nodes; do not gate on `hasError`).
2. **Changed symbols.** Map each diff hunk to its enclosing definition, plus definitions removed or added.
3. **Uses.** For each changed symbol, the calls and selectors inside its changed lines. Resolve each name to a
   definition: same file, then same package or directory (Go) or imported module (TS, relative and workspace
   imports), then a unique global definition. Ambiguous names go to the language server if one runs, else
   are listed with their candidates' locations only. TS imports resolve through the workspace package names
   and tsconfig `paths` the repository's own config files declare, and only then by directory name. Emit the body.
4. **Receiver and state.** For a method, the receiver type's fields; for a field of a lock type
   (`sync.Mutex`, `sync.RWMutex`, `Mutex`), which methods lock it and whether the changed one does.
5. **Callers and tests.** References to the changed symbol outside the diff, scoped like step 3, ranked
   production first; names with 50 or more references are dropped. Tests are files the language's test
   pattern matches.
6. **Language server.** `WACHIMAN_CONTEXT_LSP=auto|on|off` (default `auto` when the graph is on; `auto` starts a
   server only in the local review, `on` forces it in CI). Started once per
   review in the checkout with a scrubbed environment, asked `textDocument/definition` for ambiguous names
   only (TypeScript pinned to a trusted `tsserver.js` outside the checkout, no plugins; Go with cgo off; no `processId`), killed at the end. A 10 s start budget and 2 s per request; after three timeouts in a row it is not
   asked again; on any failure the graph continues without it and the log says so.

Every step writes into `context-graph.json` beside `evidence.json`, with the provenance of each fact (`ast`,
`lsp`).

## Where the code goes

- `src/vendor/tree-sitter/`: `web-tree-sitter.js`, `tree-sitter.wasm`, the grammar `.wasm` files, `LICENSE`
  files, `MANIFEST.json` (name, version, source URL, sha256). A test recomputes the hashes.
- `src/syntax/`: loader, per-language queries, the index.
- `src/context-graph/`: changed symbols, resolution, rendering, the language-server client (JSON-RPC over stdio,
  no library).
- `src/engine.ts`: the switch, the block's position in `buildBatchPrompt`, grouping in `planBatches`, the
  prompt dump.

## References

- Decision 14 of the [flow questions and evidence design](2026-10-31-flow-questions-and-evidence-design.md)
- [Multi-language mapping, deep](../research/2026-10-31-multi-language-mapping-deep.md): versions, sizes,
  timings, licences
- [ADR 0002](../adr/0002-typescript-on-bun-zero-dependencies.md): the library rule and its approval table
