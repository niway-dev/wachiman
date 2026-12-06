# Plan 2 — Experimental Codex and Gemini adapters

Status: audited at `8b3da39d`. PR 2a adds Codex instruction rendering and a measured command limit.
PR 2b adds Gemini API support. Native execution for Adaptive Patrol belongs to PR 4b after the
provider's child-isolation gate. `wachiman local` is the first caller for each new experiment.

## Provider capability and task contract

Keep `ProviderAdapter.run` as the call boundary. Use a conservative, version- and auth-aware
`capabilities.nativeSubagents` when the engine gains a native path. Its default is false. An adapter
may advertise additional enforced limits once the engine uses them. A limit on simultaneous
children, a limit on total children, a command cap, a wall timeout and a soft USD cap are distinct.

A native `SubagentSpec` names the role, description, task, read-tool subset and optional model tier.
The adapter must enforce the requested subset or decline native execution before any paid call.
Disabled or unsupported native requests are either rejected explicitly or sent to the selected
engine fallback before the first call. Report the effective arm. Keep model and effort fixed in
the first comparisons. Validate model availability and a known price before adding mixed tiers.

## PR 2a — Codex

1. **Instructions.** With installed `codex exec --strict-config` 0.174.0 and a loopback Responses
   mock, `model_instructions_file` and `developer_instructions` both put their respective text on
   the request. Use the former with an adapter-owned scratch file for replacement base instructions.
   Reserve the latter for additional developer or role instructions. Assemble the shared user
   context first and keep absolute locations in the suffix. Validate recognized fields and record
   the effective instruction text in a mock test.
2. **Command limit.** `exec --help` has no turn-limit option. Strict config rejects `max_turns`
   and `agents.max_turns`. Consume JSONL incrementally, with complete-line buffering, cancel on
   the allowed number of observed command starts, and keep an independent wall-clock timeout.
   `turn.completed` is a terminal event for the whole user turn. A count of command events is
   a proxy for part of the work. Name the result and log accordingly. Distinguish a deliberate
   limit stop from crashes, truncated JSONL, and timeouts. Reap the process and children and
   report `costKnown: false` when the stream has incomplete usage. Test chunk boundaries, duplicate
   events, a partial last line, cancellation and partial accounting. Never advertise a hard turn
   or USD cap from this proxy.
3. **Keep delegation disabled.** On 0.174.0 `multi_agent` is deprecated. The tested configuration
   keys are `agents.enabled` and `agents.max_concurrent_threads_per_session`; the latter limits
   concurrency. Test `agents.enabled=false` on the pinned CLI before relying on the off-state.
   Preserve isolated cwd/homes, approval never, read-only sandbox, disabled web search, empty shell
   inheritance, `shell_snapshot` and `unified_exec` disabled, and the current feature deny list.
4. **Native qualification for PR 4b.** Versioned source clones the parent's effective config and
   reapplies runtime permissions. The audit's loopback run saw the parent only. Require a parent
   and actual child fixture on macOS and Linux that asserts effective sandbox, approval, web,
   environment, model/tool roles, and the absence of head instructions, writes and credential
   exposure. Use only adapter-owned role files. Read-only access can still reach user-readable
   files, including the copied local sign-in. Do not widen the existing credential boundary or
   enable a child whose tool access cannot be constrained. Compare actual request prefixes and
   cache usage; cache-key lineage alone does not establish a cache hit.

See [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference),
[0.174.0 child configuration](https://raw.githubusercontent.com/openai/codex/rust-v0.174.0/codex-rs/core/src/agent/child_config.rs),
and the [local Codex ADR](../adr/0073-the-local-review-may-run-on-the-signed-in-codex-behind-an-experimental-switch.md).

## PR 2b — Gemini API first

Ship an explicit opt-in local route using the Gemini Developer API and `GEMINI_API_KEY`. Define
Vertex AI as a separate auth and endpoint mode, qualified before enabling it. Reuse `fetch` and
existing schema validation according to the [Bun dependency ADR](../adr/0002-typescript-on-bun-zero-dependencies.md).
Start without explicit caching. Enable `CachedContent` only on verified model/endpoint combinations
and on requests meeting their minimum size. Include create, storage and cleanup in cost and
failure handling. Gemini 4 and the Interactions API currently offer implicit caching only.
A Gemini API request is a single engine-scheduled call.

- Preserve the static instructions and shared context according to the selected endpoint's schema.
  Validate structured final output. Check the selected model's support for combining function calls
  with structured responses. Budget any separate final structured response explicitly.
- Implement a bounded read/glob/grep loop with no shell or provider-executed web tools. Use
  `repoFileResolver` and constrained traversal for regular files under expressly named read roots.
  Reject traversal, outbound links, symlinked subtrees and internal credential paths. Bound file
  bytes, result count, elapsed time and provider invocations, including retries. Test each tool.
- Maintain deterministic usage reporting. Check accrued spend between turns and reserve room for
  the next request. The cost of an already submitted request can exceed its estimate. Abort on
  timeout, preserve completed usage, and mark incomplete usage unknown. Validate leakage using
  the credential and appropriate key patterns without logging credential values.

### Future Gemini CLI experiment

Google ended Gemini CLI access for individuals, AI Pro and AI Ultra on June 18, 2026. The official
CLI remains a candidate for eligible Standard/Enterprise accounts and paid API-key routes.
The installed-temporarily 0.72.0 help confirmed `-p`, `--output-format json`, `--sandbox`,
`--approval-mode plan` and `--policy` / `--admin-policy`. Use isolated `HOME` and
`GEMINI_CLI_HOME`, disable extensions and MCP in admin settings, and disable automatic context
discovery from the added roots. Verify those settings against the pinned binary. Use default-deny
policy with explicit file/search tools. `--allowed-tools` is deprecated and only controls
confirmation. Add `GEMINI.md`, settings, extensions and MCP sentinels. Test both parent and
child, including credentials and paths. Treat `--output-format json` as a CLI envelope requiring
validation of the model's response. Keep CLI and native Gemini off until those gates pass.

See the [transition announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/),
[headless reference](https://geminicli.com/docs/cli/headless/),
[configuration](https://geminicli.com/docs/reference/configuration/),
[policy engine](https://geminicli.com/docs/reference/policy-engine/) and
[Gemini cache support](https://aistudio.google.com/docs/caching).

## Credential and data boundaries

| Provider | Local experiment | GitHub or CI | Restrictions |
| --- | --- | --- | --- |
| Claude | Official CLI and isolated Wachiman profile, operator's sign-in | `ANTHROPIC_API_KEY` or personal `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` under the CI subscription ADR | Keep token precedence and no silent fallback to a key. No OAuth extraction or proxying. |
| Codex | Official signed-in CLI behind `WACHIMAN_EXP_LOCAL_CODEX=1`, with the isolated sign-in described in the local Codex ADR | `OPENAI_API_KEY` passed by the adapter as `CODEX_API_KEY` | Keep personal `auth.json` out of CI. |
| Gemini | PR 2b Developer API with explicitly selected key. Future isolated official CLI only with an eligible account or paid key. | Explicit API key or qualified Vertex auth, after CI integration is enabled | No exported CLI OAuth. Follow service, billing and data-handling terms. Keep sensitive, confidential and personal data out of Unpaid Services under the Gemini API terms. |

See the [local subscription ADR](../adr/0019-a-review-core-behind-source-and-sink-ports-and-a-local-subscription-mode.md),
[Claude CI token ADR](../adr/0037-the-actions-review-can-run-on-a-claude-code-subscription-token.md),
[Gemini CLI terms](https://geminicli.com/docs/resources/tos-privacy/) and
[Gemini API terms](https://aistudio.google.com/docs/terms).

## PR acceptance

Each PR must pass contract tests using dummy credentials with stub binaries or loopback mocks,
plus isolation tests for its declared tool surface. Validate schemas, auth mode, request bytes,
usage, leaks, timeout, and request cancellation. Keep existing defaults and behavior intact. PR 4b
first qualifies Claude native `--agents` with the same restricted tool and directory controls as
the parent. Subagent launch, failure, count, usage and output must be observable in its mock
fixture. Paid smoke tests follow separate authorization and use bounded, fixed inputs.
