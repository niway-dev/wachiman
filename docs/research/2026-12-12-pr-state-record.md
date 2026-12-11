# Review state and pr-state: the record

This record keeps the evidence, the failure list, the weak-point answers and the open questions
behind [review state and pr-state](../features/pr-state.md). The contract itself is in the
[pr-state reference](../pr-state.md).

## Evidence

Measured when the command was designed (2026-11-19):

- **Rounds on this repository.** The 60 most recently merged pull requests (2026-11-12 to
  2026-11-19) had 20 with a signed Wachiman review: median 1 round, maximum 5. Round 1 averaged 4.15
  findings; later rounds averaged under 1.
- **Rounds on one private product repository**, counts only: 60 merged pull requests (2026-11-14 to
  2026-11-19), 216 rounds, median 3 per pull request, 14 with 6 or more. Findings per round fell
  from a mean of 3.2 in round 1 to 0.4 from round 4 on, and 30% of rounds were base-update lines with
  no findings. The median time from push to review was 5.1 minutes (p90 12.2), and a round saw a
  median of 5 pull-request events (reviews and finished check suites), which is why a wake per event
  is noisy.
- **Headline count against inline count.** Of the 15 most recent signed reviews here, 7 stated a
  headline count different from their inline comments; in all 14 that stated "N on their lines",
  that figure equalled the inline comments. The gap is by design (info, pre-existing and off-diff
  findings have no thread).
- **Limits.** One owner's workflow. The private sample ran an older engine for part of the window.
  Push times were approximated from commit dates. Nothing measured how many tokens an agent saves;
  the case for the command is a deterministic contract, not cost.

## Failures it protects against

Each maps to a contract in the [pr-state reference](../pr-state.md) and is the rationale of its tests:

- The head moves while `pr-state` reads, so it answers about a head that is no longer current.
- Two attempts on one head (rerun, base update): the older block is read as the current one.
- A forged `wachi:state` block in model output, a file name or the description changes the answer.
- A review that never comes (workflow disabled, failed before posting, skipped by the room gate, no
  credit, ceiling reached) makes `--wait` hang, or is reported as `done`.
- "No findings" on a refused or partial review is read as clean.
- The block outgrows what a review body can hold on a large review and breaks the post.
- A review from an engine without the block is reported `not-reviewed` instead of falling back to
  its sha and partial markers.
- More than 100 threads, or a thread with more than 100 comments (whose last author decides whom
  the thread awaits), hides an unresolved Wachiman finding thread.
- An outdated but unresolved Wachiman thread disappears from the answer.
- `--wait` exceeds the GitHub rate limit or a harness's foreground time limit.
- An agent reads `done` as "ready to merge".
- A base-update line read as a refusal turns every rebased pull request `blocked`.
- Placement counts written before the 422 fallback moves inline comments into the body.
- A scoped review of a few paths read as a review of the whole head.
- A thread drops out of the answer because the author replied, and the pull request reads `done`
  with the thread still open.

## Weak points and answers

The claim was attacked by a model on another provider, given only the claim and the facts.

| Weak point | Answer |
| --- | --- |
| A sha marker cannot tell two attempts on one head apart | The block carries the attempt id the engine already writes (AC10) |
| Some waits have no verdict (skipped, refused, ceiling, failed) | `not-reviewed` with a reason, and the `--wait` timeout (AC8, AC13) |
| A review-only answer does not cover CI or conflicts | Accepted by scope; `done` is defined narrowly and documented |
| The saving might belong in harness event filtering | Accepted: no token saving is claimed; harnesses keep waking agents |
| A local store diverges and has no authority on "fixed" | No store |
| Findings may be parsed from presentation text | Counts come from the block; threads are identified by `wachi:finding` and the own author |

## Acceptance criteria cited in code

Test names and comments cite these numbers from the design: AC1 a block on every POSTed review and
notice; AC2 the block's fields; AC3 trust and neutralising; AC4 the size cap; AC5 the engine's
readers give the same results with and without the block; AC6 the `pr-state` object; AC7 the rule
table and exit codes; AC8 when `done` is allowed; AC9 head moved mid-read; AC10 the latest attempt
decides; AC11 legacy markers; AC12 pagination (a 150-thread fake test); AC13 `--wait` returns or
times out; AC14 at most one read per interval; AC15 `gh event listen` is optional; AC16 the block is
rebuilt after the 422 fallback; AC17 a scoped block never decides.

## Before the design

Review state on GitHub was loose markers: `wachiman sha=` on reviews that covered a head,
`wachi:partial` with an opaque state, `wachi:refusal`, `wachi:ceiling` and `wachi:limit`; notices
carried no sha, and no review carried the engine version. Why the headline count differed from the
inline count was readable only from prose. To learn what Wachiman needed on a pull request an agent
read the comments, or a private script parsed the markers, and the harness woke the agent on any
event or the agent slept. Marker readers were spread across `src/engine.ts`; the design put the
block's writer and reader in one module and left the existing readers on their markers. The local
store (history run files and loop state) was unchanged: `pr-state` adds none.

## Layers

| # | What it built | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | `src/review-state.ts` (schema, writer, reader, size cap); the block on every review POST; the footer pattern accepts it; fixtures | AC1-AC5, AC16 | Medium | — |
| 2 | `wachiman pr-state [<pr>] [--repo] --json`, the rule table, exit codes, help page, `docs/cli.md` row, the [pr-state reference](../pr-state.md), a line in the shipped skills | AC6-AC12, AC17 | Medium | 1 |
| 3 | `--wait`, `--timeout`, `--interval`; optional `gh event listen` acceleration | AC13-AC15 | Low | 2 |

## Status unclear (owner to confirm)

- **Do the engine's own readers ever move to the block?** The design said the block would live
  beside the old markers for one minor release, and the re-review starting point, ceiling sum, limit
  and refusal notices would then read it, behind a test that both encodings agree. The test exists
  (`src/state-block.fake.test.ts`), but the move never happened: `lastReviewState` and the ceiling
  still read `wachiman sha=` and `wachi:partial` (`src/engine.ts`), and only the base-update line
  reads blocks. The owner decides: keep both encodings indefinitely, or plan the move.

## Open questions

- Expose `pr-state` through an MCP server? No MCP server exists in the engine today; the design left
  this undecided.

## Out of scope

- Reading `agent-review sha=` markers left by engine versions before the legacy window closed.
- A GitHub Actions job output with the state (possible later from the same module).
- GitHub Enterprise Server acceleration of `--wait`.

## Provenance

- Proposed and implemented 2026-11-19 (tracker NIW2-881); the design,
  `docs/specs/2026-11-19-pr-state-design.md`, is in git history. It extended the signed-footer-only
  reading rule of [incremental review](../features/incremental-review.md#decisions) to one more marker.
