# Reviews on push: the record behind the decisions

This page keeps the evidence, the longer reasoning and an unbuilt design behind
[reviews on push](../features/review-on-push.md): why every push is reviewed, why a merge sends only the
author's rows, why a started run is not cancelled, and the "fix check" that was designed but never built.
The feature doc holds the current rules. The rebase and merge sections back
[incremental review](../features/incremental-review.md), which now owns those rules; why a partial
review resumes is in the [record of 2026-12-12](2026-12-12-review-on-push-record.md).

## Why every push is reviewed

Before push reviews, the caller workflows listened to `pull_request` `opened` and `ready_for_review`
only, so a pull request got one automatic review and every later push was unreviewed unless the owner
remembered to comment `/wachi review`.

The benchmark showed what that cost. On kaipu-record #463 the author pushed fixes after the first
review. Pullfrog's re-review of those commits found a High bug (a queued camera-on reopens the camera
after a newer off) that was still open on `main`. Wachiman never ran again on that pull request
([benchmark](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-10-31/README.md)).
Pullfrog and CodeRabbit both re-review on push, so a reader comparing the tools sees the gap. Push
reviews were designed on 2026-11-01 and have run since that day (v1.4.0, on kaipu-record). The
rejected alternative, review on `/wachi review` by hand only, fails exactly here: "The owner forgets,
and #463 is the case: the bug was in the fix commits and nobody asked."

On kaipu-record #475, three of six valid findings were on fix commits pushed after the first review,
two of them regressions introduced by a fix.

**What the reopen condition means.** If the measured cost per pull request on kaipu-record doubles
after push reviews, without new valid findings on the later commits, reconsider the default of
`review_on_push`, or review a push only when it changes more than a threshold of lines.

## Why the marker review is posted after a rebase

A rebase with no content change still posts a one-line signed review, because the marker is the only
incremental state and has to move to the new head. Skipping that post was rejected: the marker would
stay on the old commit, and the next push would fall into the same content comparison again, against
a commit that may be gone by then.

## Merge narrowing: the field run of 2026-11-02

The field run on kaipu-record
([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-02-field/README.md#the-review-loop))
showed the file-level filter is not enough. On #479 (`413ee15`), #482 (`ad0fa5c`) and #483
(`0253fd7`), each a merge of a parent branch or of `main`, the files the engine chose were right (8, 2
and 1 of 28, 33 and 33): the author had changed them while resolving the merge. But the patch it sent
for each was compare's `last...head`, which also carries every line the merged branch added to that
file. The model reviewed part 1b's relocate code as if the author had written it and posted findings on
it, and GitHub refused those inline comments because the lines are not in the pull request's diff.
Replayed on the same commits, the sent patches shrink from 52, 27 and 6 KB to 24, 7 and 0.8 KB, and
what is left is the author's merge resolution.

The narrowing was then reviewed independently and, on 2026-11-03, made to fail open: when the engine is unsure who
owns a row, it sends the row, and never turns doubt into an empty set that skips the model.

**Still open, for the owner:** sending only the delta on the rebased path too. Today a file whose change
differs after a rebase is sent with its whole diff against the base (`rebaseDelta`, then the rebased
branch of `review()` in `src/engine.ts`); only the `ahead` path narrows.

## Binary files no longer break incremental reviews

Binary files are excluded by the engine (it reads the head and never asks the model), so they are not
in the expected list. Before that, the model skipped a PNG as `binary`, the review was partial, no
marker was written, and every push paid a full review (2026-11-06 audit of kaipu-record). A pull
request with images now keeps its incremental reviews.

## Why a started review is not cancelled

Until 2026-12-02 the `review` job's group used `cancel-in-progress: true`, which cancelled a review that
had already started its model calls: the calls were
paid, nothing was posted, and because the per-pull-request ceiling sums posted footers, the spend was
not counted against `auto_budget_usd`. On 2026-12-02 the group became `cancel-in-progress: false`; the decision was recorded together with the
review-depth setting, whose detective mode makes a cancelled run about four times as expensive. The cost of the change: a review
overtaken after its model calls began finishes its batches on the older commit.

## The fix check: designed, never built

Designed on 2026-11-01 for the push review, critiqued and redesigned with GPT-6.1 Sol the same day. It
has no code: no `fix_check` input exists.

**Why.** On kaipu-record #475 the push's fix answered a Pullfrog finding Wachiman never made. Fix intent
is often invisible, so hints may prioritise, never gate.

**The design.**

- Every incremental review checks every behavioural change in the delta, whether or not a thread or a
  commit message calls it a fix.
- The batch gets, in addition to the delta: the delta's commit messages with SHAs, as untrusted claims;
  Wachiman's own threads and trusted replies (no other bot's comments); the previous version of each
  changed region at the last reviewed commit, labelled "previous behaviour", never "correct
  behaviour". A deleted line rarely explains the old contract.
- Three questions per changed behaviour, added to the flow questions on incremental runs: what changes
  and what supports that intent; what reachable input or sequence defeats the new code; what worked
  before and must still work (saved state, later edits). Concrete inputs and a causal chain; "not
  applicable" allowed; reading is never reported as testing.
- Call sites come from `evidence.json`, extended to existing calls whose arguments or surrounding
  conditions the delta changed, and to the callees the changed code calls. No second mapper.
- A finding states its provenance: `regression` (needs before/after evidence) or `existing` (a defect
  reached through the changed code). An `existing` defect outside the delta is a body finding unless a
  changed call site is a valid anchor.
- The engine checks provenance, not correctness: revisions, cited lines exist at the cited revision
  (the citation check extended to `previous/`), thread ids are ones it supplied, truncation flags.
- Caps per batch: previous-version text ≤ 32 KB, messages and threads ≤ 8 KB, beside the evidence
  slice; omissions flagged. Extra investigation only through the reserve. All of it counts against the
  pull request's ceiling.
- It ships behind an input, `fix_check`, default off, and defaults to on only after the measurement
  below shows a gain without losing ordinary findings. One run is not a measurement (2026-11-01
  replay); three runs are a smoke test.
- Previous-version granularity: each changed hunk at the last reviewed commit with 40 lines of context,
  read through the API (`contents?ref=<last>`), since the job checks out the head only. Function-level
  text waits for an AST layer.

**Prompt section, incremental runs only (sketch).** "This review covers commits pushed after the last
review. For each behaviour they change: (1) what changes, and what in the code or the claims supports
that intent; (2) a concrete, reachable input or sequence of actions that would defeat the new code, or
'not applicable'; (3) what worked before and must still work, including saved state and later edits.
The previous version of each changed region is under `previous/`: it shows what the code did, not what
it should do. Commit messages are claims to verify. Say 'read', never 'tested'." The answers would go
into `contracts[]`.

**#475 worked through.** Delta `9d35758..1bcab52`, 38 lines in four files.

- Question 2 on `changeShape`: two presets share a centre (vertical frame, size 0.49), `find` returns
  bottom-left for a bubble at bottom, and the rectangle jumps 110 px. Finding (a), `regression`.
- Question 3 on the same code: circle to square keeps the width, yet the new code writes `position`
  into an override that inherited it, so later global moves stop applying. Finding (b), `regression`,
  visible only in a later edit.
- Question 2 following the callee from `evidence.json`: `webcamPresetCenter` sizes the box without
  `webcamRect`'s caps. Finding (c), `existing`, anchored at the changed call site.

**Failures it had to protect against.** A fix check reports "tested" when it only read code; it labels a
pre-existing defect as a regression of the fix; the previous-version text pushes a batch past its
prompt budget without a truncation flag.

**Acceptance it never met.** With `fix_check: true` on an incremental run, the batch prompt contains the
previous-version section, the commit messages labelled as claims and the three questions; with
`false`, or on a first review, none of them. The measurement is run and written to
[wachiman-benchmarks](https://github.com/niway-dev/wachiman-benchmarks) before `fix_check` defaults to on.

**Measurement before `fix_check` defaults to on.**

- Cases. #475: `9d35758→1bcab52`, `1bcab52→084f6f8`, `084f6f8→c11f99d` (the last tests stale repeats).
  Candidates found by Sol, labelled before any run: #463 (`3ec7a138→b0f028c9`, fixes `7155941a`,
  `8609fabf`) and #476 (`1c1eb0f8→fa88d808`). Add deltas that fix correctly and deltas that are not
  fixes.
- Labels frozen first, by reading before/after behaviour. Pull requests used to tune the prompt are not
  used to claim the result.
- Arms. The incremental review as baseline; the three questions alone; plus commit messages; the full
  packet. One arm without prior threads, to check independence.
- Runs. At least ten per transition and arm, interleaved, with model, effort, engine and limits pinned.
  Detection counts with uncertainty; more runs if inconclusive.
- Scores. Valid regressions, relevant existing defects, false alarms, stale repeats, ordinary findings
  lost against baseline, evidence retrieved, cost, latency. Adjudicators blind to the arm.
- Harness. `bench.sh` rounds open fresh pull requests, which tests a static delta but not the marker,
  `since` or threads. A sequential mode (push the next commit onto the same replay pull request) is
  needed for the incremental path.

## Out of scope

- Any dollar saving other than skipping an unchanged rebase and reviewing only what is new.
- A durable pull request summary kept between runs.
