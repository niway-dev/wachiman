# A Wachiman MCP server, so any agentic development environment can run local reviews

- **Status:** proposed (2026-12-19). Not implemented. Written against `main` at `246b4192`
  (2.0.0-beta.5). Tracker: none yet.
- **Replaces:** the closed [#223](https://github.com/niway-dev/wachiman/pull/223), which was 311 commits
  behind `main`. Its four review findings are fixed here; its design is kept where it still holds on v2.
- **Docs updated on ship:** a new `docs/features/mcp-server.md` (surviving decisions), a one-line
  pointer in [local review](../features/local-review.md#decisions), the three skills (phase 3), and
  [runtime and dependencies](../features/runtime-and-dependencies.md#decisions) only if the owner
  approves the SDK as a dev dependency (open question 1).

## Summary (one minute)

`wachiman mcp` is a new command that speaks the Model Context Protocol (MCP) over stdio, so a host such
as Claude Code, Codex, Cursor or VS Code can call Wachiman's local review as a tool instead of running a
shell command from a skill. It adds no engine. Every paid call runs `wachiman local` or `wachiman ask`
as a child process, from a neutral directory, with `ANTHROPIC_API_KEY` removed, and returns the CLI's
existing JSON. **`src/engine.ts` does not change** (section 11). There are six tools: `review`,
`review_job`, `ask`, `history`, `status` and `doctor`. The three read-only ones ship first (phase 1) and
the paid ones with their spend controls after (phase 2).

Two facts shape the design. A review takes tens of seconds to many minutes, and Codex's default tool
timeout is 60 seconds, so the server waits up to a soft deadline (45 seconds by default) and then
returns a job id that `review_job` waits on or cancels. And every review spends the developer's own
subscription (Claude Code, Codex or Antigravity), so the limits live outside the tool inputs: server
arguments written by the installer set one paid operation at a time, a call cap and a dollar cap per
session, an optional daily cap and a no-repeat rule. The agent can read them and cannot raise them.

The strongest argument against building it (section 13): skills plus the CLI already work in every host
that has a shell, and CodeRabbit shipped a CLI with an agent mode and a plugin, not an MCP server. The
plan stops after phase 2 and measures before it builds installers for every host.

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | `wachiman mcp` serves MCP over **stdio only**. Stdout carries protocol messages and nothing else; logs go to stderr. No HTTP, no tunnel | The MCP stdio rule is that stdout holds only valid messages. A listener would break [local mode is local](../architecture.md#invariants) and route the developer's subscription through a service. Rejected: Streamable HTTP (Traycer needs it; see out of scope) | A target host can only reach a remote server and the owner wants it | `mcp-server.md` |
| 2 | The protocol layer is **hand-written** (tools only, both protocol eras, about 400 lines). No MCP SDK in `package.json`; the SDK client is a test-only check only if the owner approves it | [Dependencies need the owner](../architecture.md#invariants): the SDK adds three packages and about 16 MB to an engine whose only runtime dependency is `bun`. Rejected: the SDK at runtime (a new approval row for a feature that does not improve reviews) | The server needs more than tools (resources, prompts, Tasks), or the era handling passes about 600 lines | `mcp-server.md`, [runtime and dependencies](../features/runtime-and-dependencies.md#decisions) if the SDK is approved |
| 3 | Each paid call is a **child process** (`wachiman local` or `wachiman ask`) started through the package's own isolation flags, in a neutral working directory, with `ANTHROPIC_API_KEY` removed. The server never imports the engine | The CLI is the one place that holds the refusals, account resolution, snapshot cleanup, history and usage log, and a child can be signalled, timed out and killed without touching a long-lived server. Bun also reads `bunfig.toml` and `.env` from its working directory, which only the launcher's flags and a neutral directory keep out. Rejected: an in-process call (loads the engine into the server's process and environment, and bypasses the CLI's own refusals). The #223 reason, that the adapters block the event loop with `spawnSync`, no longer holds: calls go through the async `src/providers/spawn.ts` | The CLI exposes a library entry point that keeps those refusals and the server needs to share state with a run | `mcp-server.md` |
| 4 | Six tools: `review`, `review_job`, `ask`, `history`, `status`, `doctor`. `loop` and verdicts wait for phase 4 | One loop round per call fits MCP, but the rules that keep the loop honest live in the `wachiman-loop` skill, and a bare tool drops them ([review loop](../features/review-loop.md#contracts)) | `loop` rules can ride in the tool descriptions and an MCP prompt, and phase 2 shows the review tool is used | `mcp-server.md` |
| 5 | Long reviews: a **blocking call with a soft deadline**, then a job id. Progress notifications when the call carries a token | Host tool timeouts differ (Codex 60 s, Gemini CLI 10 min, Claude Code about 28 h; others undocumented). One call serves the 34-second case everywhere | Two target hosts document MCP Tasks support | `mcp-server.md` |
| 6 | Spend safety is **server arguments**: one paid operation per machine, `--max-calls`, `--max-usd`, optional `--daily-usd`, and no repeat of an identical review. None is a tool input | A tool call is cheap for the model and costly for the subscription. A cap the agent could raise is not a cap. Rejected: caps as tool inputs; reading `status` for the daily figure (it counts kept history files, not every run) | `ask` reads `WACHIMAN_LOCAL_DAILY_BUDGET_USD` itself, or a laptop spend ledger exists, and the server's own counters become redundant | `mcp-server.md` |
| 7 | The paid-operation lock stores **PID, process start time, host, repository, job id and a heartbeat**; a lock is stale when the process is gone, its start time differs, or its heartbeat is older than 45 seconds. A stale lock is taken over only under a `mkdir` mutex, after re-reading that the record is unchanged. A `busy` refusal names the lock file and how to clear it | A bare PID check is fooled by PID reuse after a crash and would block every paid call on the machine with no hint (finding 4 of #223) | A host reports false stale takeovers, or a platform cannot read process start time and heartbeat alone proves too slow | `mcp-server.md` |
| 8 | Repository: `repoDir` input, else `--repo-dir`, else the host's project directory, else an error; it must be the same repository as the server's start directory when that is a repository. Provider and profile are never tool inputs: the server uses `--provider` and `--profile` arguments or the CLI's own resolution | An agent must not send an unrelated repository to a model, or switch which account pays. Same rule as the `wachiman-review` skill | A user-level install needs a stricter or looser rule (open question 5) | `mcp-server.md`, [accounts](../features/accounts.md#decisions) |
| 9 | Results: `structuredContent` holds the full result; `content` holds a compact text rendering | Claude Code caps tool output at 25,000 tokens by default and a result with a dozen findings is large. This deviates from the MCP SHOULD to repeat the JSON in text (section 8) | A target host reads only `content` and loses information the agent needs | `mcp-server.md` |
| 10 | Annotations: `review` and `ask` are **not** read-only; `history`, `status` and `doctor` are | A host may skip confirmation for a read-only tool, and a paid call should not be skipped | A host documents that it ignores the hints | `mcp-server.md` |
| 11 | Install: `wachiman mcp install` uses the host's own CLI when it has one, prints a snippet when a file cannot be rewritten safely, and prints a deeplink for Cursor and VS Code. Phase 1 documents snippets by hand | Rewriting JSONC or TOML and losing comments is worse than a copy-paste | Phase 2 shows use by a host other than Claude Code or Codex | `mcp-server.md` |
| 12 | Skills stay the workflow; phase 1 exposes no MCP prompts | Prompt support is uneven, and the tool descriptions carry the few rules that must travel with a tool | Two target hosts surface prompts and the owner wants them (generated from the skill at build time) | `mcp-server.md` |

## Open questions

1. **Approve the official SDK as a test-only dev dependency?** Default: no, and the contract test uses a
   small client written in the test file. Approving it adds an approval row (section 3).
2. **Which hosts speak which protocol era?** The latest revision removed the `initialize` handshake. The
   server answers both eras; the phase 1 smoke test records the answer per host.
3. **Default caps.** Default: 6 paid calls and $9 estimated per session, which is three reviews at the
   $3 run budget the server gives each child (`--run-usd`). The CLI's own default run budget is $10, a
   safety fuse, so without `--run-usd` a single review's reserve would already pass a $9 cap. The owner
   may want lower numbers or a daily cap on by default.
4. **One paid operation per machine or per server process?** Default: per machine, with the lock of
   section 6.2, because several hosts can each start their own server.
5. **May `repoDir` name a different repository?** Default: only the repository the server started in; a
   user-level install whose host starts the server outside any repository accepts any git work tree and
   names it in the result.
6. **`ask` as read-only.** Default: not read-only, so hosts keep confirming it. The hint would be truthful
   (`ask` writes only the usage log), at the price of a host running paid calls without asking.
7. **A Claude Code plugin** bundling the server and the skills for a one-command install. Not in the
   plan; cheap once `wachiman mcp` exists.
8. **Is anyone other than Claude Code and Codex going to use it?** Most orchestrators run those two
   underneath, and the skills already cover them. If so, phases 3 and 4 may not be worth building.

## Out of scope

- Streamable HTTP, a hosted server, any tunnel. Traycer accepts only remote MCP servers, so it is not
  served.
- GitHub modes (`review <pr>`, `comment`, `threads`), `setup`, `init`, `profile`, `project`, `memory`,
  `upgrade`: they change accounts or write to a remote.
- Flags that widen what a run reads or runs, as tool inputs: `--exec`, `--trust-head`,
  `--allow-web-fetch`, `--sibling`, `--prompt`, `--confidence`, `--input`, `--output`, `--max-depth`, `--history`,
  `--forget`, `--verdict`.
- `loop` and `history --verdict` as tools (phase 4); MCP Tasks, elicitation and prompts (section 9 names
  what reopens each).
- Any change to `src/engine.ts`, `src/local.ts` or `src/local-ask.ts`.

---

# Detail

## 1. What `main` already has, and this design reuses

Checked on `main` at `246b4192` (2.0.0-beta.5):

- **Three local providers.** `wachiman local` and `ask` run on the developer's signed-in `claude`
  (default), `codex` (`WACHIMAN_PROVIDER=codex`) or `agy`, Gemini on Antigravity
  (`WACHIMAN_PROVIDER=antigravity`); there is no API-key route for local mode
  ([providers](../features/providers.md), [local review on Codex](../features/local-codex.md),
  [Antigravity](../providers/antigravity.md)). `--profile` applies to Claude Code only and is refused
  with Codex.
- **A subscription-only rule for Claude Code.** With `ANTHROPIC_API_KEY` set, `local` exits 2 before any
  call (`SUBSCRIPTION_KEY_REFUSAL` in `src/local.ts`). With Codex or Antigravity the other provider keys
  are noted and ignored. The `wachiman-review` skill already runs `env -u ANTHROPIC_API_KEY wachiman
  local`; the server's child does the same.
- **JSON outputs.** `local --format json` writes `wachiman.review-result/2` (the default since v2.0.0, so
  no flag is needed; [formats](../formats/README.md)); `ask --format json` writes
  `wachiman.ask-result/1`; `history --json`, `status --json` and `doctor --json` write their own
  documents. `--verify` or `--no-verify` is per run (a Gemini verifier model is required on Antigravity);
  `--distributed-repo` and `--no-distributed-repo` read sibling repositories declared by the workspace
  contracts ([distributed repo](../features/distributed-repo.md)).
- **An always-on usage log** of every laptop run, `ask` and `loop` included
  ([usage log](../features/usage-log.md)). `WACHIMAN_LOCAL_DAILY_BUDGET_USD` makes `wachiman local` exit
  3 before any call once today's logged spend (UTC) reaches it. `ask` and `loop` do not read it, and no
  command prints the logged figure. `wachiman status` reads the kept history files and a pulled ledger
  instead, so it misses runs made without `--history`.
- **Skills** (`skills/wachiman-review`, `wachiman-loop`, `wachiman-audit`) that say which command to run,
  how to pick the range and the account, and how to present the result.
- **A Node launcher** (`bin/wachiman.js`) that runs the package's Bun with `--no-env-file` and the
  package's `bunfig.toml`, so the reviewed repository's `.env` and `bunfig.toml` are never read
  ([runtime and dependencies](../features/runtime-and-dependencies.md#how-it-works),
  [npm package](../features/npm-package.md)).
- **No MCP surface at all.** `wachiman mcp` does not exist, and nothing in `src/` mentions MCP serving.

Three facts decide the shape:

- **A review is long.** It is a sequence of model calls, one per batch, each with a wall-clock limit
  (900 seconds, `DEFAULT_CALL_TIMEOUT_S`), run through an async spawn. The 2026-11-04 trial in the
  [local review guide](../local-review.md) took 34 seconds for a six-file change; a larger change has
  several batches and takes minutes.
- **The review child cannot load MCP servers.** The provider starts `claude` with `--strict-mcp-config`
  and `--restricted`, and a managed profile that holds MCP servers is refused
  ([local review](../features/local-review.md#contracts)). A review started through this server cannot
  call this server again.
- **Progress is text on stderr today.** `src/local.ts` prints `batches: N` and `src/engine.ts` prints
  `batch i/N: started (…)` lines. Phase 0 asks for a stable form; until then a contract test pins the
  line shapes.

## 2. Host support

**Provenance.** The host facts in this section were read from each product's documentation on 2026-11-13
for [#223](https://github.com/niway-dev/wachiman/pull/223), where every row has its link. They are **not
re-checked on 2026-12-19**; phase 1's smoke test is where they are confirmed, and a row that disagrees
with a real host is corrected in `mcp-server.md`. "Unknown" means the page did not say.

| Host | Transports | Install | Tool timeout |
| --- | --- | --- | --- |
| Claude Code | stdio, HTTP | `claude mcp add --scope user wachiman -- <cmd>`; `.mcp.json`, key `mcpServers` | about 28 hours; stdio idle window 30 minutes, reset by progress; output capped at 25,000 tokens |
| Codex (CLI, app, extension) | stdio, Streamable HTTP | `codex mcp add wachiman -- <cmd>`; `~/.codex/config.toml`, table `[mcp_servers.wachiman]` | `tool_timeout_sec` defaults to **60**, `startup_timeout_sec` to 10 |
| Cursor | stdio, SSE, HTTP | `.cursor/mcp.json`; install deeplink; no CLI found | unknown |
| VS Code (Copilot agent) | stdio, HTTP, SSE | `code --add-mcp '<json>'`; `.vscode/mcp.json`, key `servers` | unknown |
| Gemini CLI | stdio, SSE, HTTP | `gemini mcp add`; `~/.gemini/settings.json` | `timeout`, 600,000 ms default |
| opencode | stdio, HTTP | `opencode mcp add wachiman -- <cmd>` | 12 hours |
| Windsurf, Zed | stdio and others | settings UI or file only; no CLI | unknown |

The tier list of orchestrators (T3 Code, Capy, Zeron, Paseo, Orca, Emdash, Conductor and others) is
mostly products that start Claude Code or Codex in a git worktree. **The useful install target is the
underlying agent's own configuration**, and the first smoke test checks whether the orchestrator keeps
it. Traycer accepts only remote MCP servers and cannot be served. None of the pages said whether hosts
support progress notifications beyond Claude Code, tool annotations or `outputSchema`, so the design
treats all three as hints and puts the result in `content` too.

## 3. Protocol layer: write it or import the SDK

**The MCP revisions.** The latest revision is 2026-07-28 (read 2026-11-13): it removes the `initialize`
handshake (each request carries its protocol version in `_meta`), adds a required `server/discover`,
removes `ping`, moves Tasks to an extension and deprecates Roots. The previous revision is 2025-11-25.
On stdio the server reads and writes newline-delimited JSON-RPC; stdout may hold only valid messages;
the client closes stdin, then terminates the process. Annotations are hints only; a tool execution error
uses `isError: true`; the client sends `notifications/cancelled` to cancel.

**The official SDK**, measured on 2026-11-13 in a scratch directory: `@modelcontextprotocol/server` 2.4.0
runs a one-tool stdio server on Bun, answers a 2025-11-25 handshake correctly, and returned `-32601
Method not found` to a 2026-07-28 `server/discover` probe (one probe, not a finding about the SDK). It
installs three packages (`server`, `core`, `zod`), about 16 MB on disk.

**Decision 2 follows from the invariant.** [Dependencies need the owner](../architecture.md#invariants):
agents add no library unasked, each package is one exact version approved in
[runtime and dependencies](../features/runtime-and-dependencies.md). An MCP SDK improves how hosts call
Wachiman, not the reviews, and the code beside the key should stay this repository's source plus the
runtime. So the layer is hand-written: `initialize` (2025-11-25), `server/discover` (2026-07-28),
`tools/list`, `tools/call`, `notifications/cancelled`, `notifications/progress` and `ping`. The first
message picks the era: an `initialize` request selects 2025-11-25; a request carrying the protocol
version in `_meta` selects 2026-07-28. The contract test drives both eras with a client written in the
test file. Its cost is real: the code owns the protocol eras (the new revision came eight months after
the old one).

## 4. The command and its tools

```text
wachiman mcp [--repo-dir <dir>] [--provider claude-code|codex|antigravity] [--profile <name>]
             [--max-calls <n>] [--max-usd <n>] [--run-usd <n>] [--daily-usd <n>] [--wait <seconds>]
             [--job-timeout <seconds>] [--history | --no-history]
wachiman mcp install [--host <name>|--all] [--scope user|project] [--dry-run] [--print] [...same limits]
```

- **It runs through the existing launcher**, so Bun starts with `--no-env-file` and the package's
  `bunfig.toml`. Stdin closing reaches the server directly, so if the host kills the Node launcher, Bun
  still sees it and exits.
- **Nothing but protocol messages reaches stdout.** A test fails on any stray byte; notices and Bun's
  warnings go to stderr.
- **On stdin close or SIGTERM** the server cancels every job (section 6.3) and exits.
- **Each paid call** spawns `process.execPath` with the launcher's isolation flags (`--no-env-file`,
  `--config=<pkg>/bunfig.toml`, `<pkg>/src/cli.ts`), working directory set to the Wachiman home (not the
  reviewed clone, as the `wachiman-review` skill requires). The child's environment is the server's minus
  `ANTHROPIC_API_KEY`, plus `WACHIMAN_BUDGET_USD` set to `--run-usd` for a `review` child,
  `WACHIMAN_PROVIDER` when `--provider` is given and `WACHIMAN_LOCAL_DAILY_BUDGET_USD` when
  `--daily-usd` is. The result carries `auth: "subscription"` and
  the provider that ran.
- **`--provider` and `--profile` are server arguments, never tool inputs** (decision 8). With neither,
  the CLI's own order applies: project binding, `WACHIMAN_PROFILE`, the stored default
  ([accounts](../features/accounts.md)). `--profile` with `--provider codex` fails at start, as the CLI
  does.

Tool names are short; hosts add their own prefix. All paths are absolute. Every input object rejects
unknown properties. The scope inputs mirror the CLI flags and are mutually exclusive, as in `local`.

**`review`** (paid)

| Input | Type | Meaning |
| --- | --- | --- |
| `scope` | `{base}`, `{from}`, `{commit}`, `{workingTree: "staged"\|"all"}`, or omitted | The ranges `local` takes; omitted means the merge-base with the default branch |
| `paths` | string[] | Review only changed files under these paths |
| `repoDir` | string | The clone (section 7) |
| `verify` | boolean, optional | `--verify` or `--no-verify`; omitted follows `WACHIMAN_VERIFY` |
| `distributedRepo` | boolean, optional | `--distributed-repo` or `--no-distributed-repo`; omitted follows the per-user default. Siblings are the ones the workspace contracts declare; `--sibling` is not exposed |

Output (`structuredContent`, `wachiman.mcp-review/1`):

```json
{
  "format": "wachiman.mcp-review/1",
  "status": "complete",
  "jobId": "j_7f3a",
  "auth": "subscription",
  "provider": "claude-code",
  "repo": { "root": "/abs/clone", "head": "5d6e7f8", "scope": "merge-base(origin/main, HEAD)" },
  "spend": { "runUsdEstimate": 0.41, "sessionUsdEstimate": 0.41, "sessionCalls": 1,
             "capUsd": 9, "capCalls": 6, "note": "API-equivalent estimate, not a bill" },
  "result": { "format": "wachiman.review-result/2" }
}
```

(Illustrative values.) `status` is `complete`, `partial` (a usage limit or a timeout ended the run; the
result lists what was not reviewed), `cached`, `running` or `refused`. A child exit of 3 (daily budget)
is `refused` with the CLI's message; exit 2 is a tool error with stderr's reason. `result` is the full
[`wachiman.review-result/2`](../formats/review-result.v2.schema.json). The declared `outputSchema` is the
envelope only, with `result` as `{"type": "object", "required": ["format"]}`, because the full schema is
over 1,000 lines and hosts that put `outputSchema` in the model's context would pay for it every
session. The contract test validates the full result against the published schema.

`content[0].text` is a compact rendering: coverage and what was not reviewed, findings by severity with
`path:line`, title and history id, the estimate and the stop reason. It reuses the terminal sink.
Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`,
`openWorldHint: true`.

**`review_job`** (free): input `{ jobId, action: "wait" | "cancel" }`, default `wait`; `wait` blocks up to
the soft deadline and returns the same envelope. A finished job is kept for the session. Annotations:
`readOnlyHint: false` (cancel changes state), `destructiveHint: false`, `idempotentHint: true`,
`openWorldHint: false`.

**`ask`** (paid): input `question` (optional; empty asks for the walkthrough), `scope` as in `review`
(no `paths`), `repoDir`. Output: `wachiman.ask-result/1` in an envelope with the same `spend` block;
`content` renders the sections with their references. `ask` never selects siblings and runs no review
([ask](../features/ask.md)). `readOnlyHint: false` for the reason in decision 10 (open question 6).

**`history`** (read-only): input `repoDir`, `sinceDays`, `allRepos`. Output: `wachiman.history-state/1`.
`--forget` and `--verdict` are not reachable. The CLI moves a damaged run file aside when it meets one,
the one write the hint does not cover; the description says so. `readOnlyHint: true`.

**`status`** (read-only): input `sinceDays`, `allRepos`, `by`, `repo`, `model`, `profile`. Output:
`wachiman.status/1`, read from the kept history files, which is why the server runs with `--history`
by default. `readOnlyHint: true`.

**`doctor`** (read-only): input `repoDir`, `allProfiles`. Output: `wachiman.doctor/1`, with paths
redacted (`--redact-paths`) by default so a host that logs tool results does not record the home
directory. The profile line the CLI prints is in the result, which is how an agent explains which
account a review used. It runs local probes only.

**Is `loop` a tool?** Not in phase 1 (decision 4). A loop round is one call and `loop` exits `0`, `10` or
`11`, which map to `converged`, `open` and `stopped`. The wait is because the honesty rules (judge a
finding `wrong` only with a reason, never to end the loop; a stop is never an approval) live in the
`wachiman-loop` skill, and a host that exposes the tool without the skill would let an agent end the
loop by judging findings `wrong`. Phase 4 adds `loop` and the verdict tool together, with the rules in
the tool descriptions.

## 5. Long reviews: a soft deadline, then a job id

1. **Blocking call, no deadline.** Simplest and cancellable, but fails by default in Codex (60 s) and is
   unknown in Cursor, VS Code, Windsurf and Zed.
2. **A start tool and a poll tool.** Works everywhere, but each poll is a model turn the model may spend
   in a tight loop.
3. **MCP Tasks.** The standard answer, but both sides must opt in and no target host was confirmed.
4. **Blocking call with a soft deadline, then a job id (chosen).** `review` waits `--wait` seconds
   (default 45, under Codex's 60). If the child finishes, the result returns as in option 1. If not,
   the call returns `status: "running"` and a `jobId`, the child keeps running and `review_job` waits
   another 45 seconds per call. The 34-second review returns in one call everywhere; a ten-minute
   review costs about thirteen short calls in a host with the default, or one where the installer raised
   `--wait`.

The installer sets `--wait` where the host documents its limit: Claude Code `600`, and for Codex it also
writes `tool_timeout_sec = 900`. For hosts with unknown limits the default 45 stays until a smoke test
shows more is safe.

**Progress.** If the call carries a `progressToken`, the server sends `notifications/progress` parsed
from the child's stderr: `batches: N` gives `total`, each `batch i/N` line advances `progress`, and a
15-second heartbeat repeats the last message with the elapsed time. Parsing log text is fragile, so
phase 0 asks for a stable machine-readable form, and until then a contract test pins both line shapes.

## 6. Spend safety

The model decides when to call and the subscription pays. The controls:

### 6.1 Caps and the no-repeat rule

- **Per-session caps, set by the owner.** `--max-calls` (default 6 paid calls) and `--max-usd` (default
  $9 estimated). Before a call starts, the server refuses if `calls >= maxCalls` or
  `spent + reserve > maxUsd`, where `reserve` is the budget the server gives that child: `--run-usd`
  (default $3, passed as `WACHIMAN_BUDGET_USD`) for a `review`, and the CLI's answer budget
  (`WACHIMAN_ANSWER_BUDGET_USD`, default $1) for an `ask`. The server never leaves a `review` on the
  CLI's own $10 default, which is a safety fuse and would make the first reserve pass the $9 cap.
  `--run-usd` above `--max-usd` fails at start. After the call, `spent` adds the
  result's `costUsdEstimate` when the child exited on its own, including a `partial` it reported
  itself (a usage limit or a timeout ended it). A run the server stopped (cancelled, killed or
  `lock_lost`) adds the whole reserve, even when the server returns what the run reported so far as
  `partial`, because what the child spent after that report is unknown. On a
  subscription the figure is an API-equivalent estimate, not a bill.
- **An optional daily cap.** `--daily-usd` (default off). The server appends each paid call's estimate
  to a per-UTC-day file under `mcp/` in the Wachiman home, shared by every server on the machine, and
  refuses a `review` or `ask` when that day's total plus the reserve would pass the cap. It counts what
  servers spent, not runs made from a terminal. For `review` it also passes the cap to the child as
  `WACHIMAN_LOCAL_DAILY_BUDGET_USD`, which `wachiman local` already enforces against the whole usage
  log (exit 3 before any call, [spend limits](../features/spend-limits.md)). `ask` does not read that
  variable on `main` and no command prints the logged figure, so for `ask` only the server's counter
  applies. The server does not read the ledger.
- **The caps are not tool inputs.** They are server arguments the installer writes into the host's
  config. An agent can read them in the `spend` block and cannot raise them. A refusal names the cap,
  what was spent, and "ask the developer; they can restart the server with a higher limit". It is a tool
  execution error (`isError: true`), so the model sees it.
- **No repeat of an identical review.** The key is the repository root, the head commit (or tree id for
  a working-tree scope), the scope, the paths, the verify and distributed-repo settings and the
  provider. A second identical call in the same session returns the stored result as `cached` and spends
  nothing. A `partial` result is not stored, so a run cut short by a usage limit can be tried again.
  There is no `force` input.
- **The tool description tells the model to ask first.** "This spends the developer's subscription. Ask
  the developer before calling it; never call it to re-check work you just changed unless they asked."
  A host's own approval prompt is the human gate.

### 6.2 One paid operation per machine, and the lock

A lock file `mcp/paid.lock` under the Wachiman home holds one JSON record:

```json
{ "pid": 41233, "startedAt": "2026-12-19T10:02:11Z", "procStart": "<opaque>", "host": "laptop",
  "repo": "/abs/clone", "jobId": "j_7f3a", "heartbeatAt": "2026-12-19T10:02:41Z" }
```

(Illustrative values.) `procStart` is the owning process's own start time, read from `/proc/<pid>/stat`
on Linux and `ps -o lstart= -p <pid>` on macOS. The owner rewrites `heartbeatAt` every 15 seconds.

- **Taking the lock** creates the file exclusively (`O_EXCL`). A second `review` or `ask`, from this
  server or another host's, sees the file and checks it.
- **A lock is stale** when any of these holds: the PID is not running; the PID is running but its
  current start time differs from `procStart` (the PID was reused); the heartbeat is older than 45
  seconds (three missed beats, which also covers a platform where start time cannot be read).
- **Taking over a stale lock is serialised.** A rename alone is not enough: it acts on the path, so a
  server that judged an old record stale could rename away a lock another server created a moment
  later. The takeover therefore runs under a second, short-lived mutex, the directory
  `mcp/paid.lock.takeover`, created with `mkdir` (atomic; it fails if the directory exists). Holding
  it, the server re-reads `mcp/paid.lock`, and only if the record is still the same stale one (same
  `pid`, `procStart` and `heartbeatAt`) removes it, creates its own with `O_EXCL` and removes the
  mutex. If the record changed, it releases the mutex and treats the lock as live. A server that fails
  to create the mutex does not wait for it: it answers `busy`.
- **A mutex left by a crash mid-takeover** (older than 10 seconds) is never removed automatically,
  because removing it reopens the same race. A `busy` refusal names it and tells the developer to
  delete it, as for the lock itself.
- **Every write to the lock file holds the mutex.** That includes the removal at exit (below). The owner's heartbeat takes
  `mcp/paid.lock.takeover` too, re-reads the file, and only if it still holds the owner's own record
  writes the new heartbeat to a temporary file and renames it over the lock. So a heartbeat cannot
  overwrite a taker's record, and `heartbeatAt` cannot change between a taker's re-read and its
  remove. If the mutex is busy, the owner retries within a second; the beat is late, not lost.
- **A lost lock stops the run, with a bounded overlap.** If the owner's re-read shows a record that
  is not its own (it stalled past 45 seconds and was taken over), it stops its child (as in section
  6.3). The child runs on its own while the owner is stalled, so two paid runs can overlap for at most
  the stall plus one heartbeat interval (15 seconds). That is the stated limit; nothing claims they
  never overlap. The call ends with `status: "refused"`, `reason: "lock_lost"`, and carries what the
  run reported before it stopped as a `partial` result when there is one. It adds its whole reserve to
  `spent`, as any stopped run does (section 6.1), and it does not remove the lock, which is no longer
  its own. The hint says the run was stopped because another server took over the
  lock after this one stalled, and that a retry is safe once that server is done.
- **A live lock** returns `status: "refused"`, `reason: "busy"`, with the running job's repository and
  age, the lock file's path and the recovery hint: "another Wachiman review is running; if none is,
  delete `<path>` and retry". The developer can always clear it from the host.
- The owner removes the lock on normal exit and on cancellation (section 6.3), under the same mutex:
  it re-reads the file and deletes it only if it still holds the owner's own record. A record that is
  not its own is left alone, so an owner that stalled and was taken over cannot delete the new
  owner's lock. A killed owner leaves it to the staleness rule.

### 6.3 Cancellation

On `notifications/cancelled` for a blocked call, the server sends SIGINT to the child (the CLI stops,
removes its snapshot and exits 130), waits 10 seconds, then SIGTERM, then 5 seconds, then SIGKILL, and
sends no further message for that request. A killed child can leave its snapshot in the system
temporary folder; the server logs the path on stderr. The reserve for a cancelled run stays counted. For
a job that outlived the soft deadline the original call has already returned, so only `review_job` with
`action: "cancel"`, stdin closing, SIGTERM or the job timeout (`--job-timeout`, default 1,800 seconds)
stops it.

## 7. Repository and provider resolution

**Repository.** In order:

1. `repoDir` in the tool call; the description tells the model to pass the workspace path it works in.
2. `--repo-dir` in the server arguments (what a project-scoped install writes).
3. The host's project directory: the server's working directory, or `CLAUDE_PROJECT_DIR` when set.
   VS Code's and opencode's defaults are the workspace; the others are undocumented (section 2).
4. Otherwise a tool error: "no repository: pass `repoDir`".

The path is resolved to the git top level. **Which repositories are allowed.** When the server's start
directory is inside a git work tree, `repoDir` must belong to the same repository (same
`git rev-parse --git-common-dir`, so worktrees count). When it is not, any git work tree is accepted and
named in the result (open question 5). MCP Roots are not used: the 2026-07-28 revision deprecates them
and hosts differ.

**Provider and profile.** Never tool inputs (decision 8). A review on the built-in `default` profile runs
on the developer's own `claude`; `doctor` explains which profile and provider resolve. `distributedRepo`
reads siblings only from the workspace's declared contracts; the sibling snapshots stay on the laptop
([distributed repo](../features/distributed-repo.md)).

## 8. Result shape: why `content` is not the full JSON

The specification says a tool that returns structured content SHOULD also put the serialized JSON in a
text block. This design returns the full result in `structuredContent` and a compact rendering in
`content` (decision 9), because a result with a dozen findings, each with an anchor, evidence and a
verification block, is large, text content is what hosts normally show the model, and Claude Code
truncates a tool output above 25,000 tokens. A host that reads only `content` gets what an agent needs
to present the findings (path, line, severity, title, id, coverage, estimate); one that reads
`structuredContent` gets the contract. If the owner prefers the specification's default, the cost is a
larger context on every review and a risk of truncation in Claude Code. This is the one place the design
chooses against a SHOULD.

## 9. Prompts, Tasks, elicitation, and the skills

- **Skills stay the workflow.** They say how to turn "my branch", "only commit X" or "from X on" into a
  range, how to present findings and what never to do. MCP carries the transport. The tool descriptions
  hold the rules that must travel with a tool in a host without skills: ask before a paid call, never
  review the code yourself, pass `repoDir`, do not pass a profile, quote path and line from the result
  only. Editing `skills/wachiman-review` to prefer the MCP tools when present is phase 3.
- **Prompts: not in phase 1.** Two copies of the workflow text (skill and prompt) would drift. Reopen
  when two target hosts surface prompts: generate the prompt from the skill at build time.
- **Tasks: not in phase 1.** The soft deadline and `review_job` do by hand what Tasks specify. Reopen
  when two target hosts document Tasks support.
- **Elicitation: not in phase 1.** A confirmation before a costly review is the natural use, but in
  2026-07-28 it becomes a multi round-trip result a hand-written server must implement for both eras.

## 10. Install UX and testing

### `wachiman mcp install`

1. **Use the host's own CLI when it has one** (Claude Code, Codex, VS Code, Gemini CLI, opencode), so
   the host's parser writes its own file.
2. **Never rewrite a file it cannot round-trip.** Zed's settings, Windsurf's JSON and Codex's TOML may
   hold comments; with no CLI the installer prints the snippet and the path. `--print` prints every
   snippet, `--dry-run` shows the command.
3. **Print a deeplink** where a host has one (Cursor, VS Code).
4. **Write the absolute path of the launcher**, not `npx -y wachiman mcp`: GUI hosts on macOS do not
   inherit a shell `PATH`, and the first `npx` run downloads the package and Bun, which can exceed a
   host's startup timeout ([npm package](../features/npm-package.md)).
5. **Print the next step:** "run `wachiman doctor`" and "restart the host".

Snippets, as documented by hand in phase 1 (`wachiman` is the absolute launcher path):

```sh
claude mcp add --scope user wachiman -- wachiman mcp --wait 600
codex mcp add wachiman -- wachiman mcp
```

```toml
[mcp_servers.wachiman]
command = "wachiman"
args = ["mcp"]
tool_timeout_sec = 900
```

```json
{ "mcpServers": { "wachiman": { "command": "wachiman", "args": ["mcp"] } } }
```

The last form serves Cursor, Windsurf and `.mcp.json`; VS Code uses key `servers` with `"type": "stdio"`,
and Zed uses `context_servers`. Snippets for the other hosts, and the Cursor and VS Code deeplinks, are
written from each host's documented shape in phase 3 and verified in a real host first. README install
badges are phase 3 and are verified in a browser before they are committed.

### Testing

1. **Contract test (`bun test`, no model call).** A test client written in the test file spawns
   `wachiman mcp` against a temporary git repository. **Fake providers are found through `PATH`**: the
   test prepends a directory holding stub `claude`, `codex` and `agy` executables to the server's `PATH`,
   exactly as `src/local.test.ts` does (`PATH: ${s.bin}:${process.env.PATH}`). The server has no
   environment variable or argument that selects a binary, and the test asserts it: a planted
   `WACHIMAN_CLAUDE_BIN` names no binary, as the existing negative test in `src/local.test.ts` already
   requires of the CLI. For each era it checks the handshake or `server/discover`; `tools/list` (names,
   `inputSchema`, `outputSchema`, annotations, deterministic order); `tools/call` for each of the six
   tools; that stdout holds only valid JSON-RPC lines; that the child's environment has no
   `ANTHROPIC_API_KEY`; that the full `result` validates against the published schema; the progress line
   shapes; and that stdin closing ends the server and its child.
2. **Spend tests.** The call cap, the dollar cap with its reserve, the daily cap through the server's counter
   on `review` and `ask`, and the child's exit 3 on `review`, `busy` across two servers, **lock staleness (dead
   PID, reused PID with a different start time, expired heartbeat, two servers racing to take over
   the same stale record with exactly one winning, a record replaced between the staleness check and
   the takeover, a leftover takeover mutex, a heartbeat that finds the mutex busy and
   never overwrites a taker's record, an owner whose lock was replaced stopping its child with
   `reason: "lock_lost"`, its whole reserve counted even with a `partial` result, and the lock
   left in place, an exit-time removal that finds another server's record and leaves it, and the `busy` message naming the lock path)**, dedupe with a `partial` result
   excluded, cancellation (SIGINT then escalation), the soft deadline returning `running`, and
   `review_job` wait and cancel.
3. **Official SDK client, test-only** (only if open question 1 is approved): connects, lists and calls
   the tools, as an interoperability check on the hand-written layer.
4. **Inspector.** `npx @modelcontextprotocol/inspector` against `bun src/cli.ts mcp` by hand before each
   release, transcript saved.
5. **Smoke test in real hosts.** Claude Code, Codex and Cursor first; VS Code and one orchestrator (T3
   Code) second. Each run: install, `doctor`, a `review` of a small branch (about 34 seconds), one
   long enough to pass the soft deadline, a cancel, and a refusal at the cap. The record per host: the
   protocol era it spoke, whether progress showed, whether annotations changed the confirmation prompt
   and the working directory the server received. These answer the unknowns in section 2.

## 11. Impact on the engine

**None. `src/engine.ts`, `src/local.ts` and `src/local-ask.ts` are untouched by every phase 1 and phase 2
change.** The server is a new program that drives the existing CLI, so the engine's contracts hold
without a new test:

| Concern | Why the engine is unaffected |
| --- | --- |
| Review behavior | The child is `wachiman local` or `ask` with flags a developer could type. Prompts, batching, verification and the result schema are the CLI's |
| Subscription only, never a key | The CLI's own refusal still runs; the server also removes `ANTHROPIC_API_KEY` from the child's environment ([local review](../features/local-review.md#contracts)) |
| Local mode is local | No `gh`, no GitHub request, no new telemetry: the server's counters live under the Wachiman home and are never sent anywhere ([architecture](../architecture.md#invariants)) |
| Untrusted repository | The child keeps `--restricted`, `--strict-mcp-config` and its tool list. No flag that runs or fetches (`--exec`, `--allow-web-fetch`) is a tool input |
| Usage log and history | Written by the child, as for a CLI run. The server keeps only its own lock and spend counters under `mcp/` in the Wachiman home |
| Dependencies | None added to `package.json` ([runtime and dependencies](../features/runtime-and-dependencies.md)) |

**What the phase 1 implementation PR adds** (new files, all outside the engine): `src/mcp/` (the
protocol layer, the tool handlers, the child runner, the spend counters and the lock), a `mcp` entry in
the command table of `src/cli.ts` and its help text, `docs/features/mcp-server.md`, `docs/mcp.md` (the
hand-written snippets) and the contract tests. `src/cli.ts` gains the command's entry and nothing else, and `src` is already an
allowed top-level path of this repository.

**What would touch the engine later, and does not now:** a stable progress form on stderr (phase 0, a
small CLI change in `src/local.ts`), and letting `ask` read `WACHIMAN_LOCAL_DAILY_BUDGET_USD` so the
daily cap covers terminal runs and `ask` too. Both are optional and each is its own pull request.

## 12. Phased plan

Sizes are rough days of one developer, including tests and docs.

| Phase | Content | Size | Gate |
| --- | --- | --- | --- |
| 0 (optional) | CLI: a stable progress form on stderr (for example `--progress json`), and `local --estimate` printing the pre-call estimate with no model call | S, 1 to 2 days | none |
| 1 | `wachiman mcp` skeleton: protocol layer for both eras, `doctor`, `status`, `history`; contract test; hand-written snippets; smoke test of the read-only tools in Claude Code and Codex | M, 3 to 4 days | the era question (open question 2) |
| 2 | `review`, `review_job`, `ask`; the spend controls and the lock; cancellation; progress; the full contract and spend tests; smoke test in Claude Code, Codex and Cursor | L, 5 to 7 days | the owner confirms the default caps (open question 3) |
| 3 | `wachiman mcp install` for Claude Code, Codex, Cursor and VS Code; README links; the skill edit; then the other hosts | M, 3 to 4 days, then S each | **measure first**: build it only if phase 2 is used by a host other than Claude Code or Codex, or the owner wants the one-command install anyway |
| 4 | `loop` and the verdict tool, MCP prompts from the skill text, Tasks or elicitation if two hosts support them | M to L | the reopen conditions in section 9 |

## 13. The strongest argument against

Skills plus the CLI already work in any host that has a shell, which includes Claude Code, Codex, Gemini
CLI, opencode and the orchestrators built on them. The owner's tier list is mostly orchestrators that run
Claude Code or Codex, and those already read skills. CodeRabbit made the same choice: a CLI with an agent
output mode and a plugin, not an MCP server. Against that, MCP adds a long-running process, a protocol
that changed incompatibly within eight months, host timeouts that fight a minutes-long call, and a way
for a model to spend the subscription from one tool call. The real gain is narrow: hosts with no shell
or no skills (an editor's agent panel), structured results with finding ids that need no parsing, a
one-click install, and server-side caps a skill cannot enforce.

If the owner mostly uses Claude Code and Codex, the cheaper path is to improve the skills and add a
Claude Code plugin, and phase 3 is not worth it. That is why the plan has a measurement gate before it.
