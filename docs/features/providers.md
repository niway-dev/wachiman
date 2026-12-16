---
title: Model providers
description: The adapter boundary behind every review, and the CLI adapters that do the reading: Claude Code, Codex and Antigravity (Gemini, local only).
lastVerified: 2026-12-16
paths:
  - src/providers
  - src/local.ts
---

## What it does

Every review hands its reading work to one agent CLI, chosen with `WACHIMAN_PROVIDER`. `claude-code`
(the default) runs `claude -p`. `codex` runs `codex exec`. `antigravity` runs `agy` on your Gemini
subscription and works in `wachiman local` and `ask` only. Filtering,
risk, batches, retries, budgets and posting do not change with the provider. The hardening, the
cost rules and the setup of each adapter are in [Claude Code](../providers/claude-code.md) and
[Codex](../providers/codex.md) and [Antigravity](../providers/antigravity.md); this page keeps the rules that hold across both and the Claude Code
CI credential. What only Codex does is in [Codex provider](codex-provider.md). Codex exists because a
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
6. Before posting, the engine runs a two-layer credential guard (`src/secrets.ts`): `leaksSecret` plus
   configured environment secrets (`GH_TOKEN`, `GITHUB_TOKEN`, `TYPESAFE_API_KEY`, `WACHIMAN_LEDGER_TOKEN`,
   `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) in literal or obfuscated forms throw and post nothing; after that
   passes, generic credential shapes (`ghp_`/`ghs_`/`github_pat_`, `AKIA`/`ASIA`, `xox*-`, `AIza`, PEM
   private keys) are redacted to `[REDACTED]` outside HTML comments.
7. In CI, Claude Code picks its credential by presence: `CLAUDE_CODE_OAUTH_TOKEN` when set, else
   `ANTHROPIC_API_KEY` (`resolveClaudeAuth` in `src/providers/claude-code.ts`). The reusable
   `review.yml` declares both secrets with `required: false` and passes the token wherever it passes
   the key. `templates/wachiman-review-caller.yml` passes both; `templates/caller-workflow.yml` carries
   the token as a commented alternative line.
8. `wachiman local` uses the signed-in CLI (`auth: "subscription"`) in place of an API key. K9 units
   can also run on Codex, but only in local mode.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_PROVIDER` | `claude-code` | Environment. The reusable workflows pass their `provider` input through | `codex` selects the Codex adapter and its default model, `gpt-6.1-sol`; `antigravity` selects `agy` and `gemini-4-neon` (local only) | Not retired: it is the selector |
| `WACHIMAN_MODEL` | `claude-sonnet-5-5` (Claude Code), `gpt-6.1-sol` (Codex), `gemini-4-neon` (Antigravity) | Environment, then the per-provider default in `DEFAULT_MODELS` | Sets the model the call runs on and the footer names | Not retired |
| `WACHIMAN_EFFORT` | `high`; `auto` on Antigravity in a local run | Environment. Passed to the CLI, except that the Antigravity adapter clamps it to what the model family accepts | Reasoning effort. `auto` (also `effort: auto` in `.wachiman.yml`) picks it from the size and risk of the change in `wachiman local`; see [Antigravity](../providers/antigravity.md#adaptive-effort-effort-auto) | Not retired |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude Code only. Wins over `ANTHROPIC_API_KEY` when set | Bills the call to a subscription token from `claude setup-token` | Not retired |

Codex-only flags (`WACHIMAN_PRICE_PER_MTOK`, the Codex dry run, `WACHIMAN_K9_PROVIDERS`) are in
[Codex provider](codex-provider.md#modes--flags); local Codex is in [local review on Codex](local-codex.md#modes--flags).

## Contracts

- **The engine sees one interface:** `ProviderAdapter` in `src/providers/types.ts` (`preflight`,
  `modelLabel`, `leaksSecret`, `run`, and an optional `setEffort`). Sandbox rules, output parsing and cost accounting stay inside
  each adapter.
- **A Claude Code CI run with no credential fails naming both:** with neither `ANTHROPIC_API_KEY` nor
  `CLAUDE_CODE_OAUTH_TOKEN` set, `preflight` stops before any call and names both variables.
- **A subscription run's dollar figure is an estimate, and the note precedes it:** the footer puts
  the estimate note before the dollar figure, so `readAutoCost` and the other signed-footer readers
  parse old and new footers alike (`ESTIMATE_NOTE` and `isEstimate` in `src/cost.ts`).
- Codex's own contracts (read-only sandbox, time-only bound, never with an OIDC token, one lent
  file, K9 only locally) are in [Codex provider](codex-provider.md#contracts).

## Decisions

- **Adaptive effort is resolved in `wachiman local`, after the diff is read, through `setEffort`.** The
  adapters are built before the diff exists, so `auto` starts at a provisional `medium` and
  `applyAdaptiveEffort` (`src/local.ts`) sets the real effort on the provider, the verifier and the K9
  providers once the files are known. The rule (`src/adaptive-effort.ts`) is deterministic: size of
  the production lines and files, and the squad gate's sensitive-boundary words, never a model call.
  Antigravity defaults to it because a subscription's limit is what a fixed `high` spends fastest.
  *Rejected:* a model call to size the change (spends what it saves); resolving it in CI (no local
  diff, and the workflow does not run Gemini). *Reopen when:* a measured run shows a tier's effort
  misses findings the next one finds, or CI gains a Gemini provider.
- **Antigravity is local only, and named for the CLI.** `agy` has no API-key mode here, and a direct
  Gemini API adapter would need its own isolation and key handling. *Rejected:* a `gemini` provider
  that later changes meaning. *Reopen when:* the owner wants Gemini reviews in CI.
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
- The text a subscription usage limit produces has not been observed on a real run. `/usage limit/i`
  in `src/providers/errors.ts` classifies it as billing if it matches; an unrecognized refusal is
  classified as a generic rejection with the standard notice.
