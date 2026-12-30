# Command-line contract

`wachiman` is one command. Three subcommands are for GitHub; `local` reviews a branch on your own
machine and posts nothing; `setup`, `doctor`, `profile` and `project` manage and explain which
Claude account `local` uses, and `init` writes the GitHub caller workflow. The reusable workflow and the copied caller
workflow both run exactly this; anything else that wants to drive a review can too. Every setting
it reads is listed in [configuration.md](configuration.md); this page covers the commands, what
they post and how they exit.

A coding agent that installs Wachiman for a person follows [agent-install.md](agent-install.md). For
the rest, [agents.md](agents.md) maps each wizard question to a flag and shows the non-interactive commands.

```sh
bun src/cli.ts review <pr> [paths…] [--repo-dir <dir>]
bun src/cli.ts comment <pr> [--repo-dir <dir>]   # the comment text comes from $REQUEST
bun src/cli.ts threads <pr> [--repo-dir <dir>]   # answer the pending Wachiman threads, no review
bun src/cli.ts local [paths…] [--base <ref> | --from <commit> | --commit <commit> | --working-tree staged|all] [--max-depth <n>] [--repo-dir <dir>] [--input <file>] \
  [--format terminal|markdown|json] [--output <file>] [--profile default|isolated[:<name>]] [--agent-prompt]
bun src/cli.ts setup [--profile <name>] [--repo-dir <dir>] [--yes] [--json]
bun src/cli.ts init [--mode github|local|both] [--project-kind monorepo|single] [--operator <login>] [--version <tag>] [--path <file>] \
  [--ledger <url>] [--force] [--dry-run] [--yes] [--json] [--repo-dir <dir>]
bun src/cli.ts doctor [--json] [--profile <name> | --all-profiles] [--repo-dir <dir>] [--redact-paths]
bun src/cli.ts profile list|create|add|login|remove|default ...
bun src/cli.ts project show|unbind ...
bun src/cli.ts --setup-profile [<name>]          # alias of `profile create`
bun src/cli.ts --help                            # a short index of the commands (about 25 lines)
bun src/cli.ts <command> --help                  # or: help <command>; that command's own page
bun src/cli.ts help ci                           # review, comment, threads, reset-confidence
bun src/cli.ts --version
```

Help is printed from the arguments alone: it loads no configuration and makes no git, GitHub or model
call, so `wachiman <command> --help` works anywhere. Every command's page has its usage, a
description, the flags with their defaults, the environment variables that command reads, its exit
codes and examples; `profile`, `project`, `skills` and `ledger` also have a page per subcommand (`wachiman
profile create --help`). The four commands that only a GitHub Actions run uses (`review`, `comment`,
`threads`, `reset-confidence`) are not in the root help; `wachiman help ci` lists them with the GitHub
variables and exit codes. `--setup-profile` still works and is also left out of the root help. This
page remains the full reference for the environment variables and exit codes.

A bare `wachiman` with no arguments opens the [launcher](#interactive-launcher-and-intro) on a terminal and prints the root help and exits 0 anywhere else.

`package.json` installs `wachiman` through the Node launcher
`bin/wachiman.js`. Node 20 or later must be on `PATH`. The package installs Bun as
its dependency, with `chalk` and `@clack/prompts` for the terminal screens; the launcher uses that binary when usable, otherwise a compatible
Bun on `PATH`. Source contributors can still run `bun src/cli.ts`. Git and the
provider binary are needed for local reviews; GitHub commands also need `gh`.

Argument rules, as implemented:

- The command (`review`, `comment`, `threads`, `reset-confidence`, `local`, `loop`, `ask`, `eval`, `pr-state`, `history`, `status`, `dashboard`, `ledger`, `sync`, `setup`, `init`, `doctor`, `profile`, `project`, `skills` or `upgrade`) must be the first argument. `--help`/`-h`,
  `--version`/`-v`, `help` and `--setup-profile` are recognised only as the first argument too. `--help` or `-h` after a command prints that command's help and exits 0, before any other argument is checked. It is not a request where it is text or a value: after a `--`, as the value of `--reason`, or anywhere but the first argument of `ask`, whose other words are the question.
- `<pr>` must be digits only and greater than 0.
- `--repo-dir` may appear anywhere after the command. It is removed from the arguments before the
  rest are read, so it is never taken for a path.
- `comment` and `threads` take no paths: `comment takes no paths.` exits 2.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `--repo-dir <dir>` (or `--repo-dir=<dir>`) | `.` | The checked-out pull request head. The engine reads no file from it itself: it gets the diff and file list from GitHub through `gh`. It gives the head's absolute path to the agent, which reads files there, and uses it to turn paths the agent reports into repository-relative ones. A directory that does not exist is a usage error. |

Neither adapter starts the agent inside the head. Each starts it in an empty scratch directory and
tells it where the head is, so that a `CLAUDE.md`, `AGENTS.md` or settings file in the reviewed
branch is not loaded as instructions (see [providers/claude-code.md](providers/claude-code.md) and
[providers/codex.md](providers/codex.md)). The engine process itself runs in whatever directory
you launch it from.

The reusable workflow runs the engine from its own checkout (`engine/`) and passes the head
(`head/`) here, so the process's working directory is never the reviewed code. Run it the same way:
`bun --no-env-file --config=<engine>/bunfig.toml <engine>/src/cli.ts review 7 --repo-dir <head>`.
Bun reads `bunfig.toml` (including `preload`, which runs code) and `.env` from the working
directory; `--no-env-file` and `--config=` keep both of those out. Write `--config=<path>` with the
equals sign: `-c <path>` did not replace the working directory's config in Bun 1.3.4 or 1.4.5.

## Commands

| Command | What it does |
| --- | --- |
| `review <pr> [paths…]` | Reviews the pull request and posts one GitHub review with inline comments, then replies in its own open threads when there is work to do. See "Incremental reviews" and "Scope" below. |
| `comment <pr>` | Routes the operator's comment (from `REQUEST`) to a review, an answer or nothing. See "What `comment` does" below. |
| `threads <pr>` | Answers the Wachiman threads that wait for an answer, with no review, and only when the pull request's head was already reviewed. See "What `threads` does" below. |
| `local [paths…]` | Reviews the committed branch of a clone on your own signed-in `claude` and prints the review; no GitHub call, nothing posted. See [`local`](#local) below and [the guide](local-review.md). |
| `loop [--base <ref>]` | One round of a review loop on your own signed-in `claude`: a review with history on, a comparison with the rounds before it, and an exit code to branch on (`0` converged, `10` findings open, `11` stopped). A coding agent fixes between calls; the CLI never edits code. See [`loop`](#loop) below. |
| `pr-state [<pr>] [--repo <owner/repo>] [--json] [--wait [--timeout <s>] [--interval <s>]]` | Read-only: prints what Wachiman's own review of a pull request needs next as one JSON object (`wachiman.pr-state/1`: `wait`, `act`, `blocked`, `done` or `closed`) and exits 0, 20, 21 or 22 to match. Never posts, resolves or edits. `--wait` re-reads once per interval (default 30 s, at least 20 s) until `next` is not `wait` or the timeout (default 540 s) passes, then exits 21 with `why: timeout`. See [`pr-state`](pr-state.md). |
| `dashboard [--json] [--out <file>] [--refresh]` | Writes one static HTML page, or prints JSON, with the spend, findings and loop rounds of every repository in the local history, from a rebuildable SQLite index. With a ledger connected it also shows GitHub Actions spend. No model call; a request only with `--refresh`. See [`dashboard`](#dashboard) and [the guide](local-dashboard.md). |
| `ledger connect <url>`, `ledger disconnect`, `ledger pull [--since <n>d]`, `ledger push [--dry-run] [--machine <label>]`, `ledger sync-config [--machine <label>] [--status]`, `sync [--dry-run] [--machine <label>]` | Connect to the spend ledger with a ledger token, download its entries, and upload finished local runs for the current GitHub repository from `usage.sqlite` on demand with a sync token so `status` and `dashboard` can show Actions runs next to laptop runs without double-counting. `sync` is the top-level alias of `ledger push`. See [`ledger`](#ledger). |
| `usage import` | Copies every run file under `~/.wachiman/history` into the local [usage log](usage-log.md#import-what-you-already-have), once each, skipping runs the log already recorded live, and prints a count. See [`usage`](#usage). |
| `usage repair` | Deletes the imported runs of the [usage log](usage-log.md#repair-a-log-that-already-has-duplicates) that a live row already holds, and prints how many. See [`usage`](#usage). |
| `ask [question…]` | Answers one question about the local change (or walks through it when there is no question), on your own signed-in `claude`; no GitHub call, nothing posted. See [`ask`](#ask) below. |
| `eval …` | Benchmarks models and rules on past repository bugs: `run`, `mine`, `compare`, `verdict`, `list` and `delete`. Reviews run in isolated zero-leak fixtures, cache complete cells in `~/.wachiman/eval.sqlite` and score Recall, Noise, Guardrail and Spread. No GitHub call; `mine`, `compare`, `verdict`, `list` and `delete` make no model call. See [`eval`](#eval) below and [the eval builder](features/eval-builder.md). |
| `setup [--profile <name>]` | Binds this repository to an account profile; on a terminal without `--profile` it asks. See [`setup`](#setup-doctor-profile-and-project). |
| `init` | Writes the GitHub caller workflow and the repository settings file, or hands over to `setup`. See [`init`](#init). |
| `doctor` | Reports what a local run would use and what would fail. |
| `profile …`, `project …` | Manage account profiles and the repository's binding. |
| `upgrade [--check] [--repo-only] [--to <version>]` | Updates the CLI, then moves the workflow pin in this repository to the new release. See [`upgrade`](#upgrade). |
| `skills install\|uninstall` | Copies the `wachiman-review`, `wachiman-loop`, `wachiman-audit` and `wachiman-eval` agent skills into place, or removes the copies it made. See [`skills`](#skills). |
| `lsp status\|install` | Reports where the context graph finds `typescript-language-server` and `gopls`, or installs the pinned TypeScript server under `<WACHIMAN_HOME>/tools/lsp`. See [`lsp`](#lsp). |
| `pr-template show\|install\|status\|check\|format\|risk\|strip` | Installs the PR description template, reports its state, checks and reorders a description, and computes the risk floor. No model call. See [`pr-template`](#pr-template) and [the guide](pr-template.md). |
| `memory check` | Checks the repository memory in `.wachiman/memory/`: malformed entries, globs that match no file, budget overruns; then suggests likely duplicates and entries to archive, and warns about a symbol an entry names that the code no longer defines. No model call. See [`memory`](#memory). |
| `memory archive <id>` | Moves one entry to `.wachiman/memory/archive.md` in the working tree. See [`memory`](#memory). |
| `memory remember <pr>` | The write job of memory in Actions: records the entry the operator approved with `/wachiman remember <id>` as the whole comment of a thread reply. See [`memory`](#memory). |
| `memory candidates`, `add`, `show`, `propose` | Keeps memory candidates on the laptop and proposes an approved entry as one commit on the branch `wachiman/memory`. No model call. See [`memory`](#memory). |
| `memory seed` | Proposes first memory entries for a repository that has few: drafts from the repository's files and its merged pull requests' review threads, with one model call, and `memory seed --accept <id>...` to keep the ones you name. `memory seed --invariants --at <commit>` instead drafts `invariant` entries from the fix commits reachable from that commit. See [`memory`](#memory). |
| `--setup-profile [<name>]` | The same as `profile create [<name>]`: creates `~/.wachiman/claude-<name>` (default name `isolated`) and starts `claude` in it so you can sign in. |

### Incremental reviews

- First review of a pull request: every changed file that is not [excluded](configuration.md#excluded-files).
- Later unscoped `review`: only what changed since the last reviewed commit, when that commit is an
  ancestor of the head. If it is not (after a force-push or rebase), the whole pull request is
  reviewed again, and the engine logs that it fell back to a full review.
- The last reviewed commit is the one recorded by the engine's own most recent unscoped review,
  complete or partial. A scoped review does not move it. The marker is read only from reviews by
  `github-actions[bot]` that carry the engine's signature; an unsigned legacy marker counts only on
  reviews from before 2026-11-01 and before the first signed review.
- **After a partial review the next run resumes.** A partial, unscoped review (its budget ran out,
  or a model left files out) also records the files it did not review. The next unscoped run
  reviews what changed since that commit **and** those files, each once, the unread ones with their
  whole diff against the base (nothing of them was ever reviewed), even when they also changed. A
  push that changes no file still reviews the unread ones: it does not stop at `Already reviewed`
  or at a "rebased, no new changes" notice. A file that left the pull request, or is excluded now,
  is dropped without a word. When everything is reviewed, the review is complete and the next push
  is incremental again.
- A file that the run did not reach (the budget was spent) is carried again and again, until the
  pull request's `auto_budget_usd` ceiling stops the automatic runs. A file that was sent to the
  agent and came back not reviewed is carried once; if it comes back not reviewed a second time,
  the review names it as "Not reviewed after two tries" and the next push no longer carries it:
  ask `/wachiman review <paths>` for it.
- If the unread files are too many to record (the marker is capped at 10,000 characters, about
  110 files), the review writes no list, logs a warning, and the next unscoped run reviews the whole
  pull request again, as it did before this list existed.
- If the head is the last reviewed commit, no path was given and no file is waiting, the review is
  skipped with an `Already reviewed` notice. A request with a path that matches a changed file
  always runs.

### Scope

`review src docs/api` limits the review to changed files that are exactly those paths or lie under
them. Words are paths or directory prefixes, never globs, and words that name no changed file are
ignored.

**A scope that matches nothing is not an error.** If every word is ignored, the engine behaves as if
no path had been given: on a head that has not been reviewed it runs a normal (possibly full) paid
review, and on an already-reviewed head it posts `Already reviewed`. Today a mistyped path can
therefore widen a review instead of narrowing it. Details and the exact matching rules:
[configuration.md](configuration.md#scope-words).

### What `comment` does

The checks run in this order:

1. If `WACHIMAN_OPERATOR` is empty or a template placeholder (`EDIT…`, `your-github-login`),
   `comment` fails with exit 1. This is checked before anything else, including before it looks at
   the comment.
2. If `WACHIMAN_COMMENT_AUTHOR` is set and is not the operator (case-insensitive), it prints a
   notice and exits 0 without doing anything, unless `WACHIMAN_ASKERS=write`; then see
   [Questions from collaborators](#questions-from-collaborators). If it is unset, the engine does no
   author check under `askers: operator`: a caller that runs `comment` directly decides who may reach
   it. Under `askers: write` an unset author is an error (exit 1), because nobody can then be trusted
   without a login.
3. If the comment contains no command word (`WACHIMAN_MENTION`, default `/wachiman`, or the
   aliases `/wachi`, `@claude`), nothing happens and it exits 0.
4. If the first word after the command word is `review`, it runs `review` with the remaining words
   as paths.
5. Otherwise the whole comment is a question, and one agent call answers it as a pull request
   comment. With nothing after the command word, or only the word `explain`, the request is a
   walkthrough of the change instead, in five fixed sections.

The workflow's own filter for which comments start a job is looser than the parser used in step 3,
and for custom mentions the two accept different words. That is documented, with examples, under
[Mentions and commands](configuration.md#mentions-and-commands).

Because the provider check runs before `comment` reads the request (see [Exit codes](#exit-codes)),
even a comment that would do nothing needs a working provider binary and credential.

### Questions from collaborators

Only the operator's comments run a review. With `WACHIMAN_ASKERS=write`, a collaborator's
comment that asks a question is answered too. In the reusable workflow that is the `askers` input
(default `operator`), and the ceiling in step 4 is the `ask_ceiling_usd` input (default `3`); the
copy template sets both at the top of its file. After step 1 above, such a comment must pass these
checks, in this order:

1. It must have an author (`WACHIMAN_COMMENT_AUTHOR`), or the run exits 1.
2. It must be a question or a walkthrough request. Anything else, including `review`, prints a
   notice and exits 0.
3. GitHub must report the author's permission on the repository as `admin`, `maintain` or `write`
   (or a role named `maintain`), from `repos/{repo}/collaborators/{login}/permission`. Bots, a failed
   lookup and any other permission are refused. A refusal posts nothing; it is a line in the job log.
4. The question ceiling must have room. Each answer to a collaborator ends with a footer that records
   its cost. The sum of those footers on the pull request, plus `WACHIMAN_ANSWER_BUDGET_USD`, must
   not exceed `WACHIMAN_ASK_CEILING_USD` (default `3`). When it would, the engine posts one notice
   and answers nothing. It does not post the notice again while it is still the latest Wachiman
   comment on the pull request.

The operator's questions are not limited by the ceiling, and their answers do not count toward it.
A call that fails still posts a note with its cost, so the ceiling counts what was spent.

### What `threads` does

`threads` is an automatic run (`WACHIMAN_TRIGGER` is forced to `thread`): it counts against
`WACHIMAN_AUTO_BUDGET_USD` ([spend limits](features/spend-limits.md)).
The checks run in this order, and each "exits 0" ends the run without a model call:

1. An empty or placeholder `WACHIMAN_OPERATOR` is an error (exit 1).
2. If `WACHIMAN_COMMENT_AUTHOR` is set and is not the operator (case-insensitive), it prints a
   notice and exits 0.
3. If the last reviewed commit (the signed marker) is not the head, it exits 0: the review of that
   push reads the same replies and answers them. The same when no review exists.
4. It keeps the tool's own open threads whose latest comment is a reply by an `OWNER`, `MEMBER` or
   `COLLABORATOR` and where Wachiman has written fewer than two replies. None: exit 0.
5. If the pull request's automatic spend has reached the ceiling, it posts the one notice for that
   ceiling (never twice) and exits 0.
6. One provider call, capped by the smaller of `WACHIMAN_THREADS_BUDGET_USD` and what is left
   under the ceiling, sees each thread's finding, its replies and the head's lines at the finding.
   Each answer is "appears addressed in `path:line`" or "still applies because …"; every cited
   `path:line` must exist in the head, and a reply whose citation does not is dropped. The engine
   rechecks the head and each thread before posting, and posts the replies. The first one carries
   the run's cost line and the automatic flag for the ceiling. It never resolves a thread.

Like `comment`, `threads` needs a working provider binary and credential before it checks anything.

### `local`

`local` reviews `merge-base(base, HEAD) → HEAD` (or one commit, or a commit forward: see `--commit` and `--from`) of the clone given by `--repo-dir` (default: the
current directory): the committed change only, read from a `git archive` snapshot of the head, so
edits made during the run change nothing. It builds the same `ReviewInput` the GitHub mode
builds, with the `local-git` connector, and sends the same prompt
([pipeline](pipeline.md#the-review-core-and-its-ports)).

| Option | Default | What it does |
| --- | --- | --- |
| `--base <ref>` | `origin/HEAD` when it resolves, else `main` | The branch the change is compared with. No fetch is made |
| `--from <commit>` | none | Review from that commit forward, inclusive: `<commit>^ → HEAD`. The commit must be an ancestor of `HEAD`, and `HEAD` a branch. A root commit starts from the empty tree. The depth limit applies to `<commit>^..HEAD`. Excludes `--base`, `--commit` and `--input` |
| `--commit <commit>` | none | Review exactly that commit: `<commit>^ → <commit>` (the first parent for a merge commit; the empty tree for a root commit). Any commit of the clone, whatever `HEAD` is, even detached; nothing in the working tree is touched. Depth is 1. Excludes `--base`, `--from` and `--input` |
| `--working-tree staged\|all` | none | Explicitly review tracked local changes against `HEAD`: the index (`staged`) or index plus unstaged tracked edits/deletions (`all`). Excludes all untracked and ignored files. Cannot combine with `--base`, `--from`, `--commit` or `--input`. Paths are allowed. |
| `--max-depth <n>` | `250` | The most commits from the start commit (the merge-base, or `--from`'s parent) to `HEAD`. A deeper range exits 2 before any call; a positive integer, for this run only. Size (files, lines, batches) never blocks a run. With no `--base`, a `HEAD` on the base branch itself is refused; `--base <commit>` names the start instead. Not checked for `--input` |
| `[paths…]` | the whole change | Only the changed files under these paths; a word that names no changed file is ignored with a line on stderr |
| `--no-update-check` | off | Do not ask the npm registry whether a notable release is out, and print no [update notice](#update-notice). Same as `WACHIMAN_NO_UPDATE_CHECK=1` |
| `--input <file>` | none | A `wachiman.review-input/1` or `/2` file ([formats](formats/README.md)) instead of the local diff; its `change.head.sha` is snapshotted from `--repo-dir`. Takes no `--base`, `--from`, `--commit` or paths |
| `--format terminal\|markdown\|json` | `terminal` | Plain text; a Markdown report with every finding and the prompt for your agent; or the `ReviewResult` JSON |
| `--confidence <file>` | off | Grade the committed change against a pull request's title and body, read from `{ "title", "body", "number"?, "url"? }` (what `gh pr view <n> --json title,body,number,url` writes): [PR Confidence](pr-confidence.md#grade-a-pull-request-on-your-laptop). One more small call, capped at $0.15; nothing is posted. The grade is `fidelity` in the JSON result, or a block after the terminal or Markdown report. Exits 2 with `--working-tree`, `--input`, paths, `--result-version 1`, or a file that is missing or malformed; `ask` does not take it |
| `--output <file>` | stdout | Write the report to a file; its path is printed on stderr |
| `--agent-prompt` | off | With `terminal`, also print the prompt for your agent (Markdown always has it, JSON never) |
| `--profile <name>` | see "Which account" below | `default` is your own `claude`; a name is a registered profile (managed or external); `isolated` and `isolated:<name>` name the managed profile `~/.wachiman/claude-<name>` (which must exist and hold nothing but a sign-in) |
| `--verify` | on (follows `WACHIMAN_VERIFY`, unset means on); `--verify` forces it on | After the batches, one more call on `WACHIMAN_VERIFIER_MODEL` (default Sonnet 5.5) tries to refute each finding above `info`. A finding is dropped only when the verifier shows a checked disproof; one it cannot settle stays, marked `inconclusive`; a true bug that predates the change is `supported` with origin `pre-existing`. The verifier can read the base commit as well as the head. The record is `verification` in `--format json --result-version 2` ([verification](features/verify.md), [review core](features/review-core.md#contracts)) |
| `--no-verify` | — | Turn verification off for this run, even when `WACHIMAN_VERIFY` is on. With `--verify` it is a usage error |
| `--context-graph` | on (follows `WACHIMAN_CONTEXT_GRAPH`, then `context_graph` in `.wachiman.yml`) | Build the context graph for this run even when the variable or the file turns it off ([context graph decisions](features/context-graph.md#decisions)). With it the reviewer starts from the outline and reads by line range, and `<evidence>` skips the plain calls of the TypeScript, TSX, JavaScript and Go files the outline fully covers; a file whose symbols or uses the byte budget cut keeps its full evidence |
| `--no-context-graph` | — | Turn the context graph off for this run, even when `WACHIMAN_CONTEXT_GRAPH` is on or the file says nothing. The prompt and the evidence are then what they were before the graph. With `--context-graph` it is a usage error. `ask` does not take either flag |
| `--verifier-model <model>` | `WACHIMAN_VERIFIER_MODEL`, else `verifier_model` in `.wachiman.yml`, else `claude-sonnet-5-5` | The verifier's model for this run, such as `claude-opus-5-5` for a heavier check. Wins over the environment and the settings file. It changes nothing unless verification is on; the verifier runs at `WACHIMAN_VERIFIER_EFFORT` (default `medium`). On Codex it must be a Codex model |
| `--verify-min-severity consider\|fix\|blocker` | `WACHIMAN_VERIFY_MIN_SEVERITY`, else `consider` | The lowest severity the verifier is asked about. `fix` verifies only `fix` and `blocker` findings; the `consider` ones are posted as the reviewer wrote them, `unverified`, and the verifier is not paid for them. `blocker` verifies blockers only. Any other value exits 2 |
| `--result-version 1\|2` | `2` | With `--format json` only (any other use exits 2): which result version to write. `2` is the default since v2.0.0 (it was `1` for committed changes in 1.x). `1` with a working-tree run or a distributed-repo run that lists a sibling (read or not) or applied a contract exits 2 before any call (pass `--no-distributed-repo` or `--result-version 2`). `1` is the committed form (`toResultV1`): no `verification` block, and one line in `execution.notices` saying how verification went. `2` is the full result, with each finding's `origin`, `verification` and `tier` |
| `--history` | off (or `WACHIMAN_HISTORY=1`) | Save the run under `~/.wachiman/history` (the [usage log](usage-log.md) is always written, with or without this flag) and label each finding `new` or `open since <sha7>`; see [local review](local-review.md#keep-a-history-of-your-runs-optional). The prompts are the same with or without it |
| `--mode patrol` | patrol (follows `WACHIMAN_MODE`, then `mode` in `.wachiman.yml`) | The review mode for this run; patrol is the only mode, and `detective` and `patrol-v2` are retired words that read as patrol with a warning. The flag wins over the variable and the file. Any other value is a usage error. See [review modes](configuration.md#review-modes); `ask` and the GitHub mode do not take it |
| `--prompt <file>` | off (or `prompt` in `.wachiman.yml`, read at the merge-base, or at HEAD with `--working-tree`; an `--input` file reads no setting) | Run the repository's own review prompt: the file's text is the task of one more model call per batch (`beside`) or of the review call itself (`instead`); with the flag it is read from the working tree (a path relative to `--repo-dir`, or absolute). The flag wins over the setting. A file that is missing, empty, not UTF-8 text or over 64 KB exits 2 before any call. Local only; see [the `prompt` key](configuration.md#the-settings-file-wachimanyml). `ask` and the GitHub mode do not take it |
| `--prompt-runs beside\|instead` | `beside` | The role of `--prompt`. `beside` adds one call per batch; `instead` replaces Wachiman's own patrol task in the review call, adds no call, and the summary says that task did not run. Any other value, and the flag without `--prompt`, is a usage error |
| `--exec` | off | Experimental. Add the `repro` K9 unit, which may run `bun test`, `bun -e`, `node -e`, `go test`, `vitest` and `pytest` (at most 5 commands per call, 30 s each, no `Bash`) on a copy of the head to reproduce a suspected defect, and file a finding only with its input and observed and expected outputs. Runs only when every commit of the reviewed range is yours (`git config user.email`), else exit 2 before any call; needs the `claude-code` provider; `ask`, `loop` and the GitHub mode do not take it. Not a sandbox: see [bounded local execution](exec.md) |
| `--trust-head` | off | With `--exec`: skip the author check and run on commits you did not write. Without `--exec` it exits 2 |
| `--no-memory` | off | Review as if the repository had no `.wachiman/memory/` folder and you had no personal memory for it: nothing is loaded, no conventions reach the prompt, no exception is matched, and the result has no `memory` or `muted` field. Stderr says `memory: off (--no-memory)`. It exists for the control arm of the [memory replay](memory-replay.md); `ask` and the GitHub mode do not take it |
| `--distributed-repo` | off (or the per-user default in `~/.wachiman/workspaces.json`) | Also read the sibling repositories the workspace manifest declares, for this run: when the change touches one side of a contract, the review gets read-only snapshots of the other sides, at the version the contract's rule picks. A run turned on by the per-user default prints `distributed-repo: on (default from <file>)` first. With no workspace found it exits 2. Never fetches; local only ([format of both files](formats/workspace-manifest.md)) |
| `--no-distributed-repo` | — | Turn the per-user default off for this run. With `--distributed-repo`, or with `--sibling`, it is a usage error |
| `--allow-web-fetch` | off | Let the patrol and K9 calls of each batch read web pages with the `WebFetch` tool, read-only. The prompt caps it at 3 pages a call and to the official documentation or source of a library or command the change uses; that cap is an instruction to the model, not a limit the tool enforces. Prints `web fetch: enabled (--allow-web-fetch; read-only spec lookups, local only)` at the start of the run. Local only: exits 2 with `CI` or `GITHUB_ACTIONS` set, and with the Codex provider. Each fetch is a request from your machine to the page's host ([on your machine](on-your-machine.md#who-it-talks-to)). See [the web fetch section](local-review.md#reading-library-documentation-optional) |
| `--sibling <dir>` | none | With distributed-repo mode on: also read the manifest member whose `dir` is `<dir>`, whole tracked tree, in every batch. Repeatable. A `dir` that is not a member of the manifest, or is the reviewed repository, exits 2; so does `--sibling` with the mode off |

Both `--x value` and `--x=value` work. Before any call, `local` prints the resolved base, the
merge-base, the depth and the head (`base: main (1a2b3c4)`, `merge-base: …`, `depth: 12 commits (max 250)`, `head: feat/x (…)`); with `--commit` or
`--from` it prints the mode and the start instead (`mode: one commit (abc1234)` or `mode: from abc1234 to HEAD`, then `start: …`, `depth: …`, `head: …`; `start: the empty tree (a root commit)` for a root commit). It also prints the file
count and the number of batches on stderr, then `verify: off` or `verify: on (<model>, reserve $<n>)`; the provider's progress follows there too. **It
prints, never posts:** the report goes to stdout (or `--output`), so `--format json` on stdout is
the result alone.

Size never blocks a run. When the estimated cost of the whole review is above
`WACHIMAN_BUDGET_USD` (less the verifier and memory reserves when they apply), `local` prints one warning on stderr before the first model call and
continues. The run is capped by `WACHIMAN_BUDGET_USD`
(default $10, a safety fuse) and each call by `WACHIMAN_BATCH_BUDGET_USD` (passed to Claude Code as
`--max-budget-usd`, soft); there is no `WACHIMAN_AUTO_BUDGET_USD` ceiling locally. In GitHub mode the
same estimate is compared with the room the run may spend and the review is skipped instead: see
[the room gate](costs.md#the-room-gate) and
[its decisions](features/room-gate.md#decisions).

A daily cap is optional. With `WACHIMAN_LOCAL_DAILY_BUDGET_USD` set, `local` first reads what the [usage log](usage-log.md) says
this machine spent today (UTC, over every repository and every command: `local`, `loop` and `ask`). At or over the cap it exits 3 without any call, and under the cap
it prints how much is left on stderr. When the log cannot be read it prints one warning and reviews anyway. Unset means no
cap.

It refuses to start, with exit 2, when `ANTHROPIC_API_KEY` is set, when `WACHIMAN_PROVIDER`
is not `claude-code` (`codex` is accepted, below), for a detached or unborn `HEAD`, a `HEAD` on the base branch without `--base`, a range deeper than `--max-depth`, a base with no merge-base, `--base`, `--from` and `--commit` used together, a `--from` that is not an ancestor of `HEAD`, a `--commit` or `--from` that is not a commit, a refused
isolated profile, or an `--input` whose format is not `/1` or whose head is not in the clone.
Each `claude` call runs in subscription mode: no key, `USER` and the no-telemetry switches in its
environment, `--no-session-persistence` (see
[providers/claude-code.md](providers/claude-code.md#in-local-mode-auth-subscription)).

**The signed-in `codex`.** With `WACHIMAN_PROVIDER=codex` (since v2.0.0 it needs no
`WACHIMAN_EXP_LOCAL_CODEX=1`; a script that still sets it keeps working), every call of the run (the review and the
verifier) goes to your signed-in `codex` instead
([local review on Codex](features/local-codex.md#decisions)).
Only its `auth.json` is lent to a fresh Codex home for each call; no key is read from the
environment. It refuses, with exit 2, `--profile` (a Claude Code account) and a non-Codex
`--verify` model; verification defaults to `gpt-6.1-sol` (or the primary's model). A `.wachiman.yml`
model that is not a Codex model is skipped with a warning, and a `codex` with no `auth.json` stops
before any call. The effort defaults to `auto`, and `max` clamps to `xhigh` on Sol/Codex models
(keeping `max` on Astra). An unlisted model in subscription mode warns once and the adapter returns
`costUsd: 0, costKnown: false` (the engine counts an unknown-cost call at its per-call cap); set
`WACHIMAN_PRICE_PER_MTOK` to price it. A review on GPT-6.2 Sol at high reasoning:

```sh
WACHIMAN_PROVIDER=codex WACHIMAN_MODEL=gpt-6.2-sol WACHIMAN_EFFORT=high wachiman local
```

What it keeps out, and the two guarantees Codex cannot give (no per-call spend cap; its sandbox can
read the sign-in), are in [providers/codex.md](providers/codex.md#in-local-mode).

**Experimental: some K9 units on another local provider.** `WACHIMAN_K9_PROVIDERS` names K9 units (the ones
`WACHIMAN_LENSES` selects) that run on another local provider (`claude-code`, `codex`, `antigravity` or
`opencode`) while the rest stay on the primary provider. A unit on Codex sends the code it reads
to OpenAI, through your ChatGPT account, not to Anthropic. For example, `WACHIMAN_K9_PROVIDERS=outside=codex:gpt-6.1-sol`
runs the `outside` unit on GPT-6.1 Sol and the other units and the review call on Claude. A Codex
call is capped at 300 seconds (a lower `WACHIMAN_CALL_TIMEOUT_S` still applies). When a role call
fails, for example on a quota or a timeout, the unit runs once more on the primary, with the
primary's own timeout, so a unit can take up to the Codex cap plus that timeout. The log names the
fallback. Each finding's `sources` names the call and the provider that produced it. The variable is
refused with exit 2 outside `wachiman local`, so a CI review stays on one provider and one key;
`wachiman ask` ignores it with a note, and `wachiman memory seed` refuses it like the CI entry
points. With no K9 unit selected, nothing runs on another provider and the log says so.

### Which account `local` uses

`local` picks the account by the first rule that applies. A rule that applies and then fails (a
missing profile, a refused directory) stops the run with exit 2; it never falls through to the next:

1. `--profile <name>`.
2. The project binding written by `wachiman setup`: stored under the Wachiman home, keyed by the
   repository's origin URL (credentials removed), or by its git directory when there is no origin. Every clone and
   worktree of one origin shares it.
3. `WACHIMAN_PROFILE`.
4. The default set with `wachiman profile default <name>`.
5. The built-in `default`: your own `claude` and configuration directory.

Before any call, stderr says which account runs and what it overrode (for example `profile: work
(managed; chosen by project binding; WACHIMAN_PROFILE=other ignored)`), and `claude --version` and
`claude auth status` are run in that account's environment. `bin/wachiman` changes nothing: it no
longer turns `WACHIMAN_PROFILE` into `--profile` and no longer removes `ANTHROPIC_API_KEY`, so the
wrapper and `bun src/cli.ts` behave the same. `local` still refuses to start when
`ANTHROPIC_API_KEY` is set; run it with `env -u ANTHROPIC_API_KEY` when your shell exports one.

The Wachiman home is `~/.wachiman`, or the absolute directory in `WACHIMAN_HOME`. The account
configuration is `<home>/config.json` (written with a lock and an atomic rename; a corrupt file is
a usage error, never treated as empty). No credential file is read, and nothing is written under the
repository or under an external profile's directory.

### `loop`

`loop` runs **one review round per call** and says whether to stop
([review loop](features/review-loop.md#decisions)). It is `local` with
history turned on, result `/2` and a stop rule. The CLI never edits code: an agent (see
`skills/wachiman-loop`) fixes between calls.

```sh
wachiman loop --base main --repo-dir ~/src/app   # starts a loop; round 1 reviews the whole range
wachiman loop --repo-dir ~/src/app               # continues it: reviews only the commits since the last round
wachiman loop --max-rounds 5 --format json
```

- **State** is kept per branch beside the history (`~/.wachiman/history/<repo>/loops/`): the base,
  the head of each round and the findings seen. `--base` always starts a new loop; `--history
  --forget` removes the state with the history.
- **Flags:** `--base`, `--max-rounds <n>` (default 3), `--max-depth`, `--format terminal|json`,
  `--profile`, `--verify|--no-verify`, `--distributed-repo|--no-distributed-repo`, `--sibling <dir>`,
  `--repo-dir`. It takes no paths, `--commit` or `--from`.
- **Distributed-repo mode:** the three mode flags mean what they mean in `local` and follow its exit-2
  rules; each round passes them to its review exactly as `local` would, so the per-user default in
  `~/.wachiman/workspaces.json` applies the same way. With no flag and no default, no sibling is read. A
  round whose review read a non-public sibling prints the private-context line in its summary (and as
  `privateContext` in `--format json`), once per round.
- **The loop stays open** while a 🔴 Blocker or 🟠 Fix is new, open or not-repeated, not refuted by
  the verifier and not judged `wrong` with a reason (`wachiman history --verdict <id> wrong
  --reason "<why>"`). The loop decides from each round's own result and the code, not from the
  history. In a file the round read, a finding it reported again is open; one it did not report is
  released as `probably-fixed` when its cited line is gone and stays open (`not-repeated`) when the
  line is still there. A finding in a file deleted since it was reported is released too, unless the
  code may have moved to another file. A file the
  round did not read keeps its previous state, so a Blocker or Fix left `unknown` by a state from the
  first version of the loop stays open while its file is not read. A short or repeated cited line is
  followed through the diff, ignoring whitespace; only a `line: 0` finding compares the file's blob,
  so any edit to the file releases it. 🟡 and ⚪ are listed and never count. A call with no new commit makes no review call and still counts as a round.
- **Output:** the round, what keeps the loop open (with ids), what no longer does and why
  (`probably-fixed`, `refuted`, `judged wrong`), the notes, and the outcome. `--format json` prints
  `wachiman.loop-round/1`.
- A converged loop has read the whole range once and the fix commits after it; the outcome says so.
  A stop is never an approval.

Exit codes: 0 converged; 10 findings still open; 11 stopped without converging (`round cap`, or
`review failed` after the review call failed twice); 2 a usage error (no loop open, detached HEAD, an
unknown flag); 130 after Ctrl-C.

### `ask`

`ask` answers one question about the change that `local` would review, with the same scope flags
and the same account rules ([which account](#which-account-local-uses)). It makes one call on your
signed-in `claude`, reads the material from a temporary directory it removes, and prints the answer.
It never runs a review and makes no GitHub call.

```sh
wachiman ask "how does the retry budget work?" --repo-dir ~/src/app --commit 1a2b3c4
wachiman ask --working-tree all          # no question: a five-section walkthrough
```

The material is the scope's diff and file list. When a stored review of this exact change exists
(the same repository, the same base and head commits, or the same tree for `--working-tree`, and the
same kept files), the answer is grounded in it and the material includes that review. Otherwise the
notice `No stored review of this change: answering from the diff alone.` goes to stderr and the
JSON has `hasReview: false`. Run `wachiman local --history` on the same range first to store one.

Every reference (`path:line`) in the answer is checked against the head snapshot: a path that is
not in it, or a line past its end, is removed and counted in `removedRefs`. For `--working-tree`
the snapshot holds the working-tree content as captured for the run, so a reference is checked
against what was reviewed, not against a file edited during the run.

| Option | Default | What it does |
| --- | --- | --- |
| `[question…]` | none | The words are the question. No words: a walkthrough with five sections, in this order: What the change does, How it is built, What it connects to, Open findings, What was not covered |
| `--base`, `--from`, `--commit`, `--working-tree staged\|all`, `--max-depth` | as `local` | The same scope as [`local`](#local); the same exclusions |
| `--profile <name>` | see "Which account" | As `local` |
| `--format terminal\|markdown\|json` | `terminal` | Plain text with the cost line; Markdown; or the JSON below |
| `--output <file>` | stdout | Write the answer to a file; its path is printed on stderr |
| `--distributed-repo` | off | Assert that the stored review read sibling repositories. `ask` never selects a sibling itself, flag or not (see below); with no stored review, or one that read no sibling, this exits 2 |

`--format json` prints exactly these keys: `format` (`wachiman.ask-result/1`), `question`,
`walkthrough`, `hasReview`, `sections` (each `title`, `body` and `refs` of `path` and `line`, and
`member` and `sha` for a line in a sibling), `notAnswered` (why a part could not be answered, or `""`),
`removedRefs` (how many references were removed) and `provider` (`label`, `model`, `costUsd`, an
API-price estimate). For an answer grounded in a distributed-repo review it adds `siblings` (each
`member`, `sha`, `read` and, when it could not be read again, `unreadable`) and, when the review read
a non-public sibling, `privateContext`.

#### `ask` on a distributed-repo review

A stored review made with `local --distributed-repo --history` keeps its `siblings` (member,
commit, paths, status) and its `privateContext`. `ask` on that review, with or without
`--distributed-repo`, snapshots the same commits again from each sibling's clone, so the answer
stands on the same evidence as the review. A reference may name a sibling line as `member@sha:path:line`
(in `refs` with `member` and `sha`, or in the text); it is kept only if the member is one it read,
the commit is that snapshot's and the line exists there.

- A sibling it cannot read again (the member is not cloned or not watched, is no longer in the
  manifest, or the commit is gone from the clone) is named under the answer with the reason. A
  reference into it is removed and counted in `removedRefs`. The answer still comes. Nothing is
  fetched, pulled or cloned: a commit `git cat-file` cannot find counts as gone.
- An answer grounded in a review with a non-public sibling carries the same
  `Built with private context from: …` line as the review.
- `--distributed-repo` with no stored review, or a stored review that read no sibling, exits 2 and
  says to run `wachiman local --distributed-repo --history` first. A per-user default of `on`
  there changes nothing and prints one line saying so. `--no-distributed-repo` and `--sibling` are
  not options of `ask`.

Two differences from `local` that matter:

- **It reads the history store without `--history`.** It needs the stored review to ground the
  answer. This is a deliberate exception to the `--history` row of the `local` table, which says
  the store is written only when that flag is given. `ask` writes nothing to the history store; the only
  file it writes besides `--output` (if you pass one) is its row in the [usage log](usage-log.md), which every `local`, `loop` and `ask` run writes, and so does the drafting call of `memory seed`. The local promise in
  [local review](features/local-review.md)
  (no telemetry unless you opted in, no GitHub request) is unchanged.
- **It refuses `ANTHROPIC_API_KEY`, as `local` does**, so the call goes to your subscription.

Exit codes: 0 an answer was printed (an answer that says what it could not answer is still an
answer); 1 no answer (the call failed, or its output was not an answer); 2 a usage error, such as an
unknown flag or a scope that has no kept file; 130 after Ctrl-C.

### `eval`

```
wachiman eval run [--suite <file>] [--arms <file>] [--arm <spec>]… [--split dev|holdout|all] [--runs <n>]
                  [--budget <usd>] [--dry-run] [--no-cache] [--judge <provider[:model]> | --no-judge] [--format terminal|json] [--repo-dir <dir>]
wachiman eval mine [--since <ref>] [--limit <n>] [--max-healthy <n>] [--write] [--force] [--out <file>] [--format terminal|json] [--repo-dir <dir>]
wachiman eval compare [--run <id> | --latest] [--suite <file>] [--format terminal|json] [--reveal-holdout] [--repo-dir <dir>]
wachiman eval verdict <case-id> (--bug <bug-id> caught|missed | --finding <fingerprint> real-bug|noise) [--reason <text>] [--repo-dir <dir>]
wachiman eval list [--json] [--limit <n>] [--repo-dir <dir>]
wachiman eval delete (<run-id> | --all | --older-than <days>) [--repo-dir <dir>]
```

`eval` benchmarks models and rules on past repository bugs. It reads the suite from
`.wachiman/eval/cases.json` (`wachiman.eval-cases/1`) and the arms from
`.wachiman/eval/arms.json` (`wachiman.eval-arms/1`), runs each case in an isolated zero-leak
2-commit fixture, caches complete results and judge calls in `~/.wachiman/eval.sqlite` (mode 0600),
and scores Recall, Noise, Guardrail, Spread and Cost as described in
[the eval builder](features/eval-builder.md). Nothing leaves the machine except the provider calls
of each arm and the judge; review and judge spend is recorded in the [usage log](usage-log.md) with
`command: "eval"` and excluded from ledger sync. `mine` uses only local git; `compare`, `verdict`,
`list` and `delete` call no model.

| Option | What it does |
| --- | --- |
| `--suite <file>` | The suite file. Default: `<repo>/.wachiman/eval/cases.json`; `compare` defaults to the suite path stored on the run |
| `--arms <file>` | The arms file. Default: `<repo>/.wachiman/eval/arms.json` |
| `--arm <spec>` | An inline `provider[:model][@effort]` arm or a name from `arms.json`; may repeat. The first arm is the baseline |
| `--split dev\|holdout\|all` | Which cases to run. Default: `dev` |
| `--runs <n>` | Runs per case and arm. Default: 1 (`--runs 3` shows spread for decisions) |
| `--budget <usd>` | Total spend ceiling for this run, enforced before uncached cells and judge calls. Default: 10 |
| `--dry-run` | Print the matrix with cache hits, pending cells and the budget ceiling; no provider call, no fixture, no run record |
| `--no-cache` | Ignore complete cached cells and rerun every cell |
| `--judge <provider[:model]>` | Judge provider and model. Default: cross-family (`antigravity`, then `claude-code`; never auto-picks `codex`) |
| `--no-judge` | Skip automatic judging after the review matrix |
| `--format terminal\|json` | Terminal output or the named JSON document (`wachiman.eval-run/1`, `wachiman.eval-compare/1`, mine JSON). Default: terminal |
| `--run <id>`, `--latest` | `compare`: the run to compare; default for `compare` is the latest run for this repository |
| `--reveal-holdout` | `compare`: show holdout per-case details and record the reveal in `eval_reveals`. Holdout totals are visible without it |
| `--since <ref\|date>`, `--limit <n>` | `mine`: scan commits after this ref or date; the most bug cases to mine (default 20). `list`: the most runs to print (default 50) |
| `--max-healthy <n>` | `mine`: the most size-matched healthy control commits (default: the number of bug cases) |
| `--write`, `--force`, `--out <file>` | `mine`: write the draft suite to `.wachiman/eval/cases.json` (or `--out`); refuse to overwrite without `--force` |
| `--json` | `list`: print the runs as a JSON array |
| `--all`, `--older-than <days>` | `delete`: remove every run, cached cell, and human verdict (`--all`), or runs and unreferenced cached cells older than that many days |
| `--bug <bug-id> caught\|missed`, `--finding <fingerprint> real-bug\|noise` | `verdict`: record a human override for a bug or a healthy finding, with optional `--reason <text>` |

Exit codes: 0 done, including `--dry-run`, `--help` and a budget-stopped run; 1 a run, provider or
database error; 2 usage error, invalid suite or arms file, or temporal leakage refusal; 130
interrupted with Ctrl-C. With `--format json` the document alone is on stdout and progress and
warnings go to stderr.

### `setup`, `doctor`, `profile` and `project`

None of these starts a review or calls a model. `doctor` is the one that can make a request: on a terminal,
without `--json`, it may ask the npm registry whether a notable release is out (see [Update notice](#update-notice);
`--no-update-check` turns it off). Results go to stdout and confirmations to stderr; `--json` prints the document named below.

| Command | What it does |
| --- | --- |
| `profile list [--json]` | Registered profiles and the unregistered `claude-*` directories under the home, with the projects bound to each and the default. `--json` prints `wachiman.profiles/1` |
| `profile create [<name>]` | Creates the managed profile `<home>/claude-<name>` (default `isolated`), registers it and starts `claude` there so you can sign in (`/login`, then `/exit`) |
| `profile add <name> --config-dir <abs> [--binary <abs>] [--note <text>]` | Registers a configuration directory you already use, in place: an external profile. Refused when the directory is relative, missing, not a directory or inside the Wachiman home (also through a symlink), when `--binary` is not an absolute, executable regular file (an npm shim is refused), and for a reserved or already used name. Wachiman never writes into the directory |
| `profile login <name>` | Starts `claude` for that profile (with `auth login` when this `claude` has it) so you can sign in again. It never reads the outcome |
| `profile remove <name> [--delete-dir] [--yes]` | Removes the registration and every binding and default that named it. The directory stays unless you pass `--delete-dir`, which is a usage error for an external profile and asks twice for a managed one |
| `profile default <name> \| --none` | Sets or clears the configured default |
| `project show [--json] [--repo-dir <dir>]` | The repository's key, its binding, and what `local` would use here now, with the rule and any ignored values. `--json` prints `wachiman.project/1` |
| `project unbind [--repo-dir <dir>] [--yes]` | Removes this repository's binding |
| `setup [--profile <name>] [--repo-dir <dir>] [--yes] [--json]` | Installs ripgrep 15.2.0 for the call-site evidence when no usable one is found (it prints `Installing ripgrep 15.2.0 (fast search for call-site evidence) into <dir>...` first, and a failed download only warns), binds this repository to a profile, prints what it saved and where, then runs the `doctor` summary. A ripgrep download that does not match its pinned SHA-256 makes `setup` exit 1 (the binding is still written). On a terminal without `--profile` it is a wizard: see below |
| `doctor [--json] [--profile <name> \| --all-profiles] [--repo-dir <dir>] [--redact-paths] [--no-update-check]` | One row per check: `wachiman`, `bun`, `git`, `tar`, `ripgrep`, `config`, `profile`, `auth`, `environment`, `project`, `settings`, `workflow-pin`, `history`, `skills`, `isolation`. The `bun` row reports the Bun running this command: for an npm install, the package's own Bun when it works, otherwise the one the launcher found; from source, the `bun` that started it. A `bun` on PATH that the command does not run on is not checked, and a compiled executable skips the row. The `workflow-pin` row reads the `uses: niway-dev/wachiman/.github/workflows/<name>.yml@<ref>` lines in `.github/workflows` (read-only): a release tag older than the installed CLI is a warning with the fix `wachiman upgrade --repo-only`, a tag that is not older is ok, a commit SHA or a branch is shown and never compared, a workflow file it cannot read is named in a warning, and no Wachiman workflow (or no git repository) is skipped. It is optional. The `ripgrep` row (optional) reports the `rg` the call-site evidence would use and its version, or that none was found and the evidence falls back to `git grep`; fix: `wachiman setup`. The `settings` row reads `.wachiman.yml` in the working tree (read-only: it never writes or moves anything) and reports its `kind`, `model` and `effort` and where the effective model and effort of a run come from (the environment, the file or the default); an invalid working copy is a warning, never a failure (runs read the file at the base commit or merge-base and ignore a broken one with a warning, so the fix takes effect once committed and merged), and an old `.github/wachiman.yml` is a warning: its fix is `mv .github/wachiman.yml .wachiman.yml`, or, when a root `.wachiman.yml` also exists, to merge the old file into it and remove the old one. `isolation` and the platform tier (`supported` for darwin arm64/x64 and linux x64, `built-and-smoke-tested` for win32 x64, `built-untested` otherwise) are reported with the platform. `--all-profiles` repeats `profile`, `auth` and `isolation` for every profile. `--redact-paths` swaps paths for `<home-path-N>` and `<external-path-N>` and URLs for `<remote>`, so the output can be shared. `--json` prints `wachiman.doctor/1` |

`remove` and `unbind` ask before writing. Without a terminal (or with `CI` set) they need `--yes`;
without it they exit 2. `setup` needs `--profile <name>` when it cannot ask (no terminal, `CI` is `true` or `1`
or `--yes`) and exits 2 without it; then it skips the question and writes the binding, the name
must already resolve, and `setup` never registers or creates a profile. In `doctor`, the `auth` row reports
`networkObserved: "unknown"` always: Wachiman does not know what `claude auth status` contacts.
With `ANTHROPIC_API_KEY` set, the `environment` row fails, because `local` would refuse to start.

Exit codes: `doctor` 0 when every required check passed and 1 when one failed; `setup` 1 when the
closing `doctor` summary failed (the binding is already written); `profile` and `project` 0 done
(including a "no" answer), 2 usage error, 130 cancelled.

**The `setup` wizard** (a terminal, no `--yes`, `CI` neither `true` nor `1`) asks one question at a time, each
showing its default (on a terminal the highlighted entry and the placeholder; without one, numbered lists mark `(default)`, text shows `[value]`, and Enter takes it):

1. `Set up this repository?` after printing the repository and its current binding.
2. Which profile: your current Claude session, the registered/discovered profiles (name, kind,
   directory, binary or `PATH`; `(current)` and `(global default)` marked), then
   `Create a new isolated profile (managed)` and `Register an existing Claude configuration
   directory (external)`. Registering asks for the directory,
   the `claude` binary (empty for `PATH`) and a name; the entry stays pending. Creating asks for a
   name and then, naming the side effect, whether to create `~/.wachiman/claude-<name>` and open
   Claude there so you can sign in; that directory and sign-in happen at once, and nothing is
   registered yet.
3. There is no confirm step: picking the profile is the confirmation. Wachiman saves the pending
   profile (if any) and the binding in one locked write and prints one line, for example
   `local reviews of app (every clone of <origin>) will use the account "work-a"; saved in ~/.wachiman/config.json, nothing in the repository`.
   The wizard has three steps (Project, Claude account, Checks); started from `init` it has no
   Project step of its own and the session totals are in the `init` section.

Wachiman starts the `claude` binary itself, so it cannot see a shell alias or function that points
`claude` at another configuration directory. The profile list therefore also offers each
`~/.claude-<name>` directory in your home that no profile registers, labelled
`~/.claude-<name> (your own Claude directory, used in place)`. Picking one registers it as an
external profile named `<name>` (the same as `wachiman profile add <name> --config-dir <dir>`) and
binds it; the directory is not opened or changed.

The selector offers your current Claude session (`default`), registered/discovered profiles,
creation of an isolated profile, and registration of an existing directory. Enter prefers the
current binding, then the configured global default, then your current session. The current
session shares your normal Claude settings; it does not register or copy a profile directory.

Then it checks the account (offering `Sign in now?` for a signed-out managed/external profile; for
your current session nothing is offered or run) and prints the `doctor` summary. Required checks passing produces `local: ready` and a review
command; this does not validate the review range. A required failure produces `local: not ready`,
exit 1 (scripts read it as "this machine is not ready"), and a doctor command for this repository. The saved binding remains. Suggested paths are
shell-quoted; Windows output names PowerShell and Git Bash alternatives. Escape, Ctrl-C or Ctrl-D exits 130; before the profile is picked no
configuration is saved, and a managed directory or a Claude sign-in that already happened is
listed, never described as undone.

### `init`

```sh
wachiman init [--mode github|local|both] [--project-kind monorepo|single] [--prompt <file> [--prompt-runs instead|beside]] [--operator <login>] [--version <tag>] [--path <file>] \
  [--ledger <url>] [--force] [--dry-run] [--pr-template | --no-pr-template] [--no-agent-pointer] [--yes] [--json] [--repo-dir <dir>]
```

First-time setup of a repository. `--mode github` writes the maintained caller workflow
(`templates/wachiman-review-caller.yml`) to `.github/workflows/wachiman-review.yml` with your
`operator:` and the workflow ref (`@v1` by default, or the tag you pass with `--version`), and a one-line header that says Actions is billed through
the repository secret `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (the file passes both; you create one) while local runs use your signed-in `claude`. `--mode
local` writes no workflow; on a terminal it continues directly into account selection and saves the
binding without a second question. `--mode both` writes the workflow and then continues into the same
account setup. Without prompts, local/both prints the command to run `setup` separately; it does
not log in or bind an account. Choosing local/both already requests setup, so no second general
invitation is shown. Standalone `setup` keeps its opening invitation. Init never commits, pushes,
opens a PR or creates a secret.

`--ledger <url>` enrolls the workflow in a [spend ledger](install.md#optional-enroll-in-a-spend-ledger),
for `github` and `both`: `wachiman init --mode github --operator <login> --ledger https://ledger.example.com`.
The written caller uses `wachiman-platform.yml` instead of `review.yml`, adds `id-token: write` to
`permissions:` and sets `ledger_url` under `operator`. It is never asked for. It does not connect the
CLI on this machine; that is `wachiman ledger connect <url>`.

`init` also records what kind of repository this is, in `.wachiman.yml` (not under
`.github/workflows/`, where GitHub would parse it as a workflow). On a terminal it asks "What kind
of repository is this?" (Monorepo, Single project, or Distributed repository, which is listed as
coming soon and cannot be picked); `--project-kind monorepo|single` answers it. Right after the kind, the wizard asks "Do you already have a review prompt file in this repository?" (default no); a yes asks for the path (default `.github/review-prompt.md`; a missing file is only a warning) and offers exactly two roles: your prompt instead of Wachiman's built-in task (1 pass), or alongside Wachiman's review (2 passes). The question is skipped under `--dry-run` unless `--prompt` is given. The kind is
metadata only, and the file never chooses an account, a profile
or a binary ([repository settings](features/repository-settings.md)). It applies
in all three modes. Without a terminal and without `--project-kind` the file is not written or
changed. A new file holds two comment lines, `kind: monorepo` (or `single`), a commented `prompt:` hint, and `model` and `effort` commented out under a line saying Wachiman's defaults are what its benchmarks measure (`init` never asks for them; see [configuration](configuration.md#the-settings-file-wachimanyml)). The same kind
leaves it untouched (`.wachiman.yml already says kind: X.`); a different or missing `kind:`
line is replaced or appended, every other line kept, after a confirmation on a terminal or with
`--force` without one. `--prompt <file>` (with `--prompt-runs instead|beside`, `beside` when omitted) also records the `prompt:` block; it needs `--project-kind` (or a terminal answer), appends the block when the file has none, and replaces an existing block of other values only after a yes or with `--force`. The block is parsed back before anything is written; a file that cannot be rewritten safely is refused with an edit-by-hand message. `--dry-run` never writes it and prints `would write .wachiman.yml
(kind: X)` (or `(kind: X, prompt: F, runs: R)`) on stderr, in every mode. Init does not commit it: the closing steps say to add it with the workflow
(`local` mode: to commit it).

`init` also writes a short pointer to the `wachiman-loop` skill into the repository's agent instruction
file: `AGENTS.md` when it exists, else `CLAUDE.md` when it exists, else a new `AGENTS.md`. The pointer is
two lines between the markers `<!-- wachiman:begin -->` and `<!-- wachiman:end -->`. It says that reviews
run with that skill, which [`skills install`](#skills) puts in place, and that repository memory lives in
`.wachiman/memory/`. A re-run replaces the block between the markers and never adds a second one; text
outside the markers is kept as it is. A file with CRLF line endings gets the block with CRLF. A link (`CLAUDE.md` pointing at `AGENTS.md` is common) is written
through to its target when the target is inside the repository; a link that leaves the repository or does not resolve is
skipped. The pointer never fails `init`: a file whose markers are not one pair, in order, on lines of their own, a skipped
link, or a failed write is reported on stderr with how to add the block by hand, and `init` keeps its exit code for
everything else it did. It is written in every mode, after the workflow and the settings file. Without a terminal it is written with no question; on a terminal `init`
shows the block and asks (default yes), and a no or a cancel at that question leaves the file as it was.
`--no-agent-pointer` skips it. `--dry-run` writes nothing and prints what it would write (or skip) on stderr.
Init does not commit it.

The Git worktree is validated before questions. Interactive stages identify the project, project
type, review mode, configuration, the Claude account when relevant, and checks/next actions. The route total
appears once the mode is known: 5 steps for `github` and for `local`, 6 for `both`. A non-empty `NO_COLOR`, `TERM=dumb` and non-terminal
output disable styling; prompts and status stay on stderr. JSON results and dry-run workflow
bytes on stdout are unchanged.

Questions on a terminal: the repository kind, the review mode, and, for `github` and `both`, your
GitHub username, prefilled with the account `gh` is signed in as (`gh api user --jq .login`; no
default when `gh` is missing or fails) and phrased with its profile URL, `https://github.com/<username>`.
Only that person's `/wachiman` comments start a paid run. The workflow ref (the major tag of this CLI's
version, `v1`, in `DEFAULT_WORKFLOW_REF`) and the workflow path (`.github/workflows/wachiman-review.yml`) are not asked;
`--version` and `--path` still override them. The tag is asked only when a build has no bundled ref.

In every mode a last question, "Also install the PR description template?" (default yes), is asked unless
`--pr-template`, `--no-pr-template` or `--dry-run` settles it.

Running `init` again after a failure is safe. If the workflow file already holds what init would
write (the generated header line, which carries a date, is ignored), init says it is unchanged and
continues; the same holds without a terminal. If it differs, a terminal shows the new file and asks
`Replace the existing workflow? A .bak copy is kept.` (the copy is named `<file>.bak-<timestamp>`; default yes: the person is running init again
on purpose and the earlier file is kept); without a terminal it still needs `--force` and exits 2
without it.

If the final Claude sign-in check fails, everything is already saved and the session closes with a
neutral message, not `Stopped.`: `Saved. One step left: sign in to Claude (`claude auth login`), then
run `wachiman init` again or `wachiman doctor`.` For the current session it adds that a shell alias
or function that sets `CLAUDE_CONFIG_DIR` is invisible to Wachiman and says how to register that
directory with `wachiman profile add`. The exit code stays 1.

A written workflow is reported as `github: pending`: add the `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` secret and submit the workflow
in GitHub. Init does not check those remote actions. Both mode reports this separately from local
readiness. If later account setup is cancelled or fails, the confirmed workflow stays and the
message says so. If that setup ends without saving a binding, init prints the `wachiman setup`
command that binds the repository later.

| Flag | Rule |
| --- | --- |
| `--mode` | Mandatory without a terminal |
| `--project-kind <kind>` | `monorepo` or `single`; `distributed` is refused as not available yet. Written to `.wachiman.yml` in every mode. Asked on a terminal when absent; without a terminal and without it, the file is not touched |
| `--prompt <file>` | The repository's own review prompt, recorded in `.wachiman.yml` as `prompt: file:`. A path relative to the repository, inside it, naming a file (no `..`, no absolute path, no directory). Needs `--project-kind` without a terminal. A missing file is a warning, not an error: commit it before a review runs, because Actions reads it from the base commit |
| `--prompt-runs <role>` | `instead` (your prompt replaces Wachiman's built-in task) or `beside` (Wachiman's review runs too); `beside` when omitted. Needs `--prompt` |
| `--operator <login>` | Mandatory for `github` and `both` without a terminal; a GitHub login |
| `--version <tag>` | The ref written after `review.yml@` (`wachiman-platform.yml@` with `--ledger`), to hold one version: `vX.Y.Z`, a major tag `vX`, or a 40-character commit SHA. Default: the major tag of this build (`DEFAULT_WORKFLOW_REF`, `v1` for 1.x), which follows every stable 1.x release; the CLI's own version is never used as a tag |
| `--path <file>` | Default `.github/workflows/wachiman-review.yml`, relative to the repository top level (also when run from a subdirectory); a `.yml` or `.yaml` file directly in `.github/workflows/` |
| `--ledger <url>` | An `https://` URL with no user name, password, query or fragment; trailing slashes are trimmed and the rest is written as typed. With it, `--version` must be `v1.17.0` or later (`v1`, a later major, a beta of one or a full commit SHA also pass), because `wachiman-platform.yml` does not exist before. Exit 2 with `--mode local` |
| `--force` | Replaces an existing workflow after copying it to `<file>.bak-<YYYYMMDD-HHMMSS>` (an existing backup is never overwritten); without it, an existing file that differs is exit 2 (one that is identical is reported unchanged). With `--project-kind` it also lets a run without a terminal change a different `kind:` or replace an existing `prompt:` block of other values in `.wachiman.yml` (no backup; only those lines change), and it is accepted in `--mode local` for that |
| `--dry-run` | Writes nothing. With `--mode github` or `both` it prints the rendered workflow to stdout. With `--mode local` there is no workflow: it reports on stderr that it would write `.wachiman.yml` (when `--project-kind` is given) and that `--pr-template` would install the template, and exits 0. The agent pointer is previewed on stderr in every mode. When there is nothing to write (neither flag, and the pointer is skipped, already in place or turned off with `--no-agent-pointer`) it prints `dry run: nothing would be written` and the `setup` command to run next, on stderr. It writes nothing in the repository or in the Wachiman home |
| `--pr-template` / `--no-pr-template` | Also install the [PR description template](pr-template.md) (`wachiman pr-template install`, files only, no commit), in any mode; or do not. On a terminal, without either flag, `init` asks (default yes); a script that gives neither gets no template. A refusal (a hand-edited template, an invalid `.github/pr-template.json`) is reported and does not fail the rest of `init`. `--dry-run` installs nothing |
| `--no-agent-pointer` | Do not write the pointer into `AGENTS.md` or `CLAUDE.md` (see above). For a repository whose team has not adopted Wachiman, where a shared instruction file must not change |
| `--yes` | No prompts |
| `--json` | Never prompts, even on a terminal, and prints exactly one `wachiman.init/1` document on stdout (see [below](#init---json)). Every human status line goes to stderr. A missing `--mode` or `--operator` is a usage error printed as that document, exit 2 |

`--mode local` with `--operator`, `--version`, `--path` or `--force` (unless a kind is given with `--project-kind` or answered on a terminal) is exit 2; `--dry-run` is allowed. A
`.github`, `workflows` or target that is a symbolic link is refused. On a terminal the file is
previewed on stderr and `Write it?` is asked first; Escape, Ctrl-C or Ctrl-D exit 130 and write
nothing.

#### `init --json`

`--json` is for a program, such as a coding agent, that runs `init` and reads the result. It never
asks a question: a missing answer is a usage error, not a prompt. Stdout holds one document, for a
result and for a failure, and nothing else; the status lines (`wrote ...`, the next steps) go to
stderr. The exit codes are the same as without `--json`.

```json
{
  "format": "wachiman.init/1",
  "ok": true,
  "mode": "both",
  "dryRun": false,
  "repoDir": "/path/to/repo",
  "files": [
    { "path": ".github/workflows/wachiman-review.yml", "action": "created" },
    { "path": ".wachiman.yml", "action": "unchanged" }
  ],
  "local": { "status": "pending", "pending": ["wachiman setup --profile <name> --yes --repo-dir /path/to/repo"] },
  "github": { "status": "pending", "pending": ["add the ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN secret", "commit and open a PR"] },
  "telemetry": "pending",
  "error": null
}
```

- `files` lists each file `init` considered, relative to the repository top level, in this order: the workflow, `.wachiman.yml`, the PR description template (and `.github/pr-template.json` when it was written), the agent instruction file that holds the pointer (the file actually written, so the target of a link; `created` or `replaced` for an added or updated block, `refused` when it was skipped or failed, nothing when `--no-agent-pointer`). `action` is `created`, `replaced`, `unchanged`, `would-create`, `would-replace` (the last two only with `--dry-run`) or `refused`. A dry run reports `ok: true` and exits 0 even when a file is `refused`. A refused workflow or `.wachiman.yml` (one that differs, without `--force`) means the real run would stop with exit 2; a refused PR template is reported and the real run continues. `backup` names where the earlier file was kept. In a dry run, the rendered workflow is in that entry's `content`, and so is the planned `.wachiman.yml` when `--prompt` is given.
- `local.status` and `github.status` are `pending` or `not-used`: `init` alone never makes either side ready. `not-used` means the mode does not include it. `init` never binds an account without a terminal, so `local` is `pending` for `local` and `both`, with the exact `wachiman setup` command to run (replace `<name>` with a profile). `github` is `pending` for `github` and `both`: `init` neither checks nor creates the secret and never commits, pushes or opens a pull request.
- `telemetry` is the state of the opt-in usage metrics: `pending` (you were never asked; an agent relays the question to the owner, who answers it in a terminal or runs `wachiman telemetry on`, and never answers it itself), `yes`, `no`, or `blocked` (`DO_NOT_TRACK`, `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no`, `CI` or `GITHUB_ACTIONS` stops sending). `init --json` stores nothing. The field is additive.
- On a usage error, `ok` is `false`, `error` is `{ "code": "usage", "message": "..." }`, `files` lists what was already written or refused (empty when nothing was), and the exit code is 2. Any other failure has `"code": "failed"` and exit 1. When `--repo-dir` itself is the problem, `repoDir` is that value resolved to an absolute path.
- Running the same `init --json` again reports every file `unchanged` and leaves the repository as it was.

### Interactive launcher and intro

`wachiman` with no arguments opens a menu when stdin, stdout and stderr are all terminals and `CI`
is unset. Otherwise it prints the usage as before. The menu offers: Review changes, Ask about
changes, Review loop, Findings & usage, Configure and Exit. Review and Ask first ask for a scope
(this branch against the base, one commit, staged changes, or the whole working tree).

Before anything that spends your subscription, the launcher shows the repository, the scope, the
profile and the exact command it will run, then asks `Run it?`. Declining runs nothing and returns
to the menu; Escape or Ctrl-C exits 130 with nothing run. The launcher closes its prompt and then
runs the same command handler you would get by typing the command.

On a terminal the menus are drawn with [Clack](https://bomb.sh/docs/clack/packages/prompts/) (the
screens of `npm create astro`): arrow keys move the highlight, Enter confirms, Escape or Ctrl-C
cancels, and the lists of branches and profiles are filterable (type to narrow the list; the last
entry of the branch list lets you type any other branch or commit). The session is one frame:
a title line, the questions and their answers, status lines, a "Next steps" note, and a closing line.
A slow check (the account probe of `setup`) runs behind a spinner and never freezes it. Without a
terminal the menus are numbered lists and the prompts read lines, exactly as before.

On a terminal, `init`, `setup` and the launcher open with Wachi, the guard: a ` wachiman ` chip with
"On watch." and the version, a small rounded face under a peaked cap, with the name `Wachi:` beside the cap and a line typed
beside the eyes (for example `Shift started. Let's watch this repo.`); on a narrow terminal the name
and the line go under the face. The typing takes under a second and any
key skips it; Ctrl-C ends the session. The same scene is printed at once, with nothing typed, when
stdin or stderr is not a terminal, `NO_COLOR` is non-empty, `CI` is set, `TERM=dumb`, the terminal
is narrower than 40 columns, or `WACHIMAN_NO_ANIMATION` is set. With `NO_COLOR` or `TERM=dumb` the
scene has no color (and no non-ASCII character on `TERM=dumb`). The cursor is restored on every exit
path, including Ctrl-C. A command that the launcher starts does not repeat the intro.

Nothing here changes what a command does: the same defaults, files, `--yes`, `--json`, `--dry-run`
and exit codes apply, prompts and status stay on stderr, and no prompt or animation appears outside
a terminal. `CI` set (to anything) also keeps the launcher and the animation off, and `init` and `setup` do not ask when `CI` is `true` or `1`. The terminal screens use the packages `chalk` and `@clack/prompts`
(the "Dependencies need the owner" rule in [architecture invariants](architecture.md)); the review
engine and the GitHub Actions path never load them. A clone that never ran `bun install` runs every
command; only a terminal screen stops, with a message that names `bun install`, and `--yes` or flags
skip it.

### `telemetry`

```
wachiman telemetry on|off|status|reset
```

Opt-in usage metrics: counts and categories of a review (diff sizes, chunk counts, tokens, duration,
error categories, finding counts, languages and layout), never code, prompts, paths, repository names or
the identifier of any account. The exact fields are in [telemetry-api.md](telemetry-api.md) and
[on-your-machine.md](on-your-machine.md#telemetry). Nothing is sent without a stored yes, and never when
`DO_NOT_TRACK`, `CI` or `GITHUB_ACTIONS` is set or `WACHIMAN_TELEMETRY` is `0`, `false`, `off` or `no` (any case).

- **`init` asks once.** Interactive `wachiman init` asks last, "Share usage metrics?", with No as the default,
  and stores the answer. It does not ask when `DO_NOT_TRACK` is set, `WACHIMAN_TELEMETRY` is `0`, `false`, `off` or `no`, or `CI` or `GITHUB_ACTIONS` is set (the `blocked` state), with `--dry-run`, you already answered, or without a terminal; with
  `--json` or `--yes` it stores nothing.
- **`on`** shows the same text and asks `[y/N]`. It needs a terminal and refuses (exit 2) without one, and when
  `CI` or `GITHUB_ACTIONS` is set. A new `on` after an `off` keeps the same installation ID.
- **`off`** stores No. It stops sending from the next review and deletes nothing already received.
- **`status`** prints your choice, the installation ID and whether `DO_NOT_TRACK`, `CI`, `GITHUB_ACTIONS` or
  `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no` blocks sending now. Send the ID with a deletion request, before any `reset`.
- **`reset`** makes a new installation ID and keeps your choice.

The choice lives in `~/.wachiman/telemetry.json` (`WACHIMAN_HOME`), never in a repository. `off`, `status` and
`reset` work anywhere and make no request. Exit codes: 0 done (`status` also when the choice file cannot be read, and says so); 1 `on`, `off` or `reset` found a choice file that cannot be read and changed nothing; 2 usage error or `on` refused; 130 `on` cancelled.

### `upgrade`

```
wachiman upgrade [--check] [--next] [--repo-only] [--to <version>] [--repo-dir <dir>]
```

A caller that follows the major tag (`uses: niway-dev/wachiman/.github/workflows/review.yml@v1`, the default) already
receives every stable 1.x release in CI, so `upgrade` leaves it alone and reports it as following. A caller that holds
an exact release (`@v1.26.0`) never gets a new release without a change you review. <!-- x-release-please-version -->
`upgrade` makes that change one command, in two steps.

1. **The CLI.** It reads the latest version with `npm view wachiman version wachimanDataCollection wachimanRelease --json` (one request), then installs it with the package manager
   that owns the global install: `bun add -g wachiman@latest` when the package sits under `~/.bun/install/global`,
   `npm install -g wachiman@latest` when it sits under npm's global prefix (`npm prefix -g`). A custom Bun home
   (`$BUN_INSTALL/install/global`) counts as bun. An install made with pnpm, yarn or volta is not driven: the command
   names the path and says to update it with that tool, then run `wachiman upgrade --repo-only`. On
   Windows the package manager is started through a shell so that `npm.cmd` and `bun.cmd` are found. The package manager runs with your terminal. A clone or a `wachiman-dev`
   build is never upgraded: the command says to `git pull` or run `scripts/dev-build.sh`. A CLI that is already on the
   latest version installs nothing. A CLI installed from a pre-release (`2.0.0-beta.4`) follows the `next` dist-tag instead:
   it reads `next` and `latest`, installs `wachiman@next` while `next` is the newer line, and graduates to `wachiman@latest`
   once the stable release is at least as new as `next` or is the stable release of the same `major.minor.patch` (`2.0.0`
   for `2.0.0-beta.4`), so `beta.4`, `beta.5` and `2.0.0` need only plain `wachiman upgrade`. When a release between the installed one and the new one adds data collection, the
   command prints a notice for it under `Data collection changes in this upgrade:` before it installs, and `--check` prints it
   too. It prints nothing when no release does, and today none does. Without `--to`, the notices come from the same request that reads the latest version, so if it fails the command stops with "could not read the latest version" and changes nothing. With `--to`, the command makes this one registry request too, to read the notices of the release you chose; if that lookup fails (the registry cannot be reached or answers with something unreadable), it prints one line on stderr saying so and carries on with the upgrade.
2. **The repository.** In the current git repository it rewrites the `@<tag>` of every such `uses:` line in
   `.github/workflows/*.yml` to the new version and prints the files it changed and the commands to commit them
   (`git add …`, `git commit -m "chore: pin Wachiman to vX.Y.Z"`). The rest of each file stays byte for byte the same,
   and nothing is committed. A caller on a major tag (`@v1`) is reported as following it and is not a problem; the output
   mentions it as something to edit only when the target is a newer major version. A pin that is a commit SHA or a branch
   is listed and left alone. An exact pre-release pin (`@v2.0.0-beta.N`) is compared like a release tag and moves to a
   newer pre-release or to the stable release (`v2.0.0-beta.2` < `v2.0.0-beta.10` < `v2.0.0`), and a pin newer than the
   target is never moved down. A caller on `@v1` is told to edit the line by hand to pin the exact pre-release tag, never
   to `@v2`: the floating `v2` tag does not exist until stable 2.0.0.

If step 1 is skipped (a clone, or an install this command does not drive), step 2 runs only when you pass `--to`;
otherwise it is skipped and the output says why. If step 1 fails, step 2 does not run, even with `--to`: the pins stay.
When a pin moves across a major version, the output asks you to read the release notes before committing.

- `--check` prints the installed and the latest version and changes nothing. On a pre-release install, or with `--next`,
  it also prints the `next` version, says when the stable release has replaced the pre-release you are on, and reads the
  data-collection notices of the channel it would install. For a newer release it also prints that release's headline,
  `Benchmarks`, `Blog post` and `Release` links when its `wachimanRelease` metadata has them, whatever its importance
  (the passive [update notice](#update-notice) shows only `notable` and `major` releases).
- `--next` follows the `next` dist-tag from a stable install: `bun add -g wachiman@next` or `npm install -g wachiman@next`.
  It works with `--check`, moves to the stable `latest` instead when that is at least as new as `next`, and cannot be
  combined with `--to` or `--repo-only`.
- `--repo-only` skips step 1 and pins the installed version (or `--to`); use it after upgrading the CLI another way, or
  when `wachiman doctor` reports the `workflow-pin` row as older than the CLI.
- `--to <version>` (`v1.2.3` or `v2.0.0-beta.5`) installs that release instead of the latest and pins it. It never downgrades the
  CLI: when the installed version is the same or newer, nothing is installed and only the pins move to the version
  you named (a pin newer than it is still never moved down). If the install fails, for example for a version that
  does not exist, the pins stay where they were and the exit code is 1; with `--repo-only --to` no install is
  attempted and the pins move.

A workflow file that cannot be read, or an unreadable `.github/workflows` directory, is listed on stderr and gives exit
code 1, because its pin was not checked. `--check` says so when the installed version is not a release version and
cannot be compared.

Exit codes: 0 done, nothing to do, or a clone that was not upgraded; 1 the package manager failed, a version could not
be read, or a workflow file could not be read or written; 2 a usage error.

After a successful CLI install, `upgrade` forgets the last update notice in `~/.wachiman/update-check.json`, so the new
version asks the registry afresh.

#### Update notice

After an interactive `local`, `doctor` or `status`, Wachiman prints one notice on stderr when a release the
maintainers marked `notable` or `major` is out (the headline and links below are illustrative):

```
│ Wachiman update available: v2.0.0-beta.4 → v2.0.0-beta.5 (next)
│ Cheaper reviews, 31% fewer tokens at the same recall
│
│   Benchmarks:  https://wachiman.dev/benchmarks
│   Blog post:   https://wachiman.dev/blog/beta-5
│   Release:     https://github.com/niway-dev/wachiman/releases/tag/v2.0.0-beta.5
│
│   Upgrade:     wachiman upgrade
│   Silence:     WACHIMAN_NO_UPDATE_CHECK=1 (or --no-update-check)
```

The bar is the brand color; with `TERM=dumb` it is `|` and the arrow `->`, and `NO_COLOR` removes the color. A release
with no headline or extra links prints the first line, `Release`, `Upgrade` and `Silence`. The notice is shown once
per release per 24 hours, and never auto-updates anything: `wachiman upgrade` is yours to run.

- **What it asks.** `GET https://registry.npmjs.org/wachiman/latest` and, on a pre-release install, `/wachiman/next`: the
  manifest of that dist-tag, read for its `version` and `wachimanRelease` fields. Nothing about you, the repository or
  the machine is sent. The answer is kept in `~/.wachiman/update-check.json` (mode `0600`) for 24 hours; a failed
  request is not retried for an hour. There is no background process: the request runs inside the command, is cut off
  at 1.5 seconds, and `doctor` and `status` wait at most 300 ms for it at exit, once a day. Errors are ignored.
- **When it is off.** Nothing is requested and nothing is printed with `--no-update-check`, `WACHIMAN_NO_UPDATE_CHECK`
  set to anything but empty, `0` or `false`, `DO_NOT_TRACK`, a non-empty `CI` or `GITHUB_ACTIONS`, output that is not a
  terminal (stdout or stderr piped), `--json` or `--format json`, a clone or a `wachiman-dev` build, and for every other
  command.
- **What marks a release.** A maintainer adds `wachimanRelease` to `package.json` for a notable release
  ([releasing](releasing.md#announcing-a-notable-release)). It counts only when its `version` is the release's own, its
  `importance` is `routine`, `notable` or `major`, and its links are `https` on `wachiman.dev` or under
  `github.com/niway-dev/wachiman/`; the headline is cut at 140 characters and stripped of control characters.
  Anything else is ignored and the release is `routine`, which `upgrade --check` shows and the notice does not.
- **Testing.** `WACHIMAN_UPDATE_CHECK_URL` replaces the registry address (an `https` URL, or `http` on `localhost`,
  `127.0.0.1` or `[::1]`; any other value makes no request).

### `lsp`

```
wachiman lsp status
wachiman lsp install
```

`status` prints where the context graph would find each language server and where it came from, `path` or
`managed`, and exits 0; it reads the `PATH` and `<WACHIMAN_HOME>/tools/lsp` and makes no request.

`install` runs `bun add --exact --ignore-scripts` for `typescript-language-server@4.3.3` and `typescript@5.8.3` into
`<WACHIMAN_HOME>/tools/lsp` (default `~/.wachiman/tools/lsp`), a directory outside every repository, and prints what it
does. No package runs a lifecycle script. A second run with the pinned versions already there spawns nothing. It exits 1
and prints the reason when the install fails, 2 when `WACHIMAN_HOME` is not an absolute path. The only request is to the
npm registry. A review never installs a server; with `WACHIMAN_CONTEXT_LSP` `on` or `auto` (local only) the graph uses
the one on the `PATH`, else this one. `gopls` is never installed: put it on the `PATH` yourself. In Actions, the
`context_lsp: "on"` workflow input runs the same install before the review.
Neither subcommand reads a repository, so both run from any directory and take no repository argument.

### `skills`

```
wachiman skills install [--dir <path>]… [--json]
wachiman skills uninstall [--dir <path>]…
```

`install` copies `skills/wachiman-review`, `skills/wachiman-loop`, `skills/wachiman-audit` and `skills/wachiman-eval` (copies, not symlinks) into
`~/.agents/skills` and into the `skills` folder of every Claude Code configuration directory that
exists: `~/.claude`, each `~/.claude-*` directory and `$CLAUDE_CONFIG_DIR`. `--dir <path>` adds a
skills directory of your own and may repeat. It makes no model call and no request.

`--json` belongs to `install`: it prints `wachiman.skills/1` on stdout, one entry per copy, with
action `installed`, `preserved` or `failed`. `uninstall --json` is a usage error (exit 2).

Each copy gets a `.wachiman-skill.json` marker (`wachiman.skill-install/1`: the version, the time
and the SHA-256 of every installed file). The marker is how Wachiman tells its copies from yours:

- A copy whose marker is intact and whose files are unmodified is replaced by the new version.
- A copy without a marker (your own skill of that name, a symlink such as the one
  `scripts/install-local.sh` makes for contributors, or a plain file), and a marked copy with a file
  you edited, are left exactly as they are, and each one is warned about on stderr. A symlink is
  never followed.
- Any target under the Wachiman home (`~/.wachiman`, or `WACHIMAN_HOME`), as written or through a
  symlink, is refused with exit 2 before anything is written. That includes a `CLAUDE_CONFIG_DIR`
  that points at a managed profile.

`uninstall` removes only the files that the marker lists and whose content still matches. An edited
file, a file you added and anything that is not a marked copy stay, with a warning; empty folders it
leaves behind are removed. Each removed copy is printed as `removed <path>` on stdout; warnings
always go to stderr.

Exit codes: 0 done (copies left in place are warnings, not failures), 1 a copy could not be written
or removed, 2 usage error or a refused target.

### `pr-template`

```
wachiman pr-template show    [--from <json>]
wachiman pr-template install [--from <json>] [--force] [--commit]
wachiman pr-template status  [--json]
wachiman pr-template check   [<file>] [--pr <n>] [--repo <owner/name>] [--title <t>] [--head <sha>] [--base <ref>] [--allow-breaking]
wachiman pr-template format  [<file>] [--write]
wachiman pr-template risk    [--base <ref>]
wachiman pr-template strip   <file>
```

Generates `.github/pull_request_template.md` from a section catalog and an optional
`.github/pr-template.json`, then checks and reorders pull request descriptions against it. No model
call, and no GitHub request except `check --pr`, which uses `gh`. `--repo-dir <dir>` points every
subcommand at another clone. `install` writes files only and never pushes; `--commit` makes one
commit of the files it wrote. `wachiman init --pr-template` runs the same install. Exit codes: 0
done or passing, 1 a finding (`check`) or a state that is not `current` (`status`), 2 a usage or
configuration error. The whole guide, with the states, the findings and the risk rules, is
[pr-template.md](pr-template.md).

### `memory`

```
wachiman memory check [--repo-dir <dir>]
wachiman memory archive <id> [--repo-dir <dir>]
wachiman memory report [--since <date>] [--format terminal|json] [--repo-dir <dir>]
wachiman memory candidates [--format terminal|json] [--repo-dir <dir>]
wachiman memory add --kind convention|exception|invariant --scope <glob> --rule <text> --why <text> [options]
wachiman memory show <id> [--repo-dir <dir>]
wachiman memory propose <id> [--personal | --team] [--repo-dir <dir>]
wachiman memory propose --from-personal [<id>...] [--repo-dir <dir>]
wachiman memory remember <pr> [--repo-dir <dir>]
wachiman memory seed [--at <commit>] [--limit-prs <n>] [--force] [--format terminal|json] [--output <file>] [--profile <name>] [--repo-dir <dir>]
wachiman memory seed --accept <id>... [--repo-dir <dir>]
wachiman memory seed --invariants [--at <commit>] [--output <file>] [--format terminal|json] [--profile <name>] [--repo-dir <dir>]
wachiman memory seed --write-remote <file> [--repo-dir <dir>]
```

Repository memory is a set of Markdown files in `.wachiman/memory/` at the repository root
([repository memory](features/repository-memory.md),
[the design](features/repository-memory.md)). The folder name is fixed.

- `index.md` is always loaded. It holds repository-wide entries and a table that maps a path glob to
  an area file, one row per file: ``| `apps/desktop/**` | `apps-desktop.md` |``.
- An area file is loaded only when its glob, in that table, matches a path the review reads. A file
  the table does not list is never loaded.
- `archive.md` is never loaded.

An entry is a heading `### <id> <title>` followed by fields:

```markdown
### 4c1e9a2 ADR wording edits do not need a status or date bump

- kind: exception
- scope: docs/adr/**
- rule: Only a change to the Decision section requires updating the status line.
- why: ADRs version themselves when a decision changes, not on every wording edit.
- holds while: docs/adr/README.md
- evidence:
  - 2026-11-18 operator instruction, pull request 709
- added: 2026-11-18
```

`kind` is `convention`, `exception` or `invariant` (`memory add` can store any of the three as a candidate; an invariant also comes from `memory seed --invariants`); `scope` is a glob (or several, separated by commas); `holds while`
is optional: a comma-separated list of path globs. When the diff touches one of them, the entry is flagged as possibly out of date and mutes nothing in that review. The `id` is the first seven hex characters of a SHA-256 digest of the kind, scope, rule,
why and `holds while` text with whitespace collapsed. Evidence and the date are not part of it, so adding
evidence keeps the id. `check` reports an entry whose heading id is not its digest. The example's id is illustrative.

**What a review does with memory.** Memory is read from the base commit only: the
merge-base for `local`, the pull request's base commit in Actions, so an entry added or changed by the
change under review has no effect on it. The review loads `index.md` and the area files its changed
files select, within `memory.max_loaded_lines` (most specific glob first; files that do not fit are
left out), and records it: the JSON result (format /2; the /1 result has no such field) carries a `memory` object with the revision (the base commit),
the files loaded, the files left out, whether the memory was over budget and `conventions` (how many
conventions were loaded and how many were in scope). When it was over budget, the summary says so and
names what was left out. A convention reaches the prompt only when one of its scope globs matches a file
the run reviews, whether it came from `index.md`, an area file or personal memory; loaded conventions
that no reviewed file reaches are not shown to the model, and the summary says "n of m conventions in
scope" when n is less than m. A loaded convention still counts toward `memory.max_loaded_lines`. A review in GitHub Actions of a repository without `.wachiman/memory/` is reviewed exactly as
before, with no extra field, no extra text and no extra call. A laptop review of such a repository is
the same unless you have [personal memory](#memory) for it, which that review then loads. The settings are in
[configuration.md](configuration.md#the-settings-file-wachimanyml).

- **Conventions** go into the review prompt, in a section labelled "Learned conventions" that follows the
  hand-written instruction files. When a hand-written file disagrees with a convention, the hand-written
  file wins, and the model is asked to say in its summary which entry it set aside.
- **Invariants** (`kind: invariant`) are rules of correctness whose violation is a bug, such as "the
  retry loop must stop at the attempt cap". Like a convention, an invariant reaches the prompt only
  when one of its scope globs matches a file the run reviews, and it goes into both `patrol` and the
  K9 unit, in a section headed `## Repository invariants (violations are bugs, severity "fix" or
  higher)` that follows the hand-written instruction files. The section is never written when no
  invariant is in scope, so a repository without invariants gets byte-identical prompts. An invariant
  never mutes a finding and never lowers a severity: the matching call sees only exceptions. When a
  hand-written file disagrees with an invariant, the hand-written file wins. An invariant needs a
  `holds while` line: the files its rule depends on.
- **Exceptions** never go into a prompt that looks for findings. The whole diff is reviewed without
  them. Afterwards, one small model call (the *matching call*) compares the candidate findings with the
  exceptions whose `scope` covers a finding's path. It is made only when there is at least one such
  exception and at least one finding of severity Consider or Info whose topic is not security; otherwise no call is made. It runs
  after verification, so it sees each finding's final severity, and it counts as a call of the review
  (its cost is in the totals). Its money is reserved out of the budget before the batches run, whenever an exception can apply: `$0.25`, or a quarter of the budget left after the verifier's reserve when that is less, so a small budget shrinks the reserve. The call's own cap is `$0.25`, or the budget still unspent when it starts when that is less; below the minimum batch budget it is not made, and every finding is posted with a notice that matching did not run.
- **The floor is in the engine, not in the prompt.** Only a Consider or Info finding can be muted. A
  Blocker or Fix finding, and a finding of any severity with the security topic, are never offered to the
  matching call, and if its answer names one anyway the engine posts the finding with a note naming the
  exception that tried to mute it. An answer that names a finding or an entry the engine did not offer, or
  an entry whose `scope` does not cover the finding's path, is ignored. An exception cannot change which
  files a review reads.
- **A muted finding is listed, never silent.** It is not posted as a comment. The summary lists it under
  "Muted by memory" with its title, its location and the id of the entry; the section is absent when
  nothing was muted. The JSON result carries the same list in `muted` (result format 2 only).
- **Fails open.** When the matching call fails, stops or answers something that cannot be read, nothing
  is muted and the summary says that matching did not run.
- **`holds while`.** When any loaded entry, convention, exception or invariant, has a `holds while` line and the
  diff touches one of those paths, the summary names the entry (id and title) and says it may be out of
  date, once per entry, whether or not the entry's own scope reaches the diff. An exception in that state
  also mutes nothing in this review. The line is absent when no entry applies, and a repository without
  memory sees no change. Wachiman only says so; it never edits the entry.

The `holds while` notice is the only hygiene notice a review prints; the suggestions of `memory check` are separate (see below).

`memory check` reads the folder from the working tree and prints each problem as
`<path>:<line>: <message>`: a malformed entry, an entry id that is not its digest, an entry scope (not checked in
`archive.md`, which no review loads) or an index glob that matches no file of the repository, an index row that names a missing file, an area file
the index does not list, a missing `index.md`, an `index.md` over `memory.max_index_lines`, and an area
file that cannot fit beside the index within `memory.max_loaded_lines`. For an `invariant` entry it also reports a missing `holds while` line and a `holds while` path that matches no file of the repository. No model is called and nothing
is written. Exit codes: 0 clean, or no memory folder; 1 problems found; 2 a usage error or an invalid
`.wachiman.yml`.

**Named symbols (tree-sitter).** After the result, `memory check` looks at every backticked identifier, dotted path
or call in an entry's `rule` and `why` (such as `` `flushStore` ``, `` `Store.write` `` or `` `close()` ``; a file name, a glob, a command or a
plain lowercase word is not a symbol) and asks the [syntax index](features/context-graph.md#decisions) of the working tree
whether the code defines or uses it. A symbol no parsed file defines or uses prints a `warning:` line (`missing`); one that
files in two or more places define, where the entry's scope does not pick one, prints a `warning:` line (`ambiguous`); and a symbol
whose scope holds no file in a language the index parses (Python, for example) is counted in one `note:` line (`unsupported`) and is not checked.
A found symbol prints nothing, and never makes an entry valid: it says only that the name exists. When the file that defines a found
symbol is in neither the entry's scope nor its `holds while`, a `suggestion:` line names it. These lines never change the exit code,
and no model is called. The check reads the files on disk, tracked or not.

**Hygiene suggestions (layer 6).** After the problems, `memory check` prints suggestions on standard
output, one `suggestion:` line each, then a line saying nothing was changed. Suggestions are never
problems: they do not change the exit code, and Wachiman never applies one. No model is called.

- *Likely duplicates.* Two entries of the same kind (both conventions or both exceptions) in the live
  files, not `archive.md`, whose scopes overlap and whose `rule` text is near-identical. Overlap is
  judged from the literal part of each glob before its first wildcard: one prefix contains the other
  (`src/**` and `src/api/*.ts` overlap, `src/**` and `docs/**` do not), so it can say two scopes
  overlap when no real path matches both. Near-identical means the lowercase word sets of the two
  rules share at least 80% of their combined words (size of the intersection over the size of the
  union). The threshold is fixed, not a setting.
- *Contradictions are not detected.* Telling that two rules disagree needs a model, and `check` calls
  none. Only duplicates are found deterministically.
- *Archive suggestions.* An entry whose last use is more than `memory.archive_after_days` (default 90)
  days before today. An entry with no recorded use is measured from its `added` date, or from the day the
  record began if that is later (the record keeps the date of its first recording), and reported as "no use
  recorded on this laptop", which is all the record can say (a use in a pull request review is not in it). When the
  record itself is missing or cannot be read, the use of every entry is unknown: `check` makes no archive
  suggestion and, if some entry is older than the limit by its `added` date, prints one `note:` line saying so
  and why (no record yet, or what made it unreadable); it never calls such an entry unused. An unreadable record
  is left as it is. A use is recorded
  when a laptop review (`wachiman local`) runs with history on (`--history`, [local history](features/history.md)), loads memory and an entry was used: a convention whose scope
  matches a file of the diff (it was in the prompt for that diff), or an exception that muted a finding.
  A review that loads memory with history on creates the record even when no entry was used, so "nothing used"
  is known and "no record" is not mistaken for it.
  The record is entry id and date, per repository, in `<home>/history/<repository
  key>/memory-use.json`, written with mode 0600. It exists only on the laptop. **With history off, or in GitHub Actions
  where nothing persists between runs, no use is recorded; archive suggestions need history on, and `check` makes none
  when `GITHUB_ACTIONS` is `true`;** an entry used only in pull request reviews looks unused to
  the laptop. Forgetting the history (`wachiman history --forget`) forgets the record, and every entry
  is then unknown until the next laptop review with history on records one.

`memory archive <id>` moves the entry's own lines (its heading, fields and their continuations), unchanged, from its file to `.wachiman/memory/archive.md`
(created when absent), which no review loads. It runs only when you ask. It changes the working tree
only: nothing is committed, pushed or put in the memory pull request, because the propose write path
builds a commit on `wachiman/memory` around a new entry and has no step for "apply this change to
that branch". Commit the change yourself. An unknown id, or one already in `archive.md`, changes
nothing and exits 1.

**Capturing memory on the laptop (layer 3).** No model is called by any of these commands. The
developer's coding agent drafts an entry from the code and the owner's intent, hands it over with
`memory add`, shows the owner the exact text with `memory show <id>`, and runs `memory propose <id>`
only after the owner approves it.

- `memory add` stores a *candidate* under the Wachiman home (`<home>/memory-candidates/<repository
  key>/`, keyed like the local history) with its first piece of evidence. The fields come from flags or
  from `--file <json>` (`kind`, `scope`, `rule`, `why`, `holdsWhile`, `title`; a field that is not a
  string is refused, flags override the file). Besides the four required flags `--kind`, `--scope`,
  `--rule` and `--why`, `--holds-while <paths>` names the paths a fact the reason depends on lives in
  (for an exception), `--title <text>` sets a short heading (default: the start of the rule) and
  `--branch <name>` names the branch an instruction came from (default: the current branch). The id is the digest of
  kind, scope, rule, why and `holds while`, so adding the same entry again only adds evidence. There
  are four sources. `--source instruction` (the default) is an explicit instruction with a reason, from
  the current branch or `--pr <n>`; it is proposable with one piece of evidence. `--source judged` and
  `--source fixed` need `--finding <id>`: the evidence is checked against the local loop history (a
  `wrong` verdict with a reason, or the loop's `probably-fixed` mark) and its reference is the loop's
  branch or `--pr`. `--source seed` is evidence a seed draft cites, named item by item with
  `--seed-file <path>` (a repository path at the seed commit) and `--seed-pr <n>=<kind>` (`kind` is
  `fixed`, `rejected`, `instruction` or `operator-instruction`), both repeatable; it refuses `--finding`,
  `--pr` and `--branch`, and is not checked against a commit or GitHub when added (the checks are
  `memory seed`'s). A fix supports only a convention, never an exception, whatever the source.
  Reactions and silence are not a source. `--agent` records that an agent wrote the reply.
- `memory candidates` lists them and says which can be proposed, which were proposed, and which were
  written to your personal memory (`personal <date>`, still proposable to the team): a candidate found by the tool needs
  `memory.min_evidence` pieces of evidence (default 2) from different pull requests or branches;
  `--format json` prints `wachiman.memory-candidates/1`. `wachiman loop --format json` adds a
  `memoryCandidates` list (`id`, `title`) when a proposable candidate that has not been proposed yet
  cites a finding of the loop or its scope matches a file of one (a candidate already proposed is left
  out); with none, the output has no such key.
- `memory show <id>` prints the entry as it will be written, evidence and `added` date included. The
  text is printed as it is stored, so it is the text `propose` commits: a control character, a
  zero-width or direction-changing character in any field, or an id that is not the digest of the
  fields, is refused by `add`, `show` and `propose`, because a terminal could display it differently
  from what is committed. A value that starts with `--` is written `--rule=--strict`.
- `memory propose <id>` (with `--team`, or when the team already has `.wachiman/memory/`, and see "Personal memory" below for `--personal`) fetches `origin`, builds one commit in a temporary worktree on the head of
  `origin/wachiman/memory` (the default branch when that branch does not exist or was already merged),
  appends the shown text to the area file that `index.md` maps the entry's whole scope to (the most
  specific row, the first on a tie, among the rows a review would load; a row covers a scope glob when the
  globs are equal or the row ends in `/**` and its folder starts the glob), or to `.wachiman/memory/index.md`
  (created when absent) when no row does, pushes without force, and
  opens the draft pull request `chore(wachiman): memory` unless one is open. Your branch, index and
  uncommitted changes are not touched, and only files under `.wachiman/memory/` can be written. A
  colleague who pushed first is handled by fetching and applying the same entry on the new head (up to
  five attempts in all). An entry whose id is already on the branch is not written twice: your evidence lines
  are added to it. If the pull request for the branch was closed without merging, it says so and writes
  nothing until a person reopens it or deletes the branch; when the pull request was squash-merged but `wachiman/memory` still holds commits the default branch lacks, it refuses too, and the branch on origin has to be deleted. Before committing it runs the same checks
  as `memory check` on the resulting files and refuses an entry that would add a problem (for example
  a scope that matches no file). **It runs none of your git hooks for the worktree, the commit or the push** (`pre-commit`,
  `commit-msg`, `pre-push`, `post-checkout`): `core.hooksPath` points at an empty folder for those
  calls. The `ls-remote` and `fetch` it runs in your own checkout are ordinary git calls, so a hook
  such as `reference-transaction` can still run there. The commit touches only `.wachiman/memory/`, the temporary worktree has none of your
  installed tooling, and a hook that rewrites files would break "written as shown". Policy the
  repository enforces on the server (branch protection, required checks on the pull request) still
  applies; a policy that needs a local hook to pass cannot be met by this command, so propose through
  your own checkout instead. It uses your git credentials and `gh`, and prints `recorded` only after
  the push succeeded. Running it again for an entry already on the branch writes nothing but still
  opens the draft pull request when none is open. Exit 1 when it refused or failed, and also after
  `recorded` when only the draft pull request could not be opened (the entry is on the branch; open
  the pull request by hand or run the command again).

**Seeding memory (layer 2).** `memory seed` drafts first entries for a repository that has few
([repository memory](features/repository-memory.md),
[the design](features/repository-memory.md)). It is two steps, and nothing takes effect
before the second.

1. `wachiman memory seed` reads, then makes one model call on your signed-in Claude Code (the
   account and profile selection of `wachiman local`; `--profile <name>` picks one), checks every
   draft in code and stores up to 10 valid ones on this machine, each shown in full with its id.
   Rejected drafts are listed with their reasons. Your personal memory is not touched.
2. `wachiman memory seed --accept <id>...` writes each draft you name into your personal memory,
   with its seed evidence. There is no accept-all: `all` is refused, so each entry's exact text is a
   choice.

*The gate.* Without `--force`, the seed stops with exit 0 when 5 or more entries are already loaded
(`index.md`, every area file its table names, and your personal memory, with no changed-path
filter), and says so before any model call or GitHub read. `--force` drafts anyway, and a draft that
repeats a loaded entry is rejected.

*What it reads.* Files come from git's object store at one commit, never the working tree: `docs/adr/**`,
`biome.json*`, `.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `tsconfig*.json`, `CODEOWNERS`,
`.github/CODEOWNERS` and `CONTRIBUTING.md`, each cut at 16 KB and all together at 160 KB. The commit is
`--at <commit>`, or the default branch head as `wachiman local` finds its base (`origin/HEAD`, else
`main`). Through `gh` it reads the merged pull requests of the repository `origin` names: a
github.com remote is used as it is, and a remote on an SSH host alias (such as `git@work:acme/widgets.git`)
is confirmed with `gh repo view`, which resolves the host `gh` is signed in to, and that repository must hold your clone's first
commit; when `gh` cannot
confirm it the command stops with a usage error that names the host (a GitHub Enterprise host that
`gh` is not signed in to is therefore not read). The pull requests it reads are those merged before that commit's date (at most `--limit-prs`, default 100, taken in GitHub's search order, newest created first, so a pull request
opened long before it merged can fall outside the window; `--at` therefore also bounds the history) and their review threads. A thread whose comments are all from bot accounts is
dropped, and a thread that a bot opened is kept only when a non-bot account replied. A thread is
"fixed" when GitHub marks its cited lines as changed by a later commit of the pull request. The model
works in a read-only copy of the commit, so it can check a rule against the code. The reads from
`gh` share a budget of 10 minutes; when it runs out, the output names the pull request it stopped at and
the older ones go without threads. The threads file the model reads is cut at 400 KB: the newest pull
requests are kept, the oldest threads are left out, and the output says how many.

*Evidence.* Each draft cites files at the commit or merged pull requests from the window. A
pull request cited as evidence must have a review thread left after the bot filter. A
`fixed` item needs a fixed thread in that pull request. An `operator-instruction` item needs a comment
by the login `gh` is signed in as (`gh api user`) in that pull request; otherwise it counts as a plain
`instruction`, which, like a fixed or rejected finding, needs `memory.min_evidence` different pull
requests. A file is enough alone. The hygiene rules (one rule of at most 240 characters; no pull
request number, commit hash, date, version or line reference in the rule, the why, the title or holds-while; no path
exclusions; at most 10 drafts) are checked in code. An exception with a `fixed` item is refused: a fix
supports only a convention.

*Output.* `--format json` prints the object `wachiman.memory-seed/1` (`base`, `loaded`, `drafts`,
`rejected`, `overCap`, `malformed`, `notes`, and `earlierDrafts` (`count`, `at`, `outcome`: `replaced` or
`kept`) when an earlier run left unaccepted drafts; with the gate, `gated` (`message`, `loaded`) and no drafts), and `--output
<file>` writes the result to that file instead of printing it. Exit 0 on a result (including no
valid draft and the gate), 1 when the call failed or its output was not a list of drafts (nothing is
stored, and an earlier set of drafts stays), 2 on a usage error (including a drafts file that cannot be read: the run stops before any model call and leaves it as it is). If `--output` cannot be written, the result is printed instead and the exit is 1. The drafts are kept in
`~/.wachiman/memory-seed/<repository key>.json`. A run with valid drafts replaces the earlier
unaccepted ones and says so; a run with none keeps them and says when they were made. The drafting options take
`--name value` or `--name=value`; `--accept` takes its ids as separate arguments. The drafting call is recorded in the [usage log](usage-log.md) as a `seed`
run; Ctrl-C stops it, removes its temporary copies, stores nothing and exits 130.

**Seeding invariants.** `wachiman memory seed --invariants --at <commit>` drafts `invariant` entries from the
bug fixes in a repository's history ([repository memory](features/repository-memory.md)).
It is a separate run from the convention seed: it reads no pull request and never calls `gh`, has no gate,
and writes nothing to the repository or to your personal memory. `--at` is optional (the default is the base commit, as for the convention seed), and the run is
bounded by the commit: it lists `git log <commit> --no-merges` fix commits (the message matches `^fix`, `revert`, `bug`,
`race`, `leak` or `crash`, the newest 80), so a commit made after `<commit>` is never
read, and a model cannot learn from the future of the code it is judged against. It keeps focused fixes
only: 1 to 5 files, at most 120 changed lines, and at least one production file (no tests, docs, lockfiles or
generated files). One model call, read-only in a copy of the commit, drafts up to 15 entries, each with a scope, a rule,
a reason, a `holds while` line and `evidence: commit <sha>`. Every draft is then checked in code against the tree
at `<commit>`: the scope and `holds while` globs must match files there; the evidence must be a fix commit the
model was shown, and must be reachable from `<commit>`; the rule must name a concrete symbol (a backticked identifier, or a bare
word with an underscore, a case change or a call parenthesis) that appears in the files it scopes or in its `holds while` files, so a vague rule such as "handle errors
properly" is rejected; and a draft that repeats an entry already committed at `<commit>` is rejected. Rejected drafts are listed
with their reasons. `--format json` prints the object `wachiman.memory-invariants/1`; `--output <file>` writes the
Markdown memory file (the JSON with `--format json`) for you to review, edit and commit as an area file such as
`.wachiman/memory/invariants.md`, with the `index.md` row printed beside it. `--limit-prs`, `--force` and
`--write-remote` do not apply. Exit 0 on a result, 1 when the call failed or its answer was not a list, 2 on a usage error.
The rule and the reason never carry a pull request number, a commit hash, a date, a version pin or a line number: the
same check as the convention seed refuses a draft that does, and the commit stays in the evidence line. In `memory add`
and the candidate store, an invariant is a third `kind`, and a `fix-commit` seed evidence line (`seed from a fix commit, commit <hash>`)
is enough alone for an invariant and counts for no other kind.

**Tree-sitter assists of the seed.** When the working tree is the tree of the commit the seed reads (that is, `--at`
names the checked-out commit, or is left out and the default branch is checked out), both seed runs add two things from the
syntax index. They never write anything and never change a draft.

- *Scope counterexamples.* Under each draft, the files outside its `scope` (at most five, definitions first, test
  files left out) that define or use a symbol the draft names, so the person approving can see a scope that is too narrow.
  The scope itself is never changed. In `--format json` they are `assist.scopeCounterexamples`, by entry id.
- *Area table.* When the repository has no `.wachiman/memory/index.md`, a starter table of area globs, from the workspace
  packages the index read and the Go packages (grouped under `cmd`, `internal`, `pkg` and similar), or from the
  directory structure when no file is in a language the index parses. Only areas with at least three source files are listed (at most 12).
  The table is `assist.areaTable` in JSON; the area files themselves are for you to write.

When `--at` is a commit that is not checked out, the index would read the wrong code, so the seed prints one `note:` line and
lists nothing. Check the commit out to get the assists.

**Seeding memory in Actions.** The reusable workflow `wachiman-memory-seed.yml` runs the seed for a repository
and opens one draft pull request, so no one needs a laptop with a signed-in Claude Code. Its only trigger is
`workflow_call`; your caller starts it by hand with `workflow_dispatch`, and the `operator` input is required.
Both jobs run only when the person who dispatched is that `operator` login (compared without regard to case), and
that dispatch is the request [repository memory](features/repository-memory.md) requires before Wachiman writes a memory branch to a repository that has none.

```yaml
name: Wachiman memory seed
on:
  workflow_dispatch:
jobs:
  seed:
    # The reusable workflow sets each job's own permissions; the caller grants the most they may hold.
    permissions:
      contents: write
      pull-requests: write
    uses: niway-dev/wachiman/.github/workflows/wachiman-memory-seed.yml@v1
    with:
      operator: your-github-login
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      # Or, to draft on a Claude subscription, pass the token from `claude setup-token` instead:
      # CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Optional `with:` inputs are `bun_version`, `claude_code_version` and `claude_code_sha256`; the last two pin the
`claude` binary the `draft` job installs, exactly as in the review workflow. Use the same `@` ref as your review caller. It has two jobs. `draft` holds `contents: read` and
`pull-requests: read` and the model key: it runs `memory seed --force --format json --output drafts.json`
(one model call, as above, on the credential in the job instead of a signed-in `claude`; `WACHIMAN_OPERATOR`
is the operator input, because a job token cannot answer the `gh api user` the local seed uses), checks each draft in code and uploads `drafts.json` as an artifact kept for one day. `write`
holds `contents: write` and `pull-requests: write`, has no model key and makes no model call: it runs
`memory seed --write-remote drafts.json`.

`--write-remote <file>` takes no other option. It does not trust the file: it rebuilds each draft from its text and
evidence items, runs the hygiene check again against the memory at the file's base commit, reads each evidence
claim again, taking the base commit's sha from the file but its date from git, since that date bounds the pull requests that count (a file must exist at the base commit; a pull request must be merged before it; a `fixed` item needs a
fixed thread in that pull request; an `operator-instruction` needs a comment by the configured operator, or it counts
as a plain `instruction`), and drops what fails, printing the reason. It writes the rest through the path of
`memory propose`: one commit per entry on `wachiman/memory` and one draft pull request, whose body says the
entries are seed drafts awaiting review and lists each entry's evidence. When that branch has an open pull
request, the commits are added to it. It refuses, writes nothing and exits 1 when the branch's latest pull request was
closed without merging, or was merged while the branch still holds commits the default branch lacks; reopen that pull
request or delete the branch, then dispatch again. With no valid draft it opens no pull request, prints that, and
exits 0. Nothing takes effect until a person merges the pull request; each entry is its own commit, so drop an
unwanted one first. The token opens the pull request only when the repository setting "Allow GitHub Actions to
create and approve pull requests" is on (Settings, Actions, General). When it is off, the entries are still pushed to
`wachiman/memory`, the command exits 1 and its message names the setting; turn it on and dispatch again, or open
the pull request from the branch by hand. The drafting job sends repository files and review comments to your model
provider (see [on-your-machine.md](on-your-machine.md)).

**Measuring what memory does (layer 7).** `memory report` prints what the local history says,
without calling a model. It writes nothing, except that a run file in the history that cannot be read is set aside under a new name (with a warning), as in every command that reads the history:

```
wachiman memory report [--since <date>] [--format terminal|json] [--repo-dir <dir>]
```

The default is one row per month (UTC) and a total row. `--since 2026-11-01` keeps the runs saved on
or after that day. With no history in the window it prints `No review history ...` and exits 0; a
`--format json` run then prints the document below with `"empty": true` and no periods.

- **Comments by outcome.** A comment is a finding a run posted, counted once, in the month of the
  run that first saw it, by its outcome today: `wrong`, `intentional` or `not important` when you
  judged it (`wachiman history --verdict`); else `fixed` when the loop settled it as probably fixed
  (the cited code changed and the finding did not come back); else `unjudged`. A `correct` or
  `partial` verdict without a fix stays `unjudged`. A verdict wins over the loop's own settling.
- **Muted by memory.** The findings an exception muted in the period's runs, and, in the total row,
  how many each entry id muted.
- **Memory size.** The files, entries and lines of `.wachiman/memory/` in the working tree now (not
  per month), and, per month, the lines the month's last review loaded (`-` when none of its runs
  recorded memory).
- **Entries never used.** Read from the laptop's record of when each entry was last used (the
  `memory-use.json` file in the history folder that `memory check` also reads, so the two never
  disagree): an entry is used when that record has a last-use date for it, on or after `--since` when
  given, and not before the entry's `added` date. When there is no record, or it cannot be read,
  nothing is known about use: the text says so and the JSON has `"neverUsed": null` with
  `"neverUsedReason": "no-use-recorded"`, instead of listing every entry. A record that exists and
  has no dates (history was on, nothing was used) is a real answer: every entry is listed. An entry
  that is used often and wrong is not caught by this; the `holds while` notice is
  for that.

- **Personal memory.** The entries of your [personal memory](#memory) for this repository are listed
  apart (`personal` in the JSON) and are never counted in the size or the never-used list above,
  which describe only the repository's `.wachiman/memory/`. They are listed even when there is no
  review history yet.

`--format json` prints `wachiman.memory-report/1`:

```json
{
  "format": "wachiman.memory-report/1",
  "since": null,
  "empty": false,
  "periods": [
    {
      "period": "2026-11",
      "comments": 4,
      "outcomes": { "fixed": 1, "wrong": 1, "intentional": 0, "notImportant": 1, "unjudged": 1 },
      "muted": { "count": 3, "byEntry": { "4c1e9a2": 2, "0f3a9b1": 1 } },
      "memoryLoadedLines": 40
    }
  ],
  "total": { "period": "total", "comments": 4, "outcomes": { "...": 0 }, "muted": { "count": 3, "byEntry": {} }, "memoryLoadedLines": 40 },
  "memory": { "present": true, "files": 3, "entries": 4, "lines": 62 },
  "personal": [{ "id": "9d2b7c4", "title": "...", "kind": "convention", "scope": "src/**" }],
  "neverUsed": [{ "id": "4c1e9a2", "title": "...", "kind": "exception", "scope": "docs/**", "file": "index.md" }],
  "neverUsedReason": null,
  "useRecordedSince": "2026-10-20"
}
```

The figures are illustrative. `since` is a string or `null`; `memoryLoadedLines` is a number or `null`; `neverUsed` is a list or `null`, and `neverUsedReason` is `"no-use-recorded"` exactly when it is `null`; `useRecordedSince` is the day this laptop began recording use, or `null`, and "never used" counts only from then;
`periods` is oldest first. Keys are only added in a new format version.

**Where outcomes are recorded.** On the laptop, `wachiman local --history` keeps every run, and
`wachiman history --verdict` keeps your judgement of each finding, under `~/.wachiman/history`; the
report reads both. Unrun, unjudged or pruned history (`WACHIMAN_HISTORY_DAYS`, 30 by default) simply
is not counted. In Actions nothing persists between runs, and Wachiman has no hosted store for it, so
the report cannot be built there. What a single Actions run can tell: the result it produced (`memory`
and `muted` in its JSON result), and, for threads it followed up, whether the code looks `addressed`
or the finding is `still_open`. What it cannot record: that a finding was fixed after the run, or
that you judged it wrong, intentional or not important, unless you reply in the thread, and nothing
adds a reply's classification across runs. To measure a repository that is reviewed in Actions, run
the [replay](memory-replay.md) on the laptop.

#### Capturing memory in Actions (layer 5)

Set the workflow input `memory_proposals: true`
([configuration.md](configuration.md#inputs)) and a reply Wachiman writes in a thread can propose an
entry. It does so only when the operator's latest reply in that thread is an instruction with a reason;
a collaborator's reply, a question, or "Fixed in" never leads to one. The model drafts only the fields
(kind, scope, rule, why and, for a fact about the code, `holds while`). The engine builds the entry,
gives it its id (the digest of those fields) and shows it in the reply, in a block between two hidden
markers that no model text can write:

```text
**Proposed memory entry** `4c1e9a2`. Nothing is recorded yet. This is the exact text that would be written:
(the entry, as `memory show` prints it, with the evidence line "operator instruction, pull request 709")
To record exactly this text, the operator replies `/wachiman remember 4c1e9a2` in this thread. ...
```

The proposing reply is an ordinary thread reply, so it counts toward the two replies Wachiman writes in
a thread ([thread replies](features/thread-replies.md)). A reply that is only `/wachiman remember
<id>` is not a question: the thread run does not answer it and `/wachiman` on-demand runs ignore it, so it
costs no model call. That holds only with `memory_proposals` on: with it off no job handles the command,
so `/wachiman remember <id>` is an ordinary comment, answered like any other question. The proposal is shown only by the thread-only run (an operator reply on a head that
was already reviewed); a push review that answers threads does not propose.

**Approving it: `memory remember <pr>`.** The operator's reply `/wachiman remember <id>` in that thread
starts a separate workflow, `wachiman-memory.yml`, with one job. It is the only Wachiman job that writes
to your repository, and it is a workflow of its own because a called workflow cannot hold a permission its
caller did not grant: a `contents: write` job inside `review.yml` would stop every caller that grants only
`contents: read`. The review workflow keeps `contents: read` and `pull-requests: write`. The write job
holds `contents: write` and `pull-requests: write`, passes no model key and calls no model. It does this,
in order:

1. It starts only for a reply by the `operator` login that begins with the command word and says
   `remember`, on a pull request whose head is in this repository. A comment from anyone else starts a
   skipped job, and the engine checks the login again: it writes nothing and posts nothing.
2. It reads the thread from GitHub and takes the proposal from Wachiman's own signed replies in that
   thread. Text a person wrote, in any thread, is never a proposal.
3. It checks that the shown text is exactly one entry whose id is the digest of its fields, that the id is
   the one the operator approved, and that writing it gives the shown text back byte for byte. If not,
   it writes nothing and says why in the thread.
4. It writes the text with the same path as `memory propose`: one commit on `wachiman/memory` that
   touches only `.wachiman/memory/`, and the draft pull request `chore(wachiman): memory` unless one is
   open. Nothing is active until a person merges that pull request.
5. It replies in the thread with what it did and never resolves the thread. This reply carries its own
   signature, not the thread-reply one, so it does not count toward the two replies Wachiman writes in a
   thread; the reply that proposed the entry does. Approving the same entry twice writes it once.

The repository is checked out at its default branch, never at the pull request, and the engine comes from
this repository at the version of the workflow. Add a second caller file next to the review caller. It
exists only from the first release that contains `wachiman-memory.yml`, so an exact pin must be that release or later (`@v1` has it):

```yaml
name: Wachiman memory
on:
  pull_request_review_comment: { types: [created] }
permissions: { contents: write, pull-requests: write }
jobs:
  remember:
    uses: niway-dev/wachiman/.github/workflows/wachiman-memory.yml@v1
    with:
      operator: your-github-login
```

Three things to know before you rely on it:

- **The repository setting for pull requests.** A workflow token can open a pull request only when the
  repository allows it: Settings, Actions, General, "Allow GitHub Actions to create and approve pull
  requests". This was not verified against every GitHub plan or organization policy. When the setting is
  off, or an organization policy overrides it, the entry is still pushed to `wachiman/memory`, the thread
  reply says so and names the setting, and the job exits 1. Turn the setting on, or open the draft pull
  request from that branch by hand; the next `remember` for any entry opens it when none is open.
- **No CI on the draft pull request at first.** A push made with the workflow token does not start other
  workflows, so the pull request gets no check run until someone pushes to the branch or closes and
  reopens it. A required check will therefore wait.
- **Proposals come from the thread-only run.** Only the run that answers an operator reply on a head that
  was already reviewed shows a proposal. Without the caller above, a proposal can be shown but the
  approving comment records nothing; `wachiman memory propose <id>` on a laptop still works.

The command is `wachiman memory remember <pr>`. It requires `REQUEST` (the comment), `GH_TOKEN` and
`GITHUB_REPOSITORY`; a missing one is a usage error. It also reads `WACHIMAN_COMMENT_AUTHOR` (the commenter's
login; unset means nobody is trusted), `WACHIMAN_COMMENT_IN_REPLY_TO` (the id of the thread's first comment;
unset or empty means the comment is not a reply, so nothing can be found and the exit is 1),
`WACHIMAN_OPERATOR` (required: an empty or placeholder value is an error), `WACHIMAN_MENTION` (the command
word, default `/wachiman`) and `WACHIMAN_DRY_RUN`, which the shared configuration reads along with the other
`WACHIMAN_*` settings it validates ([configuration.md](configuration.md)). The commit needs a git identity:
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`, which the workflow
sets to the Actions bot. It uses the checkout `--repo-dir` points at. Exit 0 when the entry is recorded or already was, or when the comment was
not the operator's; exit 1 when it refused, wrote nothing, or recorded the entry without opening the draft
pull request; exit 2 for a usage error such as a missing variable.

**Personal memory (layer 8).** For a developer whose team has not adopted Wachiman, `memory propose
<id> --personal` writes the entry to a folder outside the repository, with the same format and the
same approval of the exact text: `<home>/memory/<host>/<owner>/<repository>/index.md` (a nested group such as GitLab's `group/sub/repo` gets one folder per part), where `<home>` is
the Wachiman home (`WACHIMAN_HOME`, else `~/.wachiman`). The folder is keyed by the URL of the
remote named `origin`, without credentials, so every clone and worktree of one repository shares it and
no other repository sees it. A clone with no `origin`, or one whose URL names no host, owner and repository (a local path), has no personal memory: `propose --personal`
says so, exits 1 and writes nothing. The write itself makes no commit, no push, no fetch and no pull
request, and nothing appears in `git status`; `memory candidates` then lists the candidate as
`personal <date>` (not `proposed`), and it stays proposable to the team with `--from-personal`. An entry already there only gains the evidence it lacks, and an entry
that would make `memory check` fail on the folder is refused.

**The first question.** In a repository whose default branch has no `.wachiman/memory/` (and whose
`origin` has no `wachiman/memory` branch), `propose` without a flag never pushes a branch unasked when Wachiman can tell that the team has no
memory; when it cannot tell (see below), it takes the team path.
On a terminal it asks where the entry should go (1 personal, 2 team) and stores the answer for that
repository in `<home>/memory-choice/<repository key>.json`; later proposals use the stored answer and do
not ask again (delete the file to be asked again). A stored `personal` answer holds only while the team
has no memory: once `.wachiman/memory/` is on the default branch (the same check the question uses), a
plain `propose` goes to the team again and says so in one line; `--personal` still keeps an entry on
your machine. A plain `propose` finds out whether the team has memory with a fetch from origin of its default branch
(and of `wachiman/memory` when it exists). The fetch changes no branch, file or commit of yours, but it
does update the remote-tracking refs `refs/remotes/origin/*`, and it runs only when the answer
matters: never with `--personal` or `--team`, and never with a stored `team` answer. With no terminal to ask on, and no stored answer, it
exits 1 and writes and pushes nothing, telling you to run it again with `--personal` or `--team`. Those
two flags choose explicitly, never ask and never store an answer; passing both is a usage error. If
Wachiman cannot tell whether the team uses memory (for example no network), what happens depends on the
stored answer: with none, it does not ask and takes the team path, which then reports what it could not
reach; with a stored `personal` answer, the answer holds and the entry stays on your machine, with no
line about the team.

**Sending personal entries to the team.** `memory propose --from-personal` (with no id: every personal
entry; with ids: only those) sends them through the same write path as `propose <id>`: one commit per
entry on `wachiman/memory`, the same checks, the same draft pull request. Each entry is printed as it is
sent, and goes with its text and evidence lines exactly as they are in personal memory; an entry whose
text a terminal could show differently from what is committed is skipped and named. It is an explicit
team action, so it does not ask the first-time question and cannot be combined with `--personal` or
`--team`. Personal memory is left as it was: once the pull request is merged, the committed copy wins
at load time and the personal copy is not loaded twice. Remove it yourself by deleting its entry from
the personal `index.md`.

A **laptop review** (`wachiman local`, and so `loop`) loads the committed memory first, then the
personal memory of that repository, inside the same `memory.max_loaded_lines` budget: committed lines
are counted first, personal files that do not fit are named as left out (as `personal:<file>`), and an
entry already committed under the same id is not loaded twice. The budget is the one the repository's
committed `.wachiman.yml` sets, or the default. Personal conventions go into the prompt marked
`personal="true"`, with the rule that a committed convention wins when the two disagree; hand-written
instruction files still win over both. The JSON result's `memory` object marks personal files
(`personal: true`, path `personal:<file>`) and lists the ids of the personal entries it loaded in
`personalEntries`. A review of another repository never loads this folder, because the key is the
repository's `origin`; a review in GitHub Actions never does either, because the folder exists only on
your machine and the Actions path does not read it. A personal file that cannot be read never stops
a review: Wachiman warns on stderr, naming the file, and reviews without it.

### `history`

`wachiman history` lists the findings that `local --history` kept for the repository of
`--repo-dir` (default: the current directory). It reads files and local git metadata only: the history files
under `~/.wachiman/history`, plus `git rev-parse` and `git remote get-url` in `--repo-dir` to find the
repository's key. It runs no `claude` and calls no GitHub. With no history, `--json` prints
`{"format": "wachiman.history-state/1", "repositories": []}` rather than a message.

| Option | What it does |
| --- | --- |
| `--since <n>d` | Only findings seen in the last `n` days |
| `--all-repos` | Every repository in the history, not just this clone's |
| `--json` | The replayed state as `wachiman.history-state/1` JSON (an internal format, like the files it reads); each finding carries `sources` (the calls that produced it at its latest sighting, see [the formats table](formats/README.md)) when the run file has them |
| `--verdict <id> correct\|partial\|wrong\|intentional\|not-important [--reason <text>]` | Record your judgement of a finding (the id is in the report and the listing); the listing shows it. `intentional` (the code is meant to be that way) and `not-important` (right, but not worth acting on) feed [`memory report`](#memory); the loop does not release a blocking finding for them, only for `wrong` with a reason. A verdicts file written before these words reads as before |
| `--forget [--all]` | Delete this repository's history, or all of `~/.wachiman/history`, and the matching rows of the [usage log](usage-log.md#forget); prints what was removed. It takes no `--all-repos`, `--json` or `--since` (usage error) |

Exit codes: 0 listed, recorded or forgotten (a missing history prints one line and exits 0); 1 `--forget`
could not clear the usage log (the run files are kept); 2 usage error, including a `--verdict` id that
matches no finding.

### `usage`

`wachiman usage import` reads every run file under `~/.wachiman/history` and adds each run to the
[usage log](usage-log.md#import-what-you-already-have) once, marked as imported, with credential
`unknown` and what the file lacks left empty. A second run adds nothing, and neither does a run the log already
recorded live ([what counts](usage-log.md#what-counts-as-already-in-the-log)). It reads no repository, calls no
`claude` and no GitHub, and prints one line: how many runs it imported, how many were already in the log,
and how many records it skipped because they could not be mapped (each named on standard error). When it
creates the log, the first-run notice goes to standard error.

Exit codes: 0 done (also when there is nothing to import); 1 the usage log could not be opened or
written, a `history --forget` ran during the import and stopped it, or an unfinished forget blocks it (run that
forget again; see [usage log](usage-log.md)); 2 usage error.

`wachiman usage repair` deletes each imported run that has a live twin in the usage log (a log that imported on
top of runs recorded live counted them twice), with its calls, files and finding counts. It prints how many runs
it deleted and the spend they had added, never touches a live run or a run file, and a second run deletes
nothing. It creates no log when there is none. Exit codes: 0 done (also when there is nothing to repair); 1 the log
could not be opened or written, or an unfinished forget blocks it; 2 usage error.

### `status`

`wachiman status` shows what this laptop kept of its local runs and what they cost, so you can see
where the spend goes. It reads the history files under `~/.wachiman/history` and, without
`--all-repos` or `--repo`, runs `git rev-parse` and `git remote get-url` in `--repo-dir` to find the
repository's key. It runs no `claude`, calls no GitHub and sends nothing. Its requests are the explicit `--refresh`, which downloads the spend ledger, and, on a terminal, the passive [update check](#update-notice) (`--no-update-check` turns it off). Damaged history files
are moved aside with an `.unreadable-<timestamp>` suffix and a warning on stderr.

**What it covers.** Runs saved by `wachiman local --history` (or `WACHIMAN_HISTORY=1`) and, once
you have run [`wachiman ledger pull`](#ledger), the GitHub Actions runs recorded by the spend ledger.
Without a pulled ledger, Actions runs are not counted, so the total is the local spend, not
Wachiman's whole spend. The cost is Claude Code's `total_cost_usd`: an
API-equivalent estimate, not a bill. A new `--history` run deletes runs older than 30 days
(`WACHIMAN_HISTORY_DAYS`, `0` keeps them all), so the total reaches back at most that far.

| Option | What it does |
| --- | --- |
| `--since <n>d` | Only runs from the last `n` days |
| `--all-repos` | Every repository in the history, not just this clone's |
| `--repo <name\|key>` | One repository by name or key, from any directory; ambiguous names require a key |
| `--model <text>` | Only runs whose model id contains the text (`sonnet`, `claude-haiku-5-5`) |
| `--profile <name>` | Only runs made with that named account; older records without an account use the execution profile (`default`, `isolated` or `ci`) |
| `--by day\|week\|repo\|pr\|model\|profile\|source` | How the table groups runs (default `day`); repositories are grouped by their unique key; weeks start on Monday, UTC; `pr` groups ledger runs by pull request and laptop runs by "local branch" |
| `--source laptop\|actions\|all` | Only laptop runs, only GitHub Actions runs from the pulled ledger, or both (default `all`). `--profile` leaves out Actions runs, which have no profile |
| `--no-update-check` | Do not ask the npm registry whether a notable release is out. Same as `WACHIMAN_NO_UPDATE_CHECK=1` |
| `--refresh` | Run [`ledger pull`](#ledger) first (the only ledger request `status` can make); without it no ledger request is made. A failed download warns and keeps the entries already on disk. With no ledger connected it exits 2 |
| `--json` | `wachiman.status/1`: the filters, totals, groups and every run with its attributes; with a pulled ledger also `report`, the one spend report with every figure split by source and credential, and `limitUse`, the day's and week's figure against the ledger limit. With a ledger `totals.costUsdEstimate` and `groups[].costUsdEstimate` are the sum of billed (API key) and estimated dollars, not an estimate alone: read `report.totals.byCredential` for the split |

Each run in the JSON carries `at`, `repositoryKey`, `repository`, `change`, `head`, `model`,
`effort`, `profile`, `engineVersion`, `costUsdEstimate`, `tokens` and `findings`, so any other
cut can be made with a JSON tool. A pull request number is not among them: a local run reviews a
branch or a commit.

With a pulled ledger the totals line separates billed dollars (API key) from estimated dollars
(subscription, API-equivalent, not a bill), shows the day's and the week's spend against the ledger
limits when the ledger reported them, and adds a "Not counted as spend" line for reservations that never settled and runs that were not
reserved. The limit lines are the whole account's figure (Actions runs only, best-effort, counting
settled runs, runs recorded without a reservation and dollars still held by reservations) over every
repository: `--repo`, `--all-repos`, `--model`, `--since`, `--profile` and `--source` never change them.
A limit period outside the downloaded days says "no data", not zero. `status` reads the downloaded day
files directly, not the index, so it answers on a read-only home. `--source actions` with no pulled
ledger exits 2 and says to connect one. Without a pulled ledger the output is the same as before.

Exit codes: 0 printed (with no run kept it prints one line saying how to start, and exits 0); 2
usage error.

### `dashboard`

`wachiman dashboard` shows what this laptop's local runs cost, how many findings they captured and how
the review loops went, for every repository in `~/.wachiman/history`. It first brings the index at
`~/.wachiman/index.sqlite` up to date by replaying the history files (a missing, corrupt, old-schema
or stale index is deleted and rebuilt; `status` reads the downloaded ledger files, not the index, and no other command reads it), then writes one static HTML file or
prints JSON. It runs no `claude`, calls no GitHub, starts no server and never opens a browser.
`--repo-dir` is accepted and not used. What it covers and cannot show: [the guide](local-dashboard.md).

| Option | What it does |
| --- | --- |
| `--json` | Print `wachiman.dashboard/1` on stdout ([schema](formats/dashboard.v1.schema.json)) instead of writing the page |
| `--out <file>` | Where to write the HTML page; default `~/.wachiman/dashboard.html`. Missing directories are created; the file is `0600`. The path is printed. Not allowed with `--json` |
| `--refresh` | Run [`ledger pull`](#ledger) first (the only request `dashboard` can make). Without it no request is made, and the credentials file is not even read. A failed download warns and keeps the entries already on disk. With no ledger connected it exits 2 |

With a ledger connected or pulled, the page replaces its spend sections with one view of laptop and
GitHub Actions runs: a chart of what the ledger counts against its limit per day and per week
(GitHub Actions runs only, with the limit drawn as a line), a separate chart of spend by source with
no limit line, tables per repository, pull request and model with runs, calls and
dollars, every figure split by source and by credential (billed API key, estimated subscription),
reservations that never settled and runs that were not reserved as their own lines, "no data" for any
period the downloaded days do not cover, and when the ledger was last pulled. With no ledger the
page is as before, plus one line saying how to connect one.

Exit codes: 0 written or printed (also with no run kept); 1 a loop file could not be read, or the index or
the page could not be written; 2 usage error.

### `ledger`

`wachiman ledger` connects the laptop to the spend ledger (the Worker of the daily spend limit),
downloads its entries, and can explicitly upload finished local runs from the usage log, so
`status` and `dashboard` show GitHub Actions runs next to laptop runs
([spend report](features/spend-report.md#decisions)).
By default the laptop only reads, only when you configured it, and only on an explicit command:
local mode makes no GitHub request and sends nothing. Uploads happen strictly on demand when you
connect a sync-scoped token and run `ledger push` (or `sync`) inside a repository whose `origin` is
a GitHub repository linked and approved on your ledger account; `local`, `loop`, and `ask` never
sync automatically, and a single push never sweeps other repositories. A read-only token is refused
with `403 forbidden`, and an unlinked or unapproved repository is refused with `403 not_linked`.

This is the laptop client and is separate from the workflow's own ledger client. The workflow reserves and
settles dollars with `ledger_url` (`WACHIMAN_LEDGER_URL`) and a GitHub OIDC identity, and exits 3
when the ledger stops a run ([configuration.md](configuration.md), `src/ledger.ts`). `ledger connect`
keeps a token—read for `GET /v1/entries`, or sync-scoped for `POST /v1/ingest`—in
`credentials.json` or `WACHIMAN_LEDGER_TOKEN`. Both clients name the same service with
`WACHIMAN_LEDGER_URL` (the workflow reads it in Actions, the laptop on a command), but the laptop
token is never sent by the workflow and the workflow's identity is never used by the laptop. Outside GitHub Actions the engine's spend client does not use `WACHIMAN_LEDGER_URL`: it does not reserve, settle or record, and a review runs with one stderr line saying the ledger is skipped because this is not a GitHub Actions run.

| Command | What it does |
| --- | --- |
| `ledger connect <url>` | Asks for the ledger token on standard input without echoing it, and writes `~/.wachiman/ledger/credentials.json` (`{url, token}`) at mode `0600`. Use a read token for `pull`/`--refresh`, or a sync-scoped token for `push`. The URL must be https (http only for loopback: `localhost`, `127.0.0.1` or `[::1]`) |
| `ledger disconnect` | Deletes that file. Entries already downloaded stay on disk |
| `ledger pull [--since <n>d]` | Calls `GET /v1/entries` for the last `n` days (default 35, at most 92) and writes one file per UTC day under `~/.wachiman/ledger/<account>/<day>.json`, replacing each day as a whole, so a second pull never stores an entry twice. It also stores the limits the ledger reported. Entries with the additive `source: "local"` stay in the files but are skipped when `status` and `dashboard` build Actions rows, so laptop runs are never double-counted or charged to the CI limit. Day files outside the pulled range are kept, and the covered days are the union of all pulls that touch or overlap; a day inside the range for which the ledger returns nothing has its file deleted, and the command prints how many. Stale `*.tmp-<pid>` files left by a crash are removed at the start. This and `--refresh` are read requests |
| `ledger push [--dry-run] [--machine <label>]` (alias `sync`) | Uploads finished local runs (`complete`/`failed`, `uploaded_at IS NULL`) for the **current repository only** from `~/.wachiman/usage.sqlite` to `POST /v1/ingest` in batches split by at most 50 runs and 512 KiB of JSON, refusing redirects with a 30 s timeout and honoring `Retry-After` on 429/503. Refuses locally (exit 2, no network call) when the current directory is not a git repository or has no normalized GitHub `origin` remote (`owner/repo`). Marks `runs.uploaded_at` and the sent calls' `calls.uploaded_at` only for ids confirmed in `accepted`/`updated`/`duplicate`; calls past 200 per run are dropped from the body, counted in the summary and left unmarked. `--dry-run` prints run, call and batch counts for the current repository without credentials, network or marks; `--machine` overrides the stored machine label for this push only (`sync-config --machine` stores it). `DO_NOT_TRACK` stops the upload; a read-only token is refused (`403 forbidden`), and an unlinked or unapproved repository is refused (`403 not_linked`) |
| `ledger sync-config [--machine <label>] [--status]` | Reads or changes `<home>/ledger/sync.json` (mode `0600`: `{machineLabel?}`) and prints the stored machine label. Makes no network request |

`WACHIMAN_LEDGER_URL` and `WACHIMAN_LEDGER_TOKEN` override the file. The token is never printed,
logged, or written anywhere but the credentials file; it is not in the index or the dashboard page.
Only the account pulled last is read. Directories of accounts pulled earlier stay on disk (a disconnect
keeps entries) and are ignored, so figures and limits never mix two accounts.

The dashboard's index (`~/.wachiman/index.sqlite`) is rebuilt from the day files like the rest and
holds nothing the files do not; `status` does not use it.

Exit codes: 0 done; 1 the ledger could not be reached, refused upload (`401`, `403 forbidden` or `403 not_linked`), stayed busy
(429/503 after retries), or answered something unexpected; 2 usage error, non-GitHub repository on push, `DO_NOT_TRACK` on push, or
`pull`/`push` with no ledger connected.

## What it posts

- `review`: one GitHub review with the event `COMMENT`, never an approval or a change request. Its
  first line says whether coverage is complete or partial, and it ends with a "Coverage by batch"
  table and a footer `<sub>{model label} · effort {effort} · {n} batches · ${cost}</sub>`; the
  `· {n} batches` part appears only when the review ran more than one batch. The footer names the
  provider and model, for example "Claude Sonnet 5.5 via Claude Code 2.1.304", and the reasoning
  effort the run used (`low`, `medium`, `high`, `xhigh` or `max`, [configuration.md](configuration.md#reasoning-effort)).
  The `· effort {effort}` part is **new in v1.4.0**: the footer of a v1.3.0
  review is `<sub>{model label} · {n} batches · ${cost}</sub>` and has no effort field. A finding on a line of the diff is an
  inline comment on that line; one on a line outside the diff goes in the body under "Outside the
  diff". Coverage is reported by the agent per file, not measured line by line.
  Right after the count line, a review carries a [risk map](features/risk-map.md): a level (low, medium or high)
  computed by the engine from the path of each changed file and from the risk facts the batches
  report, each with a `path:line` the engine checks against the head; then the judgement items
  (at most three places a person must decide) and the files to read first. On a review of one
  push, the level line starts with "This push only."; a change with no facts gets the two-line
  form without a heading.
- A complete, unscoped review also ends with `<!-- wachiman sha=<head> -->`; the next
  unscoped review starts from that commit. The older `<!-- claude-review sha=… -->` marker is still
  read, never written (see "Incremental reviews" for the cutoff).
- `review` when nothing is to be done: a short review body. `Already reviewed at <sha>` when the
  head was already reviewed, `Nothing to review at <sha>` when every changed file is excluded or
  outside the requested paths.
- `review` when the agent ran out of its budget before finishing any batch: a short review body
  saying nothing was reviewed reliably and suggesting a review by path. The process exits 0. If
  some batches did finish, their findings are posted with the unfinished files listed as not
  reviewed.
- Replies in threads: when a review has work to do and an earlier complete, unscoped review left a marker, the engine looks
  at the tool's own unresolved threads on the pull request and may post a reply in each ("Looks
  addressed" or "Still open"). Only the first 100 review threads of the pull request are fetched,
  at most 30 comments per thread, and only replies by an `OWNER`, `MEMBER` or `COLLABORATOR` reach
  the agent. The engine never resolves a thread. These limits belong to `review`, not to answers.
  Threads are not read when a review ends early as `Already reviewed` or `Nothing to review`. A
  reply on an unchanged head is answered by `threads`, which the workflow starts when the operator
  replies (see "What `threads` does").
- `comment` with a question: one pull request comment (not a review) holding the answer, written in
  the language of the question (English for a walkthrough), and a footer `<sub>{model label} · effort {effort} · ${cost}</sub>` (no batch count,
  since an answer is one call). As with a review, the `· effort {effort}` part is new in
  v1.4.0; v1.3.0 prints `<sub>{model label} · ${cost}</sub>`. The answer is one call over the whole
  diff and the latest review the engine wrote on the pull request (its body and its finding threads,
  open or resolved), with no batching and no coverage check, capped by `answer_budget_usd`. Each file
  and line reference the answer makes is checked against the head commit: a reference to a file that
  is not there, or to a line past its end, is removed, and the comment says how many. The others link
  to that line at the head commit. Without an earlier review the answer says so in its first
  section.
- With `WACHIMAN_DRY_RUN=1` it reads GitHub but prints instead of posting. It still calls the
  agent, so it still costs money.

Before posting, the engine refuses to post anything that contains something shaped like a provider
credential, and exits 1 with `The output contains something shaped like a provider credential; not
posting it.` This is a check for the provider's key and key-shaped strings, not a general secret
scanner. See [SECURITY.md](../SECURITY.md).

## Environment

Required for `review`, `comment` and `threads`:

| Variable | Meaning |
| --- | --- |
| `GH_TOKEN` | Token for `gh`. It is never given to the agent. Not read by `local`, `setup`, `doctor`, `profile` or `project`. |
| `GITHUB_REPOSITORY` | `owner/name` of the repository. Not read by `local`, `setup`, `doctor`, `profile` or `project`. |
| `REQUEST` | `comment` only: the comment text. Pass it through the environment, never interpolated into a shell command. |
| `WACHIMAN_COMMENT_ID` | Optional, for `comment` and `threads` on a review comment: that comment's id. With it, a question is answered in the comment's thread. |
| `WACHIMAN_COMMENT_IN_REPLY_TO` | Optional: the id of the comment this one replies to. The answer is posted as a reply under the thread's first comment. |
| `WACHIMAN_COMMENT_PATH`, `WACHIMAN_COMMENT_LINE` | Optional: the file and the line the review comment is on (`line`, or `original_line` when the line moved). The question is about that line first. |
| `WACHIMAN_COMMENT_AUTHOR` | Optional, for `comment` and `threads`: the login of the comment's author. When set and not the operator, nothing runs unless `WACHIMAN_ASKERS=write` (see [Questions from collaborators](#questions-from-collaborators)). |
| Provider credentials | For `claude-code`: `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` (a subscription token from `claude setup-token`; it wins when both are set, and `local` and `ask` never read it). For `codex`: `OPENAI_API_KEY`. Neither is needed with `WACHIMAN_DRY_RUN=1`, which uses the machine's own login. `local` uses the signed-in `claude` and refuses to start when `ANTHROPIC_API_KEY` is set. |

The `gh` CLI and the provider's binary (`claude` for `claude-code`, `codex` for `codex`) must be on
the `PATH`.

Read by the account commands and `local`:

| Variable | Meaning |
| --- | --- |
| `WACHIMAN_HOME` | The Wachiman home, an absolute path. Default `~/.wachiman` |
| `WACHIMAN_PROFILE` | The profile `local` uses when there is no `--profile` and no project binding |
| `WACHIMAN_NO_UPDATE_CHECK` | Anything but empty, `0` or `false` turns off the [update notice](#update-notice) and its registry request, as `--no-update-check` does on `local`, `doctor` and `status` |
| `WACHIMAN_UPDATE_CHECK_URL` | For tests: replaces `https://registry.npmjs.org/wachiman`. Only an `https` URL, or `http` on `localhost`, `127.0.0.1` or `[::1]`; anything else makes no request |

`WACHIMAN_NO_ANIMATION` (any non-empty value) is read only by the intro of `init`, `setup` and the launcher: it
turns the typing off and prints Wachi's scene at once. `NO_COLOR` (non-empty) turns every color off in the help,
the menus and the intro, and `TERM=dumb` also switches to ASCII symbols.

`DO_NOT_TRACK` is honored, as [donottrack.sh](https://donottrack.sh/) describes. Wachiman sends usage metrics only after an opt-in
([`wachiman telemetry`](#telemetry)); set to `1` (or any value but empty, `0` or `false`), `DO_NOT_TRACK` stops them whatever you chose,
`init` does not ask the question, and `ledger push` (and `sync`) fails as a usage error.
It does not change what Claude Code, Codex or Bun send. Wachiman never sets it and never passes it on.

All optional settings (`WACHIMAN_BUDGET_USD`, `WACHIMAN_MODEL`, `WACHIMAN_PROVIDER`,
`WACHIMAN_DRY_RUN`, `WACHIMAN_EXCLUDE`, `WACHIMAN_COMMENT_AUTHOR` and the rest) are in
[configuration.md](configuration.md#engine-settings), with their types, defaults, valid values and
which provider they apply to. Two things hold for every one of them: budgets and sizes must be
positive numbers (lines and chars, whole numbers), and anything else is a usage error.

### Removed names

The old `CLAUDE_REVIEW_X` names were removed in v2.0.0. A variable that is set is ignored, with one notice on
stderr that names it; use the `WACHIMAN_X` name. See [configuration.md](configuration.md#removed-names) and
[upgrading.md](upgrading.md#upgrading-from-v1-to-v2).

### Repository files

The engine reads `.github/wachiman.md` (the review focus), the old
`.github/claude-review.md` name, `CLAUDE.md` and `AGENTS.md` from the pull request's base commit, so a pull request cannot
change the rules it is reviewed under. Details, size limits and what these files cannot do:
[configuration.md](configuration.md#repository-files). A YAML configuration file is not
implemented.

## Finding labels

Every finding is labelled on two axes, each an emoji followed by its word, and starts with a
**priority word** (Must, Should, Could or FYI; see [reviews.md](reviews.md#the-priority-word)),
for example `Should · 🟠📝 **Fix · docs: stale 'Read by' cell**`. The two-axis
decision is the "Two label axes" rule in [architecture invariants](architecture.md); the tier word and the result
version that carries it are in [review core](features/review-core.md#decisions), decision "Origin is its own field, derived from evidence, never a severity".

The tier word is derived by code, never written by the model: `Pre-existing` when verification
showed the defect in the base commit (origin `pre-existing`), else `Important` for `blocker` and
`fix`, else `Nit`. The displayed label leads with the priority; the tier word remains only in the label
given back to the model and in the trial's word arm, and `tier` stays in `/2` as deprecated. The terminal and Markdown reports add what the verifier found after the confidence
(`(confidence high, supported)` or `(…, inconclusive)`), a `Verified:` or `Inconclusive:` line
with the lines it read, and group `Inconclusive` and `Pre-existing` findings after the findings
of the change. On GitHub those two groups are listed in the review body and open no thread; a
finding the verifier never reached (`not verified: budget`) stays where it was.

| Severity | Emoji | For the author | Where it is posted |
| --- | --- | --- | --- |
| `blocker` | 🔴 Blocker | Fix before merging: the reviewer can name the input, state or trust boundary that fails | Inline, or "Outside the diff" |
| `fix` | 🟠 Fix | Wrong today; fix it in this pull request; does not block the merge | Inline, or "Outside the diff" |
| `consider` | 🟡 Consider | Would be better; the author may decline | Inline, or "Outside the diff" |
| `info` | ⚪ Info | Nothing to change; awareness only | Always the body, under "For your information" |

A severity is advice, not a status. "Blocker" is the reviewer's recommendation that the author
act before merging; Wachiman never approves, requests changes or blocks a merge, and nothing it
posts can fail a required check.

| Topic | Emoji | Covers |
| --- | --- | --- |
| `bug` | 🐛 | The code does the wrong thing for some input or state |
| `security` | 🔐 | Credentials, user data, or a trust boundary the change weakens |
| `rules` | 📜 | A violation of `CLAUDE.md`, `AGENTS.md` or a repository convention |
| `adr` | 🏛️ | A change that contradicts a decision record, or (engine notice) one that edits a file under `docs/adr/` (or `review.adr_dir`) |
| `docs` | 📝 | Documentation or comments that are stale or contradict the code |
| `tests` | 🧪 | Missing coverage, or a test that does not test what its name says |
| `perf` | ⚡ | Cost, latency, repeated work, N+1 queries |
| `cleanup` | 🧹 | Duplication, dead code, a misleading name |
| `question` | ❓ | Something the reviewer could not determine and asks the author |

Two tests settle a severity that feels uncertain, and apply before the list above:

- If the only thing wrong is a comment, docstring, name or documentation, the severity is
  `consider` or lower, never `fix`. The exception is a document that makes users do something
  harmful.
- If a user can lose data or see a wrong result silently, the severity is `fix` or higher even
  when the trigger is rare.

A finding also carries a **confidence**, separate from severity: severity says how bad the finding
is if it is true, confidence says how sure the reviewer is that it is true, given what it read.
It is shown after the title, for example `Should · 🟠🐛 **Fix · bug: Face is lost (confidence high)**`.

| Confidence | Meaning |
| --- | --- |
| `high` | The reviewer read the lines that establish every premise, and the failure follows from them |
| `medium` | The argument holds, but a premise rests on code the reviewer did not read or a condition it could not confirm |
| `low` | Plausible, not established |

A `low` confidence finding at `fix` or above is posted with the topic `question`, worded as a
question to the author. The prompt asks for it and the engine enforces it: a `low` confidence
finding at `blocker` or `fix` that the model left under another topic is rewritten to `question`
(severity, title and body unchanged) and counted in the job log; see
[review-policy.md](review-policy.md). [precision](precision.md) tabulates verdicts by confidence
so the rule can be checked. A finding
without a confidence (the engine's own notices, reviews from before the field existed) shows none. The decision
is in the [flow questions design](research/2026-12-11-review-questions-record.md#the-flow-questions-and-evidence-design-of-2026-10-31-in-full) (`confidence` on findings).

A repository's focus file (`.github/wachiman.md`) may say what to look for, but it may not add
severities, topics or confidence levels: a label means the same thing in every repository that
runs the reviewer.

### The "What the change connects to" block

Each batch also answers the **flow questions** (what a new action or call changes, which existing
path does the same and what it does before and after, how the result reaches the user, what
happens when background work finishes or the user goes Back, and what happens when the call
fails) as `contracts`: one entry per question, with `action`, `location`, `equivalent_path`,
`before_after`, `visible_effect`, `failure_mode`, a `status` (`closed` or `open`), `evidence`
(`path:line` or `path:from-to`), and for an open entry an `open_question` and `candidates`, the
files that would answer it. The review body shows them in a collapsed block after the summary and
before the coverage table: open entries as questions with their candidate files, closed ones one
line each.

The engine checks the shape of each entry, and that every cited file exists in the checked-out
head and every cited line is within it (the engine reads only inside the head). A citation that
does not resolve prints a warning on stderr and marks the entry `evidence_checked: false`, which
the block shows as "A citation did not resolve in the head"; the entry is not removed. The engine
does not check that an answer is true. Contracts from several batches are merged: one entry per
action and location. When the body would exceed its size limit, the contracts block is cut first:
shrunk to what fits, or dropped, before the coverage table and the summary are touched.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | A review or answer was posted, or there was nothing to do (no command word, not the operator, nothing to review, already reviewed), or the agent ran out of budget before finishing any batch and a notice was posted. `--help`, `help` and `--version` also exit 0, and so does a bare `wachiman`. |
| `1` | Engine error. **Not the same as "nothing was posted"**: see below. |
| `2` | Usage error: unknown command, missing or invalid pull request number, `comment` or `threads` given paths, an `WACHIMAN_TRIGGER` that is not a lowercase word, a `--repo-dir` that is not a directory, missing `GH_TOKEN`, `GITHUB_REPOSITORY` or `REQUEST`, an invalid numeric setting, or an unknown provider. The message is one line on stderr, followed by `Run 'wachiman <command> --help'.` |
| `3` | The spend ledger stopped the run before any model call: a limit with `limit_mode: fail`, a repository the ledger does not know, a rejected identity token, no OIDC token while `ledger_url` is set, or an unreachable ledger with `ledger_unavailable: stop`. With `limit_mode: notice` a limit exits 0. Only with `ledger_url`; see [costs.md](costs.md#the-spend-limit). |

Exit 1 covers:

- Before any call is paid for: a missing provider binary, settings file or credential, a Codex model
  with no known price, an empty or placeholder operator in `comment`, and a malformed
  `WACHIMAN_PRICE_PER_MTOK`. The malformed price is raised as an ordinary error, so it exits 1
  although it is a bad setting. Nothing has been posted.
- During a review: a failed `gh` call, no batch returning a review (when no call hit its cap),
  output refused because it looked like a credential, and an answer the agent did not give.
  Normally nothing has been posted, but exit 1 is not a promise of that.
- **After the review was posted:** the review is posted first and the thread replies after it. If a
  reply fails, the process exits 1 although the review is already on the pull request. A review
  whose last attempt to post failed in an unclear way (for example a network error after GitHub
  accepted it) may also have landed; the engine checks for that before it retries, but if retries
  run out the outcome is unknown.

Before re-running after exit 1, look at the pull request: a review may already be there. A complete,
unscoped review that was posted moves the incremental marker, so running again on the same head
says `Already reviewed` instead of repeating the replies that failed.

A batch that fails or overruns does not end the review: the batches that ran are posted and the
rest are listed as not reviewed.

`local` has its own codes:

| Code | Meaning |
| --- | --- |
| `0` | A report was printed: complete, partial, or ended by the account's usage limit (`stop: quota`) |
| `1` | No call returned a review (a refused sign-in, an unclassified error, every batch failed), after printing the report that says why; or the `claude` binary did not run |
| `2` | Usage error: an unknown option or format, `ANTHROPIC_API_KEY` set, a profile that cannot be resolved or is refused, a corrupt `config.json`, a provider other than `claude-code`, a refused or missing isolated profile, no merge-base, a detached or unborn `HEAD`, a `HEAD` on the base branch, a range deeper than the maximum depth, an `--input` of another format or whose head is not in the clone |
| `3` | `WACHIMAN_LOCAL_DAILY_BUDGET_USD` was already spent today (UTC); nothing ran |
| `130` | Interrupted with `Ctrl-C`; the snapshot was removed |

`loop` has its own codes: 0 converged, 10 findings still open, 11 stopped without converging, 2 usage error, 130 interrupted.

`pr-state` has its own codes: 0 done or closed, 20 act, 21 wait, 22 blocked, 1 GitHub or `gh` error, 2 usage error. See [pr-state.md](pr-state.md#exit-codes).

`setup` and `init` use 0 done (including a "no" answer), 1 for an engine error (also a `setup` whose closing `doctor` summary failed), 2 usage error and 130 cancelled with Escape, Ctrl-C or Ctrl-D.

Which exit code you get follows the order of the checks in `main`:

1. Arguments: `--help` and `--version` exit 0; an unknown command, a bad pull request number,
   `comment` with paths, or a bad `--repo-dir` exit 2.
2. Settings: an invalid numeric setting exits 2, then an unknown provider exits 2, then a malformed
   Codex price exits 1.
3. `GH_TOKEN`, `GITHUB_REPOSITORY`, then (for `comment`) `REQUEST`: each missing one exits 2.
4. The provider's preflight: any failure exits 1.
5. Only then does `review` or `comment` run.

## Providers

The engine (`src/engine.ts`) is provider-neutral. It asks a `ProviderAdapter`
(`src/providers/types.ts`) to run one call and gets back structured output, text, cost, turns,
duration and a terminal reason. Filtering, risk, batches, retries, coverage, budgets, posting and
threads stay in the engine.

Adapters exist for [Claude Code](providers/claude-code.md) (the default), [OpenCode](providers/opencode.md)
(each selectable in the reusable workflow with `provider`), [Codex](providers/codex.md) and
[Antigravity](providers/antigravity.md) ([provider decisions](features/providers.md)), which are
available from the CLI only. Each brings its own sandbox story (what the agent may read or run), its own
structured-output path and its own cost accounting; the differences that affect settings are in
[configuration.md](configuration.md#providers-and-models). There is no plugin system.

Between the GitHub side and the provider, the review core reads a `wachiman.review-input/1` and
returns a `wachiman.review-result/1`, both public JSON formats described in
[formats/README.md](formats/README.md); no command reads or writes them as files yet.

### Working-tree snapshots

`wachiman local --working-tree staged` reviews the index; `--working-tree all` reviews the
tracked path set in that index with its current file contents and deletions. New files must
first be staged; ignored and untracked files are excluded. Neither mode changes the real
index, worktree or object database. Committed review remains the default without this flag.

Capture uses a temporary index and object database with read-only access to existing objects.
It runs no configured filters, hooks, fsmonitor, external diff or submodule commands. Raw blobs
are copied into the review snapshot; symlinks become link text, and symlink parents are refused.
Archive attributes do not hide files or rewrite bytes. Capture aborts with exit 2 and a retry
message when the index, HEAD or captured tracked files change. Subsequent edits do not affect it.
Unborn HEAD, conflicts, split indexes, sparse/skip-worktree entries, gitlinks and non-UTF-8
tracked paths are refused.

Working-tree input and JSON results use `/2`, with `workingTree.mode`, `baseCommit` and `tree`.
`--result-version 1` fails before provider calls. `--input` working-tree reports require an
existing tree in the selected clone; temporary capture objects are removed after history annotation.
History matches fingerprints but leaves missing findings involving ephemeral trees unknown,
without querying commit ancestry on tree ids. This slice was exercised on macOS; native Windows
and Linux execution of these new paths remain unverified locally.
