# The recall roadmap (waves 0 to 2): the record

This page keeps the recall roadmap of 2026-12-06, a five-file plan written as a draft beside the design pull
request [#340](https://github.com/niway-dev/wachiman/pull/340) ("do not merge until measured"). Every change
it specified is on `main`, often in a different shape; the plan was deleted and its baselines, root causes,
designs, run commands and gates live here. The shipped rules are in the feature docs linked from each
section. Code wins over this page.

## Baseline and rules

`fresh4` is 4 agent-orchestrator pull requests with 8 important defects, scored by a blind Sonnet judge:

| Arm | Important defects found | Cost per PR |
| --- | --- | --- |
| `patrol` | 2 of 8 (+1 partial) | ~$0.37 |
| `detective` | 5 of 8 (+1 partial) | ~$1.45 |
| Pullfrog (Opus 5.5) | 2 of 8 (+2 partial) | ~$1.56 |
| `split patrol` (2026-12-05, rejected) | 3 of 8 (+2 partial) | ~$0.48 |

- Naming: police names only (`patrol`, `detective`, `K9 unit`, `squad`, `judge`)
  ([naming record](2026-12-11-naming-record.md#police-names)).
- Every new capability opt-in and off by default ([opt-in rule](../features/repository-settings.md#decisions)),
  zero new dependencies ([runtime and dependencies](../features/runtime-and-dependencies.md)), and every paid
  run sequential, blind-judged and counted from the TSV.
- Waves: wave 0 ($0 fixes to the context graph and K9), wave 1 (recall levers: the `settle` unit, mandatory
  coverage, a lead detective; and a multi-family Codex ensemble), wave 2 (new capabilities: local execution,
  installed dependencies, invariant memory).

## How the roadmap ran each step

0. Prepare a worktree from `origin/main`, never build on `main`.
1. Wave 0 offline gate ($0, before any paid benchmark): `bun test`, then
   `bun scripts/context-graph-preview.ts --repo <clone> --base <sha> --head <sha> --lsp auto --bytes 24576` on
   every target pull request, checking the printed `<context-graph>` text, not only the counts: `gopls` reports
   0 errors and resolves local ambiguous names (with any cached Go toolchain in `GOMODCACHE`, `GOPROXY=off`);
   no Go standard-library member (`Stdin`, `Dir`, `Env`, `Run`, `String`) under `ambiguous:`; production
   functions and methods (never test helpers, constants or one-line interface methods) hold the top symbol
   slots, round-robin across changed production files; wholesale-added functions marked `(in diff)` and
   shared callees printed once; `siblingCallers` shows pre-call guards on destructive or completion callees,
   and `stateWriters` shows external writers of condition fields.
2. The context graph benchmark (paid, serial, blind-scored), always with `--result-version 2` (per-finding
   `sources`) and `WACHIMAN_DUMP_PROMPTS`: a patrol baseline with `WACHIMAN_CONTEXT_GRAPH=0`, then patrol with
   `WACHIMAN_CONTEXT_GRAPH=1 WACHIMAN_CONTEXT_LSP=auto`, each as
   `wachiman local --repo-dir <wt> --base <sha> --mode patrol --format json --result-version 2 --output <file>`.
3. Wave 1 experiments, each behind its switch: detective with `WACHIMAN_LENSES=all+settle`; detective with
   `WACHIMAN_K9_COVERAGE=1`; patrol with `WACHIMAN_EXP_LEAD=1`; detective with `WACHIMAN_EXP_LOCAL_CODEX=1
   WACHIMAN_K9_PROVIDERS="outside=codex:gpt-6.1-sol"`; all with the graph on.
4. Wave 2 experiments: detective with `WACHIMAN_READ_DEPS=1`; detective with `--exec`;
   `wachiman memory seed --invariants --at <base-sha> --repo-dir <clone>`.

Since version 2 the `detective` mode is retired (the K9 units run through `WACHIMAN_LENSES`,
[patrol](../features/patrol.md)), `WACHIMAN_EXP_LEAD` is the older name of `WACHIMAN_ADAPTIVE_SQUAD`, which is
on by default ([adaptive squad](../features/adaptive-squad.md)), and `WACHIMAN_READ_DEPS` is on by default for
`wachiman local` ([repository settings record](2026-12-12-repository-settings-record.md#exceptions-on-main)).

## Decision gates (none recorded as run)

| Gate | Keep or promote when | Otherwise |
| --- | --- | --- |
| Wave 0 offline | `gopls` 0 errors; decisive symbols in `<context-graph>`; `bun test` green | Fix before spending tokens |
| Context graph | patrol with the graph at 4 of 8 or more, at most 1.5x patrol's cost | Record in a research note; keep off by default |
| `settle` unit | at least 1 defect on `9194` and at least 1 unseen defect on a held-out set, at most 1 false per PR | Keep experimental or drop |
| Lead detective (`squad`) | at most 20% escalation on 10 clean PRs (0 false alarms) and 5 of 8 on `fresh4` or 4 of 13 on `t3code` | Tune the gate or drop |
| Sonnet + Codex ensemble | at least 1 more important defect than Sonnet-only `detective` across 2 runs, at most 1 extra false | Keep opt-in only |
| Wave 2 (`--exec`, dependencies, invariants) | a measured held-out recall gain with 0 security-policy regressions | Keep local opt-in only |

The context graph gate is also in the [context graph record](2026-12-12-context-graph-record.md#gate), the
squad gate in the [adaptive squad record](2026-12-12-adaptive-squad-record.md#decision-gates-not-run) and the
Codex gate in the [K9 units record](2026-12-12-k9-units-record.md#decision-gate-not-run). The graph and the
squad shipped on by default before their gates ran.

## Wave 0: free fixes

Three zero-token fixes found by offline inspection of `previewContextGraph` and `src/engine.ts` at `0f4e6cd`.
Changes 1 and 2 shipped in [PR #404](https://github.com/niway-dev/wachiman/pull/404) and
[PR #405](https://github.com/niway-dev/wachiman/pull/405); the rules are in
[context graph](../features/context-graph.md) and [its language server](../features/context-graph-lsp.md).

**Change 1, `gopls` errors, Go standard library, external answers** (branch
`fix/context-graph-lsp-and-stdlib`; `lsp/client.ts`, `resolve.ts`, `build.ts`, `run.ts`). Root causes:

1. `languageServerEnv()` forced `GOTOOLCHAIN=local` with the host `go`; when `go.work` or `go.mod` asked for a
   newer Go already cached as `$GOMODCACHE/golang.org/toolchain@v0.0.1-go<ver>.<goos>-<goarch>`, `go list`
   failed while `gopls` still answered `initialize`: 0 definitions, 100% silent errors.
2. The server process ignored stderr (`stdio: ["pipe", "pipe", "ignore"]`) and `LspStats` dropped the error.
3. `resolve.ts` had JavaScript globals only, so untyped Go members (`cmd.Stdin`, `cmd.Dir`, `cmd.Env`,
   `cmd.Run`, `buf.String`) produced fake ambiguous entries and burned the 20-question budget.
4. `askResolver` treated a location outside the root (standard library, `node_modules`) as a failed lookup and
   still listed repository candidates under `ambiguous:`.

Specified: pure `requiredGoVersion` and `cachedGoToolchain` with zero network (`GOPROXY=off`,
`GOTOOLCHAIN=local`, `CGO_ENABLED=0` kept); `goWorkspaceRoots` for monorepos without a root `go.work`; a cold
first-request timeout of 8,000 ms beside the 2,000 ms later one (`firstRequestTimeoutMs`); stderr drained
into a bounded 1 KB buffer with `LspStats.lastError` logged when errors occur; `Resolver.definition()`
returning local, external or null; a `GO_COMMON_UNTYPED_MEMBERS` stoplist applied only to a qualified,
untyped, non-imported Go member with no candidate in the same file or package; outside-root locations
classified external and dropped; the log line `answered X local + Y external of Z ambiguous name(s)`.
Acceptance: `bun test src/context-graph/ src/syntax/`, and an offline preview on Go pull requests needing a
cached toolchain with 0 errors and no standard-library member under `ambiguous:`. All built.

**Change 2, ranking, de-duplication, state writers, sibling callers** (branch
`fix/context-graph-selection-and-depth`, stacked on change 1; `syntax/queries.ts`, `syntax/index.ts`,
`changed.ts`, `build.ts`, `render.ts`). Root causes:

1. `changedSymbols()` sorted by path and the cap of 12 symbols dropped the tail: on a 21-file Go pull request
   11 of 12 slots went to one-line constants and interface method signatures, dropping every behavioral
   function in files starting with `v`; on a TypeScript pull request test helpers and constants dropped the
   changed handlers later in the file.
2. Wholesale-added symbols were printed again under `uses:`, and shared callees several times.
3. A single hop missed external writers of fields checked in changed `if` guards and never compared sibling
   callers' guards on destructive or completion calls.

Specified: Go `method_elem` as `interface_method`, out of `enclosingDef` and `methodsByContainer`;
`rankChangedSymbols` with tier 0 (non-test function or method with a body, `endLine - startLine >= 2`,
round-robin by file, files by tier-0 changed lines descending, then changed lines, modified before
wholesale, then start line), tier 1 (production types, structs, interfaces, constants, variables, one-line
helpers), tier 2 (test symbols); the symbol cap raised from 12 to 24, letting the 24 KB render trim from the
tail; `UseFact.inDiff` for a wholesale changed symbol and a `renderedUses` set so a shared callee prints once
with `(body shown above)`; up to `hop2 = 6` per graph, expanding 1-hop delegators of 12 lines or fewer and,
for rare struct fields (under `commonRefs`) tested in changed conditions, up to 2 external production
writers; `siblingCallers` for a tier-0 symbol calling a `SETTLE_CALLEE` (`Delete*`, `Remove*`, `Clear*`,
`Complete*`, `Finish*`, `Close*`, `Drop*`, `Reset*`, `Release*`, `Mark*`, `Resolve*`, `Purge*`, `Cancel*`,
`Forget*`): up to 4 sibling production call sites with up to 6 lines of preceding guard context.
Acceptance: `bun test src/syntax/ src/context-graph/`, and an offline preview with production handlers,
`siblingCallers` and `stateWriters` inside the 24 KB budget. Built; the code's `SETTLE_CALLEE` also matches
`evict` and `destroy`, and the print-once set is not named `renderedUses`.

**Change 3, K9 findings outside the batch and K9 on ties** (branch `fix/k9-findings-and-dedupe`;
`src/engine.ts`, its tests and `src/review-core.fake.test.ts`). Root causes: `buildK9Prompt` asked K9 for
defects on "code the diff now reaches", yet `batchFileFindings` dropped every finding outside the batch's
files, although posting already supported `anchor: "outside"`; and `dedupeFindings` kept the first of equal
path, line, topic and severity, so patrol, which came first, overwrote a deeper `k9:*` finding. Specified:
keep a finding in the batch's files, or in an unchanged file whose line exists inside the head (rejecting
`..` traversal and out-of-range lines); drop one on another batch's changed file or a missing path or line,
logging the counts; on a severity tie prefer `k9:*` over `prompt` over `patrol` over `engine` (unsourced
counts as `patrol`), then higher confidence, then the first; union the sources in arrival order without
mutating the inputs. Acceptance: fake-provider tests for an unchanged file kept as `outside`, another
batch's file dropped and logged, `../` dropped, and `k9:*` beating `patrol` while keeping
`sources: [patrol, k9]`. Built, but the tie order shipped differently (confidence before the narrower call,
the engine's notice above patrol): see the [finding sources record](2026-12-12-finding-sources-record.md#the-tie-order-against-the-roadmap).

## Wave 1: the `settle` unit and mandatory coverage

Branch `feat/k9-settle-and-coverage`, both switches off by default (`WACHIMAN_LENSES=all+settle`,
`WACHIMAN_K9_COVERAGE=1`). Built: [patrol](../features/patrol.md#modes--flags) and the
[K9 units record](2026-12-12-k9-units-record.md).

- `settle` ("released or marked done too early") sits in `EXPERIMENTAL_K9_UNITS`, so the default units stay
  three until it passes its gate. It inspects every delete, clear, release or completion of a protective
  record (journal or outbox row, retry marker, lock or lease, queue entry, dirty or in-flight flag), proves
  whether the protected work is safe on every path including a crash or restart between steps, and compares
  sibling callers' guards (paired with wave 0's `siblingCallers` and `stateWriters`). An `applies` trigger
  skips batches with no delete, clear, release, complete, close, reset or cancel token, so pure UI or copy
  batches cost nothing; the shipped `SETTLE_TRIGGER` matches a longer list.
- `checked_sites` (the "premature closure" gap): with the switch on, K9 calls get a schema with a required
  `checked_sites` list (`symbol`, `path`, `line`, `worst_case`, `outcome`, `evidence`, compatible with Codex's
  strict JSON schema), one row per changed production function, up to 15, before returning no findings;
  `safe` must cite the exact preventing `file:line`. Never posted in a comment; counted for audit (the code
  counts the rows in the log).
- Gate against overfitting: catch at least 1 of the two `9194` journal defects (the mechanism), and at least
  1 new real defect on an unseen set (`t3code` escaped bugs or 4 fresh unseen pull requests) with at most 1
  false positive per pull request and at most $0.45 incremental cost per pull request.

## Wave 1: the lead detective

Branch `feat/lead-detective-squad`, `WACHIMAN_EXP_LEAD=1`, files under `src/squad/` (`gate.ts`,
`prompts.ts`, `run.ts`). It shipped as the [adaptive squad](../features/adaptive-squad.md), on by default;
the evidence (3 of 13 new `t3code` bugs per repetition, 0 likely-wrong alarms, $0.79 a review, escalation on
26 of 26 runs, `wachiman-benchmarks#72`) and how the shipped gate differs are in the
[adaptive squad record](2026-12-12-adaptive-squad-record.md#gate-design-versus-the-roadmap).

Designed gate, layer 1 ($0, `src/squad/gate.ts`): skip the lead when the pull request has 0 changed tier-0
production symbols, or fewer than 20 production lines with 0 structural signals, or none of: an unheld
receiver lock, `siblingCallers` or `stateWriters` in the graph; an open patrol contract (or a closed one
noting a window, race or loss); a fired data-path question; 150 or more changed production lines or parser,
regex or state-machine tokens. Layer 2: `LEAD_SCHEMA` with `maxTurns: 10`, `escalate: boolean` instead of a
subjective danger score, and up to 3 tasks (capped in code), each naming a `start` (`file:line` in the diff)
and an `other_side` (a symbol or file outside that hunk), with a falsifiable `question` and `hypothesis`.
Specialists run in parallel sharing the cached graph prefix and answer `breaks`, `safe` or `cannot_tell`;
only `breaks` with a valid head `file:line` becomes a finding (`squad:specialist`, `outside` allowed).
Designed evaluation: on 10 clean pull requests at most 20% escalation, 0 false positives and at most $0.08
extra per clean pull request; 5 of 8 on `fresh4` and 4 of 13 on `t3code` at lower cost than fixed
`detective`.

## Codex fixes and the ensemble

Observed with `gpt-6.1-sol` on `fresh4`: on pull request `9298`, Codex ran 56 turns ($0.57), traced the
exact `catalogCacheMu` mutex-wait defect into a closed `contracts` entry ("The mutex wait cannot be canceled
by the request") and returned no findings. And `CodexProvider.run()` set an error result without `errorText`
or `providerError`, so a quota or rate limit looked like a crash.

Fixes (branch `fix/codex-findings-and-errors`), built in `src/providers/codex.ts`: when the prompt asks for
`contracts`, a reporting rule that an established unhandled failure, race, unbounded or uncancellable wait or
lost state is never left only in `contracts`; and, for an error that is not a timeout, `errorText` from the
failure or the stderr tail and `providerError` from `classifyProviderError`, as Claude Code does
([Codex provider](../features/codex-provider.md#contracts)).

Ensemble (branch `feat/detective-multi-provider`, local opt-in): instead of a second full review, split the
per-batch calls across two families at about the same call count: patrol, `between` (and `settle`) on the
primary (Claude Sonnet 5.5, sharing the cached graph prefix); `outside` and/or `twice` on
`codex:gpt-6.1-sol` through `WACHIMAN_K9_PROVIDERS`; K9 prompts force `contracts: []`, so Codex cannot bury a
defect there. Engine design: an optional `k9Providers` map in `CoreDeps`, refused with a usage error outside
`wachiman local` to keep the single-vendor CI trust of `SECURITY.md`; a 300 s cap on Codex K9 calls (no
`--max-turns`); fall back to the primary for that unit on `rate_limit`, billing or quota, or any error;
`callSource()` stamps `k9:<id>` with provider and model. Built: [Codex provider](../features/codex-provider.md).
Gate: at least 1 important defect on `fresh4` that Sonnet-only `detective` misses across 2 runs, at most 1
extra false positive, controlled Codex quota.

## Wave 2: new capabilities

Aimed at the 33 or more of 108 catalogued misses that no prompt or static graph alone closes (11 need
execution, 11 an outside library or protocol rule, plus repository-specific invariants). All execution and
external reads local-only and opt-in, under `SECURITY.md` and the
[consent rule](../features/local-review.md#decisions); never in GitHub Actions. Recommended order: installed
dependencies, then invariant memory (works locally and in CI), then `--exec`, then web fetch only if external
CLI or specification misses stay significant.

- **7A, `wachiman local --exec`.** Designed: rejected in CI; developer-authored commits (`git user.email`)
  unless `--trust-head`; an isolated temporary worktree or copy with a scrubbed environment (`env -i`,
  `GOPROXY=off`, `GOTOOLCHAIN=local`, `CGO_ENABLED=0`, `npm_config_offline=true`, `BUN_INSTALL_OFFLINE=1`, no
  API keys or GitHub tokens, `unshare -rn` when available on Linux); never unrestricted `Bash`, only `bun test`,
  `bun -e`, `go test -run`, `node -e`, `vitest`, `pytest`, 30 s per command, at most 5 per call; caller a
  dedicated `repro` unit or lead specialists, for parsers, regexes, validation or state machines (for example
  a delimiter bug like `9309-i03` reproduced with a counterexample). Built as the `repro` unit
  ([bounded local execution](../features/exec.md)); differences: no `unshare` (rejected there), `go test`
  without a forced `-run`, the cap of 5 is a prompt instruction, and no lead specialist runs commands.
- **7B phase 1, installed dependencies** (`WACHIMAN_READ_DEPS=1`, zero network). Designed: reuse
  `SyntaxIndex.importsByFile` (from #396) for up to 8 external packages the diff imports; pass only their
  directories (`<repoDir>/node_modules/<pkg>`, or `$GOMODCACHE/<module>@<version>` from `go.mod`) through
  `ProviderRequest.addDirs`; verify upstream behavior (for example Lexical transform loops in `9309-i01`)
  without network or execution. Built, on by default for `wachiman local`
  ([configuration](../configuration.md)).
- **7B phase 2, `wachiman local --allow-web-fetch`.** Designed: read-only `WebFetch`, capped at 3 fetches per
  call, for specifications or CLIs missing from installed packages (CommonMark, a pinned external CLI), with
  a banner when active. Built; the cap is a prompt instruction, not a tool limit ([cli.md](../cli.md)).
- **7C, `kind: "invariant"` memory.** Designed: `MemoryKind` gains `invariant` beside `convention` and
  `exception`; unlike an exception (which mutes) it states a positive requirement with a `scope`, a
  `holds while` file and the fix commit as `evidence`; matching entries go to patrol and K9 prompts under
  `## Repository invariants (violations are bugs, severity "fix" or higher)`;
  `wachiman memory seed --invariants --at <commit>` mines `git log <at> --no-merges
  --grep='^fix\|revert\|bug\|race\|leak\|crash' -n 80` strictly before `<at>` (leak-free for benchmarks),
  keeps focused commits (1 to 5 files, at most 120 changed lines) and rejects rules that name no concrete
  symbol or pattern present at `<at>`. Built ([repository memory](../features/repository-memory.md)).

## Status unclear (owner to confirm)

- None of the six gates above is recorded as run. The graph and the squad shipped on by default and
  `WACHIMAN_READ_DEPS` on for local reviews without them. Is the version 2 beta measurement meant to stand in
  for any of these gates?
