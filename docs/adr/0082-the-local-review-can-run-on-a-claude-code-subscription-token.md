# ADR 0082: The local review can run on a Claude Code subscription token

- **Status:** proposed 2026-12-09; implemented by the pull request that adds this record.
  Not yet proven with a real token: see "Consequences".
- **Date:** 2026-12-09
- **Relates to:** [ADR 0037](0037-the-actions-review-can-run-on-a-claude-code-subscription-token.md)
  (the same variable, for CI only), [ADR 0019](0019-a-review-core-behind-source-and-sink-ports-and-a-local-subscription-mode.md)
  decisions 4 and 6 (the local subscription mode, and its refusal of an API key).
- **Numbering:** 0081 is the highest record on `main` at the time of writing; no other branch uses
  0082.

## Context

A developer who works on a remote or headless machine (an SSH session, a VPS, a container) often
has no browser there, so `claude` cannot do its interactive sign-in. Anthropic documents a route
for that case ([authentication](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)):
`claude setup-token`, run once on a machine with a browser, prints a long-lived token that can only
make model requests, and `claude -p` reads it from `CLAUDE_CODE_OAUTH_TOKEN`.

ADR 0037 made the engine forward that variable, but only in the `oauth-token` mode that the GitHub
Actions review uses. The **local** mode (`wachiman local`, `ask`, `memory seed`, `doctor`) runs in
`subscription` mode (ADR 0019 decision 4): its child environment drops the variable, and the
profile check rejects any sign-in that is not a `claude.ai` login. On such a machine the only ways
forward were an interactive login or a separate profile, neither of which works without a browser.

ADR 0019 decision 4 also made a guarantee that this record has to keep: the local mode refuses to
start when `ANTHROPIC_API_KEY` is set, so a local run cannot be billed per token by accident. The
same decision says the engine "never reads or forwards OAuth tokens or `~/.claude` contents". This
record narrows that last clause for one variable the user sets on purpose.

## Decision

1. **The default profile forwards a non-empty `CLAUDE_CODE_OAUTH_TOKEN`.** In local mode, when the
   chosen profile is the `default` one (no configuration directory of its own), the child
   environment gets the variable, and the unmodified `claude` binary reads it. An empty value is
   treated as absent.
2. **Named profiles strip it.** A `managed` or `external` profile has its own configuration
   directory. For those profiles the variable is removed from the child environment, so choosing a
   profile with `--profile` or a project binding cannot be undone by a variable that happens to be
   exported in the shell. Explicit isolation wins over an ambient variable.
3. **`ANTHROPIC_API_KEY` stays refused in local mode, even when the token is set.** Unlike CI
   (ADR 0037 decision 1, where the token wins), the local mode does not let the token quietly
   outrank a key: a key present still stops the run with the existing refusal. ADR 0019's guarantee
   of no accidental per-token billing is unchanged.
4. **`confirmProfile` accepts the `oauth_token` sign-in** alongside `claude.ai`. The other methods
   (`api_key`, `api_key_helper`, `third_party`, unknown) are still rejected, and the message names
   both accepted routes.
5. **The leak check covers the token's exact value** in local mode, as it does in the
   `oauth-token` mode (ADR 0037 decision 4). The local path has no posting step where the GitHub
   path refuses (`refuseLeak` in `src/engine.ts`), so the check runs on each provider call in
   `interruptible` (`src/local.ts`), for the review, the verifier, `ask` and `memory seed`: a call
   whose text, structured output or error text holds the token, or anything shaped like an
   Anthropic key, fails with a message that names no value, before its output reaches the report,
   `--output` or the history store. The other calls of the run still finish. The guarantee is the
   exact-value comparison, not the shape of the token. Before this record, the local path had no
   such check for any credential (it never held a key, which is refused). `--exec` runs `claude`
   with bounded shell commands that can read their own environment (see `docs/exec.md`): the
   check is the backstop there, not a sandbox. The experimental local Codex session
   (`WACHIMAN_EXP_LOCAL_CODEX=1`, ADR 0073) is left out on purpose: this record is about the Claude
   token, and Codex's own check stays as ADR 0073 describes it. The shape check applies to every
   local user and has no setting: it is a security fix, so the default-off rule for new failing
   checks does not apply, and the token is the one secret a local run holds.
6. **`doctor` reports presence, never the value.** The `auth` row names the sign-in method, and the
   `environment` row says whether the variable is set and whether the chosen profile forwards or
   ignores it. When the profile cannot be determined (a corrupt `config.json`), it says only that
   the variable is set. The value appears in no text or JSON output.

## Alternatives rejected

- **Forward the token to every profile.** It would let an exported variable override a profile the
  user chose by name, which is the case where the user most wants to know which account is used.
- **Let the token win over `ANTHROPIC_API_KEY`, as in CI.** It would make a local run depend on
  which of two variables the shell happens to export, and one wrong guess is a per-token bill.
  Refusing stays simple and safe.
- **A `--token` flag or reading the token from `~/.claude` or the keychain.** A flag puts the
  secret in the process list and shell history, and reading stored credentials contradicts ADR 0019
  decision 4. The engine only passes one variable the user already exported.
- **Leave remote machines to an interactive login or a separate profile.** Without a browser the
  login cannot finish, which is the problem being solved.

## Consequences

- The token is tied to **one person's subscription** and shares that plan's usage limits with the
  person's own Claude use, as in ADR 0037.
- Anyone who can read the process environment on that machine can read the token. It is a
  long-lived credential: keep it out of shared shells and shell history.
- A personal plan is under Consumer terms (training setting, retention); see ADR 0019.
- The cost figures stay an API-price estimate and not a bill (ADR 0019 decision 6).
- A token lasts a year. After that, `claude auth status` reports no sign-in and the run stops
  before any call with "no sign-in" and the `claude auth login` fix; a token that expires mid-run
  fails the call, and the message is the generic one for a refused call (it can name the
  `ANTHROPIC_API_KEY` secret). Neither message names the token: tracked as a gap, not a promise.
- A review that quotes something shaped like an Anthropic key (a key committed in the change, for
  example) now fails its call in local mode, as it already refuses to post in the GitHub modes.
- **Unproven until a real run:** that a local run on a real `setup-token` value completes, and what
  `claude` reports for it.

## Non-goals

- Forwarding the token into named (`managed` or `external`) profiles.
- Changing the CI modes or the reusable workflows (ADR 0037).
- Collecting, refreshing or validating the token: the engine only forwards it.
- Calling Anthropic's API with the token, or any automatic choice between the token and a key.

## Reopen if

- Anthropic changes how `claude -p` treats `CLAUDE_CODE_OAUTH_TOKEN` (precedence, what the token
  can do, or its terms): revisit decisions 1 to 3.
- Users on named profiles need a per-profile token: that is a new decision on where the token is
  stored, with its own record.
- A real run shows the local mode reports no cost with this sign-in: bound by work only, as ADR
  0019 reopen condition 3 says.
