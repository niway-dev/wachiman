# What Wachiman does on your machine

This page lists everything Wachiman installs, runs, reads, writes and sends over the network, so
you can check it against the code. If the code does something that is not on this list, treat that
as a bug and report it privately ([SECURITY.md](../SECURITY.md#reporting-a-vulnerability)).

Last checked against the code: the network table on 2026-12-02 at version 1.22.2 (`test/egress.test.ts` passes, and the opt-in telemetry of 1.22.0, `DO_NOT_TRACK` of 1.21.0 and the ripgrep download are listed). The other sections were last read line by line on 2026-11-23 at version 1.20.0, and the releases since were checked only against `CHANGELOG.md`. Every statement names the file or
function that shows it. A statement marked **not verified** is one the code alone cannot prove;
[What is not verified](#what-is-not-verified) collects them.

Paths are relative to the repository root. The npm package ships `src/`, `skills/`, `templates/`,
`bin/wachiman.js`, `bin/launcher-args.js`, `bunfig.toml`, `LICENSE` and `README.md`, and omits every
`*.test.ts` file and `fixtures/` folder (`files` in `package.json`).

**Not in the npm package:** `scripts/`, `docs/`, `test/`, `.github/`, and the rest of the
repository. The developer scripts named below run only from a checkout.

## What installing adds

`npm i -g wachiman` (or `bun add -g wachiman`) puts the `wachiman` package in your global package
folder. Its `package.json` declares three runtime dependencies and no `postinstall` of its own:

| Dependency | Version | What it is for |
| --- | --- | --- |
| `bun` | 1.5.0 | The runtime that runs Wachiman's TypeScript (`bin/launcher-args.js` starts it) |
| `chalk` | 5.6.2 | Terminal colors |
| `@clack/prompts` | 1.9.0 | Terminal prompts |

**Dependency versions: no published shrinkwrap.** Wachiman deliberately does not publish
`npm-shrinkwrap.json`. The three direct dependencies above are pinned to exact versions in
`package.json`; their transitive dependencies are resolved by the package manager and can differ
between installations of the same Wachiman release. The decision is to keep this packaging model,
not to treat a published lockfile as a security requirement. A shrinkwrap would fix more of the
dependency tree, but would also make Wachiman releases responsible for updating those locked
versions. It would not establish that the dependencies are safe. Reconsider this choice if
transitive version drift causes a reproducible installation or compatibility problem.

**The `bun` dependency runs an install script.** The npm package `bun` has a `postinstall`
(`node install.js`). It is not code from this repository. According to its `install.js` (read it
with `npm pack bun@1.5.0`), it first looks for the platform package `@oven/bun-<platform>` that npm installs as an optional dependency. If that
is missing, it runs `npm install @oven/bun-<platform>@1.5.0` in a temporary folder, and if that fails
it downloads the same package's tarball from `registry.npmjs.org`. Treat it as install-time tooling
that contacts the npm registry. With `--ignore-scripts`, npm skips it and Wachiman uses a Bun that
is already on your `PATH` (`bin/launcher-args.js`, function `findBun`). Wachiman never runs
the Bun install commands it prints when Bun is missing (`bin/launcher-args.js`); it only shows them.

**Files Wachiman writes outside the repository you are in.** Nothing else is written outside a
repository, apart from temporary folders (below):

| Path | Written by | What it holds |
| --- | --- | --- |
| `~/.wachiman/` (or `$WACHIMAN_HOME`) `config.json` | `wachiman setup`, `wachiman profile`, `wachiman project` (`src/accounts/config.ts`, `src/accounts/commands.ts`, `src/setup/run.ts`) | Which Claude profile each project uses; profile names and directories |
| `~/.wachiman/claude-<name>/` | `wachiman profile create` (`src/profiles.ts`) | A Claude Code configuration folder that `claude` fills when you sign in. Wachiman does not write your sign-in into it |
| `~/.wachiman/history/<repo>/` | `wachiman local --history` (or `WACHIMAN_HISTORY=1`) and always `wachiman loop`, `wachiman history --verdict` (`src/history/store.ts`, `src/loop/state.ts`) | Past review results, including finding text, your verdicts, loop state |
| `~/.wachiman/usage.sqlite` (mode 0600) with `usage.sqlite-wal` and `usage.sqlite-shm`, `~/.wachiman/usage-spill/` | Always `wachiman local`, `loop`, `ask`, `eval run` (review arms and judge calls) and the drafting call of `memory seed`; `wachiman usage import` (`src/usage/store.ts`, `src/usage/spill.ts`, `src/local-usage.ts`, `src/eval/judge.ts`); `wachiman ledger push` updates upload watermarks (`src/ledger-sync/push.ts`, `src/ledger-sync/db.ts`) | The [usage log](usage-log.md): cost, tokens, sizes, file paths and branch names for each run and call. No code, no finding text. A write that fails is kept in `usage-spill/` and imported by the next run. Never written on GitHub Actions. Figures leave it only for the current GitHub repository when you connect a sync token and explicitly run `wachiman ledger push` or `wachiman sync` (`command = 'eval'` rows are excluded from `ledger push` and `sync`) |
| `~/.wachiman/index.sqlite`, `~/.wachiman/dashboard.html` | `wachiman status`, `wachiman dashboard` (`src/store/index.ts`, `src/store/command.ts`) | A rebuildable index of the history, and the static dashboard page |
| `~/.wachiman/eval.sqlite` (mode 0600) with `eval.sqlite-wal` and `eval.sqlite-shm` | `wachiman eval run`, `eval compare` (reveal audit), `eval verdict`, `eval list` and `eval delete` (`src/eval/store.ts`, `src/eval/command.ts`, `src/eval/compare.ts`) | The local eval store: cached review results (including finding text), judge results, human verdicts, run metadata and holdout reveal audit rows. `wachiman eval mine` does not open it. `wachiman eval delete --all` clears all runs, cached results, judge results and human verdicts; delete the file directly to remove the SQLite file itself |
| `~/.wachiman/telemetry.json` (mode 0600) | `wachiman init` (when you answer its question), `wachiman telemetry on`, `off` and `reset` (`src/telemetry/consent.ts`, `src/telemetry/command.ts`, `src/init/telemetry.ts`) | Your usage-telemetry choice (`yes` or `no`) and, after a yes, a random installation ID. Nothing else |
| `~/.wachiman/update-check.json` (mode 0600) | `wachiman local`, `doctor`, `status` on a terminal, and `wachiman upgrade` (`src/update-check/cache.ts`) | When the npm registry was last asked, the version and release metadata it named for `latest` and `next`, and when an update notice was last shown. No identifier, nothing about you or the repository. `--no-update-check` or `WACHIMAN_NO_UPDATE_CHECK` stops it being written |
| `~/.wachiman/tools/lsp/` | `wachiman lsp install`, and the `Install TypeScript LSP` step of the Actions workflow when `context_lsp` is `on` (`src/context-graph/lsp/install.ts`, `src/install-ts-lsp.ts`) | The pinned `typescript-language-server` and `typescript` packages and a `package.json` that records their exact versions. Written only on that command or input, never by a review |
| `~/.wachiman/ledger/credentials.json` (mode 0600) | `wachiman ledger connect` (`src/ledger-read/credentials.ts`) | The ledger URL and a **read or sync-scoped token, in plain text** |
| `~/.wachiman/ledger/sync.json` (mode 0600) | `wachiman ledger sync-config` (`src/ledger-sync/config.ts`) | On-demand sync settings: an optional machine label (`{machineLabel?}`). No token |
| `~/.wachiman/ledger/<account>/<day>.json`, `pull.json` | `wachiman ledger pull`, `--refresh` (`src/ledger-read/files.ts`) | Spend entries downloaded from the ledger (including `source: "local"` entries, which `status` and `dashboard` skip as Actions rows). No token |
| `~/.wachiman/memory/…`, `~/.wachiman/memory-candidates/…`, `~/.wachiman/memory-choice/…` | `wachiman memory` (`src/memory/personal.ts`, `src/memory/candidates.ts`) | Your personal review memory and unproposed memory entries, keyed by your `origin` URL |
| `~/.wachiman/memory-seed/<repository key>.json` (mode 0600) | `wachiman memory seed` (`src/memory/seed.ts`) | The drafts waiting for `memory seed --accept`: the entry text and its evidence. They take no effect until you name them with `--accept`, which writes them into your personal memory |
| `~/.agents/skills/` and each `~/.claude*/skills/` | `wachiman skills install` (`src/skills/install.ts`) | Copies of the `wachiman-review`, `wachiman-loop`, `wachiman-audit` and `wachiman-eval` skills, marked as Wachiman's. It lists `~/.claude-*` folder names to find them |
| A path you pass with `--output` or `--out` | `wachiman local`, `ask`, `dashboard`, `memory seed`, `eval mine --write` | The report or draft suite you asked for |
| Each directory you pass with `--dir` | `wachiman skills install` or `uninstall --dir <path>` (`src/skills/install.ts`) | The skill copies, or their removal, in that directory |

Inside the repository, `wachiman init` writes the caller workflow, `.wachiman.yml`, an agent-pointer
block in `AGENTS.md` or `CLAUDE.md`, and optionally the PR template (`src/init/`);
`wachiman upgrade` rewrites exact release pins in files of the repository (`src/upgrade/command.ts`);
`wachiman memory` edits `.wachiman/memory/` (`src/memory/`); `wachiman eval mine --write` writes `.wachiman/eval/cases.json` (or `--out`, `src/eval/mine.ts`). None of them commits or pushes, except
`memory propose` and the remote seed's writing job (see the table below).

Temporary folders: a review writes the diff and run material to folders made with `mkdtemp` under
your system temp folder and removes them afterwards (`src/engine.ts`, `src/local-ask.ts`,
`src/connectors/`, and `src/memory/seed-draft.ts`, which also holds the review-thread text of other people while the model reads it). In GitHub Actions, `src/cost.ts` appends to `$GITHUB_STEP_SUMMARY`.

## Who it talks to

Wachiman's own code makes these network requests: `curl` calls to the spend ledger
(`src/ledger.ts`), `fetch` calls to the ledger for `ledger pull` (`src/ledger-read/pull.ts`), `fetch` calls to the
ledger for `ledger push` (`src/ledger-sync/push.ts`), `fetch` calls to the
npm registry for the passive update check, on by default on a terminal and off with `--no-update-check`
(`src/update-check/fetch.ts`, see the `registry.npmjs.org` row for it), and, only
after you opted in, one `fetch` of the usage summary (`src/telemetry/send.ts`, see Telemetry) and `fetch`
calls to the optional ranker (`src/ranker/jev.ts`, see the TypeSafe row).
Everything else goes through a program it starts: `claude`, `codex`, `gh`, `git`, `npm` or `bash`
running `curl`. This is every one found in the version above; the test below keeps the
files and hosts honest, not each call, and it does not read workflow YAML (`gh api` and `git push`
inside `.github/workflows` are listed by hand). How it was found, and how to repeat it, is in
[How to check it yourself](#how-to-check-it-yourself). `test/egress.test.ts` checks per file, not per
call: it fails when a source file with a network call site is not cited in the table's last column,
or when a URL host in the source is not named in this section. The test scans `src`, `bin`,
`scripts` and `templates`; the rows for `.github/workflows` are kept by hand.

`wachiman local --allow-web-fetch` also uses the web row below, and `wachiman local` and `wachiman ask` on your laptop otherwise use only the first two rows below (or the `codex` row instead of the first, with `WACHIMAN_PROVIDER=codex`, or the `agy` row with `WACHIMAN_PROVIDER=antigravity`, or the `opencode` / `opencode-free` row with `WACHIMAN_PROVIDER=opencode` or `WACHIMAN_PROVIDER=opencode-free`; with `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` or `WACHIMAN_K9_PROVIDERS` set, `wachiman local` also uses the selected local provider rows for those roles, while the rest of the run stays on the primary row), plus the usage-summary row if you opted in. `wachiman local` will also use the TypeSafe row, after you opt in to the ranker. They never call the GitHub API, `gh` or the ledger. `wachiman eval` calls the same local provider rows for each arm cell and judge call (`src/eval/run.ts`, `src/eval/judge.ts`); its miner and its compare, verdict, list and delete commands make no network call. `wachiman setup` (not `local`, `ask` or `eval`) can download ripgrep from github.com, see the ripgrep row below.

| Destination | When | What is sent | Where in the code |
| --- | --- | --- | --- |
| The model provider, through the `claude` CLI (Anthropic by default) | `wachiman local`, `wachiman loop`, `wachiman ask`, and `wachiman eval` arms and judge calls; `wachiman memory seed` (one call, without `--accept`); every review, thread-reply and question job in GitHub Actions | The prompt: the diff, the repository's instruction files, and the files the agent reads with read-only tools. For `memory seed`: instead of a diff, the repository's ADRs, linter and formatter configuration, `CODEOWNERS` and `CONTRIBUTING.md` at one commit (each cut at 16 KB), the review comments of recently merged pull requests (each cut at 1,500 characters, the whole set at 400 KB), with the login, author type and association of each commenter, the file path each thread cites, and the login you are signed in to `gh` as, the entries already loaded, and the files the agent reads in a read-only copy of that commit. In Actions also the pull request title and body, and your API key or subscription token, which Wachiman passes to `claude` only. `claude` sends it, not Wachiman | `src/providers/spawn.ts`, `src/providers/claude-code.ts`, `src/providers/index.ts`, `src/memory/seed-draft.ts` |
| Web pages the model asks for, through the `claude` CLI's `WebFetch` tool | Only `wachiman local --allow-web-fetch` (off by default; exits 2 in CI and with the Codex provider). The prompt caps the fetches at 3 a call and asks for official documentation of what the change uses | One request per fetch, from your machine to the host of the page (the HTTP method is Claude Code's, not verified by Wachiman), which the model picks from the diff, the repository and the pages it reads. The URL can carry text from them in its path or query string. The host sees your network address and the request headers, and the page's content comes back to the model as the tool's result. The hosts are not in Wachiman's source. The 3-page cap is an instruction the model may not follow | `src/providers/claude-code.ts` (the grant), `src/local.ts` (the flag), `src/engine.ts` (`WEB_FETCH_PARAGRAPH`) |
| `claude`, `codex`, `agy` and `opencode` run for checks, not reviews | `wachiman doctor`, `setup`, `profile create`, `profile login`, `profile add` | `claude --version` and `claude auth status`, plus `claude auth login` only when you run a sign-in command; `codex --version` and `codex login status`; `agy --version` and `agy models`; `opencode --version` and either `opencode auth list --standalone --format json` (subscription mode) or `opencode models --standalone` (with `WACHIMAN_OPENCODE_AUTH=api-key`, `OPENCODE_API_KEY` forwarded and isolated scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`). The doctor's provider probes use a private scratch directory, read no credential file (Codex checks only whether `auth.json` exists), and what these CLIs contact is **not verified** | `src/accounts/confirm.ts`, `src/accounts/commands.ts`, `src/doctor/checks.ts`, `src/doctor/run.ts`, `src/setup/run.ts`, `src/profiles.ts` |
| OpenAI, through the `codex` CLI | Only when `WACHIMAN_PROVIDER=codex` is set (`src/config.ts`), or for a `wachiman local` role selected with `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` or `WACHIMAN_K9_PROVIDERS`. The reusable workflow does not use it. `wachiman local` and `ask` use it when you set `WACHIMAN_PROVIDER=codex` (`src/local.ts`; before v2.0.0 it also needed `WACHIMAN_EXP_LOCAL_CODEX=1`) | The prompt. In the GitHub mode `OPENAI_API_KEY` is passed to `codex` as `CODEX_API_KEY`; in local mode no key is passed, and a copy of your `codex` sign-in (`auth.json`) is lent to a fresh Codex home for the call | `src/providers/codex.ts`, `src/repo-settings.ts`, `src/local.ts` |
| Google, through the `agy` CLI | Only when `WACHIMAN_PROVIDER=antigravity` is set, or for a `wachiman local` role selected with `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` or `WACHIMAN_K9_PROVIDERS`, in `wachiman local`, `wachiman loop` and `wachiman ask`. The reusable workflow never uses it | `agy models` during preflight (checks sign-in and available models), then the prompt. No key is passed: `agy` uses your own sign-in, and `GEMINI_API_KEY` and `GOOGLE_API_KEY` are stripped from its environment | `src/providers/antigravity.ts`, `src/local.ts` |
| OpenCode, through the `opencode` CLI (OpenCode Go) | When `WACHIMAN_PROVIDER=opencode` is set in `wachiman local` and `wachiman ask` (or for a local role selected with `WACHIMAN_VERIFIER_PROVIDER`, `WACHIMAN_SQUAD_SPECIALIST_PROVIDER` or `WACHIMAN_K9_PROVIDERS`), and in the reusable workflow when `provider: opencode` is set. The hosted workflow path on `ubuntu-latest` is **not yet verified** | `opencode --version`, `opencode models --standalone`, and unless `api-key` mode or CI `OPENCODE_API_KEY`, `opencode auth list --standalone --format json` during preflight (checks the binary, sign-in and available models), then the prompt. By default no key is passed: locally `opencode` uses your own sign-in and `OPENCODE_API_KEY` is stripped. Local `WACHIMAN_OPENCODE_AUTH=api-key` and CI `provider: opencode` with `OPENCODE_API_KEY` pass the key with fresh scratch `XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` so the OAuth database is unreachable. In subscription mode each call seeds an isolated `opencode.db` under a scratch `XDG_DATA_HOME` when available, falling back to the shared `XDG_DATA_HOME` with isolated `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`. With CI `OPENCODE_AUTH_JSON` (wins over the key), the export is sent only on stdin to `opencode auth import --standalone` into a `0o700` scratch `XDG_DATA_HOME`, removed after preflight and each call; neither secret enters the child environment or argv | `src/providers/opencode.ts`, `src/local.ts`, `src/install-opencode.sh` |
| OpenCode Free, through the `opencode` CLI (zero-login free tier) | Only when `WACHIMAN_PROVIDER=opencode-free` is set, in `wachiman local` and `wachiman ask`. The reusable workflow never uses it | `opencode --version` and `opencode models --standalone` during preflight, then the prompt against an `opencode/*-free` model. No login, subscription or API key is read: `HOME` and all `XDG_*` paths are fresh per-call scratch directories and `OPENCODE_API_KEY` is stripped | `src/providers/opencode-free.ts`, `src/local.ts` |
| GitHub, through the `gh` CLI | Actions jobs (the job's own token); `wachiman pr-state` and `--wait`; `wachiman pr-template check --pr` and `risk`; the reusable `pr-template.yml` workflow, which runs the same reads and, only when the caller opts into formatting, one `gh pr edit --body-file` of the pull request description; `wachiman init` (one optional `gh api user`); `wachiman memory seed` (below); `wachiman reset-confidence`; the accuracy script `src/precision.ts` and the developer script `scripts/questions-firing.ts` | Reads of pull request data (diff, metadata, threads, reviews, check runs). In Actions, posts the review, comments and thread replies, and edits its own posts in place: an earlier $0 "not reviewed" notice, replaced in place (`PUT`), the size-gate comment (`PATCH`), and the PR Confidence section of the description when that opt-in is on. The `pr-template.yml` format paths (`auto_format`, `mode: format`, the operator's `/format-pr`) replace the whole pull request description with the reordered one (`gh pr edit --body-file`), only when the caller grants `pull-requests: write` and opts in | `src/engine.ts` (`defaultGh`, `runGh`), `src/pr-state-wait.ts`, `src/pr-template/gh.ts`, `src/pr-template/workflow.ts`, `src/init/github-login.ts`, `src/memory/seed-command.ts`, `src/memory/seed-collect.ts`, `src/precision.ts`, `scripts/questions-firing.ts`, `templates/caller-workflow.yml` (one `gh api` read of the pull request's head repository) |
| GitHub, through the `gh` CLI, for the memory seed | Only `wachiman memory seed` without `--accept` and without `--write-remote` (that form has its own row below), and only after the entry-count gate lets it run (with 5 or more entries loaded and no `--force` it makes no call) | Reads only, of the repository named by your `origin` remote (a github.com remote as it is; an SSH host alias is confirmed with one `gh repo view <owner>/<name> --json nameWithOwner`, which resolves the host `gh` is signed in to, then one `gh api repos/<owner>/<name>/commits/<sha>` for your clone's first commit, so a GitHub Enterprise host `gh` does not know, or a same-named repository that lacks that commit, is refused): `gh pr list --state merged` for up to `--limit-prs` (default 100) pull requests merged before the base commit's date; one or more `gh api graphql` queries per pull request for its review threads (100 threads per page, the first 30 comments of each) (path, whether the cited lines changed, each comment's author login, author type, association and text); and `gh api user` for the login you are signed in as (in Actions it is replaced by the workflow's `operator` input). The reads share a budget of 10 minutes. It writes nothing to GitHub, to your repository or to the remote. It stores drafts under `~/.wachiman/memory-seed/` and, with `--output`, the result in the file you name; nothing reaches your memory until `memory seed --accept`. In Actions it never opens the usage log, because the runner is thrown away after the job | `src/memory/seed-command.ts`, `src/memory/seed-collect.ts` |
| Your git remote `origin`, through `git` and `gh` | Only `wachiman memory propose` (without `--personal`), and `wachiman memory remember`, which the opt-in `wachiman-memory.yml` workflow runs when the operator comments `/wachiman remember <id>` (it uses the same write path and also replies in the thread through `gh`) | `git ls-remote` and `git fetch` to learn whether the team has memory; `git push origin HEAD:refs/heads/wachiman/memory` with one commit holding the memory entry, and a draft pull request. Your own git credentials | `src/memory/propose.ts`, `src/memory/remember.ts` |
| Your repository on GitHub, written by the remote memory seed | Only the `write` job of the reusable `wachiman-memory-seed.yml`, which you start by hand with `workflow_dispatch` as the configured `operator` (`memory seed --write-remote`) | The `wachiman/memory` branch (one commit per entry, touching only `.wachiman/memory/`) and one draft pull request that lists each entry's evidence, through the job's own token (`contents: write`, `pull-requests: write`) and the same write path as `memory propose` (`git ls-remote`, `git fetch`, `gh pr list --head wachiman/memory` and `gh pr create`). Before writing, it re-reads from GitHub, with that token, `gh pr view <n> --json number,mergedAt` and the review threads (`gh api graphql`) of each pull request the drafts cite, and from git the files at the base commit. It makes no model call. The `draft` job before it holds only `contents: read` and `pull-requests: read`, reads the repository's files and the review comments of merged pull requests, and sends them to the model provider, with the same content as the local seed; its output goes to an Actions artifact kept for one day | `.github/workflows/wachiman-memory-seed.yml`, `src/memory/seed-remote.ts`, `src/memory/seed-command.ts` |
| The spend ledger at your `ledger_url` | Only in GitHub Actions, only when the workflow input `ledger_url` is set, and only through a workflow that grants `id-token: write`: `.github/workflows/review-platform.yml` or its generated copy `.github/workflows/wachiman-platform.yml`. On a laptop the engine skips it and says so | `POST /v1/reserve`, `/v1/settle`, `/v1/record`: amounts, trigger, PR number, one random job key per engine process, per-call token and cost rows, for a review its finding counts by severity, and the job's OIDC token as bearer. Details in the next section | `src/ledger.ts` (`defaultCurl`, `reserve`, `settle`, `record`), `src/engine.ts` (`spendReserve`, `spendSettle`), `src/config.ts` |
| GitHub's OIDC token service (`ACTIONS_ID_TOKEN_REQUEST_URL`) | Same conditions as the row above, before each ledger call | The job's request token, with the ledger URL as the audience | `src/ledger.ts` (`requestIdToken`) |
| `usage.wachiman-api.dev`, the usage receiver | Only after you answered yes (`wachiman init` or `wachiman telemetry on`), only on a laptop (never when `CI` or `GITHUB_ACTIONS` is set), never with `DO_NOT_TRACK` set or `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no`, once when a `wachiman local` review or a `wachiman ask` answer finishes (also after an `ask` that failed, and not when you interrupt it). One attempt, 2-second timeout, no retry, errors ignored | One `POST /v1/usage`: the summary listed under Telemetry. No code, prompt, path, repository name or account identifier. `WACHIMAN_TELEMETRY_URL` replaces the address (for tests; only an https URL or http on localhost, 127.0.0.1 or [::1] is accepted) | `src/telemetry/send.ts` |
| The ledger you connected, for reading | `wachiman ledger pull`, and `wachiman dashboard --refresh` or `wachiman status --refresh` | `GET /v1/entries?from=…&to=…` with your read token. Redirects are refused, so the token is not sent elsewhere | `src/ledger-read/pull.ts`, `src/ledger-read/credentials.ts`, `src/cli.ts` (`refreshLedger`) |
| The ledger you connected, for uploading local runs | Strictly on demand: only when you explicitly run `wachiman ledger push` or `wachiman sync` inside a repository with a GitHub `origin` remote (with `--dry-run`, `DO_NOT_TRACK`, or a non-GitHub repository, no request is made); `local`, `loop`, `ask` and `ledger sync-config` never call this route | `POST /v1/ingest` with the sync token: the allowlisted batch described in [ledger-api.md](ledger-api.md#local-run-sync-post-v1ingest) for the current repository only: machine id/label, run id, project key/name, required GitHub `owner/repo`, command, target kind, timestamps, spent amount, finding counts by severity and per-call rows. Never paths, branch names, SHAs, diffs, finding text, emails or tokens. Redirects are refused; 429/503 honor `Retry-After`; unlinked or unapproved repositories are refused with `403 not_linked` | `src/ledger-sync/push.ts`, `src/ledger-sync/payload.ts`, `src/ledger-sync/config.ts`, `src/ledger-read/command.ts` |
| TypeSafe (`api.typesafe.ai`, or the address in `WACHIMAN_RANKER_URL`), for the optional ranker | Only when the ranker is turned on and `TYPESAFE_API_KEY` is set: in a review run of the reusable workflow (the `ranker` input, or `ranker` in `.wachiman.yml` at the pull request's base commit) and in `wachiman local`. Nothing else calls it | `POST /v1/systemone` with your TypeSafe key: per eligible Consider finding, its path, line, severity, title and body plus 61 lines of the cited file at the reviewed commit. Locally it is on only with `--ranker jev` or `WACHIMAN_RANKER=jev` (the file setting is ignored locally). TypeSafe's retention and training policy was not found in its public docs on 2026-12-04. Redirects are refused, and the address must be https (http only for `localhost`, `127.0.0.1` and `[::1]`); any other address makes no call | `src/ranker/jev.ts` |
| The npm registry, through `npm` or `bun` | `wachiman upgrade` and `wachiman upgrade --check` run `npm view wachiman version wachimanDataCollection wachimanRelease --json` (one request: the latest version, the data-collection notices of the releases up to it, and, for `--check`, the release's `wachimanRelease` headline and links); with `--to` the same request is made for the release you name, only to read its notices; a CLI on a pre-release, or `--next`, makes the same request for `wachiman@next` too; `upgrade` (not `--check`) then runs `npm install -g wachiman@<version>` (`@latest` or `@next` when no version is named) or `bun add -g wachiman@<version>` | The package name and version | `src/upgrade/command.ts` |
| `github.com`, ripgrep's release page (the download can be redirected to GitHub's release-asset hosts, `*.githubusercontent.com`) | `wachiman setup` (also reached from `wachiman init`), and the install step of the Actions workflows (`src/install-ripgrep.ts`), only when no usable ripgrep is found. The archive is checked against a pinned SHA-256 before it is unpacked into `bin` under `WACHIMAN_HOME` (default `~/.wachiman`) | The pinned version and platform in the URL | `src/ripgrep.ts`, `src/install-ripgrep.ts` |
| `registry.npmjs.org`, the npm registry, for the passive update check | On by default: `wachiman local`, `wachiman doctor` and `wachiman status` on a terminal (stdout and stderr both), at most once every 24 hours (a failure is not retried for an hour). Never with `--no-update-check`, `WACHIMAN_NO_UPDATE_CHECK` set to anything but empty, `0` or `false`, `DO_NOT_TRACK`, a non-empty `CI` or `GITHUB_ACTIONS`, `--json` or `--format json`, a clone or a `wachiman-dev` build, or for any other command. It runs inside the command (no background process), is cut off after 1.5 seconds, and `doctor` and `status` wait at most 300 ms for it at exit. Redirects are refused and every error is ignored. It never installs anything | Two anonymous `GET` requests: `https://registry.npmjs.org/wachiman/latest` and, on a pre-release install, `https://registry.npmjs.org/wachiman/next`. No query, no body, no identifier, nothing about you, the repository or the machine; the registry sees your network address and the request headers (`accept: application/json`). The answer is read for `version` and `wachimanRelease` only, and kept in `~/.wachiman/update-check.json`. `WACHIMAN_UPDATE_CHECK_URL` replaces the address (for tests; only an https URL or http on `localhost`, `127.0.0.1` or `[::1]` is accepted) | `src/update-check/fetch.ts`, `src/update-check/index.ts` |
| `registry.npmjs.org`, the npm registry | Only `wachiman lsp install`, and the `Install TypeScript LSP` step of the Actions workflow when `context_lsp` is `on` (`src/install-ts-lsp.ts`), through `bun add --exact --ignore-scripts`: no package runs a lifecycle script. Never during a review, `local`, `ask` or `doctor` | The names and exact versions of `typescript-language-server` and `typescript`; the registry's answer is written under `<WACHIMAN_HOME>/tools/lsp` | `src/context-graph/lsp/install.ts`, `src/install-ts-lsp.ts` |
| `downloads.claude.ai` | Only in the Actions workflow, to install the pinned Claude Code binary, which is checked against a SHA-256 before it is installed | The version and platform in the URL | `src/install-claude-code.sh` (run by `.github/workflows/review.yml`) |
| `registry.npmjs.org`, the npm registry | Only in the Actions workflow when `provider: opencode`, to install the pinned OpenCode tarball; the tarball is checked against `OPENCODE_SHA256` or npm `dist.integrity` before it is installed. The hosted workflow path is **not yet verified** | The package `@opencode/cli-<target>` and exact version (with the OS/architecture/AVX2/musl target in the URL) | `src/install-opencode.sh` (run by `.github/workflows/review.yml`) |
| `registry.npmjs.org` and the npm registry | At `npm i -g wachiman`, by the `bun` package's install script | Package names and versions | Not in this repository: `bun@1.5.0`'s `install.js`. See above |
| GitHub, for `actions/checkout`, and the host `oven-sh/setup-bun` downloads Bun from | Only in the Actions workflow | Not verified: both are third-party actions pinned by commit SHA | `.github/workflows/review.yml`, `templates/caller-workflow.yml` |
| The npm registry, through `npm` | Developer scripts only: `scripts/dev-build.sh`, `scripts/verify-package.sh` (not in the npm package) | Package names | `scripts/dev-build.sh`, `scripts/verify-package.sh` |
| None: the vendored tree-sitter runtime | It parses source files for the context graph. Its loader has `fetch(` calls, but they belong to its browser branch: Wachiman gives it local file paths for the runtime and the grammar `.wasm` files, which Bun reads from disk. `src/syntax/parser.test.ts` replaces `fetch` and fails if parsing calls it | Nothing | `src/vendor/tree-sitter/web-tree-sitter.js` |
| None by Wachiman: `gopls` or `typescript-language-server`, only if already on your `PATH`, or (TypeScript) in `~/.wachiman/tools/lsp` after you ran `wachiman lsp install` | When the context graph is on (`WACHIMAN_CONTEXT_GRAPH`) and `WACHIMAN_CONTEXT_LSP` is `on`, or is `auto` (the default) in the local review only (`auto` starts none in CI), for a change that touches Go or TypeScript: one server per language, started in the checkout under review (which is the pull request's own content) and stopped when the context graph is built. A review never installs one: only `wachiman lsp install`, or the opt-in `context_lsp: "on"` step of the workflow, puts `typescript-language-server` on disk, under `<WACHIMAN_HOME>/tools/lsp`, outside every checkout. The server gets a scrubbed environment: `PATH` and `LANG` from the job, and a fresh temporary directory for `HOME` and `TMPDIR`, removed afterwards. No token, API key or `NODE_OPTIONS` reaches it, and it is told no process id. TypeScript is pinned to the `tsserver.js` of the TypeScript installed next to `typescript-language-server`, with no plugins, so the checkout's own `node_modules/typescript` is never run; with none outside the checkout it is not started. Go runs with `CGO_ENABLED=0`. For Go the toolchain is also set to `GOTOOLCHAIN=local`, `GOPROXY=off`, `GOFLAGS=-mod=readonly` and a private build cache. It reads the existing module cache (`GOMODCACHE`, else `$GOPATH/pkg/mod`), offline, so `gopls` cannot download modules or a toolchain. When `gopls` is a `mise` or `asdf` shim, Wachiman asks the manager for the real file, and it puts the real `go` (`go env GOROOT`) first on `PATH`, because a shim cannot run with the temporary `HOME` | Nothing is sent by Wachiman. The server reads the checkout and speaks to Wachiman over its own stdin and stdout | `src/context-graph/lsp/client.ts` (`languageServerEnv`), `src/context-graph/lsp/install.ts`, `src/context-graph/run.ts` |
| `github.com`, through `git fetch` | Developer and CI benchmark only: `scripts/pipeline-bench/fetch.ts`, run by `.github/workflows/pipeline-bench.yml` (not in the npm package) | `git fetch --depth=2` of one public commit from a corpus repository, with no credentials | `scripts/pipeline-bench/fetch.ts` |
| `github.com`, ripgrep's release page, and the GitHub API | CI benchmark only, in `.github/workflows/pipeline-bench.yml` (not in the npm package): the `Install ripgrep` step runs `curl` against the release page and checks a pinned SHA-256; the `comment` job runs `gh api` to read and post the benchmark comment on the pull request | The pinned ripgrep version and platform; the pull request number and the comment text | `.github/workflows/pipeline-bench.yml` |

Other places a program is started, with no network use found by the scan: `git` for local reads of
your repository (`src/connectors/`, `src/evidence.ts`, `src/workspace/`), `tar` to unpack
`git archive` (`src/connectors/local-git.ts`), and Bun itself (`bin/launcher-args.js`).

Web addresses in the code that Wachiman prints or writes but never requests. The test lets a host
appear only in the files that a row, here or in the table above, names for that host:

| Address | What it is | Where in the code |
| --- | --- | --- |
| `github.com` | Links in review comments, help text, prompts and the missing-settings notice | `src/engine.ts`, `src/help.ts`, `src/init/prompt.ts`, `src/repo-settings.ts`, `src/review-format/render.ts`, `src/update-check/metadata.ts`, `src/upgrade/command.ts` |
| `wachiman.dev` | The only other host an update notice can print, from a release's `wachimanRelease` links. A link is shown only if it is https on `wachiman.dev` or under `github.com/niway-dev/wachiman/`; anything else is dropped. Nothing requests it | `src/update-check/metadata.ts` |
| `app.wachiman.dev` | Links to the hosted ledger's dashboard and its settings, in the notice for a reached spend limit. Nothing requests it | `src/engine.ts` |
| `ledger.wachiman-api.dev` | The hosted ledger's address, compared with your `ledger_url` so that only its users see those links. It is requested only when your `ledger_url` names it (the ledger row above) | `src/engine.ts` |
| `bun.sh` | An install hint shown when Bun is missing | `bin/launcher-args.js`, `scripts/verify-package.sh` |
| `code.claude.com` | A link in the `wachiman doctor` output | `src/doctor/render.ts` |
| `claude.dev` | A link in a comment of the `.wachiman.yml` that `wachiman init` writes | `src/init/settings.ts` |
| `registry.npmjs.org` | Where each vendored tree-sitter file was downloaded from, recorded in its manifest next to a SHA-256. A test recomputes the hashes; nothing requests the address | `src/vendor/tree-sitter/MANIFEST.json` |
| `ledger.example.com` | A help example, and the example in `wachiman init`'s `--ledger` refusal messages. Nothing requests it | `src/help.ts`, `src/init/options.ts` |
| `json-schema.org` | The `$schema` text of a JSON Schema document that Reylo's query library builds for each query, inside the built usage store module. It is never requested | `src/usage/generated/store.generated.js` |
| `console.anthropic.com` | A link in a comment of the caller workflow that `wachiman init` writes into your repository (host links in `templates/` comments count; those in `src/` comments do not) | `templates/wachiman-review-caller.yml` |
| `localhost`, `127.0.0.1` | Accepted for `ledger_url` over plain http, for tests (`src/config.ts`). `scripts/verify-package.sh` points npm at `http://127.0.0.1:9`, a registry address nothing listens on, so a package install in that test fails instead of reaching the network | `src/config.ts`, `scripts/verify-package.sh` |

## The spend ledger

**Why it exists.** A team can set a daily or weekly spend budget across its reviews, and see a chart
of what reviews cost. The ledger is the service that keeps that count, so Wachiman asks it for room
before a review and tells it the spend afterwards. That is rate limiting of spend, and nothing else.

**It is off unless you turn it on.** Without `ledger_url`, no ledger call of any kind is made and no
OIDC token is requested (`spendReserve` in `src/engine.ts` returns before any request when
`config.ledgerUrl` is unset). Laptop sync is also off unless you connect a token and explicitly
push from a linked GitHub repository; `DO_NOT_TRACK` blocks uploads. `ledger_url` comes only from the workflow input or
`WACHIMAN_LEDGER_URL`; a pull request cannot set it from `.wachiman.yml` (`src/repo-settings.ts` has
no such key). It must start with `https://` (`http://localhost` and `http://127.0.0.1` are allowed
for tests; `src/config.ts`). The engine uses it only when `GITHUB_ACTIONS` is `true`, so `wachiman local`
never reserves or settles (`spendReserve`). A laptop may separately and explicitly upload finished
local runs for the current GitHub repository with a sync-scoped token through `wachiman ledger push`/`sync`;
that calls `POST /v1/ingest`, sends only the allowlisted figures below, and local runs never count
against the daily or weekly limit.

**Exactly what it sends**, as `src/ledger.ts` builds it:

- On reserve: the amount it wants, optional caller limits, the trigger, whether the run is forced,
  the pull request number and a job key: one random UUID per engine process, so the ledger can tell
  two jobs of the same workflow run apart.
- On settle and on record: the amount spent, for a review its counts (`review`: finding counts by
  severity and muted, the verifier's outcome counts, the squad's tier, the review status, mode and
  effort, and the engine's version; numbers and fixed words only, never a finding's text or path;
  none for an answer, a thread reply or a run that produced no review), and one row per model call: `operation`, `label`,
  `model`, `turns`, `duration_ms`, input, output and cache token counts, `cost_usd`, `costKnown`,
  `terminal_reason` and `auth` (`ledgerCall` in `src/cost.ts`). `label` is a step name set by the
  engine (`batch 2/3`, `claims`, `verifier`, `memory match`, `threads`, `question`).
- The job's GitHub OIDC token, as a bearer token. GitHub puts its own claims in that token, such as
  the repository name; the ledger uses them to know which repository is calling
  ([ledger-api.md](ledger-api.md)). What those claims contain is GitHub's behavior, **not verified**
  here.

It sends no code, diff, file contents, pull request title or finding text. The one free-text field
is `terminal_reason`. For a call that died without a result it holds `no result:` and the first 120
characters of the error message (`src/engine.ts`), which could in principle name a path or a
provider error. The curl arguments carry the token and body through standard input, not the command
line (`curlConfig` in `src/ledger.ts`).

**You can point it at any ledger.** `ledger_url` is a plain setting, and
[ledger-api.md](ledger-api.md) is the contract a ledger implements. Wachiman does not require the
ledger run by its authors.

**Without it, everything works.** Reviews run under their normal budgets. If a ledger is set but
cannot be reached, the review still runs unless `ledger_unavailable` is `stop`. What the hosted
ledger does with the data it receives is not in this repository: **not verified**.

## What it reads

**Environment variables.** The list is partial: the grep in
[How to check it yourself](#how-to-check-it-yourself) prints the names read through `env.NAME`, and
the `WACHIMAN_*` settings are read by name in `src/config.ts`
([configuration.md](configuration.md)). Names read in `src/` and `bin/` by that grep:

- **Credentials:** `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GH_TOKEN`,
  `TYPESAFE_API_KEY` (the ranker's key, sent only to the ranker's address),
  `WACHIMAN_LEDGER_TOKEN` (the ledger read or sync-scoped token) and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` (GitHub's
  token request secret). `OPENCODE_API_KEY` is used locally only when `WACHIMAN_OPENCODE_AUTH=api-key`
  in `wachiman local` or `wachiman ask`, and in CI when `provider: opencode` and
  `OPENCODE_AUTH_JSON` is empty; otherwise it is read only to check output for a leak and to note
  that it is unused, and is never passed to `opencode`. `OPENCODE_AUTH_JSON` is read in CI (or a
  dry run) when `provider: opencode`: it is validated, imported on stdin into scratch storage per
  call, never passed in child environment/argv/errors, and, while an OpenCode adapter runs, its
  long secret strings are checked for leaks in output. Which child process gets which one is described under "What the model's child
  process gets" below.
- **Provider and ledger settings:** `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `WACHIMAN_LEDGER_URL`,
  `ACTIONS_ID_TOKEN_REQUEST_URL`.
- **Where it runs:** `GITHUB_ACTIONS`, `GITHUB_REPOSITORY`, `GITHUB_STEP_SUMMARY`, `CI`.
- **Wachiman's own:** `WACHIMAN_TELEMETRY`, `WACHIMAN_TELEMETRY_URL` (see Telemetry), `WACHIMAN_RANKER`, `WACHIMAN_RANKER_URL` (the ranker, see the TypeSafe row), `WACHIMAN_HOME`, `WACHIMAN_HISTORY`, `WACHIMAN_HISTORY_DAYS`, `WACHIMAN_USAGE_DAYS`,
  `WACHIMAN_PROFILE`, `WACHIMAN_COMMENT_AUTHOR`, `WACHIMAN_COMMENT_ID`,
  `WACHIMAN_COMMENT_IN_REPLY_TO`, `WACHIMAN_COMMENT_PATH`, `WACHIMAN_INTRO_DONE`,
  `WACHIMAN_NO_ANIMATION`, `WACHIMAN_NO_UPDATE_CHECK`, `WACHIMAN_UPDATE_CHECK_URL` (see the update-check row).
- **System:** `HOME`, `PATH`, `USER`, `TMPDIR`, `TERM`, `COLORTERM`, `LC_ALL`, `LANG`, `NO_COLOR`,
  `DO_NOT_TRACK` (read to honor it, see Telemetry), `FORCE_COLOR`, `BUN_INSTALL` (to find Bun), `CURL_HOME` (to find a curl config).

**What the model's child process gets.** Claude Code is started with an allowlisted environment
(`CHILD_ENV_ALLOWLIST` and `buildChildEnv` in `src/providers/claude-code.ts`): `PATH`, `HOME`,
`TMPDIR`, `TERM`, `LANG`, `LC_*`, `CLAUDE_CONFIG_DIR`, `CI`, `GITHUB_ACTIONS`, and the credential.
In Actions that is `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` instead (never both). It never
receives `GH_TOKEN`, `TYPESAFE_API_KEY`, `WACHIMAN_RANKER`, `WACHIMAN_RANKER_URL`, `ANTHROPIC_BASE_URL`, proxy variables, `NODE_OPTIONS` or `BUN_*`. In local mode
`ANTHROPIC_API_KEY` is dropped, and the run refuses to start if it is set. Local mode also adds `USER`
and sets six switches to `1`: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`,
`DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY` and
`CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL` (`SUBSCRIPTION_ENV`). Wachiman does not set
those switches in Actions. Codex gets only `PATH`, `TMPDIR`, `TERM`, `LANG`, `LC_*`, `CI`,
`GITHUB_ACTIONS`, its own `HOME` and `CODEX_HOME`, and the key as `CODEX_API_KEY`
(`src/providers/codex.ts`); in local mode no key, and its fresh `CODEX_HOME` holds a copy of your
`auth.json` only ([providers/codex.md](providers/codex.md#in-local-mode)). Antigravity
gets an allowlisted environment with `XDG_*` and terminal context, keeping the settings in a
per-call file ([providers/antigravity.md](providers/antigravity.md)). OpenCode gets an allowlisted
environment with `HOME` and `XDG_DATA_HOME` for its OAuth database (locally), or a scratch
`XDG_DATA_HOME` (local/CI `api-key` and CI `oauth-token` after importing the export), an empty
scratch `XDG_CONFIG_HOME`, fresh scratch `XDG_STATE_HOME` and `XDG_CACHE_HOME`, the
project/Claude-Code/auto-update disable flags, and its session config in `OPENCODE_CONFIG_CONTENT`;
it never gets `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `OPENCODE_AUTH_JSON`, `GH_TOKEN`,
`SSH_AUTH_SOCK`, proxies or `NODE_OPTIONS`. In subscription mode each call seeds an isolated
`opencode.db` under a scratch `XDG_DATA_HOME` when a source database is available, falling back to
the shared `XDG_DATA_HOME` with `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` isolated. It gets
`OPENCODE_API_KEY` only in local `WACHIMAN_OPENCODE_AUTH=api-key` mode or CI `api-key` mode, with
`XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` pointed at fresh scratch directories; CI
`oauth-token` mode never passes either secret to the child ([providers/opencode.md](providers/opencode.md)).
Details: [providers/claude-code.md](providers/claude-code.md).

**Files it reads.** From your repository: the committed or staged files of the change under review;
the instruction files `CLAUDE.md`, `AGENTS.md` and `.github/wachiman.md`, read at the base commit,
not the head; the own review prompt file that `prompt.file` names in `.wachiman.yml`, at the base commit (through the contents API in Actions, from the working tree with `wachiman local --prompt`), and its text is sent to the model as the review task; `.wachiman.yml`; `.wachiman/memory/`. From the Wachiman home: the files listed above,
and a per-user `workspaces.json` when you use sibling repositories
(`src/workspace/user-file.ts`). From a managed profile folder it reads `settings.json` only to warn
if it holds hooks or MCP servers (`inspectIsolatedProfile` in `src/profiles.ts`).

**What it does not read.** No code in `src/` reads the macOS Keychain, or the sign-in
or token files of Claude Code or `gh`. Claude Code finds its own sign-in through `HOME`, `USER` and
`CLAUDE_CONFIG_DIR`. `wachiman profile remove` says the Keychain entry is not touched
(`src/accounts/commands.ts`). The one read inside `~/.claude` is `wachiman doctor` checking whether the
directories `~/.claude/skills/wachiman-review`, `wachiman-loop`, `wachiman-audit` and `wachiman-eval` exist
(`src/doctor/checks.ts`); it opens no file there. The one credential Wachiman reads and stores itself is the ledger token you give to
`wachiman ledger connect`.

## What runs

- **The provider CLI as a child process.** `claude` (or `codex`, `agy`, or `opencode`) runs in an
  empty scratch folder with the repository as a readable directory. For Claude Code, `Bash` is denied in
  `src/providers/claude-code.settings.json`, and the call uses `--restricted`,
  `--strict-mcp-config` and `--tools Read,Glob,Grep` (`buildClaudeArgs` in
  `src/providers/claude-code.ts`). `src/providers/claude-code.test.ts` pins these arguments. It is not a
  sandbox ([SECURITY.md](../SECURITY.md)). Codex reads through shell commands in its own read-only sandbox
  and is not used by the workflow.
- **Test commands, only with `wachiman local --exec`.** With that flag, one K9 unit (`repro`) gets a
  `claude` call with `Bash` limited to `bun test`, `bun -e`, `node -e`, `go test`, `vitest` and
  `pytest`, run in a copy of the head, with a scrubbed offline environment and a 30 second limit per
  command. It starts nothing else, the flag does not exist in the GitHub mode, and it is not a sandbox
  ([bounded local execution](exec.md), `src/exec/sandbox.ts`, `execTools` in
  `src/providers/claude-code.ts`).
- **`gh`, `git`, `npm`, `bun` and `bash`/`curl`** as listed in the table above, each started when
  its command or mode runs.
- **No background process.** The launcher (`bin/launcher-args.js`) runs Bun with the package's
  engine and exits with its code. `src/`, `bin/` and `scripts/` contain no daemon, scheduled task, login item or file
  watcher; the only long-running mode is `wachiman pr-state --wait`, which
  stops at its timeout.
- **No auto-update.** `wachiman upgrade` changes your install only when you run it, and refuses
  installs it cannot identify (`planCliUpgrade` in `src/upgrade/command.ts`). The passive update
  notice (`src/update-check/`) only prints a line on stderr after `local`, `doctor` or `status`; it
  downloads and installs nothing, and starts no process. The Claude Code
  updater is switched off in local mode.

## Telemetry

**Wachiman sends no analytics or telemetry unless you opted in** (in `wachiman init`, or with
`wachiman telemetry on`). Without that yes, none of the call sites in `src/`, `bin/`, `scripts/` and
`templates/` listed in the table above sends usage data. A fresh install, an agent, a script, CI and a
run without a terminal never count as a yes.

Claude Code, Codex and Bun may send their own. In local mode Wachiman sets the Claude Code switches
listed above. They are not verified by a packet capture: a logging proxy on 2026-11-04 saw one
telemetry destination disappear and only `api.anthropic.com` remain, and could say nothing about two
others ([local-review.md](local-review.md#7-what-is-verified-and-what-is-not)). In Actions,
Wachiman sets none of those switches, so Claude Code runs there with its own defaults.

**What it takes to send.** All of these, checked together in `telemetryAllowed` (`src/telemetry/consent.ts`),
which asks the one gate `usageDataAllowed()` (`src/tracking.ts`):

- a stored yes in `~/.wachiman/telemetry.json` (or `$WACHIMAN_HOME`), never in a repository;
- `DO_NOT_TRACK` not set ([donottrack.sh](https://donottrack.sh/): any value but empty, `0` or `false`);
- `WACHIMAN_TELEMETRY` not `0`, `false`, `off` or `no`, in any case (it can only turn sending off, never on);
- `CI` and `GITHUB_ACTIONS` empty or unset, so the first version is laptop only.

**When it asks.** Interactive `wachiman init` asks once, last, with No as the default, and not when
`DO_NOT_TRACK` is set, `WACHIMAN_TELEMETRY` is `0`, `false`, `off` or `no`, `CI` or `GITHUB_ACTIONS` is set, you already answered, or with `--dry-run`. With no terminal, `--yes` or `--json` it stores nothing;
`init --json` prints `"telemetry": "pending"` (also `yes`, `no`, or `blocked` when `DO_NOT_TRACK`, `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no`, `CI` or `GITHUB_ACTIONS` stops sending) so an agent relays the
question to you and never answers it. `wachiman telemetry on` shows the same text and asks `[y/N]`; it
needs a terminal and refuses when `CI` or `GITHUB_ACTIONS` is set.

**Exactly what it sends**, as `buildSummary` (`src/telemetry/summary.ts`) builds it, one JSON document
under 4 KB when a `wachiman local` review or a `wachiman ask` answer finishes (also after a failed `ask`, not when you interrupt it). The page
[telemetry-api.md](telemetry-api.md) is the contract, and a test keeps it equal to the code:

- `installation`: a random UUID made when you said yes; `wachiman telemetry reset` makes a new one;
- `version`, `mode` (`local` or `ask`), `model` family (`opus`, `sonnet`, `haiku`, `other`);
- `diff`: the files the review kept after the default excludes and your `exclude`, their added and removed lines, rounded to two significant figures;
- `chunks` planned and completed; `tokens` input, output, cache read and cache write (`null` when the provider gave none);
- `duration_s`, `outcome` (`complete`, `partial`, `failed`, with retries), `error` (a category, never a message);
- `findings`: a count per severity (`blocker`, `fix`, `consider`, `info`);
- `languages`: up to five names from a fixed extension table; `layout` (`distributed` or `unknown`); `day`, the UTC date.

**What it never sends.** Code, prompts, model output, repository names, remotes, paths, file names,
error text, your email, hostname or machine, and any identifier of a GitHub, Claude, OpenAI or other
account, raw or hashed. The summary is built field by field from numbers and fixed lists, and
`src/telemetry/summary.test.ts` plants markers (a login, an email, a repository name, a token, a path)
in everything a run carries and asserts none appears. The installation ID links your reports, so they
are pseudonymous, not anonymous. Like any request, the upload exposes your network address to the
receiver, which keeps none ([telemetry-api.md](telemetry-api.md#what-the-receiver-does); the service
is not in this repository, so that is **not verified** here).

**How it behaves.** One attempt, a 2-second timeout, no retry and no queue on disk; every failure is
ignored and nothing is printed. It runs after the report is written, so it cannot change the output or
the exit code, and a hanging endpoint adds at most about 2 seconds.

**How to turn it off.** `wachiman telemetry off` (from the next review on; it deletes nothing already
received), `WACHIMAN_TELEMETRY=0` (or `false`, `off`, `no`) for one process, or `DO_NOT_TRACK=1`, which wins over a stored yes.
`wachiman telemetry status` prints your choice, the installation ID (send it with a deletion request,
before any `reset`) and what blocks sending now. Local review works the same with it off.

**DO_NOT_TRACK.** Wachiman follows [donottrack.sh](https://donottrack.sh/). It never sets the variable and
never passes it to another program. It also blocks ledger uploads: `wachiman ledger push` (and
`wachiman sync`) fails as a usage error. It does not change what Claude Code, Codex or Bun send; that is
their own telemetry, described above.

**Announced.** The release that starts sending is called out in `CHANGELOG.md` and printed by
`wachiman upgrade` (`wachimanDataCollection` in `package.json`).

The decision: [usage metrics are sent only after opt-in and never carry an account identifier](features/telemetry.md#decisions).

## What is not verified

- **What Claude Code and Codex send on the wire.** No packet capture of a whole local or Actions
  review has been run ([local-review.md](local-review.md#7-what-is-verified-and-what-is-not)).
- **Claude Code plugins.** Whether an installed plugin reaches a review is untested.
- **The code of transitive dependencies.** `bun`, `chalk`, `@clack/prompts` and what they pull in
  have not been audited. `bun`'s install script is described above from its `install.js`, not from
  a recorded fresh install.
- **What TypeSafe does with the code it receives.** Its retention and training policy was not found in its public documentation on 2026-12-04, so it is treated as unknown. The ranker is off unless you turn it on.
- **The hosted ledger's handling of data.** It is not in this repository. Only the client and the
  contract are.
- **Third-party actions and GitHub's OIDC token claims.** Not read here.
- **Windows.** The code paths for Windows (`spawnShell`, allowlist extras) were read, not run.
- **That this list stays complete.** `test/egress.test.ts` catches new call sites that match its
  patterns. It cannot catch a network call built in a way those patterns miss.

## How to check it yourself

Find the network surface of the source:

```sh
grep -rnE 'fetch\(|curl|wget|https?://' src bin scripts templates --include='*' | grep -v '\.test\.ts' | grep -v fixtures
grep -rnE '"(gh|git|npm|npx|claude|codex|ssh)"|ls-remote|"push"|Bun\.connect|WebSocket|node:(net|http|https|dns|tls)' src bin scripts | grep -v '\.test\.ts'
grep -rhoE '(process\.)?[eE]nv\.[A-Z][A-Z0-9_]+' src bin | sort -u
grep -rnE 'homedir\(\)|WACHIMAN_HOME|mkdirSync|writeFileSync|appendFileSync|renameSync' src bin | grep -v '\.test\.ts'
```

Run the test that keeps this page honest:

```sh
bun test test/egress.test.ts
```

Compare the published package with the tag. `npm pack` runs no scripts, and the tarball has only
the files in `package.json` `files`:

```sh
npm pack wachiman@<version> --pack-destination /tmp/wachiman-pack
mkdir /tmp/wachiman-pack/x && tar -xzf /tmp/wachiman-pack/wachiman-<version>.tgz -C /tmp/wachiman-pack/x
git clone --depth 1 --branch v<version> https://github.com/niway-dev/wachiman.git /tmp/wachiman-pack/tag
diff -r /tmp/wachiman-pack/x/package/src /tmp/wachiman-pack/tag/src
```

An empty diff for `src/` (and likewise `bin/`, `templates/`, `skills/`) means the package matches the
tag. Release builds carry provenance (`publishConfig.provenance` in `package.json`), which you can
check with `npm audit signatures`. That check has not been run for this release.
