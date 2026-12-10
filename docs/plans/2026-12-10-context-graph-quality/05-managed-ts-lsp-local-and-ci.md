# 05 — Add explicit managed TypeScript LSP installer for local CLI, doctor, and CI

Priority `P1` · Depends on `04` · Branch `feat/managed-ts-lsp`

## Problem

`startLanguageServer` (`src/context-graph/lsp/client.ts:336-349`) only checks `PATH` (`Bun.which(binary, { PATH })`), and Wachiman has no managed installation path, no explicit CLI installer, no `doctor` check, and no opt-in CI step for `typescript-language-server`. On machines without a global install (such as `goodspeed`), every TypeScript review logs `lsp not found: typescript-language-server not found on PATH`.

Meanwhile, `docs/on-your-machine.md:115` mandates that Wachiman must **never** execute `node_modules/typescript` or `typescript-language-server` from inside the reviewed checkout (to prevent code execution from untrusted PRs). Therefore, any managed binary must live outside every repository — under `<WACHIMAN_HOME>/tools/lsp/` (mirroring `<WACHIMAN_HOME>/bin/rg` in `src/ripgrep.ts`) — and must only be installed on an explicit user command (`wachiman lsp install`) or an explicit CI workflow input (`context_lsp: "on"`), never silently during a review.

Verified on `c1311c95`:
- `src/accounts/config.ts:124` (`wachimanHome(env)`): returns `$WACHIMAN_HOME` (validated absolute) or `~/.wachiman`.
- `src/context-graph/lsp/client.ts:118-135,275-295,336-349`: `withoutShim`, `trustedTsserver(serverPath, root)` (rejects anything inside `root`), and `startLanguageServer`.
- `src/context-graph/lsp/client.test.ts:273`: passes `env: { PATH: empty }` without setting `WACHIMAN_HOME` (must be isolated to a temp `WACHIMAN_HOME` so a host machine's `~/.wachiman/tools/lsp` cannot pollute the test).
- `src/install-ripgrep.ts:1-20` and `.github/workflows/review.yml:429-435,467-511,746-794`: `review` job (`Review the pull request`, line 467), `threads` job (no ripgrep install), and `on-demand` job (`Review or answer`, line 753, running `cli.ts comment`).
- `.github/workflows/pipeline-bench.yml:91`: pins `actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0`.
- `src/doctor/checks.ts:26-41,253,281-311` (`CheckId`, `CHECKS`, `ripgrep` row), `src/doctor/run.ts:60-72` (`DoctorDeps`), and `src/doctor/doctor.test.ts:24-40,52-68` (`ROWS`, `machine()`).
- `src/cli.ts:406-430` (`skills`, `telemetry`, `usage`, `ledger`) and `src/help.ts:1-35,1095-1106,1198-1206`.
- `test/egress.test.ts:1-45,77-78,232`: verifies backticked source-file citations in `docs/on-your-machine.md` exist on disk and match network call rules (`npm`/`npx`/`pnpm`/`yarn`, `fetch`, etc.).
- `test/wachiman-platform.test.ts`, `test/workflow-gate.test.ts`, and `test/package.test.ts`: enforce workflow parity (via `bun scripts/generate-wachiman-platform.ts`), skip-gate coverage after `gate` in `review.yml`, and shipped package file list checks.

## Scope

In scope:
- Create `src/context-graph/lsp/install.ts`:
  - Pin `TS_LSP_VERSION = "4.3.3"` (`typescript-language-server`) and `TS_VERSION = "5.8.3"` (`typescript`).
  - Export `managedLspDir(home: string)`, `managedLspBinary(home: string, language: LspLanguage, platform?: string)`, `resolveLspBinary(language, env, deps?)`, and synchronous `ensureTypeScriptLsp(env, log?, deps?)`.
  - Install into `<WACHIMAN_HOME>/tools/lsp/` using `bun add --exact --ignore-scripts` (NO `--no-save`, so `<dir>/package.json` records exact `"4.3.3"` and `"5.8.3"` in `dependencies` for idempotent re-runs).
- Update `src/context-graph/lsp/client.ts:336-349`:
  - Resolve via `resolveLspBinary(opts.language, parent)`.
  - Call `withoutShim` **only** when `resolved.source === "path"` (never on `source === "managed"`, whose symlink target is `cli.mjs` inside `node_modules` and must not be handed to `mise`/`asdf`).
  - When missing: return `{ client: null, reason: "${binary} not found on PATH or in ${managedDir}" }` for TypeScript (or `${binary} not found on PATH` if `WACHIMAN_HOME` is invalid or language is Go).
- Isolate `WACHIMAN_HOME` in existing `src/context-graph/lsp/client.test.ts:273`.
- Create `src/context-graph/lsp/command.ts` (`lspUsage`, `parseLspArgs`, `runLsp`) and wire `wachiman lsp status|install` into `src/cli.ts` and `src/help.ts` (`lspPage` + `rootHelp` row).
- Create `src/install-ts-lsp.ts` mirroring `src/install-ripgrep.ts` (exits `0` with `::warning title=typescript-lsp::...` on install failure so CI degrades to tree-sitter).
- Add optional `"lsp"` check row to `src/doctor/checks.ts` (right after `"ripgrep"`), add optional `which?: (binary: string, pathEnv: string) => string | null` to `DoctorDeps` and required `which` to `DoctorContext` (defaulted in `src/doctor/run.ts` to `(b, p) => Bun.which(b, { PATH: p })`), and update `src/doctor/doctor.test.ts` (`ROWS` + `machine()` stubbing `which: () => null` by default + dedicated `lsp` row tests).
- Update `.github/workflows/review.yml` (and regenerate `wachiman-platform.yml` and `review-platform.yml` via `bun scripts/generate-wachiman-platform.ts`):
  - Add input `context_lsp` (`type: string`, `default: "auto"`, `description: "Language server for the context graph: auto (off in CI), on (installs pinned typescript-language-server), or off"`).
  - In `review` job (right after `Install ripgrep`, line 435) and `on-demand` job (right after `Install ripgrep`, line 749), when `inputs.context_lsp == 'on'` (plus `steps.gate.outputs.skip != 'true' && steps.wait.outputs.superseded != 'true'` in `review`), add:
    1. Step `name: Cache TypeScript LSP` using `actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0` caching `~/.wachiman/tools/lsp` with `key: ts-lsp-${{ runner.os }}-4.3.3-5.8.3`.
    2. Step `name: Install TypeScript LSP` with `working-directory: engine` running `bun --no-env-file --config=bunfig.toml src/install-ts-lsp.ts`.
  - Pass `WACHIMAN_CONTEXT_LSP: ${{ inputs.context_lsp }}` in `Review the pull request` (`review` job, line 467) and `Review or answer` (`on-demand` job, line 753).
- Amend `docs/adr/0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md` (add `## Amendment (2026-12-10)` recording explicit opt-in installation of `typescript-language-server` into `<WACHIMAN_HOME>/tools/lsp` via `wachiman lsp install` and CI `context_lsp: "on"`, never silently during a review) and update `docs/on-your-machine.md` (add `~/.wachiman/tools/lsp/` row to the files table at line 50, add the npm registry row citing `` `src/context-graph/lsp/install.ts` `` to the `Destination` table under "Who it talks to", and update the LSP row at line 115), `docs/cli.md` (add `## lsp` section documenting `wachiman lsp status|install`), and `docs/configuration.md` (update `WACHIMAN_CONTEXT_LSP` and add `context_lsp` workflow input).

Out of scope:
- Installing `gopls` automatically (`status` and `doctor` only report whether `gopls` is on `PATH`).
- Silently auto-installing `typescript-language-server` during `wachiman local` or `wachiman review`.
- Enabling `context_lsp: "on"` by default in CI, or modifying the `threads` job in `review.yml`.
- Adding any runtime dependency to Wachiman's `package.json`.

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Create | `src/context-graph/lsp/install.ts` | Pinned versions, `managedLspDir`, `managedLspBinary`, `resolveLspBinary`, `ensureTypeScriptLsp` |
| Create | `src/context-graph/lsp/install.test.ts` | Unit tests for resolution precedence, install args, idempotent skip, and failure handling |
| Create | `src/context-graph/lsp/command.ts` | `lspUsage`, `parseLspArgs`, `runLsp` (`status`, `install`) |
| Create | `src/context-graph/lsp/command.test.ts` | Unit tests for `status`, `install`, `--help`, bare `wachiman lsp`, and unknown subcommand |
| Create | `src/install-ts-lsp.ts` | CI helper script mirroring `src/install-ripgrep.ts` |
| Modify | `src/context-graph/lsp/client.ts:336-349` | Use `resolveLspBinary`; run `withoutShim` only when `source === "path"` |
| Modify | `src/context-graph/lsp/client.test.ts:273` | Isolate `WACHIMAN_HOME` in missing-binary test; add managed fallback + inside-root rejection test |
| Modify | `src/cli.ts:41-95,406-430` | Import `parseLspArgs`, `runLsp`; dispatch `mode === "lsp"` like `skills` (also add `wachiman lsp status\|install` to the header comment at lines 5-34) |
| Modify | `src/help.ts:1-35,1095-1106,1194-1208` | Import `lspUsage`; add `lspPage` to `PAGES` and `["lsp", "Inspect or install the managed TypeScript language server"]` under the `Configuration` section of `rootHelp` |
| Modify | `src/help.test.ts:16` | Update the `rootHelp()` max-line assertion from `31` to `32` to account for the new `lsp` row |
| Modify | `src/doctor/checks.ts:26-41,112-137,253,281-315` | Add `"lsp"` to `CheckId`, required `which: (binary: string, pathEnv: string) => string \| null` to `DoctorContext`, and `"lsp"` check right after `"ripgrep"` |
| Modify | `src/doctor/run.ts:60-72,128-145` | Add optional `which` to `DoctorDeps` and forward to `DoctorContext` |
| Modify | `src/doctor/doctor.test.ts:24-40,52-68` | Add `"lsp"` to `ROWS`, stub `which: () => null` in `machine()`, add `lsp` row tests |
| Modify | `.github/workflows/review.yml`, `wachiman-platform.yml`, `review-platform.yml` | Add `context_lsp` input, cache + install steps when `on`, `WACHIMAN_CONTEXT_LSP` env; regenerate platform workflows |
| Modify | `docs/adr/0074-...md`, `docs/on-your-machine.md`, `docs/cli.md`, `docs/configuration.md` | Document opt-in installer, managed path, egress table row, CLI command, and workflow input |

Contract — `src/context-graph/lsp/install.ts`:
```ts
// src/context-graph/lsp/install.ts — import type { LspLanguage } from "./client";
// Binary names: "go" -> "gopls", "typescript" -> "typescript-language-server".
export const TS_LSP_VERSION = "4.3.3";
export const TS_VERSION = "5.8.3";
export type LspSource = "path" | "managed";
export type ResolvedLsp = { path: string; source: LspSource };
export type InstallLspResult =
  | { status: "already-installed"; path: string; tsserver: string }
  | { status: "installed"; path: string; tsserver: string }
  | { status: "failed"; reason: string };
export type EnsureLspOutcome =
  | { ok: true; result: { status: "already-installed" | "installed"; path: string; tsserver: string } }
  | { ok: false; result: { status: "failed"; reason: string } };

export interface ResolveLspDeps {
  which?: (binary: string, pathEnv: string) => string | null; // default: (b, p) => Bun.which(b, { PATH: p })
  exists?: (path: string) => boolean; // default: existsSync
  platform?: string; // default: process.platform
}
export interface InstallLspDeps {
  bunPath?: string; // default: process.execPath
  platform?: string; // default: process.platform
  exists?: (path: string) => boolean; // default: existsSync
  mkdir?: (path: string) => void; // default: (p) => mkdirSync(p, { recursive: true })
  readFile?: (path: string) => string; // default: (p) => readFileSync(p, "utf8")
  writeFile?: (path: string, content: string) => void; // default: (p, c) => writeFileSync(p, c, "utf8")
  spawn?: (bin: string, args: string[], opts: { cwd: string }) => { status: number | null; stdout?: string; stderr?: string; error?: Error };
  // default spawn: (bin, args, opts) => spawnSync(bin, args, { cwd: opts.cwd, encoding: "utf8", timeout: 120_000 })
}

export function managedLspDir(home: string): string; // join(home, "tools", "lsp")
export function managedLspBinary(home: string, language: LspLanguage, platform?: string): string | null;
// returns null for "go"; for "typescript", join(managedLspDir(home), "node_modules", ".bin", platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server")
export function resolveLspBinary(language: LspLanguage, env: NodeJS.ProcessEnv, deps?: ResolveLspDeps): ResolvedLsp | null;
// checks which(binary, env.PATH ?? "") first (source: "path"); for "typescript" only, tries managedLspBinary(wachimanHome(env), "typescript", platform) inside try/catch (catching UsageError -> returns null); returns { path, source: "managed" } if exists(managed).
export function ensureTypeScriptLsp(env: NodeJS.ProcessEnv, log?: (line: string) => void, deps?: InstallLspDeps): EnsureLspOutcome;
```
- `ensureTypeScriptLsp(env, log?, deps?)` is **synchronous**:
  1. Resolve `home = wachimanHome(env)` inside `try/catch`; on `UsageError`, return `{ ok: false, result: { status: "failed", reason: error.message } }`.
  2. Compute `dir = managedLspDir(home)`, `bin = managedLspBinary(home, "typescript", platform)!`, `tsserver = join(dir, "node_modules", "typescript", "lib", "tsserver.js")`, `pkgPath = join(dir, "package.json")`.
  3. Idempotency check: let `pkgValid = false`; if `exists(bin) && exists(tsserver) && exists(pkgPath)`, parse `readFile(pkgPath)` inside `try/catch`: if valid JSON (`pkgValid = true`) and `pkg.dependencies?.["typescript-language-server"] === TS_LSP_VERSION && pkg.dependencies?.["typescript"] === TS_VERSION`, call `log?.("typescript-language-server " + TS_LSP_VERSION + " already installed at " + bin)` and return `{ ok: true, result: { status: "already-installed", path: bin, tsserver } }`.
  4. Otherwise call `mkdir(dir)`, write `{ "private": true }\n` to `pkgPath` if `!exists(pkgPath) || !pkgValid` (repairs a corrupt `package.json`), log `log?.("installing typescript-language-server@" + TS_LSP_VERSION + " into " + dir)`, and run `spawn(bunPath, ["add", "--exact", "--ignore-scripts", `typescript-language-server@${TS_LSP_VERSION}`, `typescript@${TS_VERSION}`], { cwd: dir })` (default `spawnSync` inherits `process.env` with `encoding: "utf8"` and `timeout: 120_000`).
  5. If `error`, `status !== 0`, or `!exists(bin) || !exists(tsserver)`, construct `reason` from `error?.message || stderr?.trim() || "bun add exited with status " + status` (or `"installed files missing after bun add"`), call `log?.("typescript-language-server install failed: " + reason)`, and return `{ ok: false, result: { status: "failed", reason } }`.
  6. Otherwise call `log?.("installed typescript-language-server@" + TS_LSP_VERSION + " at " + bin)` and return `{ ok: true, result: { status: "installed", path: bin, tsserver } }`.
- In `client.ts:336-349`: when `resolveLspBinary(opts.language, parent)` returns `null`:
  - For `"typescript"`, compute `managedDir` via `try { managedLspDir(wachimanHome(parent)) } catch { null }` and return `{ client: null, reason: managedDir ? `${binary} not found on PATH or in ${managedDir}` : `${binary} not found on PATH` }`.
  - For `"go"`, return `{ client: null, reason: `${binary} not found on PATH` }`.

Contract — `src/help.ts` `lspPage` (matches `Page` at `src/help.ts:34-45` and `skillsPage` at `src/help.ts:731-756`):
```ts
const LSP_EXIT: readonly Row[] = [
  ["0", "Status printed, or the managed TypeScript language server is installed"],
  ["1", "Installation failed"],
  ["2", "Usage error"],
];
const lspPage: Page = {
  usage: lspUsage,
  summary: "Inspect language servers or install the managed TypeScript language server under <WACHIMAN_HOME>/tools/lsp.",
  env: [HOME_ENV],
  exit: LSP_EXIT,
  examples: ["wachiman lsp status", "wachiman lsp install"],
  docs: `${DOCS}/cli.md#lsp`,
  subs: {
    status: {
      usage: "wachiman lsp status",
      summary: "Report where typescript-language-server and gopls are found (no network).",
      env: [HOME_ENV],
      exit: [["0", "Status printed"], ["2", "Usage error"]],
      examples: ["wachiman lsp status"],
      docs: `${DOCS}/cli.md#lsp`,
    },
    install: {
      usage: "wachiman lsp install",
      summary: "Install pinned typescript-language-server and typescript into <WACHIMAN_HOME>/tools/lsp.",
      env: [HOME_ENV],
      exit: LSP_EXIT,
      examples: ["wachiman lsp install"],
      docs: `${DOCS}/cli.md#lsp`,
    },
  },
};
```

Contract — `src/context-graph/lsp/command.ts`:
```ts
export const lspUsage = "wachiman lsp <status|install>";
export type LspCommand = { kind: "status" } | { kind: "install" } | { help: true };
export interface LspIo { stdout: (text: string) => void; stderr: (line: string) => void; }
export interface LspCommandDeps {
  resolve?: typeof resolveLspBinary;
  install?: typeof ensureTypeScriptLsp;
}
export function parseLspArgs(argv: readonly string[]): LspCommand;
export function runLsp(cmd: Exclude<LspCommand, { help: true }>, env: NodeJS.ProcessEnv, io: LspIo, deps?: LspCommandDeps): number;
```
- `parseLspArgs`: `[]` or `["--help"]` or `["-h"]` -> `{ help: true }`; `["status"]` -> `{ kind: "status" }`; `["install"]` -> `{ kind: "install" }`; anything else -> throws `UsageError` naming `status` and `install`.
- `runLsp({ kind: "status" }, ...)`: prints two lines to `io.stdout`:
  - `typescript-language-server: <path> (<source>)` or `typescript-language-server: not found (run \`wachiman lsp install\`)`
  - `gopls: <path> (path)` or `gopls: not found`
  - Returns `0`.
- `runLsp({ kind: "install" }, ...)`: calls `install(env, (line) => io.stdout(`${line}\n`))`; on failure writes `result.reason` to `io.stderr` and returns `1`; on success returns `0`.

Contract — `doctor` `"lsp"` row (`src/doctor/checks.ts`):
- Calls `resolveLspBinary("typescript", ctx.env, { which: ctx.which, exists: ctx.fs.exists, platform: ctx.platform })` and `resolveLspBinary("go", ctx.env, { which: ctx.which, exists: ctx.fs.exists, platform: ctx.platform })`.
- When TS LSP is found: `status: "ok"`, `evidence: "typescript-language-server (<source>): <path>; gopls: <goPath or 'not found'>"`, `detail: { typescript: ts.source, go: go ? go.source : null }`.
- When TS LSP is missing: `status: "warn"`, `evidence: "typescript-language-server not found (TypeScript context graph runs on tree-sitter only); gopls: <goPath or 'not found'>"`, `fix: "wachiman lsp install"`, `detail: { typescript: null, go: go ? go.source : null }`.

Reuse: `wachimanHome` (`src/accounts/config.ts:124`), `trustedTsserver` (`src/context-graph/lsp/client.ts:275-295`), `src/install-ripgrep.ts` pattern, `scripts/generate-wachiman-platform.ts`.

| Edge case | Expected behavior |
| --- | --- |
| `typescript-language-server` on both `PATH` and `<WACHIMAN_HOME>/tools/lsp` | `PATH` wins (`source: "path"`) |
| `WACHIMAN_HOME` is a relative path when `startLanguageServer` or `resolveLspBinary` runs | `resolveLspBinary` catches `UsageError` and treats managed path as absent |
| `WACHIMAN_HOME` is inside the reviewed checkout `root` | `trustedTsserver(found, root)` returns `undefined`; `startLanguageServer` returns `{ client: null, reason: "no trusted tsserver outside the checkout" }` |
| Managed binary is a symlink to `cli.mjs` inside `node_modules` | `source === "managed"` skips `withoutShim`, so `mise`/`asdf` is never invoked |
| `wachiman lsp install` run when pinned versions are already present | Returns `{ status: "already-installed" }` without spawning `bun add` |
| `bun add` fails offline in CI (`src/install-ts-lsp.ts`) | Logs `::warning title=typescript-lsp::<reason>` and exits `0`; review continues on tree-sitter |
| `wachiman doctor` runs with `fetch` stubbed to throw | `lsp` check uses only `ctx.which` and `ctx.fs.exists`; zero network calls, never fails exit code |
| `inputs.context_lsp` left at default `"auto"` in `review.yml` | Cache and `Install TypeScript LSP` steps are skipped; `WACHIMAN_CONTEXT_LSP` is `"auto"` (LSP stays off in CI) |

Decisions:
- Defaults (listed for owner in `00-overview.md`): `bun add --exact --ignore-scripts` with pinned `typescript-language-server@4.3.3` + `typescript@5.8.3` into `<WACHIMAN_HOME>/tools/lsp`, and CI input `context_lsp` (`default: "auto"`).

## Acceptance criteria

- [ ] **AC1** (judgment) `resolveLspBinary` prefers `PATH` over `<WACHIMAN_HOME>/tools/lsp`, falls back to the managed binary when `PATH` lacks it, and returns `null` without throwing when `WACHIMAN_HOME` is relative — test `"resolveLspBinary prefers PATH, falls back to managed dir, and handles invalid WACHIMAN_HOME"` in `src/context-graph/lsp/install.test.ts`
- [ ] **AC2** (judgment) `ensureTypeScriptLsp` spawns `bun add --exact --ignore-scripts` with pinned `typescript-language-server@4.3.3` and `typescript@5.8.3` in `<WACHIMAN_HOME>/tools/lsp`, skips spawning when matching versions + binary + `tsserver.js` already exist, and returns `{ ok: false, result: { status: "failed", reason } }` on non-zero exit — tests in `src/context-graph/lsp/install.test.ts`
- [ ] **AC3** (judgment) `startLanguageServer("typescript", ...)` starts a managed fake server under `<WACHIMAN_HOME>/tools/lsp/node_modules/.bin/typescript-language-server` without calling `withoutShim` when `PATH` lacks it, and still refuses when `<WACHIMAN_HOME>` is inside `root` — test `"falls back to managed typescript-language-server under WACHIMAN_HOME and still rejects inside root"` in `src/context-graph/lsp/client.test.ts`
- [ ] **AC4** (judgment) `parseLspArgs` and `runLsp` handle `status`, `install`, `--help`, empty args, and invalid subcommands (`UsageError`) and are wired in `src/cli.ts` and `src/help.ts` — tests in `src/context-graph/lsp/command.test.ts`
- [ ] **AC5** (judgment) `wachiman doctor` includes optional row `id: "lsp"` right after `"ripgrep"`, reports `ok` when present and `warn` with `fix: "wachiman lsp install"` when absent, never fails exit code, and makes zero network calls — tests in `src/doctor/doctor.test.ts`
- [ ] **AC6** (mechanical) `.github/workflows/review.yml`, `wachiman-platform.yml`, and `review-platform.yml` expose `context_lsp` (`default: "auto"`), pass `WACHIMAN_CONTEXT_LSP`, gate `actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9` and `Install TypeScript LSP` (`working-directory: engine`) on `inputs.context_lsp == 'on'` (plus `steps.gate.outputs.skip != 'true'` in `review`), and pass `test/wachiman-platform.test.ts`, `test/workflow-gate.test.ts`, and `test/dependencies.test.ts`
- [ ] **AC7** (judgment) ADR `0074`, `docs/on-your-machine.md` (files table, `Destination` egress table citing `` `src/context-graph/lsp/install.ts` ``, and LSP row), `docs/cli.md`, and `docs/configuration.md` accurately document the opt-in installer, `<WACHIMAN_HOME>/tools/lsp`, and `context_lsp` — verified by `bun test test/egress.test.ts test/version-pins.test.ts`

## Verification

```sh
bun test src/context-graph src/doctor/doctor.test.ts src/help.test.ts test/dependencies.test.ts test/egress.test.ts test/package.test.ts test/wachiman-platform.test.ts test/workflow-gate.test.ts test/version-pins.test.ts
```

Before the fix:
- `src/context-graph/lsp/install.test.ts` fails because `src/context-graph/lsp/install.ts` does not exist.
- `client.test.ts`'s managed-fallback test fails with `"typescript-language-server not found on PATH"`.
After the fix, the full command exits `0` with 0 failures.

## Stop and escalate if

- `bun add --exact --ignore-scripts` fails or behaves differently in Bun 1.4.5 when installing `typescript-language-server@4.3.3` + `typescript@5.8.3` into a fresh temp directory.
- `test/egress.test.ts`, `test/version-pins.test.ts`, or `test/package.test.ts` rejects any new file or doc edit for a reason not covered above.
