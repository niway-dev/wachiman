---
title: Model providers
description: The adapter boundary behind every review, the CLI adapters that do the reading (Claude Code, Codex, Antigravity and OpenCode), and the opt-in local cross-provider role routing and home provider registry.
lastVerified: 2026-12-26
paths:
  - src/providers
  - src/local.ts
---

## What it does

Every review hands its reading work to one agent CLI, chosen with `WACHIMAN_PROVIDER`. `claude-code`
(the default) runs `claude -p`. `codex` runs `codex exec`. `antigravity` runs `agy` on your Gemini
subscription and works in `wachiman local` and `ask` only. `opencode` runs `opencode` on your
OpenCode Go subscription (or, with an explicit local opt-in, `OPENCODE_API_KEY`) and works in
`wachiman local`, `ask` and the reusable workflow (`provider: opencode`, with `OPENCODE_AUTH_JSON`
or `OPENCODE_API_KEY` in CI). Filtering,
risk, batches, retries, budgets and posting do not change with the provider. The hardening, the
cost rules and the setup of each adapter are in [Claude Code](../providers/claude-code.md) and
[Codex](../providers/codex.md) and [Antigravity](../providers/antigravity.md) and
[OpenCode](../providers/opencode.md); this page keeps the rules that hold across all four and the CI credentials. What only Codex does is in [Codex provider](codex-provider.md). Codex exists because a
reviewer from the author's model family shares its blind spots ([record](../research/2026-12-11-providers-record.md#why-a-second-provider-2026-10-26)).
A review defaults to one provider on every stage; local runs may opt into stage-level cross-provider
role routing below. Two full reviews merged into one, and other OpenAI-compatible or local models,
remain non-goals.

## How it works

1. `loadConfig` in `src/config.ts` reads `WACHIMAN_PROVIDER` and `WACHIMAN_MODEL`. `getProvider` in
   `src/providers/index.ts` builds the adapter. An unknown name stops the run at startup.
2. The engine calls `preflight()` before any paid call: the binary answers, the key or sign-in
   exists, and (Codex, in API-key mode) the model has a known price.
3. The engine calls `run(request)` once per batch, several at a time. The request holds the working
   directory, extra readable directories, neutral tools (`read`, `glob`, `grep`, `webfetch`), a
   dollar cap, a turn cap, a time limit, an optional output schema and the prompt.
4. Claude Code maps the neutral tools to its own read-only tools. Codex maps them to reads, because
   its model reads by running shell commands inside Codex's sandbox. Codex refuses a request that
   asks for `webfetch`. The output schema goes in as `--output-schema`, and the answer is read from
   `--output-last-message`; when a schema is set, the answer must parse as JSON or the call fails.
   The session starts in an empty scratch directory (`--cd`), so the prompt gives the head's
   absolute path for the model to read by. Antigravity and OpenCode also refuse `webfetch`, carry
   the read-only rules in their session settings and check the answer locally. Antigravity passes
   the schema through `--json-schema`. OpenCode includes it in the prompt.
5. The adapter returns a `ProviderResult`: the parsed answer or text, cost, token usage, and a
   `terminalReason` of `success`, `budget`, `turns`, `timeout` or `error`.
6. Before posting, the engine runs a two-layer credential guard (`src/secrets.ts`): `leaksSecret` plus
   configured environment secrets (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`,
   `OPENCODE_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, `TYPESAFE_API_KEY`, `WACHIMAN_LEDGER_TOKEN`,
   `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) and the secrets extracted from `OPENCODE_AUTH_JSON` in literal
   or obfuscated forms throw and post nothing; after that
   passes, generic credential shapes (`ghp_`/`ghs_`/`github_pat_`, `AKIA`/`ASIA`, `xox*-`, `AIza`, PEM
   private keys) are redacted to `[REDACTED]` outside HTML comments.
7. In CI, Claude Code picks its credential by presence: `CLAUDE_CODE_OAUTH_TOKEN` when set, else
   `ANTHROPIC_API_KEY` (`resolveClaudeAuth` in `src/providers/claude-code.ts`). The reusable
   `review.yml` declares both secrets with `required: false` and passes the token wherever it passes
   the key. `templates/wachiman-review-caller.yml` passes both; `templates/caller-workflow.yml` carries
   the token as a commented alternative line. OpenCode does the same with `OPENCODE_AUTH_JSON` when
   set, else `OPENCODE_API_KEY` (`resolveOpencodeAuth` in `src/providers/opencode.ts`), with no
   fallback from the export to the key. With neither set in CI, preflight names both variables.
8. `wachiman local` uses the signed-in CLI (`auth: "subscription"`) in place of an API key for
   Codex, Antigravity and OpenCode. K9 units can also run on another local provider, but only in
   local mode. OpenCode additionally has an explicit local `api-key` mode (`WACHIMAN_OPENCODE_AUTH=api-key`)
   and CI credential modes (`oauth-token` from `OPENCODE_AUTH_JSON`, or `api-key`).

## Local role routing and the home provider registry

`wachiman local` can send one review stage to another local provider without a second full review.
The default stays one provider on every stage.

- **Stage selectors (local only):** `WACHIMAN_VERIFIER_PROVIDER`,
  `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` / `_MODEL` / `_EFFORT`, and the generalized
  `WACHIMAN_K9_PROVIDERS` accept all four local providers (`claude-code`, `codex`, `antigravity`,
  `opencode`). Role model slugs accept `/`, `_`, `.`, `-` and `#`; `#variant` is accepted only for
  `opencode`. Cross-provider role variables are refused by CI and non-local entry points;
  `wachiman ask` and the local form of `memory seed` ignore them with one note.
- **Home provider registry:** `~/.wachiman/config.json` (`version: 1`, additive) accepts optional
  `providers` (registered local providers), `roles` (`verifier`, `squadSpecialist`, `k9`) and
  `fallback` (`{ provider, model?, effort? }`). Shape and unknown keys are validated on read while
  existing `version: 1` files stay valid. Provider membership is checked by `resolveLocalRoles` when
  roles resolve, not in `problemOf`, so an unregistered provider never blocks `profile`/`project`
  recovery. `.wachiman.yml` can never name a provider, role or fallback.
- **Precedence:** whole-role explicit environment > `config.json` `roles` > primary provider.
  Config-sourced verifier models carry source `"home"` so `.wachiman.yml` cannot overwrite them;
  config-sourced specialist model and effort stay explicit for adaptive effort. Named presets
  (`deep-pair`, `quota-saver`) wait until [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101)
  measures winning defaults.
- **Auxiliary preflight failures degrade to primary:** with `WACHIMAN_ON_PROVIDER_UNAVAILABLE=warn`
  an auxiliary role whose adapter preflight fails logs one warning and runs on the primary (the
  verifier is rebuilt on the primary's default verifier model, the specialist falls back to primary,
  the affected K9 unit is omitted). `fail` exits 2. Claude account/key errors (`ANTHROPIC_API_KEY`,
  bad `--profile`, corrupt `config.json`, failed profile confirmation) never degrade and exit 2.
- **One call-error fallback to primary:** a secondary specialist or cross-provider verifier that
  fails (or a specialist with no structured output) retries once on the primary when the remaining
  budget (`budgetUsd - failedCost`) is at least `MIN_BATCH_USD`, never after a budget stop. The
  failed call's cost and usage are counted, one warning is logged, and findings/verification name
  the provider and model that actually answered. A cross-provider verifier still runs when the
  primary account refused an earlier batch, and never falls back to that refused primary.
- **Run-level quota failover:** the primary changes only in `runLocal`, when `config.json`
  explicitly sets `fallback` to a provider different from the primary and the run stops with
  `quota`. It logs a loud warning and reruns once on a fresh fallback session with recomputed
  defaults (`provider`, `model ?? DEFAULT_MODELS[provider]`, `effort ?? config.effort`) and no
  nested fallback. Without `fallback` the partial review is returned unchanged. Claude account
  errors never fail over.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_PROVIDER` | `claude-code` | Environment. The reusable workflows pass their `provider` input through | `codex` selects the Codex adapter and its default model, `gpt-6.1-sol`; `antigravity` selects `agy` and `gemini-4-neon` (local only); `opencode` selects `opencode` and `opencode-go/deepseek-v4.1-flash` (local, or CI with `OPENCODE_AUTH_JSON`/`OPENCODE_API_KEY`); `opencode-free` selects zero-login `opencode` free models defaulting to `opencode/deepseek-v4.1-flash-free` (local only) | Not retired: it is the selector |
| `WACHIMAN_MODEL` | `claude-sonnet-5-5` (Claude Code), `gpt-6.1-sol` (Codex), `gemini-4-neon` (Antigravity), `opencode-go/deepseek-v4.1-flash` (OpenCode), `opencode/deepseek-v4.1-flash-free` (OpenCode Free) | Environment, then the per-provider default in `DEFAULT_MODELS` | Sets the model the call runs on and the footer names | Not retired |
| `WACHIMAN_EFFORT` | `high`; `auto` on Antigravity, OpenCode, OpenCode Free and Codex in a local run | Environment. Passed to the CLI, except that the Antigravity, OpenCode, OpenCode Free and Codex adapters clamp it to what the model family accepts (OpenCode and OpenCode Free append a `#variant` suffix; Codex clamps `max` to `xhigh` on Sol/Codex models and keeps `max` on Astra) | Reasoning effort. `auto` (also `effort: auto` in `.wachiman.yml`) picks it from the size and risk of the change in `wachiman local`; see [Antigravity](../providers/antigravity.md#adaptive-effort-effort-auto), [OpenCode](../providers/opencode.md#models-variants-effort-and-cost) and [OpenCode Free](../providers/opencode-free.md) | Not retired |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude Code only. Wins over `ANTHROPIC_API_KEY` when set | Bills the call to a subscription token from `claude setup-token` | Not retired |
| `OPENCODE_AUTH_JSON` | unset | OpenCode CI (`provider: opencode`). Wins over `OPENCODE_API_KEY` when non-empty | Imports an `opencode auth export --standalone opencode` export per call into scratch storage for the subscription (`auth: "oauth-token"`) | Not retired |
| `OPENCODE_API_KEY` | unset | OpenCode CI when `OPENCODE_AUTH_JSON` is empty, or local `WACHIMAN_OPENCODE_AUTH=api-key` | Bills OpenCode calls to a Console API key with scratch data/state homes (`auth: "api-key"`) | Not retired |
| `WACHIMAN_VERIFIER_PROVIDER` / `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` / `WACHIMAN_K9_PROVIDERS` | primary provider | Operator environment, `wachiman local` only; `config.json` `roles` below it | Route the verifier, squad specialists or named K9 units to another local provider; model slugs accept `/` and OpenCode-only `#variant`. Refused in CI; ignored with a note by `ask` and `memory seed` | Not planned |
| `WACHIMAN_OPENCODE_AUTH` | `subscription` | Operator environment, local commands (`local`, `ask`, `memory seed`'s local form); `subscription` or `api-key` | `api-key` uses `OPENCODE_API_KEY` with isolated scratch data/state/cache homes; unset stays on the signed-in subscription and ignores an ambient key with a note. Refused in CI, which uses `OPENCODE_AUTH_JSON`/`OPENCODE_API_KEY` | When local and CI OpenCode credential modes unify |

Codex-only flags (`WACHIMAN_PRICE_PER_MTOK` and the Codex dry run) are in
[Codex provider](codex-provider.md#modes--flags); local Codex is in [local review on Codex](local-codex.md#modes--flags).
`WACHIMAN_K9_PROVIDERS` and the role selectors above accept every local provider, and
`WACHIMAN_PRICE_PER_MTOK` also prices Antigravity and OpenCode models that have no built-in price.

## Contracts

- **The engine sees one interface:** `ProviderAdapter` in `src/providers/types.ts` (`preflight`,
  `modelLabel`, `leaksSecret`, `run`, and an optional `setEffort`). Sandbox rules, output parsing and cost accounting stay inside
  each adapter.
- **Code leaves the machine only to a service the consumer chose:** primary-provider failover runs
  only for an explicitly configured `fallback` in `config.json`; auxiliary role failures fall back
  only to the primary; and an ambient `OPENCODE_API_KEY` never enables OpenCode `api-key` mode.
- **Billing labels follow the adapter:** OpenCode subscription and CI `oauth-token` runs report
  estimates; `api-key` mode reports `auth: "api-key"` (billed), so API-key charges are not labelled
  a subscription estimate. `billed` is the credential category for spend metered to a key; dollar
  amounts on a subscription or estimate-only route are computed from token counts at configured
  prices.
- **A Claude Code CI run with no credential fails naming both:** with neither `ANTHROPIC_API_KEY` nor
  `CLAUDE_CODE_OAUTH_TOKEN` set, `preflight` stops before any call and names both variables.
- **An OpenCode CI run chooses `OPENCODE_AUTH_JSON` first and never falls back:** a non-empty export
  selects `auth: "oauth-token"`; `OPENCODE_API_KEY` is excluded from the child environment and
  preflight never retries with it. With neither set in CI, preflight names both variables.
  `OPENCODE_AUTH_JSON` is validated as non-empty valid JSON, imported per call via
  `opencode auth import --standalone` on stdin into a `0o700` scratch `XDG_DATA_HOME` (removed after
  preflight and in each call's `finally`), and never enters child env, argv or error messages.
- **A subscription run's dollar figure is an estimate, and the note precedes it:** the footer puts
  the estimate note before the dollar figure, so `readAutoCost` and the other signed-footer readers
  parse old and new footers alike (`ESTIMATE_NOTE` and `isEstimate` in `src/cost.ts`).
- Codex's own contracts (read-only sandbox, time and observed-command bounds, never with an OIDC
  token, one lent file, K9 only locally) are in [Codex provider](codex-provider.md#contracts).

## Decisions

- **Resume a capped Codex review in its scratch home.** A [closing message](../providers/codex.md#when-the-command-cap-stops-a-call)
  can recover what the model already read within the original deadline. Saving the thread in the
  developer profile was rejected because it could retain reviewed code. Reopen if Codex changes
  session storage, cumulative usage or the sandbox available on resume.

- **Keep a turn-capped Claude review in one process.** Up to [two closing messages](../providers/claude-code.md#when-the-turn-cap-stops-a-call)
  can recover an answer from the files already read within the original time and dollar limits.
  *Rejected:* resuming a saved session, which would write reviewed code to the local profile even
  on successful calls and could leave it there after a crash. *Reopen when:* Claude changes how
  the stream handles turn limits or reports spend across messages.
- **An OpenCode call that reaches its turn cap is asked for its answer, not discarded.** Measured on
  2026-12-25 with DeepSeek V4.1 Flash on three large pull requests: 15 of 29 calls ended at the cap
  with no usable answer, and the 27 labelled bugs in their files were never looked at. The trace
  showed why: OpenCode's last-step message asks for a prose report, and one extra key on one finding
  failed a 36 KB answer. The adapter now sends one closing message to the same session and repairs
  small schema slips ([how a call runs](../providers/opencode.md#how-a-call-runs)). On the files that
  had gone unreviewed, calls that reached the cap then answered through the closing message. A larger turn cap was rejected as the fix: cost grew with the cap and
  labelled bugs found did not.
- **The closing message is shared by both OpenCode adapters and is sent at most twice.** Of 38 calls
  run with the first version, the 4 that still failed had all returned a complete answer with one
  slip; one was a stray bracket in a 14 KB answer, which no repair fixes safely. A second closing
  message that names the fault costs one turn, against repeating the batch. The free adapter had its
  own run path and had not received the closing message; a forced five-turn call on the free tier
  then answered through it in one more step.
- **Adaptive effort is resolved in `wachiman local`, after the diff is read, through `setEffort`.** The
  adapters are built before the diff exists, so `auto` starts at a provisional `medium` and
  `applyAdaptiveEffort` (`src/local.ts`) sets the real effort on the provider, the verifier and the K9
  providers once the files are known. The rule (`src/adaptive-effort.ts`) is deterministic: size of
  the production lines and files, and the squad gate's sensitive-boundary words, never a model call.
  Antigravity, OpenCode and Codex default to it because a subscription's limit is what a fixed `high` spends fastest.
  *Rejected:* a model call to size the change (spends what it saves); resolving it in CI (no local
  diff, and the workflow does not run Gemini or local CLIs). *Reopen when:* a measured run shows a tier's effort
  misses findings the next one finds, or CI gains a Gemini provider.
- **Antigravity is local only, and named for the CLI.** `agy` has no API-key mode here, and a direct
  Gemini API adapter would need its own isolation and key handling. *Rejected:* a `gemini` provider
  that later changes meaning. *Reopen when:* the owner wants Gemini reviews in CI.
- **Antigravity checks both native and text answers against the requested schema.** A complete
  review can come wrapped in prose. The engine also rejects a review without a `findings` array
  before normalizing paths so other batches survive. *Rejected:* defaulting to an empty array,
  which would mark the files reviewed. *Reopen when:* a captured `agy` reply contains a valid
  answer the [shared parser](../providers/antigravity.md#how-a-call-runs) misses.
- **Cross-provider review is an opt-in exception to the single-provider non-goal, and only in
  `wachiman local`.** Stage-level routing (Adaptive Squad specialists, verifier and K9 units)
  sends only the code of that stage to another local provider the consumer already configured;
  the default remains one provider on every stage. Preliminary 15-PR runs showed complementary
  High-severity catches between Claude Sonnet 5.5 and OpenCode DeepSeek V4.1 Flash, while DeepSeek
  as specialists and Sonnet as verifier fit latency and cost better than a second full review.
  *Rejected:* two full reviews merged (doubles latency and noise), a slow DeepSeek verifier on
  interactive Patrol, or enabling cross-provider routing in CI. *Reopen when:* the
  [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101) measurement
  shows no recall, cost or latency gain on any cross-provider arm.
- **Asymmetric fallback: auxiliary roles fall back to primary, and primary fails over only at run
  level.** A secondary auxiliary role degrades to the primary on preflight failure (unless
  `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`) and retries once on the primary on a call error within
  remaining budget. A primary provider fails over only when `config.json` explicitly configures a
  different `fallback` and the run stops on `quota`; `runLocal` then reruns once on a fresh session.
  Claude account/key refusal (`ANTHROPIC_API_KEY`, bad profile, corrupt config) never degrades.
  *Rejected:* mid-batch adapter swapping in the engine scheduler; silent failover to unapproved
  CLIs on `PATH`; automatic fallback from a subscription to an API key. *Reopen when:* a run needs
  strict fail-closed secondary verification beyond `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`, or
  mid-review failover becomes worth the scheduler complexity.
- **One model-slug grammar across all local role providers.** `WACHIMAN_K9_PROVIDERS` and the
  role specs accept all four local providers; slugs match `/^[A-Za-z0-9._/#-]+$/` with `#variant`
  allowed only for `opencode`. Codex K9 calls keep the 300-second cap
  (`K9_CODEX_CALL_TIMEOUT_S`); every other provider uses `WACHIMAN_CALL_TIMEOUT_S`. *Rejected:* an
  OpenCode-only K9 variable; allowing `#` on non-OpenCode adapters; applying the Codex quiet cap
  to other providers (would cause spurious timeouts). *Reopen when:* a provider needs another
  slug character or its own K9 timeout cap.
- **Local provider and role bindings live in `~/.wachiman/config.json`, never `.wachiman.yml`.**
  Additive `providers`, `roles` and `fallback` fields extend the `version: 1` home config with
  whole-role precedence (explicit env > `config.json roles` > primary); config-sourced verifier
  models carry source `"home"` so `.wachiman.yml` cannot overwrite them. An untrusted reviewed
  repository must never choose a provider or binary. *Rejected:* reading routing from
  `.wachiman.yml`; introducing named presets (`deep-pair`, `quota-saver`) before the 15-PR
  benchmark measures defaults. *Reopen when:* benchmark results establish preset defaults or the
  owner asks for CLI setup writers.
- **OpenCode local `api-key` mode is an explicit opt-in and never activated by an ambient key.**
  By default local runs use the signed-in `opencode` on an OpenCode Go subscription
  (`auth: "subscription"`). `WACHIMAN_OPENCODE_AUTH=api-key` opts a local run into
  `OPENCODE_API_KEY` with per-call scratch `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` so
  it can never silently bill the local OAuth `opencode.db`; an ambient key without the variable is
  ignored with a note. *Rejected:* an `opencode-go` provider name coupling the selector to one plan;
  auto-falling back from a subscription to an ambient key. *Reopen when:* a live smoke check with a
  real Console key changes the api-key model-prefix or pricing assumptions.
- **OpenCode CI credentials prefer `OPENCODE_AUTH_JSON` and never fall back, importing per call
  into scratch storage.** A non-empty `OPENCODE_AUTH_JSON` (from
  `opencode auth export --standalone opencode`) selects `auth: "oauth-token"` and wins over
  `OPENCODE_API_KEY`; with both set, the key is excluded from the child environment and preflight
  never falls back. Whether a static export survives refresh-token rotation on use is not verified.
  The export is validated as non-empty valid JSON, imported via
  `opencode auth import --standalone` on stdin into a `0o700` scratch `XDG_DATA_HOME` per preflight
  and per call (`runOnce`), and the scratch directory is removed in `finally`; there is no
  persistent credential file on disk. With no export, `OPENCODE_API_KEY` selects `auth: "api-key"`
  with scratch data/state homes; neither set in CI names both variables. *Rejected:* writing a
  persistent `opencode.db` in `$HOME` in a workflow step; falling back from the subscription export
  to the key. *Reopen when:* OpenCode adds a single long-lived headless subscription token variable,
  `opencode run` accepts credentials through an isolated environment variable, or the export JSON
  schema changes.
- **The OpenCode CI installer pins npm tarballs with integrity checks.** `src/install-opencode.sh`
  detects `linux`/`darwin`, `x64`/`arm64`, x64 AVX2-less `-baseline` and Linux `-musl` targets,
  downloads `@opencode/cli-<target>@<version>` from `registry.npmjs.org`, verifies the tarball
  against `OPENCODE_SHA256` when set or npm `dist.integrity` (SHA-512) otherwise, extracts only
  `package/bin/opencode`, and installs it `0755`; any mismatch fails closed. *Rejected:* piping
  `https://opencode.ai/v2/install | bash` or `npm install -g`. *Reopen when:* OpenCode publishes a
  standalone binary manifest outside npm.
- **OpenCode refusal notices are provider-aware; the ledger guard and `ESTIMATE_NOTE` stay
  unchanged.** `refusalNotice` (`src/engine.ts`) and `describeCall` (`src/call-message.ts`) name
  OpenCode and the matching CI credential (`OPENCODE_AUTH_JSON` with the export command, or
  `OPENCODE_API_KEY`) without altering Claude wording. `wachiman-platform.yml` keeps its OIDC ledger
  guard (`provider !== "claude-code"`), so with a `ledger_url` and OIDC token an OpenCode run is
  refused; callers use `review.yml` without a ledger. `ESTIMATE_NOTE` also stays as it is. The
  OpenCode CI flow and its `/proc` isolation on `ubuntu-latest` remain **not verified**.
  *Rejected:* enabling a ledger for OpenCode before runner isolation is proven; generalizing the
  estimate wording in the same change. *Reopen when:* OpenCode `/proc` isolation is verified on
  `ubuntu-latest` with a ledger, or `ESTIMATE_NOTE` is generalized.
- **OpenCode defaults to `opencode-go/deepseek-v4.1-flash` with `auto` effort locally, `1800s`
  per-call timeout, and a same-provider verifier matching `WACHIMAN_MODEL`.** In subscription and
  `oauth-token` modes, bare model names are qualified with the `opencode-go/` prefix; an explicit `<provider>/<model>`
  or pre-suffixed `#variant` is kept. In `api-key` mode the slug is kept as written (no
  `opencode-go/` is added) and preflight's `models --standalone` check does not enforce an
  `opencode-go/` prefix. A known model's effort is clamped to the variants it accepts (`medium`
  becomes `low` on `deepseek-v4.1-flash`), and an unknown model is passed without a suffix so an
  unsupported variant never fails with `provider.no-route`. On the 2026-12-20 15-PR + 3-PR
  validation, `high` added 0 High bugs on Small/Medium PRs (+6–11 min) while adding +2 High bugs on
  complex cross-file PRs (`cline-15644`), so `auto` is the local default (Small/Medium run at `low`,
  Large/Sensitive escalate to `high`, verifier runs at `low`). When `WACHIMAN_VERIFIER_MODEL` is
  unset on a same-provider OpenCode run, it inherits `WACHIMAN_MODEL` (so `*-fast` models do not
  bottleneck on the slow default verifier). A `.wachiman.yml` model that is not an OpenCode model
  (including bare `claude-*`/`gpt-*` slugs) is skipped. *Reopen when:* the default OpenCode Go model
  changes, DeepSeek V4.1 Flash gains a `medium` variant, or a live Console smoke check confirms the
  API-key model prefixes.
- **OpenCode hardening relies on `--standalone`, a scratch config home and strict
  `OPENCODE_CONFIG_CONTENT`.** Each call starts in an empty scratch `cwd` with scratch
  `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`. Subscription mode seeds a per-call
  `XDG_DATA_HOME/opencode/opencode.db` (`0o600`) with a transactional copy of schema migrations and
  only the sign-in credential tables (never session history or `env_secret`); if seeding fails it
  logs a one-time warning and falls back to the shared user `XDG_DATA_HOME` while config, state and
  cache remain isolated scratch directories. `oauth-token` mode imports `OPENCODE_AUTH_JSON` into a
  fresh `0o700` scratch `XDG_DATA_HOME` per preflight and per call and never forwards the export or
  key; `api-key` mode forwards `OPENCODE_API_KEY` and keeps an empty scratch `XDG_DATA_HOME` too, so
  the session can only see the key and never both the key and the OAuth database. Structured output
  is admitted only from a completed final step whose `step_finish` reason is neither `tool-calls`
  nor `error` (step-local text resets on `step_start`); model-generated schema diagnostics get
  `providerError: "other"` and never feed provider error classification or transient retries, while
  native OpenCode `provider.rate-limit`/`provider.quota`/`provider.auth` errors map directly to
  `rate_limit`/`billing`/`auth`. `wachiman doctor`'s OpenCode check shares the adapter's
  `needs_auth`-rejecting sign-in predicate and 30-second timeout, and supports
  `WACHIMAN_OPENCODE_AUTH=api-key` by requiring `OPENCODE_API_KEY` and probing `models --standalone`
  in isolated scratch XDG homes. All modes keep the same read-only rules: project, Claude Code and
  auto-update loaders disabled; the deny-all session config allows only `read`/`glob`/`grep`, denies
  `/proc/*`, scopes `external_directory` to `${dir}/*` for the head and extra readable directories
  plus each directory's real path for symlinks; `webfetch` is refused; the environment is
  allowlisted (`OPENCODE_API_KEY` excluded unless `api-key` mode, `OPENCODE_AUTH_JSON` always
  excluded, `GH_TOKEN`, `SSH_AUTH_SOCK`, proxies and `NODE_OPTIONS` always excluded);
  `leaksSecret` checks the exact `OPENCODE_API_KEY` value and the secrets extracted from
  `OPENCODE_AUTH_JSON` (verbatim and obfuscated) in every mode; a timeout kills the child with
  `SIGKILL`. *Rejected:* running in the pull request's head `cwd`, forwarding both the key and the
  user's OAuth data home, or using `--agent plan` (which allows shell and web fetch). *Reopen when:*
  OpenCode adds a native read-only sandbox flag or a no-session-persistence mode.
- **Repository `.wachiman.yml` models are filtered per provider through one helper per family.**
  `skippedFileModel` skips a non-Codex model on Codex (`isKnownCodexModel`: a `CODEX_PRICES` key or
  a `gpt-`, `o<n>` or `codex-` id without `#variant`) with a warning, mirroring the Claude,
  Antigravity and OpenCode checks. The same helper backs local verifier checks. *Rejected:* applying
  any file model and letting preflight reject it later. *Reopen when:* Codex accepts `#variant`
  slugs or a repo needs a different model family routed to Codex.
- **Only a completed Codex turn clears the latest failure.** Codex 0.174.0 emitted
  `error` while reconnecting to a local stub, then completed with a valid answer. Keeping the first
  error would make the engine discard that answer and retry. *Rejected:* matching the wording of
  reconnect notices, which can also precede a failure. *Reopen when:* Codex distinguishes retries
  from terminal errors with separate event types.
- **Explicit account limits take precedence over temporary throttling.** Claude subscription
  refusals and Antigravity model quota refusals count as `billing` because a short backoff cannot
  restore the account. A daily, weekly or monthly quota or a reset in hours or days outlasts
  the retry. Antigravity joins errors and stderr on separate lines, so the classifier checks
  nearby text across line breaks. Claude's fast-mode cooldown still allows standard speed.
  Rate limits and free usage limits stay retryable. Claude's "You've hit your … limit" counts only at
  the start of a line, because a failed call can quote the reviewed product. *Rejected:* treating every
  `RESOURCE_EXHAUSTED` as billing. A per-minute limit can clear on retry. *Reopen when:* a live
  refusal contradicts the binary fixtures or a provider exposes the reset window as a structured
  field.
- **OpenAI underscore error codes share the Anthropic provider-error classes.** `usage_limit_reached`
  maps to `billing`; `invalid_api_key`, `refresh_token_reused`, `refresh_token_revoked`,
  `token_expired` and `access token could not be refreshed` map to `auth`. *Rejected:* relying on
  prose word matches alone. *Reopen when:* Codex renames one of these codes or emits a new one.
- **One adapter interface with one method, `run`.** The engine keeps every review rule and each
  adapter brings its own sandbox, output path and cost. *Rejected:* a plugin system (more surface than
  two adapters need) and an engine-owned agent loop over the OpenAI Responses API (the engine would
  then own file tools and their path checks, beside the key). *Reopen when:* a third adapter does not
  fit `types.ts`; then redraw the interface, as its header says.
- **In CI, the Claude subscription token is chosen by presence and never falls back to the key.** The
  owner deactivated the per-token Console key for cost and wanted the automatic reviews on their own
  subscription; with both set, `claude -p` would bill the key, so the token wins and the key never
  reaches the child. A refusal (plan access, usage limit, rejected token) goes through
  `on_provider_unavailable`, naming the token. This forwards one variable minted on purpose for CI
  from a secret, and the engine learns nothing about the sign-in, so the local mode's rule against
  reading sign-in tokens, and its reopen, do not apply ([record](../research/2026-12-12-providers-record.md#why-a-ci-subscription-token)).
  *Rejected:* automatic fallback to the key (a usage-limit stop becomes a silent per-token bill, the
  cost the owner switched off); an `auth` workflow input (a second source of truth, and
  `auth: oauth` with no token is one more failure); reading the laptop's sign-in from the keychain
  or `~/.claude` (CI has no laptop). *Reopen when:* Anthropic changes how `claude -p` treats the
  token (precedence, bare mode, capability, CI terms); a run shows no `total_cost_usd` with the
  token (then drop the dollar guard for it and bound by work only); or the owner wants a fallback or a spend cap
  across both credentials.
- **Two-layer outgoing secret guard: refuse on configured secrets and provider key shapes, redact generic shapes.**
  Layer 1 (`containsSecretValue` + `envSecrets` in `src/secrets.ts`) always runs before Layer 2
  (`redactGenericSecrets`) so a leaked runner credential aborts posting instead of being silently
  redacted. Active provider credentials passed to `leaksKey` are checked verbatim at any non-empty
  length; other engine environment secrets (`envSecrets`) and all obfuscated checks use a 12-character
  floor (avoiding spurious stripped matches on short non-secret strings while covering every real token
  format) across literal, reversed, 3-alignment base64/base64url, hex (contiguous, space- or
  colon-separated), percent-/`\xNN`/`\uXXXX`-encoded, whitespace-/U+200B-stripped, and
  alphanumeric-split forms (stripping U+200B ensures secrets altered by `sanitiseMarkdown` still match). Only after that check passes are
  generic credential patterns redacted to `[REDACTED]` (with linear-time PEM scanning, including
  single-line or JSON-escaped truncated PEM blocks). Redaction skips HTML comments so signed engine
  markers (`<!-- wachi:... -->`) are never altered; because model text passes `neutralise` first, model
  output cannot hide a token inside a real HTML comment. Memory proposals carrying a generic token are
  dropped rather than mutated to a broken digest. *Rejected:* aborting the whole review on generic
  fixture tokens; entropy-based scanning (false positives on commit SHAs/hashes). *Reopen when:* a false
  positive redacts non-secret prose, a consumer wants hard refusal on generic shapes, or a realistic secret
  is shorter than 12 characters.
Codex's decisions (sandbox, pinned models, not in CI, no dollar cap, K9 only locally) are in
[Codex provider](codex-provider.md#decisions).

## Gotchas

- `KEY_SHAPE` (`sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}`) was not loosened for the token. It would match
  a token shaped `sk-ant-oat01-…`, but Anthropic does not document the token's shape, so the
  exact-value comparison in `leaksSecret` is the guarantee and the shape match a bonus.
