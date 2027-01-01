---
title: Eval builder
description: A local multi-model code-review eval (`wachiman eval`) that mines past repository bugs, runs cached budget-capped review matrices in zero-leak fixtures, judges findings cross-family, and scores Recall, Noise, Guardrail and Cost with a blinded holdout.
lastVerified: 2027-01-01
paths:
  - src/eval/
  - skills/wachiman-eval/
---

## What it does

A developer who wants to change review rules (`.github/wachiman.md`, `.wachiman/memory/`,
`.wachiman.yml`) or pick a model needs evidence from real past code, not one convenient pull
request. `wachiman eval` mines bug-introducing commits and healthy controls from a local clone, runs
Wachiman's own local review engine on those commits across a matrix of providers, models and
settings, judges findings against the known bugs with a cross-family model, and reports Recall,
Noise, Guardrail and Cost with the spread discipline of [the memory replay protocol](../memory-replay.md).
Everything is local except the provider calls of each arm and of the judge. Results live in
`~/.wachiman/eval.sqlite`; the suite and arms live in `.wachiman/eval/`. Command reference:
[cli.md](../cli.md#eval); the conversational loop is
[`skills/wachiman-eval/SKILL.md`](../../skills/wachiman-eval/SKILL.md).

## How it works

1. **Suite and arms.** `.wachiman/eval/cases.json` (`wachiman.eval-cases/1`) lists `bug` and
   `healthy` cases, each with a `head` (and optional `base`) commit, a `split` (`dev` or `holdout`),
   and for bugs a `bugs[]` list (`id`, `description`, optional `files` and `minSeverity`, default
   `fix` meaning blocker or fix). `.wachiman/eval/arms.json` (`wachiman.eval-arms/1`) lists arms: a
   `provider`, optional `model`, `effort`, `verify`, verifier fields, and overrides for `memory`
   (`base` / `off` / `working-tree`), `instructions` (`base` / `none` / `working-tree` /
   `{ file }`), `settings` (`base` / `working-tree` / `{ file }`) and `prompt`
   (`{ file, runs }`). `src/eval/suite.ts` validates the suite, resolves case commits and refuses
   working-tree memory that cites a case's fix commit, a later commit or its pull request.
2. **Zero-leak 2-commit fixture.** `buildZeroLeakFixture` (`src/eval/fixture.ts`) extracts the base
   and head trees with `git archive` into a fresh `git init --template=` repository, commits them
   with a fixed identity and date as `fixtureBase -> fixtureHead`, detaches `HEAD`, disables hooks,
   attributes and filters, leaves no remotes and no `objects/info/alternates`, and strips
   `.wachiman/eval/`. A review therefore starts from `--commit fixtureHead` (or
   `--base fixtureBase`) with no path to the fix commit, the rest of history, the suite or another
   arm's state. One fixture per case is reused across arms and runs and removed at the end.
3. **Engine seams: `evalMode` and `onResult`.** `LocalDeps.evalMode` (`src/local.ts`) overrides
   instructions, memory or settings; forces `onProviderUnavailable: "fail"` so neither the review
   nor verifier/squad/K9 falls back silently; disables history writes, personal memory, stored
   config roles, the run-level quota fallback, the distributed-repo default and product telemetry;
   and records usage with `command: "eval"`. `onResult` returns the final `ReviewResult` and exit
   code. Arms run with an allowlisted child environment (`buildArmEnv`) and are fingerprinted from
   the resolved, redacted config, overlay hashes and Wachiman version, so a different rule or model
   is a different cache cell. Only `stop === "complete"` with full file coverage is cached and
   scored.
4. **Cached matrix and SQLite store.** `runEvalMatrix` (`src/eval/run.ts`) builds the schedule as
   runs × cases × arms, interleaving arms inside each case, and checks the cache before every cell.
   `~/.wachiman/eval.sqlite` (`src/eval/store.ts`, mode 0600, WAL, `busy_timeout`, foreign keys,
   `PRAGMA user_version` migrations) holds `eval_runs`, `eval_arm_runs`, `eval_case_cache`,
   `eval_run_cells`, `eval_judgments`, `eval_verdicts` and `eval_reveals`. A cell key is
   `(repo_key, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index)`. `claimCell` takes
   an immediate transaction; a fresh `pending` cell is busy and skipped by a second process, a stale
   one (over 2 hours) is reclaimed, and `completeCell` only writes while the claim stamp still
   matches. The budget is checked before every uncached cell and every judge call, and each local
   call gets `WACHIMAN_BUDGET_USD` set to the remaining budget; over-budget or quota/partial runs
   stop cleanly or are stored `not_measured`.
5. **Cross-family judge.** After the matrix, `judgeRunCells` judges complete bug cells unless
   `--no-judge`. `resolveJudgeProvider` (`src/eval/judge.ts`) picks antigravity when the arm is not
   antigravity, else claude-code; it never auto-picks codex. If none passes preflight it falls back
   to the arm's own provider with a `same-family` warning; `--judge provider[:model]` overrides and
   is marked same-family when it matches. A claude-code judge with no model named runs on the
   verifier's default (Sonnet 5.5), not the review's default: judging is a secondary role like
   verification, so eval cost and scores do not move when the review's default changes. The prompt is blinded (no arm, provider or model name) and
   gives the judge read-only access to the head snapshot so it checks the cited code. Output is
   validated against a strict schema per bug; a match only counts when the matched finding meets the
   bug's `minSeverity`. Judgments are cached per `(cache_id, bug_id, judge_fingerprint)` and judge
   spend is recorded in `usage.sqlite` with `command: "eval"` and `operation: "judge"`.
6. **Scoring.** `scoreEvalRun` (`src/eval/score.ts`) follows `docs/memory-replay.md`. Recall is the
   share of bugs caught in a majority of measured runs (`caughtRuns > measuredRuns / 2`) at
   `blocker | fix` or the bug's `minSeverity`; a human `--bug` verdict overrides the judge. Noise on
   healthy controls counts total findings and severe (`blocker | fix`) findings per measured healthy
   case, minus findings marked `real-bug`, and is labelled an upper bound. Every arm reports
   min/max/mean/spread; comparisons against the baseline (first arm) call a delta "above spread" only
   when the mean difference exceeds the larger spread and both arms have at least 2 runs, else
   "within spread (no measurable effect)" or "single run (no spread)". The guardrail lists bugs the
   baseline caught that a candidate caught in zero measured runs. Cost/PR and p50 duration are
   reported, with unknown-cost cells flagged. `eval compare` hides holdout per-case details by
   default and records a reveal row in `eval_reveals`.
7. **Offline SZZ miner.** `mineEvalCandidates` (`src/eval/mine.ts`) runs only local git: it scans
   fix commits matching the invariant-seed patterns, keeps focused production fixes, blames deleted
   lines at the fix's parent with `git blame -M -C` to find the introducing commit, groups fixes
   that blame the same introducer, and skips pure-addition omission fixes and large introducers. It
   adds size-matched healthy controls from non-fix commits (`--max-healthy`, default the number of
   bug cases) and puts about a third of each kind into `holdout` only when there are at least 15 bug
   cases (`MIN_HOLDOUT_BUGS`); below that all cases stay in `dev` with a notice.
8. **The skill loop.** `skills/wachiman-eval/SKILL.md` turns the commands into an agent playbook:
   mine and confirm the suite, `--dry-run` before spending, run baselines with `--runs 1` then
   `--runs 3`, diagnose only `dev` misses, tune invariants, instructions, settings or memory in the
   working tree against cached cells, and accept only an above-spread improvement that passes the
   guardrail and holds on holdout totals.

## Modes & flags

| Subcommand | What it does | Main flags |
| --- | --- | --- |
| `eval mine` | Drafts bug and healthy cases from local git; read-only unless `--write`. Never calls a model, network or `gh`. | `--since <ref\|date>`, `--limit <n>` (default 20), `--max-healthy <n>`, `--write`, `--force`, `--out <file>`, `--format terminal\|json`, `--repo-dir <dir>` |
| `eval run` | Runs the cached, budget-capped review matrix and judges bug cells, then prints the compare summary. | `--suite <file>`, `--arms <file>`, `--arm <spec>` (repeatable), `--split dev\|holdout\|all` (default `dev`), `--runs <n>` (default 1), `--budget <usd>` (default 10), `--dry-run`, `--no-cache`, `--judge <provider[:model]>`, `--no-judge`, `--format terminal\|json`, `--repo-dir <dir>` |
| `eval compare` | Scores a stored run and prints aligned terminal tables or `wachiman.eval-compare/1`; no model call. | `--run <id> \| --latest`, `--suite <file>`, `--format terminal\|json`, `--reveal-holdout`, `--repo-dir <dir>` |
| `eval verdict` | Records a human override in `eval.sqlite`: `caught\|missed` for a bug, `real-bug\|noise` for a healthy finding. | `<case-id>`, `--bug <bug-id> caught\|missed`, `--finding <fingerprint> real-bug\|noise`, `--reason <text>`, `--repo-dir <dir>` |
| `eval list` | Lists stored runs newest first. | `--json`, `--limit <n>` (default 50), `--repo-dir <dir>` |
| `eval delete` | Deletes one run, runs and unreferenced cached cells older than some days, or everything. | `<run-id>`, `--all`, `--older-than <days>`, `--repo-dir <dir>` |

Arm syntax is `provider[:model][@effort]` or an arm name from `arms.json`; providers are
`claude-code`, `codex`, `antigravity`, `opencode` and `opencode-free`. Default suite and arms paths
are `.wachiman/eval/cases.json` and `.wachiman/eval/arms.json`. Exit codes: 0 done (including
`--dry-run`, `--help` and a budget-stopped run), 1 run/provider/database error, 2 usage error or
invalid suite/arms/temporal leakage, 130 interrupted with Ctrl-C. Notes and warnings go to stderr so
`--format json` prints only its document.

## Contracts

- **Zero leakage:** the fixture contains only the base and head trees in two deterministic commits,
  with `.wachiman/eval/` stripped, no remotes, no alternates, hooks disabled and no path to the fix
  commit or other branches. `evalMode` disables history, personal memory, fallback, distributed-repo
  defaults and product telemetry; usage rows carry `command: "eval"`.
- **No provider failover inside an arm:** `onProviderUnavailable: "fail"` is forced, the run-level
  quota fallback is disabled, and each arm's child environment holds only its own provider keys plus
  an allowlist. An arm that stops at quota or fails coverage is stored `not_measured`, never
  substituted with another provider.
- **`not_measured` never counts as a miss:** only complete full-coverage cells enter Recall, Noise,
  misses or the guardrail; partial, quota, failed and unjudged cells are excluded from denominators
  and reported as warnings. Only complete full-coverage cells are cache hits.
- **Spend attribution:** review calls and judge calls are recorded in `~/.wachiman/usage.sqlite`
  with `command: "eval"`; the [ledger sync](../usage-log.md) query excludes `command = 'eval'`, so
  eval spend stays local and is never uploaded. `usage.sqlite` still keeps no code or finding text;
  the finding text lives in `eval.sqlite`.
- **Holdout blinding and reveal audit:** `eval compare` omits holdout per-case noise, misses and
  guardrail entries unless `--reveal-holdout` is passed; totals stay visible. A reveal inserts a row
  in `eval_reveals` (run id, timestamp, reason) and prints `HOLDOUT (revealed)`.
- **Temporal leakage refusal:** when an arm uses working-tree memory, `checkTemporalLeakage` refuses
  the run with exit 2 if any read memory entry cites a case's `fixCommit`, a commit that is a
  descendant of the case `head`, or the case's pull request; ancestor commits are allowed and
  `archive.md` is ignored.
- **Delete and retention:** `eval delete <run-id>` cascades arm runs, run cells and reveals;
  `--older-than <days>` deletes runs older than the cutoff and cache rows older than the cutoff that
  no remaining run cell references; `--all` deletes runs, cache, judgments and human verdicts. The
  SQLite file itself is removed by deleting `~/.wachiman/eval.sqlite`.
- **Mutable settings are opt-in per arm:** a run never edits the repository. `working-tree`
  overrides read the working copy only for the named arm mode; baseline arms read instructions,
  memory and settings from the base commit (or base tree) as a normal review does.

## Decisions

- **A dedicated `eval.sqlite`, not `usage.sqlite` or `index.sqlite`.** The usage log promises no code
  and no finding text and has its own size guard; the dashboard index is a rebuildable cache of run
  files; eval results hold finding text, judge rationales, verdicts and reveal audits and must
  survive rebuilds. *Rejected:* storing eval results in `usage.sqlite` (breaks the no-code contract
  and would be synced or purged with usage), in `index.sqlite` (it is deleted and rebuilt at will),
  or as loose run files (needs cross-run queries and atomic cell claims). *Reopen when:* the
  dashboard must show eval results or a hosted compare view needs a published schema.
- **A 2-commit fixture per case, not `RangeSelect` or a checkout.** Rebuilding only the compared
  commits in a fresh repository guarantees that no arm can read the fix commit, later history, the
  suite, another branch or the real clone's config, and gives every arm identical deterministic
  commits; a root commit is a single-commit fixture. *Rejected:* reviewing directly in the real
  clone with a checkout or `RangeSelect` (leaves future commits and `.wachiman/eval/` reachable
  through git, and couples arms to the working tree), and a worktree (shares the object database and
  remotes). *Reopen when:* a case needs repository state that `git archive` cannot reproduce, such
  as submodules.
- **Cross-family judging by default.** A model judging findings from its own family can prefer
  them; probing antigravity then claude-code keeps the default judge in a different family from the
  arm, and an explicit `--judge` override is marked with a same-family warning. The judge is blinded
  to the arm identity and verifies findings against the head snapshot. *Rejected:* judging on the
  arm's own provider by default, and scoring with keyword or path matching only (misses reworded
  findings and cannot verify code). *Reopen when:* a provider exposes no usable judge and a
  different independent rubric or a human-in-the-loop default is cheaper for common runs.
- **Defer `REVIEW.md` and dashboard schema integration.** V1 keeps the existing instruction files
  (`.github/wachiman.md`, `AGENTS.md`, `CLAUDE.md`), memory, settings and own-prompt file, and adds
  no `REVIEW.md` opt-in or `dashboard.v1.schema.json` change; compare has terminal and JSON output
  only. *Rejected:* shipping a new instruction-file precedence and a dashboard schema in the same
  stack before real eval use shows which shape is needed. *Reopen when:* an opt-in `REVIEW.md` design
  is agreed, or real eval runs justify a dashboard evals section or HTML compare output.

## Gotchas

- **SZZ misses omission fixes and some history.** A pure-addition fix has no deleted line to blame,
  so `eval mine` reports it as skipped rather than misblaming it; large introducers, merge commits
  and unblamable ranges are skipped too. Always read the introducing commit and fix diff and add or
  rewrite cases by hand before confirming the suite.
- **Healthy-control noise is an upper bound.** A healthy commit has no *known* bug, not a guarantee
  of none: a finding there can be real. Mark it `real-bug` with `eval verdict` before treating the
  rest as noise; the noise total minus those findings is still an upper bound.
- **Holdout blinding is an honor system backed by `eval_reveals`.** The CLI hides per-case holdout
  details by default and records every `--reveal-holdout`, but the data is in `eval.sqlite` and the
  flag exists; a developer who reads the database or reveals repeatedly can overfit. Only use the
  holdout for a final decision.
- **A full 3-run matrix is expensive.** Cells are `cases × arms × runs`, plus judge calls on bug
  cells; `--budget` (default $10) is the total ceiling for the run and judges share it. Use
  `--dry-run`, `--runs 1` and one cheap arm (`opencode-free`) for exploration; the cache makes
  rerunning an unchanged baseline free, while `--no-cache` pays again.
- **The fingerprint for `eval verdict --finding` is deterministic, not printed by compare.** It is
  the 16-hex digest of `path`, the 10-line bucket (`floor(line / 10)`), `topic` and the normalized
  title, so it stays the same across runs of the same finding in that case.
- **The fixture empties its index between the two commits.** `git archive` stamps every file with its
  commit's time, and git skips a file whose time, size and inode match the index. For two commits
  made in the same second, on a file system that reuses inodes (ext4), a kept index can leave a
  same-size change out of `fixtureHead`, and the arm then reviews the old code with no error.
- **`.wachiman/eval/` is a top-level path in the repository.** Repositories with path allowlists or
  push hooks that only allow certain top-level directories may reject `.wachiman`; check the
  repository's path policy before committing a suite. A suite pins commit SHAs, so a rebase or
  shallow clone that lacks them makes the cases unresolvable.
