# A priority order in patrol's prompt, and what else the prompt could lose

- **Date:** 2026-12-02.
- **Question:** patrol (the default review mode, one call per batch) spends most of its output on
  true but minor findings. Does telling that same call to review in priority order (runtime defects
  first, then broken callers and wrong tests, documentation and style last) catch more important
  defects, at patrol's price? And is there redundancy in the prompt worth removing?
- **Status:** no detectable effect on catches at this sample size (four pull requests, eight
  defects, three runs per arm); the difference observed is one catch in 24. The rise in minor
  findings did show in every run (each priority run above each patrol run), though three runs
  per arm is still a small sample. Not worth rerunning as is: only a larger sample could change
  the answer on catches.

## Summary

| | |
| --- | --- |
| Result | No. Priority patrol caught **8 of 24** important defects over three runs, patrol **7 of 24**: inside the spread of either arm (patrol's own runs go from 2 to 3). Detective caught 5 of 8 in its one run. |
| Side effect | Important findings stayed at 8 and 8; minor findings went **up** from 20 to 30 (per run 7, 7, 6 against 8, 11, 11: every priority run above every patrol run). Telling the call to leave docs and style for last did not reduce them. |
| Cost | Not measurably different. Per four pull requests, patrol $1.47, $1.53, $1.58 and priority patrol $1.59, $1.68, $1.49; time, patrol 386, 464, 461 s and priority patrol 470, 503, 445 s. The means differ by +4% cost and +8% time, inside that spread. |
| Verdict | Not worth putting into patrol: no measured gain in catches, more minor findings, and cost and time no better. On this sample, how the prompt orders the work does not detectably change what the call finds. |
| Prompt redundancy | Real but cheap: the fixed text is about 1,900 words (about 2,500 tokens) against about 450,000 cached tokens read and 11,000 to 26,000 tokens written per call. Removing it saves under 1% and, given the result above, is not expected to change catches. |
| Limits | Four pull requests, eight defects, three runs per arm; one scorer instance for run 1 of each arm and another for runs 2 and 3. |

## Method

- **Sample:** four merged agent-orchestrator pull requests that no prompt author had read (9194,
  9298, 9309, 9265, first review each). The reference is CodeRabbit's defects on those heads; an
  independent read rated 8 of them important (merge-blocking or fix soon) and left one out as
  unclear.
- **Arms:** patrol is the engine at commit `16b8bdc7`. Priority patrol is that commit plus one
  paragraph in `buildBatchPrompt`, kept on a local branch (`exp/priority-order`, not published):

  > Review everything, but spend your effort in this order of priority:
  > 1. Runtime defects first: code that crashes, loses or corrupts data, takes the wrong branch,
  >    retries or waits wrongly, leaks, races, or does something other than what its caller
  >    relies on. Trace each changed flow end to end before anything else.
  > 2. Then contracts and tests: a caller or consumer the change breaks, and a test that asserts
  >    the wrong thing or would pass with the defect in place. A wrong assertion is important, not
  >    minor.
  > 3. Documentation, naming and style last, only after 1 and 2 are done.
  >
  > Do not let findings of priority 3 take the place of a search for priority 1 and 2.

  No extra call; everything else of patrol unchanged. Sonnet 5.5, default effort, runs
  sequential.
- **Scoring:** Sonnet scorers, blind to the arm (run labels shuffled per pull request, key kept
  apart). One scorer decided for each defect and run whether a finding catches it (yes, partly,
  no); a second traced every finding at the head and classified it (real important, real minor,
  false, unclear). Counts were taken from the verdict files, not from the scorers' summaries.

## Results

| Arm | Caught, runs 1/2/3 (of 8) | Mean | Partial | Important / minor / false / unclear (3 runs; minor per run) | Cost, mean | Time, mean | Output tokens, mean |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Patrol | 2 / 3 / 2 | 2.3 | 1 / 2 / 2 | 8 / 20 / 1 / 1 (7, 7, 6) | $1.53 | 437 s | 57,799 |
| Priority patrol | 2 / 3 / 3 | 2.7 | 2 / 2 / 0 | 8 / 30 / 0 / 1 (8, 11, 11) | $1.59 | 473 s | 63,247 |
| Detective (one run, for reference) | 5 | | 1 | | $5.78 | | |

Per defect and run (P is patrol, Q is priority patrol; 9298-r1-i01 is left out as unclear):

| Defect | What it is (CodeRabbit's reference, at the head) | P1 | P2 | P3 | Q1 | Q2 | Q3 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 9194-r1-i01 | `version_recovery.go:62`: recovery deletes the journal of a chat still `starting`, before its controller is published | no | no | no | no | no | no |
| 9194-r1-i02 | `version_refresh.go:319`: the move record is deleted after resume even when no chat controller is live | no | no | no | no | no | no |
| 9265-r1-i01 | `environmentActions.ts:98`: the machine identity is read once, so a later adoption makes forget act on the wrong machine | no | no | no | no | partly | no |
| 9265-r1-i02 | `hosts.ts:355`: adoption resolution is not tied to the opened machine, so two empty-id machines can swap | no | yes | no | no | partly | no |
| 9298-r1-i02 | `provider_catalog.go:139`: the database load waits while holding the shared catalog mutex | yes | yes | yes | yes | yes | yes |
| 9309-r1-i01 | `ComposerEditor.tsx:913`: a trailing `?` after a pasted URL starts a merge/split transform loop | yes | yes | yes | yes | yes | yes |
| 9309-r1-i02 | `ComposerEditor.tsx:1023`: a link chip turned to text by arrow keys is not restored when the caret leaves | partly | partly | partly | partly | yes | yes |
| 9309-r1-i03 | `composerLinks.ts:18`: the inline-code checks do not match double-backtick runs | no | partly | partly | partly | no | no |

- Both arms caught 9298-r1-i02 (a global mutex held across a database load) and 9309-r1-i01 (a
  transform loop on a trailing `?` or `:` after a link chip) in every run.
- The one steady difference is 9309-r1-i02 (a link chip not restored after a caret move): priority
  patrol caught it in runs 2 and 3, patrol only partly in all three. It is one defect, and patrol's
  run 2 caught 9265-r1-i02, which no priority run did, so it does not lift the totals out of the
  spread.
- Neither arm caught either 9194 defect (a journal row deleted before proving that what it protects
  is safe). Priority patrol's run 1 found a third instance of that shape outside the reference set:
  a journal row written before a stop step that can fail, never deleted, so recovery withholds the
  live session.
- Cost and time move with output tokens, per pull request in both directions (in run 1, 9194 went
  from $0.66 to $0.45 and 9309 from $0.29 to $0.61), so a single run could not tell the prompt from
  run-to-run noise. Three runs could.

## The prompt's redundancy (read by two judges)

The batch prompt on `main` (`buildBatchPrompt` in `src/engine.ts`, as rendered in
`test/fixtures/golden-prompts/`) was read for redundancy and contradictions by Opus 5.5 and, as an
independent second judge, GPT-6.2 Sol (medium effort). Both found:

1. **The file list twice.** "Every file the review covers" and "This part holds exactly these
   files" are identical when a pull request fits one part. Render the second only when it differs.
2. **The contract format twice.** `FLOW_QUESTIONS` and the data-path section both say "record the
   answer as one entry of `contracts`" and "when an answer shows a defect, report it as a finding as
   well". Say it once.
3. **Question rules that pull against each other.** "A question takes the severity of its worst
   plausible answer" lets a question be a blocker, while a blocker requires naming the failing
   input; the evidence rule separately asks for an extra question when a premise cannot be cited.
   One rule would do.
4. **The prompt itself invites minor findings.** "Review every file of this part, including tests,
   stylesheets, documentation and messages: ... a doc that says something false is a finding",
   plus the "consider" and "info" severities, give every true minor observation a place. This, not
   the order of work, is the likelier cause of the minor volume.

Only Sol: the evidence paragraph repeats question 2 of `FLOW_QUESTIONS` (compare with sibling call
sites), and the contract field list repeats the schema. Only Opus: "Report only code that
contradicts an accepted decision record." stands alone after the ADR notice and, read on its own,
says to report only ADR violations; it should say "On ADRs, report only ...". Sol also called the
opt-in rules (`comments_point_to_docs`, `rewritten_assertions`, `sibling_conventions`) volume
makers; they are off by default and a repository turns them on for exactly that volume, so that is
not counted as a defect.

**What follows.** Items 1 to 3 and the ADR sentence are a clarity cleanup with no expected effect on
catches or cost. Item 4 is the only prompt lever left that could lower cost: a reporting threshold
such as "report a finding only if you can name its consequence or an explicit repository rule it
breaks". It changes behavior, may lose catches, and given the result above (the priority order
was followed by more minor findings in every run, not fewer) its effect cannot be predicted; it
needs the same three-runs-per-arm test before it ships. More catches still come only from the extra lens calls (detective).

## Data

The tables above are the full verdicts; the per-finding files behind them are local only, not
published (they quote code from the reviewed repository): run outputs `/tmp/pr-checks/f4kite-r{1,2,3}` (patrol) and
`/tmp/pr-checks/f4prio-r{1,2,3}` (priority patrol); scorer packages and verdicts in
`/tmp/f4prio-score` and `/tmp/f4prio-score2`; the key in `/tmp/f4prio-key`; the rendered prompt in
`/tmp/patrol-prompt/patrol-batch-prompt.md`.
