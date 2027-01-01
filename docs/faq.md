# FAQ and limitations

Short answers to what a developer asks before giving Wachiman an API key. Each one links to the
page that owns the detail. It describes the code on the `main` branch; if your caller holds an
exact tag, check the linked page at that tag.

## Trust

### Does it block merges?

No. It posts a GitHub review with the event `COMMENT`. It never approves, never requests changes
and is not a merge gate. A finding labelled "Blocker" is a recommendation to the author; nothing
enforces it. (The workflow's job shows up as an ordinary check run. Marking it required in your
branch protection would be your own configuration, not something Wachiman asks for.) See
[reviews.md](reviews.md).

### Is it a sandbox? Can I run it on pull requests from people I do not trust?

No, and no. **This is not a sandbox.** You must trust everyone who can push to a repository that
runs it, because the workflow holds your key and a pull request can edit workflow files. The
agent has read-only tools and gets no GitHub token, which limits what a review can do. It does
not make an untrusted branch safe. Read [SECURITY.md](../SECURITY.md), including the list of what
is unverified.

### Does it review pull requests from forks?

No. The automatic review skips them, and a comment on a fork's pull request is refused before
anything from the head is read. Forks get no secrets from GitHub anyway. Dependabot's pull
requests are skipped by the automatic review too. See [install.md](install.md) and
[SECURITY.md](../SECURITY.md).

### Where does my code go?

To the model provider you chose. Wachiman has no server that receives your code; the optional
spend ledger receives spend figures and one short error string ([on-your-machine.md](on-your-machine.md#the-spend-ledger)). Concretely:

- The job runs in **your** GitHub Actions. The engine and your pull request's head are checked out
  on the runner.
- For each batch, the engine puts the diff and your [instruction files](review-policy.md) into the
  prompt and makes the pull request's title and body available to the agent. The agent can also
  read other files of the head with its read tools. All of that is sent to the provider:
  Anthropic by default, with your `ANTHROPIC_API_KEY` (or the subscription token
  `CLAUDE_CODE_OAUTH_TOKEN`, under the terms of that plan), under your terms with them.
- The review is posted to GitHub through the job's own token.

Wachiman does not remove the need to decide whether your code may go to that provider. See
[costs.md](costs.md) for what a call involves and [providers/claude-code.md](providers/claude-code.md)
for the agent's environment.

### What does this project run? Does it see my code or my key?

It runs on your machine or your runner, and it does see your code: it builds the prompt from your
diff and files. It handles your key only to pass it to the provider's CLI (`claude`, or
`codex`), which sends the request. Its own network traffic is small and listed: calls to GitHub
through `gh`, the optional spend ledger (off unless you set `ledger_url`; it receives spend
figures, never code), a `curl` download of the pinned Claude Code binary in the workflow, and the
npm registry for `wachiman upgrade`, a one-time download of the pinned ripgrep from github.com when
`wachiman setup` (or `init` in local mode) finds no usable `rg`, plus your git remote for `wachiman memory propose` and
`memory remember`. Wachiman sends no telemetry unless you opted in (in `wachiman init` or with `wachiman telemetry on`): then one small summary of counts and categories, never an account identifier, per `local` or `ask` review ([what it sends](on-your-machine.md#telemetry)). Claude Code, Codex and Bun may send their own. Every network call, file written and
program started is on [on-your-machine.md](on-your-machine.md), with the file that shows it, and
`test/egress.test.ts` fails when a source file with a network call site, or a URL host, is not on the page. It checks per file, not per call.

### Does it learn from my reviews or store anything?

It does not learn by itself and keeps no server-side database of its own. Nothing persists outside your repository
and the pull request, except the optional spend ledger (only when you set `ledger_url`; see
[on-your-machine.md](on-your-machine.md#the-spend-ledger)), the settings and profiles you create under the Wachiman home, the [usage log](usage-log.md) that `wachiman local`, `loop`, `ask` and the drafting call of `memory seed` always write (figures, file paths and branch names, no code, kept on your machine only), and the optional local history: off by default for `wachiman local`, where you enable it with `--history`, and always written by `wachiman loop`. The history
is saved under the Wachiman home (`~/.wachiman/history`) on your machine only, with a rebuildable SQLite index beside the run files. What persists between runs is:

- Each unscoped review ends with a hidden line recording the commit it covered (a partial one also records
  the files it did not reach); the next review reads it from the pull request's own review history.
- Threads and replies are ordinary GitHub review comments.
- An optional memory that you write and keep in your repository: Markdown files in `.wachiman/memory/`,
  read from the base commit on every review. A convention in it is added to the review prompt; an
  exception can keep a Consider or Info finding out of the comments, and the review summary lists every
  finding it muted. It never mutes a Blocker, a Fix or a security finding. See [`memory`](cli.md#memory).
  Wachiman proposes entries only through one draft pull request that a person merges.

There is no policy folder, and Wachiman never learns on its own: every memory entry is approved by
a person and merged through one draft pull request
([repository memory](features/repository-memory.md)). What you can tune today is in
[review-policy.md](review-policy.md). The accuracy script ([precision.md](precision.md)) reads GitHub when
you run it; the engine does not run it.

The engine writes the pull request's title, body and open threads (and, for a question, its diff)
into temporary directories on the runner, and the engine's code does not delete them. On a GitHub-hosted runner the machine is
discarded after the job. On a runner that persists, they stay until the temp directory is cleaned.

## Cost and models

### What does it cost?

Model usage on your API key (or, if you pass `CLAUDE_CODE_OAUTH_TOKEN`, on your Claude plan's usage
limits, with the dollar figures shown as estimates), plus normal GitHub Actions minutes. The defaults are a budget of
`$3` for one review, `$0.75` for one batch call and `$1` for one question. They are **budgets, not
price quotes**: the review stops starting new batches when the budget is spent. For Claude the cap
is soft, so a call can exceed it a little; the Codex adapter has no dollar cap at all. This page
gives no typical price: it depends on the size of the change and the model. See
[costs.md](costs.md) and [configuration.md](configuration.md).

### Can my company use it? Can I sell it?

Yes to both. From v2.0.0 on, Wachiman is open source under the Apache License, Version 2.0, so
every use is allowed: running it on your own repositories, inside your company, forking it,
redistributing it, giving professional services with it, and selling a product or a hosted service
built on it. Nothing has to be bought from NIWAY (Niway S.A.C.) and nothing has to be asked for.
When you redistribute it you keep the license, the copyright notices and the attribution notices,
and you state what you changed (section 4), and the name and logo stay ours (section 6; see
[TRADEMARKS.md](../TRADEMARKS.md)). Earlier releases keep the license they were published under:
v1.0.0 through v1.3.0 are AGPL v3 or later, and v1.4.0 through v1.x are `FSL-1.1-ALv2`, which
limited competing use. The `LICENSE` file in a release tag is the authority for that release; this
answer summarizes it. For a specific case, write to contact@niway.com.

### Which models can it use?

The default is `claude-opus-5-6` at effort high, run through Claude Code, with `claude-sonnet-5-5` as the verifier. A repository can set another model
and effort in `.wachiman.yml` (read from the pull request's base commit; an explicit `model` or `effort` input wins).
The model is passed to Claude
Code as given; the engine does not check it. The default is a chosen one, not a measured one: the
[five questions](features/patrol.md#one-reader) it runs with were measured on Opus 5.5, not on 5.6. Opus 5.6
needs Claude Code 2.1.354 or later, so update an older install before `wachiman local`. The Codex adapter defaults to `gpt-6.1-sol`. See [configuration.md](configuration.md) and
[providers/claude-code.md](providers/claude-code.md).

### Does it work with Codex or OpenAI models?

From the command line, yes. In the reusable workflow, not yet. The engine has a Codex adapter
(`WACHIMAN_PROVIDER=codex`, needs `OPENAI_API_KEY` and the `codex` binary), but the reusable
workflow installs Claude Code or OpenCode (`provider: opencode`) and does not install Codex or pass
`OPENAI_API_KEY`. The two adapters are
hardened differently, and the Codex page lists what its hardening does not cover (for example, the
model can run the branch's code inside Codex's sandbox). See
[providers/codex.md](providers/codex.md).

### Can it run on self-hosted runners?

Yes, on Linux, x64 or arm64. Set the reusable workflow's `runs_on` input to the runner's label,
or to the label a relay job in your workflow hands over; it applies to all three jobs, and it
defaults to `ubuntu-latest` ([configuration.md](configuration.md)). The Claude Code and ripgrep
installers pick the binary for the runner's architecture
([providers/claude-code.md](providers/claude-code.md)). The review job has run on an ephemeral
Linux arm64 VM; self-hosted runners have not been reviewed for security here. The job holds your
Anthropic credential and the engine next to the pull request's head, so prefer a runner that
starts each job in a fresh VM or container: a runner that persists between jobs keeps the
temporary files described above, and anything else on that machine can reach them.

## Using it

### Why did it not review my latest push?

If the caller listed `synchronize`, it does: each push is reviewed, only the commits new since the
last review ([reviews.md](reviews.md#reviews-on-push)). A caller written before that default lists
only `opened` and `ready_for_review`; add `synchronize` to its `pull_request` types, or comment
`/wachiman review` for one push. Also check that the pull request is not a draft, a fork's, Dependabot's
or on a skipped branch prefix, and that `review_on_push` is not `false`.

### Does it read every changed line?

Not in a way anyone can verify. It reviews the files the engine selected, after dropping lockfiles,
build output, generated files and similar. It splits them into batches and asks the model to list
the files it reviewed; the engine checks the list, retries missing files once and reports the rest
as not reviewed. That is the model's report, not a measurement of lines read. Files go
to the model in an order based on their paths, which is a heuristic. See
[reviews.md](reviews.md) and [pipeline.md](pipeline.md).

### Why did my reply in a thread get no answer?

If your caller lists `pull_request_review_comment` (the templates do), your reply starts a short
thread-reply run, but only when you are the `operator`, only once the head was reviewed (a reply
within seconds of a push is answered by that push's review), and only while the pull request is under
`auto_budget_usd`. A collaborator's or a stranger's reply starts nothing. A caller written earlier
has to add the trigger ([upgrading.md](upgrading.md)). See [reviews.md](reviews.md#reply-to-a-finding).

### Wachiman posted "Not reviewed: this review would cost more than the run can spend". Why?

Before any model call, Wachiman estimates what reviewing the whole pull request would cost and
compares it with the room the run has: the smallest of `budget_usd`, what is left of
`auto_budget_usd` and the ledger's grant, less the verifier and memory reserves. When the estimate
is above the room, it reviews nothing, spends nothing and posts one comment with the estimate, the
room and the head it estimated. The operator approves a budget for that head by commenting the
command the comment gives, `/wachiman review --budget N --head <sha>`; it is offered only when `N`
is at or below `approve_max_usd` (default $20). A push cancels the approval. Or ask for part with
`/wachiman review <path>`. See [costs.md](costs.md#the-room-gate) and the
[room gate decisions](features/room-gate.md#decisions).

### What does a dry run cost?

It prints the review instead of posting it, and it still calls the model, so it can still spend
money (or use the machine's own login). The reusable workflow has no dry-run input. See
[cli.md](cli.md).

### What language are the reviews in?

English. The review prompt asks for English, and so does the question path. The path-based risk
order fits some repository layouts better than others: its defaults were taken from one project's
`ipc`, `preload` and `apps/<name>/src` layout. See [reviews.md](reviews.md).

## Quality

### How accurate is it?

This page gives no accuracy figure. Findings can be wrong. [precision.md](precision.md) describes how the project counts a finding as
correct, wrong or partly correct from the author's `Verdict:` replies, and how to run the script on
your own pull requests. Its samples are small, and one wrong finding moves a group of ten by ten
points. Judge it on your repository.

## Getting help

### Where do I report a problem?

For a vulnerability, use GitHub's private vulnerability reporting, as described in
[SECURITY.md](../SECURITY.md). It is a one-person project handled on a best-effort basis, with no
SLA. For anything else, open an issue on the repository. If a run failed, start with
[troubleshooting.md](troubleshooting.md).
