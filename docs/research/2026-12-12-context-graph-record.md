# Context graph: the record

This page keeps the evidence, the history, the gate, the measured numbers and how to add a language behind
the [context graph](../features/context-graph.md#decisions) and its
[language server](../features/context-graph-lsp.md#decisions). Design: the context graph spec of 2026-12-05,
whose remaining detail is kept below in [the design in detail](#the-design-in-detail). Background:
[multi-language mapping, deep](2026-10-31-multi-language-mapping-deep.md) (versions, sizes, timings,
licences). Later quality work (budget, signal accuracy, TypeScript resolution, a managed language server) is
planned in the open pull request niway-dev/wachiman#445, not in that spec.

## Evidence

- A catalogue of 21 decisive sites from reference reviews (the impact-lookups catalogue): 11 inside the diff,
  6 that needed the definition or body of an unchanged function, store or service the changed code uses; in
  the design's words, 6 of the 9 missed sites outside the diff needed a used definition's body. The model also
  ignored code it had, in 11 of the 21. The evidence slice of the time listed call sites found by text match,
  one line per definition and never its body.
- A build that listed the consumers of changed definitions (the impact-evidence build) found 0 of the 21 and
  gained nothing in a paid A/B.
- Of 625 listed sites, 420 were under names with 50 or more references, hence the drop rule.
- Indexing 1,267 TypeScript files took 640 to 889 ms; 0.9% of TypeScript files carry ERROR nodes.
- The npm package grows by about 3.5 MB (TypeScript, TSX and Go grammars and the runtime).

## History

- The multi-language decision of the [flow questions and evidence design](2026-12-11-review-questions-record.md#the-flow-questions-and-evidence-design-of-2026-10-31-in-full)
  (`git grep` as the floor everywhere) chose vendored tree-sitter as the AST layer on 2026-10-31 and left it
  unbuilt. It is now built for
  TypeScript, TSX, JavaScript (through the TSX grammar) and Go.
- The graph was first accepted as an experiment behind `WACHIMAN_CONTEXT_GRAPH`, off by default so baselines
  stayed comparable, with the default to follow the gate. On 2026-12-06 the owner turned it on by default before
  the gate ran; the gate became a check on the default, not a condition for it. With that change the prompt
  tells the reviewer to start from the outline, and `<evidence>` keeps only channel strings for covered files
  (the spec had left open whether the graph replaces the evidence slice or sits beside it: it sits beside it,
  trimmed).
- The grammars and the runtime were asked for by the owner on 2026-12-05 and are rows of the dependency table
  of [runtime and dependencies](../features/runtime-and-dependencies.md).

## Gate

Designed check, measured serially on the fresh4 set (4 agent-orchestrator events, 8 reference defects), patrol
on Sonnet 5.5, scored blind. Baseline: patrol 2 of 8, detective 5 of 8. Continue: patrol with the graph
reaches 4 of 8 or more at a cost per run of at most 1.5 times patrol. Stop: 3 of 8 or less, recorded in
`docs/research/`. **Result: not recorded in this repository.** The decision is reopened if the gate fails
twice on different sets.

## Adding a language

`git grep -nw` with extension filters is the floor everywhere; vendored tree-sitter WASM is the AST layer;
ast-grep only as a development-time check. Sizes: about 5 MB for TypeScript, TSX, Go, Python, Java and Rust;
12.3 MB with Kotlin and Swift. Grammar versions: TypeScript 0.23.2, TSX 0.23.2 and Go 0.25.0 (built); Python
0.25.0, Java 0.23.5, Rust 0.24.0, Kotlin 1.1.0 and Swift 0.7.3 (not built). Runtime: `tree-sitter.js` 151 KB
and `tree-sitter.wasm` 205 KB, MIT. Do not use the `tree-sitter-wasms` bundle, which fails to load on current
runtimes. The official `tags.scm` files are not enough for Swift (no call captures) and Kotlin (none), so
those queries would be ours. Python, Java and Rust grammars are added when a pull request in that language
enters a benchmark set. A dependency may enter when a measured experiment shows it improves reviews and the
artefact is pinned by hash ([runtime and dependencies record](2026-12-11-runtime-and-dependencies-record.md)).

Limits: tree-sitter and ast-grep were measured on macOS arm64; Linux and the non-TypeScript grammars only on
small hand-written samples. The ast-grep binary was rejected at about 9 MB per platform, worth it only past
about four languages.

## The design in detail

- **Why these grammars:** Go and TypeScript cover the benchmark sets; the parser was measured in Bun with no
  `node_modules`.
- **Queries.** Our own queries per language (`src/syntax/queries.ts`) capture definitions (functions,
  methods, types, struct fields, interfaces, consts), calls and selector expressions, and imports.
- **Vendored files.** `src/vendor/tree-sitter/` holds `web-tree-sitter.js`, `tree-sitter.wasm`, the grammar
  `.wasm` files, their `LICENSE` files and `MANIFEST.json` (name, version, source URL, sha256), whose hashes a
  test recomputes. `src/syntax/` holds the loader, the per-language queries and the index;
  `src/context-graph/` the changed symbols, resolution, rendering and the language-server client; the engine
  holds the switch, the block's position in `buildBatchPrompt`, the grouping in `planBatches` and the prompt
  dump.
- **Language server as designed:** `WACHIMAN_CONTEXT_LSP` defaults to `auto` when the graph is on; started
  once per review, killed at the end, a 10 s start budget and 2 s per request (see Status unclear for the
  first request).
- **What the outline looks like** (illustrative, for a Go change that adds a field read under a mutex; the
  format is `src/context-graph/render.ts`):

  ```text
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

Language-server timeouts: the design said 2 seconds per request; the code waits 8 seconds for the first request
and 2 for the rest (`src/context-graph/lsp/client.ts:344`). That was deliberate ([Wave 0](2026-12-12-recall-roadmap-record.md#wave-0-free-fixes)).

## Non-goals

Type inference beyond a language server's answer; cross-repository resolution; persisting the index between
runs; installing language servers on the runner; languages other than TypeScript, TSX and Go in this build;
Jev as a router between models (needs a labelled set first); sending documentation-only batches to a cheaper
model (a separate, cost-only question).

## Status unclear (owner to confirm)

1. **The gate.** Plans cite it ([recall roadmap](2026-12-12-recall-roadmap-record.md#decision-gates-none-recorded-as-run)), but no result
   is in the tree. Has it run? Until told otherwise it is a designed check with no recorded result.
