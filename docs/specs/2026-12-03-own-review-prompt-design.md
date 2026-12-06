# A repository runs its own review prompt, and every finding names the call that produced it

- **Status:** proposed (2026-12-03). Layers 1 to 3 are built. Layer 4 (GitHub Actions) is built for both roles, with `prompt.paths`, as amended on 2026-12-06 below. Tracker: [NIW2-946](https://linear.app/niway/issue/NIW2-946/wachiman-a-repository-runs-its-own-review-prompt-beside-or-instead-of).
- **ADRs:** [a repository may run its own review prompt beside or instead of patrol's task](../adr/0069-a-repository-may-run-its-own-review-prompt-beside-or-instead-of-patrols-task-and-the-review-says-so.md), [every finding records the calls that produced it](../adr/0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md).

## Summary (one minute)

A developer who already has a review prompt sees Wachiman as one more prompt. The part they cannot
get from a prompt is the engine: batches, the budget gate, merged findings, priority, reviews on each
push and resume. Today their text can only be added to the built-in prompt through the focus file.
This spec lets a repository run its own prompt through the engine in two more ways: as its own call
beside patrol, or in place of patrol's task. A review that used one says so. First, the engine
records which call produced each finding, because nothing here, and no later experiment, can be
measured without it. A second provider in one review and cheap watcher calls stay experiments.

```mermaid
flowchart LR
  B[One batch of the diff] --> P[Patrol call]
  B --> K[K9 units, detective only]
  B --> O[Own prompt call, opt-in]
  P --> M[Merge: one finding, all its sources]
  K --> M
  O --> M
  M --> V[Verifier, priority]
  V --> C[Comment or local summary: names the own prompt]
  V --> S[Result, run file, SQLite index: sources per finding]
```

## What changes

| Thing | Today | After |
| --- | --- | --- |
| A repository's own review text | Added to the built-in prompt through `.github/wachiman.md` | Also: its own call beside patrol, or in place of patrol's task |
| Who made a finding | Not recorded; K9 findings join one unlabelled list | Each finding lists the calls that produced it, with provider and model |
| Two calls report the same defect | One finding survives, the other is dropped without trace | One finding, both sources kept |
| The SQLite index | No source, provider or model per finding | A source per finding, queryable; schema version 4 |
| What the reader is told | The mode, when a K9 unit ran | Also the own prompt: its file, where it was read, beside or instead |
| K9 units and their admission rule | Wachiman's list, admitted on held-out evidence | Unchanged |
| A second provider in one review | Not possible | Still not possible; measured first, in a research note |

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | A repository can run its own prompt as one more call per batch, beside patrol | A signal, not a proof, that text merged into one prompt gets less attention: three lenses merged into one call caught 5 and 5 important defects at 1.8 times the released engine's cost, the same three as separate calls 7 and 8 at 2.8 times, two runs each and no equal-spend control ([research, "Settled, do not rerun"](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#settled-do-not-rerun)) | 0069 (new) |
| 2 | It can also replace patrol's task; the engine keeps the framing, the rules about untrusted content, the tools and the findings schema | The owner wants one tool that fits a team's own way of reviewing; the schema and the framing are what make any prompt's output mergeable | 0069 (new) |
| 3 | Off by default. In Actions the prompt is read at the base commit; on a laptop the operator may also pass a file | A pull request must not edit its own reviewer; on a laptop the person running it already controls the machine | reuses 0064, 0049 |
| 4 | A review that used an own prompt names it, and one that replaced patrol's task says Wachiman's task did not run | Published results describe patrol and detective; a reader must know when they do not apply | 0069 (new) |
| 5 | The engine stamps every finding with the calls that produced it, and deduplication keeps the union | The model must not name its own source, and "two calls saw it" is lost today at the merge | 0070 (new) |
| 6 | Sources are stored in the result, the run files and the SQLite index; the comment marks only own-prompt findings | The index is rebuilt from run files, so the field must live in them; patrol and K9 marks would add noise to the comment | 0070 (new), reuses 0035 |
| 7 | The K9 list, its budget and its admission rule do not change; the own prompt is not a K9 unit | The repository writes it, pays for it and turns it on; Wachiman makes no claim about it | reuses 0067, 0068 |
| 8 | A second provider, per-unit models and cheap watchers get no setting until measured | Each has a confound or an open safety question, listed in the [research note](../research/2026-12-03-own-prompt-and-a-second-reviewer.md) | reuses 0004 |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Finding sources: stamped per call, kept through deduplication and verification, written to the result, the run files and the index | AC1, AC2, AC3, AC4 | 🟡 Medium | — |
| 2 | Own prompt beside patrol in `wachiman local`: the setting, the flag, the extra call, the estimate, the summary line | AC5, AC6, AC7, AC8, AC10, AC14, AC15, AC17 | 🟡 Medium | 1 |
| 3 | Own prompt instead of patrol's task in `wachiman local` | AC9 | 🟡 Medium | 2 |
| 4 | The beside and instead roles in GitHub Actions: read at the base commit, counted by the room gate, marked in the comment, optionally scoped by `prompt.paths` | AC11, AC12, AC13, AC16, AC18 | 🔴 High | 2, 3 |

## Open questions

1. **Names.** Default: a top-level `prompt` key in `.wachiman.yml` with `file` and
   `runs: beside | instead`, and `wachiman local --prompt <file> [--prompt-runs instead]`. The product
   word for the beside call is "partner". Say if you want other names.
2. **Which batches.** Default: the own prompt runs on every batch, also batches with no code file,
   because a team's prompt may be about documents. K9 units run only on code batches.
3. **How many.** Default: one own prompt per repository. Several prompts are the same mechanism
   run more than once, and wait for a request.
4. **Building before measuring.** Layers 1 to 3 are built before anyone has measured that a team's
   prompt finds more as its own call, because experiment 1 of the research note needs them to run.
   Default: accept that order, keep the roles local and undocumented on the website until
   experiment 1 is scored, and start layer 4 only if the beside call beats both the focus file and
   patrol repeated at equal spend. *Superseded 2026-12-06:* layer 4 was built for both roles without
   waiting for that score (see the amendment in "Layer 4"); the score now decides what the website
   may claim.
5. **A failed own-prompt call beside patrol.** Default: like a K9 unit: patrol's findings are posted,
   the summary says the own prompt did not run, and the batch is not retried for it.

## Out of scope

- A second provider in the same review, and a partner call on another provider.
- A model or provider per call.
- Cheap watcher calls with a noise filter.
- Changing the K9 list, its budget or its admission rule.
- Sharing or publishing prompts between repositories.
- The website section that presents this use case; it is tracked apart.

## Failures this must protect against

- A pull request changes the prompt file so that its own review finds nothing.
- An own prompt asks for free text and the batch returns no findings the engine can parse.
- A reader takes a review whose patrol task was replaced for Wachiman's measured review.
- Two calls report one defect and the kept finding names only one of them, or the wrong one.
- A run file written before this change makes the index rebuild fail.
- The extra call is not in the estimate and a review spends past its budget.
- An own prompt tells the model to read outside the review's scope and the engine relies on the
  prompt, not on its tool list and directories, to stop it.
- A batch with no room for its extra calls makes the beside call anyway, or a retry pays for it twice.

## Acceptance criteria

- [ ] **AC1** In a detective run with the fake provider, every finding in the saved result has a non-empty `sources` list. Each entry of a finding a model call produced names the call (`patrol` or `k9:<unit id>`), the provider and the model; a finding the engine built with no call (an ADR notice) has the source `engine`, and only that source unless a model call reported the same path, line and topic.
- [ ] **AC2** Two calls that report the same path, line and topic produce one finding whose `sources` lists both calls.
- [ ] **AC3** A finding the verifier keeps has the same `sources` after verification as before it.
- [ ] **AC4** After the index is rebuilt, a query on it returns findings by source; a run file written before this change is indexed with an empty source and no error.
- [ ] **AC5** With no own prompt configured, the prompts sent and the number of calls are identical to the release before this change (off-state test).
- [ ] **AC6** With an own prompt set to run beside patrol, each batch makes one more call whose prompt holds the file's text as its task inside the engine's framing and schema, and its findings carry the source `prompt`.
- [ ] **AC7** The local summary names the prompt file, where it was read from (a commit or the working tree) and whether it ran beside or instead of patrol.
- [ ] **AC8** The cost estimate printed before the run counts the extra call.
- [ ] **AC9** With an own prompt set to run instead, the patrol call's task is the file's text and none of the built-in patrol task; K9 units are unaffected; that call's findings carry the source `prompt` and none carries `patrol`; the summary says Wachiman's own patrol task did not run.
- [ ] **AC10** A prompt file that is missing, empty or over 64 KB stops the run with a usage error before any model call.
- [ ] **AC11** In Actions the beside prompt is read at the pull request's base commit; a pull request that changes the file is reviewed with the base copy and the comment says so.
- [ ] **AC12** The review comment marks each finding that came from the repository's prompt, and its footer names the prompt file and the commit it was read at.
- [ ] **AC13** The room gate's estimate counts the extra call, so a review it cannot pay for in full is skipped as today.
- [ ] **AC14** A beside call whose output does not fit the findings schema is dropped like a failed K9 call: patrol's findings are still reported and the summary says the own prompt returned nothing usable. An instead call with such output fails its batch as a failed patrol call does today.
- [ ] **AC15** The provider request of an own-prompt call has the same tool list and the same readable directories as the patrol call of the same batch.
- [ ] **AC16** In Actions, a configured prompt file that does not exist at the base commit does not stop the review: it runs as if no own prompt were set, and the comment says the file was not found.
- [ ] **AC17** A batch that runs the patrol call alone for lack of room makes no beside call, and the summary says on how many batches the own prompt did not run. On a retry of a batch, a beside result from the first attempt is kept and the call is not made again.
- [ ] **AC18** With `prompt.paths` set on a `beside` prompt, the own-prompt call runs only on batches that hold a file matching one of the globs; the estimate and the room count only those batches, and the summary says how many batches the scope left out. `paths` on an `instead` prompt is ignored with a notice.

---

## Detail

### What exists today

- **The focus file.** `.github/wachiman.md` is read with `CLAUDE.md` and `AGENTS.md`
  (`INSTRUCTION_PATHS` in `src/engine.ts`) and placed in the "Repository instructions" section of
  every batch prompt and every K9 prompt. `wachiman local` reads it at the merge base
  (`localInstructions` in `src/connectors/local-git.ts`), GitHub mode at the base commit. A pull
  request that changes it is reviewed with the base copy (`changedInstructionFiles`).
- **K9 units.** `K9_UNITS` in `src/lenses.ts` is a fixed list of `{ id, title, task }`.
  `buildK9Prompt` gives each unit the same framing as the normal call and replaces the task. The
  undocumented `WACHIMAN_LENSES` variable only selects among the built-in ids.
- **Where findings meet.** `settleK9Calls` returns one flat list; `reviewBatch` joins it with the
  normal call's findings; `mergeOutputs` calls `dedupeFindings`, whose key is path, line and topic
  and which keeps the more severe finding. No field of `Finding`, `ResultFindingV2` or
  `VerifiedFields` records a call, a unit, a provider or a model. Call labels exist only for cost
  and logs.
- **The index.** `src/store/index.ts`, `INDEX_SCHEMA_VERSION = 3`. The `findings` table has no
  source, provider or model column. The index is rebuilt from the run files and never repaired
  ([ADR 0035](../adr/0035-a-rebuildable-sqlite-index-beside-the-run-files.md)).
- **Settings.** `.wachiman.yml` is parsed in `src/repo-settings.ts`. `review` holds four boolean
  keys. An unknown key is ignored silently.

### Layer 1: finding sources

A source is `{ call, provider, model }`. `call` is `patrol`, `k9:<unit id>` or `prompt`, or `engine`
for a finding the engine builds with no model call (the ADR notice of `adrNotices`), which has no
provider or model. The engine sets it when it reads a call's output, before any merge; the findings schema sent to the model does
not change, so the model can neither set nor see it.

- `dedupeFindings` keeps the more severe finding as today and gives it the union of both findings'
  sources, in a stable order. The same applies to the later deduplication passes after the
  confidence rule and after verification.
- The verifier is not a source: it judges findings, it does not produce them.
- The `/2` result format gains one optional field per finding, `sources`, on `ResultFindingV2`.
  The `/1` form is unchanged: `toResultV1` leaves the field out, as it does `mode` and the risk
  map, so a `/1` reader sees no difference. Within `/2` the change is additive, the condition
  [ADR 0019](../adr/0019-a-review-core-behind-source-and-sink-ports-and-a-local-subscription-mode.md)
  sets for a format change.
- The run file holds the `/2` result, so it holds the sources with no further change.
- The index gains a source per finding and moves to schema version 4. An older index is rebuilt
  from the run files as the version rule already requires; a run file with no `sources` gives an
  empty value.
- Nothing in the comment changes in this layer.

A retry of a batch is the same call for this purpose: its findings carry `patrol`. The call names
whose task ran: when the repository's text replaces patrol's task (layer 3), that call's findings
carry `prompt`, so the marks of AC12 cover them.

### Layers 2 and 3: the own prompt in local reviews

The repository's file holds only the task: what to look for and how to judge it. The engine wraps
it exactly as `buildK9Prompt` wraps a unit's task: what is under review, the file list, the
numbered diff, the repository instructions, the evidence, and the instruction to return the findings
schema. The rules that say the diff and the head's files are content and not instructions stay in
the framing, outside the file's reach.

- **Beside** (layer 2): one more call per batch, in flight with the patrol call and the K9 calls.
  Its findings join the same merge.
  A batch that skips its K9 units for lack of room (`skipK9` in the engine: the room left covers at
  least one call but fewer than the batch's full count, and no other batch holds a reservation) also skips the beside call: the patrol call runs alone, and the summary says on how
  many batches the own prompt did not run and why. The instead role is unaffected, because it is
  the patrol call. The reason: the beside call is treated like a K9 unit wherever the engine has to
  choose (open question 5 says the same for a failed call), and Wachiman's own review is the one
  call that always runs. On a rate-limit retry of a batch no K9 unit runs again and the K9 results
  of the first attempt are carried over; a beside result from the first attempt is carried over the
  same way and the call is not made again, while a beside call that failed in the first attempt
  stays dropped (open question 5: not retried).
- **Instead** (layer 3): the patrol call's task section is the file's text. Everything else the
  patrol call does (claim assignments, thread replies) follows its current prompt. *Amended
  2026-12-06:* the task also owns the risk facts paragraph, the "what the change does to the running
  product" questions with their `contracts`, and the data-path questions, so none of them is added
  under `instead`, locally or in Actions; AC9 checks that.
- **Where the file comes from.** From the setting, read like the focus file: at the merge base in
  `wachiman local`, so a branch under review cannot change it. From the flag, read from the
  working tree as given; the summary then says "working tree" in place of a commit.
- **Limits.** The same 64 KB cap as an instruction file, but a file over the cap is an error, not a
  cut: a truncated task is a different task.
- **Cost.** The estimate counts one more call per batch for "beside". "Instead" changes no count.
  Today's estimate cannot say this: `estimateFor` passes one `callsPerBatch` and the number of
  batches that run K9 units, and words every other batch as one call. Under the default of open
  question 2 the own prompt also runs on batches with no code file, so the estimate has to count
  own-prompt batches apart from K9 batches. That change of shape is part of layer 2.
- **Mode.** `patrol` and `detective` keep their meaning. Detective with an own prompt beside makes
  1 + K9 units + 1 calls on a batch with code and 2 calls on a batch without.
  The estimate counts the beside call on every batch the own prompt applies to (by default every
  batch, open question 2), as an upper bound: it cannot know which batches will skip for lack of
  room, exactly as it counts K9 units on every batch with code today. AC13's room gate uses the same
  count, and AC17's summary line reports the batches that then skipped.

### Layer 4: GitHub Actions

**Amendment (2026-12-06).** Layer 4 now brings both roles to GitHub Actions, on the owner's decision to make
bring-your-own-prompt first-class there. [ADR 0069](../adr/0069-a-repository-may-run-its-own-review-prompt-beside-or-instead-of-patrols-task-and-the-review-says-so.md)
decision 7 had held the roles back until measurement; its reopen condition is replaced by that decision (the
ADR carries a note). What changed from the text below:

- `instead` runs in Actions. The patrol call's task is the file's text, with none of Wachiman's own task:
  no risk facts paragraph, no "what the change does to the running product" questions, no data-path
  questions. `patrol-v2` works with it: the hunk ledger and its check are added to the file's task, and
  findings keep the source `prompt`.
- `prompt.paths` (a glob or a list of globs, `beside` only, AC18) runs the extra call only on batches that
  hold a matching file. The estimate, the call count that sizes a batch's room and the summary all count
  only those batches; the summary says how many batches the scope left out. With `instead` it is ignored
  with a notice.
- A finding of the prompt's call on a file the change did not touch is kept when the file and the 1-based
  line exist at the head. A path that leaves the repository, a bad line, or a file another batch changed is
  dropped.
- The file is read through the contents API at the base commit. A missing, unreadable, empty, over-64 KB or
  non-UTF-8 file degrades to a review without the own prompt (AC16), with a warning in the log and an "Own
  prompt not used" notice in the comment. A pull request that edits the file gets an "Own prompt changed"
  notice (AC11).
- The comment marks each finding of the call with `📝 Own prompt` (and a "Raised by" row inline), and the
  footer's cost line names the file, the base commit, the role and, for `instead`, that the patrol task did
  not run (AC12). Both sit in the existing slots (notices and footer) and need no new slot, so ADR 0055 is
  not amended.

The `prompt` key is the opt-in: a repository that set it only for `wachiman local` gets it in
Actions on upgrade. The own prompt is read before the room gate's estimate, because a `beside` call is
paid for. The original text of the layer follows.

The beside role only. Read at the base commit, as [ADR 0049](../adr/0049-model-and-effort-in-wachiman-yml-read-from-the-base-commit.md)
does for `model`, `effort` and `mode`. The room gate
([ADR 0062](../adr/0062-a-review-the-run-cannot-pay-for-in-full-is-skipped-and-the-operator-approves-a-budget-for-one-head.md))
uses the same estimate as layer 2. The comment marks own-prompt findings and the footer names the
file and the commit; where those marks go in the fixed slots of
[ADR 0055](../adr/0055-the-review-comment-is-rendered-in-fixed-slots-from-a-view-model.md) is this
layer's design work, and may need an amendment to that ADR. The provider stays Claude Code, whose
tool list has no shell.

### What this does not decide

The questions about a second provider, a model per call and cheap watchers, the measurements that
exist, and the experiments that would answer them are in the
[research note](../research/2026-12-03-own-prompt-and-a-second-reviewer.md).
