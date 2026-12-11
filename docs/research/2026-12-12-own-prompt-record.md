# Own review prompt: the record

This page keeps the reason, the evidence, the history, the rejected designs in full and the open owner
questions behind the [own review prompt](../features/own-prompt.md#decisions). The design and its acceptance
criteria (the own review prompt spec of 2026-12-03, tracker
[NIW2-946](https://linear.app/niway/issue/NIW2-946/wachiman-a-repository-runs-its-own-review-prompt-beside-or-instead-of))
are kept below in [the design in detail](#the-design-in-detail).
Experiments and the products read: [research note](2026-12-03-own-prompt-and-a-second-reviewer.md).

## Why

Proposed on 2026-12-03. The owner reported that day that two developers who were shown the tool declined it
because they already have their own review prompts. What they do not have is what surrounds the prompt: the
split into batches, the budget gate, the merge of findings, priority, a review on each push, and resume of a
partial review. A developer who has a prompt sees Wachiman as one more prompt.

## Evidence

Two measurements in this repository suggest that where a question sits matters:

- Three lenses merged into one call caught 5 and 5 important held-out defects at 1.8 times the released
  engine's cost; the same three as separate calls caught 7 and 8 at 2.8 times. The arms differ in spend, have
  two runs each, and have no equal-spend control, which the third rule of the
  [K9 admission rule](2026-12-12-k9-units-record.md#the-eight-rules) asks for.
- Reordering the work inside patrol's prompt changed nothing detectable
  ([research, "Settled, do not rerun"](https://github.com/niway-dev/wachiman/blob/4e362c19502f239082497d8f10825648e8d6f451/docs/research/2026-11-29-what-the-reviewer-lacks.md#settled-do-not-rerun)).

Both are about Wachiman's own lenses, not about a repository's prompt. **Not measured:** whether a team's
text gains the same way from its own call. That measurement (experiment 1 of the research note) is what the
first reopen condition of the feature doc waits for, and what decides what the website may claim.

## Prior art

The review products read for the research note all merge a team's rules into their own prompt or rules
block. None was found that runs the team's prompt as a separate call.

## History

- **Original plan (2026-12-03): local first, Actions only on evidence.** The beside and instead roles were
  built in `wachiman local` first, because experiment 1 cannot run without them. The beside role was to reach
  GitHub Actions only if that experiment showed the beside call finds more than the same text in the focus
  file and more than patrol repeated at equal spend; the instead role was to stay local until a measurement of
  its own showed what a repository loses and gains by replacing patrol's task. Building before measuring was
  accepted because the experiment needs the roles.
- **Reversed 2026-12-06:** the owner made bring-your-own-prompt first-class in GitHub Actions for both roles,
  read at the base commit, without waiting for the measurement. The measurement still decides what the
  website may claim, not whether the roles exist. `prompt.paths` (beside only) was added the same day.
- The build was four layers: finding sources; beside, locally; instead, locally; Actions (risks medium,
  medium, medium, high).
- The first design expected that the comment would need a new place for the prompt's name and the
  per-finding mark, possibly amending [review comment](../features/review-comment.md). It did not: the notices,
  the footer and the "Raised by" row are existing slots. Marking by source needed
  [finding sources](../features/finding-sources.md) first; it is built.
- The first design said modes stay `patrol` and `detective`, and that an own prompt's cost sits outside
  detective's budget. Version 2 retired `detective` (`REVIEW_MODES = ["patrol"]` in `src/lenses.ts`); the own
  prompt still works with any mode.

## Rejected in full

- **A unit that carries its own prompt, model and provider.** One mechanism for own prompts, a second
  provider and cheap watchers. But the adapters fix the model when they are built, the estimate prices one
  model, and the Codex adapter has no spend cap and reads through a shell, so this is three changes of
  different size and risk, not one.
- **Let a repository edit or add K9 units.** It reuses the unit mechanism as is. But a unit is a claim
  Wachiman makes on held-out evidence within a budget; both the mode-setting and the admission decisions list
  per-unit configuration for consumers as a non-goal.

## Non-goals

- More than one own prompt per repository.
- A model or a provider chosen per call; a second provider in the same review
  ([providers](../features/providers.md) leaves that to a separate decision). Since then, named K9 units may run
  on Codex locally ([Codex provider](../features/codex-provider.md#decisions)); the own prompt still has no
  per-call provider.
- A catalogue of prompts, or sharing them between repositories.
- Any claim about how well a repository's own prompt reviews.
- Cheap watcher calls with a noise filter, and a partner call on another provider. A second provider,
  per-unit models and cheap watchers get no setting until measured: each has a confound or an open safety
  question, listed in the [research note](2026-12-03-own-prompt-and-a-second-reviewer.md), which also holds
  the measurements that exist and the experiments that would answer them.
- Changing the K9 list, its budget or its admission rule.
- The website section that presents this use case; it is tracked apart.

## The design in detail

Status when the spec was deleted: all four layers built (layer 4, GitHub Actions, for both roles and with
`prompt.paths`, as amended on 2026-12-06).

**Before the change.** The focus file `.github/wachiman.md` was read with `CLAUDE.md` and `AGENTS.md`
(`INSTRUCTION_PATHS` in `src/engine.ts`) into the "Repository instructions" section of every batch and K9
prompt; `wachiman local` read it at the merge base (`localInstructions` in `src/connectors/local-git.ts`),
GitHub mode at the base commit, and a pull request that changed it was reviewed with the base copy
(`changedInstructionFiles`). `K9_UNITS` was a fixed list of `{ id, title, task }`; `buildK9Prompt` gave each
unit the normal call's framing with its own task; `WACHIMAN_LENSES` only selected built-in ids. `.wachiman.yml`
(`src/repo-settings.ts`) had four boolean `review` keys and ignored an unknown key silently.

**The flow.** One batch of the diff feeds the patrol call, the K9 units (then detective only) and the own
prompt call (opt-in); a merge keeps one finding with all its sources; the verifier and priority follow; the
comment or local summary names the own prompt, and the result, run file and SQLite index hold the sources.

**What changed, as designed:** a repository's text could run as its own call beside patrol or in place of
patrol's task, besides the focus file; each finding lists its calls with provider and model; two calls on one
defect keep one finding and both sources (before, the other was dropped without trace); the index gains a
source per finding (schema version 4); the reader is told the own prompt's file, where it was read and its
role; the K9 list and its admission rule are unchanged; a second provider in one review stays impossible,
measured first in the research note.

**Layer details that are not in the feature doc:**

- A batch retry is the same call for sourcing: its findings carry the first attempt's call. Every
  deduplication pass (after the confidence rule and after verification too) keeps the union of sources.
- The beside call is in flight together with the patrol call and the K9 calls. `skipK9` means the room left
  covers at least one call but fewer than the batch's full count, and no other batch holds a reservation; the
  summary then says on how many batches the own prompt did not run and why (`src/own-prompt.ts`).
- Under `instead`, everything else the patrol call does (claim assignments, thread replies) follows its
  current prompt.
- A flag-given file is read from the working tree as given, and the summary says "working tree" in place of a
  commit (`ownPromptFrom`).
- Cost: the old estimate (`estimateFor`) took one `callsPerBatch` and the number of K9 batches and counted
  every other batch as one call; because the own prompt also runs on batches with no code file, layer 2
  changed the estimate to count own-prompt batches apart from K9 batches. With K9 units selected and an own
  prompt beside, a batch with code makes 1 + units + 1 calls and a batch without makes 2.
- In Actions the file is read through the contents API at the base commit (`readBaseOwnPrompt`). The original
  layer 4 brought only the beside role there, kept the provider Claude Code (whose tool list has no shell), and
  expected the marks might need a new comment slot.
- **Contradiction, code wins:** the 2026-12-06 amendment said that under `instead` the hunk ledger and its
  check are added to the file's task. The code leaves the ledger section out of the lean prompt (kept in the
  1.x prompt) while the ledger schema and check stay on ([own prompt](../features/own-prompt.md#contracts)).

**Failures the design protects against**, each covered by a contract or test: a pull request edits the prompt
file so its own review finds nothing (base commit); a prompt asks for free text and returns nothing parseable
(dropped or failed batch); a reader takes a replaced review for Wachiman's measured one (mark and footer); two
calls report one defect and the kept finding names only one, or the wrong one (union of sources); a run file
from before the change breaks the index rebuild (indexed with an empty source); the extra call is missing from
the estimate (counted); a prompt tells the model to read outside the review's scope and the engine relies on
the prompt rather than its tool list and directories (same tools and reach as the patrol call); a batch with no
room makes the beside call anyway, or a retry pays for it twice (`skipK9`, carried result).

**Acceptance criteria (AC1 to AC18), all built:** AC1 in a run with K9 units and the fake provider, every
saved finding has a non-empty `sources`, each entry naming call, provider and model, and an engine-built
finding has only `engine` unless a model call reported the same path, line and topic; AC2 two calls on one
key give one finding with both sources; AC3 verification keeps `sources`; AC4 the rebuilt index answers queries
by source, and an older run file indexes with an empty source; AC5 the off-state test; AC6 the beside call's
prompt holds the file as task in the engine's framing and schema, source `prompt`; AC7 the local summary names
the file, commit or working tree, and role; AC8 the printed estimate counts the extra call; AC9 `instead` has
none of the built-in task, K9 unaffected, no `patrol` source, and says patrol's task did not run; AC10 a
missing, empty or over-64 KB file is a usage error before any call; AC11 Actions reads the base copy and says
so when the pull request changes it; AC12 per-finding mark and footer naming file and commit; AC13 the room
gate counts the extra call; AC14 unusable beside output is dropped like a failed K9 call, unusable `instead`
output fails the batch; AC15 same tools and readable directories; AC16 a file missing at the base commit
degrades to no own prompt with a notice; AC17 no beside call without room, counted in the summary, and a
retry keeps the first beside result; AC18 `prompt.paths` limits the call, the estimate and the room to
matching batches, the summary counts the batches left out, and `paths` under `instead` is ignored with a
notice.

## Status unclear (owner to confirm)

1. **Own prompt in Actions on upgrade.** A `prompt` key set only for local runs starts working in Actions
   after an upgrade. The opt-in rule says upgrading alone never changes a repository's reviews, and no
   exception is named for this. Accept it as a named exception in
   [repository settings](../features/repository-settings.md#decisions), or was it covered by the version 2
   major?
2. **"A prompt per path".** `prompt.paths` scopes one prompt to some batches. Is that the answer to the reopen
   condition, or does it stay open?
3. **`detective` in the original text.** The decision named modes `patrol` and `detective`; only `patrol`
   exists (`src/lenses.ts`). The feature doc states the surviving form (works with any mode).
4. **Not traced:** how the `instead` role interacts with the [adaptive squad](../features/adaptive-squad.md).
5. **The ledger under `instead`.** The 2026-12-06 amendment added the hunk ledger to the file's task; the
   code leaves the ledger section out of the lean prompt and keeps the schema and check (see the
   contradiction in [the design in detail](#the-design-in-detail)). Is the code's form the intended one?
