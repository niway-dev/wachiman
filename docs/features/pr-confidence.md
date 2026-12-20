---
title: PR Confidence
description: A trial grade, written into the pull request description, of how much checked proof there is that the diff does what the title and body say and nothing else; the engine computes it and the model never states it.
lastVerified: 2026-12-19
paths:
  - src/fidelity/
---

## What it does

After a full review of a pull request, PR Confidence answers the owner's question in their words:
how sure we are that the code is faithful to the change the pull request proposes, with no side
effects. It is a letter (`cannot say`, C, B, A-, A) with the evidence rows beside it, mirrored into
the description. A feature must be able to reach A; a clear description becomes part of what
Wachiman rewards. The grade table, explained files and the write rules for users are in the
[PR Confidence reference](../pr-confidence.md). Off by default; issue #181.

## How it works

1. One small claims call per full review (`src/fidelity/claims-call.ts`, capped at $0.15) lists the
   claims in the title and body, with Wachiman's own block stripped first (`digest.ts`).
2. The review batches say which claim each changed file serves, with cited lines. The engine checks
   every cited line exists; missing evidence makes the claim `unverified`; a claim the changed lines contradict is
   `contradicted`. A claim that names
   nothing checkable is `vague` and counts as no claim (`claims.ts`).
3. A file no confirmed claim covers is explained by a fixed rule (lockfile, generated, formatting
   only, test of a confirmed claim; `rules.ts`) or named as unexplained.
4. `computeGrade` (`grade.ts`, pure) applies the table, first match wins, reading the claims, the
   unexplained files, open findings, the [risk map](risk-map.md) and the run's completeness. Every
   place that needs attention is listed, grouped by file, with no cap.
5. The review body carries the short result (`summary.ts`); `sink.ts` re-reads the pull request and
   writes the block between markers in the description (`block.ts`), stamped with the reviewed
   commit and a digest of the author's text. Its links use the reviewed commit, never `HEAD`.
6. On a push, a review job step (`wachiman reset-confidence`, no model call; after the operator
   check, branch gate, checkout and Bun setup, and only on `synchronize`) sets the block to `cannot say`
   for the new commit before the push wait.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `pr_confidence` / `WACHIMAN_CONFIDENCE` | off | Reusable-workflow input, or env in a copied workflow or CLI | Claims call, grade, description block and the reset step | The trial ends and the owner turns it on by default |
| `wachiman local --confidence <file>` | off | One local run of a committed change (`--base`, `--from`, `--commit`); ignores `WACHIMAN_CONFIDENCE` | Claims call and grade against the file's title and body; `fidelity` in result `/2`, or the block after a terminal or Markdown report; nothing posted | The trial ends |

## Contracts

- **The engine decides:** the model proposes claims and evidence; it never states the grade. The
  result field is `fidelity`, in result `/2` only; the UI name is "PR Confidence" because findings
  already carry a `confidence` field.
- **Fails closed:** an unfinished run, a spend ceiling or turn/time stop, unread files, text too long,
  a partial (incremental or given-paths) review, an unfinished review of a newer commit, or author
  text that changed while the run worked gives `cannot say`.
- **Edits only its block:** the rest of the description stays byte for byte; the block is removed
  before claims are read. The write is best-effort and never fails the review.
- **A verdict on nothing:** no approval, change request, check status or merge gate; it does not
  judge code quality. The README's "never approves" stays literally true.
- **Local only with the pull request's text:** plain `wachiman local` reads only commit subjects,
  too little to grade, so it never grades. `--confidence <file>` supplies the title and body; the
  change stays `kind: branch` (`withPullRequestText` in `src/local.ts`), so a `--history` run is the
  stored review `wachiman ask` looks up. The engine grades any committed change whose caller asks;
  a working tree never.

## Decisions

- **A letter from checked claims, computed by the engine.** Same rule as the risk map: the model
  proposes, the engine decides. *Rejected:* a percentage (no tool surveyed shows a model-stated
  percentage calibrated against outcomes; the one calibrated score found is trained on incident
  history); the model stating the grade (not reproducible); a grade from the absence of findings
  (it certifies whatever the reviewer missed); A only for a safe list of change kinds such as docs
  and tests (rejected by the owner: a feature could never reach A); evidence rows with no letter
  (safer while uncalibrated, but the owner asked for one answer; the rows stay beside the letter).
  *Reopen when:* more than 60% of graded pull requests in 50 reviews land on one letter; the owner
  wants the linked issue's acceptance criteria as the intent; or the grade is to be a check run or
  gate a merge (a new decision). Attacks and prior art:
  [record](../research/2026-12-12-pr-confidence-record.md#weak-points-and-what-was-done).
- **Claims come from one small call; batches assign whole files.** *Rejected:* every batch listing
  claims for the engine to merge, and the verifier doing it all (a claim spanning two batches is
  judged in pieces either way; the chosen call costs one more call); assigning hunks (finer, more
  output; files carry lines when the model gives them). *Reopen when:* the claims step breaks the
  cost ceiling on the Martian run ([not measured](../research/2026-12-12-pr-confidence-record.md#cost-ceiling)).
- **High risk caps at B; questions cap at A-.** A faithful change to payments or auth still needs a
  person. Medium and dropped risk facts, places needing a person and open Consider findings become
  listed questions. No checkable claim gives C: the owner's rule, and it stops one broad claim from
  covering every change. *Reopen when:* (proposed) sensitive changes in ordinary paths are found
  graded A because their risk fact was never proposed.
- **The review body is the record; the description is a mirror reset on every push.** The owner wants the
  grade at the top of the pull request, but agents rewrite
  whole bodies, a tick can outlive its commit and GitHub keeps 100 edits, so the description cannot
  be the record. The reset cannot live in the review: a run a newer push overtakes during the push
  wait (180 s) stops before any model call. *Rejected:* the description as record with checkboxes as the
  human check; running on `edited` (a workflow change in every consumer and a run per edit), so a
  text edit with no push keeps the old letter and only the digest shows it. *Reopen when:* (proposed)
  stale letters after text-only edits mislead a reader in practice.
- **The laptop grades only when handed the pull request's text, and the change stays a branch.**
  `wachiman local --confidence <file>` reads the title and body from a file (`gh pr view --json
  title,body,number,url`), never from GitHub, so local mode still makes no GitHub call. The engine's
  gate is "a committed change whose caller set `confidence`", not "`kind: pull-request`": relabelling
  the change as a pull request made `--history` store a run `wachiman ask` never matched.
  *Rejected:* deriving claims from commit messages (too thin, the reason local never graded);
  fetching the pull request with `gh` (breaks local mode's no-GitHub contract); relabelling the
  change `pull-request` and matching either kind in `ask` (two kinds for one range). *Reopen when:*
  local grades are wanted without a pull request (commit messages or a spec file as the intent), or
  `ask` must tell a graded run from an ungraded one.
- **Every A and A- is a trial; reading never stops.** The block states what A means and how many
  A-graded pull requests the owner judged, with the miss-rate bound that count supports; 0 misses in
  30 only bounds it below about 9.5%. The code marks A- as trial too, wider than the original "every
  A". *Reopen when:* the owner's judgements show A wrong on a serious miss more often than the rate
  they accept. Unbuilt parts (judgement recording, the human check, plus signs):
  [record](../research/2026-12-12-pr-confidence-record.md#designed-not-built).

## Gotchas

- **The judged count is always 0.** Nothing feeds `judgedAGrades`, so the block always says no
  A-graded pull request has been judged yet.
- **After the first review every push is incremental,** so the block reads `cannot say` until a
  review of the whole range runs.
- **A cited line can exist and not prove the claim.** The block's wording says so; the trial exists
  because of it.
- **One agent writing code and description can fit claims to the diff.** `vague` contains broad
  claims; it does not solve this.
- **A push that starts no review job resets nothing:** a draft pull request, or `review_on_push:
  false`. The reset also lives in the workflow, so a copied workflow needs updating to get it.
