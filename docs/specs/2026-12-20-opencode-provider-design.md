# Local OpenCode (OpenCode Go) provider adapter

- **Status:** in progress (2026-12-20). Tracker: [#523](https://github.com/niway-dev/wachiman/issues/523).
- **Decisions:** [providers](../features/providers.md#decisions) and [OpenCode adapter](../providers/opencode.md).

## Summary (one minute)

Wachiman already supports Claude Code (`claude`), Codex (`codex`), and local Antigravity (`agy`). Adding a local `opencode` provider (`WACHIMAN_PROVIDER=opencode`) lets developers run `wachiman local` and `wachiman ask` on their signed-in OpenCode CLI (`opencode` v2.6.6+) using their OpenCode Go subscription, defaulting to `opencode-go/deepseek-v4.1-flash`.

This ships as one additive PR (`release: safe`), mirroring the Antigravity local subscription adapter architecture (`src/providers/opencode.ts`, wiring in `index.ts`/`config.ts`/`local.ts`/`repo-settings.ts`, `errors.ts` auth pattern, tests, and docs).

## What changes

| Thing | Today | After |
| --- | --- | --- |
| `ProviderAdapter` (`src/providers/opencode.ts`) | No OpenCode adapter | Implements `ProviderAdapter` (`name: "opencode"`, `auth: "subscription"`) driving `opencode run --standalone --archived --format json --agent wachiman-reviewer -m <model>` via stdin prompt transport, with `setEffort`, `modelLabel`, `leaksSecret`, and `preflight` |
| Provider registry & defaults (`src/providers/index.ts`, `src/config.ts`) | Local-only subscription providers are `claude-code`, `codex`, and `antigravity` | `PROVIDER_NAMES` includes `"opencode"`; `DEFAULT_MODELS.opencode` and `DEFAULT_VERIFIER_MODELS.opencode` are `"opencode-go/deepseek-v4.1-flash"`; `getProvider("opencode", ...)` refuses non-subscription mode |
| Local session & repo settings (`src/local.ts`, `src/repo-settings.ts`) | `localProviderAllowed` and `openLocal*Session` cover the existing providers; `.wachiman.yml` models skip only per existing provider | `localProviderAllowed` accepts `opencode` and refuses `--profile`; `openLocalOpencodeSession` rejects incompatible Claude/GPT verifier models and notes unused `OPENCODE_API_KEY`; `skippedFileModel` skips non-OpenCode `.wachiman.yml` models |
| Error classification (`src/providers/errors.ts`) | No OpenCode credential error mapping | NDJSON `error` events and stderr route through `classifyProviderError`, including `invalid credential` as `auth` |
| Tests & documentation (`src/providers/opencode.test.ts`, `docs/providers/opencode.md`, `docs/features/providers.md`, `docs/configuration.md`, `docs/on-your-machine.md`) | No OpenCode tests or docs | Unit and isolation tests cover preflight, model/variant clamping, env/config isolation, `external_directory` scoping, stdin transport, multi-step NDJSON parsing, structured output parsing, timeout/error classification, secret leak detection, and local session wiring; documentation covers the local OpenCode (OpenCode Go) provider |

## Release strategy

Single PR, `safe` (purely additive `WACHIMAN_PROVIDER=opencode` local-only option; existing `claude-code`, `codex`, `antigravity`, and CI paths unchanged).

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Provider name is `opencode` (named for the CLI harness), local-only (`wachiman local` and `wachiman ask`) on `auth: "subscription"`. | Your call. Matches Antigravity precedent ("named for the CLI", local-only until CI key handling and workflow installer are designed). Rejected: naming it opencode-go (couples provider name to one billing plan) or adding CI workflow installation in this PR. | Owner wants OpenCode reviews in GitHub Actions via OPENCODE_API_KEY and a workflow installer | `docs/features/providers.md` |
| 2 | Default model and verifier model are `opencode-go/deepseek-v4.1-flash`; bare model names normalize to `opencode-go/<model>`. | Source: owner request. Targets the OpenCode Go subscription out of the box while allowing explicit `<provider>/<model>` or `#variant` overrides. | Default OpenCode Go review model changes | `docs/providers/opencode.md` |
| 3 | Default effort stays `high` (not `auto`), while implementing `setEffort()` so `WACHIMAN_EFFORT=auto` / `effort: auto` works when opted in; known models clamp `Effort` to supported `#variant` values and unknown models omit `#variant`. | Your call. DeepSeek V4.1 Flash supports low/high/max (no medium); defaulting to auto would clamp medium PRs down to low. Clamping prevents `provider.no-route` Variant unavailable failures. Rejected: defaulting to auto or passing unclamped `#medium`. | OpenCode Go adds medium variant to DeepSeek V4.1 Flash or quota pressure requires auto default | `docs/providers/opencode.md` |
| 4 | Hardening via `--standalone --archived --format json --agent wachiman-reviewer`, empty scratch `cwd`, empty scratch `XDG_CONFIG_HOME` (keeping `HOME`/`XDG_DATA_HOME` for OAuth `opencode.db`), project/Claude-Code/autoupdate disable env vars, and strict JSON `OPENCODE_CONFIG_CONTENT` with deny-all default, `read`/`glob`/`grep` allow, `/proc/*` deny, and `${dir}/*` `external_directory` allows for `[cwd, ...addDirs]` only; refuse `webfetch` and `execTools`. | Source: verified locally against opencode v2.6.6 and `docs/architecture.md` Agent isolation invariant. Without `--standalone`, opencode talks to the background service and ignores env/config overrides. Scoped trailing-slash `external_directory` rules allow nested subdirs while blocking sibling prefix collisions. Rejected: running in the PR head cwd or using `--agent plan` (which allows shell/webfetch). | OpenCode adds a native read-only sandbox flag or no-session-persistence mode | `docs/providers/opencode.md` |
| 5 | Prompt transport via `stdin` (no positional arg) and structured output via embedded JSON-schema contract + per-step `text` extraction; turn cap mapped to canonical `agents.wachiman-reviewer.steps`; tokens sum `output + reasoning` as billable output with `input` uncached and API-equivalent `PRICES` + `WACHIMAN_PRICE_PER_MTOK`. | Source: verified locally against opencode v2.6.6 (no `--json-schema` or `--dir` flag; stdin handles 155 KB+ prompts; output excludes reasoning; input excludes `cache.read`; `step_finish.cost` is 0 on subscription). Per-step text tracking avoids intermediate tool narration breaking JSON parsing. Rejected: argv prompts (E2BIG on large diffs) or trusting `cost: 0`. | `opencode run` adds a native `--json-schema` flag or reports subscription API-equivalent cost | `docs/providers/opencode.md` |
| 6 | Skip non-OpenCode `.wachiman.yml` models (e.g. `claude-sonnet-5-5`) via `skippedFileModel("opencode", model)`. | Source: `src/repo-settings.ts` Antigravity pattern. Lets developers run `WACHIMAN_PROVIDER=opencode wachiman local` in repos whose `.wachiman.yml` configures a Claude model without failing preflight. | Repo settings gain per-provider model maps | `docs/features/providers.md` |

## Out of scope

- GitHub Actions / CI `opencode` workflow installation and `OPENCODE_API_KEY` CI route.
- `webfetch` (`--allow-web-fetch`), `--exec`, split static system prompt (`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT`), and `WACHIMAN_K9_PROVIDERS` support for `opencode`.
- `wachiman doctor` / `wachiman init` / `wachiman accounts` provider-specific UX (same documented boundary as Antigravity).
- Updating footer `ESTIMATE_NOTE` wording shared across subscription providers.

## Failures this must protect against

- Connecting to a background `opencode` server (missing `--standalone`) and silently bypassing read-only permissions or picking up user plugins/instructions.
- Malformed `OPENCODE_CONFIG_CONTENT` JSON being silently dropped by `opencode` and falling back to permissive default `build` agent permissions.
- Running inside the reviewed PR head `cwd` and loading untrusted `AGENTS.md`, `opencode.json`, `.opencode/`, or hooks.
- Prefix collision in `external_directory` rules allowing `/repo-evil/x` when `/repo` is granted.
- Passing unsupported `#medium` to `opencode-go/deepseek-v4.1-flash` and failing with `provider.no-route: Variant unavailable`.
- Multi-step tool narration in earlier `text` events breaking JSON extraction of the final `structuredOutput`.
- Forwarding `OPENCODE_API_KEY`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `GH_TOKEN`, or `SSH_AUTH_SOCK` to the child process, or leaking `OPENCODE_API_KEY` in review output.
- A `.wachiman.yml` containing `model: claude-sonnet-5-5` crashing `WACHIMAN_PROVIDER=opencode wachiman local` in preflight.

## Acceptance criteria

- [ ] **AC1** `src/providers/opencode.ts` implements `ProviderAdapter` (`name: "opencode"`, `auth: "subscription"`) driving `opencode run --standalone --archived --format json --agent wachiman-reviewer -m <model>` via stdin prompt transport (`locatePrompt` with `shell: false`), supporting `setEffort`, `modelLabel`, `leaksSecret`, and `preflight` (price check, `opencode --version`, `opencode auth list --standalone --format json`, and `opencode models --standalone`).
- [ ] **AC2** Model & variant resolution normalizes bare names to `opencode-go/<model>` (default `opencode-go/deepseek-v4.1-flash`), clamps `Effort` to each known model's supported `#variant` values, preserves pre-suffixed `#variant` slugs, and omits `#variant` for unknown models so unsupported variants never fail with `provider.no-route`.
- [ ] **AC3** Hardening & isolation start `opencode` in an empty scratch `cwd` with an empty scratch `XDG_CONFIG_HOME` (keeping user `HOME`/`XDG_DATA_HOME` for OAuth `opencode.db`), set project/Claude-Code/autoupdate disable env vars, pass strict JSON `OPENCODE_CONFIG_CONTENT` (deny-all default + `read`/`glob`/`grep` allow + `/proc/*` deny + scoped `external_directory` `${dir}/*` allows for `[cwd, ...addDirs]` only + optional `steps` from `request.maxTurns`), allowlist child env (never forwarding `OPENCODE_API_KEY`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `GH_TOKEN`, `SSH_AUTH_SOCK`, proxies, or `NODE_OPTIONS`), refuse `webfetch` and split prompt requests, and detect `OPENCODE_API_KEY` in `leaksSecret`.
- [ ] **AC4** NDJSON stream parsing, structured output, token accounting, and error handling sum `tokens.input`, `tokens.output + tokens.reasoning`, `tokens.cache.read`, `tokens.cache.write` across `step_finish` events, compute API-equivalent USD cost from `PRICES` or `WACHIMAN_PRICE_PER_MTOK`, enforce `outputSchema` via schema prompt block + per-step `text` extraction (handling bare JSON, fenced JSON, and multi-step narration), kill on `timeoutMs` (`SIGKILL`, `costKnown: false`, `terminalReason: "timeout"`), and map NDJSON `error` events + stderr through `classifyProviderError` (including `invalid credential` as `auth`).
- [ ] **AC5** `src/providers/index.ts`, `src/config.ts`, `src/local.ts`, and `src/repo-settings.ts` wire `opencode` as a local-only subscription provider (`wachiman local` and `wachiman ask`): `PROVIDER_NAMES` includes `"opencode"`, `DEFAULT_MODELS.opencode = "opencode-go/deepseek-v4.1-flash"`, `DEFAULT_VERIFIER_MODELS.opencode = "opencode-go/deepseek-v4.1-flash"`, `getProvider("opencode", ...)` refuses non-subscription mode, `localProviderAllowed` accepts `opencode` and refuses `--profile`, `openLocalOpencodeSession` rejects incompatible Claude/GPT verifier models and notes unused `OPENCODE_API_KEY`, and `skippedFileModel` skips non-OpenCode `.wachiman.yml` models.
- [ ] **AC6** Unit and isolation tests (`src/providers/opencode.test.ts`, plus updates to `config.test.ts`, `local.test.ts`, `repo-settings.test.ts`, `errors.test.ts`, and `test/provider-isolation.test.ts`) cover preflight, model/variant clamping, env/config isolation, `external_directory` scoping, stdin transport, multi-step NDJSON parsing, structured output parsing, timeout/error classification, secret leak detection, and local session wiring.
- [ ] **AC7** Documentation is added/updated in `docs/providers/opencode.md`, `docs/features/providers.md`, `docs/configuration.md`, `docs/on-your-machine.md`, and `docs/specs/2026-12-20-opencode-provider-design.md`.
- [ ] **AC8** Full validation (`bun test`, `bun run lint`, `bun run check`, `bun run fmt:check`) passes and a live local smoke test exercises `WACHIMAN_PROVIDER=opencode` (`opencode-go/deepseek-v4.1-flash`) on a signed-in `opencode` session.
