# Review questions: the record behind the decisions

This page keeps the field evidence, the cost figures, the non-goals and the unbuilt investigation
design behind [review questions](../features/review-questions.md): why the engine picks data-path
questions from added lines, and how depth was meant to be added to a broad review.

## The field run behind the data-path questions (2026-11-02)

On seven kaipu-record pull requests that shipped one feature (about 24,000 added lines), Wachiman
found 2 of the 11 real Medium-or-higher bugs on the three pull requests all three bots reviewed;
CodeRabbit found 6 and Pullfrog 4. Auditors traced each miss to the batch that covered the code
([field run](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-02-field/README.md),
section "What to improve in Wachiman", items 1 to 5). Five patterns recur:

1. A destructive step (`unlink`, `rm`, "clear every other") that does not re-verify its target, or
   whose failure still drops the record that would allow a retry.
2. A read error treated as "empty" and then written back.
3. Two calls in flight at once on the same cache, map or file.
4. A probe, poll or loop whose individual calls are bounded and whose total is not.
5. Cached or deferred state written back over another writer's change.

In each case the batch's summary described the code and approved it. The model had not been asked
the question: the flow questions ask what a new action does, not what a delete is aimed at or what
bounds a wait.

## The A/B of 2026-11-03

On the five batches that held the 10 missed bugs, two runs per arm, Opus 5.5: the questions took the
bugs found at least once from 2 to 7 of 10. Invalid findings stayed at 0, and the cost per batch fell
from $0.59 to $0.52, with fewer turns. The questions were written from the same 10 bugs, so this shows
they reach their targets, not that they generalise
([A/B](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-03-data-path-questions-ab/README.md)).

## What firing costs

- Asking all five in every batch was rejected partly on cost: v1.4.0's flow questions already raised
  re-review cost from $0.27 to $0.57 on average in the field run, and those apply everywhere. A batch
  with no delete, no persisted write and no wait gains nothing from these questions.
- A batch that shows a pattern pays for the section (up to 120 words per question). On the
  kaipu-record data pull requests, 12 of 35 batches fired, with 430 words on average (192 to 687),
  which is 1.4 % of all the prompt characters those pull requests send. It also pays for whatever
  extra reading the model does to answer; that second cost is not measured.
- On the contrast set (UI, docs and CI pull requests) the triggers fired on 2 % of files.
- Each question is a hypothesis about what the model misses. Without a replay, a question that never
  finds a bug still costs on every batch that fires it.

## Reopen conditions in full

- A replay of the field-run pull requests (#478, #479, #482, #483) with these questions on finds no
  more of their real Medium+ bugs than the same engine without them. Then remove the questions that
  found none.
- Or the batches that fire cost more than the field run's per-batch average by a margin the owner sets
  before the replay (proposed: 25 %) without a confirmed finding to show for it.
- Or the firing rate on a repository's pull requests of the kind the contrast set represents (UI,
  docs, CI) climbs well above the 2 % of files measured here (proposed: above 20 %). Then tighten the
  trigger that fires.

## Known trigger misses, with their examples

- `read-error-as-empty`: a write-less config loader that falls back to defaults is deliberately not
  asked.
- `stale-write-back` misses the upgrade that produced #478's first bug (`upgradeDefaultColor`, commit
  `07a47af`): the write and the remembered value are not within its window of added lines.
- `bounded-wait` also ignores UI timing words, so a wait in a component is not asked about.
- `destructive-step` sees only calls it has a name for, and a clear call only within three added lines
  of a loop header.

## Non-goals

- Questions for patterns the field run did not show (CSS cascade, risk ordering), and the engine bug
  about merges from the base branch (items 6 to 8 of the field run's improvement list).
- Reading unchanged code in the triggers, or calling the model to classify a file.
- Changing batching, budgets or the number of calls.
- Verifying an answer: the engine checks that cited lines exist, not that the answer is true.

## Depth: investigation requested by the model, admitted by the engine (designed, not built)

### Why depth was needed (field benchmark of 2026-10-31)

Wachiman's review is broad by construction: the engine splits the diff into batches and every file is
read. On five real pull requests that breadth produced 17 valid findings for $3.28, while a
depth-first competitor produced 7 for $7.68 and still caught the most serious user-facing bug on four
of the five. Those bugs were not in files Wachiman skipped; they were in questions it never asked
("what does the existing path do before it drags this copy?"), whose answers lived in unchanged files
outside the diff ([field benchmark](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-10-31/README.md),
[critique](2026-10-31-sol-critique-risk-map-and-depth.md)).

### The design

Judgement and execution are split. The engine gathers evidence before the batch runs (candidates with
provenance and status, never a verdict). The model judges inside its batch and may return
`needs_investigation` with one concrete question, its premises and candidate files; it never decides
dollars, tools, turn counts or further calls. The engine admits work under a finite, visible policy: a
separate reserve that cannot touch the coverage budget, a maximum number of admitted questions per
review, no recursion. What is not admitted stays in the review as an open contract with its reason.
Admission was to start in observation mode: requests logged and measured before any extra call is
made. The first number to watch: how many admitted investigations end in a finding the owner confirms.

Built today: the flow questions in every batch, `contracts` with the citation check, and `confidence`
per finding. Not built: `needs_investigation`, the reserve and the admission policy, including
observation mode (`src/` has no `needs_investigation`). Open contracts are listed and nothing acts on
them.

### Rejected

- **Agent-driven depth** (the competitor's model): it finds what it looks for and nothing else, its
  spend is bounded only by a timeout, it has blind spots wherever the agent did not look, and it needs
  interactive tools the model must not have.
- **Threshold-driven depth from indicators** (fan-in, key paths, churn): a score cannot understand a
  contract; uncalibrated thresholds would have called a 14-file pull request trivial and switched the
  flow question off exactly where it was needed. The owner rejected fixed thresholds until indicators
  are measured.
- **A pass over batch summaries:** re-reasoning over conclusions that already say "correct" ratifies the
  gap instead of finding it.

### Reopen when

- Observation mode shows admitted investigations rarely end in confirmed findings, or the reserve is
  never used: the split costs more than it returns.
- Or a measured indicator predicts confirmed findings well enough that gating on it beats asking
  everywhere, on pull requests the indicator was not tuned on.

### Non-goals

Automatic resolution of anything the model investigated; a persistent code index or a hosted service;
tuning thresholds from the five benchmark pull requests alone.

## The flow-questions and evidence design of 2026-10-31, in full

Proposed on 2026-10-31 (refs [#43](https://github.com/niway-dev/wachiman/issues/43)), written on
Claude Fable 5.1 after an adversarial review by GPT-6.1 Sol and two research notes:
[harness options](2026-10-31-harness-options.md) and
[multi-language mapping](2026-10-31-multi-language-mapping-deep.md). It created the architecture
record "investigation requested by the model, admitted by the engine" (the depth section above), and
reused the trust model (budgets in the workflow, no hosted service), the two-axis labels and
[repository settings](../features/repository-settings.md) (policy read from base).

**What was built from it:** the flow questions and the failure-path question in the prompt,
`contracts[]` with a citation check, the pull request body as a claim to verify, and `confidence` on
findings ([review questions](../features/review-questions.md)); the AST layer as the
[context graph](../features/context-graph.md) (vendored tree-sitter for TypeScript, TSX, JavaScript
through the TSX grammar, and Go; its vendoring details are in the
[context-graph record](2026-12-12-context-graph-record.md)); a turn cap and a wall-clock kill per call
(`max_turns`, `call_timeout_s` in [configuration](../configuration.md)); and the subscription token
`CLAUDE_CODE_OAUTH_TOKEN` through the unmodified Claude Code binary ([providers](../features/providers.md)).
A risk map exists today in a later form ([risk map](../features/risk-map.md)); the `risk-map.json`
design below is the earlier one. Everything else below is designed, not built.

### The gap it answered

Wachiman read every file and missed the question a good human reviewer asks: what does this change do
to the running app, compared with what existed? On five real pull requests the competitor caught the
top user-facing bug on four of five by following an action to its effect; Wachiman, at 43 % of the
cost, caught 17 other valid things and none of those four. The design adds that question to every
batch, gives the model evidence to answer it (a deterministic map of what the new code connects to),
and lets the model ask for more investigation while the engine admits it under a finite budget.
Breadth stays; depth is added where the model shows it is needed, paid for from a separate reserve.

### The decisions as proposed

- **Flow questions in every batch** for each new user action or new call into existing code: what
  changes, which existing path does the same, what that path does before and after, how the result
  reaches the visible state; for state loaded once, what happens when background work finishes and on
  leave-and-return. These were the questions whose answers were in unchanged files on #464, #465, #466
  and #467 (kaipu-record). Asking is cheap; gating them on a risk score would have skipped the 14-file
  pull request. (Built.)
- **`contracts[]` in the batch output:** one entry per question, `closed` with `evidence[]` (file:line)
  or `open` with `open_question` and `candidates[]`. The engine checks shape and that every cited line
  exists; it never marks a contract true. (Built.)
- **The pull request body is a list of claims to verify,** named as such in the prompt, never a summary
  the batches inherit. "The runner is reused unchanged" was true on #467 and hid the bug. No
  model-written summary is distributed to batches. (Built.)
- **A risk map built by the engine before batching:** for each symbol the diff adds, changes or newly
  calls, its definition, references (array with `kind`), count, import edges, and new connections to
  existing code, including qualified member calls (`window.electronAPI.startFileDrag`) and literal
  channel strings. Every entry carries `provenance` (`module_scan`, `text_match`, `history`) and
  `status` (`complete`, `truncated`, `unsupported`). Candidates with provenance, not a verdict;
  textual matches are labelled textual.
- **The map is a file in the run dir** (like `pr.json`); each batch prompt inlines its slice, capped,
  with a pointer to the whole file. The model already read auxiliary files through `--add-dir`: no new
  tool, no new permission.
- **`needs_investigation` admitted by the engine** (the depth section above): at most N per review from
  a separate reserve, never from the coverage budget, no recursion; unadmitted ones stay as open
  contracts with the reason. Automatic, no manual command; `/wachi review deeply` stayed as an override.
- **Admission starts in observation mode** (requests logged in the footer, no extra call until the
  ablation says it pays): a budget cap alone does not stop the model from steering the work; the policy
  must be finite and visible.
- **Dispatch order for open contracts:** investigate now (the code is in the repository and admitted);
  else hand once to a later batch that holds the missing file; ask the author only when product intent
  or external facts are missing. Publishing every open item as a `question` would push the reviewer's
  homework onto the author.
- **`confidence` on findings** (`high`, `medium`, `low`), separate from `severity`, following CodeQL's
  split of `@precision` and `@problem.severity`. The evidence rule already forced low-confidence items
  into `question`; the field makes precision measurable by level. Severity says how bad if true;
  confidence says how sure. (Built.)
- **Harness knobs:** add `--max-turns` (it existed in Claude Code 2.1.316; to verify on the pinned
  version) and map `error_max_turns` in `terminalReason`; keep `--max-budget-usd` as the soft cap with
  the engine's hard stop; add a wall-clock kill. Two belts: harness and engine, turns and dollars. As
  designed the inputs were `batch_max_turns` (default to be set after the ablation) and
  `batch_timeout_s`; they shipped as `max_turns` and `call_timeout_s`.
- **No OpenCode adapter.** Subscription use wired later through the unmodified Claude Code binary
  (`CLAUDE_CODE_OAUTH_TOKEN` in the allowlist, `preflight()` accepting either credential) as a workflow
  input. OpenCode has no structured output or dollar cap, forbids Claude subscription use, weighs
  214 MB, and would lose `--restricted` and `--json-schema`.
- **No MCP, no new interactive tools;** engine-written context files are the channel. A Pullfrog review
  run uses four MCP tools and its server is unauthenticated on loopback; 75–90 % of its cost is
  re-reading context over 25–45 turns, not MCP. Nothing to gain for an engine that posts the review
  itself.
- **History indicators** (relative churn, change frequency and recency, co-change) are computed and
  shown, never summed into a score and never used to gate. The owner's reason: each indicator weighs
  differently per codebase; calibrate after measuring. Co-change missed the real link on #465 (shared
  API use, not co-editing).
- **Multi-language:** `git grep -nw` with extension filters is the floor everywhere; vendored
  tree-sitter WASM (web-tree-sitter 0.25.10 plus grammar files, about 5 MB for TS/TSX/Go/Python/Java/
  Rust, 12.3 MB with Kotlin and Swift) is the AST layer, TS/TSX first; ast-grep only as a dev-time
  check. Pullfrog's own impact tool is regex plus one `git grep` (parity for the floor). Measured: grep
  alone misses aliased consumers (`libraryChanged` → `onLibraryChanged`, 0 of 2) and property-named
  handlers. Tree-sitter identifies member calls and their positions. Its by-name scan also found
  zero of the two aliased consumers. Project-specific bridge logic followed the preload mapping
  from `libraryChanged` to `onLibraryChanged`, and a scan of that name found both consumers.
  See the [mapping experiment](2026-10-31-multi-language-mapping-deep.md#31-tstsx-output-real-kaipu-files).
  This reopened the zero-dependency rule (below).

### Open questions it left

1. N for admitted investigations and the size of the reserve. Default: N = 3 per review, reserve = 25 %
   of the pull request budget, both workflow inputs.
2. Whether a small classifier (TypeSafe's Jev, a hosted "System One" model returning calibrated yes/no)
   should pre-screen `needs_investigation`. Acceptable only with the consumer's own key, like any
   provider. Default: not in v1; log the data the classifier would need.
3. Where the bridge list lives (`electronAPI`, `ipcRenderer`, event names) for qualified calls. Default:
   the focus file, read from base.

Out of scope: automatic resolution of investigated threads, a persistent index, a verification pass
(deferred then; Anthropic's Code Review shows one at $15–25 per review), thresholds tuned on the five
benchmark pull requests.

### The prompt wording (illustrative), placed before `RULES`

> For every new user action, new screen state, or new call into code this part does not change, add
> one `contracts` entry: what it changes; which existing path does the same thing and what that path
> does before and after; how the result reaches what the user sees. If the state is loaded once, say
> what happens when the background work it depends on finishes and when the user leaves and comes
> back. Cite file:line for each answer. If you cannot answer from the files you can read, set
> `status: "open"` with the question and the files you would read. The pull request body is the
> author's claim; verify it, do not inherit it.

### A `contracts` entry

```json
{
  "action": "drag a ready copy from MasterCopiesPanel",
  "location": "features/prepare/components/master-copies-panel.tsx:174",
  "equivalent_path": "the ready toast's drag, export-status-cards.tsx:231-235",
  "before_after": "toast calls markCopySeen before startFileDrag; the new path does not",
  "visible_effect": "copy keeps the unseen outline and the '1 copy ready' chip after upload",
  "evidence": ["master-copies-panel.tsx:174", "export-status-cards.tsx:234", "ready-copies.ts:76"],
  "status": "closed"
}
```

As implemented, the engine checks the cited paths and line ranges against the reviewed head.
An unresolved citation preserves the entry's status, sets `evidence_checked: false`, and logs a
warning. The review groups open and closed entries in the collapsed “What the change connects to”
block and flags displayed entries whose evidence failed the check. The October draft proposed
counting `needs_investigation` requests in the footer. That feature remains unimplemented.

### The `risk-map.json` design

Built by the engine in the run dir as `risk-map.json` plus a Markdown rendering per batch.

- **Symbols:** from the diff's added and changed lines via tree-sitter (definitions with positions,
  member calls, imports); fallback `git grep -nw` of identifiers with extension filters where no
  grammar is vendored. Noise measured on kaipu with grep only: after filtering to `*.ts`/`*.tsx`,
  almost nothing wrong remains, but aliases and property-named handlers are missed; that is what the
  AST layer fixes.
- **New connections:** calls from changed lines into symbols the pull request does not define,
  including `obj.member(...)` where `obj` is in the bridge list, and string literals that match an IPC
  channel constant. For each: other call sites with the lines before the call.
- **Indicators** (shown, never scored): fan-in split into production, types and tests; relative churn;
  change frequency and recency in a bounded window; co-change partners left out of the pull request;
  key path (RISK_RULES and repository rules). In shallow clones history is `unsupported`, not zero.
- **Caps:** per-batch slice at most 16 KB with a `truncated` flag; the whole file readable by the model.

### Admission policy as designed

- Inputs: `investigation_reserve_usd` and `max_investigations` (workflow inputs).
- A request is admitted when the reserve has room, the count is below N, the candidate files exist in
  the head, and the question is not a duplicate of an admitted one.
- An admitted investigation is one extra provider call with the question, its premises, the candidate
  files and the relevant map slice, Read/Glob/Grep only, its own budget share. Its output is a
  `contracts` entry and optional findings on the original batch's files.
- Observation mode: everything above runs except the extra call; the footer reports "N investigation
  requests, 0 admitted (observation)".

### Vendoring and the dependency rule

Artefacts to vendor, with a `vendor/MANIFEST` (name, version, source URL, sha256) and a test that
recomputes hashes: web-tree-sitter 0.25.10 runtime (`tree-sitter.js` 151 KB, `tree-sitter.wasm`
205 KB, MIT) and grammar `.wasm` files from each grammar's own release (TS 0.23.2, TSX 0.23.2, Go
0.25.0, Python 0.25.0, Java 0.23.5, Rust 0.24.0; Kotlin 1.1.0 and Swift 0.7.3 later). Not the
`tree-sitter-wasms` bundle, which fails to load on current runtimes. Official `tags.scm` files are not
enough for Swift (no call captures) and Kotlin (none); those queries are Wachiman's own. The owner's
decision of 2026-10-31 amended the zero-dependency rule's reopen condition: a dependency may enter when
a measured experiment shows it improves reviews and the artefact is pinned by hash. The multi-language
note's measurements were the first such experiment; the ablation below was to be the second.

### Measurement it planned (not run)

**Ablation first** (Sol's cheapest falsifier): the affected batches of #465 and #467 at their original
heads, same model and limits, several runs each, in four arms: prompt as it was, plus flow questions,
plus risk map, plus both. Record: precedent retrieved, causal chain completed, correct finding, false
alarms, cost. This separates "the map does not retrieve the evidence" from "it does and the model
still does not ask". The map is built by generic rules with no bug names. If flow questions alone match
flow questions plus map, the mapper is not built further.

**Then the full replay** of the five pull requests in `kaipu-bench-wachi`
([review benchmark record](2026-12-12-review-benchmark-record.md)): keep the 17 valid findings, gain
the 5 Pullfrog-only bugs, stay well under $7.68. Memory written from these reviews does not count as
prior knowledge on these pull requests.

### Sources and unverified claims

- All #46x facts: the [field benchmark](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-10-31/README.md)
  and its per-pull-request files.
- `Bun.Transpiler.scan()` returns imports and export names only (verified locally, Bun 1.4.2).
- `--max-turns` existed in Claude Code 2.1.316, hidden from `--help`; not verified then on the pinned
  2.1.304. `--max-budget-usd` is soft.
- OpenCode facts and the subscription prohibition: [harness options](2026-10-31-harness-options.md),
  from the docs of the time; OpenCode V2 not checked.
- The Pullfrog MCP cost share (10–25 %) was inferred from tool-call counts, not measured.
- tree-sitter and ast-grep measurements ran on macOS arm64; Linux and the non-TS grammars were tested on
  small hand-written samples only.
- Jev: TypeSafe AI docs (introduction page) and third-party posts; the quickstart returned 404.

### Status unclear (owner to confirm)

- Whether the ablation (four arms on #465 and #467) and the full replay ever ran. No report was found
  in this repository.
- Whether the open-contract dispatch order and the `needs_investigation` admission are still planned,
  or superseded by the later [risk map](../features/risk-map.md) and [ask](../features/ask.md) work.
