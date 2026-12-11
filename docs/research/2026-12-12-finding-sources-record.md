# Finding sources: the record

This page keeps the context, the history, a deviation from the roadmap and the open owner questions behind
[finding sources](../features/finding-sources.md#decisions).

## Why findings record their sources

Proposed on 2026-12-03 (design: layer 1 of the own review prompt spec, kept in the
[own prompt record](2026-12-12-own-prompt-record.md#the-design-in-detail)). The index was at schema version 3,
with no source, provider or model column in its `findings` table, and no field of `Finding`, `ResultFindingV2`
or `VerifiedFields` recorded a call. Before it, a detective review made several calls per batch, the normal patrol call and one per K9
unit, and their findings were joined into one list with no label (`settleK9Calls` and `reviewBatch` in
`src/engine.ts`). Deduplication kept one finding per path, line and topic, the more severe, and dropped the
other (`dedupeFindings`). After that, nothing said which call found a defect, or that two calls found the
same one. Calls had labels, but only for cost and logs.

Three things needed that fact:

- Admitting or removing a K9 unit ([admission rule](2026-12-12-k9-units-record.md#admission-rule)) counts
  each unit's catches and its findings that match no known defect. That count was made by reading logs of
  research runs.
- A repository's own prompt must have its findings marked where they are posted.
- Any test of whether agreement between two calls predicts a correct finding needs to know that two calls
  agreed.

## Status history

The first status line said `prompt` was typed but not produced and the comment mark was not built. Both are
built: the review call's source is `prompt` when an own prompt runs instead (`callSource` in
`src/engine.ts`), and the comment marks own-prompt findings with `📝 Own prompt` (`OWN_PROMPT_MARK` in
`src/review-format/render.ts`). The severity-tie amendment of 2026-12-06 was first written as "implemented on
the branch of the open pull request `fix/k9-findings-and-dedupe`"; it is on `main` (`sourceSpecificity` and
`dedupeFindings` in `src/engine.ts`).

## The tie order against the roadmap

The recall roadmap's wave 0, change 3
([plan](2026-12-12-recall-roadmap-record.md#wave-0-free-fixes)) kept verified K9 findings
outside the batch (`batchFileFindings` with `allFiles`) and asked for `k9:*` to win a severity tie, ordering
the narrower call before confidence and putting the engine last. The code follows the 2026-12-06 tie rule
instead: confidence before the narrower call, and the engine's notice above the patrol call. Code wins.

## Status unclear (owner to confirm)

- Default findings record the call `patrol-v2` although the mode is `patrol` (`callSource`, `src/engine.ts`).
  Keep `patrol-v2` as the source name (it tells 1.x-prompt and v2-prompt findings apart in the index), or
  rename it to `patrol`?
- The tie rule names only K9, own prompt, engine and patrol. `squad:specialist` and `patrol-v2` rank with
  `patrol` (`sourceSpecificity`). Should a squad specialist, narrow like a K9 unit, outrank patrol on a tie?
