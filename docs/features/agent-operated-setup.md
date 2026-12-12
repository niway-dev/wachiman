---
title: Agent-operated setup
description: How a coding agent installs and maintains Wachiman through the CLI, with one guide, a machine-readable init result and a local dry run, never a terminal prompt nobody can see.
lastVerified: 2026-12-12
paths:
  - docs/agents.md
  - docs/agent-install.md
  - src/init/json.ts
  - src/init/args.ts
  - src/init/options.ts
---

## What it does

A person asks their coding agent to set up Wachiman. The agent reads one public guide
([agents.md](../agents.md), with the install procedure in [agent-install.md](../agent-install.md)),
asks the person the open choices in chat, and runs `wachiman` commands with explicit flags. It never
drives a terminal prompt nobody can see. `wachiman init --json` gives it one parseable result, and
`init --mode local --dry-run` lets it show the whole plan before anything is written. Running `init`
without `--json` behaves as it always did.

## How it works

1. The agent detects what it can (the repository, `git remote`, `gh api user --jq .login`) and asks the
   person only the rest. The guide maps every `init` and `setup` question to its flag or command, its
   default and its effect, and names the choices that have no flag.
2. It runs `init` with `--json` and every answer as a flag. The document `wachiman.init/1` lists each
   file with its action (`created`, `replaced`, `unchanged`, `would-create`, `would-replace`,
   `refused`) and any backup, and reports local and GitHub readiness separately with their pending
   actions: the exact `wachiman setup --profile <name> --yes --repo-dir <dir>` command, and adding the
   `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` secret. The full shape is in
   [cli.md](../cli.md#init---json).
3. For local or both, it runs the `setup` command the document names, with a profile the person chose.
4. It shows the changes and asks before each commit, push or pull request.

The guide also covers configuring, diagnosing, upgrading and uninstalling (the manual steps; there is
no `uninstall` command).

## Contracts

- **`--json` never prompts, even on a terminal.** A missing answer is a usage error printed as the
  document (`ok: false`, `error.code: "usage"`) with exit 2; with stdin closed and `--mode` missing it
  names the missing flag.
- **Stdout holds one document and nothing else,** for a result and a failure alike. Status lines go to
  stderr; a dry run's rendered workflow sits in the file entry's `content`.
- **A dry run writes nothing,** in the repository or the Wachiman home, in every mode.
- **A repeat run is idempotent:** the same `init --json` again reports every file `unchanged` and
  leaves the repository as it was.
- **`init` never logs in, binds an account without a terminal, creates a secret, commits, pushes or
  opens a pull request.**

## Decisions

- **A structured result is `init --json`, not a new `plan`/`apply` command.** It matches the commands
  that already print versioned `wachiman.<name>/1` documents (`setup --json` prints
  `wachiman.project/1`; `doctor`, `project show`, `profile list`). *Rejected:* a `plan`/`apply` pair,
  a second surface to keep in step with `init`. *Reopen when (proposed):* an agent needs to apply a
  plan computed earlier, after the repository changed.
- **`--json` never asks a question.** A JSON caller is a program; a prompt it cannot see hangs it.
  *Rejected:* prompting on a terminal anyway, which hangs an agent that runs in a pseudo-terminal.
  *Reopen when (proposed):* a JSON caller needs an interactive answer it cannot pass as a flag.
- **`--dry-run` is allowed with `--mode local`.** It previews `.wachiman.yml` and the PR template and
  writes nothing; without it an agent cannot preview a local install. This settled a conflict: the
  shipped docs and the command contract's local-mode prose said exit 2, while its flag table said exit 0. *Rejected:* keeping exit 2.
  *Reopen when (proposed):* a local dry run is found writing anything.
- **`--mode both` without a terminal keeps the hand-off to `setup`.** Binding needs an explicit
  `--profile`, which `init` does not take; the JSON names the exact `setup` command as pending, so the
  agent never reports "all set" with no binding. *Rejected:* running `setup` from `init`.
  *Reopen when (proposed):* `init` grows a `--profile` flag.
- **The agent instructions live in `docs/agents.md`,** one task-oriented page an agent reads first,
  linking to `docs/cli.md` for every flag instead of copying it. *Rejected:* website only (it can only
  point at a guide that exists in a release); `docs/cli.md` alone (a reference, not a procedure).
  *Reopen when (proposed):* the two pages drift on a flag.
- **The agent always asks before a commit, push or pull request.** `--yes` answers Wachiman's prompts,
  not this. The owner asked for it. *Rejected:* treating "install it" as permission to publish.
  *Reopen when:* the owner says otherwise.
- **The change shipped as `safe`:** a new flag and a newly accepted combination; every existing
  invocation keeps its output and exit code. *Rejected:* a feature flag, unneeded for an additive
  change. *Reopen when (proposed):* a later change alters an existing `init` output.
- **The CLI guide and CLI changes came first; the website came separately.** The website can only point
  at a guide that exists in a release. *Rejected:* one change for all four layers. Website pieces left
  for later then: `/llms.txt`, a `/cli.txt` route and the copy prompt.

## Gotchas

- The `wachiman.init/1` example in the original design (with `.github/pull_request_template.md` in
  `files` and pending text "Add the repository secret ANTHROPIC_API_KEY") was illustrative; the
  shipped document adds `telemetry` and the OAuth-token secret ([cli.md](../cli.md#init---json)).
- Failures the design guarded against: a prompt the chat user cannot see; `both` leaving the binding
  unset while the agent reports success; a dry run writing a file; status lines mixed into stdout; a
  repeat run creating a second workflow or replacing a custom one silently; `--yes` read as permission
  to publish; the guide advertising a flag the release does not have.
- Out of scope when built: an end-to-end fixture that drives a whole agent conversation, and a general
  `wachiman uninstall` command. Tracker: NIW2-868. Design history:
  [CLI and accounts design record](../research/2026-12-12-cli-and-accounts-design-record.md).
