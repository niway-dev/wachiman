# Execution plan — First field feedback fixes and local OAuth token support (v1)

Base commit `1710ed51` on `release/v1` (not `main`, which carries v2.0.0-beta.1). Plan branch `plan/first-feedback-v1`; it never merges.

## Problems

First real-world local review run on Wachiman v1 (`v1.26.0`, `release/v1`) surfaced five defects/gaps in this repository (plus one external DNS/WAF setting listed under Deferred):

1. **Worktree folder name shown as repository name:** `src/connectors/local-git.ts:847-848` (`buildLocalInput`) and `src/connectors/working-tree.ts:84,283` (`workingTreeInput`) compute `basename(top)` from `git rev-parse --show-toplevel`, which returns the linked worktree directory name instead of the repository name. `src/history/store.ts:101-115` (`repositoryKey`) already resolves the true repository name from `origin` or `--git-common-dir`.
2. **`doctor` and `profile add` disagree on unregistered managed directories:** `src/doctor/checks.ts:314-345` (`config` check) reports `"no config file: no profiles registered"` without scanning `WACHIMAN_HOME` for `claude-<name>` directories left behind by an interrupted `wachiman setup` (`src/setup/run.ts:124-138`), while `src/accounts/commands.ts:261-271` (`checkNewProfileName`) rejects `profile add <name>` without stating that the directory is unregistered or naming `wachiman profile remove <name> --delete-dir` / `--profile isolated:<name>`.
3. **`CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) is unsupported in local mode:** On remote/headless machines without browser login, `src/providers/claude-code.ts:140-162` (`buildChildEnv`) drops `CLAUDE_CODE_OAUTH_TOKEN` when `auth === "subscription"`, `src/accounts/confirm.ts:284-289` (`confirmSteps`) rejects `authMethod === "oauth_token"`, `src/providers/claude-code.ts:378-381` (`leaksSecret`) does not guard the token in `subscription` mode, and `src/doctor/checks.ts:411-469` hardcodes `"claude.ai"` and ignores `CLAUDE_CODE_OAUTH_TOKEN` in the `environment` row.
4. **Contradictory/redundant local finding labels:** `src/sinks/common.ts:35-39` (`plainLabel`, `markdownLabel`) prints both the derived priority (`Must`/`Should`/`Could`/`FYI`) and the raw severity (`Blocker`/`Fix`/`Consider`/`Info`) before the topic, producing confusing strings like `Could · 🟠❓ Fix · question: ...`.
5. **High-confidence bugs dropped two levels on verifier `inconclusive`:** `src/verify.ts:463,510-513` (`applyVerdicts`) sets `confidence: "low"` for every degraded outcome, including an explicit verifier `verdict: "inconclusive"`. Combined with `src/engine.ts:1083-1092` (`enforceConfidenceRule`) and `src/priority.ts:70-89` (`priorityOf`), a `high`-confidence `fix` + `bug` finding that the verifier can neither prove nor disprove (for example a concurrency/timing bug) drops to `low` confidence, has its topic rewritten to `"question"`, and is capped at `Could` (`rank: 40`), below a `high`-confidence `consider` nit (`Should`, `rank: 70`).

What already works and must not regress: `repositoryKey` history keying, `profile remove <name> --delete-dir`, `ANTHROPIC_API_KEY` refusal in local mode, CI `api-key` and `oauth-token` modes (the CI subscription-token decision in `docs/features/providers.md`), GitHub inline finding tables (`inlineFindingBody`), `label()`, `legacyLabel()`, `parseLabel()`, and `sectionOf` grouping demanding inconclusive findings under `Inconclusive`.

## Objective

Ship five stacked PRs on `release/v1` so linked worktrees report the true repository name, `doctor` and `profile add` surface unregistered managed directories consistently, `wachiman local` / `ask` / `doctor` work out of the box with `CLAUDE_CODE_OAUTH_TOKEN` on headless/remote machines, local labels read cleanly without contradictory directives, and explicit verifier `inconclusive` verdicts step `high` confidence down one level to `medium` rather than crashing to `low`/`Could`/`question`.

## Shared invariants

- Every layer PR targets `release/v1` (never `main`, which is v2.0.0-beta.1).
- No credential is read from disk or printed to stdout/stderr; `ANTHROPIC_API_KEY` remains refused in local mode even if `CLAUDE_CODE_OAUTH_TOKEN` is also set.
- Named profiles (`managed` and `external`, i.e., `configDir !== undefined`) remain isolated from parent shell environment overrides (`CLAUDE_CODE_OAUTH_TOKEN` is never forwarded to them).
- GitHub comment rendering (`inlineFindingBody`, `label`, `legacyLabel`), `parseInlineTable`, `parseLabel`, and `ReviewResult /1` and `/2` wire schemas remain backward-compatible.
- Every layer PR passes `bun test`, `bun run check`, `bun run lint`, `bun run fmt:check`, and `bun scripts/test-shard.ts --check 4` with exit code `0`.

## Decisions for the owner

| Issue | Decision | Default | Alternative |
| --- | --- | --- | --- |
| 03 | Behaviour when `CLAUDE_CODE_OAUTH_TOKEN` is set alongside a named (`managed`/`external`) profile | Strip `CLAUDE_CODE_OAUTH_TOKEN` whenever `configDir` is set so the explicit profile's sign-in is respected; forward it only for the `default` profile | Forward `CLAUDE_CODE_OAUTH_TOKEN` to all profiles, or fail with a usage error when both a named profile and the token are set |
| 04 | Local label wording when dropping the redundant severity word | Keep priority word + severity emoji + topic emoji + topic word + title + detail (`Should · 🟠🐛 bug: ...`, `Could · 🟠❓ question: ...`) in `plainLabel` and `markdownLabel`; leave `engine.ts` `label()` unchanged for GitHub/precision parsers | Also change `engine.ts` `label()` and `parseLabel()`, or introduce a new priority word like `Needs check` for low-confidence fixes |
| 05 | Confidence degradation on an explicit verifier `verdict: "inconclusive"` | Step down one level (`high` → `medium`, `medium` → `low`, `low` → `low`, `undefined` → `low`); keep malformed/unanswered downgrades at `low` and keep `sectionOf` placing demanding inconclusive findings under `Inconclusive` | Keep original confidence unchanged on `verdict: "inconclusive"`, or apply one-step drop only to `blocker`/`fix` |

The default applies unless the owner vetoes it in a PR comment.

## Issue index

| ID | Issue | Priority | Depends on |
| --- | --- | --- | --- |
| 01 | [Use repository name instead of worktree folder name in local connectors](./01-worktree-repo-name.md) | P1 | None |
| 02 | [Report unregistered managed profile directories consistently in doctor and profile add](./02-doctor-profile-unregistered-dir.md) | P1 | 01 |
| 03 | [Support CLAUDE_CODE_OAUTH_TOKEN in local mode and doctor](./03-local-claude-oauth-token.md) | P0 | 02 |
| 04 | [Remove redundant severity word from local finding labels](./04-readable-local-finding-labels.md) | P1 | 03 |
| 05 | [Step high confidence down one level on explicit verifier inconclusive verdicts](./05-inconclusive-one-step-confidence.md) | P1 | 04 |

Index order is build order: the issues form one chain stacked on `release/v1`, and "Depends on" is the previous issue unless stated.

## Deferred

- **`wachiman.dev` returning HTTP 403 (`Cloudflare Error 1010`) to non-browser HTTP clients** (e.g., `Python-urllib/3.12` fetching `/wachiman.md` or `/llms.txt`): caused by Cloudflare's Browser Integrity Check on the `wachiman.dev` zone, outside this repository. Owner action: disable Browser Integrity Check or add a Cloudflare Configuration Rule bypassing BIC for `wachiman.dev` (and optionally add a post-deploy smoke test in the website deployment pipeline).
