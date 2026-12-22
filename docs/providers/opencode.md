# OpenCode adapter (OpenCode Go)

`WACHIMAN_PROVIDER=opencode`. Implemented in `src/providers/opencode.ts`. It runs the OpenCode CLI
(`opencode`) once per batch, so a model on your OpenCode Go subscription reads the change. Default
model: `opencode-go/deepseek-v4.1-flash`; default verifier: `opencode-go/deepseek-v4.1-flash`.
Decision record: [providers](../features/providers.md).

> **`wachiman local` and `wachiman ask` only.** By default the adapter runs on your signed-in
> `opencode` (an OpenCode Go subscription, `auth: "subscription"`). An explicit local opt-in
> `WACHIMAN_OPENCODE_AUTH=api-key` runs it on `OPENCODE_API_KEY` (pay-as-you-go OpenCode Console
> credits) with fresh per-call scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`, so the local OAuth
> `opencode.db` is unreachable. An ambient `OPENCODE_API_KEY` never activates this mode; without
> `WACHIMAN_OPENCODE_AUTH=api-key` the adapter stays on the subscription and prints a note that the
> key is not used. There is still no CI route: `getProvider("opencode")` outside a local run stops
> with a usage error, and the reusable workflow installs neither `opencode` nor a key. It is named
> for the CLI, not for one billing plan.

> **Verified against opencode v2.6.6 on Linux (subscription mode).** `opencode auth list --standalone --format json`,
> `opencode models --standalone`, `opencode run --standalone --archived --format json`, the stdin
> prompt transport, the `step_start`/`text`/`tool_use`/`step_finish`/`error` NDJSON stream,
> per-step text extraction for `outputSchema`, `#variant` model slugs, token and API-equivalent cost
> accounting, the version in `modelLabel`, and end-to-end `wachiman local` and `wachiman ask`
> reviews were exercised on a signed-in `opencode` session. `WACHIMAN_OPENCODE_AUTH=api-key` keeps
> the same call, parsing and hardening path, but has not yet been smoke-tested against a live
> Console API key; its `opencode models --standalone` model prefixes and pricing-table coverage
> should be confirmed with a real key before treating it as stable. Set `WACHIMAN_PRICE_PER_MTOK`
> for a Console model not in the table below.

Requirements: the `opencode` binary on the `PATH`; in subscription mode a signed-in session
(`opencode auth login`) and an active OpenCode Go subscription; in `api-key` mode a non-empty
`OPENCODE_API_KEY`. `preflight()` stops the run before any call if the model has no known price or
`opencode --version` does not answer. In subscription mode it also runs
`opencode auth list --standalone --format json` (fails or lists no signed-in
`opencode`/`opencode-go` connection) and `opencode models --standalone` (fails or, for an
`opencode-go/` model, lists no `opencode-go/` models). In `api-key` mode it skips `opencode auth
list` and still runs `opencode models --standalone` without enforcing an `opencode-go/` prefix. It
warns, and goes on, when `opencode models --standalone` does not list the exact slug the run will
ask for.

## How a call runs

```
opencode run --standalone --archived --format json --agent wachiman-reviewer -m <model>
```

- The prompt goes through stdin, never a positional argument, so a large diff never exceeds argv.
  Stdout is NDJSON: `step_start`, `text`, `tool_use`, `step_finish` (with `reason` and `tokens`),
  and `error`. Only exit 0 with no error events and at least one `step_finish` is a success. A
  stream that ends before a `step_finish` is an error with an unknown cost.
- `--standalone` runs a private server instead of the background service, which would ignore the
  environment and config overrides. `--archived` keeps the session out of session lists.
- The CLI has no `--json-schema` flag in v2.6.6. When `outputSchema` is set, the JSON Schema
  contract is appended to the prompt and the agent's system line asks for only a JSON object. The
  answer is read only from a completed final step: the adapter resets the step-local text on each
  `step_start` and admits structured output only when the last step finished (`step_finish`) with a
  reason other than `tool-calls` or `error`. Candidates come only from the final step's text
  (`finalStepText`, falling back to `lastTextEvent`; never `allText` or earlier steps). For each
  source, `extractJsonCandidates` tries the whole trimmed text, then the outermost line-anchored
  fence, then inner fenced blocks and balanced `{ ... }` objects ranked together by descending end
  position (so a later bare JSON object wins over an earlier fenced example). Each parsed candidate
  is validated locally against `outputSchema` (`matchesSchema`), and only the first candidate that
  matches is accepted; an intermediate step's JSON followed by an empty, tool-only or unfinished
  final step is rejected (and counts toward `hitMaxTurns`). A schema that was asked for and not
  answered by a matching value is an error with `providerError: "other"`: its diagnostic quotes model
  output and never feeds provider error classification or transient retries.
- A non-zero exit with empty stdout and non-empty stderr is reported as a `ProviderResult` error
  carrying the stderr text and its `providerError` class (`auth`, `rate_limit`, `billing` or
  `other`), instead of throwing, so CLI auth and rate-limit failures are classified. Native OpenCode
  `error` events keep their structured error types, mapped directly before text matching:
  `provider.rate-limit` -> `rate_limit`, `provider.quota` -> `billing`, `provider.auth` -> `auth`.
- `WACHIMAN_MAX_TURNS` becomes the session agent's `steps` cap
  (`agents.wachiman-reviewer.steps`). Turns are the finished `step_finish` events, else the tool
  uses (at least 1).

## Why it is hardened differently

Like Antigravity, `opencode` reads through its own file tools; the session config denies everything
else and the adapter pins what stays reachable.

| Measure | How | What it stops |
| --- | --- | --- |
| Standalone mode | `--standalone --archived --format json --agent wachiman-reviewer` | A background service that would ignore environment and config overrides; session clutter |
| Empty scratch config & isolated DB | `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` point at fresh scratch directories; in `subscription` mode, `XDG_DATA_HOME/opencode/opencode.db` (`0o600`) is seeded read-only per call with a transactional copy of schema migrations and only the sign-in credential tables (never session history or `env_secret`). If seeding fails, one warning is logged and the call falls back to the shared user `XDG_DATA_HOME` while `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` stay isolated. `api-key` mode uses an empty scratch `XDG_DATA_HOME` so it never reads the OAuth database. `OPENCODE_DISABLE_FILEWATCHER=1` disables inotify watchers | User config, plugins, SQLite lock contention (`SQLITE_BUSY`), cross-process `serve --service` doorbell hijacking, session bloat in `~/.local/share/opencode/opencode.db`, and in `api-key` mode reaching the OAuth database |
| No project loading | `OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_CONFIG_PROJECT_DISABLE`, `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` and `OPENCODE_DISABLE_AUTOUPDATE` set to `1` | Project config, skills, `AGENTS.md`, Claude Code rules and auto-updates |
| Session config | Strict JSON `OPENCODE_CONFIG_CONTENT` denies everything by default, allows `read`/`glob`/`grep`, denies `/proc/*` after the read allow, and allows `external_directory` only for the head and the extra readable directories with a trailing `/*` (`${dir}/*`), plus each directory's real path when it differs (symlinks such as macOS `/tmp` -> `/private/tmp`) | Shell, writes, MCP tools, the network and similarly named sibling directories |
| Escaping symlinks | `findEscapingSymlinks` walks the readable directories without following symlinks and refuses the call before spawning `opencode` if any symlink resolves outside the readable directories and their real paths; dangling links are resolved through their nearest existing ancestor | Reading files outside the reviewed head through a planted symlink (OpenCode authorizes lexical paths before following symlinks) |
| Wildcard paths | Every normalized readable directory is checked for `*` and `?` and refused before the call | OpenCode permission rules treat `*` and `?` as wildcards across separators, so such a directory name would widen `external_directory` |
| Start outside the head | The working directory is a fresh empty scratch directory; the prompt names the head's absolute path | Project config, skills and `AGENTS.md` loading from the reviewed branch |
| Allowlisted environment | `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`, `GITHUB_ACTIONS`, the `XDG_*` data/state/cache/runtime directories, `DBUS_SESSION_BUS_ADDRESS`, `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`, and the Windows basics on Windows; `api-key` mode additionally forwards `OPENCODE_API_KEY` and overrides `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` with scratch directories | `OPENCODE_API_KEY` outside `api-key` mode, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `GH_TOKEN`, `SSH_AUTH_SOCK`, proxies, `NODE_OPTIONS` |
| No web fetch | A request for `webfetch` is refused before the call, as in Codex | Network |
| Key in output | `leaksSecret`: the exact `OPENCODE_API_KEY` value (and its obfuscated forms) in both modes | Posting a key |
| Time limit | `WACHIMAN_CALL_TIMEOUT_S` per call, then `SIGKILL` | A call that never ends; there is no dollar cap |

In subscription mode (`WACHIMAN_OPENCODE_AUTH` unset or `subscription`), if `OPENCODE_API_KEY` is
set in the environment, `wachiman local` prints a note that it is not used. In `api-key` mode
(`WACHIMAN_OPENCODE_AUTH=api-key`), the key is forwarded with the isolated data/state/cache homes and
preflight fails if it is empty; `auth` is reported as `"api-key"`, so spend records label the
calls billed to the API key instead of a subscription estimate (the amount is still the token-price
estimate below).

## Models, variants, effort and cost

In subscription mode a bare model name is qualified with the OpenCode Go prefix:
`deepseek-v4.1-flash` becomes `opencode-go/deepseek-v4.1-flash`, while an explicit
`<provider>/<model>` is kept as written. In `api-key` mode the slug is kept as written (no
`opencode-go/` prefix is added); use the full model id from `opencode models --standalone`.

For models the adapter knows, the effort is appended as a `#variant` suffix and clamped to the
variants the model accepts, so an unsupported variant never fails with `provider.no-route`. A slug
that already carries a `#variant` is passed untouched, and a model the adapter does not know is
passed without a suffix.

| Model | Accepted `#variant` values | Example for `high` / `medium` |
| --- | --- | --- |
| `opencode-go/deepseek-v4.1-flash` | `low`, `high`, `max` | `#high` / `#low` |
| `opencode-go/deepseek-v4.1-flash-fast` | `low`, `high`, `max` | `#high` / `#low` |
| `opencode-go/deepseek-v4-pro` | `high`, `max` | `#high` / `#high` |
| `opencode-go/gemini-4-argon` | `low`, `medium`, `high` | `#high` / `#medium` |
| `opencode-go/glm-5.3`, `opencode-go/glm-5.3-fast`, `opencode-go/glm-5.3-flash` | `low`, `high`, `max` | `#high` / `#low` |
| `opencode-go/grok-4.7` | `low`, `medium`, `high`, `xhigh` | `#high` / `#medium` |
| `opencode-go/kimi-k3.1-pro`, `opencode-go/kimi-k3.1-pro-fast` | `low`, `high`, `max` | `#high` / `#low` |
| `opencode-go/qwen3.8-max`, `opencode-go/qwen3.8-flash` | `low`, `medium`, `xhigh` | `#medium` / `#medium` |
| `opencode-go/muse-ember-1.1`, `opencode-go/claude-haiku-5-5`, `opencode-go/beam-contributor` | `low`, `medium`, `high`, `xhigh`, `max` | `#high` / `#medium` |
| Any other model | none | no suffix |

`medium` clamps to `low` on `deepseek-v4.1-flash` (and `deepseek-v4.1-flash-fast`), because that
model accepts no `medium` variant. `low` clamps to `high` on `deepseek-v4-pro`.

The effort defaults to `auto` in `wachiman local` (just like Antigravity): small and medium diffs run at `low` (since `medium` clamps to `low` on `deepseek-v4.1-flash`), while large (>250 production lines) or sensitive-boundary diffs escalate to `high`, and the verifier stays one step lower (`medium` -> `low`). When `WACHIMAN_VERIFIER_MODEL` is unset, it defaults to the selected `WACHIMAN_MODEL` (for example `deepseek-v4.1-flash-fast` uses a `flash-fast` verifier). The default per-call timeout (`WACHIMAN_CALL_TIMEOUT_S`) is `1800` seconds for OpenCode.

Tokens are priced after the call from the table in `src/providers/opencode.ts` (USD per million
tokens: input, cached input, output). `tokens.input` is the uncached input count, `tokens.output`
and `tokens.reasoning` are combined as billable output, `cache.read` is priced as cached input and
`cache.write` at its own rate, summed across `step_finish` events.

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| `opencode-go/deepseek-v4.1-flash` | 0.12 | 0.0024 | 0.48 |
| `opencode-go/deepseek-v4.1-flash-fast` | 0.60 | 0.012 | 2.40 |
| `opencode-go/deepseek-v4-pro` | 1.74 | 0.174 | 3.48 |
| `opencode-go/gemini-4-argon` | 4.00 | 0.40 | 20.00 |
| `opencode-go/glm-5.3` | 0.56 | 0.056 | 1.76 |
| `opencode-go/glm-5.3-fast` | 2.80 | 0.28 | 8.80 |
| `opencode-go/glm-5.3-flash` | 0.15 | 0.015 | 0.50 |
| `opencode-go/gpt-6-luna` | 0.10 | 0.01 | 0.50 |
| `opencode-go/gpt-5.6-luna` | 0.20 | 0.02 | 1.20 |
| `opencode-go/claude-haiku-5-5` | 0.10 | 0.01 | 0.50 |
| `opencode-go/grok-4.7` | 2.00 | 0.20 | 6.00 |
| `opencode-go/kimi-k3.1-pro` | 2.00 | 0.20 | 10.00 |
| `opencode-go/kimi-k3.1-pro-fast` | 4.00 | 0.40 | 20.00 |
| `opencode-go/qwen3.8-max` | 2.00 | 0.20 | 6.00 |
| `opencode-go/qwen3.8-flash` | 0.15 | 0.015 | 0.47 |
| `opencode-go/muse-ember-1.1` | 0.07 | 0.007 | 0.35 |
| `opencode-go/minimax-m3` | 0.30 | 0.03 | 1.20 |

Another model needs `WACHIMAN_PRICE_PER_MTOK=<input>,<cached>,<output>`, the same override Codex and
Antigravity use. The figure is an estimate of what the API key is charged, computed from token
counts at these configured prices; match them to the current Console price with
`WACHIMAN_PRICE_PER_MTOK`. It is not the final invoice, and a call that timed out or ended without a
`step_finish` with tokens reports an unknown cost. In `api-key` mode `auth` is `"api-key"`, so
`status` and the dashboard count the run in the **billed (API key)** credential category (metered to
the key, not a subscription estimate); local reports say the same amount is estimated.

## What is not covered

- The footer's estimate note still reads "Claude subscription"; the wording is shared across
  subscription providers.
- `--archived` keeps sessions out of session lists, but `opencode` v2.6.6 has no no-persistence flag,
  so archived session metadata is still recorded in `opencode.db` (in subscription mode, or in the
  removed per-call scratch data home in `api-key` mode).
- `opencode` may have more tools than the deny list names. The session config denies everything by
  default, so a new tool is denied until it is explicitly allowed; reads are the only grants.
- There is no CI route yet: no workflow installer and no `OPENCODE_API_KEY` handling in CI.
  `WACHIMAN_OPENCODE_AUTH=api-key` is accepted by local commands (`local`, `ask`, and `memory
  seed`'s local form); the Actions form and other CI entry points refuse it.
- `wachiman doctor` adds its optional `providers` row for registered non-Claude providers (binary
  presence and sign-in status, Codex via `auth.json` existence only, never reading credential
  files), alongside active role/fallback summary. Its OpenCode probe shares the adapter's
  `signedInAuthList` predicate (rejecting `needs_auth` connections) and the 30-second
  `AUTH_PROBE_TIMEOUT_MS` timeout; with `WACHIMAN_OPENCODE_AUTH=api-key` it requires
  `OPENCODE_API_KEY` and runs `opencode models --standalone` with the key forwarded and isolated
  scratch `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` instead of
  `opencode auth list`. The Claude `profile`/`auth` checks still inspect the Claude account even
  when `WACHIMAN_PROVIDER=opencode` is set.
- Web fetch (`--allow-web-fetch`), `--exec` and the split static system prompt are not supported on
  OpenCode. `WACHIMAN_K9_PROVIDERS` and the local role selectors accept OpenCode with `opencode/`
  or `opencode-go/` model slugs, and `#variant` suffixes are accepted only for OpenCode.
- `api-key` mode (`WACHIMAN_OPENCODE_AUTH=api-key`) has not yet been smoke-tested against a real
  OpenCode Console API key; confirm `opencode models --standalone` model prefixes and pricing
  coverage, setting `WACHIMAN_PRICE_PER_MTOK` for any model missing from the table.
