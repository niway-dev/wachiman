# Claude Code on a subscription: the probes behind local review (2026-11-03 and 2026-11-04)

The measurements that shaped how `wachiman local` runs Claude Code on the developer's own
subscription. They were recorded in the local review design spec, which was folded into
[local review](../features/local-review.md) and deleted; the text below is that spec's, unchanged
except for indentation. The spec is readable in git at
[901bc6dd](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-11-03-local-review-design.md).

Labels the spec used: **D10** is the set of environment switches local mode sets on the Claude
Code child (they turn off telemetry, error reporting and non-essential traffic), **D17** is passing
`USER` to the child, and **level (c)** is the validation step that compares a subscription review
with the CI review of the same pull request. Open question 4 was laptop isolation: what a populated profile loads into the child.
The decisions these probes support are in [local review](../features/local-review.md) and
[providers](../features/providers.md).

## Profile facts (2026-11-04)

- Facts from the 2026-11-04 probes (Haiku, a few calls): an empty `CLAUDE_CONFIG_DIR` or `HOME`
answers "Not logged in", so the isolated profile must be signed in once, not created per run;
`--tools Read` left only `Read` callable even without `--strict-mcp-config` (the child's own
report, not a test); the signed-in isolated profile answered a `-p` call; an interactive
session in a fresh profile downloaded the official plugin marketplace's catalogue unasked
(`plugins/marketplaces/claude-plugins-official`, nothing enabled), so local runs also set
`CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`, and `--setup-profile` sets it too;
launched from a directory whose `CLAUDE.md` imports outside files, the interactive login asks
whether to allow those imports, which `--setup-profile` avoids by starting in an empty
directory.
- **Populated-profile harness, run 2026-11-04** (Haiku, five calls, about $0.005). Sentinels
planted in a signed-in profile: a root `CLAUDE.md` with a codeword, a user skill, a custom
agent, a custom command, `SessionStart` and `UserPromptSubmit` hooks that touch a file, and a
user-scope stdio MCP server that touches a file when spawned. Evidence: the `system`/`init`
event of `--output-format stream-json --verbose` and the files.

| Sentinel | Wachiman's flags | + `--safe-mode` | Control (no hardening) |
| --- | --- | --- | --- |
| `CLAUDE.md` codeword | not loaded | not loaded | loaded |
| Skill, command, agent | absent from init | absent | present |
| Both hooks | did not run | did not run | ran |
| User MCP server | not spawned, `mcp_servers` empty | same | spawned |
| Account claude.ai connectors | absent, no `mcp__` tool | absent | 6 connected, their tools listed |

With Wachiman's flags the child's tools were exactly `Read`, `Glob`, `Grep`. `--safe-mode`
added nothing measurable (it only dropped a built-in agent), so it is not adopted. Plugins
were not tested (the harness did not risk the profile's plugin store). Consequence: the
`default` profile's notice names only what is untested (installed plugins) and the Claude
Code version tested; the `isolated` profile stays as the stronger option, not the only safe
one.
- Still open: a plugin sentinel, and re-running the harness on each new Claude Code version the
guide names. Docker is rejected for the first slice: no keychain
inside it, so it would need a long-lived token passed by environment.

## The subscription probe (2026-11-03)

Seven calls of `claude -p --model haiku` on Claude Code 2.1.318, macOS, signed in with the owner's
subscription, no `ANTHROPIC_API_KEY`, from an empty working directory whose parent held a
`CLAUDE.md` with a codeword. Each call had `--restricted --strict-mcp-config --tools Read
--no-session-persistence --output-format json`, a child environment built with `env -i`, and D10's
variables. Total: about $0.002 API-equivalent, from the plan.

| Run | Result |
| --- | --- |
| `env -i` with `PATH`, `HOME`, `TERM`, `CLAUDE_CONFIG_DIR` | `"Not logged in · Please run /login"`, `is_error: true`, cost 0 |
| … plus `USER` | Signs in; `total_cost_usd` 0.00048 (D17) |
| `--restricted`, asked for the codeword | `NONE`: the parent `CLAUDE.md` was not loaded |
| … plus `--safe-mode` | `NONE`, signed in |
| Control without `--restricted` | `PELICAN`: the parent `CLAUDE.md` loads without it |
| `--max-budget-usd 0.000001` | `subtype: error_max_budget_usd`, `total_cost_usd` 0.00011: enforced after the first call, which overshoots |
| After all runs | No transcript under `projects/`; Claude Code created an empty `memory/` directory there |

**Network, 2026-11-04** (Haiku, four calls; a logging `HTTPS_PROXY` that Claude Code honoured;
not cross-checked with `lsof`, so traffic that ignores the proxy would be invisible):

| Run | Hosts contacted |
| --- | --- |
| No switches | `api.anthropic.com:443` ×10, `http-intake.logs.us5.datadoghq.com:443` ×1 |
| D10's switches | `api.anthropic.com:443` ×2 |
| D10's switches, repeated | `api.anthropic.com:443` ×2 |
| D10's switches, with a `Read` tool call | `api.anthropic.com:443` ×2 |

The switches removed the Datadog log intake and nothing else was contacted. Statsig and Sentry
never appeared, so the probe says nothing about them. Without `--no-session-persistence` each
`-p` run writes the session to `projects/` in the profile, which is why D10 adds the flag.

What this does not show: hooks, plugins, MCP servers and the account's claude.ai connectors in a
populated home (open question 4), the shape of a quota stop, Linux (where the sign-in is not in a
keychain), and the network traffic.

**A whole review on the subscription, 2026-11-04** (an early, partial level c through today's
GitHub source, not the local connector). Engine `origin/main` in dry run with a throwaway patch
(`USER` and D10's variables in the allowlist, `--no-session-persistence`, and the previous-review
marker ignored, because the dry run has no supported way to force a full review), signed in with
the isolated profile, no API key. Target: kaipu-record #386 at its only commit `8c32901` (6 files,
195 lines), whose posted CI review was a full first review.

| | Posted (CI, API key, 2026-10-27 engine) | Subscription run |
| --- | --- | --- |
| Model | Sonnet 5.5, effort not recorded | Sonnet 5.5, effort `high` |
| Calls, turns, time | 1, 3, not recorded | 1, 11, 34 s |
| Cost reported | $0.04 | $0.18 (`total_cost_usd`, API-equivalent) |
| Findings | 3 × consider (bug, tests, cleanup) | 2 × consider: the same bug and the same test finding; the cleanup finding missed |

Coverage 6 of 6, no errors, no `projects/` transcript. The [kill condition](2026-12-11-review-core-record.md#local-and-posted-reviews-of-the-same-commits-the-kill-condition-and-level-c) cannot be judged:
neither review has a finding above `consider`. One pull request and two engine versions make this
a smoke test, not a comparison; level c proper still runs once the local connector exists.

