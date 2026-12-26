---
title: Local review on Codex
description: `wachiman local` (and `ask`) may run on the developer's signed-in `codex`: each call gets a fresh Codex home holding only the lent `auth.json`, with telemetry and history off, and a refreshed sign-in written back.
lastVerified: 2026-12-22
paths:
  - src/local.ts
  - src/providers/codex.ts
---

## What it does

With `WACHIMAN_PROVIDER=codex`, `wachiman local` and `ask` (which shares the local session) run on the
developer's signed-in `codex`, with no API key, instead of `claude`. It exists to compare the two providers
on the same changes. The code under review then goes to OpenAI through the developer's Codex account, not to
Anthropic. The adapter itself is the [Codex provider](codex-provider.md); setup and the side-by-side table
with Claude Code's local mode are on the [Codex reference page](../providers/codex.md#in-local-mode); the
history is in the [record](../research/2026-12-12-local-codex-record.md).

## How it works

1. `localCodexAllowed` (`src/local.ts`) accepts `claude-code` (the default) or `codex` and refuses any other
   provider; on Codex it refuses `--profile`.
2. `openLocalCodexSession` refuses `--profile`, defaults verification on with `gpt-6.1-sol` (inheriting
   `WACHIMAN_MODEL` on a same-provider run and the `.wachiman.yml` model when one is set), and refuses
   `--verify` with a non-Codex verifier model (Claude or Gemini). It defaults effort to `auto` locally,
   clamps `max` to `xhigh` on Sol/Codex models while keeping `max` on Astra models, notes that
   `OPENAI_API_KEY` or `CODEX_API_KEY` is set and not used, and prints
   `provider: codex, signed in through <path>/auth.json` before any call. The sign-in is `$CODEX_HOME`, else
   `~/.codex`; `preflight` stops the run when it holds no `auth.json` ("Run `codex login` first").
   A `.wachiman.yml` model that is not a Codex model (Claude, Gemini, OpenCode-prefixed) is skipped
   with a warning; an unlisted Codex model in subscription mode warns once and returns `costUsd: 0`
   with `costKnown: false` (counted at the per-call cap by the engine) rather than failing preflight.
3. Each call gets a fresh `CODEX_HOME` and `HOME`, as in the GitHub mode; the one file copied in is
   `auth.json` (`lendSignIn` in `src/providers/codex.ts`). The fresh home, with its logs, history and state
   databases, is removed after the call.
4. If Codex refreshed the token during the call, the new file is written back (`returnSignIn`), only when the
   original is still the one that was lent and the copy is whole JSON, a killed call included, since the
   refresh may already be in its copy. Lend and write-back operations serialize in-process per canonical
   `realpath(signInHome)` through `withSignInLock`, so parallel calls never race reading or renaming
   `auth.json`; a generation guard (`current === lent`) prevents an older call overwriting a newer sign-in.
5. Every call of the run (review, K9 units, verifier) goes through the same adapter. Cost is Codex's token
   counts priced by the adapter's table or `WACHIMAN_PRICE_PER_MTOK`; on a ChatGPT sign-in it is an
   API-equivalent estimate, as for the Claude subscription.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `wachiman local` with `WACHIMAN_PROVIDER=codex` | off (`claude-code`) | Local command and `ask`. Refused with `--profile`; verifier defaults to `gpt-6.1-sol` and `--verify` refuses non-Codex models; effort defaults to `auto` | Runs on the signed-in `codex`: only its `auth.json` is lent to each call | When the provider comparison shows Codex is not worth keeping locally |
| `WACHIMAN_EXP_LOCAL_CODEX` | unset | None. No code reads it (`LOCAL_CODEX_SWITCH`) | Ignored; kept so existing scripts do not break | When no script sets it |

## Contracts

- **Only the sign-in is lent:** the fresh home initially holds `auth.json` and nothing else, so the developer's global
  `AGENTS.md`, hooks, plugins, memories and config never reach the review.
- **No key from the environment:** `OPENAI_API_KEY` is not passed as `CODEX_API_KEY` in local mode.
- **The isolation local mode gives Claude Code, mirrored where Codex has a switch:** on top of every GitHub-mode
  flag ([scratch sessions or `--ephemeral`](../providers/codex.md#when-the-command-cap-stops-a-call), `--ignore-user-config`, `--ignore-rules`, the read-only sandbox, the disabled features),
  `LOCAL_CONFIG` turns off analytics, feedback, OpenTelemetry export and prompt logging, history persistence
  and the update check, each checked against Codex 0.174.0 with `--strict-config`.
- **The leak check covers the sign-in:** the read-only sandbox lets the model read `auth.json`, and a ChatGPT
  token is not key-shaped, so `leaksSecret` matches every string of 20 characters or more from every sign-in
  lent or seen in a call's copy (including a refresh that lost the write-back race), as well as the `sk-` shape.
- **The write-back is best effort and coordinated in process:** lend/write-back operations are serialized
  per canonical `realpath(signInHome)` by an in-process async lock (`withSignInLock`), never cross-process
  and with no new dependency; a failure never fails a call already paid for, it warns and suggests
  `codex login`. A damaged copy is never written back and an older call never overwrites a newer sign-in.
- **Codex roles accept only compatible models:** `isKnownCodexModel` (a `CODEX_PRICES` key, or a
  `gpt-`, `o<n>` or `codex-` id without `#variant`) is the strict filter for `.wachiman.yml`.
  Explicit verifier and role models also accept custom proxy ids, rejecting only clearly foreign
  models (Claude, Gemini, OpenCode-prefixed) or `#variant`; a default verifier follows the primary
  model as written. `max` is clamped to `xhigh` for Sol/Codex models and kept for Astra models; an
  unknown model keeps the effort as written.
- **Unlisted subscription models report unknown cost:** `preflight` warns once and
  the adapter returns `costUsd: 0, costKnown: false` (the engine counts an unknown-cost call at its
  per-call cap); API-key mode remains strict and refuses a missing price. Table prices cover only
  models with verified published list prices (`gpt-6.1-sol`, `gpt-6-sol`). See
  [Codex provider](codex-provider.md#decisions).
- **`wachiman doctor` probes `codex login status` and requires a lendable `auth.json`** in a scratch
  cwd with the allowlisted environment and the user's `CODEX_HOME`, reading no credential file. Exit
  0 and an existing `auth.json` is signed in; a non-zero exit or a missing file is `not-signed-in`
  with `fix: "codex login"`, so a keyring-only login cannot pass doctor while local mode fails.

## Decisions

- **Lend one file, not a home or a profile.** The developer's own Codex home holds a global `AGENTS.md`, hooks,
  plugins, memories and a config, and the adapter's notes record that the global instructions loaded when the
  real `CODEX_HOME` was used; a fresh home alone loses the sign-in. *Rejected:* the developer's `CODEX_HOME` as
  is, what the dry run does (`--ignore-user-config` does not stop the global `AGENTS.md`); a dedicated Codex
  profile like `--profile isolated` for Claude Code (a second `codex login`, a setup command and a profile store;
  lending one file gives the same isolation without new state); reading `OPENAI_API_KEY` locally (it is the
  GitHub mode's path and would bill a key the developer may not mean to use). *Reopen when:* a profile design is
  wanted, or the provider comparison is done and shows Codex is not worth keeping locally; a Codex release
  stops honouring a `LOCAL_CONFIG` switch (a `--strict-config` run refuses the key) or loads instructions from
  `CODEX_HOME` other than through config; Codex changes how it stores or refreshes `auth.json` (another file, a
  keyring), so lending one file no longer signs the call in or the write-back loses a refresh.
- **No switch since version 2; still not the default.** The experimental switch was dropped on the new major
  ([record](../research/2026-12-12-local-codex-record.md#history)); Claude Code stays the default provider.
  Codex is not offered in the GitHub mode's workflows ([Codex provider](codex-provider.md#decisions)).
- **Local Codex defaults to verification on, `auto` effort, and skips non-Codex `.wachiman.yml`
  models.** `DEFAULT_VERIFIER_MODELS.codex = "gpt-6.1-sol"` with same-provider `WACHIMAN_MODEL`
  inheritance protects ChatGPT subscription quota on small/medium diffs, and `codex` joins
  Antigravity and OpenCode in `AUTO_EFFORT_PROVIDERS`. Sol/Codex models clamp `max` to `xhigh`;
  Astra models keep `max`; unknown models pass through. *Rejected:* keeping verification off by
  default and burning high effort on small diffs; passing `max` to every model. *Reopen when:* Codex
  quota or pricing makes default verification too expensive, or adaptive effort mis-sizes Codex diffs.
- **Parallel local calls coordinate `auth.json` in process with a per-home lock.** Lend and write-back
  operations serialize by canonical `realpath(signInHome)` and keep the `current === lent` generation
  guard, so concurrent batches, K9 units and squad calls never race reading or renaming the sign-in or
  clobber a newer refresh. *Rejected:* a cross-process lock file or third-party lock package (local
  calls share one engine process; the CLI itself writes refresh tokens atomically). *Reopen when:*
  parallel local Codex runs span multiple engine processes sharing one sign-in home.

## Gotchas

- A `WACHIMAN_PROVIDER=codex` set for CI in a shell now also switches `wachiman local` to Codex.
- Parallel calls share one refresh token: each call has its own copy of the same `auth.json`. Lend and
  write-back are serialized in process and an older call never overwrites a newer one, but if the access
  token expires during a run and the server rotates refresh tokens on use, the first call to refresh wins
  and the others may still fail with an auth error. Not observed in the smoke run (no refresh happened);
  running `codex` once before a long run makes it unlikely.
- No per-call spend cap: a call is bounded by `WACHIMAN_CALL_TIMEOUT_S` and the observed command cap
  (`WACHIMAN_MAX_TURNS`, default 40). The leak check catches literal tokens, not an encoded copy; the
  sandbox has no network, so the answer is the only way out.
- Codex's own traffic with these switches off is not verified by a packet capture, neither is Claude Code's.
- A ChatGPT sign-in does not serve every model; a refused model fails the first call.
- An unlisted Codex model on a subscription warns once and returns `costUsd: 0, costKnown: false`
  (no dollar estimate; the engine counts the call at its per-call cap); set
  `WACHIMAN_PRICE_PER_MTOK` to price it.
