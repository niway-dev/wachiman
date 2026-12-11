---
title: Model providers
description: The adapter boundary behind every review, and the two CLI adapters that do the reading: Claude Code and Codex.
lastVerified: 2026-12-11
paths:
  - src/providers
  - src/local.ts
---

## What it does

Every review hands its reading work to one agent CLI, chosen with `WACHIMAN_PROVIDER`. `claude-code`
(the default) runs `claude -p`. `codex` runs `codex exec` and is the only other choice. Filtering,
risk, batches, retries, budgets and posting do not change with the provider. The hardening, the
cost rules and the setup of each adapter are in [Claude Code](../providers/claude-code.md) and
[Codex](../providers/codex.md); this page keeps the rules that hold across both. Codex exists because a
reviewer from the author's model family shares its blind spots ([record](../research/2026-12-11-providers-record.md#why-a-second-provider-2026-10-26)).
Two providers combined on one pull request, and other OpenAI-compatible or local models, are non-goals.

## How it works

1. `loadConfig` in `src/config.ts` reads `WACHIMAN_PROVIDER` and `WACHIMAN_MODEL`. `getProvider` in
   `src/providers/index.ts` builds the adapter. An unknown name stops the run at startup.
2. The engine calls `preflight()` before any paid call: the binary answers, the key or sign-in
   exists, and (Codex) the model has a known price.
3. The engine calls `run(request)` once per batch, several at a time. The request holds the working
   directory, extra readable directories, neutral tools (`read`, `glob`, `grep`, `webfetch`), a
   dollar cap, a turn cap, a time limit, an optional output schema and the prompt.
4. Claude Code maps the neutral tools to its own read-only tools. Codex maps them to reads, because
   its model reads by running shell commands inside Codex's sandbox. Codex refuses a request that
   asks for `webfetch`. The output schema goes in as `--output-schema`, and the answer is read from
   `--output-last-message`; when a schema is set, the answer must parse as JSON or the call fails.
   The session starts in an empty scratch directory (`--cd`), so the prompt gives the head's
   absolute path for the model to read by.
5. The adapter returns a `ProviderResult`: the parsed answer or text, cost, token usage, and a
   `terminalReason` of `success`, `budget`, `turns`, `timeout` or `error`.
6. Before posting, the engine calls `leaksSecret` on the answer. A hit throws and posts nothing.
7. `wachiman local` uses the signed-in CLI (`auth: "subscription"`) in place of an API key. K9 units
   can also run on Codex, but only in local mode.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_PROVIDER` | `claude-code` | Environment. The reusable workflows pass their `provider` input through | `codex` selects the Codex adapter and its default model, `gpt-6.1-sol` | Not retired: it is the selector |
| `WACHIMAN_MODEL` | `claude-sonnet-5-5` (Claude Code), `gpt-6.1-sol` (Codex) | Environment, then the per-provider default in `DEFAULT_MODELS` | Sets the model the call runs on and the footer names | Not retired |
| `WACHIMAN_EFFORT` | `high` | Environment. Passed to the CLI unchanged | Reasoning effort; nothing translates it between providers | Not retired |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude Code only. Wins over `ANTHROPIC_API_KEY` when set | Bills the call to a subscription token from `claude setup-token` | Not retired |
| `WACHIMAN_PRICE_PER_MTOK` | unset | Codex only. Overrides the price table | Prices a model missing from the table: `input,cached_input,output[,cache_write]` in USD per million tokens | When every model in use is in the table |
| `WACHIMAN_DRY_RUN=1` | off | Both | Codex uses the machine's own `CODEX_HOME` (else `~/.codex`) instead of fresh homes. Posting is skipped, but the model is still called and billed | Not retired |
| `wachiman local` with `WACHIMAN_PROVIDER=codex` | off | Local command only. Refused with `--profile` | Runs on the signed-in `codex`: only its `auth.json` is lent to each call | Not retired |
| `WACHIMAN_K9_PROVIDERS` | unset | Local command only; any other run refuses it. Codex is the only value | Named K9 units run on Codex: `unit=codex:model` pairs, each call capped at 300 s, and a lower `WACHIMAN_CALL_TIMEOUT_S` still wins | Not retired |
| `WACHIMAN_EXP_LOCAL_CODEX` | unset | None. No code reads it | Ignored; kept so existing scripts do not break | When no script sets it |

## Contracts

- **The engine sees one interface:** `ProviderAdapter` in `src/providers/types.ts` (`preflight`,
  `modelLabel`, `leaksSecret`, `run`). Sandbox rules, output parsing and cost accounting stay inside
  each adapter.
- **Codex reads and nothing else:** a read-only sandbox, no web search, and the features listed in
  `DISABLED_FEATURES` in `src/providers/codex.ts` turned off. The model's shell inherits no
  environment.
- **Codex calls are bounded by time only:** `codex exec` has no spend cap or turn cap, so the
  adapter ignores the dollar cap and `WACHIMAN_MAX_TURNS`. A killed call still reports the cost it
  has, which can be below what it spent.
- **Codex never runs with an OIDC request token:** when `wachiman-platform.yml` sets a ledger URL, a
  provider other than `claude-code` is a usage error (`src/config.ts`). Without a ledger, the
  engine does not refuse Codex by name; `preflight` fails because the reusable workflows install no
  `codex` binary.
- **Local Codex lends one file:** only `auth.json` from the signed-in home is copied into each
  call's fresh home. `OPENAI_API_KEY` and `CODEX_API_KEY` are not passed, and the answer is checked
  against the strings of that file.
- **K9 units on Codex stay local:** a CI run keeps one provider and one key, so `src/config.ts`
  refuses `WACHIMAN_K9_PROVIDERS` outside `wachiman local`.

## Decisions

- **One adapter interface with one method, `run`.** The engine keeps every review rule and each
  adapter brings its own sandbox, output path and cost. *Rejected:* a plugin system (more surface than
  two adapters need) and an engine-owned agent loop over the OpenAI Responses API (the engine would
  then own file tools and their path checks, beside the key). *Reopen when:* a third adapter does not
  fit `types.ts`; then redraw the interface, as its header says.
- **Codex reads through its own read-only sandbox, not a tool list.** Codex has no read-only tool
  list, so isolation comes from the sandbox, fresh homes and the empty start directory. *Rejected:*
  the direct Responses API loop above; starting Codex inside the head, where a skill planted in the
  branch loaded and was obeyed in a test. *Reopen when:* Codex gains a read-only tool list, which
  would let it match Claude Code's posture.
- **Codex models are pinned IDs, not "the newest".** A review that changes model without a commit
  makes precision runs incomparable. *Rejected:* the newest Sol at run time, which another consumer
  picks up silently. *Reopen when:* a pinned model is retired or a newer one has been measured for
  [precision](../precision.md).
- **Codex is not in the reusable workflows.** Its Linux sandbox on GitHub runners and the
  `CODEX_API_KEY` path have not been checked. *Rejected:* adding a Codex install step now, which
  would offer a provider the CI checks have not run. *Reopen when:* both checks pass on
  `ubuntu-latest` with an API key.
- **Codex has no dollar cap; the adapter bounds calls by time and prices tokens afterwards.** `codex exec`
  has no spend or turn limit to pass, so time is the only bound it enforces. *Rejected:* a fixed
  per-call dollar figure, which the CLI cannot enforce. *Reopen when:* `codex exec`
  exposes a spend or turn limit.
- **K9 units can run on Codex only locally.** The CI path keeps one provider and one key.
  *Rejected:* a mixed-provider CI run, which needs a second secret and a second sandbox check.
  *Reopen when:* a consumer needs a CI K9 unit on another provider.

## Gotchas

- Codex's residual risk is the sign-in. In local mode the lent `auth.json` sits in the scratch home,
  which the model's read-only shell can read. What keeps it from leaving is the sandbox's closed
  network and `leaksSecret`. In CI API-key mode the key reaches only the `codex` process, not the
  shell (`buildChildEnv` in `src/providers/codex.ts`).
- A Codex dry run is not free: it skips posting but still calls the model under the machine's own
  login (`src/providers/codex.ts`).
- `--verify` on Codex needs `WACHIMAN_VERIFIER_MODEL` set to a Codex model, or the local run is refused
  (`src/local.ts`).
- Models missing from the price table fail `preflight` until `WACHIMAN_PRICE_PER_MTOK` is set. The
  table holds only `gpt-6.1-sol` and `gpt-6-sol` (`PRICES` in `src/providers/codex.ts`). Codex budgets
  are only as accurate as that table.
- Codex refuses some models on a ChatGPT sign-in; see the [Codex page](../providers/codex.md).
- The Codex Linux sandbox has not been verified; the checks ran on macOS only
  ([SECURITY.md](../../SECURITY.md) lists the trust assumption).
