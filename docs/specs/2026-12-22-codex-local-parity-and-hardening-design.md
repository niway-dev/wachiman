# Local Codex parity, hardening, and command cap

- **Status:** in progress (2026-12-22). Tracker: [#538](https://github.com/niway-dev/wachiman/issues/538).
- **Decisions:** [providers](../features/providers.md#decisions), [codex-provider](../features/codex-provider.md#decisions), [local-codex](../features/local-codex.md#decisions).

## Summary (one minute)

An audit of local Codex (`WACHIMAN_PROVIDER=codex wachiman local` on a ChatGPT subscription with
Codex CLI `0.174.0`) found parity and hardening gaps against the Antigravity and OpenCode local
adapters: non-Codex `.wachiman.yml` models are not skipped, Codex has no default verifier model and
stays out of adaptive effort, `PRICES` covers only two models and fails subscription runs on new
ones, OpenAI underscore error codes are not classified, new `0.174.0` feature flags are not
disabled, and `wachiman doctor` checks `auth.json` existence instead of `codex login status`.
Layer 1 closes those gaps. Layer 2 bounds `codex exec` command execution, coordinates sign-in
refreshes across parallel calls, and verifies the Linux sandbox.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| `.wachiman.yml` model filtering (`src/repo-settings.ts`) | `skippedFileModel` handles Claude Code, Antigravity and OpenCode only; a Claude or Gemini model is applied on Codex | `isKnownCodexModel` + `skippedFileModel("codex", model)` skip non-Codex models with a warning, accepting `CODEX_PRICES` keys and `/^(gpt-|o[1-9](-|$)|codex-)/i` without `#` |
| Verifier and effort defaults (`src/config.ts`, `src/repo-settings.ts`, `src/local.ts`) | Codex has no default verifier, no same-provider inheritance, and local effort defaults to `high` | `DEFAULT_VERIFIER_MODELS.codex = "gpt-6.1-sol"`, same-provider verifier inheritance mirrors OpenCode, `AUTO_EFFORT_PROVIDERS` includes `codex` |
| Effort clamping (`src/providers/codex.ts`) | `max` is passed through and rejected by Sol models | `codexEffort(model, effort)` clamps Sol/Codex models `max` -> `xhigh`, keeps `max` on Astra models, and passes unknown models unchanged |
| Pricing and subscription models (`src/providers/codex.ts`) | `PRICES` has two models; unlisted models fail `preflight()` even on a subscription | `PRICES` stays limited to models with published list prices (`gpt-6.1-sol`, `gpt-6-sol`); local subscription mode warns once and returns `costUsd: 0, costKnown: false` for unlisted models; API-key mode stays strict |
| Error classification (`src/providers/errors.ts`) | No OpenAI underscore codes | `usage_limit_reached` is `billing`; OAuth/invalid-key codes are `auth` |
| Codex `0.174.0` hardening (`src/providers/codex.ts`) | `--disable multi_agent` only; no `agents.enabled=false` | `-c agents.enabled=false` plus six more disabled features |
| Doctor sign-in probe (`src/doctor/checks.ts`) | `existsSync(auth.json)` | `codex login status` in a scratch cwd with the user's `CODEX_HOME` |
| Layer 2 | Unbounded `command_execution` events, uncoordinated `auth.json` writes, Linux sandbox unverified | Incremental JSONL termination at `request.maxTurns`, in-process lend/write-back lock + generation guard, opt-in Linux sandbox test |

## Release strategy

Two stacked PRs, `safe` each: the first ships local Codex parity and 0.174.0 hardening (Layer 1);
the second stacks on it for the streaming command cap, auth refresh coordination, and opt-in Linux
sandbox test (Layer 2). No default provider changes; `claude-code` remains the default.

## Layers

| # | Goal | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Local Codex parity, multi-provider model filtering, and 0.174.0 hardening | AC1–AC6 | safe | — |
| 2 | Streaming command cap, `auth.json` refresh coordination, and Linux sandbox verification | AC7–AC9 | safe | 1 |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | `isKnownCodexModel` + `skippedFileModel("codex", model)` skip non-Codex `.wachiman.yml` models (Claude, Gemini, OpenCode-prefixed) with a warning; accept `CODEX_PRICES` keys and `/^(gpt-\|o[1-9](-\|$)\|codex-)/i` without `#`. | Source: owner request + `src/repo-settings.ts` Antigravity/OpenCode pattern. Unblocks running Codex in repos configured for another provider without a preflight failure. Rejected: applying any file model and letting preflight reject it. | A repo needs a genuinely different model family routed to Codex, or Codex accepts `#variant` slugs | [providers](../features/providers.md#decisions) |
| 2 | `DEFAULT_VERIFIER_MODELS.codex = "gpt-6.1-sol"` (inheriting `WACHIMAN_MODEL` / Codex `.wachiman.yml` model on same-provider runs, matching OpenCode) and `AUTO_EFFORT_PROVIDERS` includes `"codex"`. | Your call. Protects ChatGPT subscription quota on small/medium diffs and enables v2 verification by default. Rejected: keeping verify off by default and burning high effort on small diffs. | Codex pricing or quota policy makes verification-by-default too expensive, or adaptive effort mis-sizes Codex diffs | [codex-provider](../features/codex-provider.md#decisions), [local-codex](../features/local-codex.md#decisions) |
| 3 | Effort clamping in `codex.ts` via `codexEffort(model, effort)` using `EFFORT_FAMILIES` (matching `antigravity.ts`): Sol/Codex models clamp `max` -> `xhigh`; Astra models (`gpt-6*-astra`) keep `max`; unknown models pass through unchanged. | Your call. Prevents `max` rejections on Sol models without capping Astra models. Rejected: passing `max` through to every model or clamping every model to `xhigh`. | Codex adds `max` support to Sol/Codex models or another family needs its own clamp | [codex-provider](../features/codex-provider.md#decisions) |
| 4 | Subscription-mode unknown model pricing: keep `PRICES` strictly to models with verified published list prices (`gpt-6.1-sol`, `gpt-6-sol`), and in local subscription mode (`signInHome !== undefined`) do NOT fail `preflight()` for unlisted models (including new Sol/Codex/Astra ids such as `gpt-6.2-sol`, `gpt-5.6-sol` and `gpt-6.3-astra`) — warn once via `warn` and return `costUsd: 0, costKnown: false` from `run()`. API-key mode (`signInHome === undefined`) remains strict in `preflight()` and requires `WACHIMAN_PRICE_PER_MTOK` for any unlisted model. | Your call. Never fabricates dollar estimates or reports provisional prices as known while letting users test newly released models on their ChatGPT subscription. Rejected: failing subscription preflight on every new model, or reusing GPT-6.1 Sol list figures as known prices for unconfirmed models. | A published list price is confirmed for a new model, or Codex exposes model prices in its events | [codex-provider](../features/codex-provider.md#decisions) |
| 5 | `classifyProviderError` adds Codex/OpenAI underscore codes (`usage_limit_reached` -> `billing`; `invalid_api_key`, `refresh_token_reused`, `refresh_token_revoked`, `token_expired`, `access token could not be refreshed` -> `auth`). | Source: live Codex 0.174.0 error output + OAuth refresh semantics. Without them a quota or expired sign-in looks like a bug (`other`). Rejected: relying on prose word matches alone. | Codex emits a new error code or renames these | [providers](../features/providers.md#decisions) |
| 6 | Codex `0.174.0` hardening: pass `-c agents.enabled=false` alongside `--disable multi_agent`, and add `unified_exec_tty`, `daemon_auto_start`, `daemon_updates`, `plugin_sharing`, `system_proxy_fallback`, `mcp_connection_sharing` to `DISABLED_FEATURES`. | Source: live codex 0.174.0 features list + Plan 2 audit. Closes terminal executor, daemon, plugin sharing and proxy fallback network paths. Rejected: leaving the new default-on features enabled. | Codex removes or renames one of these features, or `--strict-config` rejects a flag | [codex-provider](../features/codex-provider.md#decisions) |
| 7 | `wachiman doctor` probes Codex sign-in via `codex login status` (in scratch cwd with allowlisted env pointing `CODEX_HOME` at the user's Codex dir) and requires the lendable `auth.json` to exist, instead of bare `existsSync(auth.json)`. | Source: verified codex 0.174.0 offline behavior. `auth.json` existing does not mean the token is usable, while `codex login status` alone can pass for a keyring-only login that local mode cannot lend. Rejected: reading `auth.json` (credential read), bare existence (stale file looks signed in), or skipping the lendability check. | `codex login status` contacts the network or stops reflecting sign-in state, or local mode stops lending `auth.json` | [codex-provider](../features/codex-provider.md#decisions) |

## Acceptance criteria

- [ ] **AC1** `skippedFileModel("codex", model)` skips non-Codex `.wachiman.yml` models (Claude, Gemini/Antigravity, OpenCode-prefixed) with a warning; `assertVerifierModel` and `assertModelUsable` reject incompatible models for Codex roles.
- [ ] **AC2** `DEFAULT_VERIFIER_MODELS.codex` defaults to `gpt-6.1-sol` (inheriting `WACHIMAN_MODEL` on same-provider runs); `AUTO_EFFORT_PROVIDERS` includes `codex`; `CodexProvider` clamps unsupported `effort: "max"` to `"xhigh"`.
- [ ] **AC3** `CodexProvider` keeps `PRICES` to models with verified published list prices (`gpt-6.1-sol`, `gpt-6-sol`), and in local subscription mode (`signInHome !== undefined`) warns once and returns `costUsd: 0, costKnown: false` for unlisted models instead of failing `preflight()` (API-key mode remains strict).
- [ ] **AC4** `classifyProviderError` maps Codex/OpenAI underscore error codes (`usage_limit_reached` -> `billing`; `invalid_api_key`, `refresh_token_reused`, `refresh_token_revoked`, `token_expired`, `access token could not be refreshed` -> `auth`).
- [ ] **AC5** `buildCodexArgs` passes `-c agents.enabled=false` alongside `--disable multi_agent` and disables `unified_exec_tty`, `daemon_auto_start`, `daemon_updates`, `plugin_sharing`, `system_proxy_fallback`, and `mcp_connection_sharing` in `DISABLED_FEATURES`.
- [ ] **AC6** `wachiman doctor` probes Codex sign-in via `codex login status` instead of bare `auth.json` existence; docs (`docs/providers/codex.md`, `docs/features/local-codex.md`, `docs/features/codex-provider.md`, `docs/features/providers.md`, `docs/on-your-machine.md`) are updated.
- [ ] **AC7** `CodexProvider.run` consumes JSONL stdout incrementally and terminates the child when observed `command_execution` count exceeds `request.maxTurns`, reporting `terminalReason: "turns"` and preserving completed usage (`costKnown: false` when truncated).
- [ ] **AC8** Parallel local Codex calls coordinate `auth.json` lend/write-back via an in-process lock/generation guard so concurrent refreshes do not clobber or race unnecessarily.
- [ ] **AC9** Opt-in Linux sandbox verification test proves `codex exec --sandbox read-only` blocks writes, network, and environment leakage (including with `unified_exec_tty` disabled) on Linux.

## Out of scope

- Changing the default provider from `claude-code`, or adding Codex to the reusable CI workflows.
- A dollar or turn flag inside Codex itself (it has neither); `WACHIMAN_MAX_TURNS` is enforced as a hard
  local kill at the observed `maxTurns + 1`-th `command_execution`, not a USD cap.
- Changing the Node/Bun dependency set or adding third-party locking packages.

## Failures this must protect against

- A `.wachiman.yml` with `model: claude-sonnet-5-5` or `gemini-4-neon` breaking a Codex local run.
- `effort: max` reaching a Sol model that rejects it, or Astra losing its legitimate `max`.
- Fabricated non-zero dollar costs for an unlisted subscription model.
- An unlisted model failing before the first call on a ChatGPT subscription, while an API-key CI run silently proceeds without a price.
- OAuth refresh errors misclassified as `other`, or a stalled `codex exec` running forever on repeated commands.
- Concurrent local Codex calls clobbering a refreshed `auth.json`.

---

## Structural contract

### Layer 1 — Local Codex parity, model filtering, and 0.174.0 hardening

- **Exemplars:**
  - `src/providers/antigravity.ts:58-107` (`PRICES`, `EFFORT_FAMILIES`, `clampEffort`)
  - `src/providers/opencode.ts:1033-1075` (same-provider verifier inheritance, preflight)
  - `src/repo-settings.ts:485-582` (`isKnownAntigravityModel`, `isKnownOpencodeModel`, `skippedFileModel`, `applyRepoSettings`)
  - `src/doctor/checks.ts:343-377` (`probeProvider`, `probeProviderCli`)
  - `src/providers/errors.ts:24-66` (`PATTERNS`, `classifyProviderError`)
- **Module map:**
  - `src/providers/codex.ts` — keep `PRICES` to models with verified published list prices (`gpt-6.1-sol`, `gpt-6-sol`), add `EFFORT_FAMILIES` + `codexEffort(model, effort)` clamping, add `-c agents.enabled=false` + new `0.174.0` flags to `DISABLED_FEATURES`, allow unlisted models in local subscription mode (`signInHome !== undefined`) with one-time `warn` + `costUsd: 0, costKnown: false` while keeping API-key mode strict.
  - `src/repo-settings.ts` — add `isKnownCodexModel(model)` and `isIncompatibleCodexModel(model)`, handle `provider === "codex"` in `skippedFileModel`, and align default verifier model in `applyRepoSettings` when `config.provider === "codex"` (mirroring `opencode`).
  - `src/config.ts` — add `codex: "gpt-6.1-sol"` to `DEFAULT_VERIFIER_MODELS`, mirror `opencode` same-provider verifier inheritance for `codex`, add `"codex"` to `AUTO_EFFORT_PROVIDERS`.
  - `src/local.ts` — tighten `assertVerifierModel` for `codex` using `isKnownCodexModel` + `isIncompatibleCodexModel` (matching `antigravity`/`opencode` messaging); ensure `buildLocalProviderAdapter` passes `pricePerMTok` cleanly when `spec.provider === "codex"` and `spec.model` is already in `CODEX_PRICES` (same guard as `opencodeNeedsPriceOverride`).
  - `src/providers/errors.ts` — add Codex/OpenAI underscore billing and OAuth auth patterns.
  - `src/doctor/checks.ts` — probe `codex login status` via `probeProviderCli` for `provider === "codex"` and require the lendable `auth.json` to exist instead of bare `ctx.fs.exists(auth.json)`.
  - Docs: `docs/providers/codex.md`, `docs/features/local-codex.md`, `docs/features/codex-provider.md`, `docs/features/providers.md`, `docs/on-your-machine.md`.
- **Seams / contracts:**
  - `isKnownCodexModel(model: string): boolean` exported from `src/repo-settings.ts` is the strict filter for `.wachiman.yml` (`skippedFileModel`) and the recognition check in `assertVerifierModel`/`assertModelUsable` in `src/local.ts`; `isIncompatibleCodexModel(model: string): boolean` marks clearly foreign ids (Claude, Gemini/Antigravity, OpenCode-prefixed, `#variant`) so explicit verifier/role models accept custom proxy ids while files stay strict.
  - `codexEffort(model: string, effort: Effort): Effort` exported from `src/providers/codex.ts` and used in `buildCodexArgs` / `CodexProvider.run`.
  - `CodexProvider.preflight()` throws on missing price ONLY when `this.opts.signInHome === undefined`; when `signInHome !== undefined` and `!this.price`, emits one warning and sets `costKnown: false` + `costUsd: 0` in `run()`.
- **Helpers to reuse:**
  - Reuse `containsSecretValue` (`src/secrets.ts`), `EFFORTS` (`src/providers/types.ts`), `probeProviderCli` (`src/doctor/checks.ts`), `skippedFileModel` (`src/repo-settings.ts`). Do NOT add speculative layers, shims, or unused options.
- **Structural criteria:**
  - `SC1` Single source of truth for Codex model recognition: `isKnownCodexModel` in `src/repo-settings.ts` is the strict `.wachiman.yml` filter, and explicit Codex verifier/role checks combine `!isKnownCodexModel(model) && isIncompatibleCodexModel(model)` so custom proxy ids are accepted while foreign models are rejected.
  - `SC2` Zero circular imports between `src/repo-settings.ts`, `src/providers/codex.ts`, `src/config.ts`, and `src/local.ts`.
  - `SC3` API-key / CI mode in `CodexProvider` stays strictly fail-closed on missing model price; subscription fallback never fabricates a non-zero dollar figure (`costUsd: 0, costKnown: false`).
  - `SC4` Every new feature flag in `DISABLED_FEATURES` and `-c agents.enabled=false` is verified against the locally installed `codex 0.174.0` with `--strict-config` (using a fake API key, zero spend).
- **Lean test plan (and intentional existing test updates):**
  - `src/providers/codex.test.ts`: test `codexEffort` clamping (Sol clamps `max` -> `xhigh`, Astra keeps `max`, unknown passes through), `buildCodexArgs` (`agents.enabled=false`, new `DISABLED_FEATURES`), subscription unknown-model `preflight` warning + `costUsd: 0, costKnown: false` vs API-key strict throw (including prototype-named keys), and `PRICES` limited to verified list prices.
  - `src/repo-settings.test.ts`: test `skippedFileModel("codex", ...)` skips `claude-sonnet-5-5`, `sonnet`, `gemini-4-neon`, `opencode-go/deepseek-v4.1-flash` and accepts `gpt-6.1-sol`, `gpt-x`, `o3`, `gpt-6.3-astra`; test `applyRepoSettings` aligns default Codex verifier model when file sets a Codex model.
  - `src/config.test.ts`: update existing assertions around lines 425-441 where `WACHIMAN_PROVIDER: "codex"` previously had no default verifier (keep testing the no-default-verifier warning/error path with a non-default provider slug such as `"custom-provider"` or similar, and assert `codex` defaults `verify: true`, `verifierModel: "gpt-6.1-sol"`, same-provider `WACHIMAN_MODEL` inheritance, and local `effort: "auto"`).
  - `src/local.test.ts`: update any test expecting Codex `--verify` without `WACHIMAN_VERIFIER_MODEL` to fail or expecting Codex default local effort `high`; add test for `assertVerifierModel` rejecting `gemini-4-neon` and `sonnet` on Codex.
  - `src/providers/errors.test.ts`: add test cases for `usage_limit_reached`, `invalid_api_key`, `refresh_token_reused`, `refresh_token_revoked`, `token_expired`, `Your access token could not be refreshed`.
  - `src/doctor/doctor.test.ts`: update Codex provider probe tests to verify `codex login status` (exit 0 and lendable `auth.json` -> signed in; exit 1 or missing `auth.json` -> not-signed-in with `fix: "codex login"`).

### Layer 2 — Streaming command cap, auth refresh coordination, Linux sandbox verification

- **Exemplars:**
  - `src/providers/opencode.ts:1240-1315` (`spawnCapture` streaming path, timeout and kill reporting)
  - `src/providers/antigravity.ts:280-310` (`readEvents` JSONL folding)
- **Module map:**
  - `src/providers/spawn.ts` — stream stdout/stderr through `spawnCapture`, calling `onStdoutChunk(chunk, cancel)` as data arrives and reporting the time limit as `ETIMEDOUT`, the output cap as `ENOBUFS`, and a caller cancel with its own `error.code` (default `ECANCELLED`).
  - `src/providers/codex.ts` — stream JSONL stdout and incrementally count unique `command_execution` items (`createCommandCounter`, `commandCapWatcher`), killing the child at the `maxTurns + 1`-th command and flushing the final unterminated line after stdout ends; return `terminalReason: "turns"`, `isError: true`, `costKnown: false`, `errorText: "command limit reached (<maxTurns>)"` and preserved completed-turn usage. Keep `readEvents` pure, throwing on malformed complete JSON records and allowing only an unterminated trailing line when the stream was cut off. Serialize `auth.json` lend/write-back per canonical sign-in home with `withSignInLock` and keep the `current === lent` generation guard in `returnSignIn` so an older call never overwrites a newer refresh. Mark any call killed by a signal (`run.signal !== null`) as `costKnown: false` while preserving reported usage.
  - `src/providers/types.ts` — `ProviderResult` carries `terminalReason: "turns"`, `costKnown`, `isError` and completed `usage` for the capped result.
  - `src/providers/codex.test.ts` — unit and stub-binary tests for `readEvents` malformed/truncated handling, incremental command counting and final-line flush, deterministic parallel sign-in refresh (both calls lend generation 0, first committed token retained, every token covered by `leaksSecret`), capped and externally signalled calls keeping usage with unknown cost.
  - `test/codex-sandbox-linux.test.ts` — the dedicated opt-in Linux sandbox verification (`WACHI_CODEX_LINUX_SANDBOX=1`), proving writes, loopback TCP (with a positive control outside the sandbox), environment/API-key leakage, and scratch-directory start against the real `codex` binary and a loopback mock server.
  - Docs: `docs/providers/codex.md`, `docs/features/codex-provider.md`, `docs/features/local-codex.md`, `docs/configuration.md`, `docs/costs.md`.
- **Seams / contracts:**
  - `spawnCapture(..., { onStdoutChunk })` passes `(chunk, cancel)`; `cancel(code)` kills the child and sets `run.error.code` to `code`.
  - `createCommandCounter()` exposes `push(chunk)` and `flush()`; `CodexProvider.run` flushes after `spawnCapture` resolves so an unterminated final JSONL line still counts toward `request.maxTurns`.
  - `withSignInLock(key, fn)` serializes lend/write-back per `realpathSync(signInHome)`; `lendSignIn` and `returnSignIn` remain the single copy/write-back primitives.
  - `CodexProvider.run` checks `killed = run.signal !== null` and `readEvents(stdout, { allowTruncatedTail })` only when the stream was cut off by timeout, command cap or signal.
- **Structural criteria:**
  - `SC5` Existing `readEvents` pure behavior and all non-streaming/unit tests stay green; malformed complete JSON records still throw, while a killed/cancelled truncated final line preserves completed usage and the run result keeps completed usage with `costKnown: false`.
  - `SC6` `auth.json` coordination stays in-process, testable through stubs, leaves the existing single-call lend/write-back behavior intact, and never overwrites a newer generation.
  - `SC7` The Linux sandbox check is opt-in, uses a fake key, cleans up its scratch directories, and fails closed when enabled on Linux.
  - `SC8` The Linux sandbox verification lives in `test/codex-sandbox-linux.test.ts`, a single opt-in file that drives the real `codex exec --sandbox read-only` against a local loopback mock and proves writes, loopback TCP (after a positive control outside the sandbox), environment/API-key leakage, and scratch-directory isolation, while skipping unless `WACHI_CODEX_LINUX_SANDBOX=1` on Linux.

## Failures this must protect against (Layer 2)

- A `codex exec` that emits more `command_execution` events than `request.maxTurns` continuing to spend until timeout.
- A streaming parser that loses completed `turn.completed` usage or reports a truncated call as `costKnown: true`.
- Two parallel local Codex calls racing on the developer's `auth.json`, or an older call writing back over a newer refresh.
- A Linux sandbox regression that allows writes, network, or environment leakage from the model's shell.
