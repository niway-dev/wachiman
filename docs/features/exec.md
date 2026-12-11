---
title: Bounded local execution
description: An experimental, local-only `wachiman local --exec` adds one K9 unit, `repro`, that may run six bounded test commands on a copy of the head and files a finding only with a reproduction.
lastVerified: 2026-12-12
paths:
  - src/exec/
---

## What it does

Some defects a model cannot settle by reading: how a parser treats two adjacent delimiters, whether a regular
expression accepts an input, where a state machine loops. `wachiman local --exec` adds one K9 unit, `repro`,
to every batch with code; it may run a short list of test commands and files a finding only with the exact
input, the observed output and the expected output, in ten lines or fewer. It is experimental and off unless
typed. Commands, the allowed prefixes, the limits and the environment are on the operational page,
[bounded local execution](../exec.md); the evidence and the unrun pilot are in the
[record](../research/2026-12-12-exec-record.md).

## How it works

1. `src/local.ts` parses `--exec` (and `--trust-head`); with another provider than Claude Code it exits 2.
2. The [consent rule](local-review.md#decisions) runs before any model call: every commit in `base..HEAD`
   must be authored by `git config user.email` (an unset email never passes), or `--trust-head` is given
   (`src/exec/sandbox.ts`).
3. `k9UnitsFor` appends `repro` to the K9 list unless `WACHIMAN_LENSES` asks for no unit (`src/lenses.ts`).
   `repro` targets parsers, regular expressions, validators and pure state logic.
4. Only the `repro` call gets the command rules (`EXEC_ALLOWED_BASH_PATTERNS`, `src/engine.ts`); every other
   call keeps its read tools. Commands start in the review snapshot, never the developer's tree
   ([review loop](review-loop.md#decisions)).
5. `repro` does not count as a K9 unit for the [adaptive squad](adaptive-squad.md#modes--flags), which still
   runs beside it.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `wachiman local --exec` | off | The only switch: no environment variable, `.wachiman.yml` key, workflow input or `loadConfig` path; `src/cli.ts` (the Actions entry point) never parses it | `repro` joins every batch with code and may run the six command prefixes | When the pilot fails (see Decisions) |
| `--trust-head` | off | With `--exec` only; alone it exits 2 | Skips the author check | With `--exec` |

## Contracts

- **A bounded list, never `Bash`:** `bun test`, `bun -e`, `node -e`, `go test`, `vitest`, `pytest`, as Claude
  Code permission rules (`src/exec/sandbox.ts`); at most 5 commands per call, asked in the prompt; 30 seconds
  per command through Claude Code's Bash timeout (`src/exec/limits.ts`).
- **Off means unchanged:** a request without `execTools` keeps the exact `claude` arguments and settings file
  it always had.
- **A copy and a scrubbed environment:** the child allowlist plus `GOPROXY=off`, `GOTOOLCHAIN=local`,
  `CGO_ENABLED=0`, `npm_config_offline=true`, `BUN_INSTALL_OFFLINE=1` and a scratch `TMPDIR`.
- **Claude Code only:** the Codex provider cannot bound its shell; another provider exits 2.

## Decisions

- **Local only, behind a typed flag.** Running head code is what [SECURITY.md](../../SECURITY.md) promises
  the engine never does in Actions: the job holds the consumer's key and runs on branches others can push.
  Off by default, per the [opt-in rule](repository-settings.md#decisions). *Rejected:* enabling it in Actions
  behind a setting (the job holds the consumer's key and runs branches anyone with push access controls).
  *Reopen when:* a consumer asks for the same in Actions and accepts the trust assumptions that implies.
- **One dedicated unit runs commands; no other call can.** Its findings carry a reproduction, so a wrong one
  is visible in its body. *Rejected:* giving the review call `Bash` (every patrol call would pay for
  exploration, and the head's code would run in the main call; a dedicated unit confines both).
- **The guard is consent, not isolation.** The author check and the user's choice to type the flag are the
  guard. *Rejected:* a real sandbox now, `unshare` or containers (it needs privileges or a runtime the install
  does not assume, and removing the network from the commands alone is impossible while the same process
  calls the model; stated as a non-goal, not hidden); gating on the tool's config not changing (the
  [repository tooling design](../research/2026-12-12-repository-tooling-record.md#alternatives-rejected)
  rejected it: gating on whose commits they are is simpler and covers every file). *Reopen when:* Claude Code
  offers a command-scoped sandbox that makes the claims stronger.
- **Experimental until a pilot passes.** *Reopen when:* the pilot on held-out reviews (reproduce the known
  case and at least one new defect, with no false positive) fails; it has not run
  ([record](../research/2026-12-12-exec-record.md#pilot-designed-not-run)).
- **Out of scope:** a sandbox, running the whole test suite, installing or downloading anything, any use in
  Actions.

## Gotchas

- A `--exec` review costs one more call per batch with code, and a few seconds more.
- `WACHIMAN_LENSES=all+repro` without `--exec` runs the `repro` unit with **no** commands: the tools come only
  from `--exec`. And `--exec` with `WACHIMAN_LENSES=0` (or `false`, `none`) adds no `repro` unit.
- Not verified in a full paid run: whether Claude Code 2.1.x prompts, refuses or runs a compound command such
  as `cd <dir> && bun -e '...'` is unverified ([bounded local execution](../exec.md)).
