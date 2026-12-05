# ADR 0073: The local review may run on the signed-in Codex, behind an experimental switch

- **Status:** accepted on 2026-12-05 (proposed on 2026-12-04). Implemented in `src/local.ts` (`localCodexAllowed`,
  `openLocalCodexSession`) and `src/providers/codex.ts` (`signInHome`, `LOCAL_CONFIG`).
- **Date:** 2026-12-04
- **Amends:** [ADR 0019](0019-a-review-core-behind-source-and-sink-ports-and-a-local-subscription-mode.md)
  decision 4 ("the provider stays the Claude Code adapter") and decision 5 (the promise names "your
  configured Claude account"), for a run that sets the switch. Without the switch both hold as written.
- **Relates to:** [ADR 0004](0004-codex-provider.md) (the Codex adapter),
  [ADR 0067](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md) (detective),
  [ADR 0027](0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md) (the verifier).

## Context

`wachiman local` runs only on Claude Code, through the developer's signed-in `claude`. The owner
wants to compare detective on Claude Opus with detective on GPT Sol on the same pull requests, from
the laptop, without an API key. The Codex adapter exists for the GitHub mode, where it is given an
`OPENAI_API_KEY`; locally the developer's `codex` is signed in with a ChatGPT account.

A switch for this was used once in research and never shipped. Running Codex with the developer's
own Codex home is not acceptable: that home holds a global `AGENTS.md`, hooks, plugins, memories and
a config file, and the adapter's own notes record that the global instructions loaded when the real
`CODEX_HOME` was used. Pointing at a fresh home loses the sign-in.

## Decision

1. **Opt-in, experimental.** `WACHIMAN_PROVIDER=codex` runs `local` (and `ask`, which shares the
   session) only with `WACHIMAN_EXP_LOCAL_CODEX=1`. Without it the run stops with exit 2 and names
   the switch. Any other provider is refused as before. The default stays Claude Code.
2. **The sign-in, and only the sign-in, is lent.** Each Codex call gets a fresh `CODEX_HOME` and
   `HOME`, as in the GitHub mode. The one file copied into it is `auth.json` from the developer's
   `$CODEX_HOME` (else `~/.codex`): the CLI's own sign-in, the documented way `codex` authenticates.
   If Codex refreshes the token during the call, the new file is written back, only when the
   original is still the one that was lent and the copy is whole JSON (a killed call included,
   since the refresh may already be in its copy). The write-back is best effort: a failure never
   fails a call already paid for. The fresh home, with its logs, history and state databases, is
   removed after the call.
3. **No key from the environment.** `OPENAI_API_KEY` is not passed as `CODEX_API_KEY` in local mode;
   if it or `CODEX_API_KEY` is set, a note says it is not used. A missing `auth.json` stops the run
   before any call ("run `codex login`").
4. **The isolation local mode gives Claude Code, mirrored where Codex has the switch.** On top of
   every GitHub-mode flag (`--ephemeral`, `--ignore-user-config`, `--ignore-rules`, the read-only
   sandbox, the disabled features): `analytics.enabled=false`, `feedback.enabled=false`,
   `otel.exporter="none"`, `otel.log_user_prompt=false`, `history.persistence="none"` and
   `check_for_update_on_startup=false`, each checked against Codex 0.174.0 with `--strict-config`.
5. **The leak check covers the sign-in.** The read-only sandbox lets the model read any file the
   user can, `auth.json` included, and a ChatGPT token is not key-shaped. `leaksSecret` therefore
   matches every string of 20 characters or more from every sign-in it lent or saw written back,
   as well as the `sk-` shape.
6. **Detective, K9 units and cost work; profiles and the default verifier do not.** Every call of
   the run (review, K9 units, verifier) goes through the same adapter. `--profile` is refused: a
   profile is a Claude Code account. `--verify` is refused unless `WACHIMAN_VERIFIER_MODEL` names a
   Codex model, since the default verifier is a Claude model. Cost is Codex's token counts priced
   by the adapter's table or `WACHIMAN_PRICE_PER_MTOK`: on a ChatGPT sign-in it is an API-equivalent
   estimate, as ADR 0019 decision 6 already says of the Claude subscription.

## Alternatives rejected

- **Use the developer's `CODEX_HOME` as is** (what the dry run does). The global `AGENTS.md`,
  hooks and memories would reach the review; `--ignore-user-config` does not stop the first.
- **A dedicated Codex profile, like `--profile isolated` for Claude Code.** Closer to the Claude
  design, but it needs a second `codex login`, a setup command and a profile store for an
  experiment. Lending one file gets the same isolation without new state; revisit if the switch
  graduates.
- **Read the key from `OPENAI_API_KEY` locally.** It is the GitHub mode's path and would bill a key
  the developer may not mean to use; the brief for this change ruled it out.
- **No switch, Codex accepted whenever `WACHIMAN_PROVIDER=codex`.** It would change the promise of
  local mode for anyone who has the variable set for the GitHub mode.

## Consequences

- With the switch, the code under review goes to OpenAI through the developer's Codex account, not
  to Anthropic. The stderr line `provider: codex (experimental, ...)` says so before any call.
- Codex cannot give two guarantees Claude Code's local mode gives. **No per-call spend cap:** Codex
  has none, so a call is bounded by time only (`WACHIMAN_CALL_TIMEOUT_S`). **The sign-in is
  readable from the sandbox:** the leak check catches the literal tokens in the answer, not an
  encoded copy; the sandbox has no network, so the answer is the only way out.
- Codex's own traffic with these switches off is not verified by a packet capture, as for Claude
  Code (ADR 0019 decision 5's clarification).
- A ChatGPT sign-in does not serve every model; a refused model fails the first call.
- **Parallel calls share one refresh token.** Detective runs the review call and its K9 units at
  once, each with its own copy of the same `auth.json`. If the access token expires during a run
  and the server rotates refresh tokens on use, the first call to refresh wins and the others may
  fail with an auth error. Not observed in the smoke run (no refresh happened); running `codex`
  once before a long run makes it unlikely.

## Non-goals

- Codex in the GitHub mode's workflows, or any change to the GitHub mode's Codex path.
- Account profiles for Codex.
- Making Codex the default, or a non-experimental local provider.

## Reopen if

- The comparison this switch exists for is done: either remove the switch, or promote it with a
  profile design and its own measurement.
- A Codex release stops honouring one of the switches in decision 4 (a `--strict-config` run
  refuses the key), or starts loading instructions from `CODEX_HOME` other than through config.
- Codex changes how it stores or refreshes `auth.json` (another file, a keyring), so that lending
  one file no longer signs the call in or the write-back loses a refresh.
