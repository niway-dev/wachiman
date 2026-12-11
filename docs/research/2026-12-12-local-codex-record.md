# Local review on Codex: decision record

Why `wachiman local` may run on the developer's signed-in `codex`, what it lends, and how its experimental
switch went away. The current behavior is in [local review on Codex](../features/local-codex.md); the Codex
adapter itself is [Codex provider](../features/codex-provider.md).

## Why

`wachiman local` ran only on Claude Code, through the developer's signed-in `claude`. The owner wanted to
compare detective on Claude Opus with detective on GPT Sol on the same pull requests, from the laptop,
without an API key. The Codex adapter existed for the GitHub mode, where it is given an `OPENAI_API_KEY`;
locally the developer's `codex` is signed in with a ChatGPT account.

A switch for this was used once in research and never shipped. Running Codex with the developer's own Codex
home was not acceptable: that home holds a global `AGENTS.md`, hooks, plugins, memories and a config file,
and the adapter's own notes record that the global instructions loaded when the real `CODEX_HOME` was used.
Pointing at a fresh home loses the sign-in.

## Status

Accepted on 2026-12-05 (proposed on 2026-12-04). Implemented in `src/local.ts` (`localCodexAllowed`,
`openLocalCodexSession`) and `src/providers/codex.ts` (`signInHome`, `LOCAL_CONFIG`, `lendSignIn`,
`returnSignIn`). It amended two [local review](../features/local-review.md#decisions) decisions, for a run
on Codex: "the provider stays the Claude Code adapter" and the promise that names "your configured Claude
account". Without Codex both hold as written.

## History

- **2026-12-04/05, experimental switch.** `WACHIMAN_PROVIDER=codex` ran `local` (and `ask`) only with
  `WACHIMAN_EXP_LOCAL_CODEX=1`; without it the run stopped with exit 2 and named the switch. The stderr line
  read `provider: codex (experimental, ...)`.
- **The rejected alternative then:** no switch, Codex accepted whenever `WACHIMAN_PROVIDER=codex`. Rejected
  because it would change the promise of local mode for anyone who has the variable set for the GitHub mode.
- **v2.0.0, switch dropped.** `WACHIMAN_PROVIDER=codex` needs no switch; a script that still sets
  `WACHIMAN_EXP_LOCAL_CODEX` keeps working and nothing reads it (`LOCAL_CODEX_SWITCH`, `src/local.ts`). The
  stderr line is now `provider: codex, signed in through <path>/auth.json`. The risk the rejection named is
  accepted: a `WACHIMAN_PROVIDER=codex` set for CI also switches local runs.
- The original reopen condition, "the comparison this switch exists for is done: remove the switch, or
  promote it with a profile design and its own measurement", is half met: the switch is gone without a
  profile design or a recorded measurement.

## Non-goals

- Codex in the GitHub mode's workflows, or any change to the GitHub mode's Codex path.
- Account profiles for Codex.
- Making Codex the default local provider (still not the default).

## Status unclear (owner to confirm)

- Is lending `auth.json` the permanent design now that the switch is gone, and is the Opus versus Sol
  comparison this was built for done? No result of it is recorded.
- The stderr line no longer says "experimental"; confirm the text is meant to be final.
