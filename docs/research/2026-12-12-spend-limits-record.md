# Pricing a review before spending: the record

This page keeps the evidence, the first form of the gate, the room gate's evidence and rejected
alternatives, the unbuilt format routing and the provenance behind the decisions "Price the whole
review before spending; the gate is the room" and "The skip names what lifts it, and the operator
approves one head" in [room gate](../features/room-gate.md), and behind
[spend limits](../features/spend-limits.md), including the version 2 daily limits and fuses. The user rules (estimate, room, comment, approval) are in
[costs.md](../costs.md#the-room-gate).

## Why price before reviewing

The example that prompted the gate was
[pingdotgg/t3code#28845](https://github.com/pingdotgg/t3code/pull/28845): +46,074/−12,632 lines in
606 files. Macroscope refused it before reviewing ("would cost an estimated $35.38, which exceeds
your per-review limit of $15.00").

Wachiman started reviewing it. It spent up to `budget_usd` ($3) on the riskiest batches, listed the
rest as not reviewed, and with partial resume the next pushes would have continued until
`auto_budget_usd` ($6) stopped them. On a pull request this size that is about a tenth of the change,
chosen by a path heuristic, paid in full, and presented as a review. The owner judged that worse than
saying up front that the pull request is too large and what it would cost.

The budgets bound what a run spends; nothing bounded what a run would need to spend to be complete.
Those are two questions and need two settings.

The per-batch figures (mean cost of one batch call at high effort): Sonnet $0.32 (42 batch calls,
single batches $0.20 to $0.58, not tracking line count, so a flat figure per batch is as good as a
per-line one on this data), Opus $0.50 (66 rows), Haiku $0.28 (21 calls). The data comes from a
handful of repositories; another codebase, a lower effort, retries and the verifier move the real
figure. Sources are listed in `src/estimate.ts` and [costs.md](../costs.md#the-estimate).

Consequences accepted at the time: a pull request above the gate costs one runner job of a few
seconds and one comment, no model call, and its author learns why there is no review and what it would
cost. Lowering the error needs more measured runs. The verifier, the PR Confidence claims call and
thread replies are not estimated: they are small and bounded by their own budgets.

## The first form: a fixed dollar gate (replaced)

As accepted on 2026-11-12, the gate was a setting, `size_gate_usd` (then `AGENT_REVIEW_SIZE_GATE_USD`),
default $6, a finite number above 0. The effective gate was never below what the run might spend:
`max(size_gate_usd, budget_usd)` for `/wachiman review` and
`max(size_gate_usd, min(budget_usd, auto_budget_usd))` for an automatic run, because a run that may
pay for the whole estimate should get the whole review. Around it:

- The comment asked for one change: set `budget_usd` to 1.5 times the estimate, rounded up, then
  comment `/wachiman review`; for automatic push reviews also raise `auto_budget_usd`.
  `size_gate_usd` was for an owner who wanted another gate without raising a run budget.
- No unlimited value: every setting was a number, so a typo could not become unbounded spend.
- Between the run budget and the gate nothing changed: the run got a partial review, resumed on the
  next push.
- The gate was checked before the ceiling, so a skip never posted the "Automatic reviews paused"
  notice.
- `wachiman local` printed one warning line when the estimate passed `max(size_gate_usd, budget_usd)`
  and continued.
- An owner who had `budget_usd` above $6 already had the gate at that budget.
- Asking in the pull request before reviewing was rejected: anyone who can comment could approve
  spending the owner's key, and it needed new authority rules.

Why it changed (details in the next section): the
[room gate](../features/room-gate.md#decisions)
replaced the fixed gate with the room the run may spend, skipped the partial review between budget
and gate, checks the ceiling first, and lets the operator approve a budget for one head with
`--budget N --head` (`src/engine.ts`). `size_gate_usd` was removed in v2.0.0 and is ignored with a
notice (`src/config.ts`); the local warning threshold is now `budget_usd` less the reserves
(`src/local.ts`). The 1.5 margin survives in `approvalBudget` (`src/engine.ts`).

## The room gate: evidence and alternatives

Decided on 2026-11-21 and shipped in 1.22.0 ([room gate](../features/room-gate.md)). It amended the
first form above in its gate, what happens above it, the one input that lifted it, the no-unlimited
rule, the partial review between budget and gate, re-reviews and the ceiling, local runs, and the
rejected alternative "ask in the pull request before reviewing". It built on the per-pull-request
ceiling ([spend limits](../features/spend-limits.md)) and on partial resume
([incremental review](../features/incremental-review.md#decisions)). Tracker: NIW2-910. Design: the
[budget gate spec](../specs/2026-11-21-budget-gate-design.md).

**The defect.** The first gate was never lower than what a run may spend and kept a partial review
for every estimate between the run budget and the gate. With the defaults of the time (`budget_usd`
$3, `size_gate_usd` $6), a pull request estimated anywhere from $3 to $6 started a review it could not
finish.

**Pull request 287** ([niway-dev/wachiman#287](https://github.com/niway-dev/wachiman/pull/287)) showed
the cost: 312 files, 16,384 changed lines, 95% from one formatter commit. It was estimated at $5.76,
below the $6 gate, so it started with $3. The
[run](https://github.com/niway-dev/wachiman/actions/runs/44953987894/job/136997919290) spent $3.15,
reviewed 138 of the 312 files, and four of its twelve calls produced nothing. The estimate was nearly
twice the room, so the partial review was close to certain before the first call, and nobody decided
to pay for it.

**Why asking in the pull request came back.** The first gate rejected it because anyone who can
comment could approve spending the owner's key. That objection is about who approves, not about
asking: only the configured `operator` may start a review from a comment (`comment` in
`src/engine.ts`), and `/wachiman review --force` already let that one login spend past a ledger limit.

**What the decision set, as written** (current state in the feature doc):

- The gate is the room: `min(budget_usd, room left in auto_budget_usd)` for an automatic run,
  `budget_usd` or the approved budget for the operator's, never more than the ledger grants, less the
  verifier and memory-matching reserves `reviewChange` takes first. The PR Confidence claims call was
  later added to the reserves (`batchRoom`). The first gate came before the ceiling; the ceiling now
  comes first, and `ceilingRoom` keeps its $0.05 threshold.
- The ledger check was new in `review`: before it, only thread replies and answers refused a grant
  that was too small (`grantTooSmall` in `src/engine.ts`).
- `approve_max_usd` was a new reusable-workflow input, default $20. The no-unlimited rule of the first
  form, under which the largest a run could spend was `budget_usd`, became: `budget_usd` or the
  approved `N`, itself at most `approve_max_usd`.
- The budget is soft: a provider call can finish above its cap (the partial-resume record has $3.10
  against $3, [review on push record](2026-12-12-review-on-push-record.md); pull request 287 spent
  $3.15 against $3), so the comment says the run may pass the approved figure by about one call.
- `size_gate_usd` no longer gated: it was still accepted so existing callers did not fail, ignored,
  and logged in one line, with removal promised for the next major. v2.0.0 removed it: the workflow
  input no longer exists and the variable is ignored with one notice (`removedSettingNotices` in
  `src/config.ts`; [upgrading.md](../upgrading.md#upgrading-from-v1-to-v2)).
- Local runs still never refuse; the warning threshold became `budget_usd` instead of
  `max(size_gate_usd, budget_usd)`, because `size_gate_usd` no longer meant anything.

**Rejected alternatives, in full.**

- Keep the partial review between the budget and the gate (the first form). It reads the riskiest
  batches. Above the room the review is likely partial, and at about 1.4 times the room (the
  estimate's error) nearly certain; pull request 287 got less than half of its files, paid in full.
  The owner accepted losing the borderline reviews that would have finished, because the operator can
  approve each with one command.
- Approve by reaction, or by any OWNER, MEMBER or COLLABORATOR. Wider than the existing authority: a
  member who is not the operator cannot start a review, and membership is not a delegation of the
  owner's key.
- Approve by editing `budget_usd` in the workflow only. It works and stays possible, but it is a
  commit to the shared workflow for a one-off review.
- Drop or group formatting-only changes before estimating. Proposed with a syntax-tree comparison that
  matched 299 of the 312 files of pull request 287. The owner rejected it: a change that looks like
  formatting can still break something, and the model reads everything it is asked to review. The
  gate, not a filter, bounds the cost. Commits the repository itself lists as formatting were to be
  read by a cheaper model instead (next section, designed, not built).

**Consequences accepted.** With the defaults of the time, every pull request estimated above $3 got a
comment and no review until the operator approved or a smaller change was pushed; estimates between $3
and $6, partial reviews before, were skipped. (`budget_usd` defaults to $10 since v2.0.0.) The estimate
keeps its error of about ±40%, so a run that passes the gate can still end partial and is resumed. More
pull requests read `blocked` with `review_missing` in `wachiman pr-state`.

**Non-goals:** filtering files by content (formatting, whitespace or syntax-tree equality); letting
anyone other than the operator approve spend; a monthly or per-repository limit, or a change to any
budget default.

**Reopen when** (as written): owners report that skipping estimates between the run budget and the old
$6 gate loses reviews they wanted, or the estimate is shown off by more than 40% on several pull
requests near the room.

**The first layer of the same spec, also built: stop paying for calls that cannot work.** On pull
request 287, batches 8, 10 and 11 started with $0.24, $0.18 and $0.06 of room and stopped on their
budget at $0.26, $0.25 and $0.27; the retry of batch 11 cost $0.27 and produced nothing ($3.150325 over
twelve calls). Then a batch started with $0.05 (`MIN_BATCH_USD`) and every batch with gaps was retried
except after a timeout or its own refusal, so a budget cut was retried. Built since:

- A batch starts only with its start floor left: 0.6 times the model's per-batch mean, never below
  $0.05 (`batchStartFloor` in `src/estimate.ts`; about $0.19 on Sonnet then). Why: the cheapest first
  turn on pull request 287 cost $0.17, so $0.05 buys nothing. It removes batches 10 and 11 of that run;
  batch 8 would still run. A batch below the floor while others run waits for room and is reported as
  not reached only when none comes back. *Reopen when:* (proposed) the per-batch figures change, or
  batches that start at the floor still end with nothing.
- A call cut on a budget that was the run's own remaining room is not retried; one cut at the full
  per-call cap (`batch_budget_usd`) still is (the `roomCut` rule in `src/engine.ts`). Why: a
  room-limited retry meets the same limit with less room, while a cap-limited retry gets a fresh cap.
- The partial-review comment states the counts on one line ("Reviewed 138 of 312 files. Not reviewed:
  174 (…)" for pull request 287, where the 312-file list was unreadable) with the per-file list folded
  under "Files not reviewed" (`src/review-format/render.ts`); the hidden partial marker of incremental
  review is built separately and did not change.
- The spec released each layer as `release: direct` with a changelog line for the behaviour change, no
  flag, because the old partial path was the defect. The spec's remaining layers (the `linguist-generated` exclusion, open pull
  request 297, and the routing below, open pull request 299) keep the spec open.

## Designed, not built: format routing by `.git-blame-ignore-revs`

Proposed on 2026-11-21, building on the room gate and the estimate; tracker NIW2-910; design in layer
4 of the [budget gate spec](../specs/2026-11-21-budget-gate-design.md). Nothing of it is on `main`
(no `format_model`, nothing reads `.git-blame-ignore-revs` in `src/`, `.github/`, `scripts/` or
`templates/`). It is built on the open
[pull request 299](https://github.com/niway-dev/wachiman/pull/299) (branch
`feat/niw2-910-ignore-revs-model`, last updated 2026-11-26); layer 3 of the same spec (exclude files
`.gitattributes` marks `linguist-generated` or `linguist-vendored`, read from the base) is on the open
[pull request 297](https://github.com/niway-dev/wachiman/pull/297).

**Context.** A formatter run produces a change too large to review at the normal price, and no review
tool tells formatting from behaviour on its own: CodeRabbit filters by configured paths, Graphite by
`linguist-generated`, GitHub hides whitespace only on screen. The owner decided that formatting
changes are still read, because a formatting change can break something. Repositories already name
their formatting commits in one standard place, `.git-blame-ignore-revs`, read by
`git blame --ignore-revs-file` and by GitHub's blame view. Pull request 287 adds its own (commit
`6d7822f` lists the formatter commit `a639481`); with that list, 286 of its 322 changed files were
touched by the formatter commit and by no other commit of the pull request.

**The design.**

1. The marker is `.git-blame-ignore-revs`, read from the pull request's head, because the formatting
   commit and its listing usually arrive in the same pull request. Lines are full or abbreviated
   commit hashes; `#` starts a comment. No commit-title convention is read.
2. A file goes to the cheaper model only when every commit of the range that touches it is listed. A
   file also changed by an unlisted commit is reviewed as today, with its whole diff. Nothing is
   dropped: every file is read by a model.
3. The cheaper model is an input, `format_model` (default Haiku, effort low), a new reusable-workflow
   input. It reviews those files in their own batches, planned apart from the rest. The review lists
   them under their own line ("reviewed by `<model>`: changed only by commits in
   `.git-blame-ignore-revs`").
4. The estimate prices each group with its own model's per-batch figure; the room gate compares the
   sum with the room.
5. Local runs do the same, from the working tree's `.git-blame-ignore-revs` and the range under review.
6. From the spec's layer 4: a file over 1 MB, not a regular file, or in a shallow clone goes to the
   main model; a renamed file goes to the main model; sensitive names (`.github/`, `CLAUDE.md`,
   `AGENTS.md`, `.wachiman.yml`, `.gitattributes`, `.git-blame-ignore-revs`) and `paths` rules win.

**Rejected:** detecting formatting by comparing syntax trees (rejected by the owner with the room gate:
equivalence checks miss real changes such as parentheses, moved directive comments and data formats);
a commit-title prefix such as `style:` (not a standard any tool reads; `.git-blame-ignore-revs` is);
skipping the listed files (the owner wants them read; only the price changes).

**Consequences.** The author of a pull request decides which of its files get the cheaper model, by
listing a commit; it lowers the review depth of those files, never removes them. The saving is not
measured: the per-batch figures above put Haiku at $0.28 and Sonnet at $0.32, both at high effort;
layer 4 was to measure Haiku at low effort on pull request 287 and record the figure in
`src/estimate.ts` before the estimate uses it.

**Non-goals:** detecting formatting commits that are not listed; reading `blame.ignoreRevsFile` from
git config, or any file other than `.git-blame-ignore-revs`.

**Reopen when:** the measured cost of a low-effort Haiku batch is not clearly below a Sonnet batch, or
listed commits are found to carry behaviour changes that the cheaper model missed.

## Version 2: daily limits and fuses

Decided with version 2 (proposed 2026-12-06, accepted 2026-12-09, tracking issue
[niway-dev/wachiman#423](https://github.com/niway-dev/wachiman/issues/423)). Before it, 1.x controlled
cost with hard per-run gates and small budgets ($0.75 per batch, $3 per review and $6 per pull request,
as the [K9 units record](2026-12-12-k9-units-record.md) notes). Two things changed:
the [usage log](../features/usage-log.md) is always on, so every run's cost is measured, and a per-run
gate that guesses is less useful than a measurement plus a limit by day.

- `max_daily_runs` (default 20, `0` unlimited) counts the automatic pull request runs of the repository
  since 00:00 UTC through the GitHub API with the job token, and skips the next one with a short notice.
  It fails open with one warning. `/wachiman review` and `--force` bypass it. It needs `actions: read`,
  which the caller templates now grant; a caller without it fails at startup, because the reusable
  workflow's jobs declare it and a called workflow cannot hold a permission its caller lacks.
- `WACHIMAN_LOCAL_DAILY_BUDGET_USD` is an optional cap for `wachiman local`, read from the usage log:
  exit 3 when it is spent, a warning when the log cannot be read.
- The per-run budgets stay as fuses against a runaway with larger defaults (`budget_usd` 10,
  `auto_budget_usd` 20, `batch_budget_usd` 1.5). They are no longer how a team controls spend; the fuses
  are larger on purpose so a runaway is bounded and a normal pull request is never skipped for cost.
- "Measure everything": the usage log records every run and the footer shows the cost by phase. The
  estimates in `src/estimate.ts` are unchanged, because no measurement separates light batches from code
  batches. Measuring cost per catch of the new default on production reviews was a non-goal: the data
  did not exist.

Rejected: counting daily runs in the hosted ledger (a service call for every run; the GitHub API
already knows how many runs started, and it is the consumer's own data); a daily limit that fails closed
(a GitHub outage would stop every review, and a limit that protects money should not turn an unrelated
error into a silent stop).

What the code counts (2026-12-12): `runsStartedToday` in `src/engine.ts` asks for the `pull_request`
runs of the running workflow created since the start of the UTC day, minus this one. It counts workflow
runs, not reviews, so a run that Wachiman later skips still counts. It applies only inside GitHub Actions.

## Status unclear (owner to confirm)

- Format routing and the `linguist-generated` exclusion: open pull requests 299 and 297 were last
  touched on 2026-11-26. Merge, close, or park them as "designed, not built"? If they are closed, layers
  3 and 4 of the budget gate spec move here as designed, not built, and the spec is deleted.
- Should format routing be on by default (as pull request 299 builds it) or opt-in under
  [the opt-in rule](../features/repository-settings.md#decisions)?

## Provenance

Accepted on 2026-11-12 by the owner, branch `feat/review-cost-gate`. Out of scope at the time: a
monthly or per-repository limit (the daily and weekly ledger now exists, [spend ledger](../features/spend-ledger.md)),
a change to any budget default, editing the skip comment after a later review passes, and refusing or
prompting locally.

The room gate was decided on 2026-11-21 (proposed then, built and shipped in 1.22.0), tracker
NIW2-910; format routing was proposed the same day and is not built.
