# Plan 3 — Lean Patrol, Adaptive Patrol and verifier cost

Status: audited at `8b3da39d`. PR 3 ([PR #412](https://github.com/niway-dev/wachiman/pull/412),
`exp/lean-adversarial-patrol-v2`) implements Arm D behind operator-env `WACHIMAN_EXP_PROMPT=v2`
(explicit experimental exception to
[the opt-in rule](../features/repository-settings.md#decisions) while
measured, matching `WACHIMAN_CONTEXT_GRAPH`) and preserves the `patrol-v2` checked hunk ledger and
separate verifier non-refutation rules landed in
[PR #411](https://github.com/niway-dev/wachiman/pull/411). Plan 2 (Codex and Gemini adapters) is
independent of Arm D. PR 4a implements engine-orchestrated Arm E, then PR 4b qualifies native Arm F.
PR 5 records verifier and held-out evidence and proposes promotion only when the gates pass. The
[master plan](2026-12-05-adaptive-patrol-and-prompt-redesign.md) owns the benchmark protocol.

## PR 3 — Arm D and cost Issues 2–3

Build on the Plan 1 layout with `WACHIMAN_EXP_PROMPT=v2` and the opt-in context graph. Keep
the released Patrol unchanged with the switch unset. Keep the schema, citations, severity/topic/
confidence values, coverage, thread replies, base instructions and both own-prompt modes intact.

1. Reduce repeated prose and the invitation to file minor doc or test nits. Keep false
   assertions, misleading documentation and UI behavior in scope when they support a substantive
   defect or a required review task.
2. Start from the changed hunk and enclosing scope. Use the graph when it covers the callee
   or shared state. Read the missing premise using ranged reads and targeted search, and widen
   when the evidence calls for it. For unsupported languages, graph errors or truncated context,
   keep targeted reading available and communicate incomplete coverage. Preserve the
   [context graph decisions](../features/context-graph.md#decisions)
   defaults, provenance and LSP isolation.
3. Ask for a concrete state/input sequence, observable consequence, exact file and line,
   and the guard checked before reporting. Clarify that ADR findings concern violations of
   accepted decisions. Keep the engine's existing rule that an uncertain high-severity finding
   can become a question while retaining severity. A new severity policy requires an explicit
   decision and engine-level tests.
4. Keep asking for `contracts`, `risk_facts` and `judgement`. Reduce prose and only populate
   entries supported by evidence. `contracts` drives the walkthrough in `ask`, open contracts
   in the review and both result formats. `risk_facts` contributes to the risk level and facts.
   `judgement` drives Needs a person. Both feed PR Confidence through the risk map; a full
   GitHub Confidence run also needs `claim_assignments`. History stores the result and a
   future `ask` can read it. An inactive Confidence flag cannot authorize dropping these data.

Use six short prompts for the existing gap kinds:

- Outside the diff — Check the contract of the callee, store, registry or configuration.
- Between steps — Check check-then-act, ordering, stale overwrites and shared state.
- Partial failure — Trace which state remains after an interrupted or failed operation.
- External rules — Check redirects, limits, identifier rules and callback ordering.
- UI control and handler — Follow enabled/visible controls through to action and focus.
- Part and whole — Check truncation, priority, dedupe and key identity across sources.

Acceptance: pin the flag-off prompt bytes, verify the untrusted-content boundary and `</diff>`
defusal across v2 single-string and split calls, and compare Arm D against a **matched-base control
at one pinned engine SHA** (identical provider, model, effort, mode, `WACHIMAN_CONTEXT_GRAPH`,
`WACHIMAN_CONTEXT_LSP` and `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT`, toggling `WACHIMAN_EXP_PROMPT`
alone — never mixed with historical `0f4e6cd` runs or separate graph changes). Exercise absent,
partial and complete graph contexts, both result schema formats (`/1` and `/2`), the risk renderer,
claims, threads, `patrol-v2` hunk ledger, history-to-ask and the existing coverage and confidence
rules.

## PR 4a — Arm E and cost Issue 4

> Status: `src/squad/` ships on by default (`WACHIMAN_ADAPTIVE_SQUAD`; see [adaptive squad](../features/adaptive-squad.md)) and `WACHIMAN_EXP_ADAPTIVE_PATROL` does not exist. Whether Arm E is replaced by the squad or still planned is for the owner to confirm. Prompt v2 is the default now, not opt-in.

Run a shared deterministic pre-gate before scheduling the Lead or reserving specialist spend.
Use the same predicate for estimation and execution. The initial eligible set is a small
explicit allowlist of documentation paths, inspecting all changes and both names of a rename.
Reject missing patches, symlink, submodule or mode changes, and config, workflow, instruction
and ambiguous paths. Tests, code line counts and absent async/lock/API keywords alone cannot
establish triviality. Passing the gate disables specialists and sends that batch through Arm D's regular review.
One total review call is expected only for eligible single-batch cases without extra passes.

1. **Lead Triage** uses the annotated diff and context graph. Disable all file/search tools at the
   adapter. Preserve structured output. If the adapter cannot enforce tool-less input, the arm
   is unavailable there. Start with a target of one or two turns, capped at six turns and
   `$0.20` soft spend on the qualified provider. Use immediate findings only where given
   evidence proves them. Return a danger signal and leads with a stable id, one of the six
   surfaces, a falsifiable hypothesis, relative start paths, symbols and a yes/no question.
   Treat missing graph coverage as unknown. Do not claim full-file coverage based on hunks,
   and route required deeper coverage through the existing review/retry semantics. Request the
   normal report fields when the supplied data supports them. If the Lead cannot produce the
   coverage, report data or thread replies required by the caller, budget and run the regular
   review path for the affected work. Record that work in the estimate and result.
2. **Specialist dispatch** validates leads and their paths, deduplicates them and picks at most
   three **across the PR** in a stable order. A large change cannot grant each batch a new
   allowance of three. Make the dispatch decision after the Leads needed for that selection
   report. Reserve funds before dispatch and return unused reservations at settlement. A
   specialist proves or refutes one hypothesis with relative head citations. Its tools must
   stay within the same qualified read scope. A lead that fails or has no room is recorded.
   Preserve usable output from completed work. Retries cannot redispatch a settled lead.
3. **Merge** with the current `dedupeFindings`, citation validation and source attribution.
   Preserve its severity and source union behavior. Deduplication is by path, line and topic.
   Count duplicates that span lines or topics separately in the benchmark before considering
   a semantic merge. Keep the findings contract, stored formats, coverage and separate verifier
   behavior intact. Do not label an incomplete assessment as clean.

### Budget and cache

`batch_budget_usd` is currently a soft per-call cap. The original example of `$0.20 + 3 × $0.25`
reserves `$0.95`. For this experiment, reserve at most $0.75 of Lead and specialist work per batch, reduced
by the configured batch cap or available run room when either is lower. At the default
allocation the specialists share at most `$0.55` after the `$0.20` Lead reservation. Respect per-call start floors and omit the lower-ranked leads if the allocation
cannot fund them. Estimate the worst admissible schedule for the whole PR, including other
review passes, and preserve the existing reserves, ledger and coverage behavior. Compare the
estimate to available room for GitHub before the first call. Local mode warns and continues under
the [review budget ADR](../features/room-gate.md#decisions).
A failed or killed call with incomplete usage is charged at its reservation for accounting.
Treat provider overshoot as possible. Record the incomplete work and stop launching when out of room.

The Lead's tool inventory and schema differ from the Specialist's. Shared Wachiman bytes
alone cannot warm the Specialist's Anthropic cache. Measure any cache reuse before pricing it
into the experiment. Measure total calls, skipped specialists, wall time, cost and coverage.

## PR 4b — Arm F

Begin with Claude native `--agents` under the existing restrictions. Use the same pre-gate and
lead rubric. For eligible docs disable the dispatch tool before the call. For other changes
require an observable, enforceable count of at most three specialists per PR and a reservation
covering the parent and children. A concurrency limit alone is insufficient. If a provider
cannot enforce the limits or declare unsupported requests before spending, keep that native
arm disabled. Never treat an engine fallback as native benchmark evidence.

Require an actual child in the mock to verify its tool allowlist, scratch/head path bounds,
credential isolation, absent auto-loaded instructions, count, timeout and cost. For native
runs the parent holds the dispatch tool and may not be able to enforce a distinct tool-less
Lead phase. Record that difference in the experiment. Separate accounting and isolation evidence
by adapter and version.

## PR 5 — Cost Issue 5 and the benchmark funnel

The verifier stays opt-in. Replay the same saved findings, citations and snapshots at matched
settings with Sonnet and Opus after authorization. Count true defects wrongly refuted, false
positives removed, inconclusive and unreached findings, and per-call and total costs. The
promotion gate is zero new refutations of true defects, with recall and precision reported
alongside the savings. Preserve proof validation and explicit model selection.

Start with unit, golden, fake-provider and mock isolation tests. Cover zero, one and three
specialists, a fourth rejected lead, mixed and multi-batch changes, missing graph data,
invalid leads, restart/retry, stopped providers, unknown usage and unreviewed coverage.
A mock should prove the zeros even when the model emits leads. Spending begins only when
authorized for a costed stage. Run the one-change cache and docs probes first, then the
`fresh4` screen and the blind held-out confirmation in the master plan. Freeze and record the
prompts, arms, cases, prices and success criteria at each stage.
