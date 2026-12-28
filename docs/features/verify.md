---
title: Verifier
description: One extra model call per review that tries to refute each finding; a finding is dropped only when it names a line at the head that the engine can check.
lastVerified: 2026-12-28
paths:
  - src/verify.ts
  - src/engine.ts
  - src/config.ts
  - src/formats.ts
  - src/distributed.ts
  - src/review-format/view.ts
---

## What it does

After the batches have produced their findings, one more model call reads each finding above `info`
with the code it cites and tries to show the finding is wrong. A finding leaves the posted review
only when the verifier names a line that exists at the head commit as the disproof. Every other
finding is posted. One the verifier cannot confirm is kept at `low` confidence, so a `fix` or
`blocker` becomes a question. The footer and the result JSON count what was dropped and what the
call cost. The [costs page](../costs.md) has the money side, [configuration](../configuration.md)
every key, and [repository settings](repository-settings.md) the verifier's model. It exists because on
the 2026-11-07 Martian bench Wachiman posted 1.5 wrong findings per right one ([record](../research/2026-12-11-verify-record.md#why-a-verifier-the-martian-bench-of-2026-11-07)).

## How it works

1. The batches run, their findings are merged, the confidence rule and deduplication run, and only
   then the verifier is called. It is one call per review, never one per batch.
2. `selectCandidates` (`src/verify.ts`) takes each finding at or above `WACHIMAN_VERIFY_MIN_SEVERITY`
   that is not `info`. When `WACHIMAN_VERIFY_RISK_GATE` is on (default) and `WACHIMAN_VERIFY_MIN_SEVERITY`
   is `consider`, if the pull request has 4 or fewer eligible findings (`VERIFY_RISK_GATE_VOLUME`), it skips
   high-confidence `consider` findings on changed files while still verifying every `blocker`, `fix`,
   `low`/`medium`-confidence finding, `outside`-file finding, and every finding on larger-volume PRs (> 4).
   Skipped findings stay posted as written (`unverified`). No candidates, no call.
3. Each candidate goes in with an id (`c1`, `c2`, ...), its title and body, 15 lines of head code on
   each side of the cited line, and the diff hunks of the cited files, capped at 60,000 characters.
   The verifier never gets the whole diff or a batch summary, and it has read-only tools.
4. The answer must match a JSON schema: per candidate a verdict (`supported`, `refuted` or
   `inconclusive`), a reason, the lines it checked, a disproof line for `refuted`, and optionally a
   severity one step away for `supported`.
5. `applyVerdicts` decides each finding in code. A usable `refuted` with a disproof drops it.
   `supported` needs a reason and one existing checked line to keep it; it may move its severity one
   step and records an origin. Anything else is `inconclusive` and kept at `low` confidence.
6. Verdicts match by id: an unknown id is ignored, two for one id count as none, none is `inconclusive`.
7. The result's `verification` block holds every entry, reason, check and disproof; dropped findings
   appear only there and in the log. The footer counts dropped, inconclusive and pre-existing, with the cost.
8. In a distributed-repo run, the verifier also reads the sibling snapshots. A citation may name a
   sibling by member and commit, and it counts as a disproof when that line exists there.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_VERIFY` (`verify` input) | On with a verifier model (all providers have a default, Codex uses `gpt-6.1-sol`) | Environment or input; `local --verify` / `--no-verify` for one run | The call runs after the batches. `0` or `false` turns it off | The verifier is removed (see Reopen when under Decisions) |
| `WACHIMAN_VERIFY_BUDGET_USD` | `1` | Out of `WACHIMAN_BUDGET_USD`, at most half of it | The reserve is taken before the batches start, so they get less | Goes with the verifier |
| `WACHIMAN_VERIFIER_MODEL` | `claude-sonnet-5-5` for Claude Code, `gpt-6.1-sol` for Codex (inheriting `WACHIMAN_MODEL` on same-provider runs), `gemini-4-neon` for Antigravity, `opencode-go/deepseek-v4.1-flash` for OpenCode | Environment, then `verifier_model` in `.wachiman.yml` read at the base, then the default | The call runs on this model at `WACHIMAN_VERIFIER_EFFORT` (default `medium`), whatever `effort` says | Not retired |
| `WACHIMAN_VERIFIER_EFFORT` | `medium` | Environment (`low`, `medium`, `high`, `xhigh`, `max`) | Reasoning effort passed to the verifier adapter | Not retired |
| `WACHIMAN_VERIFY_MIN_SEVERITY` | `consider` | Environment | `fix` leaves `consider` findings unverified; `blocker` verifies only blockers. Unverified findings are posted as written. Blockers stay in: nothing shows they are less often wrong ([record](../research/2026-12-11-verify-record.md#why-every-severity-above-info-blockers-included)) | Not retired |
| `WACHIMAN_VERIFY_RISK_GATE` | On | Environment (`1`, `true`, `0`, `false`) | With `WACHIMAN_VERIFY_MIN_SEVERITY=consider`, skips high-confidence `consider` findings on changed files when there are 4 or fewer non-`info` findings; always verifies `blocker`, `fix`, `low`/`medium` confidence, `outside` findings, and PRs with > 4 findings | Not retired |

## Contracts

- **A drop needs a checked disproof:** `refuted` removes a finding only with a reason, at least one
  checked line, and a disproof line that exists in the head snapshot. Otherwise it is `inconclusive`.
- **The verifier never adds a finding:** its output can only keep, move or drop what the batches
  produced.
- **A true bug that predates the change is not refuted:** it is `supported`. Origin
  `pre-existing` needs one existing base line, `introduced` one existing evidence line, else `unknown`.
- **Fail open:** a failed, skipped or stopped call posts the review unverified, and the footer says
  so. A call the provider refused earlier in the run is not made.
- **A stop is not doubt:** when the call stops (budget, turns, timeout, quota or error), an
  unanswered finding keeps its confidence. Without a stop, an unanswered finding drops to `low`.
- **Engine-owned findings never reach it:** the lockfile check's findings bypass the verifier.
- **An answered-inconclusive `consider` stays in the summary without a thread:** it stays under `Consider` in the
  review body and opens no inline PR thread (`isQuietInconclusiveConsider`), so weak nits neither escalate the
  headline to `Needs investigation` nor add diff noise. An `unreached` finding still fails open and keeps its thread.
- **The reserve comes first, as a floor:** a verifier share under $0.05 means no call, reported as
  `skipped`. The call may spend the reserve plus whatever the batches left, and it counts against
  `auto_budget_usd`. A large pull request can lose a batch; `local`'s estimate line shows the reserve.
- **Every review with candidates is verified:** first reviews, push re-reviews, `/wachiman review` and
  `local`. Thread-reply runs post no findings and are not verified; neither are contracts.

## Decisions

- **One call per review, after deduplication.** A finding repeated by two batches is checked once,
  and the cost is one call's cap however many batches ran. *Rejected:* one verifier per batch, which
  sees one batch, checks duplicates twice and pays a cap per batch; several voters per finding, which
  multiplies the cost of exactly the reviews with findings; a verifier only in the benchmark harness,
  since the measurement must run the product. *Reopen when:* a per-batch verifier costs less than one
  call per review on the same bench. Evidence: [record](../research/2026-12-11-verify-record.md#rejected-designs).
- **A finding is dropped only on a disproof the engine can check.** The engine can confirm that a
  line exists, not that the disproof is right; that limit is the reason for the rule. *Rejected:*
  dropping on a bare verdict, which nobody can audit, so the drops cannot be measured; degrading
  every doubt and dropping nothing, which keeps the noise the review exists to remove. *Reopen when:*
  over a month of use, dropped findings are judged correct more often than kept ones.
- **A true pre-existing bug is supported, not refuted.** The change did not cause it, but it is
  still real, and the origin tells the author it is old. *Rejected:* refuting every finding the
  change does not cause, which hides real bugs the diff makes reachable. *Reopen when:* pre-existing
  findings are a large share of posted findings and authors act on none of them.
- **Fail open.** A cost limit should not become a missing review. *Rejected:* failing closed, which
  posts nothing when the call fails. *Reopen when:* a defect reaches a merge in a review posted
  unverified, and a verified run would have dropped its finding.
- **The verifier reads code, not summaries.** Verdicts are about lines, and the deterministic checks
  already cover shape: lines exist, paths are relative, duplicates collapse. *Rejected:* more
  deterministic filters in place of a model, which cannot judge a premise. *Reopen when:* a
  deterministic check can settle the premise of findings the verifier now decides.
- **Sonnet 5.5 by default, aligned with the reviewer.** On offline replay across the 8-PR OSS
  baseline and a 4-PR defect set (22 candidates), Opus 5.5 cost `$1.76` total (`$0.28/PR` on the
  defect set, `$0.08/PR` across the 8 OSS PRs) with 0 drops, while Sonnet 5.5 with the calibrated
  prompt cost `$0.79` total (`$0.14/PR` on the defect set, `$0.03/PR` across the 8 OSS PRs) and
  dropped 2 of 2 `style-nit` findings with 0 real defects dropped. *Rejected:* keeping Opus 5.5
  as the default verifier, which doubled verifier spend without drop or precision lift; raising
  `WACHIMAN_VERIFY_MIN_SEVERITY` to `fix` by default, which would skip `consider` style nits and
  save only ~$0.03/PR on Sonnet. Operators can still opt into Opus via `WACHIMAN_VERIFIER_MODEL` or
  `verifier_model`. *Reopen when:* a benchmark run shows Opus drops materially more false positives
  than Sonnet without losing real defects. Evidence: [record](../research/2026-12-12-verify-record.md#default-chronology).
- **On by default since v2, without a passing bench run.** `verify` defaults to `true` in the reusable
  workflow and an unset `WACHIMAN_VERIFY` means on (`src/config.ts`). The only measured verified run
  (a Haiku reviewer) was negative, and verification was opt-in from 2026-11-10 until v2. *Rejected:*
  opt-in until the gate passes. *Reopen when:* two runs of an Opus reviewer with the verifier on the
  Martian bench cut false positives by less than 30%, or lose more than three High or Critical goldens.
  No such run is recorded. Evidence and protocol: [record](../research/2026-12-11-verify-record.md#the-measured-verified-run-and-the-default-since-then).
- **Non-defect `consider` style nits may be refuted; four grounds never refute.** A `consider`
  candidate whose cited code works as intended today and objects purely to style, naming,
  formatting, or test-implementation coupling / hypothetical future refactors may be `refuted` with
  a checked head line of the working code or test as `disproof`. Four grounds never refute a claim:
  a sibling with the same code being fine (it may share the bug), a test that does not exercise the
  trigger, restating the premise without naming a blocking guard, caller or type in the head, or
  calling a `blocker`/`fix` candidate or a real minor defect (wrong runtime/log output, unsound
  type, performance/ReDoS/unbounded growth, accidental vendored/build-input change, deleted test
  assertion, or unexercised error/escaping path or dead mock hook) a style nit. Severity stays
  unchanged unless clearly wrong by one step (do not downgrade a concrete bug from `fix` to
  `consider` merely because its trigger is rare or UI-only). Prompt rules the engine cannot check
  (`src/verify.ts`); the checked head `disproof` requirement is unchanged. *Reopen when:* real
  minor defects are dropped as style nits.
  [Record](../research/2026-12-11-verify-record.md#three-grounds-that-never-refute).

- **The verifier is told when the comment rule is on.** With `review.comments_point_to_docs`, the reviewer was
  asked to report comments and the verifier, which did not know it, refuted them as style preferences:
  1,327 of 1,358 such candidates in 139 reviews of one repository were paid for and then dropped. The
  paragraph (`VERIFY_COMMENT_RULE`) is sent only when a candidate reports the rule, so every other prompt
  is unchanged. A repository prompt with `runs: instead` turns it off too, because that prompt replaces the
  one that asks for these findings. *Rejected:* skipping the verifier for these findings, which posts a pointer or an old
  comment misread as a violation; removing the style ground, which other findings need. *Reopen when:* the
  verifier refutes almost none of them over a month, because then the check costs more than it finds.
- **A promoted question reaches the verifier with what the first reader could not check, and head snippets
  the engine resolved itself, behind `WACHIMAN_EXP_VERIFY_EVIDENCE`.** The first reader writes the open
  question as `missing_evidence`; the verifier gets it as `<unchecked>` text, plus at most two 25-line head
  snippets per question and 8 KB of UTF-8 in all, one snippet per question before any gets two, a snippet two
  questions share shown once. The engine resolves them deterministically from the head: a repo-relative path
  or one relative to the question's file (never outside the head, symlinks that leave it refused, files over
  256 KB or binary not read; a bare file name is tried at the root and beside the question's file first), a
  basename only when exactly one tracked file has it, a symbol only when one bounded `git grep` finds exactly one
  definition match (24 symbols and 8 s of searching per review, 2 s per search; past either a name is not searched); any ambiguity is final, the reference stays unresolved
  and nothing is guessed. The verifier may refute a question on a checked head line, as for any candidate, and
  the prompt says to check the trigger and its consequence before calling a claim supported, and to stay
  `inconclusive` when the evidence is insufficient. A note in the prompt states a reason (unread by size or
  binary, per-question limit, the byte cap) only when the data holds it. Patrol, in the same switch, may read
  other parts of the review's head before calling a claim unproven. It came from a pilot where 4 of 5
  templated questions were false positives the named file disproved, while dropping every inconclusive
  finding would also have dropped 15 true positives. *Rejected:* stop promoting questions (breaks the checked
  promotion decision in patrol); a separate pre-verifier call (a second model stage the one verifier call
  already covers); forcing a verdict whenever the evidence is in the repository (an ambiguous symbol or a cut
  snippet is still insufficient); a snippet from a path or symbol the model wrote without resolving it
  (untrusted text would pick the files read). *Reopen when:* questions refuted this way are judged correct
  less often than the ones kept
  ([pilot fixes spec](../specs/2026-12-18-reviewbench-pilot-fixes-design.md#decisions), decision 6). Off, every
  prompt is byte for byte what it was (`src/verify-evidence.ts`, `test/fixtures/verify-evidence-off.txt`).

## Gotchas

- A finding dropped by the verifier is still in the JSON `verification` block. A consumer that reads only
  the posted findings will not see it (`src/formats.ts`, `ResultVerificationV2`).
- The verifier call is never retried, not even on a rate limit: a rate-limited verifier fails open
  (`attempt` in `src/engine.ts`).
- `low` confidence has two sources, the model and an `inconclusive` verdict; precision per confidence mixes them.
