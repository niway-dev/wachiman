# Claude Code adapter

`WACHIMAN_PROVIDER=claude-code` (the default). Implemented in `src/providers/claude-code.ts`;
its settings file is `src/providers/claude-code.settings.json`. Each batch starts with one `claude -p` call.

Requirements: the `claude` binary on the `PATH` (the reusable workflow and the copy template pin
version 2.1.304), and `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` in the environment. A dry run
(`WACHIMAN_DRY_RUN=1`) does not require either and uses whatever login the machine has.
`preflight()` runs before any call is paid for and fails if the binary does not answer
`--version`, the settings file is missing, or neither variable is set and it is not a dry run.

## How the binary is verified

The reusable workflow does not pipe the official install script into a shell. It runs
`src/install-claude-code.sh`, which downloads the pinned version directly:

1. It reads the expected SHA-256 for the runner's platform (`linux-x64` on `ubuntu-latest`,
   `linux-arm64` on an arm64 runner) from
   `https://downloads.claude.ai/claude-code-releases/<version>/manifest.json`
   (`.platforms["<platform>"].checksum`). This is the same manifest the official installer uses.
2. It downloads `.../<version>/<platform>/claude` and computes its SHA-256.
3. If the two differ the step fails and nothing is installed. Otherwise the binary goes into
   `$RUNNER_TEMP/claude-bin`, which is added to `PATH`.

The manifest and the binary are served from the same origin. This check proves the download is
intact and is what the publisher released for that version; it does not protect against a
compromised publisher. To pin the hash independently, set the optional `claude_code_sha256` input
in the caller file. When it is set, the manifest is not used:

```yaml
    with:
      claude_code_version: 2.1.304
      claude_code_sha256: ea0f135784631619a7a409d07322ecec964f9cc4fd377508ed1ba3f141f27912 # linux-x64
```

The hash is for one platform; GitHub's `ubuntu-latest` runners are `linux-x64`, and an arm64
runner set through `runs_on` is `linux-arm64`. When the version
moves, the hash must move with it: download the binary once, run `sha256sum claude`, and compare
it with the manifest before committing the new value. Known values for 2.1.304:

| Platform | SHA-256 |
| --- | --- |
| `linux-x64` | `ea0f135784631619a7a409d07322ecec964f9cc4fd377508ed1ba3f141f27912` |
| `linux-arm64` | `c487117526509ab6d2ee6013e14f181faf68d6d6afe6bb0d4b2b4a9feca5ecb3` |

The copy template runs the same script from the copied `src/` folder; set `CLAUDE_CODE_SHA256`
on its install step to pin the hash. The script installs only the binary; it does not run
`claude install`, so no launcher or shell integration is set up.

## What the adapter does

| Engine asks for | Adapter passes |
| --- | --- |
| Tools `read`, `glob`, `grep` | `--tools Read,Glob,Grep` and `--allowedTools Read,Glob,Grep` |
| A spend cap | `--max-budget-usd <n>` |
| A turn cap | `--max-turns <WACHIMAN_MAX_TURNS>` (default 40). Hidden from `claude --help` but accepted; a call that reaches it exits with `subtype: "error_max_turns"` and no answer. See [how the adapter resumes it](#when-the-turn-cap-stops-a-call) |
| A wall-clock limit | Not a flag: the adapter ends the process with `SIGKILL` after `WACHIMAN_CALL_TIMEOUT_S` (default 900) and reports `timeout`. The call is synchronous, so a grace period with `SIGTERM` first is not possible, and `claude -p` prints its result only when it ends |
| The head and extra directories | `--add-dir <head>` and `--add-dir <dir>` for each; the process itself starts in an empty scratch directory (see "Start outside the head") |
| An output schema | `--output-format json --json-schema <schema>` |
| The prompt via stdin | The prompt, preceded by the absolute paths of the head and the scratch files, on stdin, never as an argument (a large diff would exceed Linux's 128 KB limit) |
| The model | `--model <WACHIMAN_MODEL>` |
| The reasoning effort | `--effort <WACHIMAN_EFFORT>` (default `high`, always passed; Claude Code's own default changed in 2.1.94; new in v1.4.0) |

Always added by the adapter, whatever the engine asks: `--restricted`, `--strict-mcp-config`,
`--settings <claude-code.settings.json>` and `--disallowedTools
Bash,Read(//proc/**),Grep(//proc/**),Glob(//proc/**)`. The settings file denies the same set.


## When the turn cap stops a call

A structured call with a turn cap and room to resume gets a fresh `--session-id`.
If Claude hits the cap, Wachiman
resumes that same session and asks for the answer from what it already read. Each closing message
gets two turns with the same model, effort, tools, system prompt and schema. A missing or invalid
answer can get one more closing message. Only an answer that passes the schema check counts as
success. Otherwise the call still reports `turns`. A refusal, timeout or budget stop on the original
call never triggers a closing message.

Each resume needs more than 20 seconds and at least $0.05 left in the original call. The process
gets the remaining time and dollars. The adapter adds each process's `usage` and `num_turns`, and
takes the latest session total for `total_cost_usd`. If a process dies without reporting its cost,
the engine counts the cap.

**Temporary files.** Claude can write reviewed code under the profile's `projects/` while the call
runs, even if the first answer succeeds. In all three modes Wachiman removes its UUID's transcript
and tool results when the call ends, including on interruption. It also checks the child process's
`sessions/<pid>.json` marker and removes it only if the session ID and PID match. The adapter skips
recovery when the scratch path exceeds 200 characters because Claude can shorten the project name.
An uncatchable kill of Wachiman itself or a machine crash can prevent cleanup.

**Live check.** On Linux, Claude Code 2.1.336 with Sonnet 5.5 on a subscription read a synthetic
file, hit a one-turn cap and returned the file's value on resume. The adapter left no session file
or scratch project. In a separate check a $0.009 resume cap allowed a second read and answer after
$0.0101835 of earlier work. The final session total was $0.0131645. Killing the CLI during another
probe left both a transcript and a PID marker. These checks did not cover the CI binary or credentials.

## The CI subscription token (`oauth-token` mode)

The CI route on a Claude subscription ([model providers](../features/providers.md#decisions)).
In GitHub mode the credential is chosen by presence (`resolveClaudeAuth`): a non-empty
`CLAUDE_CODE_OAUTH_TOKEN` selects `oauth-token`, otherwise the run is `api-key`. In Claude Code's own
precedence the API key outranks the token in `claude -p`, so with both set the key would be billed;
the engine therefore passes the token and drops the key. The mode is a third value of `ClaudeAuth`,
separate from the local `subscription` mode, and changes only this (`buildChildEnv(env, { auth: "oauth-token" })`):

| Variable | In `oauth-token` mode |
| --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | Passed (allowlisted only in this mode; the key and local modes never pass it) |
| `ANTHROPIC_API_KEY` | Never passed, even when set in the parent. `preflight()` does not refuse a key |
| everything else | As in the key mode. None of the local mode's extras (`USER`, the isolated `CLAUDE_CONFIG_DIR`, `SUBSCRIPTION_ENV`, `--no-session-persistence`) |

The engine passes the token to the unmodified `claude` binary. It never reads Claude credential
files or the keychain and never calls the API with the token. Bare mode does not read this token;
the adapter does not use `--bare`. A call the subscription refuses is classified and reported like a
refused API call, with a message that names the token, never the key, and is not retried with a key.
`total_cost_usd` on a subscription is an API-price equivalent, so the footer, the paused notice and
the `wachiman-cost` line (`auth: "oauth-token"`) say it is an estimate.

## The prompt cache

The settings file sets `"promptCacheTtl": "5m"` (Claude Code 2.1.242 and later; the pinned 2.1.304
reads it), so every mode writes the prompt cache for 5 minutes. Unset, Claude Code writes it for
1 hour on a Claude subscription and for 5 minutes on an API key
([prompt caching](https://code.claude.com/docs/en/prompt-caching.md)). A 1-hour write is priced
higher, and with `--max-budget-usd` Claude Code shows the model its spend against the cap on every
turn, so on the token a batch reached its cap estimate in fewer turns and reviewed less: at a
$0.75 cap, 10 to 12 turns against 15 to 17 on the key, and 13 to 14 with the 5-minute cache forced
([credential probe](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-26-credential-probe/README.md)).
A batch rarely pauses for more than 5 minutes between turns, so the longer cache buys nothing here.

Claude Code's `CLAUDE_CODE_PROMPT_CACHE_TTL` outranks the setting, but it is not in the child
environment's allowlist, so a caller cannot set it. The setting covers the main conversation only;
the review uses no subagents. An older `claude`, which `wachiman local` may run, ignores the key:
Claude Code 2.1.200 starts and calls the API with this settings file, on its own default lifetime.

## The child environment

The adapter builds the `claude` process environment from an allowlist (`CHILD_ENV_ALLOWLIST` and
`buildChildEnv` in `src/providers/claude-code.ts`), not from a copy of the parent's environment.
Only these variables are passed, and only when they are set:

| Variable | Why |
| --- | --- |
| `PATH` | Finds `claude` and the tools it launches |
| `HOME` | Where Claude Code keeps its state |
| `TMPDIR` | Temporary files |
| `TERM` | Terminal capabilities |
| `LANG` and every `LC_*` | Locale |
| `ANTHROPIC_API_KEY` | The credential the agent exists to use. Not passed when `CLAUDE_CODE_OAUTH_TOKEN` is set (see below) |
| `CLAUDE_CONFIG_DIR` | A non-default Claude Code configuration folder, if the operator set one |
| `CI`, `GITHUB_ACTIONS` | Tell Claude Code it runs unattended |

Nothing else reaches the agent. In particular it never receives `GH_TOKEN` or `GITHUB_TOKEN` (the
engine posts, not the agent), `ANTHROPIC_BASE_URL` or any `*_PROXY` variable (which could send the
API key to another host), `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `BUN_*` or `LD_PRELOAD`. The same
list is used for the `claude --version` probe. A test feeds a poisoned environment through a stub
binary and checks that none of those names arrive. If a runner needs another variable (for
example a corporate proxy), it has to be added to the list in code, on purpose.

The engine itself runs with `bun --no-env-file`, so a `.env` file in the reviewed head cannot add
variables to the engine process either; see [SECURITY.md](../../SECURITY.md).

### In local mode (`auth: "subscription"`)

`wachiman local` runs the adapter in subscription mode: the developer's own signed-in
`claude`, never a key ([the local review guide](../local-review.md), [local review decisions](../features/local-review.md)). The list above
changes in these ways (`buildChildEnv(env, { auth: "subscription", configDir })`):

| Variable | In local mode |
| --- | --- |
| `ANTHROPIC_API_KEY` | Never passed. `preflight()` refuses to start when it is set, before the `--version` probe runs anything: with a key present, `claude -p` would bill the key |
| `USER` | Added. Without it, `claude` on macOS answers "Not logged in" (spec D17) |
| `CLAUDE_CONFIG_DIR` | Passed as today for the `default` profile; forced to `~/.wachiman/claude-<name>` for an `isolated` profile, whatever the parent has |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY`, `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL` | Set to `1` (`SUBSCRIPTION_ENV`, spec D10): metrics, error reports, the updater, the feedback survey and the marketplace auto-install are switched off |

Local calls that cannot resume use `--no-session-persistence`. Other calls write a
[temporary transcript](#when-the-turn-cap-stops-a-call). Wachiman never reads the OAuth token.
The binary finds its own sign-in through `HOME`, `USER` and `CLAUDE_CONFIG_DIR`. A signed-out
`claude` fails the first call with "Not logged in · Please run /login", which
`src/providers/errors.ts` classifies as `auth`; the run then ends with `stop: "error"` and that
text. A usage limit is `billing`, and the run ends with `stop: "quota"`. If `claude` dies of
`SIGINT` or `SIGTERM` (a `Ctrl-C` reaches the whole process group), the adapter throws
`InterruptedError` in this mode only, and `local` stops the review instead of trying the next
batch.

A live CI review returned “You've hit your weekly limit · resets 5am (UTC)”. Wachiman treats
that refusal as `billing`, so the batch skips the retry and CI honors `on_provider_unavailable`.
Tests also cover “You've hit your limit” and session, monthly and model limits from the
Claude Code changelog and binary. Only the weekly variant was captured live. The binary
shows “You've hit your fast limit” as a cooldown warning. Standard speed remains available,
so that warning alone does not signal an account refusal.

**Profiles.** `--profile default` runs your `claude` as your shell would, with its configuration
directory (`CLAUDE_CONFIG_DIR` passes through). `--profile isolated[:<name>]` forces
`CLAUDE_CONFIG_DIR` to `~/.wachiman/claude-<name>`, created by `wachiman --setup-profile
[<name>]`, which starts `claude` there, from an empty directory and without a shell, for
`/login`. Before a run, `src/profiles.ts` refuses an isolated profile that holds `CLAUDE.md`,
`hooks/`, `skills/`, `agents/`, `commands/`, `.mcp.json`, or a `settings.json` with hooks or MCP
servers. It reads `settings.json` for those two keys and checks the rest by name; it never opens
`.credentials.json`, `.claude.json` or the keychain. User MCP servers in `.claude.json` are not
checked, since `--strict-mcp-config` ignores them in every call. Every customisation listed here
is already neutralised by `--restricted` and `--strict-mcp-config`; the check keeps the word
"isolated" true.


The footer label is built from the model name and `claude --version`, for example "Claude Sonnet
5.5 via Claude Code 2.1.304". Credential detection (`leaksSecret`) matches the exact
`ANTHROPIC_API_KEY` (and, on a token run, the exact `CLAUDE_CODE_OAUTH_TOKEN`) and anything shaped like an Anthropic key; the engine throws and posts nothing
when any text matches. An encoded key would pass that check.

## Start outside the head

`run` creates an empty directory under the system temp directory, starts `claude` there, and
deletes it afterwards. The head (`request.cwd`) is passed as `--add-dir`, and `locatePrompt`
(`src/providers/locate.ts`) tells the model where the head is and to read files by absolute path.
The engine turns any absolute path the model reports back into a repository-relative one
(`relativisePaths` in `src/engine.ts`). The review and the answer use the same `run`.

*Why:* Claude Code discovers `CLAUDE.md` (and `.claude/`) from its working directory and parents.
A pull request must not supply instructions next to the base-commit rules the engine puts in the
prompt, and starting elsewhere removes the question instead of relying on one flag. A directory
passed with `--add-dir` does not load `CLAUDE.md` unless `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`
is set, so that variable is not in `CHILD_ENV_ALLOWLIST` (a test pins this). Codex uses the same
layout (see [Codex](codex.md)).

Caveat: the scratch directory lives under the temp directory, and Claude Code also reads
`CLAUDE.md` from parent directories. A `CLAUDE.md` in the runner's temp directory or above it would
load. Hosted runners have none.

## What each hardening flag is for

- `--restricted`: removes the built-in tools that run commands or code, and `WebFetch`, unless
  `--tools` names them; ignores user, project and local settings, so the reviewed branch's own
  `.claude/` settings and hooks do not load. Managed settings and an explicit `--settings` still
  apply.
- `--strict-mcp-config`: no MCP servers other than those passed explicitly (none are).
- `--tools Read,Glob,Grep`: the only tools that exist. With `--allow-web-fetch` the list also gets `WebFetch`.
- `--settings` and `--disallowedTools`: deny `Bash` and reads of `/proc`.
- `--max-budget-usd`: a soft, client-side cap. A call can overshoot it. How the engine adds up
  these caps across batches and retries: [costs.md](../costs.md).

## What is verified and what is not

Verified:

- The head's instruction files are not auto-loaded (Claude Code 2.1.304, darwin-arm64, SHA-256
  `b9ac5374839f14abf3f1f45610637c332b5daee5ce0d1634726cef87aab78e6a`). Command, from the
  repository root, with the pinned binary installed outside the repository:

  ```sh
  CLAUDE_CODE_VERSION=2.1.304 CLAUDE_INSTALL_DIR=/tmp/wachi-cc bash src/install-claude-code.sh
  WACHI_PROVIDER_ISOLATION=1 WACHI_CLAUDE_BIN=/tmp/wachi-cc/claude bun test test/provider-isolation.test.ts
  ```

  `test/provider-isolation.test.ts` runs the real adapter against a local mock Messages API
  (`test/support/mock-anthropic.ts`, a separate process that records every request body) with a
  head holding `CLAUDE.md`, `AGENTS.md`, `.claude/CLAUDE.md` and `src/CLAUDE.md`, each with a
  sentinel string. `ANTHROPIC_BASE_URL` reaches the child only through the harness's wrapper
  script; the adapter's allowlist is unchanged. Result: 7 tests pass. No sentinel appears in any
  request before a tool result, for the review and the answer calls; a sentinel appears only after
  the model's `Read` of that file (data, as intended). Controls in the same file: the binary with
  no hardening and the head as its working directory sends `SENTINEL_CLAUDE` and
  `SENTINEL_DOTCLAUDE` (so the harness can see an auto-load); started in an empty directory with
  the head as `--add-dir` it sends none, even without `--restricted`; with
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` it sends them again. `AGENTS.md` never appeared:
  Claude Code does not load it by itself, only a loaded `CLAUDE.md` that imports it could.
  Before this change the same harness also passed on `--restricted` alone (the head as working
  directory), so the scratch directory is defence in depth, not the fix for a reproduced leak; it
  also stops depending on one flag's behaviour in a later version.

- A prompt on stdin is accepted with `-p --restricted --strict-mcp-config --tools Read,Glob,Grep
  --output-format json`: a $0 local check with a fake key reached the API and ended in an
  `api_error` at cost 0.
- The hardened invocation (`--restricted --strict-mcp-config --tools Read,Glob,Grep --settings`)
  has run through the reusable workflow in a live review of a private repository: three batches,
  all files reviewed, $0.19 in total, normal posting.
- A live run of the batched engine (one batch, four files, four turns, about $0.07) reviewed every
  file and posted normally.

- A $0 local mock-API run of `test/provider-isolation.test.ts` on Linux against Claude Code 2.1.336
  (11/11 pass) verified that `Read("/proc/self/environ")` is denied in both the legacy and split-request
  paths, and no `ANTHROPIC_API_KEY` value reaches any request.

Not verified:

- That the binary installed by `src/install-claude-code.sh` runs a full review on a hosted runner.
  The download, hash check and mismatch failure were tested in a shell; the first run of the
  workflow after this change is the real test.
- That `/proc` reads are denied on the pinned 2.1.304 binary specifically (verified on Linux against
  2.1.336 above; the `/proc` deny rules stay in settings alongside `--restricted` because they cost nothing).
- Claude Code versions other than 2.1.304 (checked), 2.1.314 (a one-off `--restricted` probe only), and
  2.1.336 (checked with `test/provider-isolation.test.ts`) against the harness below. `--bare` and
  `--safe-mode` were not evaluated and are not applied: the harness showed they are not needed.
- The hardening flags against a hostile branch. Stage 2 of the plan is to test them with hostile
  fixtures; until then none of this is a guarantee against a malicious branch.

This is not a sandbox. The trust assumption in [SECURITY.md](../../SECURITY.md) is what makes the
tool acceptable: everyone who can push to a repository that runs it is trusted.
