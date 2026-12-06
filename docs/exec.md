# Bounded local execution (`wachiman local --exec`)

**Experimental. Off unless you type `--exec`. Only `wachiman local`: the GitHub Actions entry point never parses the flag, and no environment variable, `.wachiman.yml` key or workflow input turns it on.**

A review that only reads code can miss a defect that one run would show: a parser that mishandles two adjacent backticks, a regular expression that accepts what it should not, a validator with an off-by-one. `--exec` adds one K9 unit, `repro`, to every batch that has code. That unit may run a short list of test commands against a copy of the head, and it may file a finding only with a reproduction: the exact input, the observed output and the expected output, in ten lines or fewer. A suspicion it could not reproduce is not a finding.

```bash
wachiman local --exec                 # your own commits only
wachiman local --exec --trust-head    # also commits you did not write
```

Without `--exec` a review is byte for byte what it was: no `repro` unit, the same `claude` arguments (`Bash` denied) and the same settings file.

## What the unit may run

Only these command prefixes, as Claude Code permission rules. The bare `Bash` tool is never allowed.

| Rule | For |
| --- | --- |
| `Bash(bun test:*)` | a test file that exercises the changed code |
| `Bash(bun -e:*)` | a one-line evaluation importing a changed module |
| `Bash(node -e:*)` | the same, in Node |
| `Bash(go test:*)` | a Go test or example |
| `Bash(vitest:*)` | a Vitest file |
| `Bash(pytest:*)` | a pytest file |

The prompt asks for at most 5 commands per call. Each command has a 30 second limit, which Claude Code enforces through `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`.

`repro` targets parsers, regular expressions, validators, formatters, state machines and reducers: pure logic that runs on its own. It is not asked to run the repository's whole suite.

## The consent rule

[ADR 0053](adr/0053-local-reviews-run-the-repository-formatters-and-linters-it-already-installed.md) decides who may have their code run. `--exec` runs only when every commit in the reviewed range (`base..HEAD`) is authored by your `git config user.email`. An unset `user.email` never passes. Any other author stops the run with exit 2, before a model call, and names the commit. `--trust-head` skips that check; `--trust-head` without `--exec` exits 2.

This is a guard against accidents, not a security boundary. Author emails can be forged, and a hostile commit pushed under your own email passes it. It stops the common case: running a colleague's code while reviewing their branch.

## What the commands inherit

- **A copy, never your working tree.** The commands start in the review's snapshot of the head (an extracted copy), so nothing they write reaches your checkout ([ADR 0034](adr/0034-a-review-loop-driven-by-the-cli-that-never-edits-code.md)). The copy has no `node_modules`: a test that needs an installed dependency fails and says so.
- **A scrubbed environment.** The `claude` process, and so every command it starts, gets the allowlisted environment of the other calls (no `GITHUB_TOKEN`, no `ANTHROPIC_API_KEY`, no proxy or base URL), plus `GOPROXY=off`, `GOTOOLCHAIN=local`, `CGO_ENABLED=0`, `npm_config_offline=true`, `BUN_INSTALL_OFFLINE=1` and a `TMPDIR` inside the call's scratch directory. `HOME` is the scratch directory too when `claude` is given its own profile directory (`CLAUDE_CONFIG_DIR`, as the managed profiles are); otherwise `HOME` is left alone, because `claude` finds its sign-in there.
- **`/proc` stays denied** to the read tools, as in every call.

## What it does not do

- **It is not a sandbox.** `bun -e` and `node -e` run arbitrary code with your privileges. The list narrows which programs the agent can start; it does not stop code that one of them runs from reading your files or opening a network connection. Anything the offline variables do not cover (a raw socket, `curl` from inside `node -e`) is not blocked. Do not use `--exec` on code you do not trust, which is what the consent rule is for.
- **No network isolation.** Removing the network from the commands alone (`unshare -rn`) is not done: the same `claude` process needs the network for the model.
- **Claude Code only.** The Codex provider cannot bound its shell; `--exec` with it exits 2.
- **Not verified in a full paid run.** The arguments and the settings are tested against a stub binary; whether Claude Code 2.1.x prompts, refuses or runs a compound command such as `cd <dir> && bun -e '...'` is unverified.

Why this and not that: [ADR 0077](adr/0077-bounded-local-execution-is-an-experimental-local-only-flag-with-a-repro-unit.md).
