---
title: Patrol
description: The one review mode, Patrol v2 since version 2 (lean prompt, checked hunk ledger, context graph), how the mode is chosen, and the K9 units kept as an internal research hook.
lastVerified: 2026-12-30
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

### One reader

The one reader is the default for Claude Opus and Sonnet 5.6 on `claude-code`: with
`WACHIMAN_EXP_ONE_READER` unset or empty and the final model a Claude Opus (such as `claude-opus-5-5`, or
the `opus` alias) or `claude-sonnet-5-6` (`asksFiveQuestionsByDefault`, `src/config.ts`), the task is `finder` (the five questions below), the limits are
`ONE_READER_DEFAULTS`, and the adaptive squad is off unless the operator set
`WACHIMAN_ADAPTIVE_SQUAD` (or its older name `WACHIMAN_EXP_LEAD`). That is the pair measured in
[the 128-pull-request report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md).
The default engine model is Opus 5.6, so a user who never picks a model gets this. The pair was measured on
Opus 5.5 and Sonnet 5.6, not on Opus 5.6. Every other model keeps the ledger and the squad. That includes
Sonnet 5.5, which did not pass the same trial (precision fell 7.7 points), and the bare `sonnet` alias, because
Wachiman cannot tell which Sonnet it runs.

Outside that default, `WACHIMAN_EXP_ONE_READER` is off until the operator sets `1` or `true` (the
four passes), `finder` (the five questions) or `code-first` (the five questions of the code files
only). An explicit `0` or `false` is the off switch and gives today's behaviour, squad included; an
explicit `1`, `finder` or `code-first` behaves as before for every model; an unknown value keeps
leaving it off. `WACHIMAN_EXP_PROMPT=v1` still disables the one reader, and `WACHIMAN_LENSES` keeps
today's behaviour. When it runs, one call reads the whole change instead of one call per 1,000 lines,
and the ledger is not asked for.

1. The task is `oneReaderTask` (`src/prompt-v2.ts`): four passes in one conversation, over all the files each
   time. They look for wrong changed lines, removed behaviour, broken callers and callees, and broken
   repository rules. The seven gap kinds stay in the prompt.
   Passes 2 and 3 name the shapes to look for (a lost check, fallback or old saved data; a twin, a list that
   names the old file, a wrapper left at its defaults), because "who else uses this?" and "what did the removed
   code do?" lose many bugs when asked in general terms.
2. A candidate is reported when its failure can be named, with its real confidence; it is dropped only when the
   reader read the line that disproves it. The default prompt lets it "leave it out".
3. `ONE_READER_DEFAULTS` (`src/config.ts`) raises the batch size, the cap of a call, its turns and its timeout, so
   that a long call is not cut. A change above 5,000 lines or 400,000 characters of diff is still split. An
   explicit `WACHIMAN_BATCH_LINES`, `WACHIMAN_BATCH_CHARS`, `WACHIMAN_BATCH_BUDGET_USD`,
   `WACHIMAN_MAX_TURNS` or `WACHIMAN_CALL_TIMEOUT_S` always wins over these defaults. The reusable workflows
   pass none of them unless the caller sets one, except the timeout: it stays at 900 seconds, because 1,500
   would leave too little of the job's 30 minutes. `resolveModelDefaults` applies the default once the model is
   final (environment, base `.wachiman.yml`, local roles, any fallback), before the estimate and the calls read it.
4. With no ledger, the findings at `fix` or above that are a question or have low confidence go to the
   [squad](adaptive-squad.md)'s gate and lead in place of its unproven claims (`unprovenFindingsOf`,
   `src/squad/gate.ts`).

With `finder` (as the value, or by default on Claude Opus and Sonnet 5.6), everything above stays except the task, which is
`finderTask`: five questions, each asked over the whole change.

1. Which input, state, order of events or platform makes this changed line wrong?
2. What did the removed line do, and which new line still does it?
3. Who else uses this, or does the same job, and are they still right?
4. What does the called library, API or command really require, return and throw?
5. Which path leaves the written state wrong for ever, or half done?

A doubt is cleared only by the line that prevents the failure. If the reader does not find that line, it reports
the doubt with low or medium confidence. The four passes ask for the same proof, but they name the shapes to look
for; the five questions do not, so they also cover defects nobody listed.

Measured on the same 40 Validation Bench pull requests, inside this engine, Sonnet 5.6 at high, one pass each:

| Task | Severe bugs found | All bugs | Comments | Comments that match a bug | $ per review |
| --- | ---: | ---: | ---: | ---: | ---: |
| Four passes (`1`) | 37 of 50 | 126 of 269 | 248 | 59% | 1.46 |
| Five questions (`finder`) | 41 of 50 | 139 of 269 | 323 | 47% | 1.66 |

The difference in severe bugs is 5 found only by `finder` and 1 only by the four passes, so it can still be chance.
Sonnet 5.6 may have seen these pull requests in training, and the questions were written after reading what the
engine missed on them.

On the 128 Validation Bench pull requests nobody read while the questions were written, `claude-opus-5-5` at
high effort, one pass each side, against the engine at `27d3179c` with its lead and specialists
([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md)):

| | Before | `finder`, no squad |
| --- | ---: | ---: |
| Serious (P0+P1) bugs found | 74 of 177 | 98 of 177 (+13.6 points, 95% interval +6.7 to +20.2) |
| All bugs found | 223 of 777 | 316 of 777 |
| Strict precision (comments that match a bug) | 45.0% | 46.1% |
| Comments | 478 | 661 (+38%) |
| Total cost | $232.4 | $177.1 (-24%) |
| $ per review | 1.82 | 1.38 |

Sonnet 5.5 did not pass the same trial: precision fell 7.7 points, so it keeps the ledger and the squad. Opus 5.6
was not measured: it gets the default as an Opus model.

Sonnet 5.6 at high effort ran on 40 of those 128 pull requests, with the same pair and one pass
([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/sonnet-5-6-finder-confirm40.md)). The Opus 5.5 rows are the same 40:

| On 40 pull requests | Serious bugs | All bugs | Comments | Strict precision | $ per review |
| --- | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.6, five questions | 41 of 54 | 134 of 250 | 262 | 47.7% | 0.98 |
| Opus 5.5, five questions | 33 of 54 | 102 of 250 | 224 | 43.8% | 1.27 |
| Opus 5.5, lead and specialists (`27d3179c`) | 22 of 54 | 75 of 250 | 147 | 49.7% | 1.67 |

It does not say how much the questions add on Sonnet 5.6: the ledger and squad it had before were not run on these pull
requests. Sonnet 5.6 may have seen some of them in training. On [41 pull requests it has not seen](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-oss-benchmark/report-wachiman41-main-2026-12-28.md), two judges
agree on 19 serious bugs with that earlier default and 21 with the five questions over the code and three other switches,
one run each: a small gain, not a proven one.

With `code-first` as the value, the reader is `finder` with its five questions asked over the code files only. **Not
measured yet.** Tests and prose are supporting files (`src/supporting-files.ts`): context for the code, with a short
check of their own.

1. Which files: `isSupporting` takes only what is plainly a test or prose. Configuration, migrations, CI, styles,
   Markdown an agent executes (prompts, skills, `AGENTS.md`) and any file a `.wachiman.yml` path rule names stay code.
2. Batches: `planReview` packs the code files alone, so tests never split a change; each supporting file then joins
   the batch of the code it is named after or tied to.
3. Diff: up to 40,000 characters of supporting diff stay in the prompt, after the code. Above that all of it goes to
   `supporting.diff` in the call's directory, and the reader searches it for what it needs.
4. The check on them (`codeFirstTask`): a weakened assertion that hides a defect, a test or a document that says
   something false, and a broken repository rule it can quote. No remarks on test quality, missing tests or wording.
5. A part with no code file gets `SUPPORTING_ONLY_TASK`, with those checks and its whole diff.
6. An own prompt that runs `instead` owns the task, so none of this applies.
7. External black boxes: the reader does not report a doubt whose only premise is the unread internals of a third-party
   package, an upstream header or build file outside the checkout, or an external CI/runtime secret or setting. It
   reports an external-behavior defect only when a line read in this repository (code, types, tests, workflow) or in a
   provided local dependency source shows a concrete mismatch.

### Code around the change

Behind `WACHIMAN_EXP_ENCLOSING_CODE` (off by default), the first reader also gets the rest of the function around each change of a
production file, right before the diff (`src/enclosing-code.ts`). TypeScript, JavaScript and Go use the vendored tree-sitter grammars; other
languages use the declaration line and its indentation or braces. What was tried and measured is in the
[record](../research/2026-12-25-code-around-the-change-record.md).

### Targeted second look

Behind `WACHIMAN_EXP_SECOND_LOOK` (off by default, model-agnostic), a pure deterministic gate (`src/second-look.ts`) triggers at most one
follow-up review call after patrol when changed production code (tests and prose excluded via `splitSupporting`) is large (>= 1,000 lines)
or high-risk (>= 20 lines touching a `high`/`critical` path rule, auth/billing/crypto/migration/IPC boundary, async destructive gap, or
high-fan-out shared symbol). Small ordinary PRs pay $0 extra. The follow-up receives first-pass findings to avoid duplicates, runs under a
hard $1.00 / 25-turn cap, and asks two severe-bug questions: follow one real end-to-end case to the end, and compare every new or rewritten
path against the removed path or its sibling twin. On multi-batch PRs, each batch prompt also carries a compact `<pr-manifest>` of changed
code files and symbols from the other batches.

Behind `WACHIMAN_EXP_SECOND_LOOK_DEPS` (off by default, model-agnostic), the same targeted second look adds state-machine exit checks
always and conditional pinned-dependency contract checks when the PR adds, bumps, or starts importing an external package
(`src/second-look-deps.ts`). Local read-only dependency directories (npm, Go, Python `.venv`, Cargo registry, Swift `.build/checkouts` via
`src/deps/resolve-local.ts`) are deferred out of the first pass into the second look so they do not steal attention from repository code.
Nothing is installed or executed.

### Called and replaced functions

Behind `WACHIMAN_EXP_CALLEE_BODIES` (off by default), the first reader also gets the resolved bodies of functions that changed production
lines remove/replace or call, plus destructors and cleanup methods (`~Type`, `Drop`, `deinit`, `dispose`, `close`, `__exit__`) of handles
used in the changed code (`src/callee-code.ts`). Removed/replaced calls in fragile code are prioritised first; long functions keep both their
opening lines (early returns and guards) and their final lines (tail logic and cleanup), paired with explicit instructions to check them.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `mode` | `patrol` | One-review command (`/wachiman review`, `/wachiman detective`, `/wachiman patrol-v2`), then the `mode` input or `WACHIMAN_MODE`, then `.wachiman.yml` at the base commit, then `patrol` | Only `patrol` exists; the retired words read as `patrol` with a notice | When no caller sends a retired word |
| `WACHIMAN_EXP_PROMPT` | unset (`v2`) | Operator environment only. `v1` or `v2`; anything else is a usage error | `v1` is the rollback to the 1.x prompt, without the ledger; the squad still runs, without ledger claims | When Patrol v2 is measured as the stable default |
| `WACHIMAN_EXP_ONE_READER` | `finder` for Claude Opus and Sonnet 5.6 on `claude-code`; off otherwise | Operator environment only. Unset or empty uses that default on the final model; `1`/`true`, `finder` and `code-first` behave as before for every model; `0`/`false` is the off switch, squad included; any other value leaves it off. No effect with `WACHIMAN_EXP_PROMPT=v1`; `WACHIMAN_LENSES` keeps today's behaviour | [One reader](#one-reader) replaces the batches' task and the ledger; the default also raises `ONE_READER_DEFAULTS` and turns the adaptive squad off unless set | When a trial or the output precision says another model gets it; Opus 5.6 enters as Opus without a separate trial |
| `WACHIMAN_EXP_ENCLOSING_CODE` | off | Operator environment only; `1` or `true` turns it on. Works with every task of the review call | The prompt carries the rest of the function around each production change, right before the diff | When its trial shows more bugs found, or no gain |
| `WACHIMAN_EXP_SECOND_LOOK` | off | Operator environment only; `1` or `true` turns it on. Model-agnostic | Runs at most one severe-focused second look on large (>= 1,000 code lines) or high-risk (>= 20 code lines + risk signal) PRs, and adds `<pr-manifest>` to multi-batch prompts | When measured on Validation Bench (Opus 5.5) and `wachiman-41` (Claude 5.6) |
| `WACHIMAN_EXP_SECOND_LOOK_DEPS` | off | Operator environment only; `1` or `true` turns it on. Model-agnostic | Combines state-machine exits and conditional pinned-dependency source verification in the second look, deferring local read-only dependency dirs out of pass 1 | When measured on Validation Bench (Opus 5.5) and `wachiman-41` (Claude 5.6) |
| `WACHIMAN_EXP_CALLEE_BODIES` | off | Operator environment only; `1` or `true` turns it on. Works with every task of the review call | The prompt carries resolved bodies of removed/replaced calls, added calls and destructors, right before the diff | When its trial shows more bugs found, or no gain |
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
- **Fix the primary call with a checked hunk ledger, and only three mechanisms.** The omissions happen in
  the single batch call, so the ledger, several claims per hunk, and checked `safe` citations change that
  call instead of adding calls beside it. This remains the default for every model where the
  one reader is not; for Claude Opus and Sonnet 5.6 on `claude-code` the one-reader decision below retires it. *Rejected:* mutation proof (no
  attributed gain, certified two real bugs safe, most of a 2.4 to 3 times cost rise); the `--resume` follow-up
  loop (ran 0 times in 26 reviews); the full experiment variant; the per-site sweep; `Bash` or subagents in
  normal reviews (a read-only reviewer would run code in every consumer's CI; that needs its own decision).
  *Reopen when:* the read-only benchmark gains fewer than 5 of 33 extra catches over the 1.x prompt, false
  alarms become unacceptable, or the gains prove to need execution. Evidence:
  [record](../research/2026-12-12-patrol-record.md#evidence).
- **The default model on `claude-code` is Opus 5.6 at effort high, with no question to the user.** Wachiman
  ships one opinionated choice and a repository changes it with `model` in `.wachiman.yml`; the verifier stays
  on Sonnet 5.5. The owner chose the current Opus over 5.5 knowing what is not measured: no trial has run 5.6
  with the five questions, and on 15 pull requests with the earlier engine it was close to Sonnet 5.6 for about
  twice the cost ([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-21-models-5-6/README.md)).
  Claude Code 2.1.358 is pinned because 5.6 needs 2.1.354 or later. *Rejected:* asking the user to choose
  between cost and bugs found (they have no data to choose with); Opus 5.5, the measured pair (superseded);
  Sonnet as the default. *Reopen when:* a trial on pull requests newer than the model's training shows 5.6 with
  the five questions is worse than another choice, or its cost per review is not acceptable to users.
- **The one reader, with the five questions and no squad, is the default for Claude Opus and Sonnet 5.6 on `claude-code`.**
  The 128-pull-request trial
  ([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md))
  measured `finder` with the adaptive squad off and the raised limits against the engine with its lead and
  specialists, one pass each side: serious bugs found rose from 74 to 98 of 177 (+13.6 points, 95% interval
  +6.7 to +20.2), all bugs from 223 to 316 of 777, strict precision from 45.0% to 46.1%, cost from $232.4 to
  $177.1 (-24%) and comments from 478 to 661 (+38%) on `claude-opus-5-5` at high effort. It replaces the ledger
  for these models. Opus 5.6 gets the default as an Opus model, though it was not measured. Sonnet 5.6 gets it from a
  smaller trial, 40 of those pull requests with a rule written before the run (40 or more of 54 serious bugs, 45% or
  more strict precision): it found 41 with 47.7%, for $0.98 a review
  ([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/sonnet-5-6-finder-confirm40.md)).
  That trial has no Sonnet 5.6 run with the ledger and the squad to compare with. The nearest comparison, on 41 pull
  requests 5.6 has not seen, is 19 against 21 serious bugs ([report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-oss-benchmark/report-wachiman41-main-2026-12-28.md)). Every other model keeps the ledger.
  *Rejected:* extending it to every model (Sonnet 5.5 failed the trial: precision fell 7.7 points); giving it to the
  bare `sonnet` alias or to Sonnets after 5.6 (the alias can be any Sonnet, and 5.5 and 5.6 gave opposite results); keeping it behind a switch (the owner
  decided it is the default, and explicit `WACHIMAN_EXP_ONE_READER=0` still turns it off); replacing the squad
  for every one-reader run (the measured pair has no squad; explicit values still win); replacing the ledger
  everywhere (the other models keep it). *Reopen when:* a newer model's trial fails or beats it, precision falls enough
  that readers ignore comments, Sonnet 5.6 with the ledger and the squad does better on the same pull requests, or
  another model's trial shows it should get it. Evidence:
  [report](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/results/finder-lean-confirm.md).
- **The finder asks five open questions, with no code clues and no list of shapes.** It found 4 more severe bugs
  than the four passes, for 12 points less precision. *Rejected*, each in a trial of the
  questions outside the engine: giving it the removed calls and the outside users
  found by a script (no gain: 43 severe bugs without them, 41 and 42 with them); asking it to insist for two more
  rounds (1 more severe bug, 167 more comments); two or three finders in parallel (on 40 other pull requests, 45 of 54
  severe bugs with three, 42 to 44 with one); a verifier over all its candidates (it dropped 39 right ones).
  *Reopen when:* a run on pull requests newer than the model's training contradicts it, or the lost precision
  makes readers ignore the comment.
- **`code-first` keeps tests and prose in the same call as the code.** Only the diff's size and the questions change. *Rejected:* a
  second, cheaper call for them (without the code it cannot see that a test was weakened to hide a bug, and it pays for a second
  loop); not showing them at all (the reader loses what the code is meant to do, and a broken repository rule in a
  document). *Reopen when:* its trial loses serious bugs, or shows that supporting files still take most of the reader's turns.
- **The code sent around a change is its enclosing function, behind a switch.** Of the steps measured, it reaches the most unsent code of
  missed severe bugs for the text it adds. *Rejected:* whole changed files (2 more places of 37, for 18 times the text); call search in more
  languages (reached none of them); a 16 KB cap (coverage falls from 11 places to 7); turning it on by default (its first gain did
  not repeat). *Reopen when:* repeated runs on both sides show a gain: make it the default. If they show none, delete the switch. Evidence: [record](../research/2026-12-25-code-around-the-change-record.md).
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
- With the one reader, the estimate is too low for a large change: it still uses the mean cost of an ordinary
  batch, and there is no measurement of a larger one.
- With `finder`, 14 of 43 batches were read twice, 17% of the cost. The prompt asked for `files_reviewed` only for files
  with nothing to flag, so files with a finding looked unread. The one reader now gets `ONE_READER_COVERAGE`
  (`src/prompt-v2.ts`), which asks for both; the saving is not measured yet, and the batches without the one reader keep the old sentence.
- With `finder`, the squad cost 16% and was the only source of 1 of the 41 severe bugs. The default turns it off, as the figures on
  128 pull requests above are without it; `WACHIMAN_ADAPTIVE_SQUAD=0` turns it off explicitly, and an explicit `1` keeps it on with the default.
- With `finder` the five questions are asked over test and doc files too. Those files were half of the diff on the Validation Bench, and none
  of the 130 serious bugs found was reported on one. `code-first` is the answer to that, and its trial has not run.
- With `code-first`, a test or document the reader does not list in `files_reviewed` is not sent to a second call, but it stays unread in the
  coverage: the review says it is partial and the next push carries the file. Before `code-first` becomes a default, count how often that happens.
- With `finder` and Sonnet 5.5, a value that changes while the code waits was missed in three runs of three; two v2 builds with the squad caught it each time.
- A batch retry runs no K9, nor does a batch launched with room for its review call only (`skipK9`);
  units already settled are not re-run, and K9 never marks a file reviewed. When a batch's review call fails, the K9 findings already paid for are posted and the batch's
  files are carried to the next review.
- The ledger's evidence (21 of 33 against 10 of 33) came from runs that executed code; production is
  read-only, so the gain may not transfer, and its cost in the shipped configuration is not measured.
- Wrong alarms may rise: a suspicion is posted one level lower as a question. Output grows with hunks and
  claims, and a retry rereads the batch.
- Tests that build a review directly keep the 1.x behavior until they ask for v2; the defaults are asserted
  in the configuration tests.
