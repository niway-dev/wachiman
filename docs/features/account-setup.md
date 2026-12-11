---
title: Account setup
description: How setup, profile and project create, register and bind Claude Code accounts, and how the shared account store is written safely.
lastVerified: 2026-12-11
paths:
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

## Decisions

- **A stale lock is never removed automatically.** Only its owner knows whether a lock is live, and
  taking a live writer's lock loses its entry. *Rejected:* removing a lock by age or process id,
  which can take a live writer's lock and lose its entry. *Reopen when:* crashed writers leave locks
  often enough that the manual step becomes a routine support request.
- **Creating a profile is a choice made in the wizard, never by a flag-only setup.** A profile
  created or registered in the wrong place starts a sign-in nobody chose. *Rejected:* `setup --profile`
  creating a profile when the name is unknown, or picking the first profile without a terminal (both
  exit 2 instead). *Reopen when:* onboarding measurably stalls at the profile step.

## Gotchas

- `profile list` shows `~/.claude-<name>` directories in your home as external candidates. They are
  not used until registered.
- `--setup-profile` is an alias of `profile create`; it still works and stays out of the root help.
