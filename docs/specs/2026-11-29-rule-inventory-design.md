# Rule inventory: list the review rules, keep them condensed, and show a before/after table when they change

- **Status:** proposed (2026-11-29). Designed, not built. Tracker: [#315](https://github.com/niway-dev/wachiman/issues/315).
- **ADRs:** [Review rules are records with a kind and a source, overlap is flagged for a reviewer, and replay evidence is run by the author and checked by CI](../adr/0066-review-rules-are-records-overlap-is-flagged-and-replay-evidence-is-checked-by-ci.md).

## Summary (one minute)

Wachiman's review rules are free prompt text in `src/engine.ts` and `src/questions/`. Nothing lists
them, says why each exists, or shows what a change to them does. This spec turns every engine-owned
instruction that reaches a review batch into a record (`id`, `kind`, `source`, `text`, optional
`flag`, `extends`, `related`), rendered back into a byte-identical prompt, and generates
`docs/review-rules.md` from those records with a test that fails when it is stale. CI checks what a
script can check (missing fields, unknown sources, near-identical texts, instruction text outside a
record) and, where only a reviewer can judge (same kind, partial similarity), fails until the later
record names the other in `related` with a reason. Every pull request
that changes the rendered prompt carries a before/after table: rules added, changed and removed and
prompt bytes from CI, and replay results on a fixed case set from a local run whose record CI
checks against the head.

<!-- visual: rule-change-flow -->

```mermaid
flowchart LR
  PR["PR that changes a rule"] --> G["CI: inventory current,<br/>fields, near-duplicates"]
  G --> T["CI: mechanical table<br/>rules and bytes"]
  PR --> L["Author: local rule replay<br/>2 runs per arm"]
  L --> R["Record: prompt hash, base,<br/>cases, model"]
  R --> C["CI: record matches head"]
  T --> V["Reviewer: real overlap,<br/>kind of check, not one bug"]
  C --> V
```

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Prompt rules | Template strings (`RULES`, `FLOW_QUESTIONS`, `EVIDENCE_PARAGRAPH`, `RISK_PARAGRAPH`, `COMMENT_PARAGRAPH`, `claimsParagraph`, inline sentences in the batch template, the data-path questions) | Records with `id`, `kind`, `source`, `text`; the same prompt bytes are rendered from them |
| Rule list | None | `docs/review-rules.md`, generated; a test fails when stale |
| Duplicate rules | Nothing notices | CI fails on near-identical text, and on shared kind or partial similarity until `related` is declared |
| Prompt golden | One fixture set, no question, evidence, claims or comment-rule branch | A frozen matrix covering every conditional fragment, with every flagged record rendered both off and on |
| A PR that changes a rule | No evidence required | A before/after table: CI part (rules, bytes) and a replay record CI checks |
| New check rule | Prompt text, on for everyone | A record behind an off-by-default setting ([ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)) |
| Owner hygiene rule | Unwritten | Written in `docs/review-rules.md` and in `.github/wachiman.md` for self-review |

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | Rule hygiene is an owner rule: a new rule states a kind of check, not a single bug; an overlapping rule updates the existing one; every rule cites what justified it | Owner decision, 2026-11-25 ([issue comment](https://github.com/niway-dev/wachiman/issues/315#issuecomment-7168517558)) | 0066 (new) |
| 2 | Rules are structured records rendered into a byte-identical prompt, not a sidecar metadata file or parsed strings | One source of truth; ids survive reordering | 0066 (new) |
| 3 | The inventory covers every engine-owned instruction that reaches a review batch prompt; a residue test fails on instruction text outside a record | A current inventory can still be incomplete; the residue makes omissions visible | 0066 (new) |
| 4 | Overlap: fail only on what a script can know (missing fields, unknown source, Jaccard ≥ 0.8 with `similarity()` from `src/memory/hygiene.ts`); on shared kind, Jaccard 0.5–0.8, or containment ≥ 0.8 (shared words over the shorter text's words, which catches a short record repeating part of a long one), the record later in the records array must declare `related` naming each earlier record it collides with, or the test fails; `extends` counts as `related` for its parent; a reviewer judges semantic overlap and "kind of check, not one bug" | A unique-kind rule rejects distinct checks or misses paraphrases; embeddings need a dependency ([ADR 0002](../adr/0002-typescript-on-bun-zero-dependencies.md)) | 0066 (new) |
| 5 | Widening an existing rule is a new record with `extends: <id>` and its own off-by-default flag; its text is only the added part, checked against its parent by containment; the inventory shows it under the rule it extends | "Update instead of add" must not make an always-on rule stricter ([ADR 0064](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)) | 0066 (new), reuses 0064 |
| 6 | Before/after table: CI computes rules and bytes with no model call; the author runs the replay locally and commits a record bound to the head's and the base's rendered-prompt hashes, the case-set version and the model; CI checks that binding. A rebase that leaves the base's rendered prompt unchanged keeps the record valid | Replay costs model calls and needs a key a public repo's CI should not hold for every push | 0066 (new) |
| 7 | Replay is reported as an observation: 2 runs per arm, every attempt kept, a base-versus-base run once to measure noise; scoring v1 matches by file and the answer key's line range, and findings outside the key are listed, not called false positives | Model output varies run to run; a single run would attribute noise to a rule | 0066 (new) |
| 8 | `source` has a type: `benchmark`, `adr`, `incident`, `legacy-unrecorded`; new check rules need `benchmark`; `legacy-unrecorded` is a ratchet that may only shrink | Severity and topic definitions came from ADRs; forcing a benchmark citation on them would manufacture provenance | 0066 (new); assumption, see open question 1 |
| 9 | The two candidate rules from the ao#9068 audit are measured with the replay and adopted only as opt-in records if they find their cases without raising findings outside the key | Owner decision, 2026-11-25 | reuses 0064 |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Frozen prompt matrix first; rule records and renderer; `docs/review-rules.md` generator and staleness test; field, source and near-duplicate checks; residue test; `legacy-unrecorded` ratchet; hygiene rule in the doc and `.github/wachiman.md` | AC1–AC7 | 🟡 Medium | — |
| 2 | CI job: base-versus-head inventory diff and prompt bytes over the matrix, in the job summary; detects that the rendered prompt changed | AC8, AC9 | 🟢 Low | 1 |
| 3 | `scripts/rule-replay.ts`, the case set, scoring v1, the replay record and the CI check that binds it to the head | AC10–AC13 | 🟡 Medium | 2 |
| 4 | Measure sibling consistency and generated spec constraints; adopt each that passes as an opt-in record | AC14, AC15 | 🟡 Medium | 3 |

Release strategy: layers 1–3 are `safe` (layer 1 keeps the prompt byte-identical, layers 2–3 change
CI and scripts only). Layer 4 is `flag`: each adopted rule ships off by default.

## Open questions

Each has the default this spec uses until the owner answers.

1. **Provenance of existing rules.** The owner rule says every rule cites a benchmark case; the
   severity and topic definitions came from ADRs. Default: only new check rules need a benchmark
   case; contract and discipline rules may cite an ADR; unknown sources start as `legacy-unrecorded`
   in a ratchet that only shrinks.
2. **How a new rule is switched on.** One `.wachiman.yml` key `review.rules: [<id>, …]` using the
   inventory ids, or one boolean per rule. Default: the list key, built in layer 4.
   `review.comments_point_to_docs` stays as it is.
3. **Trust boundary of the replay.** CI checks that the record matches the code, not that the author
   did not rerun until the result looked good. Default: accepted, and written as such in the ADR.
4. **Budget per rule-changing PR.** Default: 2 runs per arm on about 6 cases, capped near $10. The
   figure is an estimate from about $0.30 per local run in the ao#9068 audit, not measured.
5. **Layer 4 in this spec or its own issue.** Default: this spec, its own PR.
6. **Case set source.** The ao#9068 cases live in [wachiman-benchmarks#35](https://github.com/niway-dev/wachiman-benchmarks/pull/35), still open. Default: layer 3 references cases by commit, and that PR merges first.

## Out of scope

- Repository-specific rules (`.github/wachiman.md`, `.wachiman.yml` path rules).
- The readers-of-an-extended-type engine change ([#314](https://github.com/niway-dev/wachiman/issues/314)).
- Prompts outside the review batch: the verifier, memory proposal, ask and claims-call prompts.
- Running the replay in CI with a model key.
- Embedding-based similarity.

## Failures this must protect against

- The refactor changes a prompt branch the old golden does not cover (data-path questions, evidence,
  claims, comment rule, retry) and the test still passes. The golden already covers threads on and
  off and incremental scope; those fixtures are kept, never regenerated.
- An instruction sentence is added to the template outside a record; the inventory stays current
  and incomplete.
- A rule is widened in place and every consumer gets a stricter check without opting in.
- A replay record stays valid after the selector, renderer, base, cases or model changed.
- A single favorable run is reported as an improvement.
- A finding at a different line of the same defect is counted as missed and as outside the key.
- An existing rule gets a loosely related benchmark case attached to satisfy the schema.
- Two rules that ask for the same check in different words both pass the script (accepted: this is
  the reviewer's job, and the doc says so).

## Acceptance criteria

- [ ] **AC1** Before any extraction, a frozen prompt matrix (each data-path question alone and together, evidence, claims, comment rule on and off, threads, retry, incremental scope) is committed from origin/main, and `bun test` passes against it after the extraction with no fixture regenerated.
- [ ] **AC2** Every engine-owned instruction in the review batch prompt comes from a record with `id`, `kind`, `source` and `text`; ids are unique and stable.
- [ ] **AC3** `docs/review-rules.md` is generated from the records (id, kind, source, text, bytes, flag, extends, related) and a test fails when it differs from a fresh render.
- [ ] **AC4** A residue test strips every registered text and known dynamic slot from the rendered matrix and compares the rest with a snapshot; adding an instruction sentence outside a record fails it.
- [ ] **AC5** A test fails on a missing field, an unknown `source` type, a `benchmark` source that is not a URL or path, an `extends` or `related` pointing to an unknown id, or two texts with `similarity()` ≥ 0.8.
- [ ] **AC6** When two records share a `kind`, have Jaccard similarity between 0.5 and 0.8, or have containment ≥ 0.8, the one later in the records array must declare `related` with the other's id and a reason (or `extends` it), or the test fails, naming both ids.
- [ ] **AC7** A ratchet counts `legacy-unrecorded` records and fails when the count grows; the hygiene rule is in `docs/review-rules.md` and `.github/wachiman.md`.
- [ ] **AC8** On a pull request, a CI job writes a table of rules added, changed and removed and prompt bytes (base, head, delta) over the matrix, including every flagged record in its on state, to the job summary, with no model call.
- [ ] **AC9** The same job reports whether the rendered prompt hash changed between base and head.
- [ ] **AC10** `bun scripts/rule-replay.ts` runs base and head on the case set with 2 runs per arm, keeps every attempt, and writes found, missed and outside-key counts per case and in total.
- [ ] **AC11** Scoring v1 matches a finding to a case by file and the answer key's line range; its version is in the record; outside-key findings are listed, not labelled false positives.
- [ ] **AC12** The record carries the head's and the base's rendered-prompt hashes (matrix with flags off and on), a hash of the prompt-building sources (the rule records, the renderer and `src/questions/**`, listed in one constant that a test keeps complete against the renderer's imports), the base commit (informational), case-set version, model and effort, scorer version and raw-result hashes.
- [ ] **AC13** CI fails a pull request whose rendered prompt hash changed and whose record does not match on every bound field; the base commit alone moving (a rebase with the same base prompt) does not fail it.
- [ ] **AC14** Each candidate rule is replayed against its ao#9068 case and the existing case set; the before/after table is in its PR.
- [ ] **AC15** A candidate that passes ships as an opt-in record with an off-state test that proves an unconfigured repository gets the same prompt; one that fails is recorded as rejected with its numbers.

---

## Detail

### Sources

- Owner decisions: [comment on #315](https://github.com/niway-dev/wachiman/issues/315#issuecomment-7168517558).
- Origin: the ao#9068 audit, [wachiman-benchmarks#35](https://github.com/niway-dev/wachiman-benchmarks/pull/35), folder `2026-11-25-ao-9068-coderabbit-gaps`.
- Precedent for a before/after measurement: `wachiman-benchmarks/2026-11-03-data-path-questions-ab`, cited by [ADR 0016](../adr/0016-data-path-questions-chosen-by-the-engine.md) (2 runs per arm, scored by hand).
- Existing patterns reused: `scripts/generate-wachiman-platform.ts --check` and its staleness test; `src/questions/prompt-unchanged.test.ts` with `scripts/prompt-golden.ts`; `similarity()` and `DUPLICATE_THRESHOLD` in `src/memory/hygiene.ts`; the idea of `scripts/ratchet.ts` (a count that may only go down), as a small new check, since that script is typed for lint and check counts only.

### State of the art (researched 2026-11-25)

- Semgrep gives each rule a stable `id`, a `category` from a closed list, `references` and its own test ([docs](https://docs.semgrep.dev/contributing/contributing-to-semgrep-rules-repository)); it has no duplicate check. This is the model for the record fields.
- promptfoo runs evals only when prompt files change, caches model calls, repeats cases with `--repeat` ([CI](https://www.promptfoo.dev/docs/integrations/ci-cd/)); it has no before/after view.
- Braintrust compares two experiments case by case ([compare](https://www.braintrust.dev/docs/evaluate/compare-experiments)); hosted and paid.
- CodeRabbit [learnings](https://docs.coderabbit.ai/guides/learnings) and Qodo best practices store natural-language rules with no stable ids and no duplicate detection.
- Deduplication elsewhere is a funnel: exact match, then candidates by similarity, then a human ([Regal](https://openpolicyagent.org/projects/regal/rules/bugs/duplicate-rule)). No source deduplicates prompt instructions.

### What a script can check and what needs a reviewer

| Check | Script | Reviewer |
| --- | --- | --- |
| Inventory current | Yes (AC3) | — |
| Instruction outside a record | Yes (AC4) | — |
| Fields, source type, ids resolve | Yes (AC5) | — |
| Near-identical wording | Yes, Jaccard ≥ 0.8 (AC5) | — |
| Same kind, partial wording overlap, or a short record repeating part of a long one | Fails until `related` is declared (AC6) | Judges whether the reason holds |
| Same check in different words | No | Yes |
| "A kind of check, not a single bug" | No | Yes |
| The cited benchmark case really justifies it | Only that it exists | Yes |
| The replay was run honestly | Only that the record matches the code (AC13) | Trust boundary |
| The rule improves reviews | No | Owner reads the table |

### Weak-point pass

The recommendation was attacked by gpt-6.1-sol (high) on 2026-11-25 with the claim and facts only.
All eight weak points were judged real and are answered by decisions 3–8 and the failures list above.
