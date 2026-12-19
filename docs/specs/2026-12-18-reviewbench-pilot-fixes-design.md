# Engine fixes from the ReviewBench pilot

- **Status:** proposed (2026-12-18). Tracker: [NIW2-1000](https://linear.app/niway/issue/NIW2-1000/wachiman-spec-for-the-engine-fixes-found-by-the-reviewbench-pilot).
- **Source:** the ReviewBench test-set pilot of 2026-12-18 and its audit
  ([report and IMPROVEMENTS.md](https://github.com/niway-dev/wachiman-benchmarks/pull/97)), run on
  `main` at [c9edc4a3](https://github.com/niway-dev/wachiman/tree/c9edc4a3). Line references below were
  re-checked on `main` at `2ee29b53` (2.0.0-beta.5); none of the six commits in between touch these files.
- **Docs updated on ship:** [verify](../features/verify.md#decisions), [review core](../features/review-core.md#decisions),
  [context graph](../features/context-graph.md#decisions), [review questions](../features/review-questions.md#decisions),
  [patrol](../features/patrol.md#decisions).

## Summary (one minute)

The pilot scored 18 of 35 high-severity findings, 92.3% grounded and 42.2% strict precision, for $24.91.
Its audit found three kinds of fix. Deterministic bugs: the lockfile check posts one alert per transitive
package (12 of the run's 29 false positives), a pure rename is described as binary and skipped, and retry
spend is merged into batch totals. Evidence gaps: the verifier never opens the file a promoted question
names. Recall gaps: security, performance and cross-file contracts. Nine layers ship them cheapest first.
The deterministic fixes ship on. Every prompt change ships behind its own experiment switch, off, so one
build measures each arm against a same-day control; the last layer turns on only the arms that passed.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Lockfile alerts for an undeclared package | One `fix/security` alert per new unreachable entry, each claiming nothing depends on it | One alert per missing manifest root, naming its descendants; orphans, cycles and install scripts still alert alone |
| A file with no patch | "(no diff from GitHub: binary or too large; read the file itself)", also for a pure rename | A pure rename shows both names and asks for a routing and import check; other no-patch files get a source-neutral notice |
| Batch and squad spend in result `/2` | Retry cost folded into the batch total; lead and specialists in one figure | Additive `initialCostUsd`, `retryCostUsd`, `retryTurns`, `leadCostUsd`, `specialistsCostUsd` |
| A promoted question naming another file | The verifier sees 15 lines around the finding, marks it inconclusive, and it is posted | Behind a switch, the verifier also gets bounded snippets of the named file and may refute on a checked head line |
| Security and repeated-work risks | No data-path question covers trust boundaries or per-item work | Behind a switch, two narrowly triggered questions |
| Cross-file contracts | Zero-match bridge calls are dropped from the evidence slice; no manifest check; no obligation to trace a value end to end | Behind two switches, deterministic bridge and manifest hints, and a bounded producer-to-consumer trace rule in the existing Patrol call |
| Grammar decision in the context graph | Its reopen signal (a Python, Java or Rust PR in a benchmark set) is met and unanswered | Rewritten in place: deferred until the contract arms are measured, with a new reopen signal |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Lockfile alerts group proven descendants under each missing manifest root; independent orphans, root-less cycles and install-script or `trustedDependencies` additions keep their own alert; the verifier bypass stays | 12 of 14 apilix alerts were descendants of two roots, and the body's claim that nothing depends on them was false. A descendant collapses only with a proven parent edge, so an injected package that reuses a name still alerts. Rejected: wording-only fix (still 14 alerts); one file-level alert (loses per-root anchors and hides an orphan); routing through the verifier (breaks the engine-only check in verify) | An injected package is collapsed under a root and missed, or grouped alerts are dismissed more often than per-package ones were | [verify](../features/verify.md#decisions) |
| 2 | Deterministic fixes (layers 1 to 3) ship on with no switch; prompt changes (layers 4 to 8) ship behind one `WACHIMAN_EXP_*` switch each, off by default, and the last layer turns on the arms that passed | The deterministic layers correct false output and are proven by fixtures. Prompt changes can lower precision for every consumer on a beta, and a switch lets one build run each arm against a same-day control. Rejected: arms by commit (stacked layers confound each other and every arm needs its own build); everything on at merge (unmeasured precision risk) | Model variance between a control and its arm is so large that one run cannot separate an arm's effect; then switch to three repetitions per arm before any flip | [patrol](../features/patrol.md#decisions) |
| 3 | Contract hints (bridge signals, manifest check) enter the prompt as hints; they never become engine-authored findings | Engine-authored findings bypass the verifier, which is how the lockfile check produced 12 false positives. Hints let Patrol and the verifier confirm reachability. Rejected: engine alerts for every undeclared import (monorepo hoisting, optional plugins and build aliases) | A hint class shows zero false positives over two runs and the model ignores it in most firings; then consider an engine alert for that class only | [context graph](../features/context-graph.md#decisions) |
| 4 | Sibling callers are listed by a Patrol prompt rule (Patrol already has `Grep`), not by widening the context graph | Keeps the recorded "from changed code to what it uses, not to its consumers" decision untouched: the engine adds no consumer sweep. Rejected: extending `siblingCallers` beyond settle callees (approach D of NIW2-994; graph bytes grow on large PRs and the cap trims deep facts first); a dedicated consumer pass (approach F; rejected by context graph and patrol) | The contract-trace arm leaves at least three uncredited highs that a sibling-caller fact in the graph would have shown | [context graph](../features/context-graph.md#decisions) |
| 5 | The grammar decision's reopen signal is met (the pilot set has Java, Python and Rust PRs) and grammars stay deferred; this PR rewrites that decision in place with a new signal | The language-agnostic layers (hints and the trace rule) may recover non-TS/Go misses without vendored WASM per language. Measure them first. Rejected: adding Python, Java and Rust grammars now (vendored size and query upkeep before knowing the gain) | After the contract-trace arm, at least three uncredited highs in Python, Java or Rust PRs need a used definition the graph would have supplied | [context graph](../features/context-graph.md#decisions) (rewritten in this PR) |
| 6 | The verifier gets bounded head snippets of the file or symbol a promoted question names, and may refute a question on a checked head line; checked promotion and fail-open stay | 4 of 5 templated questions were false positives the named file disproved; dropping every inconclusive finding would also drop 15 true positives. Rejected: stop promoting (breaks the checked-promotion decision in patrol); a separate pre-verifier call (a second model stage the existing verifier already covers) | Questions refuted this way are judged correct less often than the ones kept | [verify](../features/verify.md#decisions) |
| 7 | Two new data-path questions (`auth-trust-boundary`, `per-item-work`) follow the existing question contract and are measured in one arm, split by obligation attribution | The engine-picks-questions decision already governs this; attribution records which question led to each finding, so one arm answers both at half the cost. Rejected: always-on specialists (the held-out admission rule in patrol); one combined question in every batch (breaks byte-identical prompts) | Attribution cannot separate the two (a finding answers both); then run them in separate arms | [review questions](../features/review-questions.md#decisions) |
| 8 | A pure rename renders both names and asks for a routing, import and glob check; the no-patch notice stops naming GitHub | A rename can change routing with identical bytes (emdash `[key].ts` to `[...key].ts`), and the GitHub wording was a recorded open item in review core. Rejected: excluding renames from coverage like binaries (hides routing breaks) | A rename note leads to no finding over two runs and adds measurable turns | [review core](../features/review-core.md#decisions) |
| 9 | Each arm is judged against a same-day control (all switches off, layers 1 to 3 in), scored with ReviewBench's evaluator and the corrected recall breakdown; a recall-raising arm also needs a held-out confirmation before its default flips | The pilot is one run; a fresh control separates arm effect from model variance. The audit showed recall reconstructed from the wrong index list (15 vs 18 highs). Tuning on the public 25 and flipping defaults on them alone overfits. Rejected: comparing arms to the pilot directly (different day and code); three repetitions per arm up front (triples the spend before knowing which arms matter) | The control differs from the pilot by more than 3 highs or 3 points of grounded precision; then the noise floor is too high for one run and decision 2's reopen applies | spec only (results go to the benchmark report) |

## Layers

| # | Goal | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Lockfile check groups descendants under missing manifest roots and stops claiming nothing depends on them ([NIW2-991](https://linear.app/niway/issue/NIW2-991)) | AC1–AC5 | 🟡 Medium | the design PR |
| 2 | Result `/2` splits batch spend into initial and retry, and squad spend into lead and specialists; the summary tells a complete review with skipped files from a budget stop ([NIW2-996](https://linear.app/niway/issue/NIW2-996), part 2) | AC6–AC8 | 🟢 Low | 1 |
| 3 | A pure rename is rendered as a rename with a routing check, never as binary; the no-patch notice is source-neutral ([NIW2-996](https://linear.app/niway/issue/NIW2-996), part 1) | AC9–AC12 | 🟢 Low | 2 |
| 4 | Behind `WACHIMAN_EXP_CONTRACT_HINTS`, the evidence slice names host-bridge calls and IPC channels with zero matches outside the batch ([NIW2-994](https://linear.app/niway/issue/NIW2-994), approach B) | AC13–AC15 | 🟢 Low | 3 |
| 5 | Behind the same switch, a pure manifest check adds `<manifest-hints>` for relative requires missing from an explicit `files` allowlist and bare imports no manifest declares ([NIW2-994](https://linear.app/niway/issue/NIW2-994), approach A) | AC16–AC18 | 🟡 Medium | 4 |
| 6 | Behind `WACHIMAN_EXP_VERIFY_EVIDENCE`, promoted questions carry what Patrol could not check, the verifier gets bounded snippets of it and may refute on a checked head line, and Patrol reads other parts before calling a claim unproven ([NIW2-993](https://linear.app/niway/issue/NIW2-993)) | AC19–AC23 | 🟡 Medium | 5 |
| 7 | Behind `WACHIMAN_EXP_QUESTIONS`, two data-path questions for trust boundaries and per-item work ([NIW2-995](https://linear.app/niway/issue/NIW2-995)) | AC24–AC27 | 🟡 Medium | 6 |
| 8 | Behind `WACHIMAN_EXP_CONTRACT_TRACE`, the Patrol v2 prompt traces one value from producer to consumer, checks mocks against real declarations, anchors on code and lists sibling callers ([NIW2-994](https://linear.app/niway/issue/NIW2-994), approach E) | AC28–AC30 | 🟡 Medium | 7 |
| 9 | After the measurement run: turn on the arms that passed, remove the code of arms that failed, absorb the surviving decisions into the feature docs and delete this spec | AC31–AC34 | 🟡 Medium | 8 and the measurement report |

## Open questions

None open. The owner gave the go in GSD mode on 2026-12-18, so each question became an assumption.
`Your call.` marks the ones the owner may veto.

| # | Assumption | Applied default |
| --- | --- | --- |
| A1 | Held-out set for recall flips (decision 9) | 25 PRs drawn with a fixed seed from ReviewBench PRs outside the public test set, run once for the arms that pass on the test set. If none can be judged offline, a recall arm flips on the test set alone and the feature doc says so. `Your call.` |
| A2 | Measurement spend | Five runs (control and four arms): reviews on the subscription ($0 cash, about $25 each at list prices) and the judge on the API key (about $16 each), so about $80 cash. Run once layers 1 to 8 are merged. `Your call.` |
| A3 | Order of the build chain | Layers 1 to 8, then [NIW2-990](https://linear.app/niway/issue/NIW2-990) (benchmark recall script), then the website section. Layer 9 is not launched by the chain: it starts after the measurement run, which needs NIW2-990 and A2's spend. `Your call.` |
| A4 | Switch names | `WACHIMAN_EXP_CONTRACT_HINTS`, `WACHIMAN_EXP_VERIFY_EVIDENCE`, `WACHIMAN_EXP_QUESTIONS`, `WACHIMAN_EXP_CONTRACT_TRACE`, read like the existing `WACHIMAN_EXP_*` switches in `src/config.ts` (`1`, `true`, `0`, `false`; unset means off). |
| A5 | Stacking | Layers 1 to 8 stack on the design PR with `gh stack`, one PR each, in table order, although several share no code: one chain, one order, no conflicts on the golden prompts. |

## Out of scope

- [NIW2-992](https://linear.app/niway/issue/NIW2-992) (accept the exact rendered hunk label), built in its own thread. Its effect lands in
  the same control run.
- [NIW2-990](https://linear.app/niway/issue/NIW2-990) (benchmark recall script) and the website section, which live in other repositories
  and stay as their own tracker issues.
- Approach C of NIW2-994 (key, field and mock tracing in the context graph), approach F (consumer sweep or
  cross-file reviewer pass), widening `siblingCallers`, new tree-sitter grammars (decision 5), squad gate
  routing on contract signals, and a deterministic code-over-doc anchor rule in `dedupeFindings`. Each waits
  for the contract arms.
- Lowering the default budget or effort. The audit found emdash did not hit the $10 cap; a $3 arm answers a
  separate question.
- Tuning prompts to match disputed judge labels (the audit's disputed false positives).

## Failures this must protect against

- A collapsed descendant that is really an injected package reusing a common name (decision 1): no collapse
  without a proven parent edge in the parsed graph; ambiguous multi-version names stay separate.
- A diamond: one descendant pulled in by two missing roots is listed under both or attributed consistently,
  never emitted as its own alert.
- An install script on a descendant hidden by grouping.
- A switch that is off still changes the prompt: every switched layer has a byte-identical prompt test with
  the switch off.
- The verifier refutes a genuine runtime question by citing an unrelated line (the pika `AppDelegate.swift`
  question must stay).
- `missing_evidence` text that resolves to a path outside the head (traversal or symlink) or to a huge file.
- Extra snippets, hints or trace reads crowd out diffs on large PRs (emdash, 406 files; nebula): byte caps per
  candidate, per review and per batch, and median spend tracked per arm.
- A rename note on a modified rename telling the model the bytes are identical: the "identical" wording only
  when additions and deletions are both zero.
- Literal glob characters in paths (`[...key].ts`, `(group)/page.tsx`) mangled by git or path matching.
- New questions firing on UI, docs or CI batches above the 20% bar in review questions.
- The trace rule inviting speculative symmetry complaints (a create with no delete by design): it requires a
  reachable failure.
- A consolidated finding listing sibling callers that ReviewBench's matcher credits once while splitting
  goldens per caller: track audited unique defects next to official credited highs.
- Spend fields that do not add up: `initialCostUsd + retryCostUsd == costUsd` and
  `leadCostUsd + specialistsCostUsd == escalation.costUsd` within float tolerance.

## Acceptance criteria

Layer 1: lockfile grouping

- [ ] **AC1** `src/lockfile-check.ts` finds missing manifest roots (names the lockfile records for a workspace that its `package.json` does not declare) and emits one alert per root, anchored at the root's entry line, naming the manifest, the root and the count and first names of descendants with a proven parent path.
- [ ] **AC2** Independent orphans, root-less cycles (broken at the lowest line) and install-script or `trustedDependencies` additions on a descendant still emit their own alert.
- [ ] **AC3** No message claims that nothing in the lockfile depends on an entry; manifest-drift roots and orphans have separate, accurate wording that promises no install failure.
- [ ] **AC4** Unit tests cover an apilix-shaped fixture (2 roots, 12 descendants: exactly 2 alerts), an orphan with a child (1), a 2-package cycle (1), a descendant with `hasInstallScript` (still alerts), a diamond, and both `package-lock.json` and `bun.lock` with scoped, aliased and nested names.
- [ ] **AC5** Running the check on the frozen apilix #12 head (no model, $0) gives 2 lockfile alerts (bcryptjs, jsonwebtoken) instead of 14; the PR records the command and output.

Layer 2: spend split

- [ ] **AC6** A retried batch records `initialCostUsd`, `retryCostUsd` and `retryTurns`, and `initialCostUsd + retryCostUsd` equals `costUsd` within float tolerance; a batch with no retry leaves them unset.
- [ ] **AC7** A squad run records `leadCostUsd` and `specialistsCostUsd` summing to `escalation.costUsd`; the fields are additive to result `/2` and its schema test passes.
- [ ] **AC8** The CLI summary says "complete, N files skipped" for `stop: complete` with skips and names a budget stop separately; a test covers both.

Layer 3: pure renames

- [ ] **AC9** `annotateDiff` renders a pure rename (no patch, `previous_filename` set, zero additions and deletions) with both names and a short note asking to check imports, routing, globs and config references; a modified rename without a patch never says "identical".
- [ ] **AC10** Every other no-patch file gets a notice that does not name GitHub; the golden prompts are re-recorded and the review-core open item is closed.
- [ ] **AC11** Batch file lists show `(renamed from <old>)`, and the skip instruction allows `files_skipped` for a rename only when the read fails.
- [ ] **AC12** Tests cover an R100 rename with brackets (`[key].ts` to `[...key].ts`), a real binary (still unreviewable) and an unreadable no-patch file (still skippable); a rerun of emdash #2 alone reports 406 of 406 files and `partial: false`.

Layer 4: bridge signals

- [ ] **AC13** `extractCalledSymbols` (`src/evidence.ts`) extracts `window.<api>.<method>`, `globalThis.<api>.<method>` and `ipcRenderer` channel calls, excluding DOM and Web builtins (`window.location`, `window.addEventListener`, and so on).
- [ ] **AC14** With `WACHIMAN_EXP_CONTRACT_HINTS` on, `renderEvidenceSlice` adds an `unmatched_bridges_or_channels` line, within the slice cap, for such calls with zero matches outside the batch and no definition in it; an apilix-shaped fixture (renderer calls a bridge no preload exposes) shows it.
- [ ] **AC15** With the switch off, every batch prompt is byte-identical to before.

Layer 5: manifest hints

- [ ] **AC16** A pure `src/manifest-check.ts`, reading the head only, finds added relative requires or imports in a package whose `package.json` has an explicit `files` allowlist that does not cover the target, and added bare imports declared in no dependency field of the package or workspace root.
- [ ] **AC17** Tests cover a node-postgres-shaped `files` omission, `files` globs, `exports` subpaths, workspace hoisting, Node builtins, type-only imports, test files (excluded) and dynamic requires (ignored).
- [ ] **AC18** With the switch on, a firing batch gets a short `<manifest-hints>` block; no finding is engine-authored; with it off the prompt is byte-identical.

Layer 6: evidence for promoted questions

- [ ] **AC19** A promoted question carries its `missing_evidence` to the verifier as structured data, not by reparsing the posted body.
- [ ] **AC20** With `WACHIMAN_EXP_VERIFY_EVIDENCE` on, `buildVerifyPrompt` resolves named in-repo paths and symbols through `repoFileResolver` and a bounded search, and attaches at most 2 snippets of at most 25 lines per candidate and 8 KB per review, deduplicated across candidates.
- [ ] **AC21** The verifier prompt tells it to refute a question whose suspected failure the head disproves, with that head line as the checked `disproof`, to keep it inconclusive only when the answer is outside the repository, and to check a trigger and a consequence after guards or recovery before `supported`.
- [ ] **AC22** The Patrol v2 ledger prompt says other parts' files are readable in the head and a claim is not unproven for "other part" without a ranged read.
- [ ] **AC23** Tests: an emdash-shaped question gets its snippet and is dropped on a valid disproof; a pika-shaped runtime question gets no snippet and stays; traversal and symlink escapes are refused; caps hold; with the switch off the prompts are byte-identical.

Layer 7: security and per-item questions

- [ ] **AC24** `src/questions/auth-trust-boundary.ts` and `src/questions/per-item-work.ts` meet `DataPathQuestion` (text at most 120 words, pure `applies` over non-test added lines) and are registered, with keywords in `src/attribution.ts`, active only with `WACHIMAN_EXP_QUESTIONS` on.
- [ ] **AC25** Positive tests (optional PKCE or auth check, residual credentials, I/O or query in a loop, unconditional diagnostics work) and negative tests (tests, docs, CSS, small in-memory loops, comment-only mentions, lines over 500 characters).
- [ ] **AC26** On the UI, docs and CI fixtures each question fires on under 20% of files.
- [ ] **AC27** `src/questions/prompt-unchanged.test.ts` passes, with the switch off and with it on for non-matching batches.

Layer 8: contract trace rule

- [ ] **AC28** With `WACHIMAN_EXP_CONTRACT_TRACE` on, `reviewTaskV2` and `FLOW_QUESTIONS_V2` (`src/prompt-v2.ts`) add three bounded rules: trace one representative value from writer through guards to reader for a new mutation, adapter, bridge call, config field or parser stage, citing both ends; read the real declaration when a test casts a mock (`as any`, `as unknown as`); anchor on the code line, not a doc, and list sibling callers in the body.
- [ ] **AC29** Each rule requires a reachable failure before reporting; the added text is at most 150 words.
- [ ] **AC30** Prompt snapshot tests for on and off; off is byte-identical.

Layer 9: decide and close

- [ ] **AC31** A measurement report in the benchmarks repository records the control and each arm against the pilot baseline with the metrics and thresholds in "How it is measured", including per-PR wins and losses, positive controls, median and p90 spend and cost per high.
- [ ] **AC32** Each arm that met its thresholds (and, for recall arms, the held-out check) is on by default; each arm that failed has its code and switch removed, unless the owner keeps it for a repeat run.
- [ ] **AC33** The surviving decisions are written into the feature docs named in the Decisions table (`cs-document-feature`), and this spec is deleted.
- [ ] **AC34** The changelog names every default that changed and its measured effect.

---

## How it is measured

Every run keeps the pilot's settings: `wachiman local --format json`, Claude Sonnet 5.5 at effort high,
verifier on, `$10` budget per review, two queues, the same 25 frozen PRs and base SHAs, ReviewBench at
`5aab619` with its evaluator and the Claude Sonnet 5 judge (with the adaptive-thinking compatibility setting),
and the corrected recall breakdown from NIW2-990. All five runs use one engine build.

| Run | Switches on | Compared with | What it answers |
| --- | --- | --- | --- |
| Control | none (layers 1 to 3 and NIW2-992 are in) | the pilot | the deterministic effects and the noise floor |
| Verify evidence | `WACHIMAN_EXP_VERIFY_EVIDENCE` | control | do promoted-question false positives fall without losing true ones |
| Questions | `WACHIMAN_EXP_QUESTIONS` | control | security and performance recall, split per question by attribution |
| Contract hints | `WACHIMAN_EXP_CONTRACT_HINTS` | control | do bridge and manifest hints lead to findings, at what precision |
| Contract trace | `WACHIMAN_EXP_CONTRACT_HINTS`, `WACHIMAN_EXP_CONTRACT_TRACE` | contract hints | does the trace rule add highs on top of the hints |

**Baseline (pilot, c9edc4a3):** 18/35 highs credited, grounded precision 92.3% (108/117), strict precision
42.2% (108/256), grounded recall 36.8% (126/342), 256 candidates (10.2 per PR), 29 judged false positives,
$24.91, median review $0.45, p90 $2.21. Security covered 11/27 (macro recall 24.0%), performance 2/11 (12.5%).

**Expected deterministic effect in the control** (an expectation, not a measurement): lockfile alerts on
apilix fall from 14 to 2, so false positives toward 17 and strict precision toward 108/244 (44.3%); emdash
reaches 406/406. If the control instead differs from the pilot by more than 3 highs or 3 points of grounded
precision with no deterministic cause, the noise floor is too high for one run per arm (decision 9).

**Every arm, to be turned on:**

- No positive control lost: node-postgres #3650 G23, apilix #12 G19, gh-copilot-review #9 G11, emdash #2 G0,
  G1 and G4.
- Grounded precision at least 90%; strict precision no more than 2 points below the control.
- Median review spend no more than 15% above the control.

**Per arm:**

| Arm | Must show |
| --- | --- |
| Verify evidence | promoted-question false positives at most 1 of the emdash 4; the pika question kept; at least 14 of the 15 inconclusive true positives kept; supported false positives not higher than the control |
| Questions | security covered above 11/27 or performance above 2/11, with at most 2 more judged false positives than the control; each question's firings and outcomes reported separately |
| Contract hints | no false positive attributable to a hint; kept if neutral, since a hint costs bytes only when it fires |
| Contract trace | at least 2 more credited highs than the contract-hints run (target 21/35), and the audited unique-defect count reported beside the official count |

Recall arms (questions, contract trace) also pass on the held-out set (open question 1) before their default
flips. Report results with and without apilix and emdash, since one repository can drive a result.

## Recorded decisions this touches

- **Context graph, "From changed code to what it uses, not to its consumers."** It has no reopen signal.
  Untouched: sibling callers come from a Patrol prompt rule (decision 4), and no engine pass walks consumers.
- **Context graph, "Vendored tree-sitter, not a binary."** Its reopen signal, "a PR in Python, Java or Rust
  enters a benchmark set (add its grammar)", **is met**: the pilot set holds Java (tp #152), Python
  (Codebase-Conversion #1, translator-ingests #336) and Rust (chronicle #14). This PR rewrites the decision in
  place: grammars stay deferred until the contract arms are measured (decision 5).
- **Patrol, "Fix the primary call with a checked hunk ledger, and only three mechanisms."** Its signals are
  not met (no new read-only benchmark of the three mechanisms). Untouched: hints and the trace rule are
  context and text in the same single call, not new calls, sweeps or execution.
- **Patrol, "K9 units ... join only on held-out, repeated evidence."** Untouched: no unit or specialist is
  added.
- **Review questions, "The engine picks data-path questions from added lines."** Followed: the two new
  questions are engine-selected. Its 20% firing signal is an acceptance criterion (AC26).
- **Verify, "A finding is dropped only on a disproof the engine can check" and "Fail open."** Kept: a
  refuted question still needs a checked head line, and a failed verifier still posts.
- **Review core open item "The no-patch notice names GitHub in local runs too."** Closed by layer 3.
- **Architecture invariant "New review behavior is opt-in."** Followed by decision 2 during measurement; the
  flips in layer 9 land on the 2.0.0 betas, inside the version-2 exception in repository settings.

## State of the art

- Greptile and CodeRabbit both build a code graph of definitions, imports and calls and feed it to the
  reviewer for cross-file effects ([Greptile](https://www.greptile.com/docs/how-greptile-works/graph-based-codebase-context),
  [CodeRabbit code graph](https://docs.coderabbit.ai/integrations/code-graph-analysis),
  [CodeRabbit on context engineering](https://www.coderabbit.ai/blog/context-engineering-ai-code-reviews)).
  Wachiman's context graph already does this for TypeScript and Go; no independent benchmark of their
  missed-dependency rates was found.
- CodeRabbit argues for agentic queries over pre-indexed retrieval for cross-repository breaks
  ([post](https://www.coderabbit.ai/blog/agentic-code-review-vs-rag-multi-repo-analysis)), a vendor claim
  that matches decision 4: let Patrol search, do not pre-compute consumers.
- publint reports a file an entry point needs that the `files` field leaves out (`FILE_NOT_PUBLISHED`), the
  same shape as node-postgres G23; layer 5 applies it as a hint.
- No lint rule found checks that a renderer's bridge call has a preload exposure or an `ipcMain.handle`;
  Electron's docs pair `ipcRenderer.invoke` with `ipcMain.handle` and recommend narrow `contextBridge`
  wrappers ([IPC](https://www.electronjs.org/docs/latest/tutorial/ipc),
  [contextBridge](https://www.electronjs.org/docs/latest/api/context-bridge)). Typed wrappers such as
  `electron-typescript-ipc` exist because the gap is otherwise invisible. Layer 4 surfaces it as a signal.

## Evidence per layer

All figures are from the pilot audit (IMPROVEMENTS.md sections 2 to 7 and the high-severity audit) and the
tracker issues, which hold the file and line references.

- Layer 1: apilix C40 to C53; C40 matched G18, C43 a novel true positive, the other 12 novel false positives
  (`src/lockfile-check.ts` message at line 30, emission loop around 355 to 367).
- Layers 2 and 3: emdash cost $8.217, `stop: complete`, 405/406 files; the skipped file was an R100 rename;
  seven batches retried across the pilot. Stage totals already reconcile; only the within-stage split is
  missing.
- Layers 4, 5 and 8: 15 of 17 uncredited highs need related files by label; several were already reported
  under another anchor (apilix C13, C32, C3; CrabTrap C2). `renderEvidenceSlice` omits `no_other_matches`.
- Layer 6: verifier verdicts 217 supported, 21 inconclusive, 5 refuted; 4 of 5 templated questions false
  positives, all in emdash, each naming a file the verifier never opened.
- Layer 7: security macro recall 24.0%, performance 12.5%, the two lowest categories.
