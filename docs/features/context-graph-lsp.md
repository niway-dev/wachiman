---
title: Context graph language server
description: The context graph may ask a language server already on the PATH about names tree-sitter cannot tie to one definition, in a scrubbed environment, locally by default and in CI only when asked.
lastVerified: 2026-12-12
paths:
  - src/context-graph/lsp/
  - src/context-graph/run.ts
---

## What it does

Tree-sitter cannot resolve every name: overloads and some imports need a type checker. When `gopls` (Go) or
`typescript-language-server` (TypeScript) is already on the PATH, the [context graph](context-graph.md) asks it
`textDocument/definition` for the names tree-sitter could not tie to one definition, and marks those facts
with provenance `lsp`. For a call that lands on a Go interface method it also asks `textDocument/implementation`,
for the concrete methods behind it. The same safeguards apply (the question budget, the give-up after three
timeouts, no path outside the repository), and implementation questions have a budget of their own. Without a
server the index finds the implementations. A review never installs a server (only `wachiman lsp install`, or the
workflow's `context_lsp: "on"`, puts the TypeScript one on disk), and any failure falls back to tree-sitter without
failing the review.

## How it works

1. With the graph on, `src/context-graph/run.ts` decides from `WACHIMAN_CONTEXT_LSP` and the mode whether a
   server may start, and starts one per language at most once per review, in the reviewed checkout.
2. Only ambiguous names are asked, at most 20 questions per graph (`resolverCalls` in `DEFAULT_GRAPH_CAPS`), and interface-method calls at most 8 more (`implementationCalls`).
3. The server has 10 seconds to start; the first request waits up to 8 seconds and every later one 2 seconds
   (`src/context-graph/lsp/client.ts`). After three timeouts in a row (`MAX_CONSECUTIVE_TIMEOUTS`) it is not
   asked again. Failures are logged; the server is killed at the end of the review.
4. The client is JSON-RPC over stdio with `Content-Length` framing, written by hand (`lsp/jsonrpc.ts`),
   because the architecture's library rule allows no library for it.
5. Go: `requiredGoVersion` reads the `go` directive of the root `go.work`, else the highest of the `go.mod`
   files nearest the changed Go files, else the root `go.mod`. `cachedGoToolchain` then looks for a toolchain
   the `go` command already keeps in the module cache (`golang.org/toolchain@v0.0.1-go<version>.<goos>-<goarch>`):
   the exact version, else the lowest above it. Nothing is downloaded. `goWorkspaceRoots` gives `gopls` the
   root when it has a `go.work` or `go.mod`, else the modules holding the changed files (Go code under
   `backend/`), else the root; locations stay relative to the root.
6. An answer outside the root (`..` or an absolute path: the standard library, `node_modules`) is `external`
   and the name is dropped, never listed as an ambiguous repository candidate (`run.ts`, `build.ts`).
7. The last 1 KB of the server's stderr is kept (`STDERR_TAIL_BYTES`); with errors, the log line
   `answered X local + Y external of Z ambiguous name(s)` carries the last error.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_CONTEXT_LSP=auto` | `auto` | Environment only; matters only with the graph on | A server starts only in `wachiman local`, on the developer's own checkout; none in CI | Not planned |
| `WACHIMAN_CONTEXT_LSP=on` | off in CI | Environment only | A server may start anywhere, CI included | Not planned |
| `WACHIMAN_CONTEXT_LSP=off` | — | Environment only | No server starts. Any other value is a usage error (exit 2) | Not planned |

## Contracts

- **Scrubbed environment:** the server runs in the reviewed checkout, which in CI is the pull request's own
  content, with only `PATH`, `LANG`, and a fresh temporary `HOME` and `TMPDIR`. Go also gets no network
  (`GOPROXY=off`), the local toolchain (`GOTOOLCHAIN=local`), cgo off, `-mod=readonly`, a private `GOPATH`
  and build cache, and the existing module cache read offline (`languageServerEnv`). Never the job's tokens
  or keys.
- **Pinned TypeScript:** the server uses the `tsserver.js` installed next to it, outside the checkout, with no
  plugins; it does not start when there is no such `tsserver.js` (`trustedTsserver`).
- **No `processId`:** the client sends none in `initialize`.
- **Managed TypeScript server:** when `typescript-language-server` is not on the PATH, the client uses the one in
  `<WACHIMAN_HOME>/tools/lsp` (`src/context-graph/lsp/install.ts`), installed only by `wachiman lsp install` or by the
  workflow step of `context_lsp: "on"`, with `bun add --exact --ignore-scripts` of the pinned
  `typescript-language-server` and `typescript`. That directory is outside every checkout, so the pinned-TypeScript
  rule above still holds, and a managed binary is never sent through the version-manager shim lookup.

## Decisions

- **A language server is optional, used only where tree-sitter is ambiguous.** It resolves overloads and
  imports tree-sitter cannot, but it is not guaranteed on a runner, and installing one would be a dependency.
  *Rejected:* a language server as the only layer (absent on most runners, slow to start on large
  repositories, and Wachiman would have to install it).
- **`auto` starts one only locally.** A server can still run code from the checkout it is started in, so in
  CI, where the checkout is a pull request's content, it starts only with `on`. Besides
  `wachiman local --exec`, this is the one way the head's code can run
  ([SECURITY.md](../../SECURITY.md#what-from-the-head-is-executed-and-what-is-read)). *Reopen when (proposed):*
  a server is shown to run checkout code despite the scrubbed environment, or CI runs need its answers.
- **The install is an explicit command, never part of a review.** A server runs on a pull request's content, so
  putting one on disk is the owner's act: `wachiman lsp install`, or `context_lsp: "on"` in a repository's
  workflow (default `auto`, no install). In the workflow the cache is restored before the install and saved right
  after a good one, before the review, so a failed install or anything the review does is never cached.
  *Rejected:* installing on first use (a review would reach the npm registry unasked), and a tarball table
  (transitive npm dependencies make it costlier to keep than a pinned `bun add`). *Reopen when:* a server is shown
  to run checkout code despite the scrubbed environment, or `gopls` needs the same treatment.
## Gotchas

- The first request waits 8 seconds, not 2: it makes the server load the package of the opened file (`gopls`
  with an empty build cache).
- With `GOTOOLCHAIN=local` and a host `go` older than the checkout asks for, `go list` fails while `gopls`
  still answers `initialize`, so every definition came back empty and the errors were silent (stderr was
  discarded). The cached-toolchain lookup and the stderr tail exist for that
  ([recall roadmap record](../research/2026-12-12-recall-roadmap-record.md#wave-0-free-fixes)).
- A TypeScript checkout whose only `tsserver.js` is inside it gets no language server: the checkout's own
  TypeScript is untrusted.
