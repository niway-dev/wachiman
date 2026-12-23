# OpenCode & DeepSeek V4.1 Flash Adversarial Audit Fixes

- **Status:** In progress — [OpenCode adversarial audit fixes issue](https://github.com/niway-dev/wachiman/issues/536) (follow-up out-of-scope items: [OpenCode follow-up hardening issue](https://github.com/niway-dev/wachiman/issues/537))
- **Kind:** Bug (post-PR #535 adversarial audit remediation before overnight DeepSeek benchmark & release)
- **Target builder:** `deepseek` (`opencode/opencode-go/deepseek-v4.1-flash`, `variant: "high"`, `Supervised clause = yes`)
- **Release strategy:** `release: direct` (single PR, backward-compatible bug fixes and hardening)

## One-minute summary

A post-PR #535 read-only adversarial audit of Wachiman's OpenCode + DeepSeek V4.1 Flash integration surfaced two confirmed P0 bugs (intermediate-step JSON accepted as final review & suppressing `maxTurns`, and model-generated schema diagnostics triggering false `quota`/`rate_limit` classification and failover) plus a tight set of P1/P2 defects across SQLite seeding transactions, symlink enumeration fail-closed behavior, native `provider.*` error classification, `WACHIMAN_PRICE_PER_MTOK` scoping, `verifierEffort` vs `#variant` inheritance, cross-provider verifier `turns` fallback, `.wachiman.yml` Codex/OpenCode filtering, `OPENCODE_API_KEY` secret inventory, `call-message.ts` provider labels, `doctor` parity, and doc accuracy.

This single-layer PR fixes all confirmed P0/P1/P2 defects scoped to OpenCode/DeepSeek and its local routing/doctor/messaging seams, in three sequential ~120-line units, leaving deeper cross-cutting engine/process-group/OAuth-refresh work tracked in [OpenCode follow-up hardening issue](https://github.com/niway-dev/wachiman/issues/537).

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Keep one-time warning + shared `XDG_DATA_HOME` fallback when `opencode.db` is missing or fails to seed, while keeping `xdgStateHome`/`xdgCacheHome` isolated and wrapping seed reads/writes in SQLite transactions | Your call. Hard-failing on seed failure would brick users if an upstream OpenCode release changes an internal SQLite pragma and would break stub tests without `opencode.db`; wrapping reads/writes in transactions prevents torn snapshots and keeping state/cache isolated eliminates unnecessary shared writes. Rejected: failing closed on every missing/unseedable DB. | OpenCode exposes an official credential export or no-session-persistence flag, or users hit silent fallback in production. | `docs/providers/opencode.md`, `docs/features/providers.md` |
| 2 | Scope `WACHIMAN_PRICE_PER_MTOK` in `buildLocalProviderAdapter` to `spec.provider === config.provider` (and within OpenCode, normalized base model match or unknown price) | Source: audit P1 #12. Previously `spec.provider !== "opencode"` leaked an OpenCode price override onto Codex and Antigravity roles in mixed sessions. | A user needs per-role price overrides via distinct env vars. | `docs/features/providers.md` |
| 3 | Reject provider-qualified (`/`), Claude, and Gemini slugs in `skippedFileModel("codex", ...)` while keeping unknown bare Codex slugs (e.g. `gpt-x`) | Source: audit P1 #15 and existing `repo-settings.test.ts` expectation for `gpt-x`. Prevents `.wachiman.yml` OpenCode/Claude/Gemini models from breaking Codex runs without breaking custom Codex slugs. | Codex introduces `/` in official model IDs. | `docs/features/providers.md` |
| 4 | Require a completed final step (`stepCompleted`) with finish reason neither `"tool-calls"` nor `"error"` before admitting structured output, and clear `lastTextEvent` on `step_start` | Source: audit P0 #1. Prevents an earlier step's JSON from becoming the review result or suppressing `hitMaxTurns`. Rejected: falling back to `lastStepText` across step boundaries. | OpenCode changes its NDJSON step lifecycle. | `docs/providers/opencode.md` |
| 5 | Keep model-generated `schemaDiagnostic` out of `classifyProviderError` and `TRANSIENT_ERROR_PATTERN` by classifying only genuine CLI/provider error text and assigning `providerError: "other"` directly to schema failures | Source: audit P0 #2. Prevents code under review mentioning `quota exceeded` or `rate limit` from tripping `stop: "quota"` and silent failover. | Never — model output must never drive account classification. | `docs/providers/opencode.md` |

## Acceptance criteria

- **AC1 (Step-final structured output):** `readEvents` resets `lastTextEvent` on `step_start` and tracks `stepCompleted` (`false` on `step_start`, `true` on `step_finish`). `runOnce` admits `structuredOutput` only when `events.stepCompleted` is `true` and `events.lastStepFinishReason !== "tool-calls"` and `events.lastStepFinishReason !== "error"`. An intermediate step emitting valid JSON followed by an empty/tool-only/unfinished final step is rejected (and triggers `hitMaxTurns` when `stepFinishes >= maxTurns`).
- **AC2 (Isolate schema diagnostics):** `runOnce` builds `cliErrorText` strictly from CLI/provider sources (`events.errors`, missing `step_finish`, `run.stderr`, exit status/signal) and `schemaErrorText` separately. `classifyProviderError` runs only on `cliErrorText`; pure schema failures get `providerError: "other"` directly. `TRANSIENT_ERROR_PATTERN` matches only genuine CLI/provider errors (never pure schema failures whose diagnostic quotes model text).
- **AC3 (Native OpenCode error types):** `readEvents` preserves structured `errorTypes: string[]` from `event.type === "error"` objects. `runOnce` maps native OpenCode error types directly before text classification (`provider.rate-limit` -> `"rate_limit"`, `provider.quota` -> `"billing"`, `provider.auth` -> `"auth"`). `src/providers/errors.ts` matches hyphenated `rate-limit` (`/\brate[-_ ]limit\b/i` or equivalent).
- **AC4 (Transactional DB seeding & state/cache isolation):** `seedIsolatedOpencodeDb` executes source schema+table reads inside a single SQLite read transaction (`BEGIN` ... `COMMIT`, rolled back in `finally` if active) and destination DDL+inserts inside `BEGIN IMMEDIATE` ... `COMMIT` (rolling back and removing partial `dstPath` on error). `childEnvOpts` always sets `xdgStateHome` and `xdgCacheHome` to scratch directories even when `isolated === false`.
- **AC5 (Fail-closed symlink validation & per-attempt check):** `findEscapingSymlinks` treats `readdirSync` failures as unsafe paths (never silently returning on unreadable directories). In `OpencodeProvider.run`, symlink validation runs before each attempt inside the retry loop; unreadable `addDirs` are dropped with a warning while an unreadable directory inside `request.cwd` refuses the call.
- **AC6 (JSON candidate order, `__proto__` safety, preflight cache key):** `extractJsonCandidates` tries whole trimmed text, then outermost line-anchored fence, then ranks inner fenced blocks and balanced `{ ... }` objects together by **end index descending** (so a later bare JSON object beats an earlier fenced example while preserving trailing `{}` ordering). `stripOptionalNulls` constructs normalized objects via `Object.fromEntries` (no `__proto__` prototype mutation). `OpencodePreflightCache` includes `binary: string` and matches both `auth` and `binary`.
- **AC7 (Scoped `WACHIMAN_PRICE_PER_MTOK`):** `buildLocalProviderAdapter` passes `config.pricePerMTok` only when `spec.provider === config.provider` and (for OpenCode) `opencodeBaseModel(spec.model, auth) === opencodeBaseModel(config.model, auth)` or the role's model is not in `OPENCODE_PRICES`. Setting `WACHIMAN_PRICE_PER_MTOK` for an OpenCode primary never overrides built-in prices for Codex or Antigravity roles.
- **AC8 (Verifier `#variant` stripping & `turns` fallback):** In `src/config.ts` and `src/repo-settings.ts`, when a same-provider OpenCode verifier inherits the primary model and `verifierEffortExplicit` is true, strip any `#variant` suffix (`model.split("#", 1)[0]`) so explicit `WACHIMAN_VERIFIER_EFFORT` is honored. In `src/engine.ts`, a cross-provider verifier stopping with `failureStop?.kind === "turns"` and no usable verdicts falls back to the primary when remaining budget >= `MIN_BATCH_USD`.
- **AC9 (Repo settings Codex filter & skipped `verifier_model` inheritance):** `skippedFileModel("codex", model)` rejects models containing `/` (e.g. `opencode-go/...`, `opencode/...`), `isKnownClaudeModel(model)`, or `isKnownAntigravityModel(model)`, while still accepting bare Codex slugs (e.g. `gpt-6.1-sol`, `gpt-x`). In `applyRepoSettings`, same-provider OpenCode verifier inheritance from an accepted `settings.model` runs after evaluating `settings.verifierModel`, so a skipped incompatible `verifier_model` still lets the verifier inherit the accepted OpenCode primary model.
- **AC10 (`OPENCODE_API_KEY` secret & provider-accurate `describeCall`):** `"OPENCODE_API_KEY"` is listed in `ENGINE_SECRET_ENV_VARS` in `src/secrets.ts`. In `src/call-message.ts`, `describeCall` maps `api-key` `billing`/`auth`/`rate_limit` refusals by `call.provider` (`opencode` -> OpenCode / `OPENCODE_API_KEY`, `codex` -> OpenAI / `OPENAI_API_KEY`, default -> Anthropic / `ANTHROPIC_API_KEY`).
- **AC11 (`doctor` OpenCode parity):** `src/providers/opencode.ts` exports `AUTH_PROBE_TIMEOUT_MS` and updates `signedInAuthList` to reject `status: "needs_auth"` connections (reusing `isSignedInForProvider`). `src/doctor/checks.ts` uses `AUTH_PROBE_TIMEOUT_MS` (30s) for OpenCode probes and supports `WACHIMAN_OPENCODE_AUTH=api-key` (checking `OPENCODE_API_KEY` presence and running isolated `opencode models --standalone` with `includeApiKey: true` and scratch `xdgDataHome`/`xdgStateHome`/`xdgCacheHome`).
- **AC12 (Docs alignment):** `docs/providers/opencode.md` and `docs/features/providers.md` accurately describe isolated DB seeding with shared `XDG_DATA_HOME` fallback on seed failure (while `XDG_STATE_HOME`/`XDG_CACHE_HOME` stay isolated), step-final structured output requirements, native error classification, and `doctor` parity.

## Out of scope

Tracked in [OpenCode follow-up hardening issue](https://github.com/niway-dev/wachiman/issues/537):
- OAuth refresh serialization against canonical `opencode.db` (verified current local OAuth token TTL is ~28 days, so not blocking overnight runs).
- Live Console `WACHIMAN_OPENCODE_AUTH=api-key` smoke test.
- `AbortSignal` propagation through `ProviderRequest`, process-group termination in `spawn.ts`, retry/K9 budget deduction, partial-usage vs complete-usage split in `usage/store.ts`, mixed-provider per-call credential attribution in `status`/`spend`, and local log secret redaction.

---

## Structural contract (per layer)

Single PR layer divided into **3 sequential implementation units** (each ~80–150 changed production lines):

- **Exemplars (`path:line`):**
  - `src/providers/opencode.ts:302-378` (`seedIsolatedOpencodeDb`: transactional seed, missing-source and cleanup-error reporting)
  - `src/providers/opencode.ts:441-473` (`findEscapingSymlinks`: fail-closed directory walk)
  - `src/providers/opencode.ts:570-653` (`readEvents`: NDJSON event folding, step-final text, structured error types)
  - `src/providers/opencode.ts:661-716` (`extractJsonCandidates`: end-position candidate ranking)
  - `src/providers/opencode.ts:992-1014` (`connectionNeedsAuth` / `isSignedInForProvider`: sign-in predicate shared with `signedInAuthList` and doctor)
  - `src/providers/opencode.ts:1239-1324` (`OpencodeProvider.run`: per-attempt symlink validation, retry accumulation, preserved prior usage)
  - `src/providers/opencode.ts:1326-1442` (`OpencodeProvider.runOnce`: step-final structured output admission, error isolation)
  - `src/providers/errors.ts:24-72` (table-driven error classification)
  - `src/call-message.ts:81-120` (provider-parameterized refusal formatting)
  - `src/repo-settings.ts:503-594` (provider-aware file-model gating)
  - `docs/on-your-machine.md:101,104,231-240` (egress table and child-environment description for OpenCode probes, scratch XDG dirs and isolated DB fallback)
  - `test/egress.test.ts:217-251` (checks that network call sites and hosts stay cited in `docs/on-your-machine.md`)
- **Module map:**
  - **Unit 1:**
    - `src/providers/opencode.ts` — fix `readEvents` (`lastTextEvent` reset, `stepCompleted`, `errorTypes`), `runOnce` (step-final guard, `cliErrorText` vs `schemaErrorText`, native `provider.*` mapping, transient retry guard), `seedIsolatedOpencodeDb` (SQLite read/write transactions + partial-file cleanup), `childEnvOpts` (keep state/cache isolated), `findEscapingSymlinks` + `run` (fail closed on unreadable dirs, revalidate per attempt), `extractJsonCandidates` (end-position ordering), `stripOptionalNulls` (`Object.fromEntries`), `OpencodePreflightCache` (`binary` in key), export `AUTH_PROBE_TIMEOUT_MS` and align `signedInAuthList` with `needs_auth`.
    - `src/providers/errors.ts` — accept hyphenated `rate-limit` in `rate_limit` group.
    - `src/providers/opencode.test.ts`, `src/providers/errors.test.ts` — lean behavioral regression tests for AC1–AC6.
  - **Unit 2:**
    - `src/config.ts` — strip `#variant` on inherited same-provider OpenCode verifier model when `verifierEffortExplicit` is true.
    - `src/local.ts` — scope `pricePerMTok` in `buildLocalProviderAdapter` to matching provider (and base model / unknown price for OpenCode).
    - `src/repo-settings.ts` — add Codex filter in `skippedFileModel`, resolve `verifier_model` before same-provider OpenCode inheritance (respecting `verifierEffortExplicit`).
    - `src/engine.ts` — include `failureStop?.kind === "turns"` in cross-provider verifier fallback condition.
    - `src/config.test.ts`, `src/local.test.ts`, `src/repo-settings.test.ts`, `src/engine.test.ts` (or existing verifier fallback test file) — lean behavioral regression tests for AC7–AC9.
  - **Unit 3:**
    - `src/secrets.ts` — add `"OPENCODE_API_KEY"` to `ENGINE_SECRET_ENV_VARS`.
    - `src/call-message.ts` — parameterize `api-key` refusal messages by `call.provider` (`opencode`, `codex`, default Anthropic).
    - `src/doctor/checks.ts` — share `AUTH_PROBE_TIMEOUT_MS` and `signedInAuthList` from `src/providers/opencode.ts`, support `WACHIMAN_OPENCODE_AUTH=api-key`.
    - `docs/providers/opencode.md`, `docs/features/providers.md` — update documentation to match AC12.
    - `src/secrets.test.ts`, `src/call-message.test.ts`, `src/doctor/doctor.test.ts` — lean behavioral regression tests for AC10–AC11.
- **Seams / contracts:**
  - `src/providers/opencode.ts` exports `AUTH_PROBE_TIMEOUT_MS: number` and `signedInAuthList(stdout: string, targetModel?: string): boolean` (single source of truth shared with `src/doctor/checks.ts`).
  - `OpencodePreflightCache` adds `binary: string` alongside `auth: OpencodeAuth`.
  - Keep `bun:sqlite` loaded lazily via `createRequire(import.meta.url)("bun:sqlite")` (required by `test/dependencies.test.ts` CI guard!).
  - Do not introduce new production files in `src/` that would violate `test/egress.test.ts` or lint complexity ratchets (`max-depth <= 4`, etc.).
- **Helpers to reuse:**
  - Reuse `isSignedInForProvider` inside `signedInAuthList` (one predicate for both `preflight()` and `doctor/checks.ts`).
  - Reuse `opencodeBaseModel` / `OPENCODE_PRICES` in `src/local.ts`.
  - Reuse `isKnownClaudeModel` and `isKnownAntigravityModel` in `src/repo-settings.ts`.
  - Reuse `buildChildEnv` (`opencodeChildEnv`) in `src/doctor/checks.ts` with `includeApiKey`, `xdgDataHome`, `xdgStateHome`, `xdgCacheHome`.
  - No speculative layers, shims, or options with <2 real call sites.
- **Structural criteria (`SC1…`):**
  - **SC1 (Single source of truth for OpenCode sign-in):** Both `OpencodeProvider.preflight` and `doctor/checks.ts` use the same `needs_auth`-rejecting predicate and 30s timeout constant exported from `src/providers/opencode.ts`.
  - **SC2 (Untrusted model output isolation):** Model-generated diagnostics (`schemaDiagnostic`) are strictly separated from `cliErrorText` and never flow into `classifyProviderError` or `TRANSIENT_ERROR_PATTERN`.
  - **SC3 (CI guard & ratchet compliance):** `bun:sqlite` remains lazy-loaded inside `seedIsolatedOpencodeDb`; `bun run fmt:check`, `bun run lint`, `bun run check`, `test/dependencies.test.ts`, and `test/egress.test.ts` all pass without loosening ratchets.
  - **SC4 (Explicit failure paths):** SQLite seeding transactions explicitly roll back and remove partial destination files on error; directory enumeration errors in `findEscapingSymlinks` are explicitly surfaced instead of swallowed.
- **Lean test plan:**
  - Behavioral tests at the closest boundary (no mocking of pure helpers; use real temp dirs + real `bun:sqlite` DBs + stub binaries as in `opencode.test.ts`):
    - Unit 1: empty-final-step / tool-only-final-step / unfinished-final-step after valid intermediate JSON; malformed JSON quoting `"quota exceeded"` and `"Failed to execute statement"` (verifying `providerError === "other"` and zero retries); native `provider.rate-limit` / `provider.quota` / `provider.auth` error events; `errors.ts` hyphenated `rate-limit`; `seedIsolatedOpencodeDb` rollback on corrupt/mid-seed failure and `xdgStateHome`/`xdgCacheHome` isolation on fallback; unreadable `cwd` subdir refusal + unreadable `addDir` drop; earlier fenced example before later bare JSON; `__proto__` key in `stripOptionalNulls`; `preflightCache` distinguishing different binaries.
    - Unit 2: `WACHIMAN_PRICE_PER_MTOK` with OpenCode primary + Codex/Antigravity verifier not overriding Codex/Antigravity prices; primary `opencode-go/deepseek-v4.1-flash#high` + explicit `WACHIMAN_VERIFIER_EFFORT=low` stripping `#high`; cross-provider verifier stopping on `turns` triggering fallback; `skippedFileModel("codex", "opencode-go/deepseek-v4.1-flash")` rejecting and `.wachiman.yml` with valid OpenCode `model` + skipped `verifier_model` still inheriting the primary model.
    - Unit 3: `envSecrets` including `OPENCODE_API_KEY`; `describeCall` api-key refusals for `opencode`, `codex`, and `claude-code`; `doctor` rejecting `needs_auth` in subscription mode and validating `WACHIMAN_OPENCODE_AUTH=api-key` (missing key vs isolated models check).
