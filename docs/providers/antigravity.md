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

> **Not yet exercised against a signed-in `agy`.** The adapter was built from the CLI's documented
> headless protocol and tested against a stub binary. The permission patterns in the session
> settings, the `agy models` output format and the effort-suffixed model slugs are assumptions
> until a run on a signed-in machine confirms them. Run `wachiman doctor` and one small review
> before relying on it.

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
- The answer is `structured_output`; if only text came back, a JSON object in the `response`
  (bare or in a code fence) is read instead. A schema that was asked for and not answered is an error.
- Turns are the finished tool steps, else the result's `num_turns`, else 1.

## Why it is hardened differently

Like Codex, `agy` has no read-only tool list; the model reads and the settings file closes the rest.

| Measure | How | What it stops |
| --- | --- | --- |
| Session settings | A per-call `--settings` file denies `command(*)`, `write_file(*)`, `mcp(*)`, `execute_url(*)` and `read_url(*)`, and allows `read_file` only for the head and the extra directories | Shell, writes, MCP tools and the network |
| Sandbox | `--sandbox`, `--disable-slash-commands` | Terminal escapes; user slash commands |
| Start outside the head | The working directory is a fresh empty scratch directory; the prompt names the head's absolute path | Project config, skills and `AGENTS.md` loading from the reviewed branch |
| Allowlisted environment | `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`, `GITHUB_ACTIONS`, the `XDG_*` base directories, and the Windows basics on Windows | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GH_TOKEN`, proxies, `NODE_OPTIONS` |
| No web fetch | A request for `webfetch` is refused before the call, as in Codex | Network |
| Key in output | `leaksSecret`: any `AIza…` key shape, and the exact `GEMINI_API_KEY` and `GOOGLE_API_KEY` values (and their obfuscated forms) | Posting a key |
| Time limit | `WACHIMAN_CALL_TIMEOUT_S` per call, then `SIGKILL`; `--print-timeout` is set to five seconds more | A call that never ends; there is no turn cap or dollar cap |

The `XDG_*` variables are passed because `agy` keeps its sign-in under them on Linux. If a key is set
in the environment, `wachiman local` prints a note that it is not used.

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

On the Antigravity provider the effort is chosen from the change when you set none. The same rule
works for every provider: `WACHIMAN_EFFORT=auto`, or `effort: auto` in `.wachiman.yml`, in
`wachiman local`. The rule is deterministic (`src/adaptive-effort.ts`) and reads only the changed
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

- Nothing here was run against a signed-in `agy` (see the note at the top).
- The footer's estimate note still reads "Claude subscription"; the wording is shared with Codex.
- `agy` may have more tools than the ones the settings name. The deny list closes the ones known
  today; a new tool kind needs a new entry.
