# Antigravity adapter (Gemini)

`WACHIMAN_PROVIDER=antigravity`. Implemented in `src/providers/antigravity.ts`. It runs the
Antigravity CLI (`agy`) once per batch, so a Gemini model reads the change. Default model:
`gemini-4-neon`; default verifier: `gemini-4-neon` at `medium`. Decision record:
[providers](../features/providers.md).

> **`wachiman local` and `wachiman ask` only.** The adapter runs on your signed-in `agy` (a
> subscription). There is no API-key route: `getProvider("antigravity")` outside a local run stops
> with a usage error, and the reusable workflow installs neither `agy` nor a Gemini key. A direct
> Gemini API provider is a separate, later adapter; that is why this one is named for the CLI and
> not for the vendor.

> **Verified against `agy` 1.6.4 on Linux.** `agy models` slug format (`gemini-4-neon-low`, etc.),
> headless `stream-json` input/output, session `--settings` read permissions, `structured_output`,
> `hunk_ledger`, reading-turn cap with `SIGKILL` + `--conversation` resume, and cumulative
> `result.usage` accounting on resumed conversations were exercised end-to-end on a signed-in
> `agy` session.

Requirements: the `agy` binary on the `PATH` and a signed-in session (`agy` once, interactively).
`preflight()` stops the run before any call if the model has no known price, `agy --version`
does not answer, or `agy models` fails (the sign-in check). It warns, and goes on, when `agy models`
does not list the slug the run will ask for.

## How a call runs

```
agy --input-format stream-json --output-format stream-json
    --model <slug> --effort <effort> --sandbox --disable-slash-commands
    --settings <file> --add-dir <dir>... [--json-schema <file>] [--print-timeout <N>s]
```

- Never `-p`, and never `--mode plan`.
- Stdin is one NDJSON line, `{"event":"user","message":{"content":"<prompt>"}}`, then it is closed.
- Stdout is NDJSON: `init`, `step_update` and a final `result` with `status`, `response`, `error`,
  `structured_output`, `usage` and `num_turns`. Only `status: SUCCESS` is a success. A stream that
  ends before its `result` is an error with an unknown cost.
- When a schema is requested, Wachiman checks `structured_output` first, then looks in `response`
  for a complete JSON answer. Prose, a code fence or an extra bracket outside the object can surround it.
  Wachiman checks the original schema, removes unrecognized fields on closed objects and warns with
  the count of invalid array items it drops. It never fills in a missing `findings` array.
- If no answer fits, the call reports a JSON or schema error without quoting the reply. The batch
  can be retried. Files still uncovered after the retry remain unreviewed. These recovery cases
  were tested with a stub `agy` executable.
- Before writing `--json-schema`, `geminiSchema()` converts any `enum` that contains `""` (such as
  `hunk_ledger`'s `if_true_severity`) to `{ type: "string", description }` naming the non-empty
  choices, because Gemini rejects empty enum values with `INVALID_ARGUMENT`. Before the answer is
  checked, a value outside such an enum (`none`, `n/a`) becomes `""`. Any other enum stays strict.
- Turns are the finished tool steps, else the result's `num_turns`, else 1.

The classifier tests use messages from the `agy` 1.6.4 binary. “Model quota reached” and
“You have exhausted your capacity on this model” mean `billing`. A sign-in refusal
(`UNAUTHENTICATED:`) means `auth`. Neither gets a batch retry. `MODEL_CAPACITY_EXHAUSTED`
and bare `RESOURCE_EXHAUSTED` get one retry after a backoff. Synthetic tests also cover
`RESOURCE_EXHAUSTED` with a quota reset in hours or days, which counts as `billing`.
These errors were not captured live.

## Reading turns and live budget cap

When a request sets `maxTurns`, Wachiman counts one reading turn for each group of tool steps
between completed `agent_response` or `model` steps. Three parallel reads count as one turn
toward the cap and three tool steps in the usage report. A failed read counts too. The cap is
reached when the model starts one more reading turn than `maxTurns`, so a call that answers
after its last allowed reading turn finishes as usual. The adaptive squad passes 10 (lead) or
18 (specialist) turns, and the verifier passes at most 15 turns (`VERIFY_MAX_TURNS`).

Wachiman also accumulates the per-step `usage` reported on `step_update` events (`agent_response`
`DONE`). When the call's estimated API-equivalent cost reaches `maxBudgetUsd` and the model
starts another reading turn, Wachiman stops the call (`EBUDGETLIMIT`) through the same recovery
path; a call that finishes without starting another read completes normally.

At either cap Wachiman kills the child. With a schema, an `init` conversation ID and more than
20 seconds left, it asks for the answer through `--conversation <id>`. The closing prompt does
not repeat the diff, and the settings deny `read_file(*)`. A successful reply that misses the
schema gets one more attempt if time permits. Each attempt stops at its second reading turn, and
all processes share the original deadline. Verified live on `agy` 1.6.4: `result.usage` on a
resumed conversation is cumulative across the whole conversation, so Wachiman replaces (never
adds) the recorded usage on each resume and keeps `costKnown: true`. If recovery fails, the
captured per-step usage from the killed process is retained with `costKnown: false` and
`terminalReason` `"turns"` or `"budget"`. An interrupt at any point stops the review.

## Why it is hardened differently

Like Codex, `agy` has no read-only tool list; the model reads and the settings file closes the rest.

| Measure | How | What it stops |
| --- | --- | --- |
| Session settings | A per-call `--settings` file sets `sharedServer: "off"`, denies `command(*)`, `write_file(*)`, `mcp(*)`, `execute_url(*)`, `read_url(*)` and `unsandboxed(*)`, and allows `read_file` only for the head and the extra directories | Shell, writes, MCP tools, URL fetches, unsandboxed mode and shared-server attachment |
| Sandbox | `--sandbox`, `--disable-slash-commands` | Terminal escapes; user slash commands |
| Start outside the head | The working directory is a fresh empty scratch directory; the prompt names the head's absolute path | Project config, skills and `AGENTS.md` loading from the reviewed branch |
| Allowlisted environment | `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`, `GITHUB_ACTIONS`, the `XDG_*` base/runtime directories, `DBUS_SESSION_BUS_ADDRESS`, `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`, and the Windows basics on Windows | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GH_TOKEN`, `SSH_AUTH_SOCK`, proxies, `NODE_OPTIONS` |
| No web fetch | A request for `webfetch` is refused before the call, as in Codex | Network |
| Key in output | `leaksSecret`: any `AIza…` key shape, and the exact `GEMINI_API_KEY` and `GOOGLE_API_KEY` values (and their obfuscated forms) | Posting a key |
| Turn, budget and time limits | Live reading-turn cap (`WACHIMAN_MAX_TURNS`), live per-call budget cap (`maxBudgetUsd`), and `WACHIMAN_CALL_TIMEOUT_S` (`SIGKILL`; `--print-timeout` +5s) | Runaway reading loops or calls that never end |

The `XDG_*` variables and `DBUS_SESSION_BUS_ADDRESS` are passed because `agy` uses them to reach its
config and desktop keyring on Linux; `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` preserve `agy`'s SSH
file-based token storage (`SSH_AUTH_SOCK` is never passed). If a key is set in the environment,
`wachiman local` prints a note that it is not used.

## Models, effort and cost

Pass the family name and the effort; the adapter builds the slug:

| `WACHIMAN_MODEL` | Efforts | Slug and flag for `high` |
| --- | --- | --- |
| `gemini-4-neon`, `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | `--model gemini-4-neon-high --effort high` |
| `gemini-4-carbon` | `low`, `medium`, `high` | `--model gemini-4-carbon-high --effort high` |

An effort the family does not accept is clamped (`max` becomes `xhigh`; Carbon's `xhigh` becomes
`high`). A slug that already ends in an effort, or a name the adapter does not know, goes through
unchanged.

Tokens are priced after the call from the table in `src/providers/antigravity.ts` (USD per million
tokens: input, cached input, output). `input_tokens` is the uncached count and `output_tokens`
already includes thinking, so nothing is subtracted or added.

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| `gemini-4-neon` | 3.00 | 0.15 | 15.00 |
| `gemini-4-carbon` | 4.00 | 0.20 | 20.00 |
| `gemini-4-hydrogen` | 1.50 | 0.075 | 7.50 |
| `gemini-3.5-flash-lite` | 0.30 | 0.03 | 2.50 |
| `gemini-3.1-flash-lite` | 0.25 | 0.025 | 1.50 |

Another model needs `WACHIMAN_PRICE_PER_MTOK=<input>,<cached>,<output>`, the same override Codex uses.
The figure is an API-price estimate, not a bill; a call that timed out or ended without a result
reports an unknown cost.

## Adaptive effort (`effort: auto`)

Antigravity defaults to `high` (verifier `medium`), matching Claude Code: short production diffs
often change flags or cross-file contracts where `low` effort misses High-severity bugs. You can
still opt into size-based effort with `WACHIMAN_EFFORT=auto`, or `effort: auto` in `.wachiman.yml`,
in `wachiman local`. The rule is deterministic (`src/adaptive-effort.ts`) and reads only the changed
files:

| Tier | When | Review effort | Verifier effort |
| --- | --- | --- | --- |
| small | No production code, or at most 50 changed production lines in at most 3 files | `low` | `low` |
| medium | 51 to 250 changed production lines, or more than 3 production files | `medium` | `medium` |
| large | More than 250 changed production lines, or a sensitive boundary | `high` | `medium` |

Production code is not a test, a document, a generated file or a settings file (`.json`, `.yml`,
lockfiles and the like); workflow files under `.github/` count. A sensitive boundary is a critical or
high `paths` rule match, or an authentication, billing, cryptography, migration, permission or
persistence path, the same words the [adaptive squad](../features/adaptive-squad.md) uses. It makes
the change large however small it is. A concrete `WACHIMAN_EFFORT` turns the automatic choice off,
and `WACHIMAN_VERIFIER_EFFORT` keeps the verifier where you put it.

The choice is logged on stderr before the first call:

```
effort: medium (auto: medium PR, 112 production lines)
```

Limits:

- `auto` is resolved by `wachiman local` only. In CI there is no local diff to size, so
  `WACHIMAN_EFFORT=auto` falls back to `high` with a warning, and `effort: auto` in `.wachiman.yml` is
  ignored with a warning. `wachiman ask` has no diff to size and keeps a `medium` effort.
- The squad lead and the specialists run at the change's effort; they are not raised separately
  when the squad is exhaustive. A sensitive change is already `high`.

## What is not covered

- The footer's estimate note still reads "Claude subscription"; the wording is shared with Codex.
- `agy`'s `settings.json` permission grammar (`command`, `read_file`, `write_file`, `read_url`,
  `execute_url`, `mcp`, `unsandboxed`) does not cover `search_web` or `invoke_subagent` in
  `agy` 1.6.4 (verified live: rules with other names are ignored by the CLI).
- `wachiman doctor` still checks the Claude profile even when `WACHIMAN_PROVIDER=antigravity` is set
  (settings prints the Antigravity model/effort default, while `profile`/`auth` check `claude`).
