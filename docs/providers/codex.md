# Codex adapter

`WACHIMAN_PROVIDER=codex`. Implemented in `src/providers/codex.ts`. It starts a `codex exec` session
per batch, so the review can be done by an OpenAI model such as GPT Sol. Default model:
`gpt-6.1-sol`. Decision record: [providers](../features/providers.md).

> **CLI only. Not available in the reusable workflow.** The reusable workflow installs Claude
> Code or OpenCode (selected by `provider`), never Codex, and passes neither Codex nor an
> `OPENAI_API_KEY`. The `provider` input is passed through to the engine,
> but with no `codex` binary and no `OPENAI_API_KEY` in the job, setting it to `codex` can only
> fail at the engine's preflight check. The only supported way to run this adapter is the command
> line ([cli.md](../cli.md)), from a machine or job you set up yourself.
>
> It also differs from the supported Claude Code adapter in two ways that matter before you use it:
>
> - **Limit:** Codex has **no per-call dollar cap**. The adapter ignores the dollar cap the engine
>   passes and prices each call afterwards from token counts. It bounds calls by time and by an
>   observed command cap. See [Models and cost](#models-and-cost) and [costs.md](../costs.md).
> - **Isolation:** the model reads through shell commands inside Codex's sandbox, and it can run
>   code from the reviewed branch there. The sandbox has been checked on macOS and on Linux with
>   `codex-cli 0.174.0`. See [What is not covered](#what-is-not-covered) and
>   [SECURITY.md](../../SECURITY.md).

**Status:** the engine side is built and was verified end to end in a dry run (below). Adding it to
the reusable workflow needs a Codex install step, an `OPENAI_API_KEY` secret and the Linux and
API-key checks listed under "What is not covered"; none of that exists yet.

Requirements: the `codex` binary on the `PATH`, and `OPENAI_API_KEY` in the environment. A dry run
(`WACHIMAN_DRY_RUN=1`) does not require the key and uses the machine's own Codex login
(`$CODEX_HOME`, else `~/.codex`). A dry run is not free: it skips posting to GitHub but still calls
Codex, so it spends whatever that login is billed for. `preflight()` fails before any call is paid for if the binary does
not answer `--version`, the key is unset outside a dry run, or the model has no known price in
API-key mode. In local subscription mode an unlisted model warns once and reports an unknown cost
(`costUsd: 0, costKnown: false`; the engine counts it at the per-call cap like any unknown cost)
instead of failing.

## Why it is hardened differently from Claude Code

Claude Code can be given only read tools (`Read`, `Glob`, `Grep`). Codex cannot: its model reads by
running shell commands (`cat`, `rg`, `nl`) inside Codex's sandbox. So this adapter relies on the
sandbox and on isolation, and each measure below exists because a test showed the default was not
enough.

| Measure | How | What it stops | Verified |
| --- | --- | --- | --- |
| Read-only sandbox | `--sandbox read-only`, `approval_policy="never"` | Writes; network access from the model's commands | `curl https://example.com` failed with "Could not resolve host" |
| Start outside the head | `--cd` an empty scratch directory; the prompt names the head's absolute path | Project config (`.codex/config.toml`), project skills (`.agents/skills/`) and `AGENTS.md` loading from the reviewed branch | A skill planted in the head was loaded and obeyed when the session started inside the head, and was not loaded from the scratch directory |
| Fresh homes | `HOME` and `CODEX_HOME` point at new scratch directories (not in a dry run) | The runner's or a developer's global `AGENTS.md`, user skills and config | With the real `CODEX_HOME`, the developer's global instructions loaded; `--ignore-user-config` does not stop that |
| No inherited environment in the shell | `shell_environment_policy.inherit="none"` **and** `--disable shell_snapshot --disable unified_exec` | The key or a token reaching `env` in the model's shell | With `inherit="none"` alone, a planted variable still reached the shell; with the two features disabled it did not |
| Allowlisted process environment | `PATH`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`, `GITHUB_ACTIONS`, the adapter's `HOME`/`CODEX_HOME`, and the key as `CODEX_API_KEY` | `GH_TOKEN`, `OPENAI_BASE_URL`, proxies, `NODE_OPTIONS` | Unit test |
| Features off | `-c agents.enabled=false` plus `--disable` for apps, browser use (three), computer use, daemon auto-start and updates, hooks, image generation, in-app browser, MCP connection sharing, multi-agent, plugin sharing, plugins, remote plugins, skill dependency install, shell snapshot, system proxy fallback, unified exec and unified exec tty | Network paths, other agents, daemons and code the branch controls | Each flag accepted by Codex `0.174.0` with `--strict-config`; each feature's effect not tested one by one |
| No web search | `web_search="disabled"` | Network | Flag passed |
| Rules and session isolation | `--ignore-rules`, `--ignore-user-config`, [scratch sessions](#when-the-command-cap-stops-a-call) or `--ephemeral` | Execpolicy files and transcripts left in a developer profile | Stub tests and a synthetic scratch run |
| Time limit and command cap | `WACHIMAN_CALL_TIMEOUT_S` (default 900 s) per call, then `SIGKILL`, reported as `timeout`. `WACHIMAN_MAX_TURNS` (default 40) caps observed `command_execution` items: the adapter watches JSONL stdout incrementally and kills the child at command `maxTurns + 1`, then [asks for the answer](#when-the-command-cap-stops-a-call) when possible | A call that never ends, or one repeating commands past its turn budget; the command cap is a proxy for turns, not a dollar cap | Stub/unit tests for the command cap; opt-in Linux sandbox test for read-only isolation (not the command cap) |
| Key in output | `leaksSecret` through `containsSecretValue`: the exact key or sign-in strings of 20+ characters and their obfuscated forms (reversed, base64/base64url, hex, percent/escaped, split/alphanumeric), or any `sk-…` shape anywhere in the answer | Posting the key | Unit test |

### Review instructions

The prompt carries the base commit's `CLAUDE.md`, `AGENTS.md` and focus file (see
[pipeline](../pipeline.md)). Codex does not auto-load the head's `AGENTS.md`: the session
starts in an empty scratch directory (row "Start outside the head" above), so the only copies the
model meets are the ones it opens on purpose, and the prompt calls those content under review. The
adapter needs no flag for this. The `--cd` check above covered a skill; a planted `AGENTS.md` was
not tested separately. The Claude Code adapter now follows the same design (empty scratch working
directory, the head as a readable directory, the prompt naming its absolute path), through the
shared `locatePrompt` in `src/providers/locate.ts`; Codex was not run for that change.

### What is not covered

- **The key is readable inside the sandbox.** The read-only sandbox lets commands read any file the
  user can, and on Linux that includes `/proc/<pid>/environ` of the Codex process, which holds
  `CODEX_API_KEY`. The network is closed, so the remaining way out is the answer itself:
  `leaksSecret` stops the literal key, common obfuscated forms (reversed, base64/base64url, hex,
  percent-encoded, split), and key-shaped strings, though a novel encoding (e.g. a custom cipher)
  could still pass. The trust
  assumption of the consumer's caller file (only trusted people push) still carries this, as it
  does for the Claude Code adapter.
- **The model can run the branch's code.** Nothing but the prompt stops it from running a test or a
  script in the head. The sandbox keeps that run without network and without writes. The prompt
  tells it to only read.
- **Codex's Linux sandbox was verified on a Linux host with `codex-cli 0.174.0`, not yet on GitHub
  runners.** The opt-in test (`WACHI_CODEX_LINUX_SANDBOX=1 bun test test/codex-sandbox-linux.test.ts`)
  drives the real binary against a local loopback mock (fake key, no external network) and proves
  writes to the scratch work directory and head are blocked, TCP connections from the model's shell
  are blocked (a loopback listener reachable by a control outside the sandbox is unreachable from
  inside it; external outbound traffic is not separately exercised by this harness), a planted
  environment sentinel and the API key do not reach the model's shell (with `unified_exec_tty`
  disabled), and the head's planted `AGENTS.md` and `.agents/skills/` are not auto-loaded while a
  control started inside the head does load them. The workflow follow-up must still repeat the
  network and environment checks on `ubuntu-latest` before the provider is offered to consumers.
- **`CODEX_API_KEY` authentication is not verified yet.** Locally the CLI was logged in with a
  ChatGPT account. The first CI run with an API key is the check. The local mode above never uses
  it: it lends the CLI's own sign-in.

## In local mode

`wachiman local` can run on your signed-in `codex` instead of `claude`. It was behind an experimental
switch (`WACHIMAN_EXP_LOCAL_CODEX=1`) until v2.0.0; since then `WACHIMAN_PROVIDER=codex` is enough, and a script that still
sets the switch keeps working
([its decisions](../features/local-codex.md#decisions)).
It exists to compare the two providers on the same changes.

```sh
codex login            # once, with your ChatGPT account (or an API key, through codex itself)
WACHIMAN_PROVIDER=codex \
WACHIMAN_MODEL=gpt-6.2-sol WACHIMAN_EFFORT=high \
wachiman local
```

`gpt-6.2-sol` is not in the price table; `WACHIMAN_EFFORT=max` is clamped to `xhigh` on Sol/Codex
models and kept on Astra models (`gpt-6*-astra`), while an unknown model receives the effort
unchanged. The local default effort is `auto` (resolved from the diff); a plain Codex run defaults
to `high`. An unlisted model warns once and the adapter returns `costUsd: 0` with `costKnown: false`
instead of failing preflight (the engine counts an unknown-cost call at its per-call cap); set
`WACHIMAN_PRICE_PER_MTOK` to price it.

What changes from the GitHub mode, and how it compares with
[Claude Code's local mode](claude-code.md#in-local-mode-auth-subscription):

| | Claude Code, local | Codex, local |
| --- | --- | --- |
| Who pays | Your signed-in `claude` | Your signed-in `codex`: only `$CODEX_HOME/auth.json` (else `~/.codex/auth.json`) is copied into each call's fresh `CODEX_HOME`. If Codex refreshes the token during the call, the new file is written back, unless another `codex` changed it meanwhile or the copy is not whole JSON. Parallel local calls serialize lend/write-back through an in-process lock per canonical sign-in home and never overwrite a newer sign-in, though they still share one refresh token: if it expires mid-run, some calls may fail with an auth error, so run `codex` once before a long run |
| A key in the environment | `ANTHROPIC_API_KEY` set: refused | `OPENAI_API_KEY` or `CODEX_API_KEY` set: not passed, and a note says so |
| Your customisations | Neutralised by flags; `isolated` profiles hold only a sign-in | Never loaded: the fresh home holds only `auth.json`, so your global `AGENTS.md`, hooks, plugins, memories and `config.toml` stay out |
| Transcript kept | No (`--no-session-persistence`) | Only during an eligible call in its scratch home. Other calls use `--ephemeral`. Local history is off |
| Telemetry | `DISABLE_TELEMETRY` and related variables | `analytics.enabled=false`, `feedback.enabled=false`, `otel.exporter="none"`, `otel.log_user_prompt=false`, `check_for_update_on_startup=false` (checked against Codex 0.174.0 with `--strict-config`) |
| Spend cap per call | `--max-budget-usd` (soft) | **None.** Codex has no USD cap; a call is bounded by `WACHIMAN_CALL_TIMEOUT_S` and the observed command cap (`WACHIMAN_MAX_TURNS`) |
| Leak check | The key and the Anthropic key shape | `containsSecretValue` over the exact key and every string of 20 characters or more in each `auth.json` lent or written back (exact, reversed, base64/base64url, hex, percent/escaped, split/alphanumeric forms), plus the `sk-…` shape: the sandbox can read that file, and a ChatGPT token is not key-shaped. A novel encoding (e.g. a custom cipher) could pass |
| Profiles | `--profile` | Refused: a profile is a Claude Code account |
| `--verify` | The default verifier model | Defaults to `gpt-6.1-sol` (inheriting `WACHIMAN_MODEL` on same-provider runs, and the `.wachiman.yml` model when one is set); refuses non-Codex verifier models |

The verifier runs through the same adapter, so every call of the run is
Codex. The cost lines are Codex's token counts priced from the table below (or
`WACHIMAN_PRICE_PER_MTOK`); on a ChatGPT sign-in they are an API-equivalent estimate, not a bill.
Your code goes to OpenAI through your Codex account; stderr says
`provider: codex, signed in through <path>/auth.json` before any call. A `.wachiman.yml` model that
is not a Codex model (Claude, Gemini, OpenCode-prefixed) is skipped with a warning; the Codex
default (`gpt-6.1-sol`) stays. Explicit verifier and role models accept custom proxy ids but reject
Claude/Gemini/OpenCode-prefixed models and `#variant` slugs. `wachiman doctor` probes sign-in with
`codex login status` in a scratch directory using your `CODEX_HOME`; Doctor does not read
`auth.json` itself, and what the CLI contacts is not verified. Doctor also requires the lendable
`auth.json` to exist so it matches local preflight. Codex's own traffic with these switches off has
not been checked with a packet capture.

## Reconnects

Codex can emit an `error` while it retries a disconnected stream. If the turn then completes
and Codex exits successfully with a valid answer, Wachiman keeps the answer. The latest `error` or
`turn.failed` supplies the failure reason until a `turn.completed` clears it. Starting another
turn does not clear it. A nonzero exit still fails the call. Usage includes every reported turn.

We tested Codex CLI 0.174.0 against a local Responses API stub that cut the first stream and
answered the second request. The adapter returned the structured answer and counted the
stub's 100 input and 10 output tokens. No paid model ran.

## When the command cap stops a call

For a structured call with a command cap and more than 20 seconds available, Codex saves the
thread in the call's temporary `CODEX_HOME`. Other calls and dry runs using an external home
keep `--ephemeral`. The adapter returns a lent sign-in once after the final run and removes the
scratch directory in `finally`, including after a child kill, timeout or handled interrupt.
A forced kill of Wachiman itself (`SIGKILL`) cannot run cleanup.

At the command cap the adapter kills the child and runs `codex exec resume` with the exact
thread ID, the same read-only sandbox and output schema, and the shell tool disabled. It stops
on any observed command. Each attempt needs more than 20 seconds left on the original clock.
A completed reply that misses the schema gets one correction. Only a valid answer replaces
the original `turns` result. SIGINT, SIGTERM and SIGHUP (a closed terminal) cancel every saved
call. When nothing else in Wachiman handles the signal, as in CI, the adapter removes the scratch
directories and lets the signal end the process, so a cancelled job starts no more calls.
`wachiman local` handles Ctrl-C itself.

With Codex 0.174.0 and GPT-6 Luna on low effort, a synthetic run read a random UUID and was
killed as a second command started. The resumed turn returned the UUID without another command.
Both runs used the same scratch home, which was gone after the adapter returned. In a separate
capture the resumed event reported 16,715 input tokens, including 8,243 saved from the first run
and 8,472 from the resume. The adapter uses the latest cumulative report once. The kill can
precede a usage update, so even a recovered answer keeps `costKnown: false`.

## Models and cost

Codex reports tokens, not dollars, and the engine's budgets are in dollars. The adapter prices
each call from its `turn.completed` usage: uncached input, cached input and output, each at its own
price per million tokens. Reasoning tokens are counted inside output.

**There is no dollar cap on a Codex call.** The engine passes every provider a cap
(`WACHIMAN_BATCH_BUDGET_USD`, or what is left of `WACHIMAN_BUDGET_USD`), and this adapter does
not use it. Three things limit spend: the time limit on each call (15 minutes by default, then
`SIGKILL`), the observed command cap (`WACHIMAN_MAX_TURNS`, default 40: the adapter watches JSONL
stdout incrementally, dedupes `item.started`/`item.completed` by `item.id`, and kills `codex exec`
at the `maxTurns + 1`-th unique `command_execution`, [attempting recovery](#when-the-command-cap-stops-a-call) and otherwise reporting `terminalReason: "turns"`,
`errorText: "command limit reached (<maxTurns>)"`, `isError: true`, `costKnown: false` while keeping
completed-turn usage), and the engine's running total, which stops new calls once the total budget
is used. The command cap is a command-count proxy for turns, not a USD cap; since one Codex turn can
run several commands, raise `WACHIMAN_MAX_TURNS` if a legitimate batch is cut off. A single call can
cost more than the per-batch figure. Only completed turns are counted, so a call killed by the time
limit or command cap can have spent more than it reports. The footer's cost is an estimate from the
table below, not an invoice. See [costs.md](../costs.md).

| Model | Input | Cached input | Output | Source |
| --- | --- | --- | --- | --- |
| `gpt-6.1-sol` | $2 | $0.10 | $10 | Published list price, October 2026 |
| `gpt-6-sol` | $2 | $0.10 | $10 | Same list price |

Only models with verified published list prices are in the table; other Sol, Codex and Astra ids
are unlisted and priced only through `WACHIMAN_PRICE_PER_MTOK` (or reported as unknown cost on a
local subscription). Check OpenAI's pricing page before relying on a budget.

In API-key mode, any model not in this table needs
`WACHIMAN_PRICE_PER_MTOK="input,cached_input,output"` and fails `preflight()` without it. In local
subscription mode an unlisted model warns once and returns `costUsd: 0, costKnown: false` instead
of failing (the engine counts an unknown-cost call at its per-call cap), so it is never assigned an
invented table price.

The model ID is pinned, not "the latest Sol": a review that silently changes model breaks the
precision comparisons in `docs/precision.md`. A ChatGPT login does not serve every model to Codex:
with Codex 0.153.4 and a ChatGPT account, `gpt-6.1-sol` and `gpt-6-sol` were refused ("not supported
when using Codex with a ChatGPT account"), and `gpt-5.6-sol` worked. An API key is expected to
serve them; this is part of the CI check above.

`WACHIMAN_EFFORT` sets `model_reasoning_effort`. It is new in v1.4.0 and not in v1.3.0;
from v1.4.0, the setting works for both providers,
defaults to `high` outside `wachiman local` and `auto` (resolved from the diff) locally, and is
always passed, so the model's own default no longer applies. It accepts `low`, `medium`, `high`,
`xhigh` or `max`, and any other value stops the run at startup. `max` is clamped to `xhigh` for
Sol and Codex models (which reject it), kept for Astra models (`gpt-6*-astra`), and passed through
for an unknown model; choose a value the model accepts when it is outside those families.
`WACHIMAN_REASONING_EFFORT`, the old name, was removed in v2.0.0 and is ignored with a notice.

## Verified run

A dry run of the whole engine on a pull request in a consumer repository (6 files, 264 changed
lines). `<owner>/<repo>` and `<pr>` stand for that repository and pull request:

```sh
WACHIMAN_DRY_RUN=1 WACHIMAN_PROVIDER=codex WACHIMAN_MODEL=gpt-5.6-sol \
WACHIMAN_PRICE_PER_MTOK="2,0.1,10" WACHIMAN_OPERATOR=<login> \
GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=<owner>/<repo> \
bun --no-env-file --config=bunfig.toml src/cli.ts review <pr> --repo-dir <checkout of the head>
```

| Turns | Duration | Cost | Findings |
| --- | --- | --- | --- |
| 7 | 61 s | $0.15 | 1 (`🟠🧪 Fix · tests`), citing the spec line it rests on |

The structured answer matched the schema, the two-axis label rendered, and the footer read
"GPT-5.6 Sol via Codex 0.153.4".
