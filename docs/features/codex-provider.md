---
title: Codex provider
description: The second reading adapter, `codex exec`: its read-only sandbox, its time and observed command bounds, its pinned models and why it stays out of CI.
lastVerified: 2026-12-22
paths:
  - src/providers/codex.ts
  - src/config.ts
  - src/local.ts
---

## What it does

`WACHIMAN_PROVIDER=codex` hands each batch's reading to `codex exec` instead of `claude -p`. Every
rule shared with Claude Code (the adapter interface, the output schema, the leak check) is in
[model providers](providers.md); this page keeps what only Codex does. Setup and the price table are
in the [Codex reference page](../providers/codex.md). Codex exists so a reviewer from another model
family reads the change ([record](../research/2026-12-11-providers-record.md#why-a-second-provider-2026-10-26)).
`wachiman local` on the signed-in `codex` (lending only `auth.json`; the verifier defaults to
`gpt-6.1-sol`) is [local review on Codex](local-codex.md).

## How it works

1. `preflight` checks that the binary answers and a sign-in or key exists. API-key mode also requires
   a known model price (`PRICES` in `src/providers/codex.ts`, or `WACHIMAN_PRICE_PER_MTOK`); local
   subscription mode warns once for an unlisted model, and `run()` returns `costUsd: 0,
   costKnown: false` (counted at the per-call cap by the engine) instead of failing.
2. Each call starts in an empty scratch directory with a fresh `CODEX_HOME`, a read-only sandbox,
   `-c agents.enabled=false` and the features in `DISABLED_FEATURES` turned off. The prompt gives
   the head's absolute path.
3. The call is bounded by `WACHIMAN_CALL_TIMEOUT_S` and by an observed command cap: `WACHIMAN_MAX_TURNS`
   counts unique `command_execution` items from streaming JSONL stdout and kills `codex exec` at
   the `maxTurns + 1`-th command (`terminalReason: "turns"`, `costKnown: false`, completed-turn
   usage kept). Its cost is priced from token usage afterwards (or `costUsd: 0, costKnown: false`
   for an unlisted subscription model, counted at its cap by the engine).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_PRICE_PER_MTOK` | unset | Codex only. Overrides the price table | Prices a model missing from the table: `input,cached_input,output[,cache_write]` in USD per million tokens | When every model in use is in the table |
| `WACHIMAN_DRY_RUN=1` | off | Both providers; this row is Codex's behavior | Codex uses the machine's own `CODEX_HOME` (else `~/.codex`) instead of fresh homes. Posting is skipped, but the model is still called and billed | Not retired |
| `WACHIMAN_K9_PROVIDERS` | unset | Local command only: any other caller gets a usage error (exit 2), and `ask` and `memory seed` do not open it. Units are `between`, `outside`, `twice`; every local provider is accepted, with `#variant` only for OpenCode | Named K9 units run on the chosen local provider, for example `outside=codex:gpt-6.1-sol`; an unnamed unit runs on the primary. Codex calls are capped at 300 s, and a lower `WACHIMAN_CALL_TIMEOUT_S` still wins; other providers use `WACHIMAN_CALL_TIMEOUT_S`. A failed role preflight degrades it to the primary under `warn` and exits 2 under `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`. Used only when `WACHIMAN_LENSES` selects units | When its decision gate fails (see Decisions) |

## Contracts

- **Codex reads and nothing else:** a read-only sandbox, no web search, `-c agents.enabled=false`,
  and the features listed in `DISABLED_FEATURES` in `src/providers/codex.ts` turned off (verified
  with `--strict-config` on Codex `0.174.0`). The model's shell inherits no environment.
- **Only Codex models run in files, and `max` is clamped per family:** `isKnownCodexModel` accepts a
  `CODEX_PRICES` key or a `gpt-`, `o<n>` or `codex-` id without `#variant`; `.wachiman.yml` models
  outside that set are skipped with a warning. Explicit verifier and role models accept custom proxy
  ids unless they are clearly another provider's (Claude, Gemini, OpenCode-prefixed) or carry
  `#variant`; a default verifier follows the primary model as written. `codexEffort` clamps `max`
  to `xhigh` on Sol/Codex models, keeps `max` on `gpt-6*-astra` models, and leaves unknown models
  unchanged.
- **Unlisted subscription models report unknown cost instead of inventing a price:** a local
  subscription call with an unlisted model warns once and returns `costUsd: 0, costKnown: false`
  (the engine counts it at the per-call cap); API-key mode stays fail-closed on a missing price.
  `PRICES` holds only models with verified published list prices (`gpt-6.1-sol`, `gpt-6-sol`), so
  other Sol, Codex and Astra ids are unlisted until priced explicitly. `classifyProviderError` maps
  OpenAI underscore auth and billing codes (`invalid_api_key`, `refresh_token_*`, `token_expired`,
  `usage_limit_reached`).
- **Codex calls are bounded by time and an observed command cap:** `codex exec` has no spend cap or
  turn flag, so the adapter ignores the dollar cap, watches JSONL stdout incrementally, dedupes
  `item.started`/`item.completed` by `item.id`, and kills the child at the `maxTurns + 1`-th unique
  `command_execution` (`WACHIMAN_MAX_TURNS`, default 40). Unless [closing succeeds](../providers/codex.md#when-the-command-cap-stops-a-call), it reports `terminalReason: "turns"`,
  `isError: true`, `errorText: "command limit reached (<maxTurns>)"`, `costKnown: false` and any
  completed-turn usage. The wall-clock timeout stays independent and reports `terminalReason:
  "timeout"`. The command cap is a proxy for turns, not a USD cap; a killed call still reports the
  cost it has, which can be below what it spent.
- **Codex never runs with an OIDC request token:** when `wachiman-platform.yml` sets a ledger URL, a
  provider other than `claude-code` is a usage error (`src/config.ts`). Without a ledger, the
  engine does not refuse Codex by name; `preflight` fails because the reusable workflows install no
  `codex` binary.
- **Local Codex lends one file:** only `auth.json` is copied into each call's fresh home; parallel
  calls serialize lend/write-back through an in-process lock per canonical sign-in home, and a
  write-back never overwrites a newer sign-in. The flags, write-back and leak check are in
  [local review on Codex](local-codex.md#contracts).
- **K9 units stay local:** a CI run keeps one provider and one key, so `src/config.ts`
  refuses `WACHIMAN_K9_PROVIDERS` and the other cross-provider role variables outside
  `wachiman local`. Codex K9 calls keep the 300-second cap; other providers use
  `WACHIMAN_CALL_TIMEOUT_S`.
- **A failed secondary role call falls back once:** a throw, an error result (a quota, say) or no
  structured output runs a failed K9 unit or secondary specialist once more on the primary, within
  the remaining budget (`budgetUsd - failedCost`, skipped below `MIN_BATCH_USD` and never after a
  budget stop), with a warning; the failed call's cost still counts (`src/engine.ts`). A
  cross-provider verifier follows the same rule unless the primary refused an earlier call. Each
  finding's source names the provider and model that answered, so a fallback finding names the
  primary ([finding sources](finding-sources.md)).
- **A defect may not stay inside `contracts`:** a Codex call whose schema asks for `contracts` gets
  `CODEX_CONTRACT_FINDING_NOTE`, and a failed call carries `errorText` and its `providerError` class like
  Claude Code's (`src/providers/codex.ts`; evidence in the [recall roadmap record](../research/2026-12-12-recall-roadmap-record.md#codex-fixes-and-the-ensemble)).

## Decisions

- **Codex reads through its own read-only sandbox, not a tool list.** Codex has no read-only tool
  list, so isolation comes from the sandbox, fresh homes and the empty start directory. *Rejected:*
  an engine-owned agent loop over the OpenAI Responses API (the engine would then own file tools and
  their path checks, beside the key); starting Codex inside the head, where a skill planted in the
  branch loaded and was obeyed in a test. *Reopen when:* Codex gains a read-only tool list, which
  would let it match Claude Code's posture.
- **Codex models are pinned IDs, not "the newest".** A review that changes model without a commit
  makes precision runs incomparable. *Rejected:* the newest Sol at run time, which another consumer
  picks up silently. *Reopen when:* a pinned model is retired or a newer one has been measured for
  [precision](../precision.md).
- **Codex defaults verification on with `gpt-6.1-sol` and `auto` effort locally.** The default
  verifier inherits `WACHIMAN_MODEL` (and a same-provider `.wachiman.yml` model) like OpenCode, and
  `codex` joins `AUTO_EFFORT_PROVIDERS`; small/medium diffs spend less subscription quota. *Rejected:*
  keeping verification off by default and burning `high` effort on small diffs. *Reopen when:*
  Codex quota or pricing makes default verification too expensive, or adaptive effort mis-sizes
  Codex diffs.
- **Codex model families clamp `max` per family.** Sol and Codex models reject `max`, so
  `codexEffort` maps it to `xhigh`; Astra models (`gpt-6*-astra`) keep `max`; unknown models pass
  through unchanged. *Rejected:* clamping every model or passing `max` everywhere. *Reopen when:*
  Codex adds `max` to Sol/Codex or a new family needs its own clamp.
- **Codex keeps `PRICES` to verified published list prices, and unlisted subscription models
  report unknown cost.** Only `gpt-6.1-sol` and `gpt-6-sol` have confirmed list prices; any other
  Sol, Codex or Astra id is unlisted. In local subscription mode an unlisted model warns once and
  returns `costUsd: 0, costKnown: false` (counted at its cap by the engine), while API-key mode
  fails preflight without a price or `WACHIMAN_PRICE_PER_MTOK`. *Rejected:* reusing GPT-6.1 Sol's
  figures as known prices for unconfirmed models, or failing ChatGPT subscription runs. *Reopen
  when:* a new model's published list price is confirmed, or Codex reports prices in its events.
- **Codex `0.174.0` hardening disables new default-on features.** `-c agents.enabled=false` joins
  `--disable multi_agent`, and `DISABLED_FEATURES` adds `unified_exec_tty`, `daemon_auto_start`,
  `daemon_updates`, `plugin_sharing`, `system_proxy_fallback` and `mcp_connection_sharing`,
  accepted by Codex `0.174.0` with `--strict-config`. *Rejected:* leaving the new network, daemon
  and terminal paths enabled. *Reopen when:* Codex removes or renames a feature, or a release adds
  another default-on path.
- **`wachiman doctor` probes `codex login status` and requires a lendable `auth.json`.** The probe
  runs in a scratch cwd with the allowlisted environment and the user's `CODEX_HOME`; exit 0 then
  requires `auth.json` to exist so doctor matches local preflight (a keyring-only login reports
  signed in but no `auth.json` to lend). Exit 0 with the file means signed in; any other result
  reports `not-signed-in` with fix `codex login`. It reads no credential file. *Rejected:* bare
  `auth.json` existence (a stale file looks signed in) or reading the credential. *Reopen when:*
  `codex login status` contacts the network, stops reflecting sign-in state, or local mode stops
  lending `auth.json`.
- **Codex is not in the reusable workflows.** Its Linux sandbox has been verified on a Linux host
  with `codex-cli 0.174.0`, but not on GitHub runners, and the `CODEX_API_KEY` path has not been
  checked. *Rejected:* adding a Codex install step now, which would offer a provider the CI checks
  have not run. *Reopen when:* both checks pass on `ubuntu-latest` with an API key.
- **Codex has no dollar cap; the adapter bounds calls by time and observed commands, then prices
  tokens afterwards.** `codex exec` has no spend cap to pass, so the adapter enforces the wall-clock
  limit and kills at the `maxTurns + 1`-th observed `command_execution` as a proxy for turns.
  *Rejected:* a fixed per-call dollar figure, which the CLI cannot enforce, or leaving repeated
  commands unbounded until the timeout. *Reopen when:* `codex exec` exposes a spend or turn limit.
- **K9 units and role routing can run on another local provider, only locally, as an experiment
  with a gate.** On one 13-bug catalogue version 1's detective mode on Sonnet and on Opus each found
  defects the other missed; mixing a second family is the hypothesis, and a K9 unit's output has no
  `contracts` section, so what Codex sees must be a finding. `WACHIMAN_K9_PROVIDERS`, the verifier
  and adaptive-specialist role selectors now accept all four local providers
  (`claude-code`, `codex`, `antigravity`, `opencode`); `#variant` slugs are accepted only for
  OpenCode. Codex K9 calls keep the 300-second cap (`K9_CODEX_CALL_TIMEOUT_S`), while other
  providers use `WACHIMAN_CALL_TIMEOUT_S`. The variable stays only if a measured comparison shows a
  Codex unit adds at least one important defect the primary alone misses in two runs, with at most
  one extra false positive; not yet run
  ([record](../research/2026-12-12-k9-units-record.md#codex-k9-units)). *Rejected:* the whole review on both
  families, merged (doubles every batch and adds duplicate noise); Codex as the primary (that exists as
  `WACHIMAN_PROVIDER=codex` and loses the primary's review call); a mixed-provider CI run (a second
  provider's key path in a consumer's job breaks the one-key promise of [SECURITY.md](../../SECURITY.md)); a
  Claude unit on another model (needs the primary's account wiring; not needed for the hypothesis).
  *Reopen when:* the gate fails (remove the variable); Codex changes how it refreshes its sign-in, or the
  local sign-in rules change; a consumer asks for it in CI (a decision about keys comes first).

## Gotchas

- Codex's residual risk is the sign-in. In local mode the lent `auth.json` sits in the scratch home,
  which the model's read-only shell can read. What keeps it from leaving is the sandbox's closed
  network and `leaksSecret`. In CI API-key mode the key reaches only the `codex` process, not the
  shell (`buildChildEnv` in `src/providers/codex.ts`).
- A Codex dry run is not free: it skips posting but still calls the model under the machine's own
  login (`src/providers/codex.ts`).
- Models missing from the price table fail `preflight` in API-key mode until `WACHIMAN_PRICE_PER_MTOK`
  is set. In local subscription mode an unlisted model warns once and returns `costUsd: 0,
  costKnown: false` (counted at its cap by the engine). The table holds only models with verified
  published list prices (`PRICES` in `src/providers/codex.ts`: `gpt-6.1-sol` and `gpt-6-sol`).
  Codex budgets are only as accurate as that table.
- A Codex K9 unit sends its prompt's code to OpenAI through the developer's ChatGPT account; the stderr line
  `k9 providers: ...` names each unit's provider before any call (`src/local.ts`). Each unit is one more
  call with no spend cap of its own (only time and the observed command cap bound it), priced by the adapter's estimate; Codex quotas are
  narrower, so a call can fail mid-review, and a quota failure costs the failed call plus one primary call. Parallel calls share one Codex refresh token, while lend/write-back of `auth.json` is serialized in process. The fallback acts on any error
  result, so its cause shows only in the log text.
- One Codex turn can run several `command_execution` items; the cap counts commands, so a read-heavy
  batch can hit `WACHIMAN_MAX_TURNS` earlier than a Claude turn count would suggest. Raise
  `WACHIMAN_MAX_TURNS` if a legitimate Codex batch is cut off at the command cap. Codex adaptive-squad
  calls use `WACHIMAN_MAX_TURNS` (default 40) rather than Claude's fixed 10/18-turn squad limits,
  because Codex counts individual shell commands.
- Codex refuses some models on a ChatGPT sign-in; see the [Codex page](../providers/codex.md).
- The Codex Linux sandbox was verified on a Linux host with `codex-cli 0.174.0` by the opt-in test
  (`WACHI_CODEX_LINUX_SANDBOX=1 bun test test/codex-sandbox-linux.test.ts`); GitHub runners are not
  verified yet ([SECURITY.md](../../SECURITY.md) lists the trust assumption).
