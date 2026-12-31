# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue. Use GitHub's private
vulnerability reporting: the "Report a vulnerability" button under this repository's Security tab.
It is enabled once the repository is public (GitHub does not offer it on private repositories).
Include what you did, what you expected and what happened.

This is a one-person project: reports are handled on a best-effort basis, with no SLA.

## Trust assumptions

Every program Wachiman starts, file it writes and network destination it contacts is listed in
[docs/on-your-machine.md](docs/on-your-machine.md), with the code that shows each one. If the code
does something that page does not list, report it as above.

These assumptions are what make the tool acceptable to run with an API key, or with a Claude
subscription token (see "A subscription token instead of a key" below). Everything below
describes the default Claude Code workflow (`review.yml` with `provider: claude-code`) unless a
sentence says otherwise. If an assumption does not hold for your repository, do not install it.

- **Only trusted people can push branches to a repository that runs it.** The review job holds
  your API key (or your subscription token), and on `pull_request` GitHub runs the workflow file from the pull request's own
  branch. A person who can push can therefore change the workflow and read the key or the token. Nothing in
  this tool defends against that. The same holds for `pull_request_review_comment`, the event that
  starts a thread-reply run: it is documented to run the workflow file from the pull request's merge
  commit and to give a same-repository head the repository's secrets, like `pull_request`, but the
  first real install has not yet verified that ([thread replies](docs/features/thread-replies.md#gotchas)).
- **Fork pull requests are excluded from review.** The automatic job skips them. The on-demand job
  reads the pull request's head repository name with the job's token, and stops before checking
  out or reviewing the head if it is not the calling repository. Data about a fork pull request
  (such as that repository name) can therefore reach a job; the review of its code does not run.
  GitHub's default is to give `pull_request` runs from forks no repository secrets, but this tool
  does not enforce that and does not rely on it alone. `pull_request_target` is not used and must
  not be added.
- **The engine never runs inside the reviewed head.** The reusable workflow checks the head out
  into `head/` and the engine into a sibling `engine/`, and starts Bun with `engine/` as its
  working directory, `--no-env-file` and `--config=bunfig.toml` (the engine's own file). Bun
  therefore does not load a `bunfig.toml` (whose `preload` runs code) or a `.env` file (which could
  set `ANTHROPIC_BASE_URL` or a proxy) from the head. The head's path is passed with `--repo-dir`.
  The agent CLI gets an allowlisted environment: no GitHub token, base URL, proxy or runtime
  option (see [docs/providers/claude-code.md](docs/providers/claude-code.md)).
- **The agent is configured to only read.** In the default workflow, Claude Code runs with
  `--restricted`, `--strict-mcp-config`, `--tools Read,Glob,Grep` and the adapter's own settings
  file (which denies `Bash` and `/proc` reads; see
  [docs/providers/claude-code.md](docs/providers/claude-code.md)). With the default pinned
  version (2.1.358) and the tested configurations, that leaves it no shell, starts no MCP server, ignores
  the user, project and local settings of the branch under review, and gives it no GitHub token in
  its environment. **Managed Claude Code settings on the runner still apply**, so a self-hosted
  runner with managed settings is unsupported until it is tested, and the claims stop
  at the versions and checks listed under "What is unverified". They do not cover Codex or
  OpenCode (see the sections below). Each call has a spend cap, which for Claude Code
  is soft: a call can overshoot it (see [docs/costs.md](docs/costs.md)).
  The one exception is `wachiman local --allow-web-fetch` on a developer's own machine: it adds
  `WebFetch`, so the agent may read web pages (at most 3 a call, by the prompt's instruction). It is
  off unless that flag is given, refused in CI, and every destination it contacts is named by kind in
  [docs/on-your-machine.md](docs/on-your-machine.md); the hosts themselves are chosen by the model and are not listed.
- **The CLI holds the credentials.** It posts the review and posts nothing at all (it stops with an
  error) if any text it would post (the review body, its inline comments, thread replies, refusal
  notices and answers) contains any configured credential in the engine's environment
  (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`, `GH_TOKEN`,
  `GITHUB_TOKEN`, `TYPESAFE_API_KEY`, `WACHIMAN_LEDGER_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`),
  plus, while an OpenCode adapter is active (provider, verifier, squad specialist or K9 provider),
  every long secret string extracted from `OPENCODE_AUTH_JSON` — verbatim (for the
  active provider credential of any length, and for other engine environment credentials of at least
  12 characters) or in reversed, base64/base64url, hex, percent-/`\xNN`/`\uXXXX`-encoded, or
  whitespace-/punctuation-split form (for values of at least 12 characters) — or anything shaped like
  a provider API key (`sk-ant-…` for Claude Code, `sk-…` for Codex). After that refusal check passes,
  common non-environment credential shapes (GitHub `ghp_`/`ghs_`/`gho_`/`ghu_`/`ghr_`/`github_pat_`,
  AWS `AKIA`/`ASIA`, Slack `xox*-`, Google `AIza`, and PEM private keys) are redacted to `[REDACTED]`
  before posting. It is not a general entropy scanner and novel encodings (such as custom ciphers)
  can still bypass it. Text that merely looks like a provider API key (an example `sk-ant-…` key in
  a diff, say) still stops the post.
- **A subscription token instead of a key.** The reusable workflow also accepts
  `CLAUDE_CODE_OAUTH_TOKEN`, a token made with `claude setup-token`
  ([Anthropic's page](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)).
  When it is present the agent gets it and never the API key; the engine only passes the variable
  to the unmodified `claude` binary, never reads `~/.claude` or the keychain, and never calls the
  API with the token itself ([model providers](docs/features/providers.md#decisions)).
  What changes for the trust assumptions: the token is tied to one person's subscription and shares
  that plan's usage limits; anyone who can change the workflow on a branch of the same repository can
  read it, exactly as with the key; Anthropic recommends an API key for a secret shared across an
  organisation's repositories; and a personal plan is under Anthropic's consumer terms (training
  setting, retention). The token "can only make model requests", so a leak does not expose the
  account's sign-in, but it can spend the plan's usage until you revoke it. Wachiman never falls back
  from the token to an API key.
- **Only trusted people can start a run on demand.** Only an operator's `/wachiman` comment (or its `@claude` alias) starts
  an on-demand run. `operator` may list several GitHub logins, comma-separated with no spaces
  (`alice,bob`); each is matched exactly and case-insensitively, and every consumer choosing that
  list is trusting every listed account. Only replies from `OWNER`, `MEMBER` or `COLLABORATOR`
  reach the agent.

- **Supply chain, and the maintainer.** The ref a consumer names decides which code runs with
  their key. The default is the floating major tag `@v1`: each stable 1.x release, security fixes
  included, runs with the consumer's key before the consumer has read it, and one account with
  repository admin rights (or one leaked release token) can move `v1` and change what every `@v1`
  consumer runs ([#8](https://github.com/niway-dev/wachiman/issues/8)). To hold one version, pin an
  exact release tag (`v1.3.0`). A tag ruleset on `v*` stops exact tags being moved or
  deleted. It is a GitHub setting, not a file in this repository; it was read as active on 2026-12-27,
  and a repository admin can bypass it ([docs/releasing.md](docs/releasing.md); the release
  process uses that bypass to move `v1`). So a maintainer with admin rights keeps the ability to move
  an exact tag, and a consumer who pins one trusts this project's maintainer not to. A full commit
  SHA cannot be moved this way; it is the stronger pin, at the cost of a less readable caller file.
  Consumers can receive new releases as Dependabot pull
  requests, but only if they enable Dependabot for GitHub Actions in their own repository (see
  [docs/install.md](docs/install.md)). Third-party actions in this repository's workflows are
  pinned by full commit SHA and updated by Dependabot. The Claude Code binary is downloaded at a
  pinned version and checked against a SHA-256 before it is installed. By default that hash comes
  from the publisher's own manifest, so the check shows the download is intact, not that the
  publisher is trustworthy; a consumer can pin the hash itself (see
  [docs/providers/claude-code.md](docs/providers/claude-code.md)). The OpenCode binary is installed
  from a pinned npm platform tarball at `registry.npmjs.org`; its integrity is checked against the
  caller's `OPENCODE_SHA256` when set or npm's `dist.integrity` (SHA-512) otherwise before only
  `package/bin/opencode` is extracted, and a missing or mismatching hash fails the job closed. As
  with Claude Code, npm's metadata proves the download matches what was published, not that the
  publisher is trustworthy (see
  [docs/providers/opencode.md](docs/providers/opencode.md#ci-authentication-and-the-reusable-workflow)).

- **Changes to this repository.** Before the test shards, `typecheck`, `usage` and `package` jobs,
  CI runs `scripts/security-gate.ts`, which rejects hidden characters, letters in code that can pass
  for ASCII ones, symlinks, submodules, and the triggers `pull_request_target` and `workflow_run`;
  those jobs do not start if it fails. On a pull request, CI first runs the base commit's copy of the
  gate against the pull request's tree, read only as data, so a weakened gate cannot pass its own
  change; that run also rejects any rise in `scripts/ratchet-baseline.json`. The pull request's copy
  runs after it. The workflow itself is still the pull request's, as are `scripts/ratchet.ts` and the
  lint settings, so a change to any of them needs a human reader:
  [`.github/CODEOWNERS`](.github/CODEOWNERS) requests the maintainer's
  review on them and on the paths that handle credentials, CI and releases. Requiring code-owner
  review and passing CI checks before a merge is a hosted ruleset on `main`; on 2026-12-27 it was
  active (1 approving review, code-owner review, and the CI status checks, with a pull-request
  bypass for repository admins).

This is not a sandbox. Managed Claude Code settings on the runner still apply, and self-hosted
runners with managed settings are unsupported until tested.

## OpenCode in CI

The reusable workflow supports `provider: opencode` with two optional secrets. `OPENCODE_AUTH_JSON`
is an OAuth export from `opencode auth export --standalone opencode` that selects
`auth: "oauth-token"` and wins over `OPENCODE_API_KEY` with no fallback. Wachiman validates it as
non-empty valid JSON and imports it per call with `opencode auth import --standalone` on stdin into
a `0o700` scratch `XDG_DATA_HOME`, then deletes that scratch directory after preflight and in each
call's `finally`; the export never enters child env, argv or error messages. With no export,
`OPENCODE_API_KEY` selects `auth: "api-key"` and is forwarded only with fresh scratch
`XDG_DATA_HOME`/`XDG_STATE_HOME`. Both credentials are covered by the outgoing secret guard
(`OPENCODE_API_KEY`, and every long string extracted from `OPENCODE_AUTH_JSON`, verbatim or
obfuscated). The hosted `ubuntu-latest` workflow path, including the installer and OpenCode's
`/proc` deny rules, is **not yet verified**, nor is whether OpenCode rotates refresh tokens on use
(if it does, a static export could need re-exporting after the first refresh). `wachiman-platform.yml` keeps its OIDC ledger guard:
with a `ledger_url` and a job OIDC request token, `loadConfig` refuses `opencode` (only
`claude-code` is accepted there). The footer's `ESTIMATE_NOTE` wording also remains the shared
Claude wording.

## Codex is not the workflow's provider

The Codex adapter ([docs/providers/codex.md](docs/providers/codex.md)) is available from the command
line only. The reusable workflow does not install Codex or pass `OPENAI_API_KEY`. Everything above
about read-only tools does not apply to it: Codex's model reads by running shell commands inside
Codex's own sandbox, so it can run code from the head there. Its Linux sandbox on GitHub runners and
its API-key login have not been verified, and it has no per-call dollar cap. Do not run it on a
branch you do not trust.

## The finding ranker sends code to TypeSafe

The finding ranker is off by default. When you turn it on (the `ranker` workflow input, `ranker: jev` in
`.wachiman.yml`, or `--ranker jev` locally) and set your own `TYPESAFE_API_KEY`, each eligible Consider
finding goes to `api.typesafe.ai`: its path, line, severity, title and body, plus 61 lines of the cited
file at the reviewed commit. That is a second destination for your code, besides the model provider, and
it is the only one that is not your model account. TypeSafe's retention and training policy was not found
in its public documentation on 2026-12-04, so treat it as unknown before you turn the ranker on for a
private repository.

- The key is read from the environment, sent only in the `Authorization` header, and never put in a
  prompt, a log line, a comment or the result. It is not in the reviewing agent's environment
  (`src/ranker/child-env.test.ts`), and the workflow passes it only to the steps that run a review.
- In CI the switch comes from the workflow input or from `.wachiman.yml` at the pull request's base
  commit, never from the head, so a pull request's edit to that file cannot turn the ranker on
  ([repository settings](docs/features/repository-settings.md)). Locally the file is ignored: only
  `--ranker jev` or `WACHIMAN_RANKER=jev` turn it on. The input and the `TYPESAFE_API_KEY` secret come
  from the caller workflow, so a same-repository pull request that edits its caller can still pass
  them, the same trust the Anthropic key already carries.
- `WACHIMAN_RANKER_URL` must be https, or http to `localhost`, `127.0.0.1` or `[::1]`. Any other
  address makes no call, and redirects are refused, so the key cannot be sent elsewhere.
- A failed or slow call leaves the review as it was. The ranker never changes a finding's severity and
  never removes one.

## What from the head is executed, and what is read

The one exception is `wachiman local --exec` on a developer's laptop (never in Actions, where the
flag does not exist): one K9 unit, `repro`, may run `bun test`, `bun -e`, `node -e`, `go test`,
`vitest` and `pytest` on a copy of the head. It runs only when every commit under review is authored
by the developer's own `git user.email`, or with `--trust-head`. It is not a sandbox: those commands
run code from the head with the developer's privileges
([bounded local execution](docs/exec.md),
[its decisions](docs/features/exec.md#decisions)).

The context graph can also start a language server (`gopls`, `typescript-language-server`) that is
already on the PATH, in the reviewed checkout with a scrubbed environment; a server can still run
code from that checkout. With the default `WACHIMAN_CONTEXT_LSP=auto` it starts only in
`wachiman local`; in Actions only with `WACHIMAN_CONTEXT_LSP=on`
([context graph language server](docs/features/context-graph-lsp.md)).

Never executed by the engine: the head's Bun configuration and environment files, and its Claude
Code settings and hooks (see above). Still read as data: the head's files through the agent's read
tools. The review instructions (the focus file `.github/wachiman.md`, `CLAUDE.md` and
`AGENTS.md`) are read from the pull request's base commit, never from the head, and the prompt
says the head's copies are content under review. Neither provider starts inside the head: each
runs in an empty scratch directory and gets the head as a readable directory (`--add-dir` for
Claude Code), so the head's `CLAUDE.md` is not auto-loaded as project memory
(`test/provider-isolation.test.ts`, [the Claude Code provider](docs/providers/claude-code.md)).
Content the agent reads on purpose, by absolute path, can still
try to steer the review (prompt injection); that is what the read-only tools, the budget caps and
the trust assumption are for.

The model's text cannot forge the engine's state, and GitHub-posted model text passes through
`sanitiseMarkdown` (`src/review-format/escape.ts`): HTML comments are neutralised everywhere
(`<!--` / `-->`), and Markdown image openers (`![`), HTML media/embed tags (`<img>`, `<image>`,
`<picture>`, `<source>`, `<svg>`, `<video>`, `<audio>`, `<iframe>`, `<embed>`, `<object>`, `<input>`),
and `@mentions` (including `&#64;`, `&#x40;`, `&commat;`, outside words and dotted-host `http(s)://`
URLs) are defused unconditionally with U+200B (including inside code blocks/spans, so Markdown parser
differentials cannot bypass the filter), while normal `[text](url)` links stay clickable. Because
HTML comments are defused everywhere, the model cannot write the incremental marker (which would make
the next run skip unreviewed commits) or the hidden signatures the engine uses to tell its reviews
and threads from other `github-actions[bot]` workflows. Until reviews posted before signatures
existed are gone, an unsigned review or thread in the old format is still accepted, and another
workflow in the same repository could imitate it.

The "copy the files" install cannot separate engine and head: the copied engine sits in the
consumer repository, so on `pull_request` it is the pull request's own copy. It uses the same Bun
flags, but the reusable workflow is the preferred install.

## What is unverified

- That the `v*` tag ruleset stays as it is. On 2026-12-27 it was active (no update, deletion or
  force-push of a `v*` tag), with a bypass for repository admins. It is a hosted setting, so no file or
  test here would show a later change.
- That Bun's `--no-env-file` and `--config=` keep out every runtime file. Only `bunfig.toml`
  `preload` and `.env` are tested (on the pinned Bun, `test/bun-isolation.test.ts`); other files Bun can
  read from a working directory are avoided by never using the head as one, not by a test.
- The new workflow layout has not been exercised in a full paid run.
- What TypeSafe does with the code it receives (retention, training): not found in its public documentation on 2026-12-04.

- Whether the `/proc` denial and the unloaded instruction files hold on a platform or version other than the
  ones checked. The opt-in Linux harness (`test/provider-isolation.test.ts`) passed on the pinned 2.1.358
  (Linux x64 only) and on 2.1.336; the instruction files were also checked on 2.1.304 and, by a `--restricted`
  probe only, on 2.1.314. The opt-in harness
  `test/provider-isolation.test.ts` re-checks any binary; the child environment must never carry
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`, which makes `--add-dir` directories load.
- The hardening flags have been checked to be accepted by the CLI, but they have not been
  exercised in a full paid review.

Claims about hardening are limited to what has been tested, and none is a guarantee against a
malicious branch.
