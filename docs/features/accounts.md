---
title: Account profiles
description: Named Claude Code accounts and the local provider/role registry kept in the home config and bound per repository, with fixed precedence and no fallback when the chosen account fails.
lastVerified: 2026-12-22
paths:
  - src/accounts
  - src/profiles.ts
---

## What it does

A profile names one Claude Code account that a local review may use. It is either a managed
directory Wachiman creates (`managed`), or a configuration directory you already use, with an
optional `claude` binary (`external`). `wachiman setup` binds a repository to a profile, and
`wachiman profile` and `wachiman project` manage and inspect them. The commands, flags and the
account rule for `local` are in [cli.md](../cli.md); this page keeps the rules behind them.

The same `<home>/config.json` (`version: 1`) also holds the additive local provider registry:
optional `providers` (registered local providers), `roles` (`verifier`, `squadSpecialist`, `k9`)
and `fallback` (`{ provider, model?, effort? }`). These fields never come from `.wachiman.yml`;
`local` resolves whole-role precedence (explicit env > `config.json roles` > primary), checks
provider membership in `resolveLocalRoles`, and reruns a `quota` stop once on an explicitly
configured different `fallback`. They are described with the provider rules in
[model providers](providers.md#local-role-routing-and-the-home-provider-registry).

## How it works

1. Profiles, the default and the bindings live in `<home>/config.json` (`version: 1`). The home is
   `~/.wachiman`, or the absolute `WACHIMAN_HOME`.
2. A binding is keyed by the repository key: the origin URL without credentials, hashed, or the git
   common directory when there is no origin. Clones and worktrees of one origin share it.
3. Precedence: `--profile`, the binding, `WACHIMAN_PROFILE`, the configured default, then the
   built-in `default` (your own `claude`). Only the first rung that has a value is resolved.
4. The resolved profile gives a directory and an optional binary. Before any model call, `local`
   runs `claude --version` and `claude auth status` in that account's environment, each with a
   15 second timeout and a 64 KB output cap. The sign-in must be `claude.ai`, and `auth status` must
   report a `configDirectory` equal to the profile's directory. A binary that omits it leaves the
   profile `unverified`, which fails both `local` and `doctor`.
5. Stderr names the profile, its kind, the rung that chose it and any lower rung it overrode.
6. `setup`, `profile` and `project` create, bind and inspect profiles ([account setup](account-setup.md)).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--profile <name>` | unset | First rung, one run | Overrides the binding and every lower rung | Not planned |
| `WACHIMAN_PROFILE` | unset | Below the binding and above the configured default | Chooses the account when no flag or binding does | Not planned |
| `WACHIMAN_HOME` | `~/.wachiman` | Must be absolute; read by every command | Moves the config, the lock, managed directories and the history | Not planned |

## Contracts

- **Nothing in the reviewed repository chooses an account or a binary.** No committed file is read
  for either. The root `.wachiman.yml` never selects a profile, provider, role or fallback
  ([repository settings](repository-settings.md)).
- **No account fallback.** A rung that does not resolve (a missing profile, a refused directory, an
  unconfirmed sign-in, or a `configDirectory` that differs from the profile's) stops `local` with
  exit 2 before any model call. A corrupt config is an error, never an empty store. Claude
  account/key errors (`ANTHROPIC_API_KEY` on Claude Code, bad `--profile`, corrupt `config.json`,
  failed confirmation) never degrade to another provider. A configured `fallback` in `config.json`
  is a separate, explicit run-level quota rerun of the primary provider, not an account fallback.
- **Strict shape, late provider membership.** `providers`, `roles` and `fallback` are optional
  additive fields of `version: 1`, so existing files are 100% valid. Shape and unknown nested keys
  are validated in `problemOf`; whether a named provider is registered in `providers` or equals the
  primary is checked by `resolveLocalRoles` when a local review resolves roles, throwing
  `UsageError` naming the field so `profile`/`project` recovery commands are never bricked.
  Config-sourced verifier models carry source `"home"` and config-sourced specialist effort is
  explicit, so `.wachiman.yml` and adaptive effort never overwrite them.
- **Credentials are never read.** Wachiman does not open `.credentials.json`, `.claude.json` or the
  keychain. Its only account check is `claude auth status`. Inside a managed directory it reads
  `settings.json` for hooks and MCP servers; inside an external one it reads no file.
- **Output stays bounded.** Wachiman never prints account emails or the raw `auth status` JSON. It
  prints only the exit code, the `authMethod`, the directory verdict and the Claude Code version.
- **Managed directories must be bare.** A managed directory with hooks or MCP servers in its
  `settings.json` is refused for `local`. An external directory is used as it is, with a stderr
  note that its plugins are untested.
- **The `/1` result keeps its profile values:** a managed profile reports `provider.profile: isolated`,
  an external profile or the built-in default reports `default` (`src/local.ts`); the named account
  appears only in `/2` ([record](../research/2026-12-11-accounts-record.md#what-a-profile-does-to-the-result-format)).
- **Registering and removing a profile:** what `profile add` accepts as a directory or a binary, and what
  `profile remove` deletes, are in [account setup](account-setup.md#contracts).

## Decisions

- **Profiles and bindings live in the home directory, keyed by repository identity.** A binding must
  survive clones and worktrees, and a repository must never name a binary. *Rejected:* bindings keyed
  by checkout path (lost when a checkout moves, one per worktree); a committed profile file (an
  untrusted branch could pick the binary, and workstation paths would leak). *Reopen when:* a second
  person needs one home directory, or a team asks for a shared account map in the repository.
- **Precedence puts the binding above the environment.** A deliberate choice in the repository beats
  an exported variable that is easy to forget. *Rejected:* environment above binding, because an
  exported name could send an employer's code to a personal account. *Reopen when:*
  a real run is blocked by a binding that a user cannot remove from the command line.
- **The home config is also the local provider registry, outside profile precedence and
  repository control.** `providers`, `roles` and `fallback` sit beside profiles and bindings with
  whole-role precedence (explicit env > `config.json roles` > primary); config-sourced verifier
  models carry source `"home"` so `.wachiman.yml` cannot overwrite them. *Rejected:* provider
  routing or presets in `.wachiman.yml` (an untrusted repository choosing a provider or binary);
  membership checks inside `problemOf` (they would block repairs when `primary` is unknown);
  baking `deep-pair`/`quota-saver` defaults before the 15-PR benchmark. *Reopen when:* benchmark
  results establish preset defaults or a CLI setup writer is wanted.
- **Primary quota failover is explicit and one-shot.** When `config.json` names a `fallback`
  provider different from the primary and `runLocal` stops with `quota`, it warns loudly and
  reruns once on a fresh session with recomputed defaults and no nested fallback; without
  `fallback` the partial review is returned unchanged. *Rejected:* automatic failover to an
  unconfigured provider or key; retrying inside the engine's concurrent batch scheduler; mutating
  Claude account resolution. *Reopen when:* a user needs failover beyond one quota rerun or on
  other stop reasons.
- **A failing rung stops the run.** A silent fallback is exactly how code reaches the wrong account.
  *Rejected:* falling back to `default`. *Reopen when:* a case appears where stopping loses work and a fallback
  is shown to be safe.
- **External directories are used in place.** On macOS the keychain entry is tied to the path, so a
  move signs the account out. *Rejected:* copying or moving a populated directory into the home.
  *Reopen when:* Claude Code stores sign-in in a location that survives a move.
- **Wachiman confirms an account with `claude auth status` only.** That is the sign-in boundary the
  provider's terms draw for third-party tools. *Rejected:* reading the credential or account files to
  confirm the account. This follows the terms' boundary; it claims no blanket approval for the product or
  for any volume. *Reopen when:* `auth status` stops reporting `authMethod` or `configDirectory` (then
  strictness is reconsidered, never silently loosened), or the terms change.
  Evidence: [record](../research/2026-12-11-accounts-record.md#the-providers-terms).
- **No environment variable names a binary.** A variable that names an executable is a path injection
  surface with no owner, so only `profile add` or `setup` store a `binary`. *Rejected:* a
  `WACHIMAN_CLAUDE_BIN` variable; a shell function, alias or wrapper script as the binary. *Reopen when:*
  a supported install puts `claude` where no absolute path can name it.
  Evidence: [record](../research/2026-12-11-accounts-record.md#no-environment-variable-names-a-binary).
- **External directories are used as they are, never inspected.** Every real work directory is populated,
  the hardening flags apply to every review, and the report does not call an external profile isolated.
  *Rejected:* refusing populated external directories (would refuse every real one). *Reopen when:* the
  populated-home harness shows a customisation reaching a review.
  Evidence: [record](../research/2026-12-11-accounts-record.md#external-directories-are-not-inspected).

## Gotchas

- Only `wachiman local` reads stored role routing (`providers`, `roles`, `fallback`) from
  `config.json`; `wachiman ask` and `memory seed` tolerate a corrupt config file or an unusable
  `WACHIMAN_HOME`, just as they did before role routing read that home.
- The header comment of `src/profiles.ts` describes a `default` and `isolated` pair. Its
  managed-directory helpers (`profileDir`, `inspectIsolatedProfile`, `setupProfile`) are what `local`,
  `doctor` and `setup` still call; the header is out of date, the code is not.
- A binding to a deleted profile is not repaired by falling back. `project show` shows it, and
  `profile remove` drops every binding that names the profile.
- A `claude` binary too old to report `configDirectory` leaves every profile on it `unverified`, so it
  cannot run reviews until `claude` is upgraded ([record](../research/2026-12-11-accounts-record.md#older-claude-binaries)).
- `local` refuses to start when `ANTHROPIC_API_KEY` is set, so the account rule never sees an API key.
- A managed directory must not move either: the sign-in is keyed to its path, and Wachiman sets
  `CLAUDE_CONFIG_DIR` itself because a shell function can override an inherited one
  ([record](../research/2026-12-11-local-review-record.md#the-isolated-profiles-directory)).
- If the populated-home harness ever shows customisations reaching a review, shrink the isolation claim
  or require a dedicated directory ([record](../research/2026-12-11-local-review-record.md#if-the-populated-home-harness-fails)).
