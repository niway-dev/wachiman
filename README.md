# Wachiman

<img src="docs/assets/wachi.png" alt="Wachiman, a watchman with a cap, dark sunglasses and a smile" width="96" align="right">

Advisory code reviews by an agent CLI. Review a branch on your laptop with your own Claude
subscription, or review every pull request inside your own GitHub Actions with your own API key or Claude subscription token.
One engine, same findings either way. Wachiman never approves or blocks a merge: it warns, you
decide.

**Documentation: [wachiman.dev/docs](https://wachiman.dev/docs/what-it-is/)** ·
[npm](https://www.npmjs.com/package/wachiman) · [Changelog](CHANGELOG.md)

Wachiman (pronounced *watchman*) is named after the Peruvian *wachimán*, the street watchman who
warns you and lets you decide; the Spanish word comes from the English one.

## Contents

- [Install](#install)
- [What you can do with it](#what-you-can-do-with-it)
- [Bring your own prompt](#bring-your-own-prompt)
- [Documentation](#documentation)
- [What a pull request review looks like](#what-a-pull-request-review-looks-like)
- [What it will not do](#what-it-will-not-do)
- [The trust decision, in brief](#the-trust-decision-in-brief)
- [Providers and platforms](#providers-and-platforms)
- [Contributing](#contributing)
- [License](#license)
- [Commit messages](#commit-messages)

## Install

```sh
npm i -g wachiman      # stable 1.x line; or: bun add -g wachiman
npm i -g wachiman@next # current v2 beta; or: bun add -g wachiman@next
wachiman --version
wachiman init          # set up this project: local reviews, GitHub Actions, or both
```

Plain `npm i -g wachiman` installs the stable 1.x line from npm's `latest` tag; `wachiman@next`
installs the current v2 beta. To try the beta and run a first local review, follow
[Try the v2 beta](docs/local-review.md#try-the-v2-beta).

You need Node 20 or later and, for local reviews, Claude Code (`claude`) signed in. The package
installs [Bun](https://bun.sh) for you through its `bun` dependency (a 23 to 42 MB download); with
`--ignore-scripts` it uses a Bun already on your `PATH`. No API key is needed for local reviews.
Details, the supply-chain note and installing from a clone: [docs/local-review.md](docs/local-review.md#3-install).

`wachiman init` asks which mode you want. Local setup uses your current Claude session (or a
separate profile), checks the machine and account, and prints the first review command. GitHub
setup writes the workflow file; adding the secret and pushing the workflow stay manual steps.
See [project setup](docs/local-review.md#configure-this-project).

In every mode `init` also writes a pointer block between `<!-- wachiman:begin -->` markers in
`AGENTS.md` or `CLAUDE.md` (with no question when there is no terminal), writes `.wachiman.yml`
when you give a repository kind, and asks whether to install the PR description template (default
yes). `--no-agent-pointer --no-pr-template` leaves the workflow file as the only file it writes.
For a local-only setup that changes nothing in the repository, run `wachiman setup` instead of
`init`.

A coding agent installs it by following [docs/agent-install.md](docs/agent-install.md).

## What you can do with it

| Way | Where it runs | What you need | Guide |
| --- | --- | --- | --- |
| `wachiman local` | Your laptop, on a branch or commit; nothing is posted | Claude Code signed in; no API key | [docs/local-review.md](docs/local-review.md) |
| Reusable GitHub Actions workflow | Your repository's runners, on each pull request | A provider API key, or a Claude subscription token, as a secret | [docs/install.md](docs/install.md) |

A GitHub App is a design only; it is not implemented.

**Review your branch before you push.** `wachiman local` reviews the committed change on your
branch with your own signed-in `claude` and prints the findings in the terminal, or writes them as
Markdown or JSON. Nothing is posted, Wachiman makes no GitHub API calls (`wachiman setup` may
download ripgrep from github.com once) and sends no telemetry of its own unless you opted in (in
`wachiman init` or with `wachiman telemetry on`). It switches off Claude Code's own telemetry, error
reports, feedback survey, auto-updater and marketplace auto-install in every call (not yet verified
by a packet capture); your code goes to your configured Claude account (or, with the experimental `WACHIMAN_PROVIDER=codex`, to the signed-in [Codex](docs/providers/codex.md)). Read [docs/local-review.md](docs/local-review.md)
before running it on an employer's code.

```sh
wachiman local                                # current branch against origin's default branch
wachiman local --commit abc1234               # exactly one commit
wachiman local --from abc1234                 # that commit and everything after it
wachiman local --format markdown --output review.md
```

**Loop until clean.** `wachiman loop --base main` runs one review round per call and exits `0`
when nothing keeps it open, `10` while findings do and `11` when it stopped without converging; a
coding agent fixes between calls and the CLI never edits code ([docs/cli.md](docs/cli.md#loop)).

**Ask about a change.** `wachiman ask "<question>"` answers one question about the same local
change, grounded in its stored review when there is one; with no question it walks you through the
change ([docs/cli.md](docs/cli.md#ask)).

**See what local runs cost.** `wachiman status` shows the cost of the runs kept on this laptop
([docs/cli.md](docs/cli.md#status)); workflow runs are not in it. `wachiman dashboard` writes one
offline HTML page (or JSON) with the spend per day and repository, the findings by severity and
verdict and the loop rounds ([docs/local-dashboard.md](docs/local-dashboard.md)). Every `local`, `loop`,
`ask` and `memory seed` drafting run also writes its cost and size, never code or finding text, to a usage log on this machine; nothing is
sent ([docs/usage-log.md](docs/usage-log.md)).

**Let your coding agent run it.** `wachiman skills install` copies the `wachiman-review` agent
skill, which teaches Claude Code or Codex to pick the range from what you ask, run a local review
and present the findings, and the `wachiman-loop` skill, which fixes between loop rounds ([docs/local-review.md](docs/local-review.md#let-your-coding-agent-run-it)).

**Review every pull request in GitHub Actions.** A short caller file in your repository follows the
`@v1` tag (or pins an exact release if you want to hold a version), passes your key or subscription token and names the operator. Start with [docs/install.md](docs/install.md),
from an empty repository to a posted review; the caller file is
[`templates/wachiman-review-caller.yml`](templates/wachiman-review-caller.yml). Already copied the
engine into a repository? [docs/setup-copy.md](docs/setup-copy.md) explains how to move to the
maintained workflow.

## Bring your own prompt

If your team already has a review prompt, Wachiman can run it. The file holds the task only: what to
look for and how to judge it. Wachiman keeps the framing, the severity rules, the findings schema and
the verifier. Two ways to run it:

| `--prompt-runs` | What happens | Cost |
| --- | --- | --- |
| `beside` (default) | Your prompt runs as one more call per batch, next to Wachiman's own review. Both sets of findings are posted | One more call per batch |
| `instead` | Your prompt replaces Wachiman's own patrol task in the review call. The summary says that task did not run | No extra call |

Try it on your laptop, on your signed-in `claude`, with just a prompt file:

```sh
wachiman local --prompt ./my-prompt.md --prompt-runs instead
```

To keep it for the repository, record it in `.wachiman.yml` (init does not create the prompt file):

```sh
wachiman init --mode local --project-kind single --prompt ./my-prompt.md --prompt-runs instead
```

**GitHub Actions reads the prompt from the pull request's base commit**, never from the pull request
itself, so a pull request cannot rewrite its own reviewer. Commit the prompt file and the `prompt` setting,
and merge them; the flag `--prompt` is for your laptop only. Details: [own prompt](docs/features/own-prompt.md)
and [the `prompt` key](docs/configuration.md#the-settings-file-wachimanyml). Nothing runs unless you set it.

## Documentation

[Engineering principles](docs/principles/README.md) explain the ideas behind the reviewer,
their external sources, the evidence expected of changes, and the boundary between current
behavior and proposed review memory.

The guides are published at **[wachiman.dev/docs](https://wachiman.dev/docs/what-it-is/)**. The
same material, in this repository:

| I want to… | Read |
| --- | --- |
| Get a first review on a repository | [docs/install.md](docs/install.md) |
| Have my coding agent install Wachiman | [docs/agent-install.md](docs/agent-install.md) |
| Have my coding agent configure, diagnose, upgrade or remove it from chat | [docs/agents.md](docs/agents.md) |
| Know what I am trusting, and what is unverified | [SECURITY.md](SECURITY.md) |
| Look up an input, a default or an environment setting | [docs/configuration.md](docs/configuration.md) |
| Find out why there was no review, or an error | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Ask for reviews, scope them, read the results | [docs/reviews.md](docs/reviews.md) |
| Understand what a run can cost and what coverage means | [docs/costs.md](docs/costs.md) |
| Read the PR Confidence grade in a description (trial) | [docs/pr-confidence.md](docs/pr-confidence.md) |
| Tell the reviewer what matters in my repository | [docs/review-policy.md](docs/review-policy.md) |
| Adopt a new release, or roll one back | [docs/upgrading.md](docs/upgrading.md) |
| Turn it off and remove it | [docs/uninstall.md](docs/uninstall.md) |
| What it installs, runs, reads, writes and sends, to check the code against | [docs/on-your-machine.md](docs/on-your-machine.md) |
| Quick answers and limitations | [docs/faq.md](docs/faq.md) |
| Run the engine from the command line | [docs/cli.md](docs/cli.md) |
| Review a branch on my laptop, on my own Claude subscription | [docs/local-review.md](docs/local-review.md) |
| See the spend, findings and loops of my local reviews on one page | [docs/local-dashboard.md](docs/local-dashboard.md) |
| Know what the always-on local usage log stores, and how to forget it | [docs/usage-log.md](docs/usage-log.md) |
| Give every pull request the same description template, and check it | [docs/pr-template.md](docs/pr-template.md) |
| See what a provider adapter runs and inherits | [docs/providers/claude-code.md](docs/providers/claude-code.md), [docs/providers/codex.md](docs/providers/codex.md) |
| Move from a copied installation | [docs/setup-copy.md](docs/setup-copy.md) |
| Understand how a review is built | [docs/pipeline.md](docs/pipeline.md) |
| Measure false positives | [docs/precision.md](docs/precision.md) |
| See how it compares with Pullfrog and CodeRabbit | [wachiman-benchmarks](https://github.com/niway-dev/wachiman-benchmarks) |
| See what changed in a release | [CHANGELOG.md](CHANGELOG.md) |
| Cut a release (maintainers) | [docs/releasing.md](docs/releasing.md) |

Design decisions are recorded in the `## Decisions` section of each [feature doc](docs/features/), starting with
[distribution and trust](docs/architecture.md) and
[TypeScript on Bun, no libraries unless the owner asks for one](docs/features/runtime-and-dependencies.md).

## What a pull request review looks like

A GitHub Actions workflow that reads a pull request and posts one GitHub review on it. Each
finding is an inline comment on its line, labelled with a severity (when to act: Blocker, Fix,
Consider) and a topic (what it is about: bug, docs, security…), for example `🟠📝 Fix · docs`.
Information that asks for no reply, such as a notice that the pull request edits a decision
record, goes in the review body. Every comment opens with "👮 **Wachiman**".

- **It runs in your repository.** The workflow runs on your runners and spends your own provider
  key. This project operates no service that receives your code or your key.
- **It is advisory.** The review is posted as a plain comment review. It never approves,
  requests changes or blocks a merge, and "Blocker" is a label on a comment, not a status
  GitHub enforces.
- **It starts on a pull request and on request.** It reviews when a pull request opens or leaves
  draft, and, if your caller lists `synchronize`, on each push (only the new commits). The operator
  you name can comment `/wachiman review` to ask for another review of what changed, or any other
  `/wachiman …` text to ask a question. An answer reads the latest review and checks its file and
  line references against the pull request's head. `/wachiman` alone, or `/wachiman explain`, gets
  a walkthrough of the change. A reply the operator writes in a review thread gets an answer
  without a push. All automatic runs on one pull request together stop at $20 by default
  (`auto_budget_usd`, a safety fuse), and a repository starts at most 20 automatic runs a day
  (`max_daily_runs`); `/wachiman review` is not limited by either. Only the operator can ask by default. A
  collaborator can be allowed to ask too (set the `askers` input to `write`; their questions then
  share a ceiling of $3 per pull request, `ask_ceiling_usd`). Details: [docs/reviews.md](docs/reviews.md).
- **Large pull requests are reviewed in batches**, riskiest files first (the risk is a score
  computed from file paths, not a reading of the code). Each batch is one agent call with a
  spend limit. What that limit does and does not guarantee, and what "all files reviewed"
  establishes, is in [docs/costs.md](docs/costs.md).

## What it will not do

- It does not approve, request changes, gate a merge or replace a human review.
- It does not run your code or tests. In the Claude Code workflow the agent is started with
  read-only tools and no shell; that is a tested configuration, not a sandbox
  ([SECURITY.md](SECURITY.md)).
- It does not check every changed file in every case: lockfiles, build output and generated files
  are dropped first (a changed `bun.lock` or `package-lock.json` can still get a check with no model
  call, see [`review.lockfile_check`](docs/configuration.md#the-lockfile-check-reviewlockfile_check)),
  and coverage is what the model reports per file. If some files are not
  reviewed, the first line of the review says so.
- It is not a sandbox, and it is not a tool for reviewing code from people you do not trust (see
  below).

## The trust decision, in brief

Installing it gives a workflow your model API key and read access to your pull requests. Before
you do:

- **Everyone who can push a branch to the repository must be someone you trust with the key.** On
  a pull request GitHub runs the workflow file from the pull request's own branch, so a person
  who can push can change the workflow and read the key. Nothing in this tool defends against
  that. Fork pull requests are skipped.
- **Your code goes to the model provider.** The review sends the pull request's diff, and the
  files the agent chooses to read, to the provider you configured (Anthropic, for Claude Code)
  from your runner.
- **What it does on your machine is listed.** Every program it starts, file it writes and network
  destination, each with the file that shows it, is on
  [docs/on-your-machine.md](docs/on-your-machine.md); a test fails when a source file with a network
  call site, or a URL host, is not on the page (it checks per file, not per call). Ask your own agent to check the code against it.
- **The ref you name decides what runs with your key.** The default is `@v1`, which runs each new stable 1.x release; an exact tag or a commit SHA holds one version. See
  [docs/install.md](docs/install.md#what-pinning-a-version-does-and-does-not-guarantee).

This is not a sandbox. What is enforced, what the tests show and what is still unverified:
[SECURITY.md](SECURITY.md).

## Providers and platforms

The current release is on [npm](https://www.npmjs.com/package/wachiman) and in
[CHANGELOG.md](CHANGELOG.md). The command-line contract ([docs/cli.md](docs/cli.md)) and the
provider adapter boundary are in place. `.github/claude-review.md`, `/wachi` and the `@claude` mention are still
read with a notice. The `CLAUDE_REVIEW_*` variables were removed in v2.0.0; see [docs/upgrading.md](docs/upgrading.md#upgrading-from-v1-to-v2) for the v1 to v2 steps.

- **Claude Code** (`claude -p`) is the provider the reusable workflow installs and runs, with
  `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` to run on a Claude subscription
  ([docs/providers/claude-code.md](docs/providers/claude-code.md)).
- **Codex CLI** (`codex exec`, for OpenAI models) is a second adapter, available only from the
  command line. The reusable workflow does not install it or pass an OpenAI key
  ([docs/providers/codex.md](docs/providers/codex.md)).
- **npm releases:** version 1.10.0 was published by hand, without a provenance statement; the
  release workflow publishes later versions with one.
- **Platforms:** macOS and Linux are covered by CI. Windows (Git Bash, PowerShell) is not tested
  in CI and is expected to work wherever Node and Bun run.

## Contributing

Pull requests are welcome. Open an issue first for anything beyond a typo or a documentation fix,
and read [CONTRIBUTING.md](CONTRIBUTING.md). There is no contributor license agreement to sign:
under Apache 2.0 section 5, what you submit for inclusion is licensed under Apache 2.0 by the act
of submitting it. Bugs and questions go to
[GitHub Issues](https://github.com/niway-dev/wachiman/issues); security reports go through GitHub's
private vulnerability reporting (see [SECURITY.md](SECURITY.md)).

## License

Wachiman is **open source**. Starting with v2.0.0 it is licensed under the
[Apache License, Version 2.0](LICENSE) (`Apache-2.0`), an
[OSI-approved](https://opensource.org/license/apache-2-0) license. Copyright 2026 Niway S.A.C.

- **You may** use it for any purpose, commercial or not: run it on your own repositories and in
  your company, read and modify it, fork it, redistribute it, build a product or a hosted service
  on it, and use it to give professional services to a client.
- **You get a patent grant.** Section 3 is an express, royalty-free patent license from every
  contributor, and it ends only for a party that starts patent litigation over the Work.
- **What you must do when you redistribute:** keep the license, the copyright notices and the
  attribution notices, and state what you changed (section 4). Nothing has to be sent to NIWAY.
- **Name and logo:** section 6 grants no trademark rights. See [TRADEMARKS.md](TRADEMARKS.md).
- **Bundled third-party code:** the Reylo portions bundled in `src/usage/generated/` are MIT-licensed; see [reylo.LICENSE](src/usage/generated/reylo.LICENSE).
- **No commercial license needed.** There is nothing to buy and nothing to ask for. Write to
  contact@niway.com only for support, partnership or trademark permission.

### Why this license

Wachiman runs in your own CI or on your own machine, with your own key, and the whole point is that
you can read what runs beside that key. Apache 2.0 removes every reason to hesitate:

- **Zero-friction adoption.** A solo developer can fork it on a Saturday, and a company whose
  policy admits only OSI-approved licenses can adopt it without asking its legal team. Neither has
  to reason about what counts as a competing use.
- **An express patent grant.** Section 3 is a patent license from every contributor, which MIT and
  BSD leave implicit. That is what makes Apache 2.0 the license most enterprise policies name as
  pre-approved.
- **No CLA gate on contributions.** Section 5 licenses an inbound contribution under the same terms
  as the project, so an outside pull request needs no separate agreement and no signature chase
  (this is the "inbound equals outbound" rule). The draft agreement that used to block outside
  pull requests is retired; see [CLA.md](CLA.md).
- **The name is still protected.** Section 6 grants no right to the trademarks, so a fork may use
  the code and may not call itself Wachiman. [TRADEMARKS.md](TRADEMARKS.md) says what is and is not
  allowed.

What the change costs, accepted with it:

- **Anyone may offer a competing hosted or packaged service** built from this code, including a
  paid one. The license reserves nothing against it. The project's answer is the product and the
  name, not the license.
- **It cannot be taken back.** Every version published under Apache 2.0 stays under Apache 2.0 for
  everyone who received it. A later relicense could only apply to versions published after it, and
  would need every contributor's agreement.

The choice is reopened when a competitor ships a hosted Wachiman that the trademark policy cannot
reach and that measurably takes the project's users, and the owner is willing to accept the
adoption cost of a source-available license for versions after that point.

### Licensing history

Three licenses have applied, and each version keeps the one it was published under. Rights already
granted are never withdrawn.

| Versions | License |
| --- | --- |
| v1.0.0 – v1.3.0, and every commit before the 2026-11-01 license change | GNU AGPL version 3 or any later version |
| v1.4.0 – v1.27.0, every later 1.x release, and the v2.0.0 beta prereleases | [Functional Source License 1.1, ALv2 Future License](https://fsl.software/) (`FSL-1.1-ALv2`); each of those versions also becomes available under Apache 2.0 two years after it was made available |
| v2.0.0 and later, and the current `main` | **Apache License, Version 2.0** (`Apache-2.0`) |

The `LICENSE` file inside each release tag is the authority for that release. The AGPL releases said
"version 3 … or any later version" in `LICENSE` while their `package.json` said `AGPL-3.0-only`. The
FSL releases keep their two-year conversion to Apache 2.0, which is now moot for anyone who takes
v2.0.0 or later instead.

When the license changed to Apache 2.0, every pull request in the repository's history was the
maintainer's own apart from three Dependabot bumps of workflow actions, so the change needed nobody
else's consent. Relicensing to a permissive license takes nothing away from anyone in any case.

`LICENSE` is verbatim: the official Apache License 2.0 text, with the appendix's boilerplate notice
filled in with the copyright owner and year and no other word changed. The licensing history lives
here and in the changelog, never in `LICENSE`.

Benchmark reports and the review dataset live in
[niway-dev/wachiman-benchmarks](https://github.com/niway-dev/wachiman-benchmarks); they moved there
from `docs/benchmark/` on 2026-11-02. Quoted third-party text in them, and in this repository's
history, belongs to its authors and is reproduced for research and comparison; it is not covered by
the license above.

## Commit messages

Releases and the changelog are generated from commit messages, so pull request titles (squash
merges use them) follow [Conventional Commits](https://www.conventionalcommits.org/):
`feat:` is a minor release, `fix:` and `perf:` a patch, `feat!:` or a `BREAKING CHANGE:` footer a
major one. `docs:`, `test:`, `ci:`, `build:`, `chore:` and `style:` appear in no release notes.
Release pull requests are titled `chore: release X.Y.Z`.
