# What the reviewer lacks: the capability gaps behind the missed defects

- **Date:** 2026-11-29. **Living document:** it is updated after each experiment until the work in
  the [close-the-CodeRabbit-gap spec](../specs/2026-11-29-close-the-coderabbit-gap-design.md) ends.
  The log at the bottom says what changed and when.
- **Status:** diagnosis and proposals. Nothing here is decided or built. A proposal that changes the
  engine goes through the spec and, where a later reader will ask "why this and not that", an ADR.
- **Goal it serves:** find at least 50% of the serious defects in one review.

## Summary (one minute)

108 known misses from five benchmark sets were sorted by what the reviewer would have needed to
catch them. The largest group is not a reasoning failure: in 41 of 108 the decisive code was never
opened, and in 21 more it was opened and accepted. Three earlier experiments changed the prompt
(more questions, a second "hunter" call, a judge call) and none moved these classes. So the
proposals below add capabilities the reviewer does not have, instead of more questions:

1. **A reference map computed by the engine**, handed to the model as a list of sites it must open,
   with the engine checking from the read trace that each was opened.
2. **Execution**, so the model can prove a suspicion instead of judging it by reading.
3. **A repository memory kind "invariant"**, mined from the repository's own past fixes.

A measurement on 2026-11-29 adds a fourth, smaller item that comes first because it is cheap:
**the call-site evidence the engine already collects barely reaches the prompt** (2% to 11% of it
on a small demo project). Section "The evidence pack" has the numbers.

## Where we are

Share of known defects found in one review, per set (existing data, no new runs):

| Set | What is counted | Found |
| --- | --- | --- |
| Martian | High and Critical, 66 defects, v1.22.0 Sonnet | 82% |
| kaipu-record, 5 pull requests | 14 Medium+ defects | 52% Opus v1.4.0, 38% Sonnet |
| kaipu-record, 5 pull requests | 27 known defects, v1.22.0 Sonnet | 48% |
| Held-out | | 33% |
| agent-orchestrator | 34 valid CodeRabbit cases | 24% |
| t3code escaped defects | defects that reached production | 8% |

Repeating the same review and taking the union raises the figure without any engine change: one
run 40.5%, two 53.6%, three 61.2% across all sets with repeated runs. Mixing models does not beat
repeating one. The owner asked for solutions, not more passes, so this is recorded as a fact about
run-to-run spread and not proposed as the fix.

## Pull requests against the gap

Every pull request opened to close the gap, or to measure it. Add a row when one is opened and
update its state when it merges or closes. Effect is what was measured, not what was hoped.

**Merged**

| Pull request | What it does | Effect on the gap |
| --- | --- | --- |
| [Rewritten assertions](https://github.com/niway-dev/wachiman/pull/331), with [its review fixes](https://github.com/niway-dev/wachiman/pull/349) | Opt-in rule (`review.rewritten_assertions`): a test whose expected value changed with the source it covers is rated "fix" at least | Targets the wrong-assertion kind; not measured on the agent-orchestrator events |
| [Sibling conventions](https://github.com/niway-dev/wachiman/pull/332) | Flags a new route, handler or use case that skips a convention all its siblings share | Targets the "new member" kind; not measured on the agent-orchestrator events |
| [Lockfile check](https://github.com/niway-dev/wachiman/pull/333) | Opt-in check of a changed lockfile with no model call | Targets the dependency kind; no cost |
| [Review modes](https://github.com/niway-dev/wachiman/pull/355), released in v1.23.0 | `mode: detective` and `/wachiman detective`: patrol plus three K9 units per batch; patrol stays the default, unchanged | **First measured gain.** agent-orchestrator, four fresh PRs: 5 of 8 important defects against 2 for patrol, $1.45 against $0.37 per PR. t3code, six escaped bugs the K9 units were not designed on (v1.23.0): 2 of 6 against 0 of 6, about $0.98 against $0.38 a review, no added time. One run each; on t3code the margin rests on one borderline finding. Closer to the goal, not there yet |
| [Three-version comparison](https://github.com/niway-dev/wachiman-benchmarks/pull/54), [seven runs and the scoring kit](https://github.com/niway-dev/wachiman-benchmarks/pull/57), [lens and engine experiment runs](https://github.com/niway-dev/wachiman-benchmarks/pull/59) | Benchmark data and the kit used to score against CodeRabbit | Measurement, no engine change |

**Open**

| Pull request | What it does | Effect on the gap |
| --- | --- | --- |
| [This design](https://github.com/niway-dev/wachiman/pull/340) | The research note, the gap spec, the review modes spec and its ADR | Stays open until the gap is closed |
| [Plan for the gap kinds](https://github.com/niway-dev/wachiman/pull/327) | Plan behind the three merged rules | — |
| [Closed contracts that name a loss become a question](https://github.com/niway-dev/wachiman/pull/345) | Contract prompt change | No gain beyond noise (7 against 8 and 1 partial in 39 slots) |
| [Repository helpers before library calls in Go evidence](https://github.com/niway-dev/wachiman/pull/342) | Evidence ranking | No gain beyond noise (7 against 7 in 45 slots) |
| [The two-calls question on Go](https://github.com/niway-dev/wachiman/pull/344) | Concurrency question on Go | One defect gained (a check-then-act race, 0/3 to 3/3); total inside the noise |
| [Replay the verifier on a saved result](https://github.com/niway-dev/wachiman/pull/352) | Measures the verifier without paying for a new review | Measurement |
| [Consumer evidence A/B on 9 events](https://github.com/niway-dev/wachiman-benchmarks/pull/58) | Benchmark data | No gain |
| [Detective against patrol on six escaped t3code bugs](https://github.com/niway-dev/wachiman-benchmarks/pull/62) | Benchmark report of v1.23.0, every finding listed | Detective 2 of 6, patrol 0 of 6 (see review modes above) |
| [Priority order in patrol's prompt](https://github.com/niway-dev/wachiman/pull/356) | Research note: runtime first, docs and style last, no extra call | **No gain:** 8 of 24 against 7 of 24, three runs per arm, within spread; minor findings 30 against 20. Not shipped |

**Closed without merging**

| Pull request | What it did | Why closed |
| --- | --- | --- |
| [Four diff-shape questions](https://github.com/niway-dev/wachiman/pull/343) | More questions in the single call | Questions do not move gaps 1 and 2 |
| [Impact lookups](https://github.com/niway-dev/wachiman/pull/347) | Who uses what the change modified | 0 of 21 decisive sites named offline |

**Local branches, not pushed:** `exp/lens-settle` (the fourth K9 unit, next version of
detective), `exp/priority-order` (priority order inside patrol, being measured),
`exp/lens-combo`, `exp/lens-cheap`, `exp/lens-hunters-v2` (rejected variants).

## Ideas: tried, rejected, and still to test

One row per idea, whatever its source (our misses, other reviewers, papers). Status is one of
**works**, **no gain**, **running**, **to test**, **blocked**. Move a row when its status changes;
the measurement behind a "no gain" lives in "Settled, do not rerun". "Other reviewers" means
behaviour described in their public code or documentation.

| Idea | Source | Status | What we know | Gap or class it targets |
| --- | --- | --- | --- | --- |
| Three hunts per bug shape (lens v1, now detective mode) | Our misses | **works** | agent-orchestrator: 5 of 8 important against 2; t3code escaped bugs: 2 of 6 against 0 | Gaps 1 and 2 |
| Detective on Opus 5.5 instead of Sonnet | Owner | **no gain** | kaipu-record PRs 463, 465, 466, 467, one run per arm (2026-12-04): Opus 7 of 13 Medium+ misses ($10.68 at API prices), Sonnet 7 of 13 ($9.02), different bugs; union 9 of 13. Detective is the lever, not the model; earlier single runs of any engine on this set found 0 to 4 | Gaps 1 and 2 |
| Detective on GPT Sol | Owner | **blocked** | `wachiman local` accepts only Claude Code; local Codex support is being built | Model power |
| Larger evidence caps (more of what is truncated) | Our logs | **to test, low priority** | The cut part held the decisive site in 1 of 21 catalogue cases; 11 were inside the diff and 9 were never searched | Gap 1 |
| Users of changed or removed names, as optional context (another reviewer greps identifiers from added and removed lines) | Other reviewers | **no gain** | 0 of 21 decisive sites named offline; paid A/B 5 of 26 against 7 of 26 | Gap 1 |
| The other direction: the definition and body of what the changed code uses | Catalogue check | **to test** | 6 of the 9 never-searched cases were an unchanged function, store or service the change uses | Gap 1 |
| One model call per enumerated site, with a rule to check at that site | Papers, a static-analysis vendor | **no gain when the model writes the rule** | Offline (2026-12-04/05, section "Per-site sweep"): with a rule written by hand from each fix, 11 of 13 sibling-path misses flagged at the decisive site; with rules a Sonnet call wrote from the pull request alone (tools, no fix), 2 of 13, with 34 other flags and $5.54 for 350 sites. The sweep works; writing the right rule is the whole problem | Gap 1: sibling path (14), other reader (13), other writer (7) |
| A lead call that reads the first review and sends up to 3 narrow specialist calls | Owner | **to test, promising** | Offline (2026-12-05, section "Architect with narrow specialists"): 3 of 13 escaped t3code bugs per repetition lenient (2 strict), all new over the first reviewer; 0 likely-wrong alarms; $0.79 per review, about 2.8 times the first reviewer. It escalated on all 26 reviews, so the clean-change behaviour is untested | Gap 2 |
| Reference map with enforced opening (vendored tree-sitter) | This note, proposal 1 | **blocked** | Text search found 0 of 2 consumers behind an alias; needs the owner's yes by name (zero-dependencies ADR) | Gap 1 |
| Mandatory caller lookup before judging a changed function | Other reviewers | **to test, low priority** | Callers are 5 of 108 misses | Gap 1: caller |
| The repository's own linters, hits passed as leads | Other reviewers; local-checks ADR (proposed) | **no gain** | Offline on the kaipu-record misses (2026-12-04): the repository's oxlint config, then type-aware promise and hooks rules, then an Electron scanner: 0 of 13 targets; 0 to 40 hits per PR, none related. These bugs are about order, state and missing steps, and the repository already writes `void` before the dropped promises | Outside rule (11), some contracts |
| Structural rules (ast-grep) for a defect shape, mined from the repository's past fixes | Papers on rules from patches; proposal 3 | **to test, promising** | Offline (2026-12-04): a hand-written rule "a handler calls `startFileDrag` without `markCopySeen`" flagged the missed Drag bug at its line in about 10 minutes of writing; the sibling handlers that do call it confirm the shape. A dropped-`loadURL` rule was noise (16 hits, all deliberate). agent-orchestrator, 34 valid CodeRabbit cases (2026-12-04, written with the fix in hand): 4 rules flag the bug before the fix and stay quiet after (0 to 3 other hits per package), 5 more need a rule mined from sibling sites, 25 are order, timing or intent; the repository's golangci-lint set already runs and caught none. Ceiling about 12% to 26% of hard cases. Rule generation still needs the check: flag the pre-fix tree, stay quiet on the fixed one | Sibling path, contracts |
| Union of several runs with the file order shuffled | Other reviewers | **to test** | Union of plain repeats already raises 40.5% to 53.6% to 61.2%; shuffling is untested. Take the union, not a vote | Gap 2, part of gap 1 |
| An instruction to keep opening code before concluding | Review benchmark paper | **to test** | Up to +5.8% recall at about +10% cost on that benchmark. Not the same lever as reasoning effort | Gap 1 |
| Patrol split into two calls | Owner | **to test** | Proposed 2026-12-02, not run | Gap 2 |
| Fourth K9 unit (`exp/lens-settle`) | Our misses | **to test** | Local branch | Gap 2 |
| Execution: the model writes and runs a test to prove a suspicion | This note, proposal 2; industry reports | **to test** | Local mode only; one industry report claims a 60% true-positive rate | Needs execution (11) |
| A verifier call per finding, or a confidence floor | Other reviewers | **not a recall lever** | Raises precision only; worth it only if detective's noise becomes a problem | Precision |
| Codebase graph or embeddings | Other reviewers | **no gain, by mechanism** | Same "more repository text by name" mechanism as the rejected lookups | Gap 1 |
| Smaller batches, Opus patrol, effort xhigh, state pass, lens v2, lens combo, cheap lenses, priority order | Our experiments | **no gain** | See "Settled, do not rerun" | — |

## The gaps

Source: the [miss catalogue](https://github.com/niway-dev/wachiman-benchmarks/pull/55) (108 rows,
one per missed defect, in review). The capability column is this document's classification of
those rows. 44 rows have a cause stated by their source; 64 are inferred from the defect's
description, and the "not looked" group is almost all inferred (1 of 41 source-stated), because run
records do not list which files the model read.

| # | What the reviewer lacked | Misses | Medium+ | Example (— where none is sourced yet) |
| --- | --- | --- | --- | --- |
| 1 | **Did not look at the other side.** The decisive code is outside the changed lines: a sibling path (14), another reader (13), another writer (7), a caller (5), configuration (2) | 41 | 13 | A new list is not cleared when the harness changes; the cleanup lives in a file the pull request did not touch |
| 2 | **Looked and accepted.** Trusted a guard (5), followed one path only (8), accepted the behavior as intended (3), not stated (5) | 21 | 13 | The model wrote the loss into a closed contract and called the window "brief" |
| 3 | **Not reached, or unstable.** Found in some runs and not in others, or the batch never got there | 14 | 9 | — |
| 4 | **A rule from outside the repository** (a library, a platform, a protocol) | 11 | 2 | — |
| 5 | **Needs execution to see** | 11 | 2 | — |
| 6 | **Reported badly.** Found, then given the wrong severity or location | 6 | 3 | CodeRabbit saw a stopped device; Wachiman reported only that it was slow |
| 7 | **Intent unknown.** Only the author knows which behavior is wanted | 3 | 0 | |
| — | Cannot tell | 1 | | |

Gaps 1 and 2 hold 62 of the 108 misses and 26 of the 42 Medium+ ones. They are the target.

## Why more questions do not close gaps 1 and 2

- **The data-path questions** (five, chosen by the engine) are in the product. The misses above
  happened with them on.
- **A judge call** over the first review's notes (2026-11-13) did not reach the bar the owner set,
  and the owner decided the product does not change. That decision reopens when a second pass,
  repeated at least twice, reaches 1 in 3 held-out cases with at most one wrong alarm per review.
- **A hazard-hunter call** with a frozen prompt
  ([experiment](https://github.com/niway-dev/wachiman-benchmarks/pull/56), in review): 2 of 13
  escaped defects in each of two repetitions, one of them already caught by the first review. The
  bar was not met. It raised no wrong alarm in 16 alarm rows, at $0.66 per review. On three of the
  misses it opened the right code and judged it safe, or said it could not tell.

In all three the model was asked to think harder about code it had, or to go and find code on its
own. Neither changes what it is handed or what it can do.

## The evidence pack: what the engine collects and what reaches the prompt

The engine already looks for "who else uses this". For each batch it takes the call-like symbols
in the added lines, searches the repository for them by text, and inlines a slice in the prompt
(`src/evidence.ts`). The caps:

| Cap | Value |
| --- | --- |
| Symbols searched per batch | 12 |
| Call sites kept per symbol in `evidence.json` | 6 (3 when the file would pass its size cap) |
| Call sites shown per symbol in the prompt | 2 |
| Context lines around a call site | 4 |
| Characters per line | 100 |
| `evidence.json` | 16 KB |
| Slice inlined in the prompt | 6 KB |

### Measured on a small project (2026-11-29)

The engine's own functions (`planBatches`, `planEvidence`, `collectEvidence`, `fitEvidence`,
`renderEvidenceSlice`, v1.22.2) were run on the three largest pull requests of
[wachiman-demo-shop](https://github.com/niway-dev/wachiman-demo-shop), a small shopping-cart app.
No model was called. Each pull request passes 1,000 changed lines, so the engine splits it into
batches; 12 of the 13 batches have source code.

**All 12 batches came out `truncated`.** The slice in the prompt holds 2% to 11% of the bytes of
call-site evidence that exists in the repository for the batch's symbols.

| Batch | Added source lines | Symbols found / searched / with something in the prompt | Call sites found / in file / in prompt | Bytes: all found → after symbol and site caps → file → prompt |
| --- | --- | --- | --- | --- |
| PR 2, 1 of 6 | 814 | 41 / 12 / 10 | 237 / 30 / 17 | 158,004 → 34,785 → 15,771 → 5,905 |
| PR 2, 2 of 6 | 803 | 26 / 12 / 7 | 136 / 27 / 10 | 88,907 → 20,330 → 14,229 → 5,480 |
| PR 2, 3 of 6 | 937 | 38 / 12 / 5 | 387 / 32 / 10 | 247,547 → 23,321 → 16,344 → 5,320 |
| PR 2, 4 of 6 | 946 | 11 / 11 / 8 | 157 / 29 / 2 | 101,634 → 40,056 → 15,310 → 5,696 |
| PR 2, 5 of 6 | 244 | 15 / 12 / 8 | 128 / 32 / 14 | 80,953 → 21,551 → 15,213 → 6,095 |
| PR 2, 6 of 6 | 285 | 26 / 12 / 9 | 214 / 26 / 18 | 137,910 → 29,508 → 12,742 → 5,556 |
| PR 4, 1 of 4 | 426 | 31 / 12 / 8 | 362 / 28 / 10 | 241,372 → 35,322 → 15,962 → 6,121 |
| PR 4, 2 of 4 | 949 | 14 / 12 / 6 | 104 / 30 / 2 | 69,401 → 20,625 → 15,147 → 5,292 |
| PR 4, 3 of 4 | 861 | 44 / 12 / 8 | 285 / 28 / 14 | 191,767 → 31,017 → 15,344 → 5,699 |
| PR 1, 1 of 3 | 726 | 52 / 12 / 4 | 102 / 21 / 8 | 71,221 → 15,922 → 15,922 → 4,143 |
| PR 1, 2 of 3 | 553 | 24 / 12 / 4 | 48 / 14 / 7 | 34,019 → 11,624 → 11,624 → 3,601 |
| PR 1, 3 of 3 | 519 | 38 / 12 / 4 | 116 / 12 / 7 | 75,322 → 9,803 → 9,803 → 3,312 |

What the cuts look like inside one batch (PR 2, 1 of 6, a cart, coupons and checkout feature):

- 41 symbols found. 12 searched. 29 never searched, among them `priceCart` (19 uses), `quoteCart`
  (4) and `formatMoney` (7): the functions that compute and show the total.
- Among the 12 searched, `getTime` and `randomUUID` are shown in the prompt. `money` (52 uses) was
  searched and kept in the file, then cut from the prompt by the 6 KB cap: 0 of 52 shown.
- The ranking puts member calls first (`api.admin.coupons.create`, `x.getTime()`), so a generic
  method name outranks a domain function written as a plain call.
- The search is by text. `create`, `update` and `all` each mix several unrelated functions with the
  same name, so part of the 6 KB is spent on call sites of a different function.

Limits of this measurement:

- It measures what the engine hands the model. The model can still open files with its own tools;
  how many it opens was not measured, here or in any run record.
- The search ran on the `git grep` fallback. The engine uses ripgrep when installed; the two match
  sets were not compared.
- Diffs came from `git diff` on the pull request's base and head, not from the GitHub API.
- One small TypeScript project. It shows the caps bite even there; it is not a rate for all
  repositories.

### A change the pack says nothing about (2026-11-29, illustrative change, real engine output)

The pack answers "who else calls what this change calls". It never answers "who uses what this
change changed": `planEvidence` takes only call-like names from added lines and drops every name the
added lines define.

An illustrative change to the demo shop, not a real pull request: a fifth coupon rejection reason,
`"below_minimum"`, added to the `CouponRejection` type and to `validateCoupon` in
`packages/domain/src/coupon.ts`, with the subtotal passed in from `pricing.ts` (18 added lines, 2
files). Two files it does not touch list the reasons by hand:

- `packages/api-contract/src/index.ts:120` and `:189`:
  `z.enum(["not_found", "expired", "exhausted", "already_applied"])`, the output schema of the quote
  and the data of the checkout error.
- `apps/shop-web/src/lib/checkout-errors.ts:7-12`: the message for each reason.

Run through the engine's evidence step: **0 symbols planned, an empty slice, status `complete`**.
The added lines contain no call the step recognises, and the changed type is a definition, so it
is dropped. Whether the quote then fails output validation at run time was not run; the type
checker may also catch part of it, and the reviewer does not run the type checker.

Two lookups would have named both files, and neither needs a parser:

- **Look up what the change defines or modifies**, not only what it calls: readers of
  `CouponRejection` and of the `couponRejection` field.
- **For a new member of a union, enum or literal list, search where its siblings appear.** A text
  search for `already_applied` returns exactly the two files above.

The block the prompt would carry for that change (proposal, liked by the owner on 2026-11-29, not
built):

```
## This change adds "below_minimum" to CouponRejection.
## Its sibling values appear in 2 files the change does not touch.
## Open each one and say whether it needs the new value:

- packages/api-contract/src/index.ts:120
    couponRejection: z.enum(["not_found", "expired", "exhausted", "already_applied"]).nullable(),
- packages/api-contract/src/index.ts:189
    reason: z.enum(["not_found", "expired", "exhausted", "already_applied"]),
- apps/shop-web/src/lib/checkout-errors.ts:11
    already_applied: "Only one coupon can be used per order.",
```

The engine then checks from the read trace that each listed file was opened, and reports one that
was not as not reviewed.

**One hop or two.** The sibling search is one hop: it goes from the new value straight to the code
that lists or compares the old values. It fails when the values are common words. The fallback is
two hops: who mentions the changed type (finds the type that carries it and the field name), then
who reads that field. On this change: `CouponRejection` → the field `couponRejection` → 6 lines in
5 files. A generic field name (`reason`, `type`, `status`) makes the second hop noisy; that limit
is where a parser would be needed. The cost is prompt bytes, not search time: one line per site,
about 100 bytes each, capped.

### How a pull request is split, and what one part carries (2026-11-29)

The unit is the file. `planBatches` packs whole files into parts of at most 1,000 changed lines or
140,000 characters of diff; a file is never cut in two. Each part is one model call that receives:
the list of every file in the pull request (names only), the diff of its own files, the evidence
slice (6 KB at most), and about 6 KB of fixed questions and rules. The other parts' diffs are not
in the prompt; the model can read those files at the head commit with its tools.

Pull request 4 of the demo shop, 11 files, split by the engine:

| Part | Files | Diff in the prompt | Evidence slice |
| --- | --- | --- | --- |
| 1 | `ci.yml` +3, `scripts/report.ts` +323, `scripts/reset.ts` +103 | 20,829 chars | 6,116 |
| 2 | `scripts/scenario-lib.ts` +790, `scripts/scenario.ts` +159 | 41,512 chars | 5,287 |
| 3 | `scripts/validate.ts` +212, `scripts/scenario-lib.test.ts` +649, a fixture, `.gitignore`, `README.md` | 42,059 chars | 5,694 |
| 4 | `docs/scenarios.md` +133 | 10,164 chars | 0 |

`scenario-lib.ts` exports 45 names and is imported by `report.ts` and `reset.ts` (part 1),
`scenario.ts` (part 2), `validate.ts` and its own test (part 3). So the library and its test are
reviewed by different calls, and parts 1 and 3 see the library's callers without its diff.

### The "truncated in 23 of 24 runs" figure

It comes from
[why CodeRabbit found more](https://github.com/niway-dev/wachiman-benchmarks/blob/main/agent-orchestrator/why-coderabbit-found-more.md):
"The pack was marked `truncated` (about 15 KB) in 23 of the 24 runs." It is the engine's own status
in the run logs of agent-orchestrator (`evidence: N symbol(s) found, M call site(s), B bytes,
truncated|complete`). A recount on 2026-11-29: 24 runs, 25 batch lines, 24 truncated and 1
complete, so every run had at least one truncated batch. The logs record symbols found, call sites
kept and bytes; they do not record which cap fired or which symbols were cut. Symbols found per run
range from 5 to 72, so up to 60 symbols in one run were never searched. The same analysis marks
"truncation is why those 20 defects were missed" as a hypothesis, and it still is.

## What would close the gaps

### 0. Make the evidence that exists reach the prompt (new, from the measurement)

Cheap, and it does not need a new dependency. To be tried one change at a time:

- Look up what the change defines or modifies, and the siblings of a new union or enum member
  (see the illustrative change above). Today a change with no recognised call gets an empty pack.
  **Tried, no gain (2026-11-30):** the users of changed definitions and the sibling places, as
  optional context, did not raise the catch rate (see "Settled, do not rerun"). Still open from this
  item: the other direction, the definition and body of what the changed code uses, and the
  bullets below on ranking, breadth-first rendering, listing unsearched symbols and logging caps.
- Rank symbols by how informative they are: defined in the repository, rare, not on a stop list,
  domain names before generic method names. The spec's evidence-ranking unit does this for Go; the
  measurement shows the same problem on TypeScript.
- Spend the prompt budget on breadth first: one line per call site (file, line, the line itself)
  for every searched symbol, then context for the top ones, so no searched symbol shows 0.
- List the symbols that were not searched, by name, in the prompt, so the model knows what it was
  not told and can search itself. Today the note says only how many.
- Record in the run log which cap fired and which symbols were cut, so the next analysis can test
  the hypothesis instead of restating it.
- Raising the 6 KB and 16 KB caps is the last lever, not the first: it costs tokens on every batch.

### 1. A reference map computed by the engine, and enforced opening (gap 1)

Text search cannot follow an alias or a property-named handler: measured in the
[flow-questions spec](../specs/2026-10-31-flow-questions-and-evidence-design.md), it found 0 of 2
consumers of `libraryChanged`. That spec decided on a vendored tree-sitter layer for this, TypeScript
and TSX first, and it was never built.

- The engine resolves, for each changed definition and each changed write: its other readers, its
  other writers, its callers, and the sibling paths that do the same job.
- The model receives them as obligations ("these 7 sites use what you changed; open each and say
  what happens there"), not as optional context.
- The engine checks from the read trace that each site was opened. A site not opened is reported as
  not reviewed instead of silently passing.

Status (2026-11-30): handing the model a list of users as optional context did not help (see
"Settled, do not rerun"), and in the cases checked the decisive site was not a user of a changed
definition. Untested: sites given as obligations with enforced opening, and lookups in the other
direction, from the changed code to what it uses.

Constraint: the [zero-dependencies ADR](../adr/0002-typescript-on-bun-zero-dependencies.md) allows
a library only when the owner asks for it by name; the flow-questions spec names vendored
tree-sitter as the first candidate and says it reopens that ADR. **Open: the owner's yes, by name.**

### 2. Execution (gaps 2 and 5)

The model accepts a guard or a "brief window" because it can only read. With a sandbox it can
write a ten-line script that calls the function with the suspicious input and see the result. A
finding then carries a reproduction, and a suspicion that does not reproduce is dropped.

Constraints: `SECURITY.md` says the engine never runs inside the reviewed head, and in GitHub
Actions the pull request's code would run next to the API key. The
[local tooling ADR](../adr/0053-local-reviews-run-the-repository-formatters-and-linters-it-already-installed.md)
(proposed, not implemented) already draws the line at local reviews. **Proposal: local mode only
first. Open: the owner's decision on where execution is allowed.**

### 3. Repository memory kind "invariant" (gaps 2 and 4)

The [repository memory](../adr/0056-repository-memory-lives-in-wachiman-memory-and-changes-only-through-one-draft-pull-request.md)
holds two kinds today, `convention` and `exception`. Neither says "in this repository, every write
to X must also clear Y". Past fix commits state exactly that. Mining them into an `invariant` kind
gives the reviewer the rule a maintainer would apply. On agent-orchestrator, 3 of CodeRabbit's
real, CodeRabbit-only defects cite "Source: Learnings"; whether that is the same mechanism is not known.

### Rules every proposal follows

- New behavior is [opt-in per repository and off by default](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md).
- One gap at a time, each with its own experiment, scored on held-out cases and repeated runs, with
  wrong alarms and cost reported.

### Mistakes already made, and the check that prevents each

Each row is a mistake an experiment on this set has made. Read this table and "Settled, do not rerun"
before starting the next experiment, and add a row when a new mistake is found.

| Mistake | What it cost | Check |
| --- | --- | --- |
| Started an experiment without reading this document | 2026-11-30: consumer evidence was built a second time and run 36 times, repeating the impact lookups verdict, which this log and the [impact lookups pull request](https://github.com/niway-dev/wachiman/pull/347) already held | Read "Settled, do not rerun" and the log first; search open pull requests and branches for the idea; add a log line when an experiment starts, not only when it ends, so unpublished work is findable |
| Scored retrieval by a file name appearing in the block | "4 of 13 targets reached" was 0 of 4 once the decisive lines were checked | Score retrieval by the decisive lines, read from the block that was actually sent |
| Said the engine misses a defect without running it | On the coupon example, the claimed miss was found by the model's own search | Run the engine before stating a miss |
| Read held-out cases during analysis | 8832-r1-i05 and 9055-r2-i02 entered a target list; 8832-r1-i05's text shaped a hypothesis | Remove the held-out list from any target list before reading the cases |
| Read a difference between two runs per arm as a change | The 2026-11-30 consumer-evidence A/B ran two runs per arm, below the three-run rule; its 5 against 7 is not read as a change | Report run-to-run spread; three runs per version (spec decision 4) |
| Built an answer key without checking each comment loaded | 9086-r1-i02 was a 404 page, so four verdicts were not judgments | Check every key item has its text before judging |
| Trusted a capability claim in an issue | The [issue on readers of extended types](https://github.com/niway-dev/wachiman/issues/314) speaks of an existing tree-sitter layer; there is none (open decision 1) | Check a capability claim against `src/` |

## Experiments in progress

### Impact lookups (gap 1, first experiment)

Built in the [impact lookups pull request](https://github.com/niway-dev/wachiman/pull/347), off by
default (`WACHIMAN_IMPACT_LOOKUPS=1`). Three text searches with ripgrep, no parser: users of a changed
definition; a changed type, the field that carries it and that field's readers; a new member of a
literal list and the files that name its siblings.

On the illustrative coupon change, where the evidence step returns nothing, the block names the three
files that needed the new value (`checkout-errors.ts:8`, `api-contract/src/index.ts:120` and `:189`)
and the readers of the field `couponRejection`. 4.7 KB, about 200 ms, no model.

Known noise: a type name also matches prose (`Coupon` matched "Coupon code" in a page).

Languages: tested on TypeScript, JavaScript and Go. Python and Rust have rules with no tests. Kotlin,
Swift and Java lack the second and third lookup. A per-language rule table with one test per language
is being built on the same branch; the block will say when a language has no rule.

**Result on the catalogue (no model, 2026-11-29): the block named the decisive site in 0 of 21
cases.** The cases are the public ones (t3code and agent-orchestrator) of the classes
fact-outside-hunks, sibling-inconsistency, part-whole-invariant and stale-or-cached-state. The engine's
own batching and `collectImpact` were run on each reviewed range; the decisive location was
identified by reading the code, and bug presence at each head was not re-confirmed.

| Verdict | Cases | What it means |
| --- | --- | --- |
| Inside the diff | 11 | The decisive code is in the change or in a file of the same part. No lookup of other files can help: the reviewer had it and did not see it |
| Not found | 9 | 6: an unchanged function, store or service that the changed code **uses**. 2: the same rule written on client and server, tied by a literal. 1: an event between two processes |
| Found, cut | 1 | The site was site 372 of 761 for a name used everywhere (`aoBridge`), behind a cap of 8 |
| Named | 0 | |

What this says:

- The lookup goes from a changed definition to its users. The real cases need the other direction:
  from the changed code to the **definition** of what it uses (6 of the 9). Today's evidence step
  lists other call sites of those names, never their definition or body.
- Half of the cases counted as "the reviewer did not look elsewhere" were in the diff. For these the
  remedy is not more files.
- Noise is high on large repositories: 420 of 625 listed sites were under names with 50 or more
  matches (`layer` 11,209, `New` 6,767, `settings` 5,174). Vendored directories came first because
  sites are in path order. A name that matches hundreds of lines needs to be dropped, not capped.

Decision: no paid runs for this lookup as it is. It stays off by default. The coupon example stays
valid for the list lookup, which no catalogue case exercised.

A different, unpublished build of the same idea (`feat/impact-evidence`) was later run with paid
runs, with no gain: see "Settled, do not rerun".

### Situations of the same shape, and which lookup covers them

| # | The change | What breaks, in a file the change does not touch | Covered |
| --- | --- | --- | --- |
| 1 | A new value in a list | Code that enumerates the old values | Yes, lookup 3 |
| 2 | A new field in a type | Code that builds, copies or resets the type | Partly: readers of a carrying field, not builders |
| 3 | A function returns something else | Its callers | Yes, lookup 1 |
| 4 | New state is written | Code that should delete it | No |
| 5 | One of two twin paths changes (create, update) | The twin | No. Proposed: files that changed together in git history |
| 6 | A new configuration key | The other environments | No |

### Batch size

The 1,000 changed lines per part (`WACHIMAN_BATCH_LINES`) has no study behind it. Cost is not the
limit: a 42,000-character diff is about 12,000 tokens, about $0.02 on Sonnet 5.5; a review costs
$0.35 to $0.66 because of the turn loop that re-reads its context. Halving the parts would mean more
calls, more related files split apart, and the $3 run budget reached sooner. Parts of 244 and 285
lines still found 15 and 26 symbols, over the cap of 12. Decision: not changed now; to be tested
alone, never together with another change.

### Compute levers on the released engine (2026-11-30)

Four arms on v1.22.2 with no code change, each changing only environment settings, on the seven
agent-orchestrator events used for the per-branch checks (21 verified reference defects, three runs
per arm, scored blind by a Sonnet worker together with the three v1.22.2 runs).

| Arm | Setting | Caught of 63 | Defects caught at least once | Cost per review (API price) |
| --- | --- | --- | --- | --- |
| Baseline | Sonnet 5.5, 1,000-line batches, effort high | 11 (17.5%) | 6 of 21 | $0.35 |
| Small batches | `WACHIMAN_BATCH_LINES=150` | 12, plus 2 partial (19.0%) | 6 of 21 | $0.61 |
| Opus | `WACHIMAN_MODEL=claude-opus-5-5` | 9 (14.3%) | 5 of 21 | $0.51 |
| Higher effort | `WACHIMAN_EFFORT=xhigh` | 11 (17.5%) | 4 of 21 | $0.65 |
| Opus and small batches | both | 11, plus 2 partial (17.5%) | 8 of 21 | $1.19 |

- **No arm moves the rate.** Spending two to three times more on the same procedure finds the same
  share. This also answers the batch-size question above: 150-line batches do not help.
- **12 of 21 defects were caught by none of the 12 runs of the first four arms.** The fifth arm
  caught three of those once each and one more partially, and lost others.
- The union of all 15 runs reaches 12 of 21. That is run-to-run spread, not a better reviewer.
- The 12 never-caught defects are mostly of two shapes: something happens between two steps of the
  changed code (a second caller, a late observation, the process stopping), or the outside thing is
  not as assumed (a transferred issue, a renamed branch with a leftover ref, two names that collide).
  Most have the decisive code inside the diff.
- A plain-reading probe outside the engine (one Sonnet worker per event, the diff and the repository,
  no engine prompt) caught 0 of 21. A second probe that required written hostile scenarios per changed
  function did not run: the model's safeguards stopped all seven workers. That hypothesis is untested.

Limits: three runs per arm; a model scorer that did not check findings against the code; the fifth
arm and the probe were scored in a separate blind package from the first four.

### What the findings of those arms are (2026-11-30)

The catch rate above counts only CodeRabbit's reference defects. All 426 findings of the five arms
were then labelled by Sonnet workers reading the changed code, shuffled and without the arm name,
from the point of view of the engineer who has to act on them.

| Arm | Findings | Fix before merging | True, minor behaviour | Only docs or tests | Cannot tell |
| --- | --- | --- | --- | --- | --- |
| Baseline | 66 | 3 | 35 | 23 | 5 |
| Small batches | 98 | 2 | 50 | 40 | 6 |
| Opus | 61 | 0 | 36 | 16 | 9 |
| Higher effort | 89 | 4 | 41 | 32 | 12 |
| Opus and small batches | 112 | 1 | 45 | 56 | 10 |

- **The reviewer is rarely wrong and rarely important.** 10 of 426 findings (2%) are worth blocking
  a merge; 207 are true but small, 167 are about comments, documentation or tests.
- The 10 are three issues on two events, repeated across runs.
- Extra compute buys mostly documentation and test findings: 23 at baseline, 56 with Opus and small
  batches.
- No finding was labelled false on the first reading, which is not credible alone. A second,
  adversarial reading of 24 random findings labelled true confirmed 22, found 1 overstated and 1
  false. 26 findings were labelled twice by different workers by accident; the labels agreed on all.

Limits: model labellers, one reading each; "fix before merging" is a judgement, not a reproduction.
Whether CodeRabbit also reported the 10 was not checked.

### Names of the arms (2026-11-30)

**Superseded on 2026-12-02.** Police names replace these code names everywhere: patrol (Kite),
detective (Kurapika), squad (Morel), K9 unit (lens or hunter). See the
[review modes spec](../specs/2026-12-02-review-modes-design.md#the-names). The table below is kept
so older entries can be read.

The owner named the methods after Hunter x Hunter characters, from a lone hunter to a legion, so
they can be told apart in conversation. They are internal code names, never product names. Model and
effort keep their real names (for example "Kurapika, Sonnet 5.5 high"), because the engine is meant
to run on many models.

| Name | Former names | What it is | Status |
| --- | --- | --- | --- |
| Kite | Ronda, released engine v1.22.2 | One agentic call per batch of about 1,000 lines | In use; the baseline |
| Kite, 150-line batches | `WACHIMAN_BATCH_LINES=150` | Smaller batches | Rejected |
| Kite, Opus 5.5 | Opus arm | Stronger model | Rejected |
| Kite, xhigh | xhigh arm | More reasoning effort | Rejected |
| Kite with impact lookups | impact lookups, evidence ranking, contracts as findings | More repository text by name | Rejected |
| Kite, GPT-6.1 Sol | `exp/codex-local` | Another provider as the engine | Unfinished (usage limit) |
| Kurapika | Sabueso, lens v1, `exp/lens-hunters` | Kite plus three narrow hunter calls per batch (`between`, `outside`, `twice`). Written after reading the 21 target defects only, so blind on the held-out set | Works; candidate for an opt-in deep mode |
| Kurapika 5 | Sabueso v2, lens v2, `exp/lens-hunters-v2` | Five hunters | Rejected |
| Kurapika, one chain | Sabueso único, combined lens, `exp/lens-combo` | The three hunters in one call | Rejected |
| Kurapika, Haiku | Cachorro, `exp/lens-cheap` | Hunters on Haiku 5.5 | Rejected |
| Kurapika, medium | `exp/lens-cheap` | Hunters at effort medium | Rejected |
| Knov | Rastreador, state pass, `exp/state-pass` | Inventory of shared state, then one investigation per group | Rejected |
| Morel | (built separately) | A multi-stage pipeline of many narrow hunters per 200-line unit, a challenge and a verifier | Works, but about $11 per pull request with Opus hunters, and not blind on the held-out set |
| Light Morel | (built separately) | Morel with every call on Sonnet 5.5 | Not run; the next test |

What the comparison with Morel showed (one run, different judges, so a signal):

- On the 21 target defects, Kurapika and Morel each caught 12 (Morel counting only groups with a
  Sonnet hunter), but only 7 are the same. Kurapika catches the "outside value" and "one rule twice"
  shapes; Morel catches state and race defects (all three of 9076, 9086 C1 and C2). Together, 17.
- In Morel, 25 of the 32 caught defects had a Sonnet hunter in the group; Opus was 74% of the cost and
  alone added 7. More budget is not what buys the catches; separate narrow questions are.
- Recall is lost while hunting, not while verifying; reporting everything and verifying afterwards
  raised the catches. A merge that groups too eagerly loses catches.
- A hunter that must write one coverage row per changed function before reporting nothing is the
  direct answer to the 9076-r3 failure (the right lines read, the case closed anyway).

**Correction (2026-11-30).** An earlier note said none of CodeRabbit's important defects were in
tests. One is: 9036-r1-i05 (should-fix), a test that asserts a property is absent while the code sets
it to `undefined`, so the normal tests fail. A test that asserts the wrong thing belongs with the
runtime defects.

**Spend on the important first (idea, not measured).** Run the runtime hunters first, then the normal
call limited to what they do not cover (contracts, tests that assert the wrong thing), and leave
documentation, naming and style for last, only if budget remains. What it costs: minor findings are
dropped when the budget runs out, by design. What it must not cost: tests stay readable as evidence
for every hunter, and a wrong assertion counts as important.

### Fair test on four fresh pull requests (2026-12-02)

Four merged agent-orchestrator pull requests that no prompt author had read (9194, 9298, 9309,
9265, first review each), nine CodeRabbit defects. GPT-6.2 Sol (medium) rated each defect at the
head: 2 blocker, 6 should-fix, 1 unclear (9298-r1-i01, left out). The prompt authors never read the
defect text. One run per arm, both on Sonnet 5.5; a Sonnet scorer judged both runs blind (anonymous
run labels, key kept apart).

| Arm | Important caught (of 8) | Partial | Findings | Cost (4 PRs) | Per PR |
| --- | --- | --- | --- | --- | --- |
| Kite (released engine) | 2 | 1 | 9 | $1.47 | $0.37 |
| Kurapika (`WACHIMAN_LENSES=all`) | 5 | 1 | 27 | $5.78 | $1.45 |

- Kurapika caught everything Kite caught, plus both defects of 9265 (one blocker) and 9309-r1-i02.
- The three extra catches cost $4.31, about $1.44 each, close to the $1.38 measured on held-out.
- Neither arm caught the two defects of 9194 (Go, 1,002 added lines).
- Limits: one run per arm, eight defects. Precision is not measured: Kurapika reported three times
  as many findings, and how many of the extra ones are noise is unknown.
- Kite also completed two of these events on GPT-6.2 Sol (medium) through `WACHIMAN_EXP_LOCAL_CODEX`
  before the Codex quota ran out; that arm is not scored.

**Precision (2026-12-02).** A Sonnet judge, blind to the arm, traced all 36 findings at the head:

| Arm | Real, important | Real, minor | False | Unclear |
| --- | --- | --- | --- | --- |
| Kite | 2 | 7 | 0 | 0 |
| Kurapika, normal call | 3 | 6 | 1 | 0 |
| Kurapika, lens calls | 4 | 11 | 0 | 2 |

Noise is low: one false finding out of 27. The cost of Kurapika is volume, not noise: the lens
calls return 11 minor findings for 4 important ones, which is what the important-first idea above
should trim.

**Why 9194 was missed by both arms.** Both defects are the same shape: the new journal deletes its
row before proving that what the row protects is safe (i01: a crash while a chat is `starting`
makes the recovery condition true and the row is deleted; i02: the retry path deletes the row even
when the agent never came up, while a sibling function in the same file checks
`HasLiveChatController` first). Both reviewers had the files in their first batch and finished
without budget or turn exhaustion; they reasoned about rows left behind forever and the retry
budget, never about a row deleted too early. One needed file (`StartChat`) is outside the diff. The
question that would find both: "before each delete or completion, is it proven that the protected
thing is safe, the same way on every path?" A candidate fourth lens, to be tested only on pull
requests other than 9194, so as not to fit the answer.

**Pullfrog on the same four (2026-12-02).** The same four diffs were replayed as pull requests in a
private repository (each diff checked byte-identical) and reviewed by Pullfrog v0.1.161 with its
default settings, which resolved to Opus 5.5. Cost is the figure Pullfrog prints in each run's log.
The same Sonnet scorer judged it.

| Arm | Model | Important caught (of 8) | Partial | Cost (4 PRs) | 9194 | 9298 | 9309 | 9265 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Kite | Sonnet 5.5 | 2 | 1 | $1.47 | $0.66 | $0.34 | $0.29 | $0.18 |
| Kurapika | Sonnet 5.5 | 5 | 1 | $5.78 | $2.64 | $0.96 | $1.30 | $0.88 |
| Pullfrog | Opus 5.5 | 2 | 2 | $6.25 | $3.62 | $0.91 | $1.16 | $0.57 |

Wall-clock time per pull request (9194, 9298, 9309, 9265): Kite 165, 87, 97, 53 s; Kurapika 177, 73,
175, 75 s; Pullfrog 13 min 27 s, 4 min 35 s, 4 min 32 s, 2 min 30 s (GitHub Actions run time,
including the runner's setup). Pullfrog is slower because one Opus agent does the whole review in
sequence, turn after turn (64 turns on 9194), on a fresh Actions runner; Wachiman splits the diff
into batches and runs the batch and lens calls in parallel.

Every Pullfrog run is shown on the default branch in the Actions list because the app dispatches its
workflow from there; the run title ("Review #N") is the pull request number. Three extra runs titled
"Run task" were Pullfrog's onboarding demo ("give me a quick tour of this repository"), fired from
its console during setup ($0.69 together); they are not counted.

CodeRabbit was not paid for: its price is per seat, not per review, so it gives no per-review cost to
compare, and its findings are already the reference set.

Pullfrog reported 11 issues: 3 real and important, 6 real and minor, none false, 2 unclear. It also
missed both 9194 defects, and spent most there (64 turns). Kurapika caught more for less on this
sample. Limits as above: one run each, eight defects, and the arms differ in model.

Data: `/tmp/fresh4` (events, defects, severity), `/tmp/pr-checks/f4kite-r1`, `f4kura-r1`,
`/tmp/f4score` (packages, verdicts) and the key kept apart; to be copied to the benchmarks repository.

### Priority order in patrol's call (2026-12-02)

The cheapest form of "spend on the important first" above: no extra call, only a paragraph in
patrol's batch prompt telling it to review runtime defects first and docs and style last. Three runs
per arm on the four fresh pull requests: 8 of 24 important defects caught against patrol's 7 of 24,
within spread; minor findings up from 20 to 30; cost and time not measurably different. Not worth
shipping. Method, per-defect table and a two-judge read of the prompt's redundancy:
[a priority order in patrol's prompt](2026-12-02-priority-order-in-patrol.md) (niway-dev/wachiman#356).

### Release plan (owner, 2026-12-02)

- **v1.23.0 (released 2026-12-03):** review modes only (`mode: detective`, `/wachiman detective`),
  as in the [review modes spec](../specs/2026-12-02-review-modes-design.md). Patrol unchanged.
- **The release after:** whatever the experiments prove, measured on the same events against
  patrol and detective: patrol split into two calls, and the `settle` K9 unit. The priority order
  in patrol's prompt was measured and rejected (see the table above). An idea that adds calls
  without enough gain is dropped and recorded here as rejected.

### Per-site sweep on sibling-path misses (2026-12-04, offline)

**Question.** If a rule implied by the defect is checked at every place it applies, one model call
per place with a verdict required, does the call flag the place the normal review missed?

**Set.** The per-row gap labels behind "sibling path (14)" were never saved, so the set was rebuilt
from the [miss catalogue](https://github.com/niway-dev/wachiman-benchmarks/pull/55) with one
criterion: the fix makes one path do what a sibling path already does. 14 rows met it; 9148-r1-i04
was dropped because it belongs to the held-out set. 13 remain, all from public repositories:
kaipu-record (465-E3, 467-E1, catalogue 80, 86, 122), t3code escaped (19355, 27951, 29909, 16926),
t3code replay (30579-T1, 24079-T2) and agent-orchestrator (ao-9055-C2, ao-8714-C4). The source
calls 29909 and 16926 closer to a feature gap. The control is the existing record in that catalogue:
every row is a defect the normal review missed or caught unreliably. No review was rerun.

**Method.** For each miss a worker (Sonnet) read the fix, wrote the rule in one sentence without
naming the buggy place (for example "every drag handler that starts a native file drag of an
exported copy must also call `markCopySeen`"), and wrote one text search over the pre-fix tree that
lists the buggy place and its siblings. Each hit became a site: its enclosing function. One
`claude -p` call per site on Sonnet 5.5, with no tools and a minimal system prompt, got the rule,
the file path and the numbered function, and had to answer `holds`, `violated` or `cannot_tell`
with a line. 101 sites, 3 to 13 per miss; no sampling.

**Result.**

| | Count |
| --- | --- |
| Misses whose decisive site got "violated" with the right reason | **11 of 13** |
| Missed | 80 (the abandon path delegates to helpers the call could not see: `cannot_tell`); ao-9055-C2 (the enabled `disabled` prop sits outside the handler: `cannot_tell`) |
| "violated" on the 88 other sites | 18: 2 confirmed real (19355: the same fix also changed `writeReleasedSessionEvents` and the release-records path), 16 not confirmed by any fix |
| "cannot_tell" on all sites | 31 |
| Cost and time | $1.05 at API prices for 101 calls (about one cent each), 68 s wall at six in parallel |

The 16 unconfirmed flags cluster where the rule was wider than the fix: five ProjectionStore
queries flagged for not checking a parent thread (the fix changed one predicate), three
explicit-intent paths that are failing by design (16926), a GIF drag flagged for `markCopySeen`.
That is about 1.5 unconfirmed flags per catch.

**What it does not show.** The rule was written by someone who had read the fix, so it carries the
answer. 11 of 13 is the ceiling of the sweep given a right rule, not a recall figure. The second
half, a model writing the rule from the pull request's diff alone, decides whether this works, and
it is untested. Two misses needed code outside the enclosing function; a site unit of "the
function" loses those. No run checked that the call stays quiet on the fixed tree.

**Step 2: the model writes the rules (2026-12-05).** For each pull request that introduced a miss
(11 distinct diffs; catalogue rows 80, 86 and 122 share one), one Sonnet 5.5 call with read-only
tools inside the head tree got the diff, never the fix, and was told to find the siblings of each
changed place and write at most three rules of the form "every X must Y", each with a `git grep`
pattern. Every hit became its enclosing function (found by a TypeScript parser, not by hand), at
most 15 per rule, and the same per-site call judged it. 33 rules, 350 sites.

| | Hand rule (step 1) | Model rule (step 2) |
| --- | --- | --- |
| Decisive site flagged with the right reason | 11 of 13 | **2 of 13** (122: control bar shown after the take stopped; 27951: parent's archived state not checked) |
| Decisive site enumerated by some rule | 13 of 13 | 10 of 13 (not 86, ao-8714-C4, 19355) |
| Other "violated" | 18 on 88 sites | 34 on about 340, plus 2 at decisive sites for the wrong reason (80, 467-E1) |
| Cost | $1.05 | $5.54 ($1.40 writing rules, $4.14 judging) |

The rules the model wrote were about what each pull request was mostly about: translation keys,
route helpers, argument validation, a destination enum. None named `markCopySeen` (465-E3), a
Library refresh (467-E1), focus return (ao-8714-C4), `reviewThreads` (30579-T1) or
`cancelPublishRetry` (24079-T2). For 16926 the model wrote the intended behavior as the rule ("a
stopped-run rewrite must be limited to the auto intent"), so the sweep confirmed the defect as
correct. Three rules per pull request is a tight cap, and the 300 KB pull request behind rows 80,
86 and 122 was given whole; neither changes the main reading.

**Reading.** The per-site call is not the bottleneck: given the right rule it flags the right line.
Writing the rule is, and a model reading the diff writes the rules a reviewer would already check.
Not worth building into the engine in this form. A cheaper variant that skips the model for the
rule is still untested: for a new handler, list the calls its siblings all make that it does not
(the ast-grep row above found 465-E3 that way). Scripts, case files and results are on the local
branch `exp/per-site-sweep`, not pushed.

### Architect with narrow specialists (2026-12-05)

Question: does a lead call that reads the first reviewer's output, rates danger 0 to 3 and sends up to 3 narrow specialist calls (one falsifiable question each, only at danger 2 or more, cap enforced in code) catch escaped bugs the first reviewer missed? Offline, Sonnet 5.5 high, no `Bash`, same 13 t3code cases and first-reviewer runs as the judge experiment, two repetitions.
- Hits: 3 of 13 per repetition lenient, 2 strict. The first reviewer caught only #21046 and the architect never hit it, so all hits are new: first reviewer plus architect 4 of 13 lenient, 3 strict. Hunter was 2 of 13, best judge 3 of 13.
- Alarms: 5 and 8 (4 and 7 minor, 1 likely-real, 1 unclear), none likely-wrong.
- Cost and time: $0.79 per review ($20.48 for 26), about 2.8 times the first reviewer when run after it (about $1.24 and 254 s against $0.45 and 138 s); about $3.40 per extra golden lenient. Workers run in parallel, 116 s per review on its own.
- Caveat: the architect rated danger 2 or more on all 26 reviews, so it always escalated. Nothing here shows it stays quiet on a clean change. One scorer, code read not run, no clean control.
- Data and write-up: [benchmarks PR](https://github.com/niway-dev/wachiman-benchmarks/pull/72).

### Next experiment: patrol split into two calls (proposed by the owner 2026-12-02, not run)

Patrol's single call answers every question at once and spends most of its output on minor
findings. Split the same work in two calls per batch, at about twice patrol's cost: one for
runtime defects only, one for contracts, tests that assert the wrong thing, documentation and
style. Unlike the rejected combined lens (patrol's call kept everything and one extra call took
the three K9 shapes: one more defect per review), here no call carries both kinds of question.
Risk: the runtime call is still asked many shapes at once and may behave like the combined lens.
The priority-order result (ordering the work inside one call changed nothing) says the split must
change what each call is asked, not only its order. Run it in its own thread, on the same four
events and the same blind scorer; report it as "split patrol caught X of 8, patrol 2, detective 5",
with cost.

### The gap, stated once (2026-11-30, read this first)

The gap is real and large. Every one of CodeRabbit's 41 reference defects on the two sets was read
against the code by an independent reviewer (GPT-6.1 Sol, high effort): none is false.

| Set | Merge-blocking | Fix soon | Minor | Not real |
| --- | --- | --- | --- | --- |
| Target (21) | 9 | 8 | 4 | 0 |
| Held-out (20) | 1 | 14 | 5 | 0 |

The released engine missed, in all three of its runs, **6 merge-blocking and 15 fix-soon defects**
that CodeRabbit raised. On the held-out set the released engine raises about one merge-worthy
finding per run; CodeRabbit raised fifteen. The goal of this research is to close that gap, measured
as these defects caught on unseen changes, not as a count of findings. Labels:
`wachiman-benchmarks` `agent-orchestrator/replays/judging-2026-11-30-lenses/coderabbit-severity.tsv`.

**Measured against the important defects (correction, 2026-11-30).** The fixer-view audit labelled
our own findings, and called most lens findings minor. Counted instead as CodeRabbit's 15 important
held-out defects (merge-blocking or fix soon) that a run caught:

| Run | Important held-out defects caught (of 15) |
| --- | --- |
| Released engine r1, r2, r3 | 3, 4, 4 (union of the three: 5) |
| Lens v1, one run | 7 |
| Lens v2, one run | 7 (union with v1: 11) |

So the lens calls roughly double the important catches on unseen changes, at 3 to 4 times the cost.
The two audits disagree on how serious the same defect is; this table uses the reference-side labels.
Repeat runs of both lens versions on the held-out set are in progress, to check this is stable.
The lens entry under "Settled, do not rerun" is withdrawn until they finish.

**Repeat runs (2026-11-30).** Two runs of each lens version on the held-out set, rescored blind
together with the three baseline runs (Sonnet scorer, `BRIEF.md` rule), counted as CodeRabbit's 15
important held-out defects caught:

| Arm | Run 1 | Run 2 | Run 3 | Cost per review |
| --- | --- | --- | --- | --- |
| Released engine | 4 | 6 | 4 | $0.30 |
| Lens v1 (3 lenses) | 8 | 7 | | $0.85 |
| Lens v2 (5 lenses) | 7 | 7 | | $1.19 |

Unions: three baseline runs 6, two v1 runs 10, two v2 runs 9, all four lens runs 11. The lift is
stable across repeats: about 7.5 against 4.7 important defects per review, at 2.8 times the cost for
v1. v2 costs more for no gain over v1. Defects only lens runs caught: 8764-r1-i03, 8764-r1-i07,
9148-r1-i03, 9148-r1-i04, 9036-r1-i05. Next: the three v1 lenses as one combined call, to cut cost.

**One combined lens call (2026-11-30, rejected).** Branch `exp/lens-combo` puts the three v1 lens
tasks in one extra call (`WACHIMAN_LENSES=combo`), checked one after the other. Two held-out runs,
rescored blind together with three baseline runs and two v1 runs (Sonnet scorer, `BRIEF.md` rule):

| Arm | Important held-out defects caught (of 15), per run | Union | Cost per review |
| --- | --- | --- | --- |
| Released engine | 4, 4, 4 | 6 | $0.30 |
| Combined lens, one extra call | 5, 5 | 7 | $0.53 |
| Lens v1, three extra calls | 7, 8 | 10 | $0.85 |

One call asked for three shapes behaves like the normal call asked for many: it keeps one more
defect per review, not three. The extra important defect per added dollar is about 4 for the
combined call and 6 for v1. Separate calls are what buy the lift; v1 stays the arm to beat. This
rescoring gave the baseline 4, 4, 4 where the earlier one gave 4, 6, 4, and v1 7, 8 against 8, 7:
the scorer's spread is about one defect per run.

Which call caught each important defect in the two v1 runs: the lens calls 2 and 3, the normal call
5 and 5 (it caught 4 in each baseline run). So the lenses add about 2.5 important defects per
review; `outside` caught 2, `between` 2, `twice` 1. Every lens carries part of the lift.

**Cheaper lens calls (2026-11-30, branch `exp/lens-cheap`).** The three v1 lenses as separate calls,
with their model or effort set apart from the normal call (`WACHIMAN_LENS_MODEL`,
`WACHIMAN_LENS_EFFORT`). One held-out run each, rescored blind with the baseline and v1 runs:

| Arm | Important held-out defects caught (of 15) | Of those, by a lens | Lens findings | Cost per review |
| --- | --- | --- | --- | --- |
| Released engine | 4, 4, 4 | | | $0.30 |
| Lenses at effort medium | 4 | 0 | 5 | $0.63 |
| Lenses on Haiku 5.5 | 6 | 2 | 23 | $0.41 |
| Lenses v1 (Sonnet, high) | 7, 8 | 2, 3 | 13, 12 | $0.85 |

At effort medium the lenses close in two to four turns and find almost nothing: rejected. On Haiku
the lenses read longer (17 to 26 turns), cost about $0.03 to $0.12 each, and caught two important
defects for $0.11 per review; they also raise twice as many findings as v1, so their precision has
to be checked before this counts as a win.

Second Haiku run, rescored blind together with the first, the baseline and v1: 6 and 6 important
defects ($0.41 and $0.45 per review), 2 by a lens in each, from 23 and 22 lens findings. But the
union of the two Haiku runs is 7 against 6 for the baseline and 10 for v1: the Haiku lenses mostly
find what the normal call already finds in some runs (8764-r1-i09 twice, which two baseline runs
caught), while the Sonnet lenses find defects no baseline run caught (8764-r1-i07, 8832 cap,
9148-r1-i03, 9148-r1-i04). Haiku lenses buy steadiness, not new defects; v1 stays the arm to beat.

### Settled, do not rerun

Every lever tried against CodeRabbit's defects on agent-orchestrator, and what it gave. Do not spend
tokens on one of these again unless the engine's procedure changes. "Important" means a defect
CodeRabbit raised that an independent read rated merge-blocking or fix-soon; held-out has 15.

| Lever (branch or setting) | Result | Cost against the released engine | Verdict |
| --- | --- | --- | --- |
| Smaller batches (`WACHIMAN_BATCH_LINES=150`) | Same catch rate | 1.7 times | No |
| Opus 5.5 instead of Sonnet 5.5 | Same catch rate or lower | Higher | No |
| Reasoning effort xhigh | Same catch rate | Higher | No |
| Opus and xhigh together | Same catch rate | 3.4 times | No |
| Impact lookups, evidence ranking, contracts as findings (more repository text by name) | No gain beyond run-to-run spread | Higher | No |
| State pass (`exp/state-pass`): inventory of shared state, one investigation per group | Missed both kill-test defects; the inventory named the right state and the investigation still closed in four turns | 1.5 to 5.8 times | No |
| Lens v2 (`exp/lens-hunters-v2`): five lenses | 7, 7 important held-out; no better than v1 | 4 times | No |
| Three v1 lenses merged into one call (`exp/lens-combo`) | 5, 5 important held-out | 1.8 times | No |
| v1 lenses at effort medium (`exp/lens-cheap`) | 4 important held-out; lenses close in 2 to 4 turns | 2.1 times | No |
| v1 lenses on Haiku 5.5 (`exp/lens-cheap`) | 6, 6 per run, but union 7 against 6 for the baseline: re-finds what the normal call finds | 1.4 times | No |
| GPT-6.1 Sol as the whole engine (`exp/codex-local`) | 4 of 14 reviews finished before the account's usage limit; missed the 8714 redirect blocker | About 3 times | Unfinished |
| Consumers of changed names in the prompt, scoped by imports, plus sibling places (local branch `feat/impact-evidence`, never published) | No measurable gain at two runs per arm: with the block 5 of 26, without it 7 of 26 (13 targets outside the hunks on nine events, blind judges). The "No" rests on the block holding the decisive fact in 0 of 4 checked cases ([data](https://github.com/niway-dev/wachiman-benchmarks/pull/58)) | 0.93 times the same engine without the block (fewer turns per run; within spread) | No |
| Priority order in patrol's prompt ([note](2026-12-02-priority-order-in-patrol.md)): runtime first, then contracts and tests, docs and style last | 8 of 24 against 7 of 24 on the four fresh pull requests, three runs per arm, within spread; important findings 8 and 8, minor findings 30 against 20 | Cost and time within spread | No: how the prompt orders the work does not detectably change what the call finds |
| Lens v1 (`exp/lens-hunters`): three Sonnet lenses | 7, 8 important held-out against 4, 6, 4; union 10 against 6 | 2.8 times | **The one that works** |

### What lens v1 would cost on real pull requests (2026-11-30, estimate)

The lens calls run once per batch, beside the normal call, so their cost grows with the number of
batches, not with the number of pull requests. Measured: three lens calls cost $0.49 to $0.61 per
batch (mean about $0.53) on the agent-orchestrator runs.

On the held-out set (7 reviews): $2.10 for 4.7 important defects without lenses, $5.95 for 7.5 with
them. Each extra important defect costs about $1.38.

Applied to kaipu-record, where the engine ran on every pull request (`wachiman-benchmarks`
`dataset/reviews.csv`, 2026-10-20 to 2026-11-02, mixed engine versions and models, so a rough
figure):

| | Without lenses (recorded) | With lens v1 (estimate) |
| --- | --- | --- |
| 130 costed reviews on 112 pull requests, 237 batches | $46.43 | about $172 (3.7 times) |
| Typical pull request: 1 review, 1 batch | $0.21 median | about $0.74 |
| Largest by lines (+9155 −634, 11 batches, 1 review) | $1.13 | about $7 |
| Most re-reviewed (5 reviews, 11 batches in total) | $3.49 | about $9.30 |

Would the lenses find something new there? Not measured. Of the 18 kaipu-record bugs a reviewer ran
on and missed (`kaipu-record-bug-catalogue.md`, `dataset/known-bugs.csv`), 9 have the `between`
shape (an async result, a crash or a cancel between two steps), 2 the `outside` shape, 3 or 4 the
`twice` shape and 3 none. A matching shape is not a catch; a replay of those pull requests with
`WACHIMAN_LENSES=all` is the test.

Ideas to cut the cost, not measured: lenses on the first review of a pull request only, not on
re-reviews; lenses only on batches with runtime code, not documentation or tests.

### Lens calls: one extra call per defect shape (2026-11-30)

The first lever that moved the figure. Branch `exp/lens-hunters` (not pushed) adds `src/lenses.ts`
and, in `reviewBatch`, starts one more model call per lens beside the normal batch call, over the
same diff and repository. Opt-in through `WACHIMAN_LENSES` (`all` or a comma list of ids). A lens
asks for one shape of runtime defect only; its prompt forbids documentation, naming, style and test
findings, and asks for contracts and thread replies as empty lists. Its findings are checked like
the batch's, kept only on the batch's files, prefixed `[lens <id>]` and appended.

The v1 lenses, written after reading the defects of the seven target changes:

| Lens | What it asks the model to do |
| --- | --- |
| `between` | Every two steps where the second relies on the first: a second caller, an outside change, a crash between two saved writes, a late result |
| `outside` | Every outside value that is valid but not what the code assumes: moved or renamed resource, stale local copy, two sources with one derived key, one item in two roots, one bad field dropping all |
| `twice` | One rule enforced in two places computed with numbers; a missing dependency giving a silent empty state; focus after a dialog closes |

Results, blind-scored with the same brief as the arms above:

| Set | Engine v1.22.2 | With v1 lenses (one run) | Cost per review |
| --- | --- | --- | --- |
| The seven target changes, 21 defects | 11/63 over three runs (17.5%) | 12/21 (57%) | $0.35 → $0.93 |
| Seven held-out changes whose defects were not read before writing the lenses, 20 defects | 5/20 in each of three runs (25%) | 9/20 (45%), plus 2 partial | $0.30 → $0.85 |

On the target set, six of the twelve defects that no earlier run caught were caught, five of them
by a lens. On the held-out set, three defects that no baseline run caught were caught: a project's
own skills stored as the agent-wide list (`outside`), scratch workspaces kept at the old 5000-file
cap while git workspaces got 20000 (`twice`), and a menu that turns silently empty when the path
fetch fails (`twice`, partial). The lens findings are few (about three per change) and mostly of the
kind a fixer would act on.

Caveats: one lens run per set, against three baseline runs; the target-set figure is inflated by
writing the lenses from those defects, which is why the held-out set is the figure to quote. The
`between` lens was shallow (3 to 12 turns), which led to v2: `between` split into `stop` (process
stops between two saved steps), `race` (another actor between a check and its use) and `late` (a
result arrives late or out of order), and every lens told to go through each changed function.

**v2 results** (branch `exp/lens-hunters-v2`, five lenses: `stop`, `race`, `late`, `outside`,
`twice`). Both sets rescored blind together with the baseline runs, so the baseline figures below are
from that rescoring:

| Set | v1.22.2, per run | v1 lenses | v2 lenses | Cost per review (base, v1, v2) |
| --- | --- | --- | --- | --- |
| Target, 21 defects | 3.7 on average | 12 | 15 (13 by a lens) | $0.35, $0.93, $1.33 |
| Held-out, 20 defects | 5, 6, 6 | 9 | 10 | $0.30, $0.85, $1.19 |

On the target set, v2 caught both crash-between-saves defects (`stop`), the excused outside reboot
(`race`), the stale boot ID arriving late (`late`) and the plugin deduplication on the derived name
(`outside`); none had been caught by any earlier run. On the held-out set v2 is no better than v1
beyond noise, and the two lens runs catch different defects: their union is 14/20 against 8/20 for
the union of the three baseline runs. v2 also missed two defects every baseline run caught, so the
lens calls add to the normal call's results but do not make them steadier.

What to take from it: the lift comes from asking for one defect shape per call, not from the exact
lens wording; v1 gives most of it at lower cost; runs differ, so two cheap lens passes may beat one
richer one.

### The four changes from the spec, and how each is checked

The owner's rule (2026-11-29): no change merges on "checks are green". Each one gets reviews run
from its own commit on the events it targets, three runs, compared with the three v1.22.2 runs that
exist, and the result is written in its pull request.

| Change | State | Offline evidence | Check from its commit |
| --- | --- | --- | --- |
| [Closed contracts that name a loss become a question](https://github.com/niway-dev/wachiman/pull/345) | Open | 4 of 67 contracts flagged, the 3 targets among them | **No gain beyond noise.** 3 events, 39 defect × run slots: v1.22.2 caught 7, the branch 8 and 1 partial. A contract became a question in 2 of 9 runs, never a normal finding |
| [Evidence ranking, repository helpers before library calls](https://github.com/niway-dev/wachiman/pull/342) | Open | On the demo shop with ripgrep: 36 names planned instead of 12, 5 left unsearched instead of 29, `getTime` and `randomUUID` gone; `priceCart` still not shown, the 6 KB slice is the limit | **No gain beyond noise.** 4 events, 45 slots: 7 caught on both. One defect up (1/3 to 3/3), two down |
| [The two-calls question on Go](https://github.com/niway-dev/wachiman/pull/344) | Open | The question fires on 4 Go events where it did not | **One defect gained, total inside the noise.** 4 events, 33 slots: v1.22.2 caught 5, the branch 7 and 1 partial. The check-then-act race of 8720 went from 0/3 to 3/3; the other six concurrency defects stayed at 0/3 |
| [Four diff-shape questions](https://github.com/niway-dev/wachiman/pull/343) | Closed by the owner | Triggers fire; three earlier experiments showed questions do not move gaps 1 and 2 | None |
| [Impact lookups](https://github.com/niway-dev/wachiman/pull/347) | Draft, off by default | 0 of 21 decisive sites named on the catalogue | None: cancelled after the offline result |

Method of the checks: reviews from the branch's commit, three runs per event, scored blind by a model
on anonymised packages against the verified reference defects, compared with the three v1.22.2 runs
of the same events. Caught per run was 2, 2, 3 for v1.22.2, 3, 2, 3 for the contracts branch and
2, 2, 3 for the ranking branch. With three runs, one defect of difference is not a signal. The one
exception is a defect that goes from 0 of 3 to 3 of 3, which happened once, on the Go concurrency
question.

What the two results have in common: the mechanism does what it was built to do offline (the
contract is flagged, the helper reaches the prompt), and the model still does not file the defect.
Ten of the 15 reference defects on these events were missed in every run of every arm.

## What this means for the spec

The spec studies the 47 defects only CodeRabbit raised on agent-orchestrator, and builds four
units: evidence ranking for Go, the two-calls question on Go, contract lapses as findings, and
four diff-shape questions. Against this diagnosis:

- **Evidence ranking for Go** is the same direction as item 0. The measurement says it should not
  be Go-only, and that ranking alone leaves the 2-sites-per-symbol and 6 KB cuts in place.
- **The question units** (two-calls on Go, four diff-shape questions) add prompt questions. The
  three experiments above did not move gaps 1 and 2 with questions; the spec's own scoring on the
  held-out 10 is the test, and this document does not prejudge it.
- **Contract lapses as findings** targets gap 2. An earlier check here found that a rule on *open*
  contracts would have surfaced 0 of 3 noted-not-reported defects, because the model had marked
  them closed. The spec's unit reads closed contracts that name a loss, which is the right target.
- The reference map, execution and invariants are not in the spec's units. They are listed there
  as open questions for the owner.

## Open decisions

| # | Decision | Owner | Default if not answered |
| --- | --- | --- | --- |
| 1 | Vendored tree-sitter, TypeScript and TSX first | Cristian, by name | Not built; item 0 goes first |
| 2 | Where the reviewer may execute code | Cristian | Local mode only |
| 3 | Which gap is the first experiment | Cristian | Item 0, the evidence pack |

- An opt-in deep review mode (owner's proposal, 2026-11-30). Lens v1 as an extra mode the user turns on for a risky pull request, with the message that it is experimental and costs more. Estimated on kaipu-record: about $0.74 for a typical pull request against $0.21 today, about $7 for an 11-batch pull request against $1.13. Not the default: 3.7 times the spend for about 60% more important defects per review. Open: where the switch lives (a label, a command, a CLI flag) and whether the engine itself suggests it on a large or risky change.
- Kaipu replay of the missed bugs (pending, needs tokens). Run lens v1 (`WACHIMAN_LENSES=all`, branch `exp/lens-hunters`) on the pull requests that introduced the 18 kaipu-record bugs a reviewer ran on and missed (`kaipu-record-bug-catalogue.md`, `dataset/known-bugs.csv` in wachiman-benchmarks), with the released engine alongside. Estimated cost about $35. This is the test of whether the lenses find something new on a second repository; 15 of the 18 have a lens shape, which predicts nothing on its own.
- Contrast the scoring (pending, needs GPT access). Every lens figure was scored by one Sonnet scorer; have GPT-6.1 Sol re-score hold3 to hold6 blind and report disagreements before the deep mode is built.

## Log

- **2026-11-29.** Document created from the conversation's diagnosis. Added the evidence-pack
  measurement on wachiman-demo-shop and the recount of the "23 of 24" figure. No experiment run yet.
- **2026-11-29.** Added the illustrative coupon-reason change: the evidence step returns nothing for
  it, because changed definitions are never looked up.
- **2026-11-29.** Saved the proposed prompt block, the one-hop and two-hop lookups, and how a pull
  request is split into parts with what each part carries.
- **2026-11-29.** Impact lookups implemented (draft pull request 347, off by default). Recorded the
  six situations, the batch-size answer, and the owner's rule that each change is checked by reviews
  from its own commit. The four diff-shape questions were discarded and their pull request closed.
- **2026-11-29.** Catalogue check of the impact lookups: 0 of 21 decisive sites named; 11 were inside
  the diff, 6 needed the definition of something the change uses. Paid runs for it cancelled.
- **2026-11-30.** Checks from their own commits: the contracts change and the evidence-ranking change
  show no gain beyond run-to-run noise on their target events. Results written on both pull requests.
- **2026-11-30.** Check of the Go concurrency question from its commit: one race caught 3 of 3 where
  v1.22.2 caught 0 of 3; six other concurrency defects unchanged. Written on its pull request.
- 2026-11-30: four compute arms on v1.22.2 (small batches, Opus, higher effort, Opus with small batches): none moved the catch rate on 21 defects; 12 were caught by none of the first 12 runs. Scenario-tracing probe did not run (stopped by model safeguards).
- 2026-11-30: all 426 findings of the five arms labelled as a fixer would: 10 worth blocking a merge, 207 true and minor, 167 docs or tests, 42 undecidable. Section "Settled, do not rerun" added.
- 2026-11-30: lens calls (branch `exp/lens-hunters`): target set 12/21 in one run against 17.5% before; held-out set 9/20 against 5/20 in each of three baseline runs, at about 2.8 times the cost. Section "Lens calls" added; v2 lenses running.
- 2026-11-30: v2 lenses: target set 15/21, held-out 10/20 (v1 9/20, baseline 5 to 6 per run); union of the two lens runs on the held-out set 14/20 against 8/20 for three baseline runs.
- 2026-11-30: independent second review (GPT-6.1 Sol, high effort): v1's credit for ao-9086-C4 was wrong (different transition), so v1 on the target set is 11/21; ao-9086-C4 was caught once by a 150-line-batch run. The lens lift tracks the rise in finding count (31 against 19 per run on the held-out set), so catches per finding barely improve and cost per catch roughly doubles. On 9076-r3 the main call cited the decisive lines and still closed the case: a reasoning failure, not missing context. Proposed next: an engine pre-pass that inventories shared state (readers, writers, deleters, locks, awaits, defers) and assigns one investigation per connected state, checked first on 9076-r3-i02 and ao-9055-C4.
- 2026-11-30: fixer-view audit of 280 findings and the state-pass kill test, both by GPT-6.1 Sol: lens calls add no merge-blocking finding on unseen changes; the state pass missed both defects it was built for. Both added to "Settled, do not rerun".
- 2026-11-30: paid A/B of consumer evidence (consumers of changed names scoped by imports, plus sibling places; local branch, never published) on nine events, two runs per arm, blind judges: targets 5/26 against 7/26 at 0.93 times the cost; the block held the decisive fact in 0 of 4 checked cases. Same verdict as the impact lookups, now with paid runs ([data](https://github.com/niway-dev/wachiman-benchmarks/pull/58)). Section "Mistakes already made" added.
- 2026-12-04: added "Ideas: tried, rejected, and still to test", one row per idea from our misses, other reviewers and papers. Detective on Opus 5.5 on four kaipu-record PRs found 7 of 13 Medium+ misses in one run; the Sonnet control and a GPT Sol arm are next. First offline check of repository linters as leads started.
- 2026-12-04: Sonnet control of detective on the same four kaipu-record PRs: 7 of 13, the same count as Opus with a different set (Opus alone: Drag skips `markCopySeen`, Back re-floats the card; Sonnet alone: superseded camera-on, dropped video navigates the window). Union 9 of 13. Model power is not the lever on this set.
- 2026-12-04: offline linter check on the four kaipu-record PRs: repository linters and added type-aware rules found 0 of 13 misses; one hand-written ast-grep rule found the Drag `markCopySeen` miss. Rows updated.
- 2026-12-04: agent-orchestrator cases as rules: 4 of 34 with a working ast-grep rule, 5 more with a mined sibling rule, 25 not expressible; linters 0.
- 2026-12-04: per-site sweep started (local branch `exp/per-site-sweep`): 13 sibling-path misses rebuilt from the miss catalogue (the per-row gap labels behind "14" were never saved; one held-out row excluded), a hand-written rule and a text search per miss, 101 sites, one Sonnet 5.5 call per site with only the rule and the enclosing function.
- 2026-12-04: per-site sweep finished: 11 of 13 sibling-path misses flagged at the decisive site when the rule is written by hand from the fix; 18 other flags on 88 sites (2 real, 16 unconfirmed); $1.05 and about a minute for 101 calls. An upper bound, since the rule carries the answer; the next test is a model writing the rule from the diff. Section "Per-site sweep" added.
- 2026-12-05: per-site sweep step 2: with rules a model wrote from the pull request alone, 2 of 13 misses flagged at the decisive site (against 11 of 13 with hand rules), 34 other flags, $5.54. The rule is the bottleneck; row moved to no gain.
- 2026-12-05: architect with narrow specialists (offline, t3code, 13 cases, two repetitions): 3 of 13 escaped bugs per repetition lenient, 2 strict, all new over the first reviewer; alarms 5 and 8, none likely-wrong; $0.79 per review; always escalated, no clean control. Section added; row added as to test, promising ([data](https://github.com/niway-dev/wachiman-benchmarks/pull/72)).
