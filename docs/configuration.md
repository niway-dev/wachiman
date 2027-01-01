# Configuration reference

Every setting Wachiman reads, where it comes from, what it defaults to and what it changes. For a
first install read [install.md](install.md) instead; this page is for looking things up.

This page describes the code on the `main` branch. Some settings here are newer than the first
release, and each is marked with the release that added it. **New in v1.4.0:**
[reasoning effort](#reasoning-effort), the turn cap and call timeout, and `review_on_push`.
**New in v1.5.0:** the per-pull-request ceiling (`auto_budget_usd`), the thread-reply run
(`threads_budget_usd`) and the `WACHIMAN_TRIGGER` variable. Later releases added more; the
tables name the release where it is known. If your caller holds an exact tag, check
`src/config.ts` and `.github/workflows/review.yml` at that tag. Wachiman is advisory: no setting
here makes a review approve, request changes or block a merge.

- [Where settings come from](#where-settings-come-from)
- [Reusable workflow](#reusable-workflow): [inputs](#inputs), [secret](#secrets),
  [permissions](#permissions), [when each job runs](#when-each-job-runs)
- [Engine settings](#engine-settings) (`WACHIMAN_*`), including [reasoning effort](#reasoning-effort), [review modes](#review-modes) and the [turn cap and call timeout](#turn-cap-and-call-timeout)
- [Other environment variables](#other-environment-variables)
- [Mentions and commands](#mentions-and-commands)
- [Budgets](#budgets)
- [Batches and excluded files](#batches-and-excluded-files)
- [Providers and models](#providers-and-models)
- [Claude Code installer](#claude-code-installer)
- [Repository files](#repository-files)
- [Not configurable](#not-configurable)
- [Validation and errors](#validation-and-errors)

## Where settings come from

| Surface | Who sets it | What it controls |
| --- | --- | --- |
| Caller workflow: `with:` and `secrets:` | The repository that installs Wachiman | Everything the [reusable workflow](#reusable-workflow) accepts. The workflow turns the inputs into `WACHIMAN_*` environment variables for the engine. |
| Environment variables | Whoever runs the CLI directly, or a copied install | The [engine settings](#engine-settings) and [other variables](#other-environment-variables). Three of them (`DRY_RUN`, `EXCLUDE`, `PRICE_PER_MTOK`) have no reusable-workflow input. |
| Home config: `~/.wachiman/config.json` (`version: 1`) | The developer, in their home directory (`WACHIMAN_HOME`) | Claude profiles and repository bindings ([accounts](features/accounts.md)), plus additive optional local-only `providers`, `roles` (`verifier`, `squadSpecialist`, `k9`) and `fallback` (`{ provider, model?, effort? }`). Shape and unknown keys are strict; provider membership is checked when local roles resolve; `fallback` reruns a primary `quota` stop once on the configured provider. Never read from `.wachiman.yml`. |
| `.wachiman.yml` at the repository root | The repository | `model`, `verifier_model`, `effort` and `mode` (read from the base commit, and only where no input or variable set them), `paths` (the repository's own path rules) and `review` (opt-in review behaviors, off unless turned on), both always read from the base commit, and the metadata `kind`. See [The settings file](#the-settings-file-wachimanyml). |
| Instruction files in the repository | The repository | What the reviewer is told to look for. They are not settings. See [Repository files](#repository-files). |

Rules that hold everywhere:

- Settings are read once, when the process starts. The only file that sets anything is
  `.wachiman.yml` at the repository root, and only `model`, `effort`, `mode`, `paths`, `memory` and `review`; it is read from the
  base commit, so a pull request cannot change its own review through it. There is no per-directory
  file and no per-pull-request override.
- A pull request's title, body or comments cannot change a setting. The caller file can, and on
  `pull_request` events GitHub reads it from the pull request's own merge commit, so anyone who can
  push a branch to the repository can edit it. [SECURITY.md](../SECURITY.md) says what that implies.
- The old `CLAUDE_REVIEW_X` names were removed in v2.0.0 and are ignored with a notice. See [Removed names](#removed-names).

## Reusable workflow

`.github/workflows/review.yml`, called from your caller file (the template is
[`templates/wachiman-review-caller.yml`](../templates/wachiman-review-caller.yml)). It has three jobs: an
automatic review (`review`), a thread-reply run started by the operator's reply in a review thread
(`threads`) and an on-demand run started by a comment (`on-demand`).

### Inputs

Only `operator` is required. Values you do not set take the default shown. Each input reaches the
engine through the environment variable in the third column; those variables are described under
[Engine settings](#engine-settings).

| Input | Type | Sent to | Default | What it changes |
| --- | --- | --- | --- | --- |
| `operator` | string, required | `WACHIMAN_OPERATOR` | none | One GitHub login, or a comma-separated list of GitHub logins with no spaces (for example `alice` or `alice,bob`), whose comments can start an on-demand run, reply in threads and approve memory. Each login may contain letters, digits, `_` or `-`. Both jobs fail early while it is empty, contains whitespace, has an empty comma-separated entry, or has a template placeholder (`EDIT…`, `your-github-login`, checked per login and compared case-insensitively). This is true of the automatic job too, even though it never compares the operator to anyone. |
| `mention` | string | `WACHIMAN_MENTION` | `/wachiman` | The command word the on-demand job listens for, next to `/wachiman`, `/wachi` and `@claude`, which always work. See [Mentions and commands](#mentions-and-commands). |
| `budget_usd` | number | `WACHIMAN_BUDGET_USD` | `10` | Total for one review invocation, across all its batches and retries. A safety fuse against a runaway run, not the way to steer spend: the limit to steer by is `max_daily_runs`. Not a monthly or per-pull-request limit: that is `auto_budget_usd`. A review whose estimate is above the room is skipped until the operator approves a budget for that head ([the room gate](costs.md#the-room-gate)); one that started and stopped short records the files it did not reach, and the next push reviews them. See [Budgets](#budgets) and [Incremental reviews](cli.md#incremental-reviews). |
| `auto_budget_usd` | number | `WACHIMAN_AUTO_BUDGET_USD` | `20` | The most **all automatic runs on one pull request** may spend together: the first review, push reviews and thread-reply runs ([spend limits](features/spend-limits.md)). **New in v1.5.0.** The engine sums it from the cost line of its own signed review footers marked automatic, so it needs no server. A run starts with at most what is left; at the ceiling it posts one notice and stops. The operator's `/wachiman review` is not limited by it. A number greater than 0. See [Budgets](#budgets). |
| `max_daily_runs` | number | `WACHIMAN_MAX_DAILY_RUNS` | `20` | **New in v2.0.0.** The most automatic review runs that may start on one UTC day in the repository: the first review of a pull request and push reviews. The count is read from GitHub with the job's own token, so the caller must grant `actions: read`, and no other server is called. At the limit one short notice is posted per day and automatic runs stop until 00:00 UTC. The operator's `/wachiman review` and `--force` ignore it. A failed read lets the run go ahead with one warning. `0` is unlimited. A whole number, 0 or more. See [costs.md](costs.md#the-daily-run-limit). |
| `approve_max_usd` | number | `WACHIMAN_APPROVE_MAX_USD` | `20` | **Since 1.22.0** ([room gate](features/room-gate.md#decisions)). The most the operator may approve for one head with `/wachiman review --budget N --head <sha>`. A skipped review offers the command only when the budget it needs is at or below this; otherwise the comment says to raise this or to review paths. A finite number greater than 0. See [how to approve a budget](costs.md#how-to-approve-a-budget). |
| `threads_budget_usd` | number | `WACHIMAN_THREADS_BUDGET_USD` | `0.25` | The cap given to the one provider call of a thread-reply run. **New in v1.5.0.** The run also counts against `auto_budget_usd`. See [Thread replies](reviews.md#reply-to-a-finding). |
| `batch_budget_usd` | number | `WACHIMAN_BATCH_BUDGET_USD` | `0`: the engine picks `1.5`, or `5` with the [one-reader default](features/patrol.md#one-reader) | The cap given to each provider call (a batch's first call and its retry each get one). |
| `answer_budget_usd` | number | `WACHIMAN_ANSWER_BUDGET_USD` | `1` | The cap given to the one call that answers a question. Separate from `budget_usd`. |
| `ledger_url` | string | `WACHIMAN_LEDGER_URL` | empty | Base URL of a spend ledger that keeps a daily and a weekly limit across repositories ([costs.md](costs.md#the-spend-limit)). Empty: no ledger call of any kind, no token request, nothing changes. Must start with `https://` (a usage error otherwise; `http://localhost` and `http://127.0.0.1` are allowed for tests), because the job's OIDC token is sent to it. Trailing slashes are dropped, and the token's audience is the result: it must equal the service's `LEDGER_AUDIENCE` exactly. Set it only when calling `wachiman-platform.yml` with `id-token: write` ([install.md](install.md#optional-enroll-in-a-spend-ledger)); from `review.yml` the run stops and says so. Outside GitHub Actions (`GITHUB_ACTIONS` is not `true`, as on a laptop where the variable only serves `wachiman ledger`) the engine skips the ledger and the review runs, with one stderr line saying so. The service's HTTP contract is [ledger-api.md](ledger-api.md). |
| `daily_budget_usd` | number | `WACHIMAN_DAILY_BUDGET_USD` | `0` | A stricter daily number for this repository, in USD, sent to the ledger with each run. It never raises the account's own limit. In the workflow, `0` means unset; the environment variable must be unset or positive (the engine rejects `0`, exit 2). Used only with `ledger_url`. |
| `weekly_budget_usd` | number | `WACHIMAN_WEEKLY_BUDGET_USD` | `0` | The same, per week (weeks start on Monday, UTC). In the workflow, `0` means unset; the environment variable must be unset or positive. Used only with `ledger_url`. |
| `limit_mode` | string | `WACHIMAN_LIMIT_MODE` | `fail` | What a limit refusal does to the job, after the comment says which limit was reached: `fail` ends the job red with exit code 3, `notice` keeps it green. Not-linked, rejected-identity and missing-permission stops always exit 3. Used only with `ledger_url`. |
| `limit_bypass` | boolean | `WACHIMAN_LIMIT_BYPASS` | `false` | Skip the ledger for this repository, at its own risk: no reservation, no record. The review footer says the limit was bypassed. |
| `ledger_unavailable` | string | `WACHIMAN_LEDGER_UNAVAILABLE` | `run` | When the ledger cannot be reached (a network error, a timeout, a 5xx or a 429; any other unexpected answer is a wrong `ledger_url` and always stops the run): `run` reviews under the normal budgets, says the run was not counted and tries to record it afterwards; `stop` ends the run with exit code 3 before any model call. Not used for configuration errors, which always stop. |
| `askers` | string | `WACHIMAN_ASKERS` | `operator` | Who may ask a question by comment: `operator` (only the operator) or `write` (also a collaborator with admin, maintain or write permission, which GitHub checks on each question). With `write` the thread and on-demand jobs also start for a collaborator's comment that starts with the command word. A collaborator's `review` is refused. See [Questions from collaborators](cli.md#questions-from-collaborators). |
| `ask_ceiling_usd` | number | `WACHIMAN_ASK_CEILING_USD` | `3` | The most all questions from people other than the operator may spend on one pull request. The operator's questions are not limited. Used only with `askers: write`. |
| `batch_lines` | number | `WACHIMAN_BATCH_LINES` | `0`: the engine picks `1000`, or `5000` with the [one-reader default](features/patrol.md#one-reader) | Changed lines (additions plus deletions) per batch. A whole number. |
| `batch_chars` | number | `WACHIMAN_BATCH_CHARS` | `0`: the engine picks `140000`, or `400000` with the [one-reader default](features/patrol.md#one-reader) | Characters of diff per batch. A whole number. |
| `model` | string | `WACHIMAN_MODEL` | empty | The model name passed to the provider. Empty means not set here: the engine then uses `model` from [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit, else the provider's default (`claude-opus-5-6` for `claude-code`, `gpt-6.1-sol` for `codex`, `gemini-4-neon` for `antigravity`, `opencode-go/deepseek-v4.1-flash` for `opencode`, `opencode/deepseek-v4.1-flash-free` for `opencode-free`). A value set here always wins. |
| `effort` | string | `WACHIMAN_EFFORT` | empty | Reasoning effort: `low`, `medium`, `high`, `xhigh` or `max`. Empty means not set here: the engine then uses `effort` from [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit, else `high`. A value set here always wins. **New in v1.4.0; v1.3.0's workflow has no such input.** Sent to the engine by every job and used by all providers. See [Reasoning effort](#reasoning-effort). |
| `mode` | string | `WACHIMAN_MODE` | empty | The review mode. `patrol` is the only mode; `patrol-v2` and `detective` are retired words that read as `patrol` with one notice. Empty means not set here: the engine then uses `mode` from [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit, else `patrol`. A value set here wins over the file, and a `/wachiman review --mode patrol` comment wins over it for one review. **New in v1.23.0; older releases of the workflow have no such input and GitHub rejects the caller.** See [Review modes](#review-modes). |
| `verify` | boolean | `WACHIMAN_VERIFY` | `true` | After the batches, one more call tries to refute every finding above `info`; a finding is dropped only when the verifier names a disproof whose path and line exist at head, and one it cannot confirm is posted at `low` confidence. **New in v1.10.0, on by default since v2.0.0 ([the version 2 defaults](research/2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off)); set `false` to turn it off.** ([verification](features/verify.md)) Runs on automatic reviews and `/wachiman review`, not on thread replies. |
| `verify_budget_usd` | number | `WACHIMAN_VERIFY_BUDGET_USD` | `1` | The verifier's reserve, taken out of `budget_usd` before the batches run, at most half of it. The verifier gets this plus whatever the batches did not spend. Counts against `auto_budget_usd` like any call. |
| `context_lsp` | string | `WACHIMAN_CONTEXT_LSP` | `auto` | The language server of the [context graph](features/context-graph-lsp.md#decisions). `auto` starts none in CI, `off` never starts one, and `on` installs the pinned `typescript-language-server` into `~/.wachiman/tools/lsp` in a workflow step before the review (cached between runs, `bun add --exact --ignore-scripts`, a failed install only warns and the review runs on tree-sitter alone) and lets the graph start it on TypeScript changes. The server runs on the pull request's content with a scrubbed environment and a `tsserver.js` from outside the checkout ([on-your-machine.md](on-your-machine.md)). Any other value is a usage error (exit 2). `gopls` is never installed. |
| `pr_confidence` | boolean | `WACHIMAN_CONFIDENCE` | `false` | PR Confidence ([feature doc](features/pr-confidence.md#decisions), [page](pr-confidence.md)): a full review of a pull request lists the claims in its title and body with one more small call, grades the change against them and writes the grade between two markers at the top of the description. On each push that starts a review run (`synchronize`, with `review_on_push` on and the pull request not a draft), a step that makes no model call first sets that block to `cannot say` for the commit under review. Needs the `pull-requests: write` permission the review job already has. `wachiman local` ignores it; `wachiman local --confidence <file>` grades one change instead ([page](pr-confidence.md#grade-a-pull-request-on-your-laptop)). Off by default. |
| `memory_proposals` | boolean | `WACHIMAN_MEMORY_PROPOSALS` | `true` | On by default since v2.0.0. Let a thread reply propose an entry for the [repository memory](cli.md#memory) when the operator's latest reply in the thread is an instruction with a reason. The reply shows the exact entry text and its id and says how to approve it; this job writes nothing and its token stays `contents: read`; the operator's approval is acted on by the separate `wachiman-memory.yml` workflow. The thread run sends the model one more optional field and a paragraph of instructions only when this is on, so with it set to `false` the prompt and the schema are unchanged. Only the operator's own reply can lead to a proposal. The reply counts toward the two replies Wachiman writes in a thread. See [Capturing memory in Actions](cli.md#capturing-memory-in-actions-layer-5). |
| `verifier_model` | string | `WACHIMAN_VERIFIER_MODEL` | empty | The verifier's model. It runs at `WACHIMAN_VERIFIER_EFFORT` (default `medium`), whatever `effort` says. Empty means not set here: the engine then uses `verifier_model` from [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit, else the selected provider's default (`claude-sonnet-5-5` for `claude-code`, `gemini-4-neon` for `antigravity`, `opencode-go/deepseek-v4.1-flash` for `opencode`, `opencode/deepseek-v4.1-flash-free` for `opencode-free`, none for `codex`). A value set here always wins. Set `claude-opus-5-6` if you want a heavier verifier check. |
| `ranker` | string | `WACHIMAN_RANKER` | empty | `jev` ranks the Consider findings with TypeSafe's Jev: likely minor ones are collapsed under "Probably minor" and the others are ordered by score. Empty means not set here: the engine then uses `ranker` from [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit, else off. Needs the `TYPESAFE_API_KEY` secret, and a finding's code goes to `api.typesafe.ai`. See [The finding ranker](#the-finding-ranker). |
| `max_turns` | number | `WACHIMAN_MAX_TURNS` | `0`: the engine picks `40`, or `80` with the [one-reader default](features/patrol.md#one-reader) | Most agent turns one provider call may take. A whole number. **New in v1.4.0.** Sent as `--max-turns` to Claude Code and as the session agent's `steps` cap to OpenCode. A call that reaches the cap and still gives no answer is reported, and its files get one retry. See [Turn cap and call timeout](#turn-cap-and-call-timeout). |
| `call_timeout_s` | number | `WACHIMAN_CALL_TIMEOUT_S` | `900` | Wall-clock seconds one provider call may run before the process is killed. A whole number. **New in v1.4.0.** Keep it well under the job's 30-minute limit. See [Turn cap and call timeout](#turn-cap-and-call-timeout). |
| `on_provider_unavailable` | string | `WACHIMAN_ON_PROVIDER_UNAVAILABLE` | `warn` | What a run does when the Anthropic account rejects every call (no credit or spend limit, a rejected key, a rate limit that persists after one retry). `warn` posts a "Not reviewed" notice with the provider's message and passes the check; `fail` posts it and fails the check, which blocks a merge only when branch rules require that check. Any other value is a usage error. Errors the engine cannot classify always fail. See [troubleshooting](troubleshooting.md). |
| `provider` | string | `WACHIMAN_PROVIDER` | `claude-code` | Selects the adapter. The workflow installs the selected CLI and passes its credentials: `claude-code` (default) uses `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`; `opencode` installs the pinned OpenCode binary and uses `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY` (see [OpenCode CI authentication](providers/opencode.md#ci-authentication-and-the-reusable-workflow)). Setting `codex` fails before any call (the default `model` has no Codex price, and the Codex binary and key are not provided). `antigravity` (on the signed-in `agy`) and `opencode-free` (zero-login on OpenCode's free tier) are available from the CLI only, in `wachiman local` and `wachiman ask`; `opencode` is also available there ([providers/codex.md](providers/codex.md), [providers/antigravity.md](providers/antigravity.md), [providers/opencode.md](providers/opencode.md), [providers/opencode-free.md](providers/opencode-free.md)). With a `ledger_url` in `wachiman-platform.yml`, only `claude-code` is accepted (OIDC token guard); use `review.yml` for OpenCode. |
| `claude_code_version` | string | installer `CLAUDE_CODE_VERSION` | `2.1.358` | The exact Claude Code version downloaded. See [Claude Code installer](#claude-code-installer). |
| `claude_code_sha256` | string | installer `CLAUDE_CODE_SHA256` | empty | SHA-256 of the Claude Code binary for the runner's platform (`linux-x64` on `ubuntu-latest`, `linux-arm64` on an arm64 runner). Empty means the installer reads the expected hash from the publisher's manifest. |
| `opencode_version` | string | installer `OPENCODE_VERSION` | `2.6.6` | The exact OpenCode version downloaded when `provider: opencode`. See [OpenCode installer](#opencode-installer). |
| `opencode_sha256` | string | installer `OPENCODE_SHA256` | empty | Optional SHA-256 of the OpenCode platform tarball. Empty means the installer verifies npm's published `dist.integrity` (SHA-512); set it to pin the tarball independently. |
| `bun_version` | string | `oven-sh/setup-bun` | `1.5.0` | The Bun version the engine runs on. Not an engine setting. CI in this repository pins Bun separately. |
| `skip_branch_prefixes` | string | the automatic job's first gate step | `release-please--` | Comma-separated head-branch prefixes whose pull requests the automatic job does not review. Spaces are removed; empty entries are ignored, so an empty value skips nothing. It has no effect on the on-demand job. |
| `runs_on` | string | every job's `runs-on` | `ubuntu-latest` | The runner label the three jobs run on. Set it to run the review on a self-hosted or routed runner: a machine label, or the label a relay job in the caller hands over (`runs_on: ${{ needs.relay.outputs.runner }}`). The runner must be Linux, x64 or arm64; the Claude Code and ripgrep installers pick the binary for its architecture. One label serves all three jobs, because each event starts at most one of them. See [runtime and dependencies](features/runtime-and-dependencies.md#decisions). |
| `review_on_push` | boolean | the automatic job's `if:` condition | `true` | Review each push (`synchronize`) to an open pull request, only the commits new since the last review, plus the files a partial review did not reach ([reviews on push](features/review-on-push.md)). **New in v1.4.0.** It needs `synchronize` in the caller's `pull_request` types (the templates have it); the workflow cannot add a trigger. Each push can spend up to `budget_usd`. Set `false` to review only on open, ready for review and `/wachiman review`. It has no effect on the on-demand job or the thread-reply job. From v1.5.0 each push also counts against `auto_budget_usd`. See [reviews.md](reviews.md#reviews-on-push). |
| `push_debounce_seconds` | number | the wait step of the `review` job | `180` | Seconds a push (`synchronize`) sleeps before any model call. A newer push does not cancel a running review, because its calls are already paid: GitHub keeps one pending run, which reviews what changed since the last reviewed commit. When the sleep ends, a run whose head was overtaken by a newer push stops before any model call, so a burst of pushes is reviewed once. `opened`, `ready_for_review`, the thread-reply job and the on-demand job never wait. `0` disables the wait. The wait counts toward the job's 30 minute limit and uses runner minutes. See [reviews.md](reviews.md#reviews-on-push). |

The copy-the-files template ([setup-copy.md](setup-copy.md)) has no inputs: its `review` job has the same wait step, driven by the workflow-level variable `WACHIMAN_PUSH_DEBOUNCE_SECONDS` (default `180`, `0` disables). The engine does not read it.

Numeric inputs that the engine rejects (negative, not a number, a fraction for `batch_lines`,
`batch_chars`, `max_turns` or `call_timeout_s`, or zero where zero has no meaning of its own) fail the run
with the message shown under [Validation and errors](#validation-and-errors).

Defaults in `review.yml` and in `src/config.ts` are kept in sync by hand. Where they differ, the
workflow's value wins, because the workflow passes its inputs. `batch_budget_usd`, `batch_lines`,
`batch_chars` and `max_turns` are the exception: at their default, `0`, the workflow passes nothing, so the
engine picks the limit for the final model. A value you set always wins. `call_timeout_s` is still
passed as 900 seconds: the raised 1,500 of the one-reader default would leave too little of the job's 30 minutes.
A thread reply is not a review: it keeps 40 turns unless `max_turns` is set.

### Secrets

| Secret | Required | Used for |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | one of the two | A Console API key. Passed to the engine, which gives it to Claude Code. It pays for the review, billed per token. |
| `CLAUDE_CODE_OAUTH_TOKEN` | one of the two | A token from `claude setup-token`. Passed to the engine, which gives it to Claude Code. The review runs on the Claude subscription of the person who made it. See [install.md](install.md#review-on-a-claude-subscription). |
| `OPENCODE_AUTH_JSON` | optional, `provider: opencode` | An OpenCode subscription export from `opencode auth export --standalone opencode`. Passed to the engine, which imports it per call into a `0o700` scratch data home through stdin (`opencode auth import --standalone`), verifies it and removes the scratch directory. Wins over `OPENCODE_API_KEY` when non-empty; never falls back to the key. |
| `OPENCODE_API_KEY` | optional, `provider: opencode` | An OpenCode Console API key, used when `OPENCODE_AUTH_JSON` is empty. Passed with isolated scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`. |

There is also an optional secret, `TYPESAFE_API_KEY`: your own TypeSafe key for [the finding ranker](#the-finding-ranker). It reaches only the steps that run a review and never the reviewing agent. Without it, the ranker does nothing, and the review says so in one line.

The Claude Code secrets are the ones a Claude review needs, and neither is required by the
workflow itself: the engine fails before any call when it finds neither. The caller chooses by
which `secrets:` lines it passes; there is no input for it. If the token is present, the agent
gets the token and never the key, even when both are passed. A call the subscription refuses is
never retried with the key. On a subscription, the dollar figures the review shows are
API-price estimates, not charges, and the `wachiman-cost` line carries `"auth":"oauth-token"`.
For `provider: opencode`, both OpenCode secrets are optional as well; with neither set, preflight
stops naming both `OPENCODE_AUTH_JSON` and `OPENCODE_API_KEY`. See
[OpenCode](providers/opencode.md#ci-authentication-and-the-reusable-workflow).

The `GH_TOKEN` the engine uses is the run's own `github.token`; you do not pass it. There is no
input for a different token, an OpenAI key or a base URL.

### Permissions

Each job declares what it needs. GitHub does not let a reusable workflow have more than the
caller allows, so the caller's `permissions:` must grant at least this (the template grants
`contents: read, pull-requests: write, issues: read`). If the caller grants less, GitHub refuses
to run the job.

| Job | `contents` | `pull-requests` | `issues` |
| --- | --- | --- | --- |
| `review` (automatic) | read | write | not requested |
| `threads` (thread replies) | read | write | not requested |
| `on-demand` | read | write | read |

Capturing memory in Actions adds a separate workflow, `wachiman-memory.yml`, with one job, `remember`,
that holds `contents: write` and `pull-requests: write`: it is the only job that writes to your repository,
and it calls no model. The review workflow's jobs above stay at `contents: read`. See
[Capturing memory in Actions](cli.md#capturing-memory-in-actions-layer-5), including the repository setting
"Allow GitHub Actions to create and approve pull requests" that opening its draft pull request needs.

`wachiman-platform.yml` is the same workflow with one more permission: each of its jobs also holds
`id-token: write`, which the engine uses to ask the spend ledger for a GitHub OIDC token. A caller
that uses it must grant `id-token: write` in its own job as well, because a called workflow cannot
hold a permission its caller did not grant. Callers of `review.yml` need nothing new. The file is
generated from `review.yml` by `scripts/generate-wachiman-platform.ts`, and a test fails when the two
differ. The old name `review-platform.yml` still works: the generator writes it as an identical alias, so a caller pinned to a release that contains it needs no change. See [install.md](install.md#optional-enroll-in-a-spend-ledger).

### When each job runs

| | `review` (automatic) | `threads` (thread replies) | `on-demand` |
| --- | --- | --- | --- |
| Event | `pull_request` | `pull_request_review_comment` (created) | `issue_comment` on a pull request |
| Runs when | The pull request is not a draft, its head is in the same repository (not a fork), and the actor is not `dependabot[bot]`. The caller's `on:` decides which activity types arrive; the templates list `opened`, `ready_for_review` and `synchronize`. For a `synchronize` (a push) the input `review_on_push` must also be `true`. | The comment is a reply (`in_reply_to_id` is set), its author's login is one of the comma-separated `operator` logins and is not a bot, and the pull request's head is in the same repository. Anyone else's reply starts a job that GitHub shows as skipped, before any paid step. | The commenter's login is one of the comma-separated `operator` logins and the comment body contains `mention`, `/wachi` or `@claude` (a substring check, see [Mentions and commands](#mentions-and-commands)). |
| Then the engine | Reviews, within `auto_budget_usd` for the pull request. | Exits without a model call unless the head was already reviewed; then answers every Wachiman thread that waits for an answer. Counts against `auto_budget_usd`. | Reviews or answers, never limited by `auto_budget_usd`. |
| Skips | A head branch starting with a `skip_branch_prefixes` entry. The job still starts and fails first if `operator` is invalid. | A fork pull request (by its `if:`). It has no draft, Dependabot or branch-prefix gate: a head that was never reviewed has nothing to answer, and the engine exits. | A fork pull request: the job stops with an error before reading the head. It has no draft, Dependabot or branch-prefix gate. |
| Checks `operator` | Only that it is set | That it is valid, the login membership above, and again in the engine | That it is valid, and the login membership above |
| Time limit | 30 minutes | 30 minutes | 30 minutes |
| Concurrency | One group per pull request, **never cancelling** a running review: GitHub keeps one pending run, which reviews what changed since the last reviewed commit | One group per pull request, **never cancelling**: a reply must not cancel the review of a push. GitHub keeps one pending run per group, and a run answers every pending thread, so a dropped pending run loses nothing | Operator comments containing `review` share one cancelling group per pull request; other operator comments and collaborator questions use a separate non-cancelling `-ask` group |

The three jobs use separate concurrency groups. A comment-started run does not cancel an automatic
review, and an automatic review does not cancel a comment-started run, so both can run at once on
the same pull request, each with its own budgets. A cancelled run (an operator comment containing `review` replaced by a newer one, or one ended by hand) posts nothing
further, but calls it had already made may have spent money; that spend is in no footer, so
`auto_budget_usd` does not count it.

The `threads` job exists only if the caller listens to `pull_request_review_comment: created`. The
templates do; a caller written earlier must add it ([upgrading.md](upgrading.md)).

## Engine settings

These are read by `loadConfig` in `src/config.ts`. The reusable workflow sets the ones with an
input; for the CLI you set them in the environment. The "Provider" column says where a setting
applies.

| Variable | Type | Default | Valid values | What it changes | Provider |
| --- | --- | --- | --- | --- | --- |
| `WACHIMAN_OPERATOR` | string | empty | One GitHub login, or comma-separated logins with no spaces (`alice` or `alice,bob`) | Who may command the tool: the exact, case-insensitive logins listed, never a substring. `comment` and `threads` refuse to run (exit 1) while it is empty, contains whitespace, has an empty entry, or has a placeholder; `review` never checks it. | both |
| `WACHIMAN_MENTION` | string | `/wachiman` | Any non-empty string | The command word `comment` looks for, in addition to `/wachiman`, `/wachi` and `@claude`. An empty value counts as unset. | both |
| `WACHIMAN_BUDGET_USD` | number | `10` | Finite, greater than 0 | Total for one `review` invocation. See [Budgets](#budgets). | both |
| `WACHIMAN_AUTO_BUDGET_USD` | number | `20` | Finite, greater than 0 | Ceiling for all automatic runs on one pull request, summed from the engine's own signed review footers. **New in v1.5.0.** Applies only when `WACHIMAN_TRIGGER` names an automatic run; `/wachiman review` (`comment`) ignores it. See [Budgets](#budgets). | both |
| `WACHIMAN_MAX_DAILY_RUNS` | integer | `20` | 0 or more | The most automatic review runs of one repository per UTC day; `0` is unlimited. **New in v2.0.0.** Applies only when `WACHIMAN_TRIGGER` names an automatic run, and only inside GitHub Actions: it needs `GITHUB_RUN_ID`, `GITHUB_REPOSITORY` and a job token with `actions: read`. See [costs.md](costs.md#the-daily-run-limit). | `review` |
| `WACHIMAN_LOCAL_DAILY_BUDGET_USD` | number | unset | Finite, greater than 0 | **New in v2.0.0.** `wachiman local` stops before any call (exit 3) when the [usage log](usage-log.md) shows this much spent today (UTC), over every repository and every command on the machine (`local`, `loop` and `ask`); only `local` checks it. Unset means no cap. When the log cannot be read, `local` prints one warning and reviews anyway. | `local` |
| `WACHIMAN_APPROVE_MAX_USD` | number | `20` | Finite, greater than 0 | The most the operator may approve for one head with `--budget`. **Since 1.22.0.** See [how to approve a budget](costs.md#how-to-approve-a-budget). | GitHub |
| `WACHIMAN_THREADS_BUDGET_USD` | number | `0.25` | Finite, greater than 0 | Cap for the one provider call of a `threads` run. **New in v1.5.0.** | same as the batch cap |
| `WACHIMAN_K9_COVERAGE` | boolean | off | `1`, `true`, `0`, `false` | Every K9 call must return `checked_sites`, one row per changed function, and its prompt asks for them. Off, the K9 calls are unchanged. The rows are counted and never posted. | both |
| `WACHIMAN_TRIGGER` | string | unset | A lowercase event action: `opened`, `ready_for_review`, `synchronize`, `comment`, `thread`… | Why the run started. **New in v1.5.0.** `comment` is the operator's command and is never limited by the ceiling; any other value is an automatic run that is. Unset means a person ran the CLI by hand, which is not limited either. The workflow sets it (`github.event.action`, `comment`, `thread`); the `comment` and `threads` commands set it themselves, whatever the environment says. A value that is not a lowercase word is a usage error (exit 2). | both |
| `WACHIMAN_BATCH_BUDGET_USD` | number | `1.5` (`5` with the one-reader default when unset) | Finite, greater than 0 | Cap passed with each provider call in a review, limited by what is left of the total. With the one-reader default and this variable unset, the default is `5`; an explicit value wins. | Claude: sent as `--max-budget-usd`, a soft cap. Codex, Antigravity and OpenCode: used for accounting only, never enforced. |
| `WACHIMAN_ANSWER_BUDGET_USD` | number | `1` | Finite, greater than 0 | Cap for the one call that answers a `comment` question. | same as above |
| `WACHIMAN_ASKERS` | string | `operator` | `operator` or `write` | Who may ask a question. `operator`: only the operator. `write`: also a collaborator whose GitHub permission is admin, maintain or write, checked on each question. Reviews stay operator-only. The reusable workflow sets it from the `askers` input; the copy template sets it at the top of its file. | both |
| `WACHIMAN_ASK_CEILING_USD` | number | `3` | Finite, greater than 0 | The most the questions of everyone but the operator may spend on one pull request, summed from the answers' own cost footers. The operator's questions are not limited. Used only with `askers: write`. | both |
| `WACHIMAN_BATCH_LINES` | integer | `1000` (`5000` with the one-reader default when unset) | Whole number, greater than 0 | Changed lines per batch. With the one-reader default and this variable unset, the default is `5000`; an explicit value wins. | both |
| `WACHIMAN_BATCH_CHARS` | integer | `140000` (`400000` with the one-reader default when unset) | Whole number, greater than 0 | Diff characters per batch (the comment in the code equates this to about 40k tokens at 3.5 characters a token). It counts the diff only, not the whole prompt. With the one-reader default and this variable unset, the default is `400000`; an explicit value wins. | both |
| `WACHIMAN_MODEL` | string | `claude-sonnet-5-5` for `claude-code`, `gpt-6.1-sol` for `codex`, `gemini-4-neon` for `antigravity`, `opencode-go/deepseek-v4.1-flash` for `opencode` | Any string the provider accepts | The model name passed to the provider. Not validated by the engine; Codex (API-key mode), Antigravity and OpenCode additionally need a known price, while local Codex subscription mode warns once and returns `costUsd: 0, costKnown: false` (counted at the per-call cap by the engine) for an unlisted model. For OpenCode a bare name is qualified with `opencode-go/` in subscription and CI `oauth-token` modes; local/CI `api-key` mode keeps it as written. Set (and not empty), it wins over `model` in `.wachiman.yml`. | both |
| `WACHIMAN_PROVIDER` | string | `claude-code` | `claude-code`, `codex`, `antigravity`, `opencode` | Which adapter runs the agent. Any other value is a usage error (exit 2) that lists the accepted ones. `antigravity` runs only in `wachiman local` and `wachiman ask`, on the signed-in `agy`. `opencode` runs there on the signed-in `opencode`, or in CI (`review.yml` or `wachiman-platform.yml` without a ledger) with `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY`. | n/a |
| `WACHIMAN_PRICE_PER_MTOK` | string | unset | `input,cached_input,output[,cache_write]`: three or four numbers, each 0 or more | USD per million tokens, used to turn a provider's token counts into dollars when the model has no built-in price (Codex, Antigravity and OpenCode). Without the fourth field, cache writes are priced at 2.5 times the input rate (see [costs.md](costs.md)). Takes precedence over the built-in price, also for a model that has one. | Codex, Antigravity and OpenCode; ignored by Claude |
| `WACHIMAN_EFFORT` | string | `high` (or `effort` in `.wachiman.yml`) | `low`, `medium`, `high`, `xhigh`, `max` | How hard the model reasons. Always passed explicitly, so a change in a provider CLI's own default cannot alter reviews. **New in v1.4.0.** Any other value is a usage error (exit 2). Antigravity and OpenCode clamp it to what the model accepts. See [Reasoning effort](#reasoning-effort). | all |
| `WACHIMAN_RANKER` | string | `off` (in CI, or `ranker` in `.wachiman.yml` at the base commit) | `off`, `jev` | Turns on the finding ranker. An unknown value is a warning and counts as off. Empty counts as not set. See [The finding ranker](#the-finding-ranker). | both |
| `WACHIMAN_RANKER_URL` | string | `https://api.typesafe.ai/v1/systemone` | an https URL, or http to `localhost`, `127.0.0.1`, `[::1]` | Where the ranker sends findings. Any other address makes no call. The reusable workflows do not pass it, so in CI the ranker always uses the default. | local |
| `TYPESAFE_API_KEY` | secret | unset | your TypeSafe key | The ranker's key. Without it the ranker makes no call. Never given to the reviewing agent. | both |
| `WACHIMAN_MODE` | string | `patrol` (or `mode` in `.wachiman.yml`) | `patrol` | The review mode. `patrol-v2` and `detective` are retired and read as `patrol`, with one notice; any other value is a warning and the review runs as patrol. See [Review modes](#review-modes). | both |
| `WACHIMAN_MAX_TURNS` | integer | `40` (`80` with the one-reader default when unset) | Whole number, greater than 0 | Most agent turns one provider call may take. **New in v1.4.0.** Normal batches take 5–12 turns; the cap only stops a looping run. With the one-reader default and this variable unset, the default is `80`; an explicit value wins. See [Turn cap and call timeout](#turn-cap-and-call-timeout). | Claude: sent as `--max-turns`. OpenCode: sent as the session agent's `steps`. Codex: kills at the `maxTurns + 1`-th observed `command_execution` (a command-count proxy for turns), then [asks for the answer](providers/codex.md#when-the-command-cap-stops-a-call). Antigravity: no such flag; ignored |
| `WACHIMAN_CALL_TIMEOUT_S` | integer | `900` (`1500` with the one-reader default when unset; a provider with a longer default keeps it) | Whole number, greater than 0 | Wall-clock seconds one provider call may run. Past it the process is killed (`SIGKILL`) and the call ends as `timeout`, with cost reported as 0 because the CLI prints nothing before it ends. **New in v1.4.0.** With the one-reader default and this variable unset, the default is `1500` or the provider's longer default; an explicit value wins. See [Turn cap and call timeout](#turn-cap-and-call-timeout). | both |
| `WACHIMAN_ON_PROVIDER_UNAVAILABLE` | string | `warn` | `warn`, `fail` | When every call is rejected for a reason on the reviewer's side (no credit, bad key, persistent rate limit): `warn` posts a notice and finishes green, `fail` posts it and throws. In `wachiman local`, `warn` also degrades an auxiliary role whose preflight fails to the primary provider, and `fail` exits 2. Any other value is a usage error (exit 2). | both |
| `WACHIMAN_VERIFY` | flag | on | `1`, `true`, `0`, `false` | The verifier call after the batches ([verification](features/verify.md)). Any other value is a usage error (exit 2). `local --no-verify` turns it off for one run. **New in v1.10.0; on by default since v2.0.0.** Unset means on, and `0` or `false` turns it off. With a provider that has no verifier model the default stays off. | both |
| `WACHIMAN_VERIFY_BUDGET_USD` | number | `1` | Finite, greater than 0 | The verifier's reserve out of `WACHIMAN_BUDGET_USD`, at most half of it. | both |
| `WACHIMAN_CONFIDENCE` | flag | off | `1`, `true`, `0`, `false` | PR Confidence: the claims call, the grade and the description block ([page](pr-confidence.md)). Any other value is a usage error (exit 2). | pull request reviews only |
| `WACHIMAN_PRIORITY_TRIAL` | flag | off | `1` | The finding priority A/B ([finding priority](features/finding-priority.md)): each pull request review shows either the Important/Nit word or the Priority row, chosen by a hash of the repository and the pull request number, so a push never changes it; the result records `arm` (`word` or `priority`). `priority` and `rank` are computed in both arms. Only the exact value `1` turns it on; off, every review shows the priority and the result has no `arm`. Never applies to `wachiman local`. | pull request reviews only |
| `WACHIMAN_MEMORY_PROPOSALS` | flag | on | `1`, `true`, `0`, `false` | On by default since v2.0.0; `0` or `false` turns it off. A thread reply may propose a memory entry from the operator's instruction. The same flag tells the push review, the thread run and the on-demand comment step that `<mention> remember <id>` belongs to the memory write job, so none of them answers it as a question. Any other value is a usage error (exit 2). | `threads`, `review`, `comment` |
| `WACHIMAN_CONTEXT_LSP` | string | `auto` | `auto`, `on`, `off` | Experimental, with the context graph ([language server decisions](features/context-graph-lsp.md#decisions)): a language server that is already on the PATH (`gopls`, `typescript-language-server`) is asked about names tree-sitter cannot tie to one definition, with 10 s to start, 8 s for the first request and 2 s for the rest. `auto` starts one only in the local review (`wachiman local`, your own checkout) and none in CI, where the checkout is a pull request's content; `on` starts one anywhere, CI included; `off` never starts one. The TypeScript server is looked for on the PATH, then in `<WACHIMAN_HOME>/tools/lsp`, where `wachiman lsp install` or the workflow's `context_lsp` input puts it; a review never installs one, `gopls` is never installed, and any failure leaves the graph without it. Any other value is a usage error (exit 2). | both |
| `WACHIMAN_CONTEXT_GRAPH` | flag | on | `1`, `true`, `0`, `false` | The context graph ([context graph decisions](features/context-graph.md#decisions), on by default since 2026-12-06): build an outline of the changed symbols once per review (what the changed lines use, the receiver's fields and locks, callers, tests) from the parsed head, and put it before every per-part block of each prompt so the provider can cache it. With it on, the prompt tells the reviewer to start from the outline and read by line range what it still needs instead of every file in full, and `<evidence>` keeps only the channel strings of the TypeScript, TSX, JavaScript and Go files the outline fully covers (every changed symbol rendered, with what it uses; their plain calls are in the outline) while every other file keeps the full evidence, including a file whose symbols or uses the byte budget (`WACHIMAN_CONTEXT_GRAPH_BYTES`) cut. With `WACHIMAN_VERIFY` on, the verifier call gets the same block after its diff, with a line telling it to consult the outline before spending a `Read` or `Grep`; its refutations still have to cite a line it read in the snapshot. `0` or `false` leaves the prompt and the evidence byte for byte as they were before the graph, the verifier's included. Any failure logs `context graph: skipped: <reason>` and the review goes on without it, with the full evidence. Precedence: `local --context-graph` / `--no-context-graph`, then this variable, then `context_graph` in [`.wachiman.yml`](#the-settings-file-wachimanyml), then on. Any other value is a usage error (exit 2). | both |
| `WACHIMAN_CONTEXT_GRAPH_BYTES` | integer | `24576` | positive integer | Byte budget of the rendered context graph block. When it is hit, the order of what is kept is changed symbols, used bodies, receiver fields, callers, tests. Only matters with `WACHIMAN_CONTEXT_GRAPH`. Anything else is a usage error (exit 2). | both |
| `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` | flag | off | `1`, `true`, `0`, `false` | Experimental for `wachiman local` with Claude Code in `patrol`; a K9 unit routed to Codex by `WACHIMAN_K9_PROVIDERS` keeps the single-string prompt. Reads the operator environment. Sends a static `--system-prompt` and one per-batch shared user prefix (head identity, file list, rules, repository instructions, context graph, annotated diff) to Patrol, K9 and the `beside` own-prompt call, with paths, scratch locations and the task after it. `patrol-v2`, ask, GitHub mode, threads, verification and Codex keep the single-string prompt. With `WACHIMAN_DUMP_PROMPTS` each such call writes `<label>.<n>.system.txt` and `<label>.<n>.user.txt`. The Claude Code CLI sends prefix, locators and task as one text block, so this is a deterministic layout and does not by itself establish cross-call cache hits. All other values leave the experiment off. | local |
| `WACHIMAN_EXP_CONTRACT_HINTS` | flag | off | `1`, `true`, `0`, `false` | Experimental. Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. The batch evidence also names host-bridge calls (`window.<api>.<method>(`, `globalThis.<api>.<method>(`) and `ipcRenderer` channels that no other file mentions, in an `unmatched_bridges_or_channels` line at the start of the slice, and the batch prompt gains a `<manifest-hints>` block (at most 10 hints and 1 KB) for added imports a `package.json` does not account for: a file outside an explicit `files` allowlist, or a package no dependency field declares. They are hints for the review to check, never findings. Off, every prompt is byte for byte what it was ([context graph](features/context-graph.md#contract-hints)). | both |
| `WACHIMAN_EXP_VERIFY_EVIDENCE` | flag | off | `1`, `true`, `0`, `false` | Experimental. Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. A question the hunk ledger raised from an unproven claim reaches the verifier with what the first reader could not check and at most two 25-line head snippets of the files or definitions that text names (8 KB in all, resolved by the engine, ambiguous or unreadable names left out), and the verifier may refute it on a checked head line. The first reader may also read other parts of the review before calling a claim unproven. Off, every prompt is byte for byte what it was ([verify](features/verify.md#decisions)). | both |
| `WACHIMAN_EXP_QUESTIONS` | flag | off | `1`, `true`, `0`, `false` | Experimental. Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. Two more data-path questions are asked of a batch whose added lines show their patterns, measured as one intervention: `auth-trust-boundary` (a credential or proof check that runs only when the proof is sent, a credential left stored after its flow, an identity or role read from the request) and `per-item-work` (a query, request or file or process call inside a loop, a diagnostic built when its log level is off). Off, selection and every prompt are byte for byte what they were ([review questions](features/review-questions.md#decisions)). | both |
| `WACHIMAN_EXP_OBLIGATIONS` | flag | off | `1`, `true`, `0`, `false` | Experimental. Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. Measured as one intervention: four more data-path questions (`effective-configuration`, `outcome-accounting`, `snapshot-freshness`, `error-channel-preservation`) that never escalate the squad gate on their own; `secret-redaction` asked as split obligations with synthetic boundary witnesses; an "Active obligations" list and two claim rules in the Patrol v2 hunk ledger; two more verifier rules. Off, selection and every prompt are byte for byte what they were ([review questions](features/review-questions.md#obligations)). | both |
| `WACHIMAN_EXP_ONE_READER` | flag | `finder` for Claude Opus and Sonnet 5.6 on `claude-code`; off otherwise | `1`, `true`, `finder`, `code-first`, `0`, `false` | The [one reader](features/patrol.md#one-reader), measured in [the 128-pull-request report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md). When unset or empty, provider `claude-code`, and the final review model a Claude Opus (`claude-opus-5-5`, `opus` alias and other Opus ids) or `claude-sonnet-5-6`, it behaves as `finder` with the raised limits below and turns the adaptive squad off unless `WACHIMAN_ADAPTIVE_SQUAD` (or `WACHIMAN_EXP_LEAD`) is set. The default engine model, Opus 5.6, is an Opus model, so a user who never picks a model gets it; that pair was not measured (the trial ran Opus 5.5). Sonnet 5.5, the bare `sonnet` alias and every other model keep today's behaviour (Sonnet 5.5 did not pass the same trial: precision fell 7.7 points). Reads the operator environment only, never `.wachiman.yml`. `0` or `false` is the off switch and keeps today's behaviour, squad included; `1`, `true`, `finder` and `code-first` behave as before for every model; any other value leaves it off; so does `WACHIMAN_EXP_PROMPT=v1`, and `WACHIMAN_LENSES` keeps today's behaviour. One call reads the whole change in four passes (changed lines, removed behaviour, other files, repository rules) and reports its doubts with their confidence; no hunk ledger is asked for. `finder` is the same reader with five questions in place of the four passes. `code-first` (not measured) is `finder` asking them of the code files only: tests and prose get a short check and do not count towards the batch size. The verifier stays, and so does the adaptive squad except with the default pair. It raises five defaults, and an explicit value of any of them wins: `WACHIMAN_BATCH_LINES` 5000, `WACHIMAN_BATCH_CHARS` 400000, `WACHIMAN_BATCH_BUDGET_USD` 5, `WACHIMAN_MAX_TURNS` 80, `WACHIMAN_CALL_TIMEOUT_S` 1500 (a provider with a longer default keeps it). A larger change is still split. A squad call keeps a cap of at most $1.50. Off, every prompt and limit is what it was ([patrol](features/patrol.md#one-reader)). | both |
| `WACHIMAN_EXP_ENCLOSING_CODE` | flag | off | `1`, `true`, `0`, `false` | Experimental, not measured ([patrol](features/patrol.md#modes--flags)). Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. The review call's prompt also carries, for each changed production file, the lines around its changes that the diff does not show: the enclosing function up to 250 lines, else 15 lines on each side, and a file of at most 200 lines whole. No model call is added. Off, every prompt is byte for byte what it was. | both |
| `WACHIMAN_EXP_SECOND_LOOK` | flag | off | `1`, `true`, `0`, `false` | Experimental, not measured ([patrol](features/patrol.md#modes--flags)). Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. Runs at most one targeted second-look call after patrol when changed production code (excluding tests and prose) is large (>= 1,000 lines) or high-risk (>= 20 lines with a sensitive path/line, async destructive gap, high-fan-out symbol or `high`/`critical` path rule), asking the model to follow one real case to the end and compare new paths against removed/twin paths without repeating first-pass findings (capped at $1.00 and 25 turns). Multi-batch prompts also gain a compact whole-PR manifest of other batches' changed code files and symbols. Small ordinary PRs pay $0 extra. Off, every prompt and call count is unchanged. | both |
| `WACHIMAN_EXP_SECOND_LOOK_DEPS` | flag | off | `1`, `true`, `0`, `false` | Experimental, not measured ([patrol](features/patrol.md#modes--flags)). Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. Extends the targeted second look with state-machine exit checks (always) and conditional pinned-dependency contract verification (only when the PR adds, bumps, imports, or introduces a new call to an external dependency), plus a $0 deterministic supply-chain pre-scan on newly added packages, deferring local read-only dependency source directories out of pass 1 into the second look so they do not distract from repository code. Never installs or executes anything. Off, no second look or dependency prompt section is added (in `wachiman local`, `WACHIMAN_READ_DEPS` itself also resolves Python, Rust and Swift dependencies). | both |
| `WACHIMAN_EXP_CALLEE_BODIES` | flag | off | `1`, `true`, `0`, `false` | Experimental, not measured ([patrol](features/patrol.md#modes--flags)). Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. The review call's prompt also carries the resolved bodies of functions called or replaced by the changed production lines, plus destructors/cleanup methods of handles used in those changes, prioritising removed/replaced fragile calls first (up to 128 KB per batch; long functions keep opening and closing lines). No model call is added. Off, every prompt is byte for byte what it was. | both |
| `WACHIMAN_EXP_CONTRACT_TRACE` | flag | off | `1`, `true`, `0`, `false` | Experimental. Reads the operator environment only, never `.wachiman.yml`; any other value leaves it off. The Patrol v2 prompt (the default; `WACHIMAN_EXP_PROMPT=v1` is unchanged) adds three short rules, 150 words at most in all: for a new mutation, adapter, bridge call, config field or parser stage, follow one representative value from its writer through each guard to its reader and cite both ends; when a test casts a mock (`as any`, `as unknown as`), read the real declaration it stands for; anchor a finding on the code line rather than a document, and list the sibling callers with the same defect in its body. Each rule asks for a reachable failure before it reports. It adds no engine search and no finding of its own, and works in both prompt layouts. Off, every prompt is byte for byte what it was ([context graph](features/context-graph.md#contract-trace)). | both |
| `WACHIMAN_EXP_PROMPT` | string | unset (`v2`) | `v1`, `v2` | Which review prompt runs. Reads the operator environment only: unknown keys in `.wachiman.yml` are ignored and the stock reusable workflow exposes no input for it. Unset, empty or `v2` is the default since v2.0.0: a shorter adversarial prompt that reads from each changed hunk and the context graph instead of reading each changed file in full, asks for a concrete proof before a finding, names six places where defects hide, and adds the checked hunk ledger ([patrol's hunk ledger](features/patrol.md)). `v1` is the rollback to the prompt of the 1.x releases. Any other value (such as `V2` or `0`) is a usage error (exit 2). Both `ownPrompt` modes (`instead` and `beside`) keep their custom task. The severity, topic and confidence values and output fields stay. Combines with `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1`. | both |
| `WACHIMAN_READ_DEPS` | flag | on | `1`, `true`, `0`, `false` | `wachiman local` only; on by default, turned off with `0` or `false` ([an exception to the opt-in rule](research/2026-12-12-repository-settings-record.md#exceptions-on-main)). Resolves the installed packages the changed files import, from the checkout's `node_modules` (the nearest one up to the checkout root, following symlinks), the Go module cache (`GOMODCACHE`, else `$GOPATH/pkg/mod`) at the version in `go.mod`, Python `.venv`/`venv`/`VIRTUAL_ENV` site-packages, the Cargo registry (`CARGO_HOME`, else `~/.cargo`) at the version in `Cargo.lock`, and Swift `.build/checkouts`, and gives their directories to the model, read-only. At most 8 packages, most imported first; a package that is not installed is skipped. The engine reads files and directory entries only: it runs nothing and opens no connection. What the model reads from those directories is sent to the provider, as the checkout's own files are. With `0` or `false` the prompt is byte for byte as it was without the flag. In CI it has no effect, and a line says so only when it is set to `1` or `true` there. Any other value is a usage error (exit 2). | local |
| `WACHIMAN_ADAPTIVE_SQUAD` | flag | on, except off with the one-reader default unless set | `1`, `true`, `0`, `false` | The adaptive squad of `patrol` ([the adaptive squad](features/adaptive-squad.md)); it does not run when `WACHIMAN_LENSES` selects internal K9 units, which already add calls to every batch, unless `WACHIMAN_EXP_SQUAD_WITH_LENSES=1`. With the one-reader default (provider `claude-code`, final model Claude Opus or `claude-sonnet-5-6`, `WACHIMAN_EXP_ONE_READER` unset) it is off unless this variable or `WACHIMAN_EXP_LEAD` is explicitly set, and the explicit value wins; the default engine model is Opus 5.6, so a user who never picks a model gets this. With the default prompt it gets the hunk ledger's unproven claims; with `WACHIMAN_EXP_PROMPT=v1` it runs without them. After the patrol batches, a free gate rates the change `light`, `standard` or `exhaustive` from what patrol and the context graph already know. `light` (documentation, tests, comments, and any change with no structural signal) makes no extra call. Otherwise one lead call reads the change and may ask up to 2 (`standard`) or 3 (`exhaustive`) specialists, one per distinct question; a specialist answer of `breaks` becomes a finding with source `squad:specialist`. The whole pull request has at most 3 specialists, however many batches it has, and the squad's cost comes out of the room the batches left. A failing lead or specialist is a warning, never a failed review. The tier and why it was chosen are in the log, in the `escalation` field of the result and, above `light`, in the footer (`Squad: exhaustive, 3 specialists, 1 break`). Reads the operator environment only. `0` or `false` turns it off; unset keeps it on except with the one-reader default; any other value is a usage error (exit 2). | both |
| `WACHIMAN_EXP_SQUAD_WITH_LENSES` | flag | off | `1`, `true`, `0`, `false` | Experimental: allows Adaptive Squad to run alongside `WACHIMAN_LENSES` K9 units when explicitly set to `1` or `true`; the default K9-lens skip is unchanged. Any other value is a usage error (exit 2). | both |
| `WACHIMAN_EXP_LEAD` | flag | on, except off with the one-reader default unless set | `1`, `true`, `0`, `false` | The earlier name of `WACHIMAN_ADAPTIVE_SQUAD`. It is read only when `WACHIMAN_ADAPTIVE_SQUAD` is unset, and its explicit value wins over the one-reader default too. | both |
| `WACHIMAN_LEAD_MAX_TASKS` | integer | `3` | positive integer, at most `3` | The most specialists one review may start. A larger value is lowered to 3; the tier lowers it further (`standard` allows 2). | both |
| `WACHIMAN_K9_PROVIDERS` | string | unset | `unit=provider:model` pairs, comma-separated; any of the four local providers is accepted, with `#variant` only for `opencode` | Experimental. Read only by `wachiman local`, for the K9 units that `WACHIMAN_LENSES` selects (it does nothing while no K9 unit runs). Runs each named K9 unit on your chosen local provider instead of the primary provider; the other units stay on the primary. `~/.wachiman/config.json` `roles.k9` stores the same bindings below explicit env and above the primary. A failed role call falls back once to the primary; a failed role preflight degrades it to the primary under `warn` and exits 2 under `WACHIMAN_ON_PROVIDER_UNAVAILABLE=fail`. Codex calls are capped at 300 seconds; other providers use `WACHIMAN_CALL_TIMEOUT_S`. Refused in CI. Unset: every unit runs on the primary. See [K9 units on Codex](features/codex-provider.md#decisions) | local |
| `WACHIMAN_OPENCODE_AUTH` | string | `subscription` | `subscription` or `api-key`; local commands (`local`, `ask`, and `memory seed`'s local form); refused in CI | Explicit local opt-in for OpenCode billing: `api-key` uses `OPENCODE_API_KEY` with isolated per-call scratch `XDG_DATA_HOME`/`XDG_STATE_HOME` and skips the `auth list` sign-in check; unset or `subscription` stays on the signed-in `opencode` and prints a note if `OPENCODE_API_KEY` is set. In CI this variable is refused (exit 2): use `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY` with `provider: opencode`. Any other value, or use outside local commands, is a usage error (exit 2). See [OpenCode](providers/opencode.md) | local |
| `WACHIMAN_DUMP_PROMPTS` | string | unset | a directory | Writes every prompt sent to a provider (batches, verifier, and the other calls) to `<dir>/<label>.<n>.txt` (a split-prompt call under `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` writes `<label>.<n>.system.txt` and `<label>.<n>.user.txt` instead), creating the directory. For telling which block produced a catch. The files hold the diff, so keep the directory out of any artifact you publish. | both |
| `WACHIMAN_VERIFIER_MODEL` | string | `claude-sonnet-5-5` for `claude-code`, `gemini-4-neon` for `antigravity`, the selected `WACHIMAN_MODEL` (default `opencode-go/deepseek-v4.1-flash`) for `opencode` when same-provider, none for `codex` | Any string the provider accepts | The verifier's model; runs at `WACHIMAN_VERIFIER_EFFORT` (default `medium`). Whitespace is trimmed; an empty or whitespace-only value counts as not set. Over `verifier_model` in [`.wachiman.yml`](#the-settings-file-wachimanyml); `wachiman local --verifier-model <model>` sets it for one run and wins over both. | all |
| `WACHIMAN_VERIFIER_PROVIDER` | string | the primary provider | `claude-code`, `codex`, `antigravity`, `opencode`; `wachiman local` only | Routes the verifier to another local provider. The verifier's default model follows this provider. `~/.wachiman/config.json` `roles.verifier` is used when no verifier env var is set (source `"home"`, so `.wachiman.yml` cannot overwrite it). If its preflight fails, the verifier degrades to the primary under `WACHIMAN_ON_PROVIDER_UNAVAILABLE=warn`, and exits 2 under `fail`. A call failure falls back once to the primary within remaining budget. Refused in CI. | local |
| `WACHIMAN_VERIFIER_EFFORT` | string | `medium` | `low`, `medium`, `high`, `xhigh`, `max` | Reasoning effort for the verifier call. Any other value is a usage error (exit 2). It has no effect while `WACHIMAN_VERIFY` is off. | both |
| `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` / `_MODEL` / `_EFFORT` | string | primary provider, primary model and effort | `wachiman local` only; `config.json` `roles.squadSpecialist` below env | Routes adaptive-squad specialists to another local provider; model slugs accept `/`, and `#variant` only for OpenCode. A failed secondary specialist falls back once to the primary within remaining budget; a failed preflight degrades to primary under `warn` and exits 2 under `fail`. Refused in CI. See [Adaptive squad](features/adaptive-squad.md#role-routing) | local |
| `WACHIMAN_VERIFY_MIN_SEVERITY` | string | `consider` | `consider`, `fix`, `blocker` | The lowest severity the verifier is asked about. `consider` verifies every finding above `info` (subject to `WACHIMAN_VERIFY_RISK_GATE`, which is on by default). `fix` leaves the `consider` findings unverified (posted as the reviewer wrote them, marked `unverified`) and spends the verifier only on `fix` and `blocker`; `blocker` verifies blockers only. `info` is never verified. Any other value is a usage error (exit 2). `wachiman local --verify-min-severity <level>` sets it for one run. It has no effect while `WACHIMAN_VERIFY` is off. Not a workflow input: a pull request review uses the default. | both |
| `WACHIMAN_VERIFY_RISK_GATE` | flag | on | `1`, `true`, `0`, `false` | With `minSeverity` at `consider`, skips verifying high-confidence `consider` findings on changed files when a pull request has 4 or fewer non-`info` findings, posting them `unverified`. Always verifies `blocker`, `fix`, `low`/`medium` confidence, `outside` findings, and pull requests with more than 4 non-`info` findings. Any other value is a usage error (exit 2). | both |
| `WACHIMAN_DRY_RUN` | flag | off | `1` | Only the exact value `1` turns it on. Reads GitHub, runs the provider, and prints the review and replies instead of posting them. It still spends: see [Dry run](#dry-run). | both |
| `WACHIMAN_FULL_REVIEW` | flag | off | `1` | Only with `WACHIMAN_DRY_RUN=1` (alone it is a usage error, exit 2). The dry run reviews the whole pull request without reading the previous-review marker, as a first review would. See [Dry run](#dry-run). | both |
| `WACHIMAN_EXCLUDE` | list | none | Comma-separated globs | Extra files to leave out, on top of the [built-in list](#excluded-files). | both |

How values are read:

- A set but empty variable counts as unset.
- Numbers are parsed with JavaScript's `Number()` and must be finite and greater than 0, so `1e3`
  is accepted. `BATCH_LINES`, `BATCH_CHARS`, `MAX_TURNS` and `CALL_TIMEOUT_S` must also be whole numbers.
- `WACHIMAN_PRICE_PER_MTOK` is split on commas, each part trimmed and parsed the same way. A
  part that is empty after trimming is read as `0`, so `2,,10` means a cached-input price of 0.
- `WACHIMAN_EXCLUDE` is split on commas and empty entries are dropped. Entries are not trimmed,
  so a space after a comma becomes part of the pattern and the pattern will not match.
- `WACHIMAN_MODEL` falls back to `model` in `.wachiman.yml`, then to the default of the selected provider only. An unrecognised
  provider also falls back to the Claude default for the model, then fails with the usage error.

### Reasoning effort

**New in v1.4.0.** `WACHIMAN_REASONING_EFFORT`, the name that 1.x kept as a deprecated alias, was removed in v2.0.0: it is ignored with a notice, so use `WACHIMAN_EFFORT`.

| | |
| --- | --- |
| Workflow input | `effort` (default empty: `effort` in `.wachiman.yml`, else `high`) |
| Environment variable | `WACHIMAN_EFFORT` (default `high`, or `effort` in `.wachiman.yml`) |
| Accepted values | `low`, `medium`, `high`, `xhigh`, `max` |
| Applies to | All providers. Claude Code gets `--effort <value>`; Codex gets `-c model_reasoning_effort="<value>"` clamped per family (`max` -> `xhigh` on Sol/Codex, kept on Astra); Antigravity maps the effort into its model slug and flag; OpenCode appends the clamped `#variant` suffix to its `-m` model. |
| Where it is shown | The footer of every review and of every `comment` answer, as `effort <value>` ([cli.md](cli.md#what-it-posts)). |

How it is read:

- The effort is always explicit. Leaving it unset does not keep a model or CLI default: the engine
  uses `high` (and `auto` in `wachiman local` on Codex and OpenCode) and passes it to
  the provider on every call.
- The engine checks only the five names above; each adapter may clamp the value to what its model accepts (Antigravity, OpenCode and Codex do). A value outside the list is a usage error: the run stops before any call with
  `WACHIMAN_EFFORT must be one of low, medium, high, xhigh, max, got "…".` and exit 2. There
  is no silent fallback to `high`. Case matters: `High` is rejected.
- A set but empty variable counts as unset, so an empty `effort` input means the file's `effort`, else `high`.
- `auto` is also accepted, by `WACHIMAN_EFFORT` and by `effort` in `.wachiman.yml`, in `wachiman local` (and `wachiman loop`) only: the effort is then picked from the size and risk of the change (`low`, `medium` or `high`, and the verifier's) and logged on stderr. OpenCode and Codex use it when nothing else is set. `wachiman ask` keeps `medium` silently; in CI / non-local runs `auto` falls back to `high` with a warning. See [Antigravity](providers/antigravity.md#adaptive-effort-effort-auto) and [OpenCode](providers/opencode.md#models-variants-effort-and-cost).
- Claude Code accepts `--effort` from version 2.1.72 (per a comment in the adapter). The workflow's
  pinned `claude_code_version` is newer; if you run the CLI yourself, use at least that version.

The old variable, `WACHIMAN_REASONING_EFFORT`, was **removed in v2.0.0**. When it is set and not empty, the engine writes `WACHIMAN_REASONING_EFFORT was removed in v2.0.0 and is ignored: use WACHIMAN_EFFORT.` to stderr and reads only `WACHIMAN_EFFORT`.


### Review modes

**There is one mode, `patrol`.** Since v2.0.0 ([the version 2 defaults](research/2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off))
`patrol` is Patrol v2: one review call per batch of the diff, with the lean adversarial prompt, the
context graph and a **hunk ledger**. The prompt lists every changed hunk of the batch (`H1`, `H2`, ...)
and the model must answer each one with its claims: a finding, "safe" (with a `path:line` citation at the
head), "trivial", or "unproven". The engine checks the ledger instead of trusting it:

- A hunk the model skipped, and the files that own it, get the batch's one retry (the same retry a missing
  file gets, never a second one).
- A "safe" claim without a valid citation is downgraded to "unproven".
- A concrete, severe "unproven" claim that no finding already covers is posted as a low-confidence
  question to the author.

The result's `hunkLedger` field (result `/2`, the default) counts the hunks covered, the safe claims
downgraded and the questions raised. The design is in
[patrol's hunk ledger](features/patrol.md).

`patrol-v2` and `detective` are **retired words**. They still parse, as `patrol`, so an old
`.wachiman.yml`, a `--mode` in a script or a `/wachiman detective` comment keeps working, and each prints
one notice that the word is retired. A `.wachiman.yml` that names one gets the notice only when the file
decides the mode (not when the workflow input or `WACHIMAN_MODE` already did). Detective's blind K9 calls
are not a user-facing mode any more; the machinery stays in the engine as an internal research hook that
is not documented or supported.

To go back to the prompt of the 1.x releases, set `WACHIMAN_EXP_PROMPT=v1` (see
[the variable](#engine-settings)). It is the rollback, not a mode.

**Where the mode is read, highest first:**

1. A comment on one pull request: `/wachiman review --mode patrol`. It reviews the whole pull request,
   even when the head was already reviewed.
2. The workflow input `mode` (or the variable `WACHIMAN_MODE`). Empty counts as not set.
3. `mode` in [`.wachiman.yml`](#the-settings-file-wachimanyml) at the pull request's base commit,
   read the same way as `model` and `effort`.
4. `patrol`.

An unknown value is handled by where it came from. In the workflow input, `WACHIMAN_MODE` or the
settings file it is a warning and the review runs as patrol. In a comment, `/wachiman review --mode <value>`
with any other value answers "Not started" with the reason and runs nothing. On the command line,
`wachiman local --mode patrol` is the top rung for a local run, and any other value exits 2.

**Budgets.** The per-run budgets are safety fuses against a runaway, not the way to steer spend:
`batch_budget_usd` (1.5, or 5 with the [one-reader default](features/patrol.md#one-reader)) caps each call, `budget_usd` (10) caps one review and `auto_budget_usd` (20)
caps all automatic reviews on one pull request, after which automatic reviews pause until a person
approves. The limit to steer by is `max_daily_runs`. What a review bills is in the footer and in
[costs.md](costs.md).

### The finding ranker

An optional step after the review, the verifier and memory muting. For each Consider finding, it asks
TypeSafe's Jev two questions (does the code behave as the finding says, and how much does it matter)
and sorts the findings by the answer. Findings the score marks as likely minor are collapsed under
"Probably minor" and get no inline comment. It never changes a finding's severity and never removes one
([ranker decisions](features/ranker.md#decisions)).
It is off by default.

What it sends: per eligible Consider finding, its path, line, severity, title and body, plus 61 lines of
the cited file at the reviewed commit, to `api.typesafe.ai` with your own key
([ranker service decisions](features/ranker-service.md#decisions)).
TypeSafe's retention and training policy was not found in its public documentation on 2026-12-04.
See [SECURITY.md](../SECURITY.md#the-finding-ranker-sends-code-to-typesafe).

To turn it on in a workflow, pass the secret and set the input:

```yaml
    with:
      ranker: jev
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

Which value applies, in order:

1. The workflow input `ranker` (or the variable `WACHIMAN_RANKER`). Empty counts as not set; an explicit `off` wins over the file.
2. `ranker` in `.wachiman.yml` at the pull request's base commit. The head's file has no effect.
3. Off.

Locally (`wachiman local`) the file is ignored. Only `--ranker jev` or `WACHIMAN_RANKER=jev` turn it on, and
`TYPESAFE_API_KEY` must be set in your environment. `WACHIMAN_RANKER_URL` overrides the address; it must
be https, or http to `localhost`, `127.0.0.1` or `[::1]`, and any other address makes no call.

It never fails a review: with no key, no eligible finding, a failed call or the step's 60-second cap, the
findings keep the model's order and a `Ranker:` line next to the cost line says what happened. TypeSafe's charge is added
to the run's cost: one `rank` row in the ledger, and the dollars in the cost line.

### Turn cap and call timeout

Two limits stop one provider call that runs too long. Both are **new in
v1.4.0**; v1.3.0 has neither (its only hard limit was a fixed 15 minutes for Codex).

| | Turn cap | Call timeout |
| --- | --- | --- |
| Workflow input | `max_turns` (default `0`: the engine picks `40`, or `80` with the one-reader default) | `call_timeout_s` (default `900`) |
| Environment variable | `WACHIMAN_MAX_TURNS` | `WACHIMAN_CALL_TIMEOUT_S` |
| Accepted values | A whole number greater than 0 | A whole number greater than 0 |
| Claude Code | Passed as `--max-turns`. A call that reaches it is [asked for its answer](providers/claude-code.md#when-the-turn-cap-stops-a-call). A call that still has none ends as `turns`. | The process is ended with `SIGKILL` and the call ends as `timeout`. |
| Codex | Observed `command_execution` cap: kills the child at the `maxTurns + 1`-th unique command, then [asks for the answer](providers/codex.md#when-the-command-cap-stops-a-call). Without one it reports `turns` with `costKnown: false`, keeping completed-turn usage. A proxy for turns, not a dollar cap. | Same limit and signal as Claude Code. |
| Antigravity | Ignored. | Same limit and signal as Claude Code. |
| OpenCode | Passed as the session agent's `steps` (`agents.wachiman-reviewer.steps`). | Same limit and signal as Claude Code; an interrupted call reports an unknown cost. |

- Normal batches take 5 to 12 turns; the turn cap only stops a looping run.
- A call that ends as `turns` has its files retried once, if at least $0.05 is left. A call that ends as `timeout` is not
  retried, and its cost is reported as 0 because the CLI prints nothing before it ends, so the
  money it spent is not in the review's total.
- Keep `call_timeout_s` well under the job's 30-minute limit: a job that reaches that limit is
  cancelled by GitHub.
- What a stopped call looks like in a review, and how to react, is in
  [costs.md](costs.md) and [troubleshooting.md](troubleshooting.md).

### Removed names

The `CLAUDE_REVIEW_<NAME>` spelling of every setting, which 1.x read as a deprecated fallback, was **removed
in v2.0.0**. A variable that is set is ignored, and the engine writes one notice naming it
(`CLAUDE_REVIEW_X was removed in v2.0.0 and is ignored: use the WACHIMAN_ name.`). So are
`WACHIMAN_SIZE_GATE_USD`, `size_gate_usd` and `WACHIMAN_REASONING_EFFORT`. The `size_gate_usd` workflow input
no longer exists, so a caller that still passes it is rejected by GitHub. The steps are in
[upgrading.md](upgrading.md#upgrading-from-v1-to-v2).

### Dry run

`WACHIMAN_DRY_RUN=1` is available from the CLI and in a copied install; the reusable workflow
has no input for it. It suppresses the writes to GitHub only. It still reads the pull request
through `gh` and still runs the provider, so it still spends money (or uses subscription quota,
since a dry run uses the machine's own provider login and does not need an API key). It is not an
offline mode.

A dry run of a pull request Wachiman already reviewed at its head prints "Already reviewed", and
after new commits it reviews only what changed. `WACHIMAN_FULL_REVIEW=1` (with
`WACHIMAN_DRY_RUN=1`) skips the previous-review marker, so the run is the full first review,
printed and not posted. To review a branch without GitHub at all, use
[`wachiman local`](local-review.md).

### Local mode

[`wachiman local`](local-review.md) reads the same environment, but only part of it applies.
A person runs it by hand, so it is never an automatic run, and it has no pull request, so nothing
GitHub-side applies.

- **Apply:** `WACHIMAN_BUDGET_USD` (the whole run, counted in the API-equivalent estimate, $10
  by default), `WACHIMAN_BATCH_BUDGET_USD`, `WACHIMAN_BATCH_LINES`,
  `WACHIMAN_BATCH_CHARS`, `WACHIMAN_MODEL`, `WACHIMAN_EFFORT`, `WACHIMAN_MODE` (or `--mode`), `WACHIMAN_RANKER` (or `--ranker jev`), `WACHIMAN_RANKER_URL`, `TYPESAFE_API_KEY`, `WACHIMAN_CONTEXT_GRAPH` (or `--context-graph` / `--no-context-graph`),
  `WACHIMAN_MAX_TURNS`, `WACHIMAN_CALL_TIMEOUT_S` and `WACHIMAN_EXCLUDE`.
  Also `WACHIMAN_HISTORY=1` (keep the [history](local-review.md#keep-a-history-of-your-runs-optional)
  of the run, the same as `--history`) and `WACHIMAN_HISTORY_DAYS` (days to keep it, default 30,
  `0` forever, anything else exits 2 before any call). GitHub mode ignores both. The [usage log](usage-log.md) has its own
  `WACHIMAN_USAGE_DAYS` (default 365, `0` forever; an invalid value keeps 365 with a warning).
- **Warning only:** when the estimate is above `WACHIMAN_BUDGET_USD` (less the verifier and memory reserves when they apply), `local` prints one line on
  stderr and continues; it never refuses or asks ([room gate](features/room-gate.md#how-it-works)).
  The money caps are `WACHIMAN_BUDGET_USD` for the run (a safety fuse, default $10) and
  `WACHIMAN_BATCH_BUDGET_USD` for each call (default $1.5). `WACHIMAN_LOCAL_DAILY_BUDGET_USD`, when set, stops
  a run that starts after that much was spent today (UTC): exit 3, no call.
- **Do not apply:** `WACHIMAN_AUTO_BUDGET_USD` (no ceiling), `WACHIMAN_THREADS_BUDGET_USD`,
  `WACHIMAN_APPROVE_MAX_USD` (a local run is never refused, so nothing is approved; it is still
  validated, and a bad value exits 2),
  `WACHIMAN_OPERATOR`, `WACHIMAN_MENTION`, `WACHIMAN_TRIGGER` (ignored: the run is a
  person's) and `WACHIMAN_ON_PROVIDER_UNAVAILABLE` (a refused call is the `stop:` line of the
  report and the exit code).
- **Accepted only here (or in local command forms where noted):** `WACHIMAN_K9_PROVIDERS`, `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` / `_MODEL` / `_EFFORT`, and the stored `~/.wachiman/config.json` `providers` / `roles` / `fallback` fields (see [the CLI reference](cli.md)). `wachiman ask` ignores the role variables with a note, since it runs no review roles. `WACHIMAN_OPENCODE_AUTH` is accepted in `wachiman local`, `wachiman ask`, and `memory seed`'s local form (all use the shared local session opener); its Actions form and every other CI/automated entry point refuse it with exit 2.
- **Refused:** `WACHIMAN_PROVIDER` other than `claude-code`, `codex`, `antigravity` or `opencode`
  (`codex` is accepted, see [providers/codex.md](providers/codex.md#in-local-mode); `antigravity`
  and `opencode` run on the signed-in `agy` and `opencode`, see
  [providers/antigravity.md](providers/antigravity.md) and
  [providers/opencode.md](providers/opencode.md)), `--profile` with Codex, Antigravity or OpenCode,
  and `ANTHROPIC_API_KEY` set on Claude Code: all exit 2 before any call. `WACHIMAN_DRY_RUN`
  changes nothing, since nothing is posted anyway; `WACHIMAN_FULL_REVIEW` without a dry run is
  still a usage error.

## Other environment variables

Read directly, not through `loadConfig`.

| Variable | Needed by | Meaning |
| --- | --- | --- |
| `GH_TOKEN` | `review`, `comment` | Token the `gh` CLI uses. Must be set (exit 2 if not). The engine never passes it to the agent. In the workflow it is the run's `github.token`. |
| `GITHUB_REPOSITORY` | `review`, `comment` | `owner/name` of the repository. Must be set (exit 2 if not). |
| `REQUEST` | `comment` | The comment text. Must be set (exit 2 if not). The workflow passes it through the environment, never interpolated into a shell command. |
| `WACHIMAN_COMMENT_AUTHOR` | `comment`, optional | Login of the comment's author. If set and not one of the comma-separated `operator` logins (compared case-insensitively, exact login match), `comment` prints a notice and exits 0 without doing anything. If unset or empty, the engine does no author check of its own, so a caller that runs `comment` directly must restrict who can reach it. The workflow sets it from the event. |
| `ANTHROPIC_API_KEY` | Claude provider | Required unless `WACHIMAN_DRY_RUN=1`, or unless `CLAUDE_CODE_OAUTH_TOKEN` is set. Checked before any paid call: with neither, `Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set` exits 1. |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude provider | A non-empty value selects the subscription route and wins over `ANTHROPIC_API_KEY`: the agent gets the token and never the key. An empty value counts as unset. `local` and `ask` never read it. |
| `OPENAI_API_KEY` | Codex provider | Required unless `WACHIMAN_DRY_RUN=1`; handed to Codex as `CODEX_API_KEY`. `OPENAI_API_KEY is not set` exits 1. |
| `CODEX_HOME`, `HOME` | Codex provider, dry run only | In a dry run, Codex uses `$CODEX_HOME`, else `$HOME/.codex`, as its login. Outside a dry run the adapter creates fresh directories. |
| `OPENCODE_AUTH_JSON` | OpenCode provider, CI `oauth-token` mode | An `opencode auth export --standalone opencode` JSON export. In CI (`provider: opencode`, or a dry run) a non-empty value selects `auth: "oauth-token"` and wins over `OPENCODE_API_KEY`, with no fallback. Validated as non-empty valid JSON, imported per call via `opencode auth import --standalone` on stdin into a `0o700` scratch `XDG_DATA_HOME`, and never passed in child env, argv or error messages; the scratch directory is removed after preflight and each call. On OpenCode runs `leaksSecret` checks every long secret string extracted from it (verbatim and obfuscated) so it can never be posted. |
| `OPENCODE_API_KEY` | OpenCode provider, `api-key` mode | Forwarded to `opencode` in local `api-key` mode (`WACHIMAN_OPENCODE_AUTH=api-key`) and in CI when `OPENCODE_AUTH_JSON` is empty, with fresh scratch `XDG_DATA_HOME`/`XDG_STATE_HOME` so the OAuth `opencode.db` is unreachable. In local subscription and CI `oauth-token` modes it is never passed and, locally, `wachiman local` notes that it is not used. `leaksSecret` and `envSecrets` check its exact value (and obfuscated forms) so it can never be posted. |

The agent does not inherit your environment. Each adapter passes an allowlist; see
[providers/claude-code.md](providers/claude-code.md), [providers/codex.md](providers/codex.md),
[providers/antigravity.md](providers/antigravity.md) and [providers/opencode.md](providers/opencode.md).
Proxy and base-URL variables are deliberately not on those lists, so they cannot be used to
redirect the key; there is no configuration for routing provider traffic through a proxy.

The `gh` CLI and the provider's binary (`claude`, `codex`, `agy` or `opencode`) must be on the
`PATH`. The engine runs on Bun 1.5.0 or later (`package.json`).

## Mentions and commands

On-demand runs are triggered by a comment from the operator. Two pieces of code decide whether a
comment counts, and they accept the same words.

1. **The workflow's check** (the `on-demand` job's `if:`) decides whether a job starts at all. It
   requires the commenter's login to be one of the comma-separated `operator` logins (exact,
   case-insensitive membership) and the comment body to *contain* `mention`, `/wachi` or `@claude`.
   It is a substring check, and GitHub's expression `contains` ignores case, per GitHub's
   documentation. `/wachi` also matches `/wachiman`.
2. **The engine's parser** (`parseCommand` in `src/engine.ts`) decides what a started job does.
   It accepts `mention`, `/wachiman`, `/wachi` and `@claude`, case-sensitively, and
   only when the word stands alone (rules below).

So `/wachiman` is the documented command, and the other words are accepted only so a caller or a
habit from before the rename to Wachiman (the "One public name" rule in [architecture invariants](architecture.md) and the [command words](features/review-on-push.md#decisions) decision) keeps working.
A custom `mention` such as `/reviewbot` works next to them; it does not replace them.

What each kind of comment does (illustrative comments from the operator on a pull request):

| Comment | Default mention (`/wachiman`) | Custom mention `/reviewbot` |
| --- | --- | --- |
| `/wachiman review` | Review | Review |
| `/wachiman detective` | Retired word: a full `patrol` review of the pull request, with a notice | the same |
| `/wachi review` | Review | Review |
| `@claude review` | Review | Review |
| `/reviewbot review` | Job skipped | Review |
| `/Wachiman review` | Job starts, nothing happens (the check ignores case, the parser does not) | the same |
| `see docs/wachiman` | Job starts, nothing happens (substring match, but not a standalone word) | the same |

A job that starts and finds no command exits 0 without posting. It still installs Claude Code, so
it costs runner minutes but no model spend.

How the parser reads a comment, once the job has started:

- The command word must be a whole word. The character before it cannot be a letter, digit,
  underscore, `.`, `/`, `@` or `-`, and the character after it cannot be a letter, digit,
  underscore or `-`. So `docs/wachi` and `me@claude` are not commands, and `/wachi-review` is not
  either. Punctuation such as `/wachiman,` or `/wachiman:` still ends the word.
- The first match in the comment is used, on any line, and only the rest of that line is read.
  `/wachiman review` on line 3 works; text on later lines is not read as paths.
- If the first word after the command word is `detective` or `patrol-v2` (any case), it is a retired word
  ([Review modes](#review-modes)): the comment is read as `/wachiman review --mode patrol`, takes the same
  scope words and `--budget N --head <sha>`, and the reply says the word is retired.
  Any command that names a mode does the same, `/wachiman review --mode patrol` included: it reviews the whole
  pull request, even when the head was already reviewed.
- If the first word after the command word is `review` (any case), the rest of the line is the
  scope: `review` or `review src docs/api`. The two flags `--budget N` and `--head <sha>` are not
  scope words: they approve a budget for one head, and the operator's comment must carry both
  (see [how to approve a budget](costs.md#how-to-approve-a-budget)). One without the other, a flag
  without its value, a flag given twice and the `--budget=8` spelling are refused with one reply
  and no run. Anything else, including a bare `/wachiman` or
  `/wachiman, review`, is a question, and the whole comment is sent to the answer call.
- The operator is checked again by the engine when `WACHIMAN_COMMENT_AUTHOR` is set (see above).

### Scope words

Each word after `review` is compared with the pull request's changed files. A word matches a
file when it is the file's exact path or a directory prefix of it (`src` or `src/` matches
`src/a.ts`). There are no globs: `*.ts` matches nothing. Matching is case-sensitive.

- Words that match nothing (`again`, `please`, a typo) are ignored; the job log prints
  `Not paths in this pull request, ignored: …`.
- If at least one word matches, only the matching files are reviewed, from the whole pull
  request, ignoring the last-reviewed marker.
- If no word matches, the request behaves as if no path was given. **A mistyped path therefore
  does not fail.** On a head that was not reviewed yet it runs a normal unscoped review, which
  spends money on the whole pull request or on what changed since the last review. On a head that
  is already reviewed it posts `Already reviewed` and spends nothing. Check the spelling before
  relying on a scope to limit spend. This is today's behaviour; it has not been changed.
- A scoped review does not advance the incremental marker and does not change the list of files a
  partial review left unread. A path under an
  [excluded](#excluded-files) pattern is still excluded: there is no way to include it.

How to use these commands day to day is in [reviews.md](reviews.md).

## Budgets

The table lists the dollar settings. Five of them bound spending, and they bound different things:
`budget_usd`, `auto_budget_usd`, `batch_budget_usd`, `threads_budget_usd` and `answer_budget_usd`.
`ask_ceiling_usd` caps what collaborators' questions add up to on one pull request. `approve_max_usd` is not a budget: it spends nothing and only caps what
the operator may approve for one head (see the `approve_max_usd` row). Four of the five spending budgets
are per invocation: one automatic run, one comment, one thread-reply run, or one CLI call. A re-run, a
second comment, or two jobs at once each start from the full budget. The fifth, `auto_budget_usd`, adds
the automatic runs of one pull request together.

| Setting | Bounds |
| --- | --- |
| `budget_usd` / `WACHIMAN_BUDGET_USD` | The sum of what one `review` invocation spends over all its calls, first calls and retries together. |
| `auto_budget_usd` / `WACHIMAN_AUTO_BUDGET_USD` | What all **automatic** runs on one pull request spend together (the first review, push reviews, thread-reply runs), default $20: one full review (`budget_usd`, $10) plus room for push reviews. See below. |
| `batch_budget_usd` / `WACHIMAN_BATCH_BUDGET_USD` | The cap handed to each single provider call. |
| `threads_budget_usd` / `WACHIMAN_THREADS_BUDGET_USD` | The cap handed to the one call of a thread-reply run (default $0.25). |
| `answer_budget_usd` / `WACHIMAN_ANSWER_BUDGET_USD` | The cap handed to the one call that answers a question. An answer does not touch `budget_usd`, and a review does not touch this. |
| `max_daily_runs` / `WACHIMAN_MAX_DAILY_RUNS` | Not a dollar budget: how many automatic runs may start on one UTC day (default 20, `0` unlimited). See [costs.md](costs.md#the-daily-run-limit). |
| `approve_max_usd` / `WACHIMAN_APPROVE_MAX_USD` | Not a budget: the most the operator may approve for one head with `/wachiman review --budget N --head <sha>`, default $20. |
| `ask_ceiling_usd` / `WACHIMAN_ASK_CEILING_USD` | The most all questions from people other than the operator may spend on one pull request (default $3), summed from the answers' cost footers. See [Questions from collaborators](cli.md#questions-from-collaborators). |

### The ceiling per pull request

Before an automatic run plans its batches, the engine lists the pull request's reviews and its own
inline replies. It keeps those signed by this engine whose footer carries the automatic flag
(`<!-- wachi:auto -->`, written between the cost line and the signature) and adds up the dollar
amount on their cost line. Model text cannot forge either part: `<!--` is defused in everything a
model writes, and the footer is read only at the very end of the body.

- If `auto_budget_usd` minus that sum is less than $0.05 (the gate's threshold, lower than the start floor a batch needs), the run posts one
  notice, "Automatic reviews paused: $X of $Y spent on this pull request. Comment `/wachiman review`
  to review now.", and starts no model call. A second notice for the same ceiling is not posted:
  later pushes post nothing. Raising `auto_budget_usd` lets the next push run.
- Otherwise the run's budget is the smaller of `budget_usd` (or `threads_budget_usd`) and what is
  left, so the pull request cannot go far past the ceiling (Claude's per-call cap is still soft).
- The first review counts. A large first review ($1.36 on a big pull request) uses about 7% of the default $20 (`auto_budget_usd`).
- `/wachiman review` and `/wachiman <question>` are not limited and not counted. A rebase or merge with
  no change in the pull request's lines is still posted at the ceiling: it costs nothing and moves
  the marker.
- **What is not counted.** A run that is cancelled, or that posts nothing, leaves its spend in no
  footer. A thread-reply run whose replies were all dropped (its citations did not check out, or a
  push landed meanwhile) leaves its cost in the job log only. Footers show cents, so a very small
  cost rounds down. The ceiling is a guard rail on the engine's own accounting, not an invoice
  ([costs.md](costs.md)).

What one review does, in order:

1. Batches start in risk order, riskiest first, and up to four run at once. The limit is a constant
   in the engine (`BATCH_CONCURRENCY`), not a setting, and it is the same in CI and on a laptop.
2. Before each call, the engine computes what is left: `budget_usd` minus what the finished calls
   reported, minus what the calls still running may spend (their reservations). If less than the start
   floor for a batch (or $0.05 for a retry) is left and some call is still running, the batch waits, because that call may give money back.
   If nothing is running, no more calls start, and the remaining files are listed as not reviewed
   (`not run: budget spent`).
3. A call gets the smaller of `batch_budget_usd` and what is left, and that amount is reserved
   until the call finishes. Then the reservation is replaced by what the call really cost, so the
   total can never pass `budget_usd` by more than a call's own overshoot.
4. **If a batch comes back with files unaccounted for, the engine makes one more call for those
   files**, in the same slot and by the same rule: the smaller of `batch_budget_usd` and what is
   left, as long as at least $0.05 remains. A call that ended on its budget when that budget was
   what the run had left (below `batch_budget_usd`) is not retried: the files are reported as not
   reached because the call ran out of its budget. A batch starts only when the room is at least
   60% of the model's mean batch cost (never below $0.05); below that it waits for room from
   batches still running, and is reported as not reached when none comes back. Money reserved by the batches still running is not
   available to it, so a retry can get a smaller cap than the first call. A batch can therefore
   cost up to two calls. This also happens when the first call failed or returned nothing: the
   retry then covers every file of the batch.
   After a call is refused for a reason on the reviewer's side (no credit, a rejected key, a rate
   limit that outlasted its retry), no new batch starts (`not run: provider rejected the call`);
   the batches already running finish.
5. A call that threw without returning a result is counted at its cap, because what it spent is
   unknown.
6. The footer's cost is the engine's sum of the costs the provider reported for the review's
   calls. It is not an invoice.

Illustrative, with a $3 total and $0.75 a call (the v1 defaults; v2 uses $10 and $1.5): a review with five batches, each
using its full call, reaches $3.00 after four calls, so the fifth batch is not started: the first
four reserve $0.75 each, which is the whole total, and the fifth waits and then finds nothing left.
For the same reason a retry of the first batch finds nothing left either. If the calls cost less than
their cap, the money comes back as each one finishes and the fifth batch, or a retry, starts then.
All of this is arithmetic on the settings, not a measurement of any real review.

What "cap" means depends on the provider:

- **Claude Code:** the call's cap is passed as `--max-budget-usd`, a soft, client-side limit. A
  call can overshoot it, so a review can spend more than `budget_usd`.
- **Codex:** the dollar cap is never enforced. Cost is estimated from the token counts Codex
  reports, using the price table or `WACHIMAN_PRICE_PER_MTOK`. A call is bounded by its run time
  (`WACHIMAN_CALL_TIMEOUT_S`, 15 minutes by default, after which the process is killed) and by
  the observed command cap (`WACHIMAN_MAX_TURNS`, a command-count proxy for turns; the child is
  killed at the `maxTurns + 1`-th unique `command_execution`, then the call is
  [asked for its answer](providers/codex.md#when-the-command-cap-stops-a-call) within the same run
  time). Budgets still decide how many calls start, but not how much one call spends. Antigravity and OpenCode also estimate cost from tokens
  and enforce only the time limit; OpenCode also maps the turn cap to the session agent's `steps`.

Smaller edges:

- A total below a batch's start floor (60% of the model's mean batch figure, never below $0.05) is
  accepted as a setting, but no call ever starts. On the local path the run reports that it ran out of its
  budget; on the GitHub path the run checks the estimate against the room first and posts the size-gate notice
  instead, before any batch starts.
- If no batch produced any output and at least one batch's first call hit its cap, the engine posts
  a short review saying nothing was reviewed reliably, with a hint to review by path, and exits 0.
- If some batches produced output, the review is posted with partial coverage and exit 0.

Why this is not a hard dollar ceiling, what concurrent and cancelled runs cost, and what the
coverage line establishes: [costs.md](costs.md).

## Batches and excluded files

### Batches

Selected files are grouped into modules by path prefix, modules are ordered by risk (a heuristic
from file paths: workflows, credentials-like names, schema and migrations score high; docs and
styles low) and then packed into batches in that order. Each batch is one provider call. A new
batch starts when adding the next file would pass `batch_lines` (additions plus deletions) or
`batch_chars` (diff text). A single file larger than either limit becomes a batch of its own and is
not split, so a batch can exceed both limits. Neither limit is a ceiling on prompt size. The
ordering and its limits are described in [pipeline.md](pipeline.md).

### Excluded files

Excluded files are never sent to the agent and are not part of the "expected" files the coverage
line counts. A review that says all files were reviewed means all files that were not excluded.

Built-in patterns (`DEFAULT_EXCLUDE` in `src/engine.ts`):

```text
**/bun.lock   **/package-lock.json   **/yarn.lock   **/pnpm-lock.yaml   **/*.lock
**/dist/**    build/**               **/out/**
**/*.min.js   **/*.map               **/*.snap       **/*.generated.*
**/worker-configuration.d.ts
```

`build/**` matches repository-root `build/` output only, so hand-written source packages such as
`internal/build/` or `src/build/` are still reviewed. Add a nested pattern like `packages/web/build/**`
to `WACHIMAN_EXCLUDE` if your repository commits compiled output under a subdirectory.

`WACHIMAN_EXCLUDE` adds to this list; it cannot remove or override a built-in pattern. Patterns
are matched with `Bun.Glob` against each changed file's repository-relative path. Write them the
way the built-ins are written: `*.md` does not match `docs/a.md`, `**/*.md` matches at any depth.
The reusable workflow has no input for `WACHIMAN_EXCLUDE`.

With [`review.linguist_exclude`](#generated-and-vendored-files-reviewlinguist_exclude) on, the files
the base commit's `.gitattributes` marks `linguist-generated` or `linguist-vendored` are left out too.

When everything that changed is excluded or outside the requested scope, the run posts
`Nothing to review at <sha>: …` and exits 0.

## Providers and models

| | Claude Code (`claude-code`) | Codex (`codex`) | Antigravity (`antigravity`) | OpenCode (`opencode`) |
| --- | --- | --- | --- | --- |
| Where it runs | Reusable workflow and CLI | CLI only. The workflow installs neither Codex nor an OpenAI key. | CLI only (`wachiman local` and `wachiman ask`). The workflow installs neither `agy` nor a Gemini key. | Reusable workflow (`provider: opencode`) and CLI (`wachiman local` and `wachiman ask`). |
| Default model | `claude-opus-5-6` | `gpt-6.1-sol` | `gemini-4-neon` | `opencode-go/deepseek-v4.1-flash` |
| Credential | `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` (a Claude subscription) | `OPENAI_API_KEY` | Your signed-in `agy` (an Antigravity subscription); no API key is read | Your signed-in `opencode` locally; in CI `OPENCODE_AUTH_JSON` (subscription export, wins) or `OPENCODE_API_KEY`; local `OPENCODE_API_KEY` only with `WACHIMAN_OPENCODE_AUTH=api-key` |
| Binary on `PATH` | `claude` (the workflow installs a pinned version) | `codex` | `agy` | `opencode` (the workflow installs a pinned, integrity-checked version) |
| Cost | Reported by Claude Code | Estimated from tokens at a per-million-token price | Estimated from tokens at API-equivalent prices | Estimated from tokens at API-equivalent prices |
| Price needed | No | Yes. Built in for `gpt-6.1-sol` and `gpt-6-sol` ($2 input, $0.10 cached input, $10 output, $5 cache write); any other model needs `WACHIMAN_PRICE_PER_MTOK`, or the run stops in preflight. These are constants in the code, not a current price quote: check the vendor's pricing page. | Yes. Built in for the model families in [Antigravity](providers/antigravity.md#models-effort-and-cost); any other model needs `WACHIMAN_PRICE_PER_MTOK`, or the run stops in preflight. | Yes. Built in for the models in [OpenCode](providers/opencode.md#models-variants-effort-and-cost); any other model needs `WACHIMAN_PRICE_PER_MTOK`, or the run stops in preflight. In subscription and CI `oauth-token` modes a bare model name gets the `opencode-go/` prefix; `api-key` mode keeps the slug as written. |
| Dollar cap on a call | Soft | None; a time limit | None; a time limit | None; a time limit |
| `PRICE_PER_MTOK` | Ignored | Used | Used | Used |
| `EFFORT` (new in v1.4.0) | Passed as `--effort` | Passed as `model_reasoning_effort` | Passed as the model slug's effort and `--effort`, clamped to what the family accepts | Passed as the clamped `#variant` suffix of `-m`; an unknown model gets no suffix |
| Dry run login | The machine's own Claude login | The machine's own Codex login (`$CODEX_HOME` or `~/.codex`) | The machine's own `agy` login | The machine's own `opencode` login |

Before any paid call, the CLI runs the provider's preflight and exits 1 if the binary does not
answer `--version`, the credential or sign-in is missing (outside a dry run), the Claude settings
file is missing, or the model has no known price. Details of what each adapter allows the agent to
read or run: [providers/claude-code.md](providers/claude-code.md),
[providers/codex.md](providers/codex.md), [providers/antigravity.md](providers/antigravity.md) and
[providers/opencode.md](providers/opencode.md).

## Claude Code installer

`src/install-claude-code.sh` downloads one Claude Code release and verifies its checksum. The
reusable workflow runs it with the two inputs below and an install directory under the runner's
temporary directory. You can also run it yourself.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CLAUDE_CODE_VERSION` | none, required | An exact version such as `2.1.358`. A range, a tag name or an empty value is refused. In the workflow: input `claude_code_version`. |
| `CLAUDE_CODE_SHA256` | empty | 64 lowercase hexadecimal characters. If set, the download must match it. If empty, the installer reads the expected hash from the publisher's manifest for your platform, which proves the download matches what the publisher lists, not that the publisher is uncompromised. In the workflow: input `claude_code_sha256`. |
| `CLAUDE_INSTALL_DIR` | `$HOME/.local/bin` | Where `claude` is installed. The workflow sets it to a directory under the runner's temporary directory and adds it to `PATH`. |

The installer supports Linux and macOS on x64 and arm64 (and the musl variants of Linux). It needs
`curl`, and `jq` when no checksum is given. It exits 1 with a message for an invalid version or
checksum, an unsupported platform, a manifest without your platform, or a checksum mismatch.

## ripgrep

The call-site evidence searches the head with [ripgrep](https://github.com/BurntSushi/ripgrep) when
it can, and with `git grep` otherwise ([pipeline](pipeline.md#the-search)). Wachiman installs a
pinned release itself: `wachiman setup` does it on your machine and the reusable workflows do it before
the review step. The download is checked against a SHA-256 committed in `src/ripgrep.ts` before it is
unpacked; a mismatch fails the install and nothing is made executable.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WACHIMAN_RIPGREP` | empty | Absolute path of an `rg` to use. It wins over the installed copy and over `PATH`. It must answer `--version` with ripgrep 15 or newer; otherwise it is skipped and the next source is tried. The review logs one line naming the skipped source and the `rg` it used instead, or, when none qualifies, the reason of each in the line that says it uses `git grep`. |

Installed copy: `<Wachiman home>/bin/rg` (`~/.wachiman/bin/rg` unless `WACHIMAN_HOME` says otherwise),
ripgrep 15.2.0 for macOS and Linux on x64 and arm64. `wachiman doctor` has an optional `ripgrep` row
with the path and version. Without a usable ripgrep the review still works and says so in one line.

## OpenCode installer

`src/install-opencode.sh` downloads one OpenCode platform tarball from npm and verifies its
integrity. The reusable workflow runs it in all three jobs when `provider: opencode`, with an
install directory under the runner's temporary directory. You can also run it yourself.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENCODE_VERSION` | none, required | An exact version such as `2.6.6`. A range, a tag name or an empty value is refused. In the workflow: input `opencode_version` (default `2.6.6`). |
| `OPENCODE_SHA256` | empty | Optional 64 hex characters. When set, the tarball must match it and npm metadata is not read. When empty, the installer fetches the package metadata and verifies the tarball against npm's `dist.integrity` (SHA-512). Either way the installer fails closed on a missing or mismatching hash. In the workflow: input `opencode_sha256`. |
| `OPENCODE_INSTALL_DIR` | `$HOME/.local/bin` | Where `opencode` is installed (`0755`). The workflow sets it to a directory under the runner's temporary directory and adds it to `PATH`. |

The installer detects `linux`/`darwin`, `x64`/`arm64`, the x64 AVX2-less `-baseline` package and
the Linux `-musl` package; it downloads `@opencode/cli-<target>@<version>` from
`registry.npmjs.org` and extracts only `package/bin/opencode`. See
[OpenCode](providers/opencode.md#ci-authentication-and-the-reusable-workflow); the hosted
`ubuntu-latest` workflow path is not yet verified.

## Repository files

The engine reads these from the pull request's base commit, never from its head, through the
GitHub contents API. A pull request cannot change the instructions it is reviewed under; one that
edits them is reviewed under the base version and the review says the change applies after merge.

| File | Meaning |
| --- | --- |
| `.github/wachiman.md` | The repository's review focus. Optional. |
| `.github/claude-review.md` | The old name of the focus file. It is read only when `.github/wachiman.md` does not exist at the base commit, with a deprecation notice on stderr. |
| `CLAUDE.md`, `AGENTS.md` | Read from the repository root only, if present. |

Each file is cut at 64 KiB (the agent is told the file was cut). A file over the contents API's
size limit arrives with no content and is treated as cut. A missing file (404) is fine; any other
GitHub error stops the review. These files can say what to look for. They cannot add severities or
topics ([cli.md](cli.md#finding-labels)), change a budget, or turn off a check. How to write them:
[review-policy.md](review-policy.md).

### The settings file `.wachiman.yml`

`wachiman init` writes `.wachiman.yml` at the repository root ([repository settings](features/repository-settings.md)).
A repository with no `.wachiman.yml` at the base commit runs with no path rules and the review rules at their defaults (`comments_point_to_docs` off, the other three on since v2.0.0); the engine says so once, in the job log and the job summary, never in the review comment. `wachiman local` says so on stderr, naming where it looked (the merge-base, or HEAD with `--working-tree`); `wachiman ask` does not, since it is not a review. A file that exists but is empty or only comments counts as present.

It takes these optional keys; unknown keys are ignored:

```yaml
kind: monorepo          # or single; metadata only, nothing reads it yet
# Optional. Wachiman picks its own defaults; change them knowing that.
# model: claude-opus-5-6
# verifier_model: claude-opus-5-6     # only with verification on; default claude-sonnet-5-5
# effort: high
# mode: patrol         # the only mode; see "Review modes"
# ranker: jev          # rank Consider findings with TypeSafe's Jev, see "The finding ranker"; CI only
# context_graph: false # the context graph is on unless you set false; WACHIMAN_CONTEXT_GRAPH and `local --context-graph` / `--no-context-graph` win
paths:                  # optional: places a person should always look at, see "Path rules" below
  - match: ".github/workflows/**"
    severity: critical
    reason: CI can publish releases and read secrets
  - match: "src/billing/**"
    severity: high
    reason: charges customers
# Optional. Review behaviors (see "The review key" below). Since v2.0.0 the first three are on unless set to false.
# review:
#   comments_point_to_docs: true   # off unless set
#   sibling_conventions: false
#   rewritten_assertions: false
#   lockfile_check: false
#   linguist_exclude: true   # off unless set
#   adr_dir: docs/decisions   # where the decision records live; default docs/adr
# Optional. The repository's own review prompt (see "The prompt key" below).
# prompt:
#   file: docs/review-task.md
#   runs: beside   # or instead: the file replaces Wachiman's own patrol task
#   paths: ["src/db/**"]   # beside only: run the extra call on batches that hold a matching file
# Optional. Line budget of the repository memory (see "The memory key" below).
# memory:
#   min_evidence: 2
#   max_index_lines: 150
#   max_loaded_lines: 400
#   archive_after_days: 90
```

- `kind` is metadata. It never chooses an account, a profile or a binary.
- `model` is a model name, not checked beyond being non-empty (like `WACHIMAN_MODEL`).
- `verifier_model` is the model of the [verifier](features/verify.md) call, with the same rules as `model`: read from the base commit (Actions) or the merge-base (local), never from the head, and only where `WACHIMAN_VERIFIER_MODEL`, the workflow input or `--verifier-model` did not set one. It is read only when verification is on, and has no effect otherwise. On Claude Code a name that is not a Claude model Wachiman knows is skipped with a warning, as for `model`. Explicit role models from environment variables (`WACHIMAN_VERIFIER_MODEL`, `WACHIMAN_SQUAD_SPECIALIST_MODEL`, `WACHIMAN_K9_PROVIDERS`) are not limited by Claude Code's known-family list because its preflight never checks the model, so a newer Claude family is accepted; Antigravity and OpenCode still validate their provider's models.
- `effort` is `low`, `medium`, `high`, `xhigh` or `max`.
- `mode` is `patrol` (see [Review modes](#review-modes)). `patrol-v2` and `detective` are retired and read as `patrol` with a notice; any other value is ignored with a warning and the review runs as patrol.
- `context_graph` is `true` or `false` (see `WACHIMAN_CONTEXT_GRAPH` above for what it changes). The context graph is on when the key is absent. The environment variable and the `local` flags win over the file, and in Actions the file is read from the base commit like `model` and `effort`. Any other value is ignored with a warning and the graph stays on.
- A broken file never blocks a review. An `effort` that is not one of those values, a `model` that is
  not text, unparseable YAML or a file over 64 KB at the base commit (Actions) or the merge-base
  (local) is ignored with one warning (`ignored .wachiman.yml at the base commit <sha>: <reason>;
  using defaults`) in the job log or on stderr, and the run continues on the environment and the
  built-in defaults. The pull request that fixes the file is therefore reviewed, under the defaults.
  `wachiman doctor` reports the working copy as a failed check. A missing file is fine.
- `model` applies to whichever provider runs. A Claude model name with `WACHIMAN_PROVIDER=codex`
  fails the same way a wrong `WACHIMAN_MODEL` would; set a model that fits the provider your
  workflow uses.
- `paths` is a list of path rules; see [Path rules](#path-rules-paths) below.
- `review` holds opt-in review behaviors; see "The `review` key" below.
- `prompt` names the repository's own review prompt; see "The `prompt` key" below. Read by `wachiman local` and by GitHub Actions.
- `init` does not ask for `model` or `effort`; a new file carries them commented out, and a commented-out
  `paths:` example.

**The `prompt` key ([own prompt decisions](features/own-prompt.md#decisions)).**
Off unless set. Read by `wachiman local` and by GitHub Actions. `file` is a path relative to the repository
root, `runs` is `beside` (the default) or `instead`, and `paths` (optional, `beside` only) scopes the extra
call. The file holds the task only: what to look for and how to judge it. With `beside`, on every batch,
including one with no code, a review makes one more model call whose task is the file's text, inside Wachiman's
own framing (the diff, the repository instructions, the severity rules) and findings schema, with the same
tools and readable directories as the review call. Its findings carry the source `prompt`.

With `instead`, no call is added: the review call of each batch, including a batch with no code, takes the
file's text as its task, and **Wachiman's own patrol task does not run**. What stays is the framing, the
severity rules, the findings schema, the replies to review threads, batching, deduplication and the verifier.
What goes is everything Wachiman's own task adds: the built-in defect-finding text (the instruction on how to
review: read every file in full, read callers to confirm a finding), the risk facts and judgement paragraph, the
questions about what the change does to the running product and the `contracts` they produce, the data-path
questions, and the optional paragraphs of the `review` key. The file owns the task completely, so it asks for
whatever it wants. The hunk ledger and its check are added to the file's task, so the review accounts for every changed hunk. Every finding of that
call carries the source `prompt`, and the summary line says that the prompt ran instead of patrol's task and that
Wachiman's own patrol task did not run. Treat such a review as the repository's own review, not as Wachiman's
measured one.

`paths` is a glob or a list of globs, matched against each changed file (and the old name of a renamed one) the
way the [memory](#the-memory-key) areas are. With it, the `beside` call runs only on batches that hold at least
one matching file; a batch with none makes no extra call, the estimate does not count it, and the summary says
how many batches the scope left out. A `paths` value that is not a glob or a non-empty list of globs ignores the
whole `prompt` key with a notice. With `instead`, `paths` is ignored with a notice, because the call is
patrol's own and runs on every batch.

A finding of the prompt's call may sit on a file the change did not touch, when the file and the line exist at
the head commit: the prompt is invited to report what the diff now reaches. A path that leaves the repository,
a line past the end of the file, or a file another batch changed (that batch's own findings cover it) is dropped.

**Where it is read.** The setting is read at the merge-base for `wachiman local` (HEAD with `--working-tree`),
and at the pull request's **base commit** in GitHub Actions, so a branch can never change it; a run from an
`--input` file reads no setting. In Actions the file is read from the same base commit through the contents API.
A pull request that edits the file is reviewed under the base's copy, and the comment says so ("Own prompt
changed"); the edit takes effect after merge. `wachiman local --prompt <file>` (with `--prompt-runs beside` or
`instead`) reads the file from the working tree instead, and wins over the setting.

**When the file cannot be used.** Locally, a file that is missing (at the merge-base, a link, folder or submodule
counts as missing), empty, not UTF-8 text or over 64 KB stops the run with exit 2 before any model call; it is
never cut. In GitHub Actions the same file does not stop the review: it runs as if no own prompt were set, with
Wachiman's own review task, logs a warning, and the comment says "Own prompt not used" and why.

**What the reader sees.** In the comment, a finding from the prompt's call carries the mark `📝 Own prompt` in its
kind cell and "Raised by: the repository's own review prompt" in its inline body. The footer's cost line names the
file, the base commit it was read at, whether it ran beside or instead, and for `instead` that the patrol task
did not run. For `beside`, the estimate counts the extra call on every batch the scope covers. A batch with room
for the review call alone makes no beside call, and the summary line says on how many batches the prompt did not
run and how many returned nothing usable (that call is dropped); an `instead` call is the
review call, which runs whenever its batch starts, so those counts do not apply to it. A broken `prompt` key is
ignored with a notice, like a broken `review` value, and the rest of the file still applies; the run goes on
without the prompt.

**The `review` key ([the opt-in rule](features/repository-settings.md#decisions)).**
Review behavior added after the first release ships off on `@v1`: a repository turns it on here, and upgrading
1.x never turns it on for you. **Since v2.0.0** ([the version 2 defaults](research/2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off))
`sibling_conventions`, `rewritten_assertions` and `lockfile_check` are on unless the file sets them to `false`;
`comments_point_to_docs` and `linguist_exclude` stay off. Every key is `true` or `false` (`adr_dir` is a directory); absent means the default in the table below.
It is read from the same commit as `paths`, in Actions and locally, whatever `model` and `effort`
say. A value that is not `true` or `false` is ignored with a notice
(`.wachiman.yml: review.comments_point_to_docs must be true or false, got ...; using false`) and
the behavior takes its default (`true` for the three that are on since v2.0.0).

| Key | Default | Meaning |
| --- | --- | --- |
| `review.comments_point_to_docs` | `false` | The [comment rule](#the-comment-rule-reviewcomments_point_to_docs), described after the `memory` key below. |
| `review.sibling_conventions` | `true` (`false` before v2.0.0) | [Sibling conventions](#sibling-conventions-reviewsibling_conventions): a new route, handler or similar is compared with its siblings. |
| `review.rewritten_assertions` | `true` (`false` before v2.0.0) | The [rewritten-assertion rule](#the-rewritten-assertion-rule-reviewrewritten_assertions), described after the comment rule below. |
| `review.lockfile_check` | `true` (`false` before v2.0.0) | The [lockfile check](#the-lockfile-check-reviewlockfile_check), described after the comment rule below. |
| `review.linguist_exclude` | `false` | [Generated and vendored files](#generated-and-vendored-files-reviewlinguist_exclude): leave out the files the base commit's `.gitattributes` marks `linguist-generated` or `linguist-vendored`. |
| `review.adr_dir` | `docs/adr` | The [decision-record directory](#the-decision-record-directory-reviewadr_dir) the prompts name and the edit notice watches. A directory or a list of them. |

**The `memory` key ([repository memory](features/repository-memory.md)).**
It sets the line budget of the [repository memory](cli.md#memory), a folder of Markdown files in
`.wachiman/memory/`. It is read from the same commit as `model` and `effort`. Unlike them it is
read whenever that folder exists, even when the model and the effort were set explicitly, because
it decides how much memory a review loads.

| Key | Default | Meaning |
| --- | --- | --- |
| `memory.max_index_lines` | 150 | Lines `index.md` should not exceed. A longer index is still loaded, up to `max_loaded_lines`, and reported. |
| `memory.max_loaded_lines` | 400 | Lines one review loads: `index.md` plus the area files its diff selects. The engine clamps it to 1000, so a merged change cannot raise the prompt size without limit. |
| `memory.min_evidence` | 2 | Pieces of evidence a tool-found candidate needs. Stored and validated now; nothing uses it until memory capture exists. |
| `memory.archive_after_days` | 90 | Days without use before an entry is suggested for the archive. Stored and validated now; nothing uses it yet. |

A value that is not a positive whole number is ignored with a notice (`.wachiman.yml: memory.<key>
must be a positive whole number, got ...; using <default>`) and the default applies. A
`max_loaded_lines` above 1000 is replaced by 1000, with a notice.

**Precedence, highest first:** an explicit workflow input or `WACHIMAN_MODEL` / `WACHIMAN_EFFORT` / `WACHIMAN_MODE`
(an empty value counts as not set), then `.wachiman.yml`, then the built-in default. The workflow's
`model` and `effort` inputs default to empty so the file can apply in Actions. The file's `verifier_model`
follows the same order for the verifier's model, and is read only when verification is on
([repository settings](features/repository-settings.md)).

**Where it is read from ([repository settings](features/repository-settings.md)):**
these two keys change what a review costs, so the file is read at the pull request's **base
commit** in Actions, never from the head, like `.github/wachiman.md`. A pull request that edits
`model` or `effort` is reviewed under the base's values, and the change applies after merge.
`wachiman local` and `wachiman ask` read it at the commit the instruction files are read at: the
merge-base of the range, `HEAD` for `--working-tree`, or the base commit of an `--input` file. A
working-tree edit of the file is not used until it is committed. Nothing is read when both values
are already explicit.

The run says when the file decided: a `settings: model …, effort … from .wachiman.yml at …` line in the
job log (Actions) or on stderr (local), and `(from .wachiman.yml)` after the model and the effort in
the last line of a local terminal or Markdown report. The posted review footer is unchanged.
`wachiman doctor` shows the file and where the effective model and effort come from.

#### The comment rule (`review.comments_point_to_docs`)

Off by default. With nothing set, or `false`, Wachiman says nothing about comments and the prompt
sent to the model is the one it was before this setting existed.

To turn it on, commit this to `.wachiman.yml` on your default branch:

```yaml
review:
  comments_point_to_docs: true
```

It applies from the next review after the merge, because the file is read at the base commit. A
pull request that turns it on is not reviewed under it, and one that turns it off still is.

When on, the reviewer reports the comments the diff **adds** that are neither:

- a pointer to a document, such as `// See docs/adr/0053-....md` or a link to a document. It may say in
  one sentence what must not change: `// Keep this order: docs/features/sync.md`; nor
- a tool directive: `@ts-expect-error <reason>`, `eslint-disable ... -- <reason>`, `biome-ignore`,
  `prettier-ignore`, a shebang, a type annotation such as `/** @type {Foo} */`, a license header.

There is one finding per file, on the line of its first such comment, not one per comment. It is
`Consider` severity: the reviewer is told never to go higher, and the engine lowers a comment finding
titled in that format that arrives as `Fix` or `Blocker` to `Consider`. Its title starts with
`Comment (<category>):` and its body lists each comment with its line, its category and its action.
With the [verifier](features/verify.md) on, it is told that the repository turned the rule on, so it
does not drop the finding as a style preference:

| Category | Meaning | Action |
| --- | --- | --- |
| `tautology` | The comment repeats what the code says. | Delete it. |
| `stale` | The comment contradicts the code next to it. | Delete it, or move the true reason to a document and leave a pointer. |
| `excuse` | The comment justifies a hack or workaround. | Delete it and open an issue for the hack. |
| `decision record` | A real "why" that a person will need later. | Move it to a document and leave a pointer, with the constraint in one sentence when breaking it would cause a defect. |

The reviewer is a language model, so the categories are a judgement, not a lint rule. A repository
that wants every prose comment rejected mechanically needs a linter; this setting asks for a review
opinion on new comments only.

#### The rewritten-assertion rule (`review.rewritten_assertions`)

On by default since v2.0.0. With `false`, the prompt carries neither the rule nor the hint, so the
review is the same as it was before this setting existed.

To turn it off, commit this to `.wachiman.yml` on your default branch:

```yaml
review:
  rewritten_assertions: false
```

It applies from the next review after the merge, because the file is read at the base commit.

When on, a diff that changes logic in a source file and also changes what an existing assertion in the
test that covers it expects (`toBe(true)` becomes `toBe(false)`) is read under these cases, the first
that applies:

| Case | What the review does |
| --- | --- |
| A document in the repository still states the old behavior, even when the pull request describes the change, or the reviewer can name an input that now gives a wrong result | Reports it at `Fix` or higher, with the line or the input |
| The assertion checks less than before (an exact value became a partial match) and the reviewer can name a wrong result that now passes | Reports it at `Fix` |
| The pull request or a document describes the new behavior | Reports nothing |
| Nothing describes the new behavior | Asks whether it is intended, at `Consider` |

These are instructions to the model, which the engine does not enforce. To avoid the question, say in the
pull request that the behavior changes. The prompt also names the assertion's file and
line, found by a text match on the diff; a diff that only adds test cases does not trigger it. The match
compares the whole assertion line, so a rename or an added `await` inside an assertion also counts, and
an assertion split over several lines, a table row or `test.each` is not seen. A comment-only change to a
source file counts as a source change. The hint says "changes an existing assertion", never that it knows the
expected value moved.

#### The lockfile check (`review.lockfile_check`)

On by default since v2.0.0. With `false`, a changed lockfile gets no check at all, as in 1.x:
lockfiles are dropped from every review, and a pull request that changes only a lockfile gets the
"Nothing to review" notice.

To turn it off, commit this to `.wachiman.yml` on your default branch:

```yaml
review:
  lockfile_check: false
```

It applies from the next review after the merge, because the file is read at the base commit. A
pull request that turns it on is not reviewed under it, and one that turns it off still is.

When on, Wachiman reads the diff of each changed `bun.lock` and `package-lock.json`, with **no model
call and no cost**, and reports two kinds of thing, in four findings, each a `Fix` finding with fixed wording on the
lockfile line that caused it:

| Finding | What triggers it |
| --- | --- |
| Lockfile lists a dependency that its package.json does not declare | A name the lockfile records as a dependency of a workspace (its workspace entry) that the workspace's `package.json` at the head does not list, when the diff adds that package or a package it brings in. One finding per such root, on the root's added entry line (else the line that lists it in the workspace entry, else the workspace entry), naming the manifest, the root and the count and first names of the new packages it brings in. The wording does not claim an install would fail. |
| Lockfile adds a package that no package.json declares | A new package that no `package.json` of the workspace lists and that no declared package reaches through the dependencies the lockfile records, and that is not under a root of the first row. One finding per group of such packages that nothing else new depends on, on the lowest added line of its first package, naming the packages it brings in. A version bump of a package already in the lockfile is not new. |
| Lockfile lets a new package run install scripts | `bun.lock`: a new entry in `trustedDependencies`. |
| Lockfile adds a package that runs an install script | `package-lock.json`: an added `"hasInstallScript": true` line, reported on that line even when the package is declared. A bump to a version that newly gains the line is reported too; an entry npm only moved (hoisted or deduped) is not. |

The findings cannot be muted by [memory](features/repository-memory.md)
(they are `Fix` findings on security), so a known false positive, such as a package you trusted on
purpose, is answered by a person in the review thread; the only way to stop the check is to turn
`review.lockfile_check` off.

"Reaches" is judged on resolved edges: each dependency an entry records is matched to one entry by the format's own rules (npm: the nearest `node_modules` ancestor that holds the name; Bun: the nearest nested key, then the top level; an `npm:` alias only to the package it names), never by name alone, so a nested copy, a hoisted copy and an injected package that reuses a common name are told apart. A dependency that matches no single entry proves nothing, and a package reached only through one keeps its own finding. Resolving and grouping have fixed work limits per lockfile, because the head is untrusted: a key longer than 1,024 characters resolves nothing, and past the limits a dependency stays unresolved and a root is still reported but its descendants are no longer counted under it, so they are judged on their own. An install-script finding and a new `trustedDependencies` entry are always their own findings, whatever grouped the package. The dependencies are the ones the lockfile itself records, which the pull request can also edit: a change that adds a package and lists it as a dependency of one already reachable looks the same as a real transitive dependency, so this check narrows what a person must look at and does not replace reading the dependency change.

The declared names come from the `package.json` of each workspace at the head; a workspace whose
file cannot be read falls back to the names the lockfile records for it. `yarn.lock`,
`pnpm-lock.yaml` and every other lockfile are not checked, and neither is a lockfile whose diff
GitHub did not send (a very large one): the run log says which, so a missing finding is never read
as a clean lockfile. A pull request that changes only a lockfile and gets findings is posted as a
normal review (it moves the review marker like any complete review and costs nothing); one that gets none keeps the "Nothing to
review" notice. When the pull request also changes reviewable files, the findings join that review.
If that review is skipped for its size ([room gate](features/room-gate.md)),
the lockfile findings are skipped with it.

#### Generated and vendored files (`review.linguist_exclude`)

Off unless set. With it on, files your repository marks as generated or vendored are left out of the
review like the built-in excludes: any file with
`linguist-generated` or `linguist-vendored` set (`gen/** linguist-generated`, or `=true`) in a
`.gitattributes` of the **base commit**. Wachiman reads the base commit's attributes, never the
head's, so a pull request cannot take its own files out of its review by adding a mark;
`wachiman local` and `wachiman local ask` read them at the merge-base of their range (with
`--working-tree`, at `HEAD`). One `git check-attr` call answers for the whole run:

- **On your machine,** it is `check-attr --source=<base>` in your clone, which needs git 2.40 or
  newer. On an older git, or when the base commit is not in the clone, nothing is excluded and the
  output says why.
- **In a pull request run,** the checkout holds only the head, so nothing is fetched: the engine
  lists the base commit's tree through the GitHub API with the run's own token, reads each
  `.gitattributes` file there (only the root one when GitHub truncates the tree, at most 50), and
  checks the changed paths against them in a throwaway repository. No git process sees a token, and
  the workflow needs no fetch step or extra token scope. A base with no `.gitattributes` costs one
  API call and starts no git process. If any read fails, nothing is excluded and the log says so.

Marks with `=false` or `-linguist-generated` keep the file reviewed. Like the built-in patterns, a
mark cannot be overridden by a path rule, and excluded files are only counted, not listed. New files
under a directory the base marks stay excluded, and an edit to `.gitattributes` in the pull request
is not applied (it raises no policy-changed notice either). A lockfile the base marks is still read
by the [lockfile check](#the-lockfile-check-reviewlockfile_check), like any excluded lockfile.

```yaml
review:
  linguist_exclude: true
```

It is off by default because it takes files out of a review that used to read them, and a repository
that keeps third-party code under `linguist-vendored` may want a patch there read. This repository runs
with it on before it is offered as ready.

#### Sibling conventions (`review.sibling_conventions`)

On by default since v2.0.0. With `false`, the prompt sent to the model is the one it was before
this setting existed. To turn it off, commit this to `.wachiman.yml` on your default branch:

```yaml
review:
  sibling_conventions: false
```

It applies from the next review after the merge (the file is read at the base commit). When on and a
change adds a new member to a group of siblings (a route, controller, handler, use case), the reviewer
reads two or three siblings and reports each convention all of them share that the new member lacks
(a guard, a role check, validation, a documentation annotation), naming the sibling compared. A
missing access check is at least `Fix`, a missing documentation annotation `Consider`.

It costs more: the reviewer makes extra read calls and turns per batch to read the siblings.

#### The decision-record directory (`review.adr_dir`)

The review assumes a repository keeps its decision records in `docs/adr/`. It tells the model so ("the
ADRs in `docs/adr/` hold its decisions"), tells it never to report an edit of a file there, and posts
its own `Info · adr` notice, "Edits an accepted decision record", for each file under a `docs/adr/`
directory (at any depth) that the change edits. If your records live elsewhere, name the directory:

```yaml
review:
  adr_dir: docs/decisions        # or a list: [docs/decisions, packages/api/adr]
```

It applies from the next review after the merge (the file is read at the base commit, so a pull
request cannot point the review away from its own records). The directory replaces `docs/adr/` in the prompt, in
the `adr` topic's description and in the notice; with no `adr_dir` nothing changes. Each entry is a
directory of the repository: `./` and a trailing `/` are dropped, and an absolute path, a path with `..` (even one that would collapse into a valid directory, such as `docs/sub/../decisions`) or an empty value is ignored with a
notice (`.wachiman.yml: review.adr_dir must be a directory of the repository ...; using docs/adr`).

The notice is for a record the change **edits, renames or removes**. A record the change **adds** edits
nothing accepted, so it gets no notice. A file whose diff GitHub left out (a very large one) is
not known to be new and keeps the notice. A record renamed out of the directory keeps it too. In an
incremental review (a later push), the new-or-edited call is made on what changed since the last
reviewed commit, so a record added by an earlier push of the same pull request and edited by a later one
gets the notice. The setting names directories of record files only: a
`## Decisions` section inside a feature document is not a record file, and no directory setting
recognises it.

### Path rules (`paths`)

A repository can name the places a person should always look at. The built-in path heuristic
(`ipc`, `preload`, workflows and similar) stays as it is; a rule adds the maintainer's own say on top
of it. The design is in the [path rules decision](features/repository-settings.md).

```yaml
paths:
  - match: ".github/workflows/**"
    severity: critical
    reason: CI can publish releases and read secrets
  - match: "src/billing/**"
    severity: high
    reason: charges customers
```

Each entry has three fields:

| Field | Meaning |
| --- | --- |
| `match` | A glob with the syntax of the [exclude patterns](#excluded-files), matched against the repository-relative path of each changed file. A renamed file is matched on its old and its new path; the more severe rule applies. A directory needs `/**`: `src/billing` and `src/billing/` match no file, while `src/billing/**` matches every file under it. |
| `severity` | `critical`, `high` or `medium`. This set belongs to path rules; it is separate from the severities of findings, and a match is not a finding. |
| `reason` | Non-empty text saying why the path matters. The review quotes it, and it is kept on one line. |

Unknown keys inside an entry are ignored. A missing or empty `match`, an unknown `severity`, an empty
`reason`, an entry that is not a mapping or a `paths` that is not a list is an error that names the
entry (see "A broken file" below). An empty list is the same as no `paths`. When several rules match a
file, the most severe wins; on a tie, the first in the file.

**What a match changes:**

- **Order.** A matched file is packed before every other file, across modules, not only first in its
  module: `critical` before `high` before `medium`, tests and documents included: the maintainer named the path. When a budget runs out,
  the lower-ranked files are the ones left unread.
- **The prompt.** The file's line in the batch's file list carries `path rule <severity> (<match>): <reason>`.
- **The risk map.** The review lists the matched file with its rule and reason in place of the
  heuristic's reason. For `critical` and `high` the line ends with "a person should approve this
  change". That is advice: Wachiman never approves, requests changes or blocks a pull request.
- **The level and the grade.** `critical` and `high` make the path level high, so the
  [PR confidence grade](pr-confidence.md) is at most B; `medium` is a medium path and alone keeps
  the grade at A. A matched file takes its level from its rule, not from the heuristic, so a rule can
  also lower a file the heuristic scores high.
- **The room gate.** A `critical` match does not lift the [room gate](costs.md#the-room-gate).
  When the gate skips a run, its comment lists the changed files that match a `critical` rule, with
  their reasons (up to 20), and says a person should read them. Nothing is sent to a model.

**Where the rules are read from.** Always from the pull request's base commit in Actions, and from the
merge-base (or `HEAD` for `--working-tree`) in `wachiman local`, never from the head, and whatever
`model` and `effort` inputs say. So a pull request cannot remove its own path from the list. When a pull
request edits `paths` (or the head copy of the file cannot be parsed, or the file is deleted from a base
that had rules), the review says **Review policy changed**: it ran under the rules at the base commit,
and the new rules apply after merge. For that review `.wachiman.yml` counts as a critical path, so it is
read first, quoted with "a person should approve this change", and the risk level is high. A change of
only `model`, `effort` or `kind` is not a policy change.

**A broken file.** An invalid `paths` is ignored with the same warning as any other broken
`.wachiman.yml`, and the run continues on the defaults, without rules.

**Without `paths`,** ordering, prompts, risk maps and grades are unchanged from the built-in heuristic.

**Out of scope.** Wachiman does not import CODEOWNERS or branch protection (ownership says who, not how
dangerous). A rule cannot un-exclude a file: one dropped by the built-in exclude list or `WACHIMAN_EXCLUDE`
stays dropped. A rule cannot set a model or an effort for its files.

**Prior art.** The idea that some paths always need a person comes from the Claude Code team's account of
its own review process, section
[The life of a change](https://claude.dev/blog/solving-code-review-at-anthropic/#the-life-of-a-change)
("Some paths always need a person"). It is inspiration, not an endorsement, and their results are not
Wachiman results.

## Not configurable

Each of these is a fixed behaviour of the engine at this release:

- Anything in `.wachiman.yml` beyond `kind`, `model`, `verifier_model`, `effort`, `mode`, `ranker`, `paths`, `memory` and `review` (every other setting stays an input or a variable): budgets, an account, a profile or a binary are not read from it.
- A way to include a file that matches a built-in exclude pattern.
- The built-in file risk scores and the order they produce (a repository can only add [path rules](#path-rules-paths) over them).
- The set of severities and topics.
- The posted review event, which is always `COMMENT`.
- A provider plugin system. The two adapters are built in.
- Routing provider calls through a proxy or a different base URL.

## Validation and errors

| Message or symptom | Cause | Exit |
| --- | --- | --- |
| `WACHIMAN_X must be a positive number, got "…".` (or `positive integer`) | A numeric setting is zero, negative, not finite, or (for lines and chars) not whole. | 2 |
| `WACHIMAN_TRIGGER must be a lowercase event action such as synchronize, got "…".` | The trigger has capitals, digits, spaces or punctuation. | 2 |
| `WACHIMAN_EFFORT must be one of low, medium, high, xhigh, max, got "…".` | The effort (new in v1.4.0) is not one of the five names. | 2 |
| `WACHIMAN_OPENCODE_AUTH must be subscription or api-key, got "…".` / `WACHIMAN_OPENCODE_AUTH works only with ...` | `WACHIMAN_OPENCODE_AUTH` has an invalid value or is set outside a local command form (CI uses `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY`). | 2 |
| `Unknown provider "…". Accepted values: claude-code, codex, antigravity, opencode.` | `WACHIMAN_PROVIDER` is something else. | 2 |
| `GH_TOKEN is not set`, `GITHUB_REPOSITORY is not set`, `REQUEST is not set` | A required variable is missing or empty. | 2 |
| `--repo-dir … is not a directory.` | The directory does not exist. | 2 |
| `WACHIMAN_PRICE_PER_MTOK must be "input,cached_input,output[,cache_write]" in USD per million tokens, got "…".` | The price is not three or four comma-separated numbers of 0 or more. Raised as an ordinary error, not a usage error. | 1 |
| `Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set` / `OPENAI_API_KEY is not set` / `Neither OPENCODE_AUTH_JSON nor OPENCODE_API_KEY is set` | Missing credential outside a dry run (for OpenCode CI, both variable names are shown). | 1 |
| `OPENCODE_AUTH_JSON is not valid JSON` | The CI OpenCode subscription export is not JSON; export it again with `opencode auth export --standalone opencode`. | 1 |
| `The Claude Code binary "claude" did not run (--version)` / `The Codex binary "codex" did not run (--version)` / `The Antigravity binary "agy" did not run (--version)` / `The OpenCode binary "opencode" did not run (--version)` | The binary is missing or broken. | 1 |
| `No price is known for model "…"` | A Codex (API-key mode), Antigravity or OpenCode model without a built-in price and without `WACHIMAN_PRICE_PER_MTOK`. Local Codex subscription mode instead warns once and returns `costUsd: 0, costKnown: false` (counted at the per-call cap by the engine). | 1 |
| `The operator login is empty.` / `…must not contain whitespace…` / `…has an empty entry…` / `…is not a GitHub login…` / `…is still the template placeholder "…".` | `comment`, `threads` or `memory remember` ran with an invalid or placeholder operator list. | 1 |
| Workflow annotation `operator is not set` | The `operator` input is invalid, empty or a placeholder. | job fails |

The full list of exit codes, including ones that can follow a posted review, is in
[cli.md](cli.md#exit-codes). Symptom-by-symptom recovery is in
[troubleshooting.md](troubleshooting.md).
