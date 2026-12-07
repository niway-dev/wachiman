# 0074. The context graph goes from changed code to what it uses, on vendored tree-sitter with an optional language server

Status: accepted, on by default since 2026-12-06 (see the amendment below). Originally accepted as an experiment behind
`WACHIMAN_CONTEXT_GRAPH`, with the default to follow the gate in the [context graph design](../specs/2026-12-05-context-graph-design.md).

**Amendment 2026-12-06:** The owner turned the context graph on by default before that gate ran; the gate is now
a check on this default, not a condition for it, as for the verifier in [ADR 0027](0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md).
Off with `WACHIMAN_CONTEXT_GRAPH=0`, `context_graph: false` in `.wachiman.yml` or `local --no-context-graph`; the order
is the flag, then the variable, then the file, then on. Two things change with it, both only when the graph was built for
the review: the prompt tells the reviewer to start from `<context-graph>` and read by line range what it still needs,
instead of every changed file in full, and `<evidence>` keeps only the channel strings of the files the rendered outline
genuinely covers, because their plain calls are already in it. A file is covered when tree-sitter parses it (TypeScript,
TSX, JavaScript, Go), every changed symbol of it is in the outline (none past the symbol cap, none cut off the tail for
the byte budget) and the budget kept what those symbols use, with at least the first lines of each used body. A file the
outline leaves out or trims, and a file with no grammar, keeps the full evidence, and so does every file when the graph is
off or skipped. With the graph off the prompt is unchanged.

## Context

The evidence slice lists call sites of names the added lines call, found by text match, with one line per
definition guess. A catalogue of 21 decisive sites from reference reviews showed 11 inside the diff and 6 that
needed the definition or body of an unchanged function, store or service the changed code uses. A build that
listed the consumers of changed definitions found 0 of the 21 and gained nothing in a paid A/B. Decision 14 of
the flow questions and evidence design already chose vendored tree-sitter as the AST layer and left it unbuilt.

## Decision

1. The graph starts at each changed symbol and lists, in this order: the symbol, the bodies of what its changed
   lines use, the receiver's fields and locks, callers that are not noise, and tests that name it.
2. Parsing uses vendored web-tree-sitter 0.25.10 and official grammar WASM files for TypeScript, TSX and Go,
   under `src/vendor/tree-sitter/`, each pinned by sha256 in a manifest that a test recomputes. The owner asked
   for them on 2026-12-05; they are rows in ADR 0002's table.
3. A language server is used when one is already on the PATH (`gopls` for Go, `typescript-language-server`
   for TypeScript), only for names tree-sitter cannot tie to one definition. Wachiman never installs one, and
   any failure falls back to tree-sitter without failing the review. The server runs in the reviewed checkout,
   which is the pull request's own content, so it gets a scrubbed environment (`PATH`, `LANG`, and a fresh temporary
   `HOME`; for Go also no network, the local toolchain, a private build cache, and the existing module cache read offline), never the job's tokens or keys.
   A server can still run code from that checkout, so `WACHIMAN_CONTEXT_LSP=auto` starts one only in the local review (the
   developer's own checkout); in CI it starts one only with `on`. TypeScript is pinned to the `tsserver.js` installed next
   to the language server, with no plugins, and is not started when there is none outside the checkout; Go runs with cgo
   off; the client sends no `processId`.
4. Names with 50 or more references are dropped, not capped.

## Alternatives rejected

- **Consumers first (the impact-evidence build).** Measured, no gain; it answers "who breaks" when the misses
  needed "what does this call do".
- **ast-grep binary.** About 9 MB per platform and a binary to download per runner; worth it only past about
  four languages.
- **A language server as the only layer.** Not present on most runners, slow to start on large repositories,
  and Wachiman would have to install it.
- **Embeddings or a hosted index.** A service holds the consumer's code; the consumer runs Wachiman with their
  own key and nothing else.

## Consequences

- The npm package grows by about 3.5 MB (TypeScript, TSX, Go grammars and the runtime).
- Index time is added to every review with the switch on; it is logged per review.
- `context-graph.json` sits beside `evidence.json` with a provenance per fact.

## Non-goals

Type inference beyond a language server's answer, cross-repository resolution, persisting the index between
runs, languages other than TypeScript, TSX and Go in this build.

## Reopen when

The gate fails twice on different sets, or a language without a vendored grammar becomes most of the reviewed
pull requests.
