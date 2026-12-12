# Execution plan — Context graph quality, signal accuracy, and managed TypeScript LSP

Base commit `c1311c95` on `main`. Plan branch `plan/context-graph-quality`; it never merges.

## Problems

A blind `fresh4` comparison of Patrol v2 with `--context-graph` on vs off (`v2.0.0-beta.1`) showed that the graph cuts review turns sharply (e.g., PR 9309 batch 1 dropped from 16 turns to 3, and total spend dropped from $4.59 to $4.13 across 4 PRs), but caught fewer defects (2/8 + 3 partials vs 4/8). Auditing all 4 `fresh4` context graphs on `c1311c95` exposed five concrete defects in the graph pipeline:

1. **Test and generated files consume the 24 KB budget and LSP quota.** `factsFor` (`src/context-graph/build.ts:330-415`) expands `uses` (up to 8 callees x 40 lines) and spends `resolverCalls` (global cap 20) on tier-2 test symbols. On PR 9298, one changed test (`TestOpenCodeV2CatalogKeyIsImportedThroughItsCLI`) contributed 174 of 253 `useBodyLines` (69%), pushing the outline to 26,944 bytes so `render.ts:232-246` stripped `tests` and `callers` from all production symbols before dropping the test. Meanwhile `indexable.ts:6` misses `*.sql.go` (sqlc), and `changed.ts:203` ranks changed generated files as tier-0 production logic (4 generated symbols on PR 9194, contributing to 58,328 untrimmed bytes crushed to `used bodies cut to 2 lines`).
2. **Struct field reads and built-in members starve LSP and flood `ambiguous`.** `build.ts:378` discards `target.kind === "field"` after resolution, yet `resolve.ts:236` keeps `field` definitions for qualified lookups and `build.ts:364` calls `askResolver` on ambiguous struct fields before discarding them. On PR 9194, fields (`Attempts`, `Stage`, `Mode`, `SessionID`, `sendMu`, …) and `database/sql` methods (`QueryContext`, `Next`, `Scan`, `ExecContext`) generated 48 ambiguous entries and burned the 20 `gopls` calls before real methods (`HasLiveChatController`, `DeleteSessionVersionMove`) could be resolved. For TypeScript/JavaScript, `resolve.ts` has no counterpart to `GO_COMMON_UNTYPED_MEMBERS`, producing `ambiguous` noise for `.join`, `.find`, `.push`, `.replace`, `.test`, `.focus`, `.select` and DOM/property reads (`pullRequest.number`, `clipboardData`, `files`) on PRs 9265 and 9309.
3. **False-positive `stateWriters` and `unheld lock` danger signals.** `stateWritersFor` (`src/context-graph/build.ts:470-530`) matches guarded field names across every struct in the repository without checking the receiver type or package, pulling `hermes.go:219` (`binaryIdentity.modTime`) into PR 9298 and `lifecycle/reactions.go:1154` (`reactionPayload.Attempts`) into PR 9194. `lockInfo` (`src/context-graph/build.ts:609-638`) flags a field as lock-guarded if even one lock-holding method mentions it anywhere and scans the entire changed method body rather than its changed lines, firing false danger signals on immutable fields (`dataDir` / `keysMu` in PR 9298; `store` / `findMu` in PR 9194).
4. **Prompt framing invites attention anchoring.** `reviewTaskV2(true)` (`src/prompt-v2.ts:69-72`) warns about missing or truncated graph entries, but does not tell the reviewer that `<context-graph>` is a callee-reading shortcut rather than an exhaustive risk list, contributing to early dismissal of diff-local state sequences and error/lock paths.
5. **No managed TypeScript LSP path in local or CI.** `startLanguageServer` (`src/context-graph/lsp/client.ts:336-349`) only checks `PATH`, so machines without global `typescript-language-server` (including `goodspeed`) fall back to tree-sitter only on TypeScript PRs, with no explicit installer command, no `doctor` visibility, and no opt-in CI workflow support.

What already works and must not regress: deterministic byte-stable rendering, `<evidence>` `coveredFiles` coordination, graph-off byte-for-byte golden prompts, zero runtime dependencies in `package.json` (ADR 0002), and the strict security rule in `docs/on-your-machine.md` that LSP never executes `node_modules` from inside the reviewed checkout.

## Objective

Keep `<context-graph>` enabled by default in v2 while making its 24 KB outline, 20-question LSP budget, and adaptive-squad danger signals clean and accurate across Go and TypeScript, and add an explicit opt-in managed TypeScript LSP path (`<WACHIMAN_HOME>/tools/lsp`) for both local CLI and CI workflows.

## Shared invariants

- **Never execute code from the reviewed checkout.** `trustedTsserver` (`src/context-graph/lsp/client.ts:275-295`) continues to reject any `typescript-language-server` or `tsserver.js` inside `root`, and `WACHIMAN_CONTEXT_LSP=auto` stays `off` in CI.
- **Zero new runtime dependencies in `package.json` (ADR 0002).** All engine, CLI, and LSP installer modules use Node/Bun built-ins only (`test/dependencies.test.ts` stays green).
- **Deterministic, pure graph building and rendering.** `buildContextGraph` and `renderContextGraphWithMeta` remain deterministic and byte-stable on repeated calls.
- **Graph-off prompt invariance.** `WACHIMAN_CONTEXT_GRAPH=0` keeps existing golden prompts byte-for-byte unchanged (`src/engine.context-graph-prompt.test.ts`, `src/lean-prompt-v2.fake.test.ts`).
- **Workflow parity and skip gates.** Any edit to `.github/workflows/review.yml` regenerates `wachiman-platform.yml` and `review-platform.yml` via `bun scripts/generate-wachiman-platform.ts` and keeps `test/wachiman-platform.test.ts` and `test/workflow-gate.test.ts` green.

## Decisions for the owner

| Issue | Decision | Default | Alternative |
| --- | --- | --- | --- |
| 05 | Managed TypeScript LSP package pin version and install mechanism | Pin exact `typescript-language-server` + `typescript` versions in `src/context-graph/lsp/install.ts`, installed into `<WACHIMAN_HOME>/tools/lsp` via `bun add --exact` (no scripts: `--ignore-scripts`) on explicit `wachiman lsp install` or CI `context_lsp: "on"` | Download pre-built tarball with SHA-256 table like `src/ripgrep.ts` (heavier to maintain because `typescript-language-server` has transitive npm deps) |
| 05 | CI workflow input name and default in `.github/workflows/review.yml` | Input `context_lsp` (`string`, default `"auto"`, values `"auto" | "on" | "off"`), installing TS LSP only when `inputs.context_lsp == 'on'` | Boolean input `install_ts_lsp` (`default: false`) |

The default applies unless the owner vetoes it in a PR comment.

## Layers

Cook executes these layers in order (`01` -> `05`) using `cs-cook`. Each layer is one PR with globally unique stable criterion IDs (`AC1`–`AC23`).

| Layer | Title | Branch | Kind | Priority | Depends on | Criteria | Spec |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `01` | Keep test and generated symbols out of the body budget and LSP quota | `fix/context-graph-budget-tests` | `bug` | P0 | None | `AC1`–`AC5` | [01-budget-tests-and-generated-files.md](./01-budget-tests-and-generated-files.md) |
| `02` | Skip struct fields and built-in members before LSP and ambiguous lists | `fix/context-graph-skip-fields-common-members` | `bug` | P0 | `01` | `AC6`–`AC10` | [02-skip-fields-and-common-members-before-lsp.md](./02-skip-fields-and-common-members-before-lsp.md) |
| `03` | Scope state writers by receiver type and tighten unheld-lock detection | `fix/context-graph-accurate-signals` | `bug` | P0 | `02` | `AC11`–`AC14` | [03-accurate-state-writers-and-lock-signals.md](./03-accurate-state-writers-and-lock-signals.md) |
| `04` | Frame context-graph as a callee shortcut, not an exhaustive risk list | `fix/context-graph-prompt-framing` | `feature` | P1 | `03` | `AC15`–`AC16` | [04-context-graph-prompt-framing.md](./04-context-graph-prompt-framing.md) |
| `05` | Add explicit managed TypeScript LSP installer for local CLI, doctor, and CI | `feat/managed-ts-lsp` | `feature` | P1 | `04` | `AC17`–`AC23` | [05-managed-ts-lsp-local-and-ci.md](./05-managed-ts-lsp-local-and-ci.md) |

## Cooking protocol (`cs-cook`)

- **One layer per PR, in `## Layers` order.** Start from the first unticked layer in Draft PR `#445`'s checklist.
- **Stacking vs trunk:** If the previous layer's PR is still open (unmerged), join a native GitHub stack (`gh stack init` for `01`, `gh stack add` for `02`–`05`, `gh stack submit --auto --open`; never `gh pr create --base`). If the previous layer is already merged into `main`, branch directly from `origin/main`.
- **Per-layer gates:** Run `cs-cook` steps 1–8 (`Build` by `Kind`, `Validate`, `Evidence`, `Local review` via `cs-review-loop`, `PR` copying only this layer's `AC` rows into its Evidence table, `Remote rounds`, `Conflicts`, `Ready`). Never merge.
- **Handoff between threads:** When a layer reaches `Ready`, tick its box on Draft PR `#445` with its PR link (`- [x] 01 — ... (#NNN)`), and proceed to the next unticked layer until `05` is ready. Once all 5 layers are merged, verify `outcomes.md` (`O1`–`O5`, `N1`–`N5`) and close Draft PR `#445`.

## Deferred

- **Re-running the paid `fresh4` blind benchmark (`f4graph-r2`) and the full v2 validation (`$84` cap):** happens on `goodspeed` after issues `01`-`05` land on `main` and `outcomes.md` zero-cost checks pass.
- **Managed `gopls` installer:** `gopls` is a Go binary tied to the local Go toolchain (`GOTOOLCHAIN=local`) and is already present on Go dev machines (`goodspeed` ran `gopls` cleanly); out of scope for issue `05` unless needed later.
- **Increasing `DEFAULT_BUDGET_BYTES` above 24 KB:** wait until issues `01` and `02` eliminate bloat first; measure untrimmed sizes on `fresh4` before raising the byte cap.
