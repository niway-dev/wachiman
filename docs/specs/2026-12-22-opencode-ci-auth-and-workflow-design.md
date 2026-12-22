# OpenCode CI authentication and reusable workflow

- **Status:** building (2026-12-22). Tracker: [#540](https://github.com/niway-dev/wachiman/issues/540).
- **Release framing:** `release: safe`, single PR (layer 1 of 1).
- **Decisions:** [providers](../features/providers.md#decisions) and [OpenCode adapter](../providers/opencode.md).

## Summary (one minute)

Enable `WACHIMAN_PROVIDER=opencode` in GitHub Actions (`review.yml` and generated
`wachiman-platform.yml` / `review-platform.yml`) with two CI credential paths mirroring Claude Code:

1. **`OPENCODE_AUTH_JSON`** (OAuth session exported via `opencode auth export --standalone opencode`)
   → `auth: "oauth-token"`, imported per call via `opencode auth import --standalone` on stdin into
   an isolated `0o700` scratch `XDG_DATA_HOME`. Wins over `OPENCODE_API_KEY` when both are set, with
   zero fallback.
2. **`OPENCODE_API_KEY`** → `auth: "api-key"`, with isolated scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`.

Includes a pinned, integrity-verified binary installer (`src/install-opencode.sh` downloading
`@opencode/cli-<target>@<version>` from `registry.npmjs.org`), outgoing secret-leak detection for both
`OPENCODE_API_KEY` and OAuth tokens inside `OPENCODE_AUTH_JSON`, provider-aware CI refusal notices,
and updated egress/provider docs.

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | CI credential precedence: `OPENCODE_AUTH_JSON` over `OPENCODE_API_KEY`, with no fallback. | Source: owner request + Claude Code CI precedent. | OpenCode adds a single long-lived headless subscription token var or a consumer asks for fallback. | `docs/features/providers.md`, `docs/providers/opencode.md` |
| 2 | Per-call ephemeral `opencode auth import --standalone` via stdin into a `0o700` scratch `XDG_DATA_HOME` (no persistent credential file on disk). | Your call. Verified live against `opencode v2.6.6` exposing `opencode-go/deepseek-v4.1-flash`, `-fast`, `deepseek-v4-pro`. Rejected: writing persistent `opencode.db` in `$HOME` in a workflow step. | `opencode run` accepts credentials natively via an isolated env var. | `docs/providers/opencode.md` |
| 3 | Pinned installer `src/install-opencode.sh` downloads `@opencode/cli-<target>@<version>` from `registry.npmjs.org` (`package/bin/opencode`), verifying `OPENCODE_SHA256` (tarball SHA-256) when set or npm `dist.integrity` (tarball SHA-512) otherwise; pinned default `2.6.6` in `review.yml`. | Your call. Rejected: piping `https://opencode.ai/v2/install \| bash` or `npm install -g`. | OpenCode publishes a standalone binary manifest outside npm. | `docs/providers/opencode.md`, `docs/on-your-machine.md` |
| 4 | Outgoing secret guard covers both `OPENCODE_API_KEY` (`ENGINE_SECRET_ENV_VARS` in `src/secrets.ts`) and every OAuth secret string extracted from `OPENCODE_AUTH_JSON` (`opencodeAuthJsonSecrets` in `src/providers/opencode.ts`, mirroring Codex `signInSecrets`). | Source: `docs/architecture.md` + `src/providers/codex.ts:153`. | OpenCode changes the `auth export` JSON schema. | `docs/providers/opencode.md`, `SECURITY.md` |
| 5 | Keep the `wachiman-platform.yml` OIDC ledger guard (`provider !== "claude-code"`) and `ESTIMATE_NOTE` unchanged in this PR; make `refusalNotice` (`src/engine.ts`) and `describeCall` (`src/call-message.ts`) provider-aware for OpenCode. | Your call. | OpenCode `/proc` isolation is verified on `ubuntu-latest` with a ledger, or `ESTIMATE_NOTE` is generalized. | `docs/features/providers.md`, `SECURITY.md` |

## Open questions

None.

## Out of scope

- Changing the OIDC ledger guard for non-`claude-code` providers or generalizing `ESTIMATE_NOTE`.
- Adding a standalone binary download path outside npm.
- Changing Claude Code CI behavior or conflicting credential precedence.

## Acceptance criteria

- [ ] **AC1** `src/install-opencode.sh` installs a pinned OpenCode v2 binary (`@opencode/cli-<target>-<version>.tgz` from `registry.npmjs.org`, detecting `linux`/`darwin`, `x64`/`arm64`, `-baseline`, `-musl`), validates `OPENCODE_VERSION` and optional 64-hex `OPENCODE_SHA256`, verifies `OPENCODE_SHA256` (tarball SHA-256) or npm's `dist.integrity` (tarball SHA-512) before extracting only `package/bin/opencode` to `$OPENCODE_INSTALL_DIR/opencode` (`0755`), and fails closed on mismatch.
- [ ] **AC2** `src/providers/opencode.ts` exports `OPENCODE_API_KEY_VAR`, `OPENCODE_AUTH_JSON_VAR`, `resolveOpencodeAuth(env)` (`"oauth-token"` if `OPENCODE_AUTH_JSON` non-empty, else `"api-key"`), and `opencodeAuthJsonSecrets(raw)`; widens `OpencodeAuth` to `ProviderAuth`; qualifies bare model slugs with `opencode-go/` in `"subscription"` and `"oauth-token"` modes while keeping `"api-key"` slugs as written.
- [ ] **AC3** In `"oauth-token"` mode, `buildChildEnv` never forwards `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY` (even when both are set). `preflight()` validates `OPENCODE_AUTH_JSON` is non-empty valid JSON (missing credentials in CI name both `OPENCODE_AUTH_JSON` and `OPENCODE_API_KEY`), imports it via `opencode auth import --standalone` on stdin into `0o700` scratch `XDG_DATA_HOME`, verifies `auth list` and `models`, and removes scratch; `runOnce()` imports per call into scratch `xdg-data` and removes scratch in `finally`.
- [ ] **AC4** `src/secrets.ts` adds `"OPENCODE_API_KEY"` to `ENGINE_SECRET_ENV_VARS`, and `OpencodeProvider.leaksSecret(texts)` checks `OPENCODE_API_KEY` plus all secret strings extracted by `opencodeAuthJsonSecrets(process.env.OPENCODE_AUTH_JSON)` (verbatim and obfuscated forms).
- [ ] **AC5** `src/providers/index.ts` enables CI `getProvider("opencode")` via `resolveOpencodeAuth(process.env)` (falling back to `"subscription"` only on `dryRun` with neither CI env var set) while preserving existing local behavior. `src/cli.ts` shares one `opencodePreflightCache` across CI `provider`, `verifier`, and base-settings rebuilds. `src/engine.ts` (`refusalNotice`) and `src/call-message.ts` (`describeCall`) name `OpenCode`, `OPENCODE_AUTH_JSON` (`opencode auth export --standalone opencode`), and `OPENCODE_API_KEY` for OpenCode runs without altering Claude wording. `src/config.ts` updates the `WACHIMAN_OPENCODE_AUTH` non-local error message.
- [ ] **AC6** `.github/workflows/review.yml` adds `opencode_version` (`"2.6.6"`), `opencode_sha256` (`""`), updates `provider` description, declares optional `OPENCODE_API_KEY` and `OPENCODE_AUTH_JSON` secrets, gates `Install Claude Code` on `inputs.provider == 'claude-code'`, adds `Install OpenCode` (`bash engine/src/install-opencode.sh`) gated on `inputs.provider == 'opencode'` in all 3 jobs (`review`, `threads`, `on-demand`), and passes both secrets to all 3 engine steps. `wachiman-platform.yml` and `review-platform.yml` are regenerated via `bun scripts/generate-wachiman-platform.ts`. `templates/wachiman-review-caller.yml` adds concise commented OpenCode options without breaking existing tests.
- [ ] **AC7** `docs/on-your-machine.md` cites `src/install-opencode.sh` + `registry.npmjs.org` and updates the OpenCode row (`test/egress.test.ts` green). `docs/providers/opencode.md`, `docs/features/providers.md`, `docs/configuration.md`, and `SECURITY.md` document OpenCode CI auth, installer integrity, and unverified `ubuntu-latest` caveats.
- [ ] **AC8** Tests cover all new behavior (unit, fake-binary isolation, installer script, workflow YAML) and full validation (`bun test`, `bun run lint`, `bun run check`, `bun run fmt:check`) passes.

## Structural contract

- **Exemplars:** `src/providers/claude-code.ts:81-155`, `src/providers/codex.ts:153-166`, `src/install-claude-code.sh:1-85`, `src/providers/opencode.ts:211-267,1004-1132`, `test/wachiman-platform.test.ts:36-138`
- **Module map:** `src/install-opencode.sh` (pinned tarball installer + hash check); `src/secrets.ts` (`OPENCODE_API_KEY` env secret); `src/providers/opencode.ts` (`resolveOpencodeAuth`, `opencodeAuthJsonSecrets`, `importOpencodeAuthJson`, `oauth-token` mode); `src/providers/index.ts` (CI `getProvider("opencode")`); `src/config.ts` (update `WACHIMAN_OPENCODE_AUTH` non-local hint); `src/cli.ts` (shared `opencodePreflightCache`); `src/engine.ts` + `src/call-message.ts` (OpenCode refusal notices); `.github/workflows/review.yml` + generated platform workflows; `templates/wachiman-review-caller.yml`; `docs/on-your-machine.md` + provider/security docs; `docs/specs/2026-12-22-opencode-ci-auth-and-workflow-design.md` (first commit on branch).
- **Helpers to reuse:** `containsSecretValue` (`src/secrets.ts`), `buildChildEnv` / `spawnSyncRetryTimeout` (`src/providers/opencode.ts`), `scripts/generate-wachiman-platform.ts`.
- **SC1:** `resolveOpencodeAuth(env)` is the single source of truth for CI credential selection; `OPENCODE_AUTH_JSON` never enters child env, argv, or error messages.
- **SC2:** Pure functions (`resolveOpencodeAuth`, `opencodeAuthJsonSecrets`, `normalizeModel`, `buildChildEnv`) stay separate from subprocess I/O (`importOpencodeAuthJson`).
- **SC3:** Strict no-fallback: when `OPENCODE_AUTH_JSON` is non-empty, `OPENCODE_API_KEY` is excluded from child env and preflight never falls back.
- **SC4:** `wachiman-platform.yml` and `review-platform.yml` are generated solely by `bun scripts/generate-wachiman-platform.ts`; `test/wachiman-platform.test.ts` and `test/egress.test.ts` pass.
- **SC5:** Zero new dependencies (`test/dependencies.test.ts` passes); `bun:sqlite` stays lazy-loaded in `seedIsolatedOpencodeDb` only.
- **Tests:** Behavioral tests using real temp dirs and stub executables (do not mock `fs` or `spawnCapture`), plus local fixture tarball + stubbed `curl` tests for `src/install-opencode.sh`, plus workflow YAML assertions.
