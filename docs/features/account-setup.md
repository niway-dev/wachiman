---
title: Account setup
description: How init, setup, profile and project create, register and bind Claude Code accounts, how onboarding ends with readiness and the next command, and how the shared account store is written safely.
lastVerified: 2026-12-12
paths:
  - src/init/run.ts
  - src/init/prompt.ts
  - src/setup
  - src/wizard
  - src/accounts/commands.ts
  - src/accounts/config.ts
---

## What it does

`wachiman setup` binds the current repository to a Claude Code account, `wachiman profile` creates,
registers, signs in and removes profiles, and `wachiman project` shows or removes a binding. Which
profile a review then uses, and how it is confirmed, is in [account profiles](accounts.md). The
commands and flags are in [cli.md](../cli.md).

## How it works

1. `setup` on a terminal runs the wizard: project, Claude account, checks. The wizard can create a
   managed profile or register an existing directory, and saves that profile with the binding in
   one locked write. With `--profile <name>` the setup writes only the binding, for a profile that
   already resolves, and prints the doctor summary. If the account is still signed out after the
   sign-in offer, the binding stays saved, `setup` prints the sign-in command, and it exits with the
   doctor's code (1 when a required check fails).
2. `profile create` makes a managed directory and starts `claude` in it. `profile login` starts the
   official `claude` in the profile's directory, from an empty temporary folder, and never reads
   the outcome.
3. Writes take `config.json.lock` (created exclusively, waits up to 5 seconds), write a temporary
   file, then rename it over `config.json` with mode `0600`. Two concurrent `setup` runs keep both entries.
4. `wachiman init` is the guided entry point; `setup` stays a command of its own. `init` checks the Git
   worktree before any question (a subdirectory, a linked worktree, a repository without an origin and a
   path with spaces are supported; a non-Git target fails first), asks for local reviews, GitHub reviews or
   both, and then only what that mode needs: local picks an account, GitHub collects operator and workflow
   settings, both asks both. Local setup runs in the same process with the same prompter
   (`src/init/run.ts`), with no second invitation. From a subdirectory the workflow goes to the worktree root.
5. The account step lists "Use my current Claude session" (the built-in `default`, "Shares your normal
   Claude settings.") first, then the existing profiles, Claude directories found in the home, "Create a new
   isolated profile" and "Register an existing Claude configuration directory" (`src/setup/prompt.ts`).
   Enter picks the repository's current binding, else the global default, else the current session.
6. Each stage prints `Step i/n` with the total of the chosen route; supplied flags never inflate the count
   (`src/wizard/prompt.ts`). Prompts go to stderr and machine results to stdout.
7. The end is a short result: what was saved, local readiness from the doctor checks, the workflow state,
   the manual GitHub actions (the repository secret and submitting the workflow) listed as pending, and the
   exact next command. Without a terminal, `--yes`, JSON output, missing-value errors and the dry run keep
   their documented behavior; a dry run never starts a sign-in or setup.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `setup --profile <name>` | unset | One run of `setup` | Writes only the binding, for a profile that already resolves | Not planned |
| `--setup-profile` | unset | Alias of `profile create`, kept out of the root help | Same as `profile create` | When no caller uses it |

## Contracts

- **Writes refuse symlinks.** A symlinked `config.json` is refused, and a lock held by another
  process is reported with its owner; Wachiman does not remove a lock it does not own.
- **`profile add` checks what it stores.** An external directory must be absolute (a leading `~` is
  expanded), existing, a directory, and not under the Wachiman home; Wachiman never writes into it.
- **Only a deliberate command stores a binary.** `profile add` or `setup` store it, and it must be an
  absolute, existing, executable regular file, not a `.cmd`, `.bat` or `.ps1` shim (on Windows, an
  `.exe`). It is checked when stored and again at run time (`binaryProblem`).
- **`profile remove` never deletes an external directory**, and a managed one only with `--delete-dir`.
- **A signed-out profile stays repairable:** `profile login` works on it, and `setup` may save a
  signed-out binding and end with exit 1 and the repair command.
- **Separate writes, reported truthfully.** The workflow file and the account binding are separate
  writes, each previewed before its own confirmation. A cancel before any write changes nothing; after one,
  the run says what stays ("... was written before setup was cancelled and stays in place"). Cancel exits 130.
- **A suggested command is text, never run.** `src/wizard/command.ts` quotes it for POSIX or PowerShell
  (PowerShell doubles the ASCII quote and the four typographic single quotes its tokenizer treats as
  delimiters) and leaves out `--repo-dir` when already inside the target worktree.
- **The selector never changes account precedence** and never substitutes another account when
  confirmation fails.

## Decisions

- **A stale lock is never removed automatically.** Only its owner knows whether a lock is live, and
  taking a live writer's lock loses its entry. *Rejected:* removing a lock by age or process id,
  which can take a live writer's lock and lose its entry. *Reopen when:* crashed writers leave locks
  often enough that the manual step becomes a routine support request.
- **Creating a profile is a choice made in the wizard, never by a flag-only setup.** A profile
  created or registered in the wrong place starts a sign-in nobody chose. *Rejected:* `setup --profile`
  creating a profile when the name is unknown, or picking the first profile without a terminal (both
  exit 2 instead). *Reopen when:* onboarding measurably stalls at the profile step.
- **The current Claude session is the fresh-home default.** A first-time user should not need to know
  their Claude configuration directory; an existing binding or global default still wins. It shares the
  person's normal Claude settings, and the row says so. *Rejected:* changing the `profile list` JSON to add
  the row. *Reopen when (proposed):* sharing normal Claude settings causes support requests.
- **One continuous flow, never one transaction.** `init` reuses setup's resolvers instead of a second
  configuration path, and a sign-in, a directory and a workflow cannot be rolled back together.
  *Rejected:* describing the whole wizard as atomic. *Reopen when (proposed):* a stage gains a rollback.
- **Readiness comes from the doctor checks, not from a saved binding.** A saved binding and a failed
  required check are shown as two facts, and the doctor's exit code is kept. Remote GitHub readiness is
  never claimed. *Reopen when (proposed):* the doctor can check the remote secret and workflow.
- **Native Windows is unverified, and there is no Windows executable.** The PowerShell strings are
  generated and tested as literals, not run in PowerShell. *Reopen when:* native Windows becomes a release
  gate (then a scoped follow-up with its own runtime evidence). Evidence:
  [record](../research/2026-12-12-account-setup-record.md).

## Gotchas

- `profile list` shows `~/.claude-<name>` directories in your home as external candidates. They are
  not used until registered.
- `--setup-profile` is an alias of `profile create`; it still works and stays out of the root help.
