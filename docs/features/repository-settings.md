---
title: Repository settings
description: The root `.wachiman.yml` and the instruction files, read from the base commit so a change never chooses what it is reviewed under.
lastVerified: 2026-12-26
paths:
  - src/repo-settings.ts
  - src/init/settings.ts
  - src/doctor/checks.ts
---

## What it does

A repository tells Wachiman how to review it in two kinds of committed file: free-text instructions
(`.github/wachiman.md`, root `CLAUDE.md` and `AGENTS.md`) and one settings file, `.wachiman.yml` at the
root. The settings file holds the model, the verifier's model, the effort, path rules, memory budgets
and other review switches. Every key, its default and its precedence are in
[configuration.md](../configuration.md); this page keeps the rules that hold for all of them.

## How it works

1. `wachiman init` writes `.wachiman.yml` with `kind: monorepo|single` (metadata nothing reads yet)
   and the `model` and `effort` lines commented out. It never asks for a model or effort.
2. A run reads both kinds of file at one commit: in Actions the pull request's base commit, locally
   the merge-base of the range (`HEAD` for a working-tree review, the base of an `--input` file).
3. Everything that reads the file goes through `parseRepoSettings`. Unknown keys are ignored.
4. A value from the file loses to an explicit workflow input or environment variable
   (`WACHIMAN_MODEL`, `WACHIMAN_VERIFIER_MODEL`, `WACHIMAN_EFFORT`, ...) and to `--verifier-model`,
   and wins over the built-in default. Workflow inputs default to empty so the file can apply.
5. `paths` and `review` are review policy, not spend: they are read on every run, whatever the
   inputs say. `verifier_model` is read only when verification is on.
6. A path rule (`match`, `severity` of `critical|high|medium`, `reason`) orders its files before
   every heuristic match and replaces the built-in heuristic in the prompt, the risk map, the risk
   level and the grade. `critical` and `high` say a person should approve the change.
7. The run logs where each value came from; `wachiman doctor` shows a read-only `settings` row.

## Contracts

- **Base, never head:** the head's copy of an instruction file or of `.wachiman.yml` is content under
  review, never configuration, not even when the base has none.
- **A policy edit is flagged:** when a pull request changes `paths`, the review says "Review policy
  changed", runs under the base's rules, and treats `.wachiman.yml` as a `critical` path.
- **A broken file never blocks a review:** invalid YAML, a wrong type, an unknown `effort` or a file
  over 64 KB is ignored with one warning, and the run uses the environment and defaults. On Claude
  Code a `model` or `verifier_model` that is not a Claude id is skipped the same way.
- **Advisory only:** a path rule never approves, requests changes or blocks, and a `critical` match
  does not lift the size gate; when the gate skips a run, its notice names the critical paths.
- **One file, one place:** only the root `.wachiman.yml` is read. The file never selects an account,
  a profile or a binary; those stay in the home directory.

## Decisions

- **Read from the base commit.** A change could otherwise raise the model or effort it is paid for
  on the owner's key, or drop its own path from the rules and be graded low risk. *Rejected:* reading
  from the head, as CodeRabbit does: simpler, and it lets a pull request weaken or overspend its own
  review. *Reopen when:* a caller needs a pull request's own edit to apply; that needs a maintainer's
  approval step, not a head read.
- **The settings file is YAML at the root.** YAML carries the comments the commented keys need.
  *Rejected:* `.github/wachiman.yml` (reads as Actions configuration and sat alone in local mode;
  `doctor` still reports an old copy there); a file under `.github/workflows/` (GitHub parses it as a
  workflow); JSON (no comments); both places, like Renovate (needs a "which wins" rule).
- **Spend keys need their own decision each.** `model`, `effort` and `verifier_model` are in the
  file under the same trust rule; budgets, providers and the verifier's effort are not. *Rejected:*
  workflow inputs and environment variables only, which a laptop run cannot see, so `local` and the
  pull request run disagreed. *Reopen when:* another spend setting is proposed for the file.
- **`init` does not ask for a model.** The defaults are what the benchmarks measure; a question
  invites a change nobody measured. *Reopen when:* results show another default is better: change
  the built-in default instead.
- **Path severities are their own set.** A path is not a defect, and a "Blocker path" would read as
  a merge block. *Rejected:* reusing finding severities; importing CODEOWNERS as `high` (ownership is
  not danger). *Reopen when:* a consumer needs a rule to keep an excluded file, or a severity that
  changes more than order, wording and level.
- **New review behavior is opt-in, off by default.** Wachiman runs in other people's CI, and a new
  rule that could change what an existing consumer sees or fail their build (a new finding class, a
  new check, a stricter check, a comment layout tooling may parse, a new failing exit code) would reach
  them unasked, found when a build fails. Such a behavior ships behind a `.wachiman.yml` key, off by
  default, read from the base like every key, so a pull request cannot switch it off for itself.
  Upgrading alone changes nothing beyond bug fixes and chosen settings, so the addition is backward
  compatible under [the release rule](../releasing.md) and may ride the floating tag: its "policy
  change" (a change to what existing repositories are asked) happens only when a repository turns it
  on. Turning a default on is a policy change and its own decision, with a changelog note and the
  release type it warrants. Existing inputs and variables stay. Each flag is used by this repository
  first and is not offered to others as ready until it has run here (its `.wachiman.yml` turns on all four
  `review` keys and `ranker: jev`), ships with a test
  that the off state reviews as before and a changelog entry saying how to turn it on, and gets its
  default and effect in [configuration.md](../configuration.md). Exempt: bug fixes, security fixes,
  and changes with no visible effect (refactors, documentation, speed); a fix to a behavior consumers
  rely on still gets a changelog note. Out of scope: key names, wording or severity; a remote or
  per-organization settings service; removing a flag. Defaults already on were left as they were.
  Exceptions on `main` (the v2.0.0 default flips, the adaptive squad, `ranker`, `WACHIMAN_READ_DEPS`,
  operator-only experiments) are [listed in the record](../research/2026-12-12-repository-settings-record.md#exceptions-on-main)
  and argued in their own docs. *Rejected:* on by default with an opt-out (fewer settings and everyone gets
  improvements, but the surprise lands on the consumer while the benefit is the maintainer's, and an
  opt-out is used only after the damage); one global "strict" switch (easy to explain, but it bundles
  unrelated rules and silently changes meaning every release). *Reopen when:* consumers routinely ask for new behavior on without configuring it, so the number of
  flags becomes the main friction; or a flag hides a security or correctness behavior every consumer
  should have, which then moves out of the flag by its own decision.
  [Record](../research/2026-12-12-repository-settings-record.md#the-opt-in-rule).
- **Instructions are plain files the team already keeps.** The focus file, `CLAUDE.md` and
  `AGENTS.md` are pasted whole (each cut at 64 KB) in their own tagged sections. *Rejected:* a policy
  folder with prose rules and severity overrides in YAML: never built, and long prose in YAML is hard
  to review. *Reopen when:* a consumer needs one policy across many repositories.

- **The decision-record directory is `review.adr_dir`, a `.wachiman.yml` key, defaulting to `docs/adr/`.**
  It is review policy, not spend, so it is read from the base commit like `paths` and `review.*`, in Actions
  and locally, and a pull request cannot move the directory it is reviewed against. It travels in the review
  input as `adrDirs`. *Rejected:* `WACHIMAN_ADR_DIR` plus a workflow input (a new contract on every consumer's
  workflow, and a third path for local mode); defaulting to a list that includes `docs/features/` (the notice
  would fire on every edit of a feature document, which also holds prose that is no decision). Decision
  sections inside a larger file are not recognised: the notice and the `adr` topic are path-based, and a
  record is a file. *Reopen when:* a consumer must set the directory per run without committing a file; or
  the engine can tell an edit of a `## Decisions` section from an edit of the rest of its file.
- **The comment rule posts one finding per file, and a pointer may carry one sentence of constraint.** A
  change adds many comments at once (a median of 7 and up to 49 per review in the maintainers' own
  reviews of one repository), so one finding per comment would bury the bugs. The pointer keeps the constraint
  because agents rarely follow a bare link in time: in the maintainers' own agent sessions, an agent that read
  a pointer and later edited that file, without the document already open, opened it before the first edit in
  24 of 167 cases. That count is observational: it does not show that the edit was wrong. *Rejected:* a bare
  link in place of every "why", which hides the constraint from whoever edits next; one finding per review,
  which has no line to anchor to in the other files. *Reopen when:* authors leave most of these findings
  unanswered, or a controlled test shows that a bare link is followed as often as the sentence is obeyed.
- **A described change to a test's expectation is not a finding, and an undescribed one is a `Consider`.**
  The first rewritten-assertion rule set `Fix` as the floor and the cap, so a change the pull request
  explained still arrived as a `Fix`, and a `Fix` keeps a [review loop](review-loop.md) open until someone
  answers it. The reviews said it themselves: "matches the documented behavior, please confirm". `Fix` is
  kept for a contradiction with a document, a named failing input, and an assertion that now lets a
  named wrong result pass, which are the cases where the author has something to do. The contradiction
  is checked first, even for a described change: otherwise the description settles it and the document
  left behind is never read. The price: a
  pull request that describes a regression as intended gets no question, unless an input or a document shows
  it. *Rejected:* turning the rule off by default (it does find weakened tests); lowering every case
  to `Consider` (a weakened test would no longer hold a loop); capping the severity in code (the engine cannot
  tell the four cases apart). *Reopen when:* a regression ships that a pull request described as intended
  and this rule kept silent about, or judged findings of case 2 are mostly wrong.

## Gotchas

- A pull request that edits `.wachiman.yml` sees no effect until it merges. The notice says so for
  `paths`; for `model` and `effort` only the log line shows the base's values.
- A typo in `effort` at the base is only a warning in a job log; the repository reviews under the
  defaults until the fix merges. `doctor` warns about the working copy.
- Stacked pull requests read at the pull request's `base.sha`, not at the merge-base with the
  default branch.
- `ranker` applies only on a base-commit read in Actions; a local read leaves it out.
- A repository with no `.wachiman.yml` at the base runs with no path rules and each `review` key at
  its default; the run says so once in the job log and summary (stderr locally), never in the review
  comment, which a consumer's tooling parses (`missingSettingsNotice`).
