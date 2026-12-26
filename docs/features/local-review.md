---
title: Local review
description: "wachiman local" reviews a branch or the working tree on the developer's own signed-in claude, through the same review core as the Actions review, with nothing posted.
lastVerified: 2026-12-26
paths:
  - src/local.ts
  - src/connectors/local-git.ts
  - src/connectors/working-tree.ts
  - src/providers/claude-code.ts
  - src/exec/sandbox.ts
---

## What it does

`wachiman local` reviews the committed range of the checked-out branch, or the tracked working-tree
changes with `--working-tree`, and prints the result or writes it as Markdown or JSON. It runs on the
`claude` the developer is signed in to, so no API key or GitHub token is needed, and nothing is posted.
Usage and flags are in [local-review.md](../local-review.md); this page keeps the rules that keep it safe.

## How it works

1. The `local-git` connector computes the merge-base of the base and `HEAD` and reads the diff with
   pinned `git diff` flags (`DIFF` and `PATCH` in `src/connectors/local-git.ts`). With
   `--input <file> --repo-dir <clone>`, a `ReviewInput` file replaces this step (`readInputFile` in `src/local.ts`).
2. Instructions are read from the merge-base commit, as in GitHub mode
   ([repository settings](repository-settings.md)).
3. The change is snapshotted: committed heads come from git objects, working-tree reviews through a
   temporary index (`src/connectors/working-tree.ts`), so later edits cannot change the review.
4. The provider is the Claude Code adapter in `subscription` mode (`src/providers/claude-code.ts`), whose
   account `src/local.ts` resolves (a managed profile, an external profile or the default), or, with
   `WACHIMAN_PROVIDER=codex`, the signed-in Codex ([local review on Codex](local-codex.md)).
5. `reviewChange` runs the shared core ([the review core](../pipeline.md#the-review-core-and-its-ports)),
   and a sink prints the `ReviewResult` (`src/formats.ts`, schemas in [docs/formats](../formats/README.md)).
6. A run with `--history` also compares its findings with other local runs ([history](history.md)).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--working-tree staged\|all` | Off: the committed range | Excludes `--base`, `--from` and `--commit` | `staged` is the index against `HEAD`; `all` adds unstaged edits and deletions of tracked paths. Untracked and ignored files are never read. The JSON result is `/2` | Not planned |
| `--profile <name>` | Default account | Flag, then the repository's binding, then `WACHIMAN_PROFILE`, then the stored default (`src/accounts/resolve.ts`) | Chooses which Claude Code profile the calls use; a managed profile must hold only a sign-in | Not planned |
| `WACHIMAN_PROVIDER=codex` | `claude-code` | Refused with `--profile`; the sign-in is the developer's `codex` | Runs the same core on the signed-in Codex CLI instead of `claude` ([local review on Codex](local-codex.md)) | Not planned |

## Contracts

- **Subscription only, never a key:** with `ANTHROPIC_API_KEY` set, the local run exits with a usage
  error before any call (`SUBSCRIPTION_KEY_REFUSAL` in `src/local.ts`). The variable is also removed
  from the child environment, so it is never a fallback.
- **Wachiman does not touch the Claude sign-in:** the child environment keeps `HOME`, `USER` and the
  locale, sets the telemetry switches and never adds `CLAUDE_CODE_OAUTH_TOKEN` (only CI `oauth-token`
  mode does). The adapter [removes temporary sessions](../providers/claude-code.md#when-the-turn-cap-stops-a-call)
  after each call. The calls never pass `--bare` because it skips
  keychain reads, so a macOS Keychain sign-in would not be found ([Claude Code provider](../providers/claude-code.md)).
- **No GitHub call by construction:** neither `src/local.ts` nor the core builds a `gh` function.
  `wachiman setup` may download ripgrep once; that is outside the review.
- **Telemetry needs a stored yes:** a usage summary is sent only after opt-in, never for an interrupted run (`src/telemetry/report.ts`).
- **A managed profile is only a sign-in:** a populated one (hooks, MCP servers, plugins, customisation
  files) is refused before any call (`inspectIsolatedProfile` in `src/profiles.ts`). An external
  profile runs with a warning, because its plugins could reach the review.
- **The reviewed repository is untrusted input:** calls use `--restricted`, `--strict-mcp-config` and
  an explicit tool list with no `Bash` unless a check needs it. Capture runs no configured filters,
  hooks, fsmonitor, external diff or textconv.
- **The real checkout is not written:** a working-tree capture reads the index from a copy in a
  temporary directory. A change to the index, `HEAD` or a tracked file during capture aborts with a
  retry message. Split indexes, unmerged paths, submodules and non-UTF-8 paths are refused.
- **Cost is an estimate:** `--max-budget-usd` guards it, and calls, turns and time bound the run. A usage
  limit or sign-in stop ends with a partial report listing what was not reviewed; it never waits for a reset.
- **The core and its formats** are shared with the Actions review: see [review core](review-core.md).

## Decisions

- **The local provider is the subscription mode of the existing adapter, never a token reader.**
  Claude Code's terms forbid third parties from intermediating sign-in tokens, and the binary already
  runs, so Wachiman only launches it. *Rejected:* reading the OAuth token and calling the API directly
  (against the terms, and unnecessary); falling back to a key when one is present (billed to whoever
  owns the key, on code that owner may not have approved). *Reopen when:* Anthropic changes the terms
  for subscription use of the binary.
- **A key in the environment stops the local run.** A key silently changes who pays and whose account
  the code goes to. *Rejected:* using the key when present (silent billing); ignoring it (the user may
  not notice which account was called). *Reopen when:* a developer needs a key for a reason the
  subscription cannot serve, which means a separate, named mode.
- **Committed review by default; working tree by explicit snapshot.** A branch is stable. Live edits
  need a capture isolated from the checkout, so `staged` and `all` read through a temporary index.
  *Rejected:* reading the working tree directly (the diff and the files the agent reads would disagree
  during a 10-minute review); untracked files (their set is not pinned by the index). *Reopen when:* a
  user needs untracked files reviewed, which needs its own rule for what "untracked" means.
- **Reviews run on request, never on every save.** A subscription is bounded by the plan's limits,
  not dollars, and a many-batch run is already heavier than "ordinary, individual usage". Local is the
  review before the pull request on the author's account; CI stays the record on the pull request for
  everyone; where CI is not allowed, local is the whole product. The tool cannot check the account's
  terms or training setting, so the guide explains them. *Rejected:* a watch mode or review on save
  (spends the plan in the background). *Reopen when:* the plan terms define a heavier automated use.
  Evidence and the open question about `wachiman loop`: [record](../research/2026-12-11-local-review-record.md#reviews-on-request-within-the-plans-limits).
- **Account choice never comes from the reviewed repository.** A repository could otherwise pick the
  key or profile its own review uses. The binding lives in the home directory (`src/accounts/resolve.ts`).
  *Rejected:* a `.wachiman.yml` profile key ([repository settings](repository-settings.md)). *Reopen when:*
  a repository must choose an account for everyone who reviews it.
- **Repository code runs only on the developer's own commits.** `--exec` needs every commit in
  `base..HEAD` authored by `git config user.email` (unset never passes; `--trust-head` overrides;
  `checkExecConsent`, [exec](../exec.md)). A config can load any local file, so the rule keys on whose
  work it is: a guard against running a colleague's branch, not a boundary (emails can be forged).
  *Rejected:* gating on "the tool's config did not change" (a changed plugin or imported rule file
  passes). *Reopen when:* it blocks a normal workflow (pair commits, rebased branches with
  co-authors). A formatter and linter check is designed, not built: [record](../research/2026-12-12-repository-tooling-record.md).

## Gotchas

- **The developer's own Claude Code config is an input.** Without `--profile`, the calls use `~/.claude`
  or `CLAUDE_CONFIG_DIR`; the isolation claim rests only on the populated-home harness.
- **On macOS, a missing `USER` reads as "Not logged in".** `claude -p` answers that even with a valid
  sign-in when `USER` is absent; `buildChildEnv` (`src/providers/claude-code.ts`) keeps it.
- **`--history` runs can keep a finding from a temporary tree.** Those findings are marked unknown, not
  fixed ([local-review.md](../local-review.md#review-uncommitted-tracked-changes)).
- **Working-tree review needs `HEAD`;** an unborn branch is a usage error (`src/connectors/working-tree.ts`).
- **A review spans at most 250 commits** (`DEFAULT_MAX_DEPTH` in `src/connectors/local-git.ts`; `--max-depth`
  changes it for one run). Binary files, pure renames and mode changes stay in the file list with no patch.
- **`Ctrl-C` needs its own path:** `spawnSync` blocks Bun's signal handlers, so the adapter throws
  `InterruptedError` when `claude` dies of `SIGINT`, and `local` stops, removes the snapshot and exits 130
  ([record](../research/2026-12-11-local-review-record.md#why-ctrl-c-needs-its-own-path)).
- **Exit codes:** 0 when a report exists, including partial or usage-limited ones; 1 when no call
  produced a review; 2 for usage errors (`src/local.ts` header).
