---
title: Patrol
description: The one review mode, Patrol v2 since version 2 (lean prompt, checked hunk ledger, context graph), how the mode is chosen, and the K9 units kept as an internal research hook.
lastVerified: 2026-12-12
paths:
  - src/lenses.ts
  - src/prompt-v2.ts
  - src/hunk-ledger.ts
  - src/hunk-ledger-prompt.ts
---

## What it does

`patrol` is the only review mode. Each batch of the diff gets one review call with the lean adversarial
prompt, the [context graph](context-graph.md) and a hunk ledger: the model must account for every changed
hunk, and the engine checks its answer. After the batches the [adaptive squad](adaptive-squad.md) may add a
lead and specialists on a risky change. The user reference is in
[configuration.md](../configuration.md#review-modes); this page keeps the rules behind it. The retired
`detective` mode's K9 units stay as an internal research hook, not a setting.

## How it works

1. The mode is read once per run (see Modes & flags). `patrol-v2` and `detective` parse as `patrol` and print
   one retirement notice each (`RETIRED_MODES`, `src/lenses.ts`); an unknown value warns and runs as `patrol`.
2. Unless `WACHIMAN_EXP_PROMPT=v1`, the run is Patrol v2 (`reviewOptionsOf`, `src/engine.ts`): the lean
   prompt (`src/prompt-v2.ts`) plus the ledger. Its review task lists seven short gap-kind prompts
   (`GAP_KIND_PROMPTS`: outside the diff, between steps, partial failure, external rules, UI control
   and handler, part and whole, and redaction). When a repository's own prompt runs "instead" of
   patrol's task, the hunk ledger section, its schema, and its check still apply: the ledger is
   engine tooling, not patrol's task.
3. The engine lists each batch's hunks `H1..Hn` from the patch's `@@` headers (`enumerateHunks`). The output
   must cover every one, with several claims per hunk, each `finding`, `safe`, `trivial` or `unproven`,
   checked against seven invariant axes (atomicity and ordering, ownership and lifecycle, bounds and edge
   inputs, cleanup and rollback, concurrency and races, identity and totals, redaction and encoding;
   `src/hunk-ledger-prompt.ts`).
   Two defects may not be merged into one finding.
   With `WACHIMAN_PRELOAD_CHARS` above 0 (the default on OpenCode), the batch prompt also carries the
   numbered head text of the changed files that fit (`preloadBlock`, `src/preload.ts`).
4. A hunk left uncovered, with the files that own it, joins the batch's single retry: one retry budget for
   missing files and missing hunks.
5. A `safe` claim needs a `path:line` head citation the engine checks and a one-sentence reason naming the
   line; without a valid citation it is downgraded to `unproven`, with a warning.
6. `promoteUnprovenClaims` (`src/hunk-ledger.ts`) posts an `unproven` claim whose severity if true is
   `blocker` or `fix`, with a non-empty trigger (`why`) and missing evidence, as a finding one step lower
   (`blocker` to `fix`, `fix` to `consider`), topic `question`, confidence `low`, body "Could this be a
   problem? ...". It skips a hunk where a finding already sits (padded by 2 lines when the hunk adds none),
   a repeated claim, and a downgraded `safe` claim. Any other `unproven` claim stays in the ledger.
7. K9 hook: only when `WACHIMAN_LENSES` names units, each code batch also runs one call per unit, on the
   review's model, merged into the same findings, verifier and comment (`k9UnitsForBatch`).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `mode` | `patrol` | One-review command (`/wachiman review`, `/wachiman detective`, `/wachiman patrol-v2`), then the `mode` input or `WACHIMAN_MODE`, then `.wachiman.yml` at the base commit, then `patrol` | Only `patrol` exists; the retired words read as `patrol` with a notice | When no caller sends a retired word |
| `WACHIMAN_EXP_PROMPT` | unset (`v2`) | Operator environment only. `v1` or `v2`; anything else is a usage error | `v1` is the rollback to the 1.x prompt, without the ledger; the squad still runs, without ledger claims | When Patrol v2 is measured as the stable default |
| `WACHIMAN_LENSES` | unset (no units) | Internal and undocumented; no stability promise. `between`, `outside`, `twice`; `all` (or `1`, `true`) is those three; `settle` only by name or `all+settle`; `0`, `false`, `none` select none; `--exec` adds `repro` | K9 calls per code batch; the adaptive squad is skipped unless `WACHIMAN_EXP_SQUAD_WITH_LENSES=1` | When the K9 research ends ([record](../research/2026-12-12-k9-units-record.md)) |
| `WACHIMAN_K9_COVERAGE` | off | Internal, with `WACHIMAN_LENSES` | Every K9 call must return `checked_sites`, up to 15 rows | With the K9 hook |

## Contracts

- **The ledger is engine-checked, not trusted:** the engine checks coverage and citations and promotes
  claims; it never judges whether a claim is true. The citation check catches a missing line, not a real
  guard that protects a different condition.
- **Output:** `ReviewResultV2.hunkLedger` holds the entries and counts of coverage, downgrades and
  promotions; `/1` omits it and the comment does not render it (`src/formats.ts`). A default finding's
  source call is `patrol-v2` ([finding sources](finding-sources.md)).
- **The footer names the mode only when a K9 unit ran:** the footer's `Mode:` note reads `patrol + N K9 units[, M K9
  calls dropped]`, else there is none (`src/lenses.ts`).
- **K9 units run only on batches with a code file**, and a unit with an `applies` trigger (`settle`) only
  when a batch's added lines match it.
- **A K9 finding outside the batch is kept when its file and line exist at the head and no batch changed
  that file**; one on another batch's file or a missing line is dropped and counted in the log
  (`batchFileFindings`). `checked_sites` rows are counted in the log, never posted.

## Decisions

- **One mode; `patrol` is Patrol v2 and `detective` is retired.** Version 2 replaced a deeper mode with a
  default that spends more only where the change is risky; `detective` cost about four times as much for a
  gain the new default covers, and two review depths confuse a reader of the comment. *Rejected:* keeping
  `detective` documented; deleting the K9 code (small, the base of the measurements: the next experiment
  would start from nothing). *Reopen when:* a second measurement needs the K9 hook as a supported setting;
  document it then, with its own decision. History: [record](../research/2026-12-12-k9-units-record.md#history-of-the-mode-setting).
- **The prompt carries the changed files, on OpenCode only.** The first thing patrol reads is always the
  files the diff changes, and each read is a turn the review waits for. Files the change adds are left
  out (their diff is their text), and so is a file above 40,000 characters. *Rejected:* turning it on for
  every provider before it is measured there, since it makes each prompt larger; carrying the neighbours too,
  which the context graph already names. *Reopen when:* it is measured on another provider.
- **Fix the primary call with a checked hunk ledger, and only three mechanisms.** The omissions happen in
  the single batch call, so the ledger, several claims per hunk, and checked `safe` citations change that
  call instead of adding calls beside it. *Rejected:* mutation proof (no attributed gain, certified two real
  bugs safe, most of a 2.4 to 3 times cost rise); the `--resume` follow-up loop (ran 0 times in 26 reviews);
  the full experiment variant; the per-site sweep; `Bash` or subagents in normal reviews (a read-only
  reviewer would run code in every consumer's CI; that needs its own decision). *Reopen when:* the read-only
  benchmark gains fewer than 5 of 33 extra catches over the 1.x prompt, false alarms become unacceptable, or
  the gains prove to need execution. Evidence: [record](../research/2026-12-12-patrol-record.md#evidence).
- **The mode is read like `model` and `effort`, with a workflow input and `WACHIMAN_MODE`.** It changes cost
  as they do, so it is not only a settings-file key. *Rejected:* one boolean per lens, or a higher `effort`
  in place of a mode ([record](../research/2026-12-12-k9-units-record.md#alternatives-rejected-for-the-mode-setting)).
  *Reopen when (proposed):* the retired words stop being sent, so the mode setting itself can go.
- **K9 units stay an internal hook, and a unit joins only on held-out, repeated evidence within a $1.20
  budget.** Recall gained by more blind calls costs every review; the
  [admission rule](../research/2026-12-12-k9-units-record.md#admission-rule) bounds it ($10 per extra catch,
  three runs per arm). *Rejected:* making the lenses the default (cost about 4x without asking). *Reopen
  when:* the hook's extra cost falls under about 1.5x patrol, or a repeat measurement shows it catches no
  clearly more important defects.
- **Product names are police names** (patrol, K9 unit, judge for the verifier, squad); research code names
  stay out of the product ([naming record](../research/2026-12-11-naming-record.md#police-names)).

## Gotchas

- The estimate counts K9 calls (a K9 batch makes 1 + units calls) only for batches that run them, and never
  counts the squad, the ledger's growth or the verifier (`src/estimate.ts`); estimates were left unchanged
  on purpose with no measurement to base new ones on.
- A batch retry runs no K9, nor does a batch launched with room for its review call only (`skipK9`);
  units already settled are not re-run, and K9 never marks a file reviewed. When a batch's review call fails, the K9 findings already paid for are posted and the batch's
  files are carried to the next review.
- The ledger's evidence (21 of 33 against 10 of 33) came from runs that executed code; production is
  read-only, so the gain may not transfer, and its cost in the shipped configuration is not measured.
- Wrong alarms may rise: a suspicion is posted one level lower as a question. Output grows with hunks and
  claims, and a retry rereads the batch.
- Tests that build a review directly keep the 1.x behavior until they ask for v2; the defaults are asserted
  in the configuration tests.
