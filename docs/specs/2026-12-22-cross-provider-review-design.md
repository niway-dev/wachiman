# Cross-provider review combinations, local provider registry, and OpenCode API-key route

- **Status:** proposed (2026-12-22). Tracker: [#526](https://github.com/niway-dev/wachiman/issues/526) (unifies [#474](https://github.com/niway-dev/wachiman/issues/474); benchmark plan: [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101)).

## Summary (one minute)

Wachiman currently restricts a pull request review to one provider except for an experimental `codex`-only `WACHIMAN_K9_PROVIDERS` override. In preliminary 15-PR local validation at commit `210dafde` (publication tracked in [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101)), Claude Sonnet 5.5 Local and OpenCode DeepSeek V4.1 Flash caught complementary High-severity defects (`ao-9954 c01`, `cline-16094 c01`, `cline-15644 c04`/`c05`), with DeepSeek 7.6× cheaper API-equivalent (`$0.050/PR`) but 5.1× slower (`490s` vs `96s` mean wall time). This design adds opt-in local cross-provider stage routing (Squad Specialists, Verifier, and generalized K9), an additive local provider registry with run-level quota failover in `~/.wachiman/config.json`, and an explicit local `OPENCODE_API_KEY` opt-in mode.

```mermaid
flowchart LR
  Diff["Diff + Deterministic Gate"] --> Patrol["Patrol (Primary)"]
  Patrol --> Gate{"standard / exhaustive?"}
  Gate -->|No · light| Verif["Verifier (Primary or Override)"]
  Gate -->|Yes| Spec["Squad Specialists (Secondary)"]
  Spec -.->|Error / no output| Fallback["1 retry on Primary"]
  Spec --> Verif
  Fallback --> Verif
  Verif --> Out["ReviewResult (sources + verification)"]
```

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Cross-provider non-goal (`docs/features/providers.md`) | Two providers on one PR is a non-goal except `codex`-only K9 | Opt-in local cross-provider routing across Squad Specialists, Verifier, and all K9 providers |
| Role routing & preflight (`src/config.ts`, `src/local.ts`, `src/repo-settings.ts`) | Verifier follows primary provider; Squad Specialists reuse primary; K9 is `codex`-only (`[A-Za-z0-9._-]+`); auxiliary preflight failure exits | `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER`/`MODEL`/`EFFORT`, generalized `WACHIMAN_K9_PROVIDERS` (all 4 local providers, `/` and `#` on OpenCode); auxiliary preflight degrades to primary unless `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail` |
| Specialist & Verifier fallback (`src/engine.ts`, `src/squad/run.ts`) | Specialists always run on `core.provider`; verifier skips on primary `refused` and has no cross-provider fallback | Secondary Specialist and cross-provider Verifier each fall back once to primary within remaining budget with counted failed cost/usage and accurate attribution |
| Local provider registry (`src/accounts/config.ts`, `src/accounts/roles.ts`) | `~/.wachiman/config.json` stores only Claude profiles and repo bindings | Additive optional `providers`, `roles`, and explicit `fallback` fields in `config.json`; never read from `.wachiman.yml` |
| Run-level quota failover (`src/local.ts`) | Primary `rate_limit`/`billing` returns a partial review | With explicit opt-in `fallback` configured in `config.json`, `runLocal` reruns once on a fresh fallback session with loud warning; default stays partial review |
| Diagnostics (`src/doctor/checks.ts`) | `wachiman doctor` probes only Claude profile/auth | Additive `providers` check row reports registered non-Claude providers and active role config without reading credential files |
| Local OpenCode API-key opt-in (`src/providers/opencode.ts`, `src/providers/index.ts`) | `opencode` is subscription-only and always ignores `OPENCODE_API_KEY` | Explicit `WACHIMAN_OPENCODE_AUTH=api-key` in local mode uses isolated scratch `XDG_DATA_HOME`/`XDG_STATE_HOME` + `OPENCODE_API_KEY`, never silently overtaking subscription |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Reopen the single-provider non-goal for `wachiman local` via stage-level role routing (`squad.specialist`, `verifier`, `k9`), keeping single-provider default unchanged (Layer 1 release: `flag`). | Preliminary 15-PR runs (`210dafde`) showed complementary High catches between Sonnet 5.5 and DeepSeek V4.1 Flash, while routing DeepSeek into Specialists adds 0s on `light` PRs and routing Sonnet into Verifier removes DeepSeek's slow verifier bottleneck. Rejected: running two full reviews and merging (doubles latency/noise); putting slow DeepSeek `flash` as Verifier on interactive Frontier Patrol (0 recall gain). | Benchmark [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101) shows no recall, cost, or latency gain on any cross-provider arm. | `docs/features/providers.md` |
| 2 | Asymmetric fallback: secondary auxiliary roles (`squad.specialist`, `verifier`, `k9`) degrade to `primary` on preflight failure (unless `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`) and fall back once to `primary` on call error within remaining budget; `primary` fails over to another provider ONLY at run level in `runLocal` when `fallback` is explicitly configured in `config.json`. | Secondary→primary fallback sends code only to the provider already approved for Patrol, preventing fragile multi-subscription runs without violating `docs/architecture.md` ("Code leaves the machine only to a service the consumer chose"). Run-level failover in `runLocal` avoids mutating `engine.ts`'s concurrent batch scheduler or breaking split-prompt/`webfetch` adapter assumptions. Claude account/key refusals (`ANTHROPIC_API_KEY`, invalid `--profile`, corrupt `config.json`) never degrade and always exit 2. Rejected: mid-batch adapter swapping inside `engine.ts`; silent failover to unapproved CLIs on `PATH`. | A user needs strict fail-closed secondary verification beyond `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`, or mid-review failover becomes worth scheduler complexity. | `docs/features/providers.md`, `docs/features/accounts.md` |
| 3 | Generalize `WACHIMAN_K9_PROVIDERS` and role specs across all 4 local providers (`claude-code`, `codex`, `antigravity`, `opencode`), allow `/` in model slugs, and allow `#variant` only for `opencode`; keep `K9_CODEX_CALL_TIMEOUT_S = 300` for `codex` only while other providers use `config.callTimeoutS`. | `parseK9Providers` (`src/config.ts:466-488`) currently hardcodes `codex` and `[A-Za-z0-9._-]+`, rejecting OpenCode slugs like `opencode-go/deepseek-v4.1-flash#high`. Applying the 300s Codex K9 cap to DeepSeek would cause spurious timeouts. Rejected: a separate OpenCode-only K9 env var; allowing `#` on non-OpenCode adapters. | A provider requires additional model slug characters or its own K9 timeout cap. | `docs/features/codex-provider.md`, `docs/features/providers.md` |
| 4 | Store local provider registration (`providers`), explicit role bindings (`roles`), and explicit run-level `fallback` in `~/.wachiman/config.json` (additive `version: 1` schema, Layer 2 release: `safe`), never in `.wachiman.yml`; defer named presets (`deep-pair`, `quota-saver`) until [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101) measures winning defaults. | Matches `docs/features/accounts.md` and `docs/architecture.md`: an untrusted reviewed repository must never choose a provider or binary. Skipping premature presets avoids baking unmeasured model defaults into `config.json` before the 15-PR benchmark runs. Whole-role precedence: explicit env > `config.json roles` > `primary`. Config-sourced verifier models carry source `"home"` so `.wachiman.yml` never overrides them. Rejected: `.wachiman.yml` provider routing; presets overriding `primary` after `loadConfig`. | Benchmark results establish stable defaults worth packaging as named presets or CLI setup subcommands. | `docs/features/providers.md`, `docs/features/accounts.md` |
| 5 | Add `WACHIMAN_EXP_SQUAD_WITH_LENSES=1` (operator experiment switch) to allow Adaptive Squad alongside `WACHIMAN_LENSES` when explicitly requested, keeping the existing default (K9 lenses skip Adaptive Squad) unchanged. | Unblocks the Heavy 5-PR benchmark probe (Frontier Patrol + Adaptive Squad + 1 DeepSeek K9 unit) without conflating default modes or introducing an unnecessary CI restriction. Rejected: silently enabling both for every `WACHIMAN_LENSES` caller. | Benchmark probe finishes (either promote a Heavy second-opinion trigger or retire `WACHIMAN_EXP_SQUAD_WITH_LENSES`). | `docs/features/adaptive-squad.md`, `docs/features/patrol.md` |
| 6 | Add explicit local `OPENCODE_API_KEY` opt-in (`WACHIMAN_OPENCODE_AUTH=api-key`, Layer 3 release: `flag`) using isolated per-call scratch `XDG_DATA_HOME`/`XDG_STATE_HOME` so OpenCode cannot silently bill the local OAuth `opencode.db`, while keeping `opencode` local-only until a CI workflow installer exists. | Lets developers with one Frontier subscription test pay-as-you-go OpenCode Console credits without a second monthly subscription, while honoring `docs/providers/opencode.md` (unused `OPENCODE_API_KEY` never silently overtakes a signed-in subscription). Isolating `XDG_DATA_HOME`/`XDG_STATE_HOME` in `api-key` mode guarantees only `OPENCODE_API_KEY` is visible to the child process. Rejected: auto-falling back from subscription to `OPENCODE_API_KEY`; opening a half-built CI route with no workflow binary installer. | Owner wants OpenCode reviews in GitHub Actions CI with a pinned binary installer and verified runner sandbox. | `docs/providers/opencode.md`, `docs/features/providers.md` |

## Layers

| # | Goal | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Local cross-provider role routing (`squad.specialist`, `verifier`, generalized `k9`), shared Claude account helper, secondary→primary fallback, and `WACHIMAN_EXP_SQUAD_WITH_LENSES` (unblocks 15-PR benchmark) | `AC1`–`AC5`, `SC1`–`SC3` | 🟡 Medium | — |
| 2 | Additive `~/.wachiman/config.json` local provider registry, explicit role routing (`roles`), run-level `fallback` in `runLocal`, and additive `providers` row in `wachiman doctor` | `AC6`–`AC9`, `SC4`–`SC6` | 🟡 Medium | Layer 1 |
| 3 | Local `OPENCODE_API_KEY` (`WACHIMAN_OPENCODE_AUTH=api-key`) opt-in with isolated scratch data/state homes, hardening tests, feature-doc absorption, and spec removal | `AC10`–`AC13`, `SC7`–`SC8` | 🟡 Medium | Layer 2 |

## Open questions

- **Live parallel OpenCode prerequisite:** Parallel DeepSeek specialist calls in the live 15-PR benchmark ([wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101)) depend on the separate OpenCode `opencode.db` lock-isolation fix landing on `main`. Layer 1 builds and verifies completely offline with fake `ProviderAdapter`s without waiting for it.
- **Named presets & OpenCode Console billing verification:** Named presets (`deep-pair`, `quota-saver`) wait for [wachiman-benchmarks#101](https://github.com/niway-dev/wachiman-benchmarks/issues/101). Before publishing `WACHIMAN_OPENCODE_AUTH=api-key` as stable in docs, a live smoke check with a real OpenCode Console API key should confirm `opencode models --standalone` model prefixes and pricing table coverage.

## Out of scope

- Fixing the four pre-existing OpenCode adapter P0 reliability bugs (`opencode.db` SQLite lock contention, `max-turns` schema classification, 15s preflight timeout, `flash-fast` verifier default) — tracked separately.
- GitHub Actions workflow installer (`review.yml` / `wachiman init`) and non-local/CI `opencode` execution.
- Named presets (`deep-pair`, `quota-saver`) and interactive CLI writers (`wachiman provider add/remove`) — deferred until after the 15-PR benchmark.
- Running cross-provider auxiliary roles in `wachiman ask` or `wachiman memory seed`.
- Changing `.wachiman.yml` schema to accept provider names or credentials, or changing `usage.sqlite` run-level `provider`/`credential` schema (per-call cost rows record each call's actual model; run-level usage keeps primary).
- Multi-voter / consensus judging across multiple verifiers in one review.

## Failures this must protect against

- **Silent credential/vendor leak:** An unapproved CLI on `PATH` or ambient `OPENCODE_API_KEY` being used without explicit configuration, or a primary quota error silently sending code to an unapproved provider.
- **Ambiguous OpenCode billing in `api-key` mode:** Forwarding both user `XDG_DATA_HOME` (`opencode.db` OAuth sign-in) and `OPENCODE_API_KEY` to `opencode`, leaving billing precedence up to the external CLI.
- **Bypassing Claude account isolation on helper roles:** Running `claude-code` as verifier or K9 under a non-Claude primary without running `ANTHROPIC_API_KEY` refusal, profile resolution, managed-profile inspection, and `confirmProfile`, or rejecting `--profile` when a helper role targets `claude-code`.
- **Verifier model/provider mismatch:** `loadConfig` deriving `verifierModel` or on/off default from `config.provider` instead of `effectiveVerifierProvider`, or `applyRepoSettings` allowing `.wachiman.yml`'s `verifier_model` to overwrite a cross-provider or `config.json` verifier model.
- **Squad budget overshoot on fallback:** Retrying a failed secondary specialist with full `req.budgetUsd` instead of `req.budgetUsd - failedCost`, breaking `runLeadSquad`'s "spends at most `budgetUsd`" contract.
- **Primary refusal vs cross-provider verifier loop:** Either skipping a different-provider verifier when the primary refused an earlier batch, OR falling back from that cross-provider verifier onto the already-refused primary account.
- **Broken attribution or cost rows:** Specialist findings stamped with primary `{ provider, model }` when secondary answered (or vice versa on fallback), per-call cost logs recording primary model instead of specialist model, or `ResultVerificationV2.model`/`label` not matching the answering verifier adapter.
- **Auxiliary roles leaking into `ask` / `memory seed`:** `openLocalSession` preflighting secondary CLIs when invoked by `wachiman ask` or `wachiman memory seed`.
- **Bricking `profile`/`project` recovery commands:** Validating runtime provider membership inside `accounts/config.ts`'s `problemOf`, which would block `updateConfig` repairs when `primary` is unknown.
- **Conflicting `#variant` and explicit effort:** Passing both an OpenCode `#variant` slug and an explicit role effort without rejecting the conflict or enforcing `#` only for `opencode`.

## Acceptance criteria

- [ ] **AC1** `loadConfig` (`local: true`) parses `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_MODEL`, `WACHIMAN_SQUAD_SPECIALIST_EFFORT`, and generalized `WACHIMAN_K9_PROVIDERS` (accepting all `PROVIDER_NAMES`, model slugs matching `/^[A-Za-z0-9._/#-]+$/` with `#` allowed only for `opencode`); computes `verifierModel`, verify on/off default, and verifier mismatch errors from `effectiveVerifierProvider = verifierProvider ?? provider`; defaults `squadSpecialist.model` to `DEFAULT_MODELS[specialistProvider]` and `squadSpecialist.effort` to `config.effort`; rejects conflicting `#variant` + explicit `WACHIMAN_SQUAD_SPECIALIST_EFFORT` with `UsageError`; refuses cross-provider role env vars when `!options.local`; and parses `WACHIMAN_EXP_SQUAD_WITH_LENSES` (`1`/`true`/`0`/`false`) in both local and CI mode.
- [ ] **AC2** `openLocalSession` extracts Claude account checks (`local.ts:681-715`) into `resolveLocalClaudeAccount` and runs it once whenever primary or any active auxiliary role targets `claude-code` (allowing `--profile` in that case, always exiting 2 on key refusal or profile error); enables auxiliary roles (`verifierProvider`, `squadSpecialist`, `k9Providers`) only when `p.reviewRoles === true` (printing a note when ignored in `ask`/`memory seed`); validates each role's model against its own provider (and updates `applyRepoSettings` to check `verifier_model` against `effectiveVerifierProvider`); applies `K9_CODEX_CALL_TIMEOUT_S` only to `codex` K9 units; degrades auxiliary preflight failures to primary per the degrade table unless `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`; and logs active cross-provider roles to stderr before any call.
- [ ] **AC3** In `adaptiveSquadStep` and `runLeadSquad`, specialist calls run on `core.squadSpecialist` when configured (Lead stays on `core.provider`, and the existing `!refused` squad gate stays unchanged), pass `{ ...options, model: specialist.model, maxTurns }` so cost rows record the specialist model, stamp each finding's `sources` with the answering `{ provider, model }`, and on `!ok || value.isError || value.structuredOutput === undefined` (never on `terminalReason === "budget"`) fall back once to `core.provider` with remaining budget `req.budgetUsd - failedCost` (skipping if `< MIN_BATCH_USD`), warning once and folding failed cost/usage into the returned result.
- [ ] **AC4** In `verifyFindings`, a cross-provider verifier (`verifier.name !== deps.provider.name`) still runs when `refused` is set (without falling back to the refused primary); when `!refused`, a cross-provider verifier failure (`!call.ok`, or `quota`/`error` stop with zero parsed verdicts; never discarding partial verdicts) falls back once to `deps.provider` with `budgetUsd - failedCost` (skipping if `< MIN_BATCH_USD`), logging a warning, summing both calls' `costUsd`/`usage`, and setting `ResultVerificationV2.model` and `label` to the answering adapter before failing open.
- [ ] **AC5** `runLocal` passes `squadSpecialist` into `applyAdaptiveEffort` (updating its effort only when `!effortExplicit`) and into `reviewChange`'s `CoreDeps`; `reviewOptionsOf` keeps Adaptive Squad enabled alongside `WACHIMAN_LENSES` when `config.expSquadWithLenses === true`.
- [ ] **AC6** `WachimanConfigV1` (`src/accounts/config.ts`) accepts additive optional `providers`, `roles` (`verifier`, `squadSpecialist`, `k9`), and `fallback` (`{ provider, model?, effort? }`), validating shape and rejecting unknown nested keys strictly in `problemOf` while keeping existing `version: 1` files 100% valid; provider membership (`provider` must be in `config.providers` or equal to `primary`) is checked in `resolveLocalRoles`, throwing `UsageError` naming the field without breaking `profile`/`project` recovery commands.
- [ ] **AC7** Pure `resolveLocalRoles` (`src/accounts/roles.ts`) applies whole-role precedence (`env` > `config.json roles` > `primary`), marks config-sourced verifier models with source `"home"` so `applyRepoSettings` never lets `.wachiman.yml` overwrite them, marks `config.json` specialist effort as explicit for `applyAdaptiveEffort`, and never reads provider/role/fallback choices from `.wachiman.yml`.
- [ ] **AC8** When `config.fallback` is explicitly configured in `config.json` (with `fallback.provider !== primary`) and `runLocal` finishes with `stop === "quota"`, `runLocal` logs a loud stderr warning and reruns the review once on a fresh fallback `LocalSession` with recomputed defaults and no nested fallback; when `config.fallback` is unset, `runLocal` returns the partial review unchanged.
- [ ] **AC9** `wachiman doctor` adds an optional `providers` `CheckId` row (additive to `wachiman.doctor/1` JSON) reporting binary presence and sign-in status for providers registered in `config.providers` (using injected `spawn` and Codex `auth.json` existence-only check; never reading credential contents or calling models) alongside active role/fallback summary.
- [ ] **AC10** `OpencodeProvider` supports `auth?: "subscription" | "api-key"` (default `"subscription"`): in `"api-key"` mode, `this.auth` is `"api-key"` (so cost is not labelled a subscription estimate), `buildChildEnv` forwards `OPENCODE_API_KEY` and points `XDG_DATA_HOME` and `XDG_STATE_HOME` to fresh per-call scratch directories so local `opencode.db` OAuth sign-in is unreachable, `preflight()` requires non-empty `OPENCODE_API_KEY` (skipping `opencode auth list`, running price check, `--version`, and `models --standalone` without enforcing `opencode-go/` prefix), `leaksSecret` detects `OPENCODE_API_KEY` in both modes (regression-tested), and all read-only/scratch/symlink hardening stays identical.
- [ ] **AC11** `loadConfig` parses `WACHIMAN_OPENCODE_AUTH` (`subscription` | `api-key`; invalid value throws `UsageError`; non-local throws `UsageError` since OpenCode has no CI workflow route yet); `getProvider("opencode", ...)` accepts `auth: "subscription" | "api-key"` in local mode (`local` and `ask`), defaulting to `"subscription"` (ignoring ambient `OPENCODE_API_KEY` with the existing note) unless `WACHIMAN_OPENCODE_AUTH=api-key` is explicitly set.
- [ ] **AC12** Lean behavioral unit and isolation tests pass (`bun test`, `bun run lint`, `bun run check`, `bun run fmt:check`) covering every AC and every item in "Failures this must protect against".
- [ ] **AC13** Layer 3 absorbs surviving decisions into `docs/features/providers.md`, `docs/features/codex-provider.md`, `docs/features/accounts.md`, `docs/features/adaptive-squad.md`, `docs/providers/opencode.md`, and `docs/configuration.md`, and deletes this spec file.

---

## Structural contract (per layer)

> Follow the module map, typed seams, and structural criteria per layer; if a map entry does not fit, record an explicit deviation in the PR description instead of drifting silently.

### Layer 1 — Core cross-provider role routing (`wachiman local`)

- **Exemplars (`path:line`):**
  - `src/config.ts:317-330` & `src/config.ts:466-499` (`K9ProviderSetting`, `parseK9Providers`, local-only `UsageError` guard)
  - `src/local.ts:635-791` (`openLocalSession`, Claude sign-in block `681-715`, `openK9Providers` `753-791`), `src/local.ts:931-956` (`applyAdaptiveEffort`), `src/local.ts:1095-1315` (`runLocal` wiring)
  - `src/repo-settings.ts:500-565` (`skippedFileModel`, `applyRepoSettings` verifier model validation)
  - `src/engine.ts:5324-5416` (`adaptiveSquadStep`), `src/engine.ts:5523-5651` (`verifyFindings`), `src/engine.ts:7896-7910` (K9 1-retry fallback to primary)
  - `src/squad/run.ts:34-76` (`SquadCall`, `LeadSquadInput`), `src/squad/run.ts:299-319` (specialist dispatch), `src/squad/run.ts:412-425` (`stampSource`)
- **Module map:**
  - `src/config.ts` — Export `ProviderName = (typeof PROVIDER_NAMES)[number]`, `RoleProviderSetting = { provider: ProviderName; model: string; effort?: Effort }`, and `MODEL_SLUG_PATTERN = /^[A-Za-z0-9._/#-]+$/`; add `verifierProvider?: ProviderName`, `squadSpecialist?: RoleProviderSetting`, `squadSpecialistEffortExplicit?: true`, `expSquadWithLenses: boolean` on `EngineConfig`; generalize `parseK9Providers` to accept all `PROVIDER_NAMES` and `MODEL_SLUG_PATTERN` (rejecting `#` when `provider !== "opencode"`); validate `WACHIMAN_VERIFIER_PROVIDER` and `WACHIMAN_SQUAD_SPECIALIST_*` (rejecting non-local use, rejecting `#` on non-OpenCode, rejecting `#variant` + explicit `WACHIMAN_SQUAD_SPECIALIST_EFFORT`); derive `verifierModel` and verify on/off default from `effectiveVerifierProvider = verifierProvider ?? provider`; parse `WACHIMAN_EXP_SQUAD_WITH_LENSES`.
  - `src/repo-settings.ts` — In `applyRepoSettings`, validate `verifier_model` against `config.verifierProvider ?? config.provider` (not `config.provider`), and export a helper (or reuse `skippedFileModel`) so `src/local.ts` validates each role's explicit model against its own provider.
  - `src/local.ts` — Extract `resolveLocalClaudeAccount(p, env, repoDir, deps)` from lines `681-715` and run it once whenever primary or any active role targets `"claude-code"` (update `localProviderAllowed` to allow `--profile` when any role targets `"claude-code"`); add strictly typed `LocalAdapterSpec` + `buildLocalProviderAdapter(spec, config, deps, state): ProviderAdapter` (construction only — keep provider key notes and model-family checks in session openers); replace `p.k9?: boolean` with `p.reviewRoles?: boolean` (updating callers in `src/local.ts`, `src/local-ask.ts`, `src/memory/seed-command.ts` so `ask`/`memory seed` ignore cross-provider roles with one stderr note); build and preflight auxiliary verifier, `squadSpecialist`, and K9 adapters with the degrade table below; apply `K9_CODEX_CALL_TIMEOUT_S` only when `s.provider === "codex"`; wire `squadSpecialist` through `LocalSession`, `applyAdaptiveEffort`, and `runLocal` (`local.ts:1095`, `1225`, `1299`).
  - `src/squad/run.ts` — Extend `SquadCall` return type on success with optional `source?: Pick<FindingSource, "provider" | "model">` and add optional `specialistCall?: SquadCall` on `LeadSquadInput`; use `input.specialistCall ?? input.call` for specialist invocations (`run.ts:299-319`) and stamp findings with `callResult.source ?? input.source` (`run.ts:412-425`).
  - `src/engine.ts` — Add `squadSpecialist?: { provider: ProviderAdapter; model: string }` to `CoreDeps`; in `adaptiveSquadStep`, provide `specialistCall` that invokes `core.squadSpecialist` with limits `{ ...options, model: core.squadSpecialist.model, maxTurns: req.maxTurns ?? options.maxTurns }` and on `!ok || value.isError || value.structuredOutput === undefined` (never `terminalReason === "budget"`) retries once on `core.provider` with `remaining = req.budgetUsd - failedCost` (skipping if `remaining < MIN_BATCH_USD`), warning once and returning folded `costUsd`, `usage`, `turns`, and the answering `source`; in `verifyFindings`, gate the `refused` skip on `verifier.name === deps.provider.name`, and when `verifier !== deps.provider && !refused` retry once on `deps.provider` on `!call.ok` or `(stop?.kind === "quota" || stop?.kind === "error") && !verdicts` within `budgetUsd - failedCost` (skipping if `< MIN_BATCH_USD`), summing both calls' `costUsd`/`usage` and updating `ResultVerificationV2.model` and `label` to the answering adapter; in `reviewOptionsOf`, keep `lead` enabled when `config.adaptiveSquad && (k9UnitsOf(config.lenses).length === 0 || config.expSquadWithLenses)`.
- **Auxiliary preflight degrade table (`src/local.ts`):**
  - When `config.onProviderUnavailable === "fail"`: any auxiliary `preflight()` error throws `UsageError` (exit 2).
  - Default (`"warn"`): log one stderr warning naming the role and error, then:
    - `squadSpecialist`: set `undefined` (specialists run on `primary`).
    - `k9[unit]`: omit `unit` from `k9Providers` (unit runs on `primary`).
    - `verifier`: rebuild verifier on `primary` with `DEFAULT_VERIFIER_MODELS[primary] ?? config.model` at `config.verifierEffort`.
  - Claude account errors (`ANTHROPIC_API_KEY` refusal, bad `--profile`, corrupt `config.json`, failed `confirmProfile`) NEVER degrade — always throw `UsageError` (exit 2).
- **Seams / contracts:**
  ```ts
  export type ProviderName = (typeof PROVIDER_NAMES)[number];
  export interface RoleProviderSetting {
    provider: ProviderName;
    model: string;
    effort?: Effort;
  }
  export interface LocalAdapterSpec {
    provider: ProviderName;
    model: string;
    effort: Effort;
    claude?: { configDir?: string; binary?: string };
    signInHome?: string;
  }
  // CoreDeps addition in src/engine.ts:
  squadSpecialist?: { provider: ProviderAdapter; model: string };
  // SquadCall in src/squad/run.ts:
  export type SquadCall = (request: {
    label: string;
    prompt: string;
    schema: object;
    budgetUsd: number;
    maxTurns?: number;
  }) => Promise<
    | { ok: true; value: ProviderResult; source?: Pick<FindingSource, "provider" | "model"> }
    | { ok: false; error: string; costUsd: number }
  >;
  ```
- **Helpers to reuse:**
  - `interruptible`, `defaultGetProvider`, `codexSignInHome`, `DEFAULT_MODELS`, `DEFAULT_VERIFIER_MODELS`, `skippedFileModel`, `attempt`, `runProvider`, `stampSource`, `addUsage`, `NO_USAGE`.
- **Structural criteria (`SC1`–`SC3`):**
  - **SC1 (Typed adapter construction + single Claude account path):** `buildLocalProviderAdapter(spec, config, deps, state)` handles all 4 providers for primary and auxiliary roles without duplicating provider switches; `resolveLocalClaudeAccount` is the single entry point for Claude profile/key checks across primary and auxiliary roles.
  - **SC2 (Core purity):** `src/squad/run.ts` imports zero engine or provider singletons; all calls and provider attribution cross `LeadSquadInput`.
  - **SC3 (Bounded fallback & accurate accounting):** Secondary→primary fallback in Specialists and Verifier enforces `remaining = budget - failedCost >= MIN_BATCH_USD`, never retries on `terminalReason === "budget"`, folds failed `costUsd`/`usage` into totals, records the specialist's real `model` on per-call cost rows, stamps specialist `finding.sources` with the answering provider/model, and updates `ResultVerificationV2.model`/`label` to the answering verifier.
- **Lean test plan:**
  - `src/config.test.ts`: parse valid/invalid `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_*`, `WACHIMAN_K9_PROVIDERS` with `opencode:opencode-go/deepseek-v4.1-flash#high`; verify `#` rejected for non-OpenCode and `#variant` + explicit specialist effort rejected; verify `effectiveVerifierProvider` drives verifier default model and verify on/off; verify `!options.local` refuses cross-provider vars while `WACHIMAN_EXP_SQUAD_WITH_LENSES` works in both modes.
  - `src/local.test.ts`: fake `getProvider` covering (a) `opencode` primary + `claude-code` verifier runs `resolveLocalClaudeAccount` (refuses `ANTHROPIC_API_KEY`, allows `--profile`) and skips primary-vs-verifier mismatch error, (b) auxiliary `preflight()` degrade table under `warn` vs exit 2 under `fail`, (c) `ask`/`memory seed` (`reviewRoles: false`) skip auxiliary adapters with note, (d) `applyAdaptiveEffort` updates `squadSpecialist` only when `!effortExplicit`, (e) `K9_CODEX_CALL_TIMEOUT_S` applies only to `codex`.
  - `src/engine.test.ts` & `src/squad/run.test.ts`: fake `ProviderAdapter`s verifying (a) specialist secondary answer stamps secondary `sources` and logs specialist model, (b) secondary specialist error / missing `structuredOutput` retries once on primary with `budgetUsd - failedCost`, skips retry if below `MIN_BATCH_USD`, never retries on `budget`, sums failed cost/usage, and stamps primary `sources`, (c) cross-provider verifier runs even when primary `refused` (without falling back), retries once on primary when `!refused` on error with 0 verdicts, preserves partial verdicts, and updates `ResultVerificationV2.model`/`label`, (d) `WACHIMAN_EXP_SQUAD_WITH_LENSES=1` runs K9 and Adaptive Squad together. Do NOT mock `applyVerdicts`, `stampSource`, or `addUsage`.

### Layer 2 — Local provider registry, role routing, run-level quota failover & `wachiman doctor`

- **Exemplars (`path:line`):**
  - `src/accounts/config.ts:38-80` & `src/accounts/config.ts:136-222` (`WachimanConfigV1`, `problemOf`, `readConfig`)
  - `src/accounts/resolve.ts` (pure precedence resolution)
  - `src/doctor/checks.ts:25-55`, `108-140` & `src/doctor/doctor.test.ts` (`CheckId`, `DoctorRow`, fixture-machine tests)
  - `src/local.ts:1080-1360` (`runLocal` orchestration and `stop === "quota"` handling)
- **Module map:**
  - `src/accounts/config.ts` — Add optional `providers?: ProviderName[]`, `roles?: StoredRoleRouting`, `fallback?: StoredFallback` to `WachimanConfigV1`; validate shape (types, valid `ProviderName`, `MODEL_SLUG_PATTERN`, `#` only for `opencode`, reject unknown nested keys in `roles`/`fallback`) inside `problemOf`, keeping existing `version: 1` configs valid and keeping runtime membership checks out of `problemOf` so `profile`/`project` repairs never brick.
  - `src/accounts/roles.ts` *(new pure module)* — Export `resolveLocalRoles({ envConfig, storedConfig })`: enforces that every provider named in `storedConfig.roles` or `storedConfig.fallback` is in `storedConfig.providers` or equals `envConfig.provider` (throwing `UsageError` naming the field otherwise), applies whole-role precedence (`env` > `storedConfig.roles` > `primary`), sets `verifierModelSource: "home"` when `config.json` supplied the verifier role, sets `squadSpecialistEffortExplicit: true` when `config.json` supplied specialist effort, and returns resolved `EngineConfig` + optional `fallback`.
  - `src/config.ts` & `src/repo-settings.ts` — Extend `verifierModelSource` union to `"default" | "env" | "home" | "file"` (so `applyRepoSettings` treats `"home"` as operator-owned and never overrides it from `.wachiman.yml`).
  - `src/local.ts` — Call `readConfig(home)` in `openLocalSession` for all local providers (not only `claude-code`), apply `resolveLocalRoles` before `applyRepoSettings` and adapter construction; in `runLocal`, if `result.stop === "quota"` and `fallback` is configured with `fallback.provider !== primary` (and not already in a fallback rerun), print a loud stderr warning naming primary and fallback, open one fresh fallback `LocalSession` with recomputed defaults (`provider = fallback.provider`, `model = fallback.model ?? DEFAULT_MODELS[fallback.provider]`, `effort = fallback.effort ?? config.effort`, `fallback: undefined`), and return that rerun's result.
  - `src/doctor/checks.ts` & `src/doctor/render.ts` — Add `"providers"` to `CheckId` (optional row, additive to `wachiman.doctor/1` JSON); probe each non-Claude provider in `config.providers` (and active cross-provider env overrides) via injected `spawn` (`--version` + CLI auth probe; Codex via `auth.json` existence check only — never reading file contents), plus active role/fallback summary.
- **Seams / contracts:**
  ```ts
  export interface StoredRoleRouting {
    verifier?: RoleProviderSetting;
    squadSpecialist?: RoleProviderSetting;
    k9?: Record<string, RoleProviderSetting>;
  }
  export interface StoredFallback {
    provider: ProviderName;
    model?: string;
    effort?: Effort;
  }
  ```
- **Helpers to reuse:**
  - `readConfig`, `wachimanHome` (`src/accounts/config.ts`), `MODEL_SLUG_PATTERN`, `PROVIDER_NAMES`, `DEFAULT_MODELS`, `buildLocalProviderAdapter`, `resolveLocalClaudeAccount` (`src/local.ts`).
- **Structural criteria (`SC4`–`SC6`):**
  - **SC4 (Pure role resolution):** `src/accounts/roles.ts` has zero fs/env/spawn imports and is tested directly across every precedence rung and membership error.
  - **SC5 (Non-bricking strict schema):** `problemOf` validates shape/unknown keys only; existing `version: 1` fixtures pass untouched; provider membership errors surface cleanly in `resolveLocalRoles` without blocking `profile`/`project` recovery commands.
  - **SC6 (Run-level failover & zero repo-driven routing):** Quota failover lives strictly in `runLocal` (at most one rerun, zero changes to `engine.ts` batch scheduler), and `src/repo-settings.ts` never reads provider/role/fallback settings from `.wachiman.yml`.
- **Lean test plan:**
  - `src/accounts/config.test.ts`: existing `v1` config passes; valid `providers`/`roles`/`fallback` passes; invalid provider, invalid model slug, or unknown nested key returns `corrupt`.
  - `src/accounts/roles.test.ts`: whole-role precedence (`env` > `roles` > `primary`), `"home"` verifierModelSource blocks `.wachiman.yml` override, unregistered provider in `roles`/`fallback` throws `UsageError` naming the field.
  - `src/local.test.ts`: `runLocal` on primary `stop === "quota"` reruns once on configured fallback with warning and recomputed defaults (never looping); without `fallback`, returns partial review unchanged.
  - `src/doctor/doctor.test.ts`: fixture-machine tests for `"providers"` row (`opencode` ok / missing binary / not signed in; Codex `auth.json` existence check only without calling `fs.read`), confirming additive `wachiman.doctor/1` JSON shape.

### Layer 3 — Local `OPENCODE_API_KEY` opt-in & doc absorption

- **Exemplars (`path:line`):**
  - `src/providers/opencode.ts:180-204` (`buildChildEnv`), `src/providers/opencode.ts:626-741` (`OpencodeProvider`, `preflight`, `leaksSecret`)
  - `src/providers/index.ts:78-85` (`getProvider("opencode", ...)`)
  - `src/providers/opencode.test.ts` & `test/provider-isolation.test.ts`
- **Module map:**
  - `src/providers/opencode.ts` — Add `auth?: "subscription" | "api-key"` (default `"subscription"`) to `OpencodeProvider` constructor and set `readonly auth: ProviderAuth` accordingly; extend `buildChildEnv(env, opts)` with `includeApiKey?: boolean` and `xdgDataHome?: string`, `xdgStateHome?: string` — when `includeApiKey: true`, forward `OPENCODE_API_KEY` and set `XDG_DATA_HOME`/`XDG_STATE_HOME` to fresh per-call scratch directories so the user's OAuth `opencode.db` is unreachable; in `preflight()` for `"api-key"`, require non-empty `OPENCODE_API_KEY`, skip `opencode auth list`, still run price check, `--version`, and `models --standalone` (without enforcing `opencode-go/` prefix); in `normalizeModel`, only prepend `opencode-go/` in `"subscription"` mode (in `"api-key"` mode keep explicit `<provider>/<model>` as written or require explicit provider prefix if bare).
  - `src/config.ts`, `src/providers/index.ts`, `src/local.ts` — Parse `WACHIMAN_OPENCODE_AUTH` (`"subscription" | "api-key"`; invalid value or non-local use throws `UsageError`); extend `LocalAdapterSpec` with `opencodeAuth?: "subscription" | "api-key"`; allow `getProvider("opencode", ...)` to build `OpencodeProvider` with `auth: "api-key"` when opted in via `WACHIMAN_OPENCODE_AUTH=api-key` in local mode (`local` and `ask`), while keeping subscription default (and unused-`OPENCODE_API_KEY` stderr note) when `WACHIMAN_OPENCODE_AUTH` is unset.
  - Docs — Absorb all surviving decisions from this spec into `docs/features/providers.md` (lifting the local cross-provider non-goal), `docs/features/codex-provider.md`, `docs/features/accounts.md`, `docs/features/adaptive-squad.md`, `docs/providers/opencode.md`, and `docs/configuration.md`; delete `docs/specs/2026-12-22-cross-provider-review-design.md`.
- **Seams / contracts:**
  ```ts
  // OpencodeProvider constructor option addition:
  auth?: "subscription" | "api-key"; // default "subscription"
  // buildChildEnv options addition:
  includeApiKey?: boolean; // default false
  xdgDataHome?: string;
  xdgStateHome?: string;
  ```
- **Helpers to reuse:**
  - Existing `buildChildEnv`, `findEscapingSymlinks`, `buildOpencodeConfig`, `parsePrice`, `containsSecretValue`, `LocalAdapterSpec`.
- **Structural criteria (`SC7`–`SC8`):**
  - **SC7 (Strict credential isolation):** `buildChildEnv` never forwards `OPENCODE_API_KEY` unless `includeApiKey: true`; when `includeApiKey: true`, `XDG_DATA_HOME` and `XDG_STATE_HOME` point exclusively to per-call scratch directories (never user `opencode.db`), and ambient `OPENCODE_API_KEY` never activates `api-key` mode without `WACHIMAN_OPENCODE_AUTH=api-key`.
  - **SC8 (Symmetric hardening & accurate billing label):** `api-key` mode retains 100% of `subscription` mode's read-only permissions (`--standalone`, scratch `cwd`, scratch `XDG_CONFIG_HOME`, symlink check, wildcard check, `/proc/*` deny, no `webfetch`, `leaksSecret`) and sets `auth = "api-key"` so `cost.ts` does not label API-key charges as subscription estimates.
- **Lean test plan:**
  - `src/providers/opencode.test.ts`: `buildChildEnv` omits `OPENCODE_API_KEY` and keeps user `XDG_DATA_HOME` by default, while `includeApiKey: true` forwards `OPENCODE_API_KEY` and redirects `XDG_DATA_HOME`/`XDG_STATE_HOME` to scratch; `preflight()` in `api-key` mode fails when `OPENCODE_API_KEY` is missing, checks price table, skips `auth list`, runs `--version` and `models --standalone` without enforcing `opencode-go/`; regression test confirms `leaksSecret` catches `OPENCODE_API_KEY` in both modes.
  - `src/config.test.ts` & `src/local.test.ts`: ambient `OPENCODE_API_KEY` without `WACHIMAN_OPENCODE_AUTH` stays in `subscription` mode with note; `WACHIMAN_OPENCODE_AUTH=api-key` activates `api-key` mode for `local` and `ask`; invalid or non-local `WACHIMAN_OPENCODE_AUTH` throws `UsageError`.
