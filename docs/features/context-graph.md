---
title: Context graph
description: An outline built once per review from the parsed head, going from each changed symbol to what its changed lines use, the receiver's fields and locks, callers and tests, placed before every batch's prompt; on by default.
lastVerified: 2026-12-12
paths:
  - src/context-graph/
  - src/syntax/
  - src/evidence.ts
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
   (`src/context-graph/indexable.ts`). Files that fail to parse still contribute.
2. Map each hunk to its enclosing definition, plus definitions removed or added (`changed.ts`). A Go
   interface method signature is `interface_method`, never an enclosing definition. `rankChangedSymbols`
   orders them so the caps drop the least useful first: production functions and methods with a body, one
   per file per round (files with more changed lines first; in a file, most changed lines, edited before
   added, then line); then the rest of production; then tests.
3. For each changed symbol, in this order: the symbol, the bodies of what its changed lines use, the
   receiver's fields and, for a lock-type field (`sync.Mutex`, `sync.RWMutex`, `Mutex`), which methods lock it
   and whether the changed one does; callers that are not noise, production first; tests that name it (files
   matching the language's test pattern). Second-hop definitions and state writers follow within their caps
   (`build.ts`): what a used wrapper of 12 lines or fewer calls; for a repository field a changed condition
   tests, two production writers per field (a field is searched however widely it is read, fewer than 1000 references; it is
   skipped, and the frontier says so, past 20 production write sites), and the same for a Go package `var` or
   TypeScript module-level `let` a changed condition tests; and for a settling call (`delete`, `close`,
   `release`, `complete`, ... in `SETTLE_CALLEE`) anywhere in the changed function whose arguments or guards a
   changed line feeds, up to 4 other production call sites with the 6 lines before each, so a missing guard
   stands out (`guardAsymmetry` and `missingGuards` name the predicates the changed call lacks; a wrapper that
   settles through a method of its own name is not compared). A used symbol the diff adds wholesale is marked
   `(in diff)` with no body, and a body already printed shows `(body shown above)`. A call through a Go
   interface method adds up to 2 production implementations (the language server's, else the index's types that
   hold every method of an interface of two methods or more; test doubles left out), and a used body over 40 lines is a deterministic
   skeleton of about 25 lines (locks, spawns, state writes, store calls, error returns, calls), marked
   `skeleton`.
   The graph also carries `anomalies` (a sibling guard the changed call lacks, a field used without the lock its
   holders take, a value read from shared state and passed to a mutating call across an `await` or an unlock
   while another function (not a constructor) mutates that state) and, per symbol, a `frontier`: a hint wherever the expansion stopped
   (write sites, implementations, sibling call sites, a cut body, the language-server or second-hop budget; 16 per
   symbol, the rest counted in one hint). The yield anomaly counts a call as mutating only when its name is a verb
   such as `set` or `delete` followed by a capital letter or nothing (`SetState`, not `setup`). Both are in
   `context-graph.json` and in the rendered block (step 5).
4. Resolve a name in the same file, then the same package or directory (Go) or the imported module
   (TypeScript: relative and workspace imports, workspace package names and tsconfig `paths`, then directory
   name), then a unique global definition. An ambiguous name goes to the language server, else is listed with
   its candidates' locations only (`resolve.ts`). A Go standard-library member on a receiver of unknown type
   (`Stdin`, `Run`, `String`, ...: `GO_COMMON_UNTYPED_MEMBERS`) is not asked about when no candidate is in
   the same file or package. Each fact carries its provenance, `ast` or `lsp`.
5. Render the outline (`render.ts`): lines cut to 160 characters, bodies to 40 lines, the block to
   `WACHIMAN_CONTEXT_GRAPH_BYTES`. The block opens with `<structural-anomalies>`, one line per anomaly with the
   places that disagree; the section is never trimmed, and a symbol an anomaly names is ranked first so the
   symbol cut cannot drop it. Per symbol, a guard-asymmetric sibling call site carries a
   `guard asymmetry: no <predicate> before the call` line, a concrete implementation of an interface method is
   marked `(implements Iface.Method)`, a compressed body is marked `(skeleton)`, and each frontier hint is an
   `unexpanded:` line with its place, so the reviewer knows where to read on. A skeleton is short by design and is not also marked as cut; the `unexpanded:` line says where the rest is. The section's own tags are the engine's: only the repository text between them is defanged. Without the used list, concrete implementations stay, because they are what the call runs. Over budget, routine detail goes
   first, in this order: tests, callers, receiver fields, helper bodies cut to 20, 10 and 5 lines, second hops
   past the first 8 symbols, sibling sites with no asymmetry, helper bodies to 2 lines and then none, the
   remaining second hops. Only then does the outline give up what the graph computed: state writers past the
   first 8 symbols, the bodies of state writers and implementations (10, 4, 0 lines), the used list (implementations
   stay), the `unexpanded:` lines, the remaining state writers, sibling sites, receivers, removed rows and trailing
   symbols. Caps: symbols 24, uses 8, callers 6, tests 5, fields 24, language server questions 20, second hop 6,
   anomalies 24 (`DEFAULT_GRAPH_CAPS`).
6. The block goes before every per-part block of each prompt, and the prompt tells the reviewer to start from
   it and read by line range what it still needs, instead of every changed file in full. The verifier gets the
   same block after its diff. `context-graph.json` is written beside `evidence.json` with a provenance per
   fact, and each review logs `context graph: N symbol(s), index X ms …` (`run.ts`).
7. With the graph on, a pull request larger than one batch groups files by graph proximity
   (`src/context-graph/affinity.ts`, `affinity` in `src/engine.ts`); a small one keeps one batch.
8. The same syntax index serves `memory check`, which asks whether an entry's named symbols exist
   (`src/memory/ast-assist.ts`).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_CONTEXT_GRAPH` / `context_graph` | on | `local --context-graph` / `--no-context-graph`, then the variable, then `context_graph` in `.wachiman.yml`, then on. Both modes | The outline is built and added; evidence is trimmed for covered files | When its gate fails (see Decisions) |
| `WACHIMAN_CONTEXT_GRAPH_BYTES` | `24576` | Environment; only with the graph on | The byte budget of the rendered block | Not planned |
| `WACHIMAN_CONTEXT_LSP` | `auto` | Environment; only with the graph on | See [context graph language server](context-graph-lsp.md) | Not planned |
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
  consumer runs Wachiman with their own key and nothing else). *Reopen when:* a language without a vendored
  grammar becomes most of the reviewed pull requests, or a PR in Python, Java or Rust enters a benchmark set
  (add its grammar).
- **The anomaly section is never trimmed, and routine helper bodies go before the facts the graph computed.**
  The computed contradictions (anomalies, state writers, guard-asymmetric siblings, concrete implementations) are what
  the reviewer cannot get by reading a hunk; a helper body is easy to read again with a range read, and an
  `unexpanded:` line says where. The prompt asks Patrol to reconcile every listed anomaly
  (`reviewTaskV2(true)`; `reviewTaskV2(false)` and the graph-off prompts are unchanged). Under the budget the trim goes
  in this order: test bodies, callers, receiver fields, routine body lines (20, 10, 5), routine second hops past the
  first 8 symbols, sibling callers without a guard asymmetry, remaining routine bodies and second hops, state writers
  past the first 8 symbols, state writer and implementation bodies, used definitions (concrete implementations stay),
  `unexpanded:` breadcrumbs, then the rest of the writers, sibling callers and receiver fields. A test or generated
  symbol an anomaly names survives the non-production drop, and counts in the omitted rows if the symbol cap cuts it.
  *Rejected:* trimming the
  outline uniformly (it cut the writers and sibling sites the anomalies point at before the bodies around them).
  *Reopen when:* a block with an anomaly section regularly exceeds the byte budget on its own (the section's
  size, not its priority, is the problem).
- **Names with 50 or more references are dropped, not capped:** 420 of 625 listed sites were under such names.
- **On by default before its gate ran.** The owner turned it on on 2026-12-06; the gate is a check on the
  default, not a condition for it, as for the [verifier](verify.md). *Reopen when:* the gate fails twice on
  different sets ([gate](../research/2026-12-12-context-graph-record.md#gate)).
- **Out of scope:** type inference beyond a language server's answer, cross-repository resolution, persisting
  the index between runs, languages other than TypeScript, TSX (with JavaScript) and Go.

## Gotchas

- JavaScript, JSX, MJS and CJS files are parsed with the TSX grammar (`EXTENSION_LANGUAGE` in
  `src/syntax/parser.ts`).
- About 0.9% of TypeScript files carry ERROR nodes; do not gate on `hasError`.
- `WACHIMAN_DUMP_PROMPTS` exists because a critique could not tell which block produced a catch. The files hold
  the diff: keep the directory out of anything you publish.
- Index time is added to every review with the graph on.
