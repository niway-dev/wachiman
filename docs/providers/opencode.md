# OpenCode adapter (OpenCode Go)

`WACHIMAN_PROVIDER=opencode`. Implemented in `src/providers/opencode.ts`. It runs the OpenCode CLI
(`opencode`) once per batch, so a model on your OpenCode Go subscription (or an OpenCode Console API
key) reads the change. Default model: `opencode-go/deepseek-v4.1-flash`; default verifier:
`opencode-go/deepseek-v4.1-flash`. Decision record: [providers](../features/providers.md).

> **`wachiman local`, `wachiman ask` and the reusable workflow.** By default the adapter runs on
> your signed-in `opencode` (an OpenCode Go subscription, `auth: "subscription"`). An explicit local
> opt-in `WACHIMAN_OPENCODE_AUTH=api-key` runs it on `OPENCODE_API_KEY` (pay-as-you-go OpenCode
> Console credits) with fresh per-call scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`, so the local OAuth
> `opencode.db` is unreachable. An ambient `OPENCODE_API_KEY` never activates that local mode;
> without `WACHIMAN_OPENCODE_AUTH=api-key` the adapter stays on the subscription and prints a note
> that the key is not used. In the reusable workflow, `provider: opencode` enables two CI credential
> paths: `OPENCODE_AUTH_JSON` (an OAuth export from `opencode auth export --standalone opencode`,
> `auth: "oauth-token"`, imported per call into scratch storage and winning over the key) and
> `OPENCODE_API_KEY` (`auth: "api-key"`). The CI path has been exercised locally against
> `opencode` v2.6.6, but the workflow and its isolation on an `ubuntu-latest` runner are **not yet
> verified**; see "What is not covered". It is named for the CLI, not for one billing plan.

> **Verified against opencode v2.6.6 on Linux (local mode).** `opencode auth list --standalone --format json`,
> `opencode models --standalone`, `opencode run --standalone --archived --format json`, the stdin
> prompt transport, the `opencode auth import --standalone` JSON format (reading stdin and
> `opencode auth list` reporting the imported connection), the
> `step_start`/`text`/`tool_use`/`step_finish`/`error` NDJSON stream, per-step text extraction for
> `outputSchema`, `#variant` model slugs, token and API-equivalent cost accounting, the version in
> `modelLabel`, and end-to-end `wachiman local` and `wachiman ask` reviews were exercised on a
> signed-in `opencode` session. `WACHIMAN_OPENCODE_AUTH=api-key` keeps the same call, parsing and
> hardening path, but has not yet been smoke-tested against a live Console API key; its
> `opencode models --standalone` model prefixes and pricing-table coverage should be confirmed with
> a real key before treating it as stable. Set `WACHIMAN_PRICE_PER_MTOK` for a Console model not in
> the table below. The CI workflow's `Install OpenCode` step, `OPENCODE_AUTH_JSON` secret import
> into the per-call scratch directory and OpenCode's `/proc` isolation on `ubuntu-latest` have not
> been verified on a hosted runner.

Requirements: the `opencode` binary on the `PATH`; in subscription mode a signed-in session
(`opencode auth login`) and an active OpenCode Go subscription; in local `api-key` mode a non-empty
`OPENCODE_API_KEY`; in CI with `OPENCODE_AUTH_JSON`, a non-empty JSON export from
`opencode auth export --standalone opencode`; in CI with `OPENCODE_API_KEY`, the key. `preflight()`
stops the run before any call if the model has no known price or `opencode --version` does not
answer. In subscription mode it also runs `opencode auth list --standalone --format json` (fails or
lists no signed-in `opencode`/`opencode-go` connection) and `opencode models --standalone` (fails
or, for an `opencode-go/` model, lists no `opencode-go/` models). In `api-key` mode it skips
`opencode auth list` and still runs `opencode models --standalone` without enforcing an
`opencode-go/` prefix. It warns, and goes on, when `opencode models --standalone` does not list the
exact slug the run will ask for.

## CI authentication and the reusable workflow

The reusable workflow accepts `provider: opencode` and installs only the selected provider CLI. It
passes both CI OpenCode secrets when the caller supplies them:

- **`OPENCODE_AUTH_JSON`** (optional secret): export the subscription once with
  `opencode auth export --standalone opencode` and store the JSON as that secret. A non-empty value
  selects `auth: "oauth-token"` (`resolveOpencodeAuth` in `src/providers/opencode.ts`) and **always
  wins over `OPENCODE_API_KEY`**, with zero fallback: with both set, preflight never falls back to
  the key, and the key is excluded from the child environment. The raw JSON is validated as
  non-empty valid JSON and is never placed in child env, argv or error messages. `preflight()`
  imports it with `opencode auth import --standalone` on stdin into a `0o700` scratch
  `XDG_DATA_HOME`, verifies `auth list` and `models`, and removes the scratch directory. Each
  `runOnce()` imports it again into that call's scratch `xdg-data` and removes the scratch
  directory in `finally`. No persistent credential file is written to `$HOME`. Import error text
  goes through `leaksSecret` in preflight and per call; a failed per-call import returns a zero-cost
  error result instead of throwing, classified `auth` for a malformed or rejected export and `other`
  for a transient import failure.
- **`OPENCODE_API_KEY`** (optional secret): with `OPENCODE_AUTH_JSON` unset or empty, selects
  `auth: "api-key"`. The child gets the key and isolated scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`
  directories; preflight checks the key before spawning and still lists models.
- **Missing credentials:** in CI, with neither variable set, `preflight()` stops naming both
  `OPENCODE_AUTH_JSON` and `OPENCODE_API_KEY`. A dry run with neither variable falls back to the
  machine's signed-in `opencode` subscription; an explicit local mode (`WACHIMAN_OPENCODE_AUTH`)
  is never changed by ambient CI credentials.
- **Outgoing guard:** on OpenCode runs, `leaksSecret` checks `OPENCODE_API_KEY` and every long
  string extracted from `OPENCODE_AUTH_JSON` (`opencodeAuthJsonSecrets`), verbatim and obfuscated;
  `src/secrets.ts` also lists `OPENCODE_API_KEY` among the engine's secret environment variables.

The workflow's `Install OpenCode` step runs `src/install-opencode.sh` when
`inputs.provider == 'opencode'` in all three jobs (`review`, `threads`, `on-demand`) and adds the
install directory to `PATH`. The installer downloads the platform package tarball
`@opencode/cli-<target>@<version>` from `registry.npmjs.org`, detecting `linux`/`darwin`,
`x64`/`arm64`, the x64 AVX2-less `-baseline` package and the Linux `-musl` package. It validates
`OPENCODE_VERSION` (exact version) and an optional 64-hex `OPENCODE_SHA256`, verifies the tarball
against `OPENCODE_SHA256` (SHA-256) when set or against npm's `dist.integrity` (SHA-512) otherwise,
extracts only `package/bin/opencode`, and installs it as `$OPENCODE_INSTALL_DIR/opencode` (`0755`).
Any mismatch or missing integrity fails closed. The default `opencode_version` is `2.6.6`; set
`opencode_sha256` to pin the tarball independently of the registry metadata, and bump
`opencode_version` when upgrading.

Example caller values:

```yaml
    with:
      operator: OWNER
      provider: opencode
      # opencode_version: 2.6.6
      # opencode_sha256: ""   # optional SHA-256 of the platform tarball
    secrets:
      OPENCODE_AUTH_JSON: ${{ secrets.OPENCODE_AUTH_JSON }}
      # OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
```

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
- A call that ends without a valid answer is asked for it again, in the same session. At the
  `steps` cap OpenCode disables the tools and asks the model for a prose status report, so a model
  that read to the cap would answer in prose and lose everything it read. When the last step is not
  the requested JSON (the cap, a late empty response, or a JSON object that does not match the
  schema), the adapter sends one closing message to the same session (`--session`) with a two-step
  cap: reply with the JSON object, from what was already read. If that answer is still not valid (a JSON
  typo in a long answer, for example), a second closing message says what was wrong with it; there
  is no third. Its tokens and steps are added to the
  call's. A call the provider refused (a quota, a sign-in) or one that took fewer than four steps
  gets no closing message. A call whose closing message was answered is not retried from zero; one
  that got no closing answer keeps the transient retry. A closing answer that is still not valid
  is a turn-limit stop only when the first run reached the cap, and an ordinary error otherwise.
  The call time limit covers the closing runs too: one it kills makes the whole call a timeout, which
  the engine does not retry. What that run spent is counted, and the cost is marked unknown.
- An answer with small schema slips is repaired instead of discarded: keys an object schema does
  not name are dropped, and an array item that does not match its item schema is dropped alone, with
  a warning that says how many. A missing top-level key still fails the call. When the turn cap is reached without a valid answer,
  the reason is in the warning.
- `WACHIMAN_OPENCODE_TRACE_DIR` writes each call's raw event stream to that directory, to see what
  spent the turns (tool calls, tokens per step, the last step's text). It holds the prompt and file
  contents the model read, so the directory and files are created owner-only (`0700`, `0600`): keep it
  out of shared storage.

## Why it is hardened differently

Like Antigravity, `opencode` reads through its own file tools; the session config denies everything
else and the adapter pins what stays reachable.

| Measure | How | What it stops |
| --- | --- | --- |
| Standalone mode | `--standalone --archived --format json --agent wachiman-reviewer` | A background service that would ignore environment and config overrides; session clutter |
| Empty scratch config & isolated DB | `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` point at fresh scratch directories; in `subscription` mode, `XDG_DATA_HOME/opencode/opencode.db` (`0o600`) is seeded read-only per call with a transactional copy of schema migrations and only the sign-in credential tables (never session history or `env_secret`). If seeding fails, one warning is logged and the call falls back to the shared user `XDG_DATA_HOME` while `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` stay isolated. `oauth-token` mode imports the auth export into a `0o700` scratch `XDG_DATA_HOME` per call, and `api-key` mode uses an empty scratch `XDG_DATA_HOME` so neither mode ever reads the OAuth database. `OPENCODE_DISABLE_FILEWATCHER=1` disables inotify watchers | User config, plugins, SQLite lock contention (`SQLITE_BUSY`), cross-process `serve --service` doorbell hijacking, session bloat in `~/.local/share/opencode/opencode.db`, and in `oauth-token`/`api-key` modes reaching the local OAuth database |
| No project loading | `OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_CONFIG_PROJECT_DISABLE`, `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` and `OPENCODE_DISABLE_AUTOUPDATE` set to `1` | Project config, skills, `AGENTS.md`, Claude Code rules and auto-updates |
| Session config | Strict JSON `OPENCODE_CONFIG_CONTENT` denies everything by default, allows `read`/`glob`/`grep`, denies `/proc/*` after the read allow, and allows `external_directory` only for the head and the extra readable directories with a trailing `/*` (`${dir}/*`), plus each directory's real path when it differs (symlinks such as macOS `/tmp` -> `/private/tmp`) | Shell, writes, MCP tools, the network and similarly named sibling directories |
| Escaping symlinks | `findEscapingSymlinks` walks the readable directories without following symlinks and refuses the call before spawning `opencode` if any symlink resolves outside the readable directories and their real paths; dangling links are resolved through their nearest existing ancestor | Reading files outside the reviewed head through a planted symlink (OpenCode authorizes lexical paths before following symlinks) |
| Wildcard paths | Every normalized readable directory is checked for `*` and `?` and refused before the call | OpenCode permission rules treat `*` and `?` as wildcards across separators, so such a directory name would widen `external_directory` |
| Start outside the head | The working directory is a fresh empty scratch directory; the prompt names the head's absolute path | Project config, skills and `AGENTS.md` loading from the reviewed branch |
| Allowlisted environment | `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`, `GITHUB_ACTIONS`, the `XDG_*` data/state/cache/runtime directories, `DBUS_SESSION_BUS_ADDRESS`, `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`, and the Windows basics on Windows; `api-key` mode additionally forwards `OPENCODE_API_KEY` and overrides `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` with scratch directories; `oauth-token` mode exports neither `OPENCODE_AUTH_JSON` nor `OPENCODE_API_KEY` | `OPENCODE_API_KEY` outside `api-key` mode, `OPENCODE_AUTH_JSON` always, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `GH_TOKEN`, `SSH_AUTH_SOCK`, proxies, `NODE_OPTIONS` |
| No web fetch | A request for `webfetch` is refused before the call, as in Codex | Network |
| Key in output | On OpenCode runs, `leaksSecret`: `OPENCODE_API_KEY` and every long secret string extracted from `OPENCODE_AUTH_JSON` (and their obfuscated forms) in every mode | Posting a key or OAuth tokens |
| Time limit | `WACHIMAN_CALL_TIMEOUT_S` per call, then `SIGKILL` | A call that never ends; there is no dollar cap |

In subscription mode (`WACHIMAN_OPENCODE_AUTH` unset or `subscription`), if `OPENCODE_API_KEY` is
set in the environment, `wachiman local` prints a note that it is not used. In `api-key` mode
(`WACHIMAN_OPENCODE_AUTH=api-key` locally, or CI `OPENCODE_API_KEY` with no `OPENCODE_AUTH_JSON`),
the key is forwarded with the isolated data/state/cache homes and preflight fails if it is empty;
`auth` is reported as `"api-key"`, so spend records label the calls billed to the API key instead of
a subscription estimate (the amount is still the token-price estimate below). In CI `oauth-token`
mode (`OPENCODE_AUTH_JSON` non-empty), the key is never forwarded and the report carries
`auth: "oauth-token"` with an API-price estimate.

## Models, variants, effort and cost

In subscription and `oauth-token` modes, a bare model name is qualified with the OpenCode Go
prefix: `deepseek-v4.1-flash` becomes `opencode-go/deepseek-v4.1-flash`, while an explicit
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
| `opencode-go/muse-ember-1.1`, `opencode-go/claude-haiku-5-5`, `opencode-go/beam-contributor`, `opencode-go/minimax-m4` | `low`, `medium`, `high`, `xhigh`, `max` | `#high` / `#medium` |
| Any other model | none | no suffix |

`medium` clamps to `low` on `deepseek-v4.1-flash` (and `deepseek-v4.1-flash-fast`), because that
model accepts no `medium` variant. `low` clamps to `high` on `deepseek-v4-pro`.

The effort defaults to `auto` in `wachiman local` (just like Antigravity): small and medium diffs
run at `low` (since `medium` clamps to `low` on `deepseek-v4.1-flash`), while large (>250
production lines) or sensitive-boundary diffs escalate to `high`, and the verifier stays one step
lower (`medium` -> `low`). When `WACHIMAN_VERIFIER_MODEL` is unset, it defaults to the selected
`WACHIMAN_MODEL` (for example `deepseek-v4.1-flash-fast` uses a `flash-fast` verifier). On a
same-provider OpenCode run the default verifier follows the accepted `.wachiman.yml` `model` (for
example a `*-fast` model); a skipped incompatible `verifier_model` still lets the verifier inherit
the accepted primary model, while an accepted `verifier_model` or explicit `WACHIMAN_VERIFIER_MODEL`
names the verifier. If the inherited model carries a `#variant` and `WACHIMAN_VERIFIER_EFFORT` is set explicitly,
the `#variant` is stripped so the explicit verifier effort is honored; without explicit verifier
effort the inherited variant is kept. The default per-call timeout (`WACHIMAN_CALL_TIMEOUT_S`) is
`1800` seconds for OpenCode.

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
| `opencode-go/minimax-m4` | 0.80 | 0.05 | 3.10 |

Another model needs `WACHIMAN_PRICE_PER_MTOK=<input>,<cached>,<output>`, the same override Codex and
Antigravity use. The figure is an estimate of what the API key is charged, computed from token
counts at these configured prices; match them to the current Console price with
`WACHIMAN_PRICE_PER_MTOK`. It is not the final invoice, and a call that timed out or ended without a
`step_finish` with tokens reports an unknown cost. In `api-key` mode `auth` is `"api-key"`, so
`status` and the dashboard count the run in the **billed (API key)** credential category (metered to
the key, not a subscription estimate); local reports say the same amount is estimated.

## What is not covered

- The CI workflow's isolation and credential flow on `ubuntu-latest` (including OpenCode's `/proc`
  deny rules and the pinned tarball install) is **not yet verified on a hosted runner**. The
  `OPENCODE_AUTH_JSON` import path was exercised with `opencode` v2.6.6 locally; treat the hosted
  workflow as unverified until a live run proves it.
- `wachiman-platform.yml` keeps its OIDC ledger guard: with a `ledger_url` and a job OIDC request
  token, `loadConfig` refuses any provider other than `claude-code` (including `opencode`); use
  `review.yml` without a ledger for OpenCode until runner isolation is verified with a ledger.
- Whether OpenCode rotates refresh tokens on use (which would make a static `OPENCODE_AUTH_JSON`
  export need re-exporting after its first refresh) has not been verified.
- The footer's estimate note still reads "Claude subscription"; the wording is shared across
  subscription providers and is unchanged for OpenCode in this release.
- `--archived` keeps sessions out of session lists, but `opencode` v2.6.6 has no no-persistence flag,
  so archived session metadata is still recorded in `opencode.db` (in subscription mode, or in the
  removed per-call scratch data home in `api-key`/`oauth-token` modes).
- `opencode` may have more tools than the deny list names. The session config denies everything by
  default, so a new tool is denied until it is explicitly allowed; reads are the only grants.
- `WACHIMAN_OPENCODE_AUTH=api-key` is accepted only by local commands (`local`, `ask`, and
  `memory seed`'s local form); the Actions form and other CI entry points refuse it, using
  `OPENCODE_AUTH_JSON`/`OPENCODE_API_KEY` instead.
- `wachiman doctor` adds its optional `providers` row for registered non-Claude providers (binary
  presence and sign-in status; Codex via `codex login status`, never reading credential files),
  alongside active role/fallback summary. Its OpenCode probe shares the adapter's
  `signedInAuthList` predicate (rejecting `needs_auth` connections) and the 30-second
  `AUTH_PROBE_TIMEOUT_MS` timeout; with `WACHIMAN_OPENCODE_AUTH=api-key` it requires
  `OPENCODE_API_KEY` and runs `opencode models --standalone` with the key forwarded and isolated
  scratch `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` instead of
  `opencode auth list`. The Claude `profile`/`auth` checks still inspect the
  Claude account even when `WACHIMAN_PROVIDER=opencode` is set.
- Web fetch (`--allow-web-fetch`), `--exec` and the split static system prompt are not supported on
  OpenCode. `WACHIMAN_K9_PROVIDERS` and the local role selectors accept OpenCode with `opencode/`
  or `opencode-go/` model slugs, and `#variant` suffixes are accepted only for OpenCode.
- `api-key` mode has not yet been smoke-tested against a real OpenCode Console API key; confirm
  `opencode models --standalone` model prefixes and pricing coverage, setting `WACHIMAN_PRICE_PER_MTOK`
  for any model missing from the table.
