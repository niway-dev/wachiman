# ADR 0079: Bounded local execution is an experimental, local-only flag with a `repro` unit

- **Status:** proposed on 2026-12-06. The owner's acceptance is pending. It narrows
  [review loop](../features/review-loop.md#decisions) in one place and applies
  the [consent rule](../features/local-review.md#decisions)
  (designed for a tooling check that is not built) and [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  (off by default). Operational page: [docs/exec.md](../exec.md).
- **Date:** 2026-12-06

## Context

Some defects a model cannot settle by reading: how a parser treats two adjacent delimiters, whether
a regular expression accepts an input, where a state machine loops. In the held-out reviews that
motivated this, several reviewers read the whole file and none ran it; five lines in `bun -e`
reproduce the defect in under a second. Running code from the head is also the one thing
[SECURITY.md](../../SECURITY.md) promises the engine never does in Actions: the job holds the
consumer's key and runs on branches that others can push.

## Decision

1. **`wachiman local --exec` is the only switch.** No environment variable, `.wachiman.yml` key,
   workflow input or `loadConfig` path sets it, and `src/cli.ts` (the Actions entry point) never
   parses it. Off by default (ADR 0064).
2. **One new K9 unit, `repro`, may run commands; no other call can.** It is experimental: not in
   `detective`, joined by `--exec` or `WACHIMAN_LENSES=all+repro`. It targets parsers, regular
   expressions, validators and pure state logic, and files a finding only with the exact input, the
   observed output and the expected output (ten lines or fewer).
3. **A bounded list, never `Bash`.** `bun test`, `bun -e`, `node -e`, `go test`, `vitest`, `pytest`,
   as Claude Code permission rules. At most 5 commands per call in the prompt; 30 seconds per command
   through Claude Code's Bash timeout. A request without `execTools` keeps the exact arguments and
   settings file it always had.
4. **Consent first ([consent rule](../features/local-review.md#decisions)).** Every commit in `base..HEAD` authored by `git config user.email`,
   or `--trust-head`; an unset email never passes. Checked before any model call.
5. **A copy, a scrubbed environment, offline switches.** Commands start in the review snapshot, not
   the developer's tree (the [review loop](../features/review-loop.md) feature doc), with the child allowlist plus `GOPROXY=off`, `GOTOOLCHAIN=local`,
   `CGO_ENABLED=0`, `npm_config_offline=true`, `BUN_INSTALL_OFFLINE=1` and a scratch `TMPDIR`.
6. **Claude Code only.** Another provider exits 2.

## Alternatives rejected

- **Give the review call `Bash`.** Every patrol call would pay for exploration and the head's code
  would run in the main call. A dedicated unit confines both.
- **A real sandbox now** (`unshare`, containers). It needs privileges or a runtime the install does
  not assume, and removing the network from the commands alone is not possible while the same
  process calls the model. Stated as a non-goal, not hidden.
- **Enable it in Actions behind a setting.** The job holds the consumer's key and runs branches
  anyone with push access controls.
- **Gate on the tool's config not changing.** The [repository tooling design](../research/2026-12-12-repository-tooling-record.md#alternatives-rejected) rejected the same idea: gating on whose
  commits they are is simpler and covers every file.

## Consequences

- A `--exec` review costs one more call per batch with code, and a few seconds more.
- Findings from `repro` carry a reproduction, so a wrong one is visible in its body.
- The guard is the author check and the user's choice to type the flag, not isolation.

## Non-goals

- A sandbox. Running the whole test suite. Installing or downloading anything. Any use in Actions.

## Reopen when

- The pilot on held-out reviews (reproducing the known case and at least one new defect with no
  false positive) fails, or
- Claude Code offers a command-scoped sandbox that makes the claims above stronger, or
- a consumer asks for the same in Actions and accepts the trust assumptions that implies.
