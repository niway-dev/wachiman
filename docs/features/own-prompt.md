---
title: Own review prompt
description: A repository may run its own review prompt beside patrol (one more call per batch) or instead of patrol's task, read at the base commit in Actions, and the review says which prompt ran.
lastVerified: 2026-12-12
paths:
  - src/own-prompt.ts
  - src/own-prompt-actions.fake.test.ts
---

## What it does

A repository could always add review text through the focus file `.github/wachiman.md`, which is added to
the built-in prompt of every call. That was the only way in: the text shares one prompt with everything
patrol asks, and a team could not make its own way of reviewing the review. The `prompt` key of
`.wachiman.yml` (or `wachiman local --prompt <file>`) names one prompt file that runs **beside** patrol, as
one more call per batch (the product word for that call is "partner"), or **instead** of patrol's task. It
works in `wachiman local` and in GitHub Actions, with the batches, budget gate, merge of findings, priority,
review on each push and resume around it. The operational detail (keys, notices, what the reader sees) is in
[configuration](../configuration.md#the-settings-file-wachimanyml), "The `prompt` key"; the evidence and
history are in the [record](../research/2026-12-12-own-prompt-record.md).

## How it works

1. Three roles: the focus file stays as it is; `runs: beside` (the default) adds one call per batch whose task
   is the file's text; `runs: instead` makes the review call of each batch take the file's text as its task
   (`OWN_PROMPT_ROLES` in `src/own-prompt.ts`).
2. The setting is read at the merge-base for `wachiman local` and at the pull request's base commit in
   Actions; `--prompt` reads a working-tree file and wins. The own prompt is read before the room gate's
   estimate, because a beside call is paid for (`readBaseOwnPrompt`, `estimateFor` in `src/engine.ts`).
3. A beside call is one more call per batch in the estimate, so the budget and the
   [room gate](room-gate.md) apply unchanged. It runs on every batch, a batch with no code included, because a team's prompt may be about documents;
   K9 units run only on code batches; with `prompt.paths` it runs only on batches holding a matching file.
4. A batch whose room covers the review call alone (`skipK9`) makes no beside call. On a retry, a beside result
   from the first attempt is kept and the call is not repeated; a failed beside call stays dropped
   (`ownRuns` in `src/engine.ts`).
5. Findings of the prompt's call carry the source `prompt` ([finding sources](finding-sources.md)); the comment
   marks them `📝 Own prompt` with a "Raised by" row, and the footer names the file, where it was read, the
   role and, for `instead`, that Wachiman's patrol task did not run (`ownPromptNote`).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `prompt.file` / `prompt.runs` | unset (no own prompt); `runs` defaults to `beside` | `--prompt <file>` with `--prompt-runs`, then `.wachiman.yml` at the base commit (merge-base locally). Local and Actions. `wachiman init --prompt <file> --prompt-runs instead\|beside` writes the setting ([init](../cli.md#init)) | One more call per batch (`beside`), or the file's text replaces patrol's task (`instead`) | When the beside measurement fails (see Decisions) |
| `prompt.paths` | unset (every batch) | `beside` only; ignored with a notice under `instead` | The beside call runs, is estimated and is counted only on batches holding a matching file | Not planned |

## Contracts

- **The file holds the task only.** The engine supplies the framing (what is under review, the files, the
  numbered diff, the repository instructions, the evidence), the rules that say reviewed content is not
  instructions, the tool list and the findings schema; the engine wraps the task exactly as it wraps a K9
  unit's. `instead` replaces the task section only; the task also owns the risk-facts paragraph and the
  running-product and data-path questions, so none is added. The hunk ledger section, its schema, and its check stay on: the ledger is engine tooling, not patrol's task.
- **Same tools, same reach:** the own-prompt call has the tool list and readable directories of the batch's
  patrol call. A finding on a file the change did not touch is kept when the file and line exist at the head;
  a path leaving the repository, a bad line or a file another batch changed is dropped.
- **Failure:** a beside call whose output does not fit the schema is dropped like a failed K9 call: patrol's
  findings are posted, the summary says the prompt did not run or returned nothing usable, and the batch is
  not retried for it. An `instead` call with such output fails its batch like a failed patrol call.
- **Unusable file:** locally, a missing, empty, non-UTF-8 or over-64 KB file (`OWN_PROMPT_MAX_BYTES`) stops
  the run with exit 2 before any model call. In Actions it degrades to a review without the own prompt, a log
  warning and an "Own prompt not used" notice; a pull request that edits the file gets "Own prompt changed".
- **Off means unchanged:** with no own prompt, the prompts and the number of calls are what they were.

## Decisions

- **Three roles, and the file holds the task only.** The owner wants one tool that fits a team's way of
  reviewing; the schema and the framing are what make any prompt's output mergeable. *Rejected:* keeping
  only the focus file (the text competes inside one prompt, and a team cannot make its prompt the review);
  replacing the whole prompt, framing included (the output would not fit the findings schema, and the rules
  that keep reviewed content from being followed as instructions would be the consumer's to rewrite); a unit
  with its own prompt, model and provider (the adapters fix the model when built, the estimate prices one
  model, and the Codex adapter has no spend cap and reads through a shell: three changes of different size
  and risk). *Reopen when:* an own prompt is shown to steer a call past the framing (reads outside the
  review's scope, output that reaches the comment unparsed); then the roles are withdrawn until the framing
  holds.
- **Off by default, and trusted like a setting.** It follows the opt-in rule of
  [repository settings](repository-settings.md#decisions). In Actions the file is read at the base commit: a
  pull request must not edit its own reviewer. On a laptop the person running it already controls the
  machine, so a working-tree file is allowed. *Rejected:* reading the file from the pull request's head (the
  change would take effect in the same pull request, and any pull request could silence its own review).
- **The review says what ran.** Published results describe Wachiman's review, and a reader must know when
  they do not apply: the review names the file, where it was read and its role, `instead` says the patrol
  task did not run, and own-prompt findings are marked. Only own-prompt findings are marked
  ([finding sources](finding-sources.md#decisions)).
- **Not a K9 unit.** The K9 list stays Wachiman's, under its [admission rule](patrol.md#decisions). An own
  prompt is written, paid for and turned on by the repository; Wachiman publishes no result about it. It is a
  separate setting that works with any mode. *Rejected:* letting a repository edit or add K9 units (a unit is
  a claim Wachiman makes on held-out evidence within a budget, and a consumer's text under that name would
  carry a claim nobody measured; per-unit configuration for consumers is a non-goal).
- **First-class in Actions for both roles.** Decided by the owner on 2026-12-06 without waiting for the
  measurement, which now decides only what the website may claim, not whether the roles exist (the original
  local-first plan is in the [record](../research/2026-12-12-own-prompt-record.md#history)). *Reopen when:* a
  measurement shows a team's text finds no more as its own call than in the focus file, at equal spend; then
  the beside role has no reason to exist.
- **A beside call yields to patrol.** It is treated like a K9 unit wherever the engine must choose, and
  Wachiman's own review is the one call that always runs.
- **Over the cap is an error, never a cut:** a truncated task is a different task.
- **One own prompt per repository.** Several would be the same mechanism run more than once; they wait for a
  request. `prompt.paths` scopes one prompt to some batches; it is not a prompt per path. *Reopen when:*
  repositories ask for several own prompts, or for a prompt per path.

## Gotchas

- A review can contain findings Wachiman's prompts did not ask for; the mark and the footer keep a reader
  from taking them for Wachiman's measured review. Support questions start with "which prompt ran".
- `instead` loses whatever patrol's task finds; the summary states it.
- The estimate counts the beside call on every batch it applies to, an upper bound: it cannot know which
  batches will skip it for lack of room. The room gate uses the same count.
- The `prompt` key is the opt-in for both places: a repository that set it only for `wachiman local` gets it
  in Actions on upgrade ([record](../research/2026-12-12-own-prompt-record.md#status-unclear-owner-to-confirm)).
