# Engine fixes from the ReviewBench pilot

- **Status:** proposed (2026-12-18). Tracker: [NIW2-1000](https://linear.app/niway/issue/NIW2-1000/wachiman-spec-for-the-engine-fixes-found-by-the-reviewbench-pilot).
- **Source:** the ReviewBench test-set pilot of 2026-12-18 and its audit
  ([report and IMPROVEMENTS.md](https://github.com/niway-dev/wachiman-benchmarks/pull/97)), run on
  `main` at [c9edc4a3](https://github.com/niway-dev/wachiman/tree/c9edc4a3). Line references below were
  re-checked on `main` at `2ee29b53` (2.0.0-beta.5); none of the six commits in between touch these files.
- **Docs updated on ship:** [verify](../features/verify.md#decisions), [review core](../features/review-core.md#decisions),
  [context graph](../features/context-graph.md#decisions), [review questions](../features/review-questions.md#decisions),
  [patrol](../features/patrol.md#decisions), [repository settings](../features/repository-settings.md#decisions).

## Summary (one minute)

The pilot scored 18 of 35 high-severity findings, 92.3% grounded and 42.2% strict precision, for $24.91.
Its audit found three kinds of fix. Deterministic bugs: the lockfile check posts one alert per transitive
package (12 of the run's 29 false positives), a pure rename is described as binary and skipped, and retry
spend is merged into batch totals. An evidence gap: the verifier never opens the file a promoted question
names. Recall gaps: security, performance and cross-file contracts. Eight layers ship them cheapest first.
The deterministic fixes ship on. Every prompt change ships behind an experiment switch, off. One screening
run per switch picks candidates; only repeated paired runs and a held-out check turn a switch on.

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Lockfile alerts for an undeclared package | One `fix/security` alert per new unreachable entry, each claiming nothing depends on it | One alert per missing manifest root, naming its proven descendants; orphans, cycles and install scripts still alert |
| A file with no patch | "(no diff from GitHub: binary or too large; read the file itself)", also for a pure rename | A pure rename shows both names and asks for a routing and import check; other no-patch files get a source-neutral notice |
| Batch and squad spend in result `/2` | Retry cost folded into the batch total; lead and specialists in one figure | Additive `initialCostUsd`, `retryCostUsd`, `retryTurns`, `leadCostUsd`, `specialistsCostUsd` |
| A promoted question naming another file | The verifier sees 15 lines around the finding, marks it inconclusive, and it is posted | Behind a switch, the verifier also gets bounded snippets of the named file and may refute on a checked head line |
| Security and repeated-work risks | No data-path question covers trust boundaries or per-item work | Behind a switch, two narrowly triggered questions, measured as one intervention |
| Cross-file contracts | Zero-match bridge calls are dropped from the evidence slice; no manifest check; no obligation to trace a value end to end | Behind two switches, deterministic bridge and manifest hints, and a bounded producer-to-consumer trace rule in the existing Patrol call |
| Grammar decision in the context graph | Its reopen signal (a Python, Java or Rust PR in a benchmark set) is met and unanswered | Rewritten in place: deferred until the contract arms are measured, with a new reopen signal |

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | The lockfile parser keeps each entry's identity (its key or path, location and dependency specifications) and resolves edges per format before grouping. Alerts group proven descendants under each missing manifest root; anything whose edge does not resolve keeps its own alert; install-script and `trustedDependencies` additions always alert; the verifier bypass stays | 12 of 14 apilix alerts were descendants of two roots, and the body's claim that nothing depends on them was false. Today `LockPackage` keeps names only and `reachable` follows every entry with a matching name, which cannot prove npm nested or hoisted resolution or Bun aliases, so grouping on names alone could hide an injected package. Rejected: wording-only fix (still 14 alerts); grouping by name (hides injections that reuse a name); one file-level alert (loses per-root anchors); routing through the verifier (breaks the engine-only check in verify) | An injected package is collapsed under a root and missed, or grouped alerts are dismissed more often than per-package ones were | [verify](../features/verify.md#decisions) |
| 2 | Deterministic fixes (layers 1 to 3) ship on with no switch; prompt changes (layers 4 to 7) ship behind a `WACHIMAN_EXP_*` switch each, off by default; layer 8 turns on the arms that passed and records each flip as its own decision in the version-2 exception list | The deterministic layers correct false output and are proven by fixtures. Prompt changes can lower precision for every consumer on a beta, and a switch lets one build run each arm against a same-day control. The version-2 exceptions in repository settings are a named list, so a new default needs its own entry. Rejected: arms by commit (stacked layers confound each other, one build per arm); everything on at merge (unmeasured precision risk) | Repeated control runs disagree with each other more than the per-arm thresholds, so arms cannot be told apart at this run count | [patrol](../features/patrol.md#decisions), [repository settings](../features/repository-settings.md#decisions) |
| 3 | Contract hints (bridge signals, manifest check) enter the prompt as hints; they never become engine-authored findings | Engine-authored findings bypass the verifier, which is how the lockfile check produced 12 false positives. Hints let Patrol and the verifier confirm reachability. Rejected: engine alerts for every undeclared import (monorepo hoisting, optional plugins and build aliases) | A hint class shows zero false positives over the confirmation runs and the model ignores it in most firings; then consider an engine alert for that class only | [context graph](../features/context-graph.md#decisions) |
| 4 | Sibling callers are listed by a Patrol prompt rule (Patrol already has `Grep`), not by widening the context graph | Keeps the recorded "from changed code to what it uses, not to its consumers" decision untouched: the engine adds no consumer sweep. Rejected: extending `siblingCallers` beyond settle callees (approach D of NIW2-994; graph bytes grow on large PRs and the cap trims deep facts first); a dedicated consumer pass (approach F; rejected by context graph and patrol) | The contract-trace arm leaves at least three uncredited highs that a sibling-caller fact in the graph would have shown | [context graph](../features/context-graph.md#decisions) |
| 5 | The grammar decision's reopen signal is met (the pilot set has Java, Python and Rust PRs) and grammars stay deferred; this PR rewrites that decision in place with a new signal | The language-agnostic layers (hints and the trace rule) may recover non-TS/Go misses without vendored WASM per language. Measure them first. Rejected: adding Python, Java and Rust grammars now (vendored size and query upkeep before knowing the gain) | After the contract-trace arm, at least three uncredited highs in Python, Java or Rust PRs need a used definition the graph would have supplied | [context graph](../features/context-graph.md#decisions) (rewritten in this PR) |
| 6 | The verifier gets bounded head snippets of the file or symbol a promoted question names, resolved deterministically, and may refute a question on a checked head line; it stays inconclusive whenever evidence is insufficient; checked promotion and fail-open stay | 4 of 5 templated questions were false positives the named file disproved; dropping every inconclusive finding would also drop 15 true positives. Rejected: stop promoting (breaks the checked-promotion decision in patrol); a separate pre-verifier call (a second model stage the existing verifier already covers); forcing a verdict whenever the evidence is in the repository (an ambiguous symbol or a truncated snippet is still insufficient) | Questions refuted this way are judged correct less often than the ones kept | [verify](../features/verify.md#decisions) |
| 7 | Two new data-path questions (`auth-trust-boundary`, `per-item-work`) follow the existing question contract and are measured as one intervention under one switch | The engine-picks-questions decision already governs this. Attribution matches keywords to an obligation; it cannot prove which question caused a judged finding, so per-question effects are reported only as firing counts. Rejected: always-on specialists (the held-out admission rule in patrol); one combined question in every batch (breaks byte-identical prompts); claiming separate effects from one arm | The intervention passes but one question never fires or never leads to a finding; then measure them in separate arms before keeping both | [review questions](../features/review-questions.md#decisions) |
| 8 | A pure rename renders both names and asks for a routing, import and glob check; the no-patch notice stops naming GitHub | A rename can change routing with identical bytes (emdash `[key].ts` to `[...key].ts`), and the GitHub wording was a recorded open item in review core. Rejected: excluding renames from coverage like binaries (hides routing breaks) | A rename note leads to no finding over the confirmation runs and adds measurable turns | [review core](../features/review-core.md#decisions) |
| 9 | One screening run per arm against a same-day control picks candidates; a candidate's default flips only after two more paired repetitions (arm and control), a held-out check against its own control for recall arms, and a confirmation run of the combined configuration | The pilot is one run, and reviewer and judge both vary; the audit's next-run section asks for repeated paired evidence. Single runs are cheap enough to screen, not to decide. Tuning on the public 25 and flipping on them alone overfits. Rejected: comparing arms to the pilot (different code, includes the deterministic fixes and NIW2-992); three repetitions of every arm up front (pays for arms that fail screening); enabling independently passing arms together without testing them together | A cheaper design (one control repetition shared by every arm) gives the same decisions on two consecutive cycles | spec only (results go to the benchmark report) |

## Layers

| # | Goal | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | The lockfile check resolves entry identities and edges per format, groups proven descendants under missing manifest roots, and stops claiming nothing depends on them ([NIW2-991](https://linear.app/niway/issue/NIW2-991)) | AC1–AC5 | 🟡 Medium | the design PR |
| 2 | Result `/2` splits batch spend into initial and retry, and squad spend into lead and specialists; the summary tells a complete review with skipped files from a budget stop ([NIW2-996](https://linear.app/niway/issue/NIW2-996), part 2) | AC6–AC8 | 🟢 Low | 1 |
| 3 | A pure rename is rendered as a rename with a routing check, never as binary; the no-patch notice is source-neutral ([NIW2-996](https://linear.app/niway/issue/NIW2-996), part 1) | AC9–AC12 | 🟢 Low | 2 |
| 4 | Behind `WACHIMAN_EXP_CONTRACT_HINTS`, the evidence slice names host-bridge calls and IPC channels with zero matches outside the batch, and a pure manifest check adds `<manifest-hints>` for relative requires missing from an explicit `files` allowlist and bare imports no manifest declares ([NIW2-994](https://linear.app/niway/issue/NIW2-994), approaches A and B) | AC13–AC18 | 🟡 Medium | 3 |
| 5 | Behind `WACHIMAN_EXP_VERIFY_EVIDENCE`, promoted questions carry what Patrol could not check, the verifier gets deterministically resolved, bounded snippets of it and may refute on a checked head line, and Patrol reads other parts before calling a claim unproven ([NIW2-993](https://linear.app/niway/issue/NIW2-993)) | AC19–AC23 | 🟡 Medium | 4 |
| 6 | Behind `WACHIMAN_EXP_QUESTIONS`, two data-path questions for trust boundaries and per-item work ([NIW2-995](https://linear.app/niway/issue/NIW2-995)) | AC24–AC27 | 🟡 Medium | 5 |
| 7 | Behind `WACHIMAN_EXP_CONTRACT_TRACE`, the Patrol v2 prompt traces one value from producer to consumer, checks mocks against real declarations, anchors on code and lists sibling callers ([NIW2-994](https://linear.app/niway/issue/NIW2-994), approach E) | AC28–AC30 | 🟡 Medium | 6 |
| 8 | After the measurement: turn on the arms that passed, as recorded decisions; remove the code of arms that failed; absorb the surviving decisions into the feature docs and delete this spec | AC31–AC35 | 🟡 Medium | 7 and the measurement report |

## Open questions

None open. The owner gave the go in GSD mode on 2026-12-18, so each question became an assumption.
`Your call.` marks the ones the owner may veto.

| # | Assumption | Applied default |
| --- | --- | --- |
| A1 | Held-out set for recall flips (decision 9) | 25 PRs drawn with a fixed seed from ReviewBench PRs outside the public test set, judged offline the same way, with its own control run. If they cannot be judged offline, no recall arm flips; it stays off and the feature doc says why. `Your call.` |
| A2 | Measurement spend | Screening: five runs (control and four arms), about $80 of judge API, reviews on the subscription ($0 cash, about $25 each at list prices). Confirmation, only for arms that pass screening: two more control runs, two more runs per passing arm, held-out control plus passing recall arms, and one combined run, at most 15 more runs, about $240. So about $80 to $320 in all. `Your call.` |
| A3 | Order of the build chain | Layers 1 to 7, then [NIW2-990](https://linear.app/niway/issue/NIW2-990) (benchmark recall script), then [NIW2-999](https://linear.app/niway/issue/NIW2-999), last. Layer 8 is not launched by the chain: it starts after the measurement, which needs NIW2-990 and A2's spend. `Your call.` |
| A4 | Switch names | `WACHIMAN_EXP_CONTRACT_HINTS`, `WACHIMAN_EXP_VERIFY_EVIDENCE`, `WACHIMAN_EXP_QUESTIONS`, `WACHIMAN_EXP_CONTRACT_TRACE`, read like the existing `WACHIMAN_EXP_*` switches in `src/config.ts` (`1`, `true`, `0`, `false`; unset means off). |
| A5 | Stacking | Layers 1 to 7 stack on the design PR with `gh stack`, one PR each, in table order, although layers 2 and 3 share no code with layer 1: one sequential chain, one order, no conflicts on the golden prompts. |
| A6 | Who launches what | Each layer's build thread launches the next layer. Layer 7's thread launches NIW2-990, not layer 8; NIW2-990's thread launches NIW2-999, the last in the chain. Both are built from their tracker issue, which names their repository, with the same launch prompt and no stack on this design PR. |

## Out of scope

- [NIW2-992](https://linear.app/niway/issue/NIW2-992) (accept the exact rendered hunk label), built in its own thread. Its effect lands in
  the same control run.
- [NIW2-990](https://linear.app/niway/issue/NIW2-990) (benchmark recall script) and [NIW2-999](https://linear.app/niway/issue/NIW2-999), which live in other repositories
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
  without an edge resolved by identity; an unresolved or ambiguous edge keeps the alert.
- npm nested and hoisted entries (`node_modules/a/node_modules/b` beside a hoisted `b` of another version),
  Bun nested keys and aliases (`"alias": "npm:real@1"`), and two versions of one name.
- A diamond: one descendant pulled in by two missing roots is listed under both, never emitted as its own alert.
- A cycle with an incoming edge from a root, a cycle with none, a descendant whose parent is unchanged, and
  a root whose entry line was not added (the alert anchors on an added line or the workspace entry).
- An install script on a descendant hidden by grouping.
- A switch that is off still changes a prompt: extraction and selection changes are gated too, not only
  rendering, since a new symbol can displace an old one under the 12-symbol cap.
- The verifier refutes a genuine runtime question by citing an unrelated line (the pika `AppDelegate.swift`
  question must stay), or is pushed to a verdict on an ambiguous symbol or a truncated snippet.
- `missing_evidence` prose that names a basename shared by several files, a relative import, a quoted
  `path:line`, a symbol defined twice, a path outside the head (traversal or symlink) or a huge file.
- Extra snippets or hints crowd out existing evidence: the slice is already capped at 6 KB and stops at the
  first block that does not fit; a full slice, multi-byte text and very long lines must truncate
  deterministically with an omission marker.
- A rename note on a modified rename telling the model the bytes are identical: the "identical" wording only
  when additions and deletions are both zero.
- Literal glob characters in paths (`[...key].ts`, `(group)/page.tsx`) mangled by git or path matching.
- New questions firing on UI, docs or CI batches above the 20% bar in review questions.
- The trace rule inviting speculative symmetry complaints (a create with no delete by design): it requires a
  reachable failure.
- A consolidated finding listing sibling callers that ReviewBench's matcher credits once while splitting
  goldens per caller: track audited unique defects next to official credited highs.
- Arms that pass alone and interfere together: the combined configuration is confirmed before release.
- A median that hides a large-PR cost regression (emdash alone was a third of the pilot's spend): p90 and the
  most expensive review are limited too.
- Spend fields that do not add up: `initialCostUsd + retryCostUsd == costUsd` and
  `leadCostUsd + specialistsCostUsd == escalation.costUsd` within float tolerance.

## Acceptance criteria

Layer 1: lockfile grouping

- [ ] **AC1** The npm and Bun parsers in `src/lockfile-check.ts` keep each entry's identity (its lockfile key or path), line and dependency specifications, and resolve each dependency edge to one entry by each format's resolution rules (npm: nearest `node_modules` ancestor, then hoisted; Bun: nested key, then top level, aliases by their spec). Reachability from declared roots uses these resolved edges. An edge that does not resolve to exactly one entry is unresolved.
- [ ] **AC2** Missing manifest roots (names the lockfile records for a workspace that its `package.json` does not declare) get one alert each, anchored on the root's added entry line or else the workspace entry line, naming the manifest, the root and the count and first names of descendants reached from it by resolved edges. Among the remaining new unreachable entries, grouping runs over strongly connected components of resolved edges: one alert per component with no incoming resolved edge from another new unreachable component, anchored on its lowest added line. An entry reached only through an unresolved edge keeps its own alert. Install-script and `trustedDependencies` additions always keep their own alert.
- [ ] **AC3** No message claims that nothing in the lockfile depends on an entry; manifest-drift roots and orphans have separate, accurate wording that promises no install failure.
- [ ] **AC4** Unit tests, for both `package-lock.json` and `bun.lock`: an apilix-shaped fixture (2 roots, 12 descendants: exactly 2 alerts); an orphan with a child (1); a 2-package cycle with no incoming edge (1); a cycle reached from a root (folded into the root); a diamond under two roots; a descendant with an unchanged parent; a root whose entry line is unchanged; a descendant with `hasInstallScript` (still alerts); npm nested versus hoisted versions of one name; a Bun alias; an edge that does not resolve (keeps its alert).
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

Layer 4: contract hints

- [ ] **AC13** With `WACHIMAN_EXP_CONTRACT_HINTS` on, `extractCalledSymbols` (`src/evidence.ts`) also extracts `window.<api>.<method>`, `globalThis.<api>.<method>` and `ipcRenderer` channel calls, excluding DOM and Web builtins (`window.location`, `window.addEventListener`, and so on). With it off, extraction and selection are unchanged, so no existing symbol is displaced under the 12-symbol cap.
- [ ] **AC14** With the switch on, `renderEvidenceSlice` renders an `unmatched_bridges_or_channels` line, before the other blocks and inside the existing slice cap, for such calls with zero matches outside the batch and no definition in it; when it does not fit whole it is truncated by name with an omission count. An apilix-shaped fixture (renderer calls a bridge no preload exposes) shows it.
- [ ] **AC15** A pure `src/manifest-check.ts`, reading the head only, finds added relative requires or imports in a package whose `package.json` has an explicit `files` allowlist that does not cover the target, and added bare imports declared in no dependency field of the package or workspace root.
- [ ] **AC16** Manifest tests cover a node-postgres-shaped `files` omission, `files` globs, `exports` subpaths, workspace hoisting, Node builtins, type-only imports, test files (excluded) and dynamic requires (ignored).
- [ ] **AC17** With the switch on, a firing batch gets a `<manifest-hints>` block of at most 1 KB (at most 10 hints, then an omission count); no finding is engine-authored.
- [ ] **AC18** With the switch off, every batch prompt, in both the static-system-prompt and ordinary layouts, is byte-identical to a frozen pre-layer output, including on a fixture that saturates the symbol and slice caps; byte counts are UTF-8 bytes.

Layer 5: evidence for promoted questions

- [ ] **AC19** A promoted question carries its `missing_evidence` to the verifier as structured data, not by reparsing the posted body.
- [ ] **AC20** With `WACHIMAN_EXP_VERIFY_EVIDENCE` on, references in `missing_evidence` resolve in this order, stopping at the first that yields exactly one file: a repo-relative path token (with an optional `:line`) that `repoFileResolver` accepts; a path relative to the candidate's file; a basename that matches exactly one tracked file; a symbol with exactly one definition found by a bounded search (at most 20 results, 2 seconds, inside the head). Ambiguous or unmatched references resolve to nothing and are counted as unresolved. Files over 256 KB are not read.
- [ ] **AC21** Snippets are at most 2 per candidate and 25 lines each, centred on the cited line or definition, at most 8 KB per review in UTF-8 bytes, allocated one snippet per candidate before any second snippet, in candidate order, deduplicated across candidates (a shared snippet is sent once and referenced by both), with an omission marker when the cap cuts one.
- [ ] **AC22** The verifier prompt tells it to refute a question whose suspected failure the head disproves, with that head line as the checked `disproof`; to stay inconclusive whenever the evidence is insufficient (outside the repository, ambiguous, truncated or unread); and to check a trigger and a consequence after guards or recovery before `supported`. The Patrol v2 ledger prompt says other parts' files are readable in the head and a claim is not unproven for "other part" without a ranged read.
- [ ] **AC23** Tests: an emdash-shaped question gets its snippet and is dropped on a valid disproof; a pika-shaped runtime question gets no snippet and stays; a shared basename and a doubly defined symbol resolve to nothing; traversal and symlink escapes are refused; caps hold with multi-byte text and long lines; with the switch off the batch and verifier prompts are byte-identical.

Layer 6: security and per-item questions

- [ ] **AC24** `src/questions/auth-trust-boundary.ts` and `src/questions/per-item-work.ts` meet `DataPathQuestion` (text at most 120 words, pure `applies` over non-test added lines) and are registered, with keywords in `src/attribution.ts`, active only with `WACHIMAN_EXP_QUESTIONS` on.
- [ ] **AC25** Positive tests (optional PKCE or auth check, residual credentials, I/O or query in a loop, unconditional diagnostics work) and negative tests (tests, docs, CSS, small in-memory loops, comment-only mentions, lines over 500 characters).
- [ ] **AC26** On the UI, docs and CI fixtures each question fires on under 20% of files.
- [ ] **AC27** `src/questions/prompt-unchanged.test.ts` passes, with the switch off and with it on for non-matching batches.

Layer 7: contract trace rule

- [ ] **AC28** With `WACHIMAN_EXP_CONTRACT_TRACE` on, `reviewTaskV2` and `FLOW_QUESTIONS_V2` (`src/prompt-v2.ts`) add three bounded rules: trace one representative value from writer through guards to reader for a new mutation, adapter, bridge call, config field or parser stage, citing both ends; read the real declaration when a test casts a mock (`as any`, `as unknown as`); anchor on the code line, not a doc, and list sibling callers in the body.
- [ ] **AC29** Each rule requires a reachable failure before reporting; the added text is at most 150 words.
- [ ] **AC30** Prompt snapshot tests for on and off in both prompt layouts; off is byte-identical.

Layer 8: decide and close

- [ ] **AC31** A measurement report in the benchmarks repository records every run of "How it is measured", with per-PR wins and losses against the paired control, positive controls, median, p90 and maximum review spend, and cost per high.
- [ ] **AC32** An arm is on by default only when it met its screening and confirmation thresholds, and, for recall arms, the held-out check; the combined configuration passed its confirmation run. Each arm that failed has its code and switch removed, unless the owner keeps it for a repeat run.
- [ ] **AC33** Each new default is its own decision in the owning feature doc and an entry in the version-2 exception list in repository settings.
- [ ] **AC34** The surviving decisions are written into the feature docs named in the Decisions table (`cs-document-feature`), and this spec is deleted.
- [ ] **AC35** The changelog names every default that changed and its measured effect.

---

## How it is measured

Every run keeps the pilot's settings: `wachiman local --format json`, Claude Sonnet 5.5 at effort high,
verifier on, `$10` budget per review, two queues, the same 25 frozen PRs and base SHAs, ReviewBench at
`5aab619` with its evaluator and the Claude Sonnet 5 judge (with the adaptive-thinking compatibility setting),
and the corrected recall breakdown from NIW2-990. All runs use one engine build.

**Screening** (one run each, same day):

| Run | Switches on | Compared with | What it answers |
| --- | --- | --- | --- |
| Control | none (layers 1 to 3 and NIW2-992 are in) | the pilot, descriptively | whether the deterministic effects appear |
| Verify evidence | `WACHIMAN_EXP_VERIFY_EVIDENCE` | control | do promoted-question false positives fall without losing true ones |
| Questions | `WACHIMAN_EXP_QUESTIONS` | control | security and performance recall, as one intervention |
| Contract hints | `WACHIMAN_EXP_CONTRACT_HINTS` | control | do bridge and manifest hints lead to findings, at what precision |
| Contract trace | `WACHIMAN_EXP_CONTRACT_HINTS`, `WACHIMAN_EXP_CONTRACT_TRACE` | contract hints | does the trace rule add highs on top of the hints |

The control-versus-pilot comparison is descriptive only: it mixes the deterministic fixes, NIW2-992 and
variance, so agreement with the pilot is not a measured noise floor.

**Confirmation** (only arms that pass screening): two more runs of the control and two more of each passing
arm, paired by day. The noise floor is the spread of the three control runs. An arm passes when its mean
beats the control mean by more than that spread on its target metric and meets the thresholds below in
every pair. Recall arms then run on the held-out set against a held-out control (A1) and must show a gain
in the same direction, with no loss of grounded precision beyond 2 points. Last, one run with every passing
switch on must meet the shared thresholds against the control.

**Baseline (pilot, c9edc4a3):** 18/35 highs credited, grounded precision 92.3% (108/117), strict precision
42.2% (108/256), grounded recall 36.8% (126/342), 256 candidates (10.2 per PR), 29 judged false positives,
$24.91, median review $0.45, p90 $2.21, maximum $8.22. Security covered 11/27 (macro recall 24.0%),
performance 2/11 (12.5%).

**Expected deterministic effect in the control** (an expectation, not a measurement): lockfile alerts on
apilix fall from 14 to 2, so false positives toward 17 and strict precision toward 108/244 (44.3%); emdash
reaches 406/406.

**Shared thresholds, every arm and the combined run, against its paired control:**

- No positive control lost: node-postgres #3650 G23, apilix #12 G19, gh-copilot-review #9 G11, emdash #2 G0,
  G1 and G4.
- Credited highs not more than 1 below the control; grounded precision at least 90%; strict precision no
  more than 2 points below the control.
- Median and p90 review spend no more than 15% above the control; the most expensive review no more than 25%
  above the control's most expensive.

**Per arm, against its paired control:**

| Arm | Must show |
| --- | --- |
| Verify evidence | promoted-question false positives at most 1 of the emdash 4; the pika question kept; at least 14 of the 15 inconclusive true positives kept; supported false positives not higher |
| Questions | security or performance covered goldens higher than the control's, with at most 2 more judged false positives; firings per question reported as counts, without causal claims |
| Contract hints | no judged false positive whose text cites a hint; kept if otherwise neutral, since a hint costs bytes only when it fires |
| Contract trace | at least 2 more credited highs than the contract-hints run (target 21/35), and the audited unique-defect count reported beside the official count |

Report results with and without apilix and emdash, since one repository can drive a result.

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
- **Architecture invariant "New review behavior is opt-in."** Followed: layers 4 to 7 are off. The version-2
  exceptions in repository settings are a named list, not a blanket permission, so each default layer 8
  turns on is added to that list as its own decision (AC33).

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
  same shape as node-postgres G23; layer 4 applies it as a hint.
- No lint rule found checks that a renderer's bridge call has a preload exposure or an `ipcMain.handle`;
  Electron's docs pair `ipcRenderer.invoke` with `ipcMain.handle` and recommend narrow `contextBridge`
  wrappers ([IPC](https://www.electronjs.org/docs/latest/tutorial/ipc),
  [contextBridge](https://www.electronjs.org/docs/latest/api/context-bridge)). Typed wrappers such as
  `electron-typescript-ipc` exist because the gap is otherwise invisible. Layer 4 surfaces it as a signal.

## Evidence per layer

All figures are from the pilot audit (IMPROVEMENTS.md sections 2 to 7 and the high-severity audit) and the
tracker issues, which hold the file and line references.

- Layer 1: apilix C40 to C53; C40 matched G18, C43 a novel true positive, the other 12 novel false positives
  (`src/lockfile-check.ts` message at line 30; `LockPackage` keeps names, not keys; `reachable` at line 281).
- Layers 2 and 3: emdash cost $8.217, `stop: complete`, 405/406 files; the skipped file was an R100 rename;
  seven batches retried across the pilot. Stage totals already reconcile; only the within-stage split is
  missing.
- Layers 4 and 7: 15 of 17 uncredited highs need related files by label; several were already reported
  under another anchor (apilix C13, C32, C3; CrabTrap C2). `renderEvidenceSlice` (`src/evidence.ts:737`)
  omits `no_other_matches` and stops at the first block over its 6 KB cap.
- Layer 5: verifier verdicts 217 supported, 21 inconclusive, 5 refuted; 4 of 5 templated questions false
  positives, all in emdash, each naming a file the verifier never opened. `repoFileResolver`
  (`src/contracts.ts:168`) validates a given path; it does not resolve prose or symbols.
- Layer 6: security macro recall 24.0%, performance 12.5%, the two lowest categories.

## Verifier review

One pass by the verifier (gpt-6.1-sol, high) on commit `c7296d88` returned 12 findings; all held against the
code and were applied: repeated paired runs before any flip (decision 9), no held-out fallback (A1), entry
identity and per-format edge resolution for the lockfile (decision 1, AC1 and AC2), component-based grouping
(AC2, AC4), deterministic reference resolution (AC20), inconclusive kept for insufficient evidence (AC22),
cap allocation (AC14, AC17, AC21), off-state gating of extraction (AC13, AC18), questions as one intervention
(decision 7), control-relative and tail-cost thresholds with a combined run, explicit entries in the
version-2 exception list (AC33), and the two hint layers merged into one.
