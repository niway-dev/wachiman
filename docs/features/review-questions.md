---
title: Review questions
description: The questions each batch prompt asks, the contracts answers and their citation check, and the data-path questions the engine picks from added lines.
lastVerified: 2026-12-12
paths:
  - src/questions
  - src/contracts.ts
  - src/prompt-v2.ts
  - src/engine.ts
---

## What it does

Every batch of a review answers the same flow questions: what the change does to the running
product, and which existing path it resembles. Each answer is one `contracts` entry with `file:line`
citations. A batch whose added lines show one of seven known defect patterns also gets a question
about that pattern. The engine checks that each entry has the right shape and that its citations
point at real lines in the checked-out head. It never checks that an answer is true. The review
shows the answers in a collapsed "What the change connects to" block. The prompt switch is in
[configuration.md](../configuration.md); this page keeps the rules behind the questions.

## How it works

1. `selectQuestions` in `src/questions/index.ts` runs each question's `applies` over the added lines
   (rows starting with `+`) of every file in the batch. It keeps the questions that match at least
   one file, in registry order.
2. `renderDataPathQuestions` turns the selection into a section headed "Risks this part's added
   lines show". With no match it returns an empty string, so the prompt is unchanged.
3. The batch prompt carries the flow questions (`FLOW_QUESTIONS_V2` in `src/prompt-v2.ts` by
   default, `FLOW_QUESTIONS` in `src/engine.ts` under `v1`), then the selected section.
4. The model answers each question as a `contracts` entry, `closed` with evidence or `open` with the
   question and the files it would read.
5. `parseContracts` drops an entry with the wrong shape and logs why. The batch's findings stay.
6. `checkContracts` in `src/contracts.ts` checks every citation against the head. A failing entry
   gets a warning and `evidence_checked: false`. Its status and text stay as the model wrote them.
7. `mergeContracts` keeps one entry per action and location across batches. A closed entry with
   resolved citations beats a closed one without, which beats an open one.
8. The engine logs the selected question ids for each part, for example
   `Data-path questions for part 1 of 3: bounded-wait`.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_EXP_PROMPT` | `v2` (unset) | Operator environment only; `.wachiman.yml` cannot set it | `v1` uses the older flow-question text and prompt layout. `v2` uses `FLOW_QUESTIONS_V2`. Both add the data-path section | No retirement rule is in code. Remove `v1` when no run still needs it for comparison |

## Contracts

- **Citations are checked, answers are not:** a citation must name a regular file inside the head
  and a line range inside that file. Paths that leave the head, absolute paths and symlinks pointing
  out are refused. Files over 8 MB pass the line count unchecked (`repoLineCounter`).
- **A failed check keeps the answer:** the entry keeps its status and text. It gets
  `evidence_checked: false`, and a closed entry with no citation gets the same flag. The review
  marks such entries as not verified.
- **The engine never changes an entry's status.** Only the model sets `closed` or `open`.
- **One bad entry costs only itself:** a malformed entry is dropped alone. The other entries and the
  batch's findings are kept.
- **The PR body is a claim, not a summary:** the flow questions tell the model to verify the title
  and body against the code.
- **An `open` contract is listed, never run:** the review lists its question and the files it would
  read. No later call runs it; the model judges and the engine decides what runs.
- **A data-path question is one module:** `src/questions/<id>.ts` exports `QUESTION` with `id`
  (kebab-case), `title`, `text` (at most 120 words, plain prose, no heading) and
  `applies(addedLines, filename)`, where the lines have their leading `+` removed
  (`src/questions/types.ts`). It must be added to `QUESTIONS` in `src/questions/index.ts`; that
  array's order sets the prompt order and the log order.

## Decisions

- **The engine picks data-path questions from added lines; the model does not.** The defects these
  questions target were missed because the model never asked the question (Wachiman found 2 of 11
  real Medium+ bugs in the field run; CodeRabbit 6, Pullfrog 4). Letting it choose repeats that gap.
  *Rejected:* asking all five in every batch, which makes CSS, docs and CI batches pay for words and
  reading they do not need (flow questions alone raised re-review cost from $0.27 to $0.57); letting
  the model pick; gating on a risk score, since no indicator is trusted before it is measured. The
  questions raised bugs found from 2 to 7 of 10 at $0.52 instead of $0.59 a batch, but were written
  from those bugs. *Reopen when:* a replay of the field-run pull requests finds no more real bugs with
  them (then remove the ones that found none); or firing batches cost over 25 % more than the field
  average with no confirmed finding; or firing on UI, docs or CI pull requests exceeds 20 % of files
  (then tighten that trigger). Evidence, costs and non-goals: [record](../research/2026-12-11-review-questions-record.md#the-field-run-behind-the-data-path-questions-2026-11-02).
- **A batch with no match leaves the prompt unchanged, byte for byte.** Only batches that show a pattern
  pay for the section. *Rejected:* an always-present "no risks" section, which costs words in every
  batch. *Reopen when:* a question fires on many batches and its answers are never used or never
  lead to a finding.
- **Flow questions go in every batch.** Breadth is kept; a risk gate would skip the small change
  where the question matters most. *Rejected:* gating on fan-in, churn or key paths; agent-driven
  depth, bounded only by a timeout and blind wherever the agent did not look. *Reopen when:* a
  measured indicator predicts confirmed findings on pull requests it was not tuned on. Depth through
  investigations the model requests and the engine admits is designed, not built: [record](../research/2026-12-11-review-questions-record.md#depth-investigation-requested-by-the-model-admitted-by-the-engine-designed-not-built).
- **The engine checks shape and citations, never truth.** A resolved citation shows that a line
  exists, not that the answer follows from it. *Rejected:* a second pass over batch summaries,
  which re-reads conclusions that already say "correct". *Reopen when:* a confirmed finding shows a
  closed entry with resolved citations hid a defect in the code it cites.
- **Entries the check cannot verify stay visible.** The reviewer can judge them. *Rejected:*
  dropping them, which would also hide answers the model got right. *Reopen when:* reviewers show
  they ignore the not-verified flag and it changes nothing they decide.

## Gotchas

- `applies` receives one file's added lines and nothing else. A pattern that spans unchanged code is
  invisible to every question (`selectQuestions`, `src/questions/index.ts`).
- `src/questions/read-error-as-empty.ts` needs the write in the same added lines. A `catch` added to a
  store whose write is unchanged context is missed. It skips test files.
- `src/questions/stale-write-back.ts` only looks 40 added lines either side of a remembered value.
  A write further away is missed.
- `src/questions/bounded-wait.ts` ignores `.tsx` and `.jsx` files. A bare `setTimeout` is not a
  signal; the delay must be named as a timeout or deadline.
- `src/questions/overlapping-calls.ts` does not check whether the await comes before or after the
  write.
- `src/questions/destructive-step.ts` recognises only the calls its name list names, so a delete
  helper with another name is not asked about, and a clear call only within three added lines of a
  loop header. Each miss's example: [record](../research/2026-12-11-review-questions-record.md#known-trigger-misses-with-their-examples).
- `src/questions/secret-redaction.ts` only inspects non-test source files (docs, styles, config and
  tests are excluded so prose and fixture tokens never fire it), ignores added lines over 500
  characters (minified/generated code), and requires paired cues within 40 added lines (a
  redaction/scrubbing helper near sensitive-data, traversal or regex cues; a broader `sanitize`
  helper near sensitive-data or traversal cues so helpers like `sanitizeFilename` stay quiet; or a
  regex op near a secret/token prefix or assignment). Helpers with generic names or cues farther
  apart are missed, though the always-on Patrol v2 prompt and hunk ledger still carry the compact
  invariant check.
- `src/questions/log-error-return-success.ts` requires both the error-level log call and the
  success return to appear in the same file's added lines (within 30 lines, before the next
  function header) with no intervening failure exit. It skips test files. A success return is a bare
  sentinel (`return nil`, `return None`, `return true, "ok"`); a multi-value return carrying an error
  or message (`return nil, fmt.Errorf(...)`, `return nil, ErrNotFound`, `return None, "msg"`) counts
  as a failure exit. Function headers are `function`, `def`, `func`, `fn`, Kotlin `fun`, arrow
  declarations (`const f = (...) =>`), and brace-opened class or object methods; control-flow headers
  (`if`, `for`, `while`, `switch`, `catch`, `else if`) are not headers. A method header whose
  `{` is on the next line (Allman style) is not recognised.
- Tests for the selection and the byte-identical prompt: `src/questions/index.test.ts` and
  `src/questions/prompt-unchanged.test.ts`.
