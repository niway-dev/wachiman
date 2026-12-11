# Finding labels: the record behind the decisions

This page keeps the reasons behind the "Two label axes" rule in
[architecture invariants](../architecture.md) and the label tables in [cli.md](../cli.md#finding-labels):
which label schemes were rejected and why, why some topics are separate, and what was left out.

## Why labels changed (2026-10-26)

The first version had two severities, "Should fix" for correctness and security defects and "Note" for
everything else, each followed by one of five categories. In use, nearly every finding that was not a
runtime bug arrived as `Note (other)`: a stale documentation cell with a one-line fix, a convention
violation, and a remark that an ADR file was being edited all looked the same. The author could not
tell from the label whether to act, discuss or ignore, which is the one thing a review label exists to
say.

## Rejected label schemes

- **A flat list (urgent, critical, insecure, warning, notice).** Mixes weight and subject: "insecure"
  is a subject, "warning" is a weight. Two of its levels ("urgent" and "critical") ask the author for the
  same action, and "warning" names no action at all. It cannot express an urgent documentation note or
  a minor security nit.
- **Keep two severities and only rename them.** Leaves the concrete-but-not-breaking defect, the most
  common real finding, indistinguishable from a matter of taste.
- **Five or more severities.** Beyond four, the model's calibration between adjacent levels is not
  reliable, and the author gains no new action to take.
- **A third emoji marking engine-generated findings.** Three symbols before the title read as noise, and
  `Info` already identifies the engine's notices in practice.
- **Emojis alone, without words.** Not searchable, not read by screen readers, and dependent on the
  reader's font (also stated at `SEVERITY` in `src/engine.ts`).
- **An adjective per severity** ("critical", "urgent"). Read differently by every model and author;
  "can you name the input that fails" is not. Each severity is defined by a test the model applies.
- **An `other` topic.** It tells the author nothing; an unclassifiable finding becomes a `question`,
  which at least tells them to answer.

## Why `rules` and `adr` are separate topics

The author's response differs: a rule violation is corrected in the code; a contradicted decision is
either corrected or superseded by a new decision record.

## Why a repository cannot add severities or topics

A label must mean the same thing in every repository that runs the reviewer. So a focus file cannot
add a severity or a topic ([configuration](../configuration.md#repository-files)).

## Why the edited-record notice comes from the engine

Produced from changed paths, it is free, consistent, and never opens a thread the author must answer.
The model keeps only the real case: code that contradicts an accepted decision record.

## Consequences that still hold

- If the model fails to keep Fix and Consider apart, the failure is visible in the labels themselves,
  which is better than `Note (other)`, where it was invisible.
- Reviews posted with the old labels remain valid state: incremental review reads the HTML marker and
  the author login, not the label (`openBotThreads` still reads legacy `Should fix` threads; see
  `src/engine.test.ts`).

## Non-goals

- **GitHub labels on the pull request derived from the findings** (for example `agent-review: blocker`
  when at least one Blocker is posted). It needs no extra permission beyond `pull-requests: write`, but
  it is a second surface to keep consistent. The engine does not set pull request labels today.
- The reviewer's identity (name, avatar, GitHub App) is a separate decision.

## Status unclear (owner to confirm)

The label decision left out "a short-summary-plus-detail layout for long finding bodies" (a "TL;DR plus
full context" layout as a later improvement). The later review-comment layout puts Blocker and Fix
findings in a table in the review body and collapses prose, but the code does not show a per-finding
summary-plus-detail body. Whether that non-goal is still open or was dropped is for the owner to
confirm.
