---
title: Review questions
description: The questions each batch prompt asks, the contracts answers and their citation check, and the data-path questions the engine picks from added lines.
lastVerified: 2026-12-18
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
about that pattern; with `WACHIMAN_EXP_QUESTIONS` on, two more patterns (trust boundaries, per-item work) are asked too. The engine checks that each entry has the right shape and that its citations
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
| `WACHIMAN_EXP_QUESTIONS` | off (unset) | Operator environment only; `.wachiman.yml` cannot set it. `1` or `true` turns it on, any other value leaves it off | `selectQuestions` also considers `auth-trust-boundary` and `per-item-work` (`EXPERIMENTAL_QUESTIONS`), after the seven registered questions. The batch prompts, the squad gate and the firing log see them like any other question | Remove the switch when the measurement report turns the questions on by default (then move them into `QUESTIONS`) or removes them |
| `WACHIMAN_EXP_CONTRACT_TRACE` | off (unset) | Operator environment only; `.wachiman.yml` cannot set it. `1` or `true` turns it on, any other value leaves it off | `v2` adds item 5 to the flow questions (`flowQuestionsV2`): follow one value from writer to reader and cite both ends. The review task gains the other two rules ([context graph](context-graph.md#contract-trace)). `v1` is unchanged | Remove the switch when the measurement report turns the rules on by default or removes them |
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
  array's order sets the prompt order and the log order. A question behind `WACHIMAN_EXP_QUESTIONS`
  goes to `EXPERIMENTAL_QUESTIONS` instead and is selected only with the switch on.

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

- **The two data-path questions behind `WACHIMAN_EXP_QUESTIONS` are one intervention.**
  `auth-trust-boundary` (an optional proof, a credential that stays, an identity read from the
  request) and `per-item-work` (I/O in a loop, a diagnostic built on every call) follow the existing
  question contract and are selected by the engine from added lines. Attribution matches finding and
  contract text to each question by keywords, so it can say a question fired and that a finding
  mentions its risk, never which question caused a judged finding; the benchmark report states
  per-question numbers as firing counts only. *Rejected:* always-on specialists (the held-out
  admission rule in [patrol](patrol.md#decisions)); one combined question in every batch, which
  breaks the byte-identical prompt of a batch with no pattern; claiming separate effects from one
  arm. *Reopen when:* the intervention passes but one question never fires or never leads to a
  finding, then measure them in separate arms before keeping both. The 20 % firing signal above is
  tested on a corpus of UI, docs and CI files (`src/questions/data-path-firing.test.ts`).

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
- `src/questions/auth-trust-boundary.ts` only reads non-test source files. Its presence-only check
  needs a check call on a line that also names an auth word (`pkce`, `token`, `sig`, `jwt`, `session`
  and similar): a name with `verif`, `valid`, `check`, `compar`, `authori[sz]`, `authenticat` or
  `assert`, `timingSafeEqual`, `compare_digest`, `jwt.verify` or `constructEvent`, within 5 added lines.
  So `if (token)` beside `validateInput(form)` stays silent. It recognises `if (proof)`, `proof &&
  check(`, `!proof || check(`, `proof ? check(...) : ...`, a header read through `get`/`header` and the
  Python and Go forms of `if proof:` and `proof != ""`; a mandatory guard (`if (!token)`, `if not
  token:`) is not a presence-only check. A guard whose check lives in unchanged code is missed, and a
  proof that is only passed on (`if (verifier) exchange(code, verifier)`, no check call) is not a
  check. A credential write needs a flow word (exchange, callback, logout, revoke, rotate, refresh,
  login) within 40 added lines. Identity is read from `body`, `query` and `headers` as a property,
  a subscript, a call (`c.req.query("userId")`, `req.header("x-tenant-id")`), a destructuring from
  `req.body`, a Go accessor (`r.Header.Get`, `r.URL.Query().Get`) or Express `req.param(...)`, which also
  reads the body and the query. Route params read as `req.params.x` or `c.req.param(...)` are not.
- Both questions share `src/questions/source-lines.ts`: they skip test and spec files (`spec/`,
  `_spec`, `*Test.java` and similar), added lines over 500 characters and comment lines. The added
  lines of all hunks of a file arrive as one list without the context lines, so a block comment or
  docstring counts only when a later added line holds a plausible closer (a line that ends with the
  terminator, is not a `//` or `#` comment and, for a triple quote, has no `=`, `(` or `{` before it); an
  opener with no closer in the added lines hides only its own line, and the code of the next hunks
  stays visible. Two limits remain without hunk boundaries: a lone docstring closer whose opener is an
  unchanged line is read as an opener when a later added line holds a closer, and a closer that
  belongs to another comment closes the wrong one. Both only hide code from the hint.
- `src/questions/per-item-work.ts` needs the I/O call within 12 added lines of the loop header and
  indented deeper than it, before the first line back at the header's depth, so a loop whose body is
  unchanged context is missed. Two shapes fire without a body: an async callback passed to the loop
  (`items.map(async`), and an I/O call on the loop header line itself. An awaited call
  counts only when its name says I/O (`get`, `load`, `read`, `query`, `save` and similar), and a
  SQL string counts only in upper case and in its full shape (`SELECT ... FROM`, the first line of a
  multi-line `SELECT`, `INSERT INTO`, `UPDATE x SET`, `DELETE FROM`), so UI text such as `'Select all'`
  does not; lower-case SQL in a string is missed unless a call such as `.query(` surrounds it. A
  diagnostic counts only when its argument serializes (`JSON.stringify`, `join`, `map`, `.stack`,
  `json.dumps`) outside the block of a debug guard (`if (debug) {`, `isEnabledFor`): the guard word
  must be in the `if` condition (its balanced parentheses, or the text before the colon), after a
  call too (`if (getLevel() === DEBUG)`), and the first line back at the guard's depth ends the guard.
