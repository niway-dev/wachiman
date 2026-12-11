# Jev finding ranker: order Consider findings and collapse the likely minor ones

- **Status:** proposed (2026-12-04). Tracker: [NIW2-951](https://linear.app/niway/issue/NIW2-951).
- **ADRs:** [an optional ranker orders Consider findings and collapses the likely minor ones](../features/ranker.md#decisions),
  [a third-party scoring service receives code only with the consumer's own key](../features/ranker-service.md#decisions).

## Summary (one minute)

A cheap reviewer (Haiku 5.5 high) finds as many known bugs as Opus on the Martian benchmark at about
half the cost, but only 26% of what it posts matches a known bug. This spec adds an optional step after the
review: each Consider finding is scored by Jev, TypeSafe's cheap decision model (about $0.0004 per
pull request), using the consumer's own TypeSafe key. Consider findings are then ordered by that score,
and the ones below a threshold move to a collapsed "Probably minor" section with no inline thread.
Nothing is deleted, and Blocker, Fix and Info findings never move. Without a key the review is
unchanged apart from one Run details line. Findings muted by memory are never sent.

<!-- visual: comment-layout -->

```mermaid
flowchart LR
  R[Review + verifier + memory muting] --> C{Consider finding?}
  C -- no --> S[Slot unchanged]
  C -- yes --> K{Key set and ranker on?}
  K -- no --> S
  K -- yes --> J[Jev: behaves, importance]
  J --> T{Score below threshold?}
  T -- no --> TC[To consider, ordered]
  T -- yes --> PM[Probably minor, collapsed, no thread]
  J -. call failed .-> TC
```

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Order inside To consider | Order the model wrote | Ordered by Jev score and confidence, when the ranker ran |
| Likely minor Consider findings | Listed with the others, each with an inline thread | Listed in a collapsed "Probably minor (n)" section, no inline thread |
| Blocker, Fix, Info, pre-existing, security topic | — | Unchanged; never sent to Jev |
| Secrets the workflow accepts | `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` | Plus optional `TYPESAFE_API_KEY` |
| `.wachiman.yml` | No ranker setting | `ranker: jev` (off by default, read from the base commit) |
| Result JSON | No ranker fields | Per finding `ranker` scores and section; run-level ranker status and cost |
| Cost line and ledger | Claude calls only | The run cost includes Jev dollars; Run details and the ledger add Jev tokens and dollars |

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | Only Consider findings are scored and can move. Blocker, Fix, Info, pre-existing and security-topic findings are never sent and never move | In the audited arms, every golden that a 30% cut hid was `consider` (on Opus high, 19 of 117 goldens at the R2 cut). [repository memory](../features/repository-memory.md) already limits muting to Consider and Info and excludes security | [ranker](../features/ranker.md), reuses [repository memory](../features/repository-memory.md) |
| 2 | Below the threshold means moved to "Probably minor (n)", collapsed inside To consider, with no inline thread. Nothing is dropped | Of 85 audited judge false positives, 2 were wrong, 34 were real defects, 47 were true but minor and 2 could not be verified. The inline threads are the noise a developer feels | [ranker](../features/ranker.md) |
| 3 | The section cut is an absolute threshold on the Jev score, calibrated by the replay. It is not a per-PR percentile | A per-PR percentile would always hide findings, even on a PR where all of them are real. The benchmark ranked across a whole run, not per PR | [ranker](../features/ranker.md) |
| 4 | Rule R2 by default: order by rank(`behaves` + `importance`) + rank(confidence), with severity constant inside Consider. Both scores are stored | R2 beat severity on all 9 held-out runs and on the second set (0.898 against R1's 0.827). `importance` is exactly "runtime defect or minor" | [ranker](../features/ranker.md) |
| 5 | Jev is called with the consumer's own `TYPESAFE_API_KEY` and is off by default. The endpoint URL is configurable | Public is what the consumer runs with their own key. A configurable endpoint leaves a hosted option open without an engine change | [ranker service](../features/ranker-service.md), applies [the opt-in rule](../architecture.md) |
| 6 | In CI, `ranker` is read like `model`, `effort` and `mode`: workflow input or environment, then `.wachiman.yml` at the base commit, then off. Locally, the file is ignored: only `--ranker jev` or `WACHIMAN_RANKER=jev` turns it on | A pull request's edit to `.wachiman.yml` must not turn on a service that receives the repository's code. Input and environment values come from the caller workflow, the same trust ADR 0001 accepts for the Anthropic key. Local reviews often run on code that must not leave the machine | reuses 0049, [ranker service](../features/ranker-service.md) |
| 7 | When the key is missing or a call fails, that finding stays unscored and visible in To consider. The review proceeds. Run details names the status (`ran`, `none` when no finding was eligible, `no-key`, `partial` with the unscored count, or `failed`) | A ranking aid must never block or change a review it could not run | [ranker](../features/ranker.md) |
| 8 | Jev cost is priced from a table and counted in the run cost at the end of the cost line, the budget estimate and the ledger. Its tokens and dollars are itemized in Run details, so the cost line keeps its shape. On a subscription run, the line's "estimate, not a bill" note covers the Claude part only; Run details marks the Jev dollars as billed. The spend ceiling counts the total, the cautious side. A call that ends without an answer (timeout, step cap, error after sending) is counted at an estimate of its input tokens, marked as an estimate, as the engine counts a model call that dies without a result | Every paid call is counted (the room gate, ADR 0021) | reuses [room gate](../features/room-gate.md), 0021 |
| 9 | Order inside To consider changes when the ranker runs. Once implemented, this amends the [finding priority](../features/finding-priority.md) trial's "the order of findings is unchanged" for Consider only | The priority trial compares words, and the Jev order applies to both of its arms equally | [ranker](../features/ranker.md), amends finding-priority |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Pure ranking rule, Jev client (timeout, usage, price, run status), state builder (finding + 61 lines read from the git object at the reviewed commit), result fields and their `/2` schema entries (`docs/formats/review-result.v2.schema.json`, with a validation test), `scripts/ranker-replay.ts` over a documented JSONL format, and the TypeSafe row of `docs/on-your-machine.md` that `test/egress.test.ts` needs for the new call site | AC2, AC5, AC8, AC11, AC17 | 🟡 Medium | — |
| 1b | Benchmarks exporter: writes the replay JSONL from the cached Jev answers and the run labels, and checks it reproduces the published AUCs | AC2 | 🟢 Low | — |
| 1c | Agreement and variance: about $0.25 of Jev on the benchmark's exact-commit findings through the engine's state builder, before T is chosen; then T is chosen and recorded | AC7, AC16 | 🟢 Low | 1 |
| 2 | Render: "Probably minor (n)" in the GitHub comment (no inline thread, first paragraph of the body), the 422 fallback and the local report; size-fitting position; `section: minor` counted apart in `memory report` and `calibrate` | AC4, AC12, AC15 | 🟢 Low | 1; the `calibrate` half of AC15 also waits for niway-dev/wachiman#318 |
| 3 | Wiring: `ranker` setting and precedence, `TYPESAFE_API_KEY` in the reusable workflows and caller templates, local CLI flag, cost line, budget estimate, ledger record, docs (`configuration.md`, `SECURITY.md`, `on-your-machine.md` and its egress test) and a `CHANGELOG.md` entry that says how to turn it on (the opt-in rule's off-state test and changelog clause). Layer 3 is not announced or released on the floating tag until AC14 has passed here (the opt-in rule's "own repository first" clause); layers 3 and 4 ship in one release | AC3, AC6, AC9, AC13, AC18 | 🔴 High | 1, 2 |
| 4 | Validation: Haiku-high runs with and without the ranker on the demo-shop scenarios, then this repository turns `ranker: jev` on for its own reviews (the opt-in rule's "own repository first" clause) | AC10, AC14 | 🟢 Low | 3 |

Layers 1 and 1c are a gate. T is chosen only after the state agreement and variance are known. If the
engine's states disagree with the cached scores (Spearman below 0.8 on the exact-commit findings), if a
finding changes section between repeat calls more than one time in ten, or if no threshold moves at
least 20% of the held-out findings while hiding no more goldens and no more High/Critical goldens than
the benchmark's run-level R2 30% cut, building stops and the owner gets the numbers. The golden bound is
a constraint T is fitted under (AC16); it becomes a stop only when no T meets it with that share.

## Open questions

1. Threshold value. Layer 1c measured the gate (Spearman 0.994 on 1,338 exact-commit findings; 0 of
   50 findings changed section across 3 calls) and AC16 gives T = 5.1: 732 findings moved, 27.4% of all
   2,670 findings and 49.7% of the 1,472 eligible Consider findings, 11.7% of goldens and 3.8% of High/Critical goldens hidden on the held-out runs
   (reported in `docs/research/2026-12-04-jev-ranker-agreement.md`, which layer 1c's pull request adds; the
   figures cannot be checked from this commit alone). Layer 1 ships the provisional 5, and layer 1c sets 5.1.
2. Whether to also show Jev's `confidence` field. It is not measured, so this spec does not use it.
3. TypeSafe's data retention and training policy was not found in primary sources. It must be read
   before the docs in layer 3 describe it. Until then, `SECURITY.md` states that it is unknown.

## Out of scope

- A hosted Jev proxy, or Niway paying for Jev. The configurable endpoint keeps the door open. Who runs the proxy is decided elsewhere.
- Dropping, capping or re-labelling any finding. Changing severity or the priority word.
- Scoring Blocker or Fix findings, or using Jev as a verifier.
- Ranking files or routing pull requests with Jev. The earlier PR-routing experiments are separate work.
- Learning thresholds from developer replies.

## Failures this must protect against

- A mistyped `http://` endpoint sends the key and the code in clear text.
- A pull request edits `.wachiman.yml` to turn the ranker on, which sends code to a third party on the base's key.
- A local review of employer code sends fragments to TypeSafe because an environment key happens to be set, or because a committed `.wachiman.yml` says `ranker: jev`.
- Text in the pull request's code or comments steers Jev into scoring a real finding low. The accepted bound: only Consider findings can move, a moved finding stays visible in the collapsed section, and nothing is dropped. No adversarial case is built in this design.
- The cited path, which comes from model output about untrusted code, escapes the repository or follows a symlink committed in the pull request, and the lines of a file outside the repository are sent.
- "Probably minor" findings are answered nowhere because they have no thread, so the signal that would show the cut is wrong never arrives.
- The priority trial's answered-rate counts shift because Consider findings moved out of threads stop producing answers.
- A Blocker, Fix or security finding ends up collapsed.
- A clean pull request loses findings to a percentile cut.
- Jev is slow or down and the review hangs, fails, or posts a different comment.
- One failed call drops its finding instead of leaving it unscored and visible.
- The key appears in a log, the result JSON or the comment.
- A cited line falls outside the file (deleted file, or a finding with no line), and the state builder throws.
- The Jev cost is missing from the cost line or the ledger, so the budget gate under-counts.
- The comment's size fitting drops "Probably minor" before lower slots, or drops a slot that [review comment](../features/review-comment.md#contracts) says is never dropped.
- The rule silently changes between releases, so results JSON from two versions cannot be compared.

## Acceptance criteria

- [ ] **AC1** This spec and the [ranker](../features/ranker.md) and [ranker service](../features/ranker-service.md) feature docs are merged in `docs/`.

- [ ] **AC2** `bun scripts/ranker-replay.ts <jsonl> --scope run` reproduces the held-out pooled AUCs of the benchmark (R1 0.746, R2 0.727, baseline 0.680, within ±0.002). `--scope pr --threshold T` reports goldens, High/Critical goldens and precision hidden for each T. Choosing T is AC16.
- [ ] **AC3** With the ranker off, without a key, with no eligible finding, or with every Jev call failing, the comment and the local report are byte-identical to today's on the existing fixtures, apart from one Run details line when the ranker was on (`none`, `no-key` or `failed`). When Jev calls were sent and failed, the run cost on the cost line also includes their estimated Jev cost (decision 8).
- [ ] **AC4** With a key, Consider findings render ordered by the rule. Those below T render inside a collapsed "Probably minor (n)" section with no inline thread, in both the GitHub comment and the local report (fixture tests).
- [ ] **AC5** Unit tests show that Blocker, Fix, Info, pre-existing and security-topic findings are never sent to Jev and never change slot.
- [ ] **AC6** Jev dollars are included in the run cost that ends the cost line, and Jev tokens and dollars appear in Run details, the budget estimate and the ledger record. The ledger gets one summed row per run (`model: jev-1.14.0`, `auth: api-key`), so the 200-call limit of a settle is never approached, and its dollars count toward the account's spend limit like any model call. `docs/ledger-api.md` needs no change. The line's existing readers (the spend ceiling's sum, the model reader and the benchmark parser) read a line from a ranked run unchanged (tests over a fake Jev server).
- [ ] **AC7** Before T is chosen, a report in `docs/research/` gives the Spearman agreement of the engine's state builder with the cached benchmark scores on the exact-commit findings, and the share of findings that change section across 3 repeat calls on 50 states, measured at the provisional T = 5 (the replay's candidate: it moves 26% of the held-out findings, close to the benchmark's 30% share). The gate passes when Spearman is at least 0.8 and at most one finding in ten changes section; otherwise building stops and the owner gets the numbers.
- [ ] **AC8** The result JSON stores, per scored finding, `behaves`, `importance`, the rule name, the prompt version and the section. The run-level object, `execution.ranker`, stores status (`ran`, `none`, `partial`, `failed`, `no-key`), calls, unscored count, tokens and dollars. The status follows the order in Calls and failure: `no-key` when the key is missing; `failed` when the endpoint was refused by the URL rule, whatever the findings, or when at least one finding was eligible and all stayed unscored; `none` when key and endpoint were accepted and no Consider finding was eligible. With the ranker off, no ranker field appears. `/1` output (`wachiman local --format json` on a commit) drops every ranker field, as it drops `priority` and `arm`, and keeps only the ranked order; the schema test checks that. The `/2` schema change is additive and optional: the per-finding fields go on the finding and the run-level object under `execution`, the two places where readers accept unknown fields (`docs/formats/README.md`), and the schema test validates a result with and without them.
- [ ] **AC9** The `ranker` input and `WACHIMAN_RANKER` are empty by default: empty uses `.wachiman.yml` at the base commit, and any non-empty value overrides it; `off` and `jev` are the valid ones (test). A `.wachiman.yml` change to `ranker` on the pull request's head has no effect (test). Locally, `.wachiman.yml` is ignored for `ranker`, and the ranker runs only with `--ranker jev` or `WACHIMAN_RANKER=jev` (test). An unknown value in the input or the environment warns, means `off` and still overrides the file; an unknown value in the file warns and means `off`; neither ever means `jev`; an unknown `--ranker` value is a usage error (test).
- [ ] **AC10** Demo-shop scenarios reviewed with Haiku 5.5 high, with and without the ranker, are reported: findings per section, planted bugs in each section, and cost.
- [ ] **AC11** The state builder reads the cited file from the git object at the reviewed SHA. It rejects absolute paths and paths that escape the repository (it sends the finding alone), and a line past the end of the file sends the last 61 lines. With `--working-tree staged` it reads the index; with `--working-tree all` it reads only a tracked regular file inside the repository and sends the finding alone for a symlink or an untracked or ignored file (tests).
- [ ] **AC12** A "Probably minor" row shows its location, title and the first paragraph of the model's body. A "Probably minor" row also carries the one-line priority and Track record of a threadless row. In size fitting, the rows are first reduced to one line each (location, title, priority word), and only then shrunk to a count naming the result JSON. In the 422 fallback, where every row is numbered, each also shows its number; they are listed in the same collapsed section, with the same first paragraph, and the "Details of each finding" section does not repeat them (fixture tests).
- [ ] **AC13** `SECURITY.md` and `docs/on-your-machine.md` list the TypeSafe host, what is known and unknown about its retention, what is sent, `WACHIMAN_RANKER_URL` (https only, plain http only on loopback) and the local opt-in, and `test/egress.test.ts` passes with the new call site. A plain `http://` URL to any other host makes no call and sets status `failed`, and every request is sent with redirects refused, and a 3xx answer leaves the finding unscored (tests).
- [ ] **AC14** This repository's `.wachiman.yml` sets `ranker: jev` and holds a `TYPESAFE_API_KEY` secret, and one of its own reviews shows the section (owner action for the secret).
- [ ] **AC15** `wachiman memory report` and, once the priority spec's layer 2 (`wachiman calibrate`, niway-dev/wachiman#318) is merged, `wachiman calibrate` show `section: minor` findings as their own row beside the main ones, with the same outcomes (fixed, wrong, unjudged and the rest), and `calibrate --judge` still draws them into its blind sample (tests).
- [ ] **AC16** After AC7 passes the gate, T is the highest threshold, on the per-PR replay of the held-out runs, that moves at most 30% of all findings (every severity, the benchmark's denominator) and hides no more goldens and no more High/Critical goldens than the benchmark's run-level R2 30% cut (12.0% and 5.3%). That T must move at least 20% of all findings, or building stops (gate above). The report also states the share of eligible Consider findings moved. It is from the `--scope pr` report on the replay JSONL, recorded in the code as a constant with that report linked from `docs/research/`.
- [ ] **AC17** Over the fake Jev server: a call that passes 10 seconds leaves its finding unscored and visible, with status `partial`; the 60-second step cap ends waiting calls the same way and the review continues; at most 4 calls run at once; and the key appears in no log line, no result JSON and no comment.
- [ ] **AC18** The environment of the reviewing agent's child process never contains `TYPESAFE_API_KEY`, `WACHIMAN_RANKER` or `WACHIMAN_RANKER_URL`, because that process reads untrusted head code (tests, beside the existing child-environment allowlist tests).

---

## Evidence

All figures come from niway-dev/wachiman-benchmarks#65, folder `2026-12-04-jev-router/noise-filter/`:

- **Held-out** (`heldout/README.md`): 9 judged Martian runs that Jev never saw, with frozen prompts. Pooled AUC of golden against judge false positive: baseline (severity then confidence) 0.680, R1 0.746 (+0.066, 95% CI 0.036–0.100), R2 0.727 (+0.047, CI 0.019–0.078). Both beat the baseline on 9 of 9 runs. For High/Critical goldens: baseline 0.724, R1 0.802, R2 0.810.
- **Second set** (`second-set/README.md`): 10 agent-orchestrator pull requests, 189 findings, with a model judge ruling real against style or false. Pooled: baseline 0.657, R1 0.827, R2 0.898.
- **What a cut hides** (`what-is-hidden/README.md`): at the bottom 30% by R2, pooled over the 9 held-out runs, 12.0% of goldens and 5.3% of High/Critical goldens are hidden, and precision goes from 37.8% to 47.1%. Every golden hidden in the audited arms was labelled `consider` by the reviewer. Of 85 audited judge false positives, 2 were wrong, 34 were real defects missing from the goldens, 47 were true but minor, and 2 could not be verified.
- **Cost:** 1,623 billed input tokens per finding on average, at $0.042 per million input tokens (output is free). About 9,800 tokens, $0.0004, per pull request when every finding is scored. Scoring only Consider findings costs less.
- **Not measured:** a per-PR rule; Jev's run-to-run variance; human labels. About half of the benchmark's code came from the pull request's current head rather than the reviewed commit. On the exact-commit subset, R1 still beats the baseline on 9 of 9 runs (+0.057).

The earlier scorer experiment (wachiman-benchmarks `martian/analysis/2026-11-11-scorer/README.md`) already set the direction this spec follows: "findings are never dropped or capped; a second cheap pass sends each Opus finding either to the main section or to a 'needs human verification' section". A Haiku scorer measured there separated serious from minor findings (AUC 0.825) at about $0.009 per pull request. Jev does the same job for about a twentieth of that price, and adds code context.

## Why the two scores differ

Both rules beat severity alone everywhere they were tested. R1 adds only `behaves` ("does the code shown do what the finding says"). R2 also adds `importance` ("assuming it is true, is it a runtime defect or style, docs, tests or speculation"). On Martian, R2 scores slightly lower against goldens because the golden list includes typos and dead code, which `importance` ranks low on purpose. On the second set, where the label is "runtime defect", R2 is clearly better. For a section named "Probably minor", R2 asks the right question. Both scores come from the same call at no extra cost, and both are stored.

## The rule

Inside one review, over the Consider findings that are eligible (decision 1):

- `s = behaves + importance` (0 to 8, from Jev's probability-weighted scores).
- Order: by `rank(s) + rank(confidence)` descending, with average ranks for ties. Ties keep the model's order.
- Section: `s < T` moves the finding to "Probably minor". T is a constant in the code, set by the replay and linked to its report.
- The section is decided per run. The engine keeps no finding ledger across CI runs (layout spec, decision 8), so a section is never sticky. The engine cannot match a finding to a thread from an earlier push, so it does not try: a finding below T gets a "Probably minor" row and no thread, and any thread an earlier push posted for it stays as it was, open or resolved, never deleted. The reader can then see both. A finding that moves up to the main rows is posted like any finding of a re-review today.
- An unscored finding (failed call, or one that could not be built) is ordered after the scored main findings and stays in To consider.

The prompt is the benchmark's frozen `nf1` (`prompts.json`), copied verbatim with its version. A prompt change is a new version, and the result JSON records which version ran.

## The state sent to Jev

The finding's severity, `path:line`, title and body, then 61 lines of the cited file at the reviewed commit, centred on the line. The same construction as the benchmark's `prepare.py`, except that the commit is always the exact one reviewed. The file is read from the git object at the reviewed SHA, never from the working tree, so a symlink committed in the pull request is never followed. A local `--working-tree staged` review reads the index blob. A `--working-tree all` review has no object for unstaged edits, so it reads the file on disk only when git tracks it (an untracked or ignored file, such as a local `.env`, is never read), it is a regular file and not a symlink, and its real path stays inside the repository; otherwise it sends the finding alone. The path comes from model output, so an absolute path or one that escapes the repository sends the finding alone. A finding without a line sends the first 61 lines, a line past the end of the file sends the last 61, and a missing file sends the finding alone. Each code line is cut to 500 characters and the body to 4,000, so a minified or generated file cannot send a large block or overflow the service's context. Nothing else is sent: no diff, no other files, no repository name. The key is read from the environment and is never logged.

## Calls and failure

- One call per eligible finding, up to 4 in parallel, with a 10-second timeout per call and a 60-second cap for the step.
- The 60-second cap is one deadline for the git reads and the calls. A finding not read before it is not sent, and the calls get the time the reads left. When the reads used up the whole cap, no call starts, not even for the findings already read: a call with no time left would only be billed at its estimate.
- A failed or timed-out call leaves that finding unscored, and so does a call still waiting when the 60-second cap is reached. The status is decided in this order: no key gives `no-key`; an endpoint refused by the URL rule (Settings) gives `failed` with no call; no eligible finding gives `none` with no call; otherwise all scored is `ran`, some unscored is `partial`, and all unscored is `failed`. Run details names the status and the unscored count in one line whenever the ranker was on.
- A finding whose code could not be read because git failed (not because the file is absent from the commit) is not sent and stays unscored, so a reader error never scores a finding as unjudgeable and moves it.
- The result JSON records the tokens Jev reports. A call with no answer records an estimate of its input tokens (the state's characters divided by 4) and marks the run's Jev cost as estimated. Dollars are priced from a per-model table: `jev-1.14.0` at $0.042 per million input tokens.

## Rendering

The GitHub comment adds a sub-section at the end of slot 6:

```
To consider (9)
  1. … 4. (ordered by the rule)
  ▸ Probably minor (5)      ← <details>, rows 5 to 9, no inline thread
```

Rows are numbered after ordering: the main rows of To consider first, then "Probably minor" in the same
sequence, so numbers stay consecutive and the 422 "Details" section matches them. A finding's number
can therefore differ between a run with the ranker and one without. The To consider heading counts every
Consider finding, minor ones included, as the glance line does: a heading that counted only the main
rows read "To consider (0)" above "Probably minor (3)" on the first real ranked review
([the dogfood pull request's first review](https://github.com/niway-dev/wachiman/pull/388#pullrequestreview-6198234359)). The "collapsed
above eight rows" rule for To consider counts only the main rows. A "Probably minor" row shows its location (and, in the 422 body, its number),
title, the one-line priority and Track record that the priority spec gives every threadless row (the
ranker changes no word, so a Should can appear here), and the first paragraph of the model's body: the finding has no
inline thread, so the row is the only place in the comment where a reader can judge it. The rest of
the body and the evidence stay in the result JSON and the local report.

**This is an exception to the layout spec's size-fitting paragraph**, which keeps every threadless row
of slot 6 and shrinks only the threaded ones to a count. The [ranker decisions](../features/ranker.md#decisions) amend that
paragraph (and [review comment](../features/review-comment.md) where it restates it): after the slots already dropped before slot 6 (12, 11, 13,
13a, 14, 10, 9), "Probably minor" rows first lose their paragraph and Track record and become one line
each (number, location, title, priority word), before any main row of To consider is touched. Only if those lines still do not fit
does the rest become a count naming the result JSON. That is reachable only by reviews too large for
GitHub's comment. The threadless rows of the main section keep the layout spec's rule.

In the 422 fallback, where no finding has a thread, the rows stay in the same collapsed section with
the same paragraph, and "Details of each finding" does not repeat them. The local report
(`src/sinks/markdown.ts`) adds a "Probably minor" group after the main group, with full bodies.

### Answers to collapsed findings

A collapsed finding has no thread, so no `Verdict:` reply arrives on it. Three signals remain. The first
needs no new code, and the other two need the reporting work of AC15 (layer 2):

- **Planted and confirmed bugs.** The demo-shop runs of layer 4 show whether a planted bug lands in
  "Probably minor". This is the main check of the first reopen condition, and it needs no reply.
- **Outcomes the engine already counts.** `wachiman memory report` and `calibrate` count a finding as
  `fixed` when the loop settled it (the cited code changed and the finding did not come back) and by
  the local verdict (`wachiman history --verdict`). AC15 makes them show `section: minor` as its own
  row. These come from local runs, so a CI-only repository produces few of them.
- **The blind sample.** `calibrate --judge` keeps drawing collapsed findings, so a person judges them
  without seeing the section.

For a CI-only repository, the reopen conditions are checked on the demo-shop runs and the blind
sample, not on replies.

The priority trial ([finding priority](../features/finding-priority.md)) keeps every finding in its denominators, as decision 6 there requires:
nothing is dropped from a count. Its reports split each cell by section, so a lower answered rate in
"Probably minor" shows up instead of diluting the main rows. The section is not a key of the
calibration table. It changes neither severity nor confidence, the table's keys, and the judged
warranted action does not depend on where the row is shown. The per-finding `section` field lets a
later analysis split a cell if the two groups turn out to differ.

## Settings

| Where | Name | Values |
| --- | --- | --- |
| Workflow input | `ranker` | empty (default: use `.wachiman.yml`), `off` or `jev`. Any other value warns and means `off`, and still overrides the file, so a typo never turns the ranker on (the same rule as `WACHIMAN_RANKER`) |
| Workflow secret | `TYPESAFE_API_KEY` | optional |
| Environment | `WACHIMAN_RANKER`, `TYPESAFE_API_KEY`, `WACHIMAN_RANKER_URL` | as above; the URL defaults to `https://api.typesafe.ai/v1/systemone` and is read only from the environment, never from `.wachiman.yml`. It must be `https`; plain `http` is accepted only on loopback (`localhost`, `127.0.0.1`, `[::1]`), for tests, the loopback rule the ledger read (`src/ledger-read/credentials.ts`) and telemetry (`src/telemetry/send.ts`) already follow. The reusable workflows have no input for it, so in CI the default endpoint is always used; the override serves local runs and a consumer's own workflow that runs the CLI. A URL that carries a user name or password, or any other URL, makes no call, and a redirect is refused |
| `.wachiman.yml` (base commit, CI only) | `ranker` | `off` or `jev`; any other value warns and means `off`; ignored by local reviews |
| CLI | `wachiman local --ranker jev` | turns it on locally; `WACHIMAN_RANKER=jev` does the same. `--ranker` with any value but `off` or `jev` is a usage error |

`ranker` is a top-level string, like `mode`, not a `review.<name>` boolean. It names which ranker runs
(`jev` today, possibly another later), and it is read differently from `review.*`: `review` keys are read
locally from the merge-base, while `ranker` is ignored locally because it sends code off the machine.

The ranker runs only when it is on and a key is present. When it is on without a key, Run details says so.
In CI, the reusable workflows map the `ranker` input to `WACHIMAN_RANKER` and the secret to
`TYPESAFE_API_KEY`, and pass no endpoint, so the default URL is used. The input and the secret come from
the caller workflow. A pull request that edits its own caller workflow can change them, which is the same trust ADR 0001 (Residual risk) accepts for the
Anthropic key.

## Sources

- State of the art: CodeRabbit `reviews.profile: quiet` keeps only the important comments inline and groups the rest in the summary ([docs](https://docs.coderabbit.ai/reference/configuration)). Greptile has `strictness` and a `collapsible` confidence section ([docs](https://www.greptile.com/docs/code-review-bot/greptile-json)). Qodo PR-Agent removes suggestions below a score threshold (setting names reported by third parties, not verified). Cursor Bugbot filters inside its pipeline and reports no precision or recall ([blog](https://cursor.com/blog/building-bugbot)). This spec relocates, as CodeRabbit and Greptile do, and does not remove.
- Jev API: `POST /v1/systemone`, a `score` question with 2 to 10 ordered criteria, an answer with `score`, `probabilities` and `confidence`, and a 64k context ([docs](https://docs.typesafe.ai/primitives/score), [models](https://docs.typesafe.ai/models)).
- Related decisions: ADR 0003 (severity), ADR 0027 (the verifier drops only with a disproof), [repository settings](../features/repository-settings.md) (settings read from the base), [review comment](../features/review-comment.md) (comment slots), [repository memory](../features/repository-memory.md) (muting limited to Consider and Info), [finding priority](../features/finding-priority.md) (priority trial), the room gate and ADR 0021 (budgets), the opt-in rule in repository settings (new behavior is opt-in), the [comment layout spec](2026-11-14-review-comment-layout-design.md), the [calibrated priority spec](2026-11-18-calibrated-finding-priority-design.md) (which rejects "dropping or capping low-priority findings before posting"; this spec does neither), and the [verifier](../features/verify.md), "Opus by default, independent of the reviewer." (the role that decides is not made cheaper). Jev decides no drop and no label, only order and section.
