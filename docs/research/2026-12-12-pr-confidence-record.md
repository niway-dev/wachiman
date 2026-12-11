# PR Confidence: attacks, prior art, statistics and unbuilt slices

This record holds the evidence behind the [PR Confidence](../features/pr-confidence.md) feature
doc: the two adversarial attacks on its design, prior art, the trial statistics, the parts designed
but not built, and the open questions. User-facing rules are in the
[PR Confidence reference](../pr-confidence.md). Design of 2026-11-11, issue #181.

## Where the code differs from the design

- The design was recorded as "not implemented"; slice 2a (claims, unexplained files, grade,
  description block, reset step) has shipped, off by default.
- The design marked "every A" as trial; the code marks A and A- as trial (`src/fidelity/grade.ts`),
  and the reference agrees with the code.
- The design said the count of judged pull requests is shown. The block renders it, but nothing
  supplies it (`judgedAGrades` is always 0): see judgement recording below.
- The design's grade table did not list "spend ceiling stopped", "text too long" or "turn or time
  limit" under `cannot say`; the code and the reference add them.
- The design reset the block on "every run of the review job"; the shipped step runs on pushes
  (`synchronize`) only, since an open or ready-for-review run has no older letter to clear.

## Weak points and what was done

Two attacks by GPT-6.1 Sol at high effort (2026-11-11), each given only the claim and the facts to
hold against, never the reasoning behind it. Their briefs and replies are kept unchanged in
[the attacks record](2026-12-12-pr-confidence-attacks-record.md).

Facts the attacks held against: the reviewer's best Martian F1 was about 48; an audit of 85 of its
reported "false positives" found 40% real defects, 55% minor and 2% wrong; the verifier was then
off by default; baseline cost about $0.48 per pull request; one developer, whose coding agents
write code and pull request bodies under the developer's account and rewrite whole bodies.

### The first design and attack 1

The first design was a **merge-readiness grade**: A (a person needs to read nothing more), B (look
at up to three named places), C (review the whole change), plus `cannot say`, from four inputs
(risk level, open findings by severity, whether each finding passed the verifier, coverage). The
named places were checkboxes in the description; ticking them was the human check, answered by a
no-model run on the description edit. A was claimed safe to skip reading from day one.

Attack 1's nine weak points, with the containment it proposed:

1. A can certify a missed defect: launch A as advisory, in shadow mode, with human review until the
   eligible subset has evidence.
2. Valid risk-fact coordinates do not establish low risk: a narrow eligibility allowlist; unsupported
   change kinds ineligible for A.
3. The four inputs cannot establish freshness or authorize an acknowledgment: bind results and
   acknowledgments to the exact head SHA, review generation and checklist.
4. Full coverage is undefined for incremental review: `cannot say` when completeness cannot be
   established, or a complete final review before A.
5. The description is an unreliable channel: keep authority in the review record; the description
   is a disposable projection.
6. B promises bounded work without bounded uncertainty: reserve B for justified bounded tasks.
7. Description edits change the claim without changing the code: invalidate verification on a
   substantive edit.
8. The `edited` event covers a human tick, not every state transition: reconcile inside the
   publishing run.
9. "Skip reading" changes the product's no-approval promise: keep the result advisory.

It listed twelve hidden assumptions (among them: an edit under the developer's account identifies
a human, though agents use that account; three inspections bound the remaining work; industrial
precedents transfer), six better alternatives (shadow grading with independent human review; a
narrow enforceable allowlist; routing without a readiness verdict; commit-bound acknowledgments
beside the review record; a separate readiness policy with required checks; full human review of
agent-written behavioral changes) and seven conditions that would change its mind (an explicit
safety target, representative shadow results, validated eligibility, a verifier contract, proven
lifecycle behavior, bounded B obligations, an explicit replacement of the non-verdict promise).
The design was replaced by the fidelity grade.

### Attack 2

On the fidelity grade, six weak points (likelihood and evidence as the attacker stated them):

1. An A can certify an incomplete account: an agent writes "update cache behavior" and maps an
   accidental expiry change to it. Containment: independent acceptance criteria; broad claims must
   not qualify.
2. Existing coordinates do not prove a claim: test with seeded, correctly cited false
   confirmations; describe A as model-assessed evidence coverage.
3. Thirty clean pull requests cannot justify stopping review (see the statistics below).
4. Partial and incremental reviews can manufacture completeness: fail closed on incomplete coverage.
5. The sensitive-change cap rests on an unvalidated detector: a money change in a utility path whose
   fact is never proposed or is dropped. Containment: treat invalid risk evidence as unresolved.
6. Plus signs and the block overstate durability: bind evidence to commit and claim digest; show
   separate evidence rows rather than additive plus signs.

Five hidden assumptions (extraction captures omissions; allowed exceptions cannot hide behavior;
"no open finding" means adequate investigation, not a depleted budget; the trial represents future
traffic; A- questions have defined severity), three alternatives (a coverage report without a
grade; narrow unattended rules; risk-directed review plus random audits), and what would change its
mind: a frozen implementation that fails closed, survives seeded counterexamples and shows an
independently audited false-A rate below a predefined threshold.

### What was taken

| Weak point | Answer |
| --- | --- |
| A can certify a missed defect | Positive evidence (claims, unexplained files); the trial keeps a person reading |
| Low risk from incomplete facts | Fail closed; high risk caps at B; dropped facts lower A to A- |
| A stale grade after a push | A no-model step resets the block before the push wait, in both the reusable workflow and the copy template; a run overtaken during the 180 s wait stops before spending, so the reset cannot live in the review. A draft push or `review_on_push: false` starts no job and resets nothing; there the commit stamp is the signal |
| Incremental coverage | Only full reviews are graded; open question on a final full pass (review-loop record) |
| The description is an unreliable channel | It mirrors the review body, the record |
| Three places may not bound the work | No cap on the attention list; a human check never turns B into A |
| Description edits change the claim | Partly: callers start no run on `edited`; the digest makes it detectable, nothing updates the block |
| Events from the Actions token start no run | The block is written inside the reviewing run |
| "Skip reading" changes the promise | Reading never stops; the grade approves nothing |
| The same agent writes code and claims | `vague` and the no-claim C; the issue's criteria as intent is out of scope and a reopen signal |
| Coordinates do not prove a claim | Accepted and stated in the block's wording |
| 30 clean pull requests | Trial with the bound shown; reading becomes sampled, never stops |
| Plus signs overstate proof | Each proof stays a visible row; CI is out of scope |

## Why 30 is not enough

With 0 serious misses in 30 judged pull requests, assuming independence and that the owner catches
every miss, the miss rate is below about 9.5% at 95% confidence (`trialBound`, `1 - 0.05^(1/n)`).
Showing a rate below 1% needs about 299. The design restarts the count when the reviewer model or
prompt changes materially; that restart is not built.

## Designed, not built

- **Recording the owner's judgement** (with slice 3). Default design: a pull request comment
  convention that the dashboard reads from GitHub, because GitHub mode never writes the local
  history; the alternative was a local command. Until it exists `judgedAGrades` is never fed.
  Reopen: the owner starts judging A-graded pull requests.
- **The human check** (slice 2b): a reply in a Wachiman thread opened at each place needing
  attention, recorded against the commit, shown beside the grade and never raising it. Threads,
  because GitHub does not let an author approve their own pull request and the owner's pull requests
  open under their own account (Approve was rejected). Needs thread follow-up proven in a real
  workflow. Today "Your check: pending" is a placeholder. Reopen: thread replies have run in a real
  workflow and the owner wants the check.
- **Plus signs** (slice 2c): one plus on A per extra countable proof, the first being the verifier
  trying to refute each claim and failing; each proof a separate visible row. Needs the verifier to
  judge claims, not only findings. The block says the refutation check was not performed. Reopen
  to drop them (keeping the rows) if plus signs are read as more proof than the rows behind them.

## Open questions

- **What ends the trial?** No miss rate was named. Default: read every A-graded pull request until 30
  are judged, then one in three at random. Unconfirmed.
- **Where is the judgement recorded?** See above.

## Cost ceiling

The claims step adds one call per full review, capped at $0.15. The design's ceiling: no more than
15% over the weekly Martian run's cost per pull request before the change (baseline about $0.48).
The 15% was a proposal, not a measurement, and the Martian run with the claims step is not
recorded.

## Block layout

The designed block: heading "PR Confidence", a GitHub alert with the letter and a one-line reason,
a stamp "Reviewed at `<sha>` · full review · Your check: pending", an evidence table (claims
verified, unexplained changes, refutation check, sensitive paths), "Your attention" with permalinks
at the reviewed commit, verified claims in a collapsed section, and a footer saying it measures
whether the diff does what the pull request says, not code quality. Not verified when designed:
whether GitHub renders a heading inside an alert in a pull request description.

## Prior art

Researched 2026-11-11.

- Macroscope Approvability auto-approves low-risk pull requests behind gates, with a preview mode
  (<https://docs.macroscope.com/approvability>).
- Anthropic sets an approval tier from the change with a classifier and binds an approval to one
  commit (<https://claude.dev/blog/solving-code-review-at-anthropic/>).
- Meta's Diff Risk Score is trained on incident history
  (<https://engineering.fb.com/2025/08/06/developer-tools/diff-risk-score-drs-ai-risk-aware-software-development-meta/>);
  its auto-land system chains gates, rules, the score and an LLM review
  (<https://arxiv.org/abs/2605.30208>).
- Stated model confidence is partly calibrated at best (<https://arxiv.org/abs/2305.14975>,
  <https://arxiv.org/abs/2306.13063>); neither paper tests code review.
- GitHub keeps at most 100 edits of a description
  (<https://docs.github.com/en/communities/moderating-comments-and-conversations/tracking-changes-in-a-comment>).
- CodeRabbit writes its summary into the description at a placeholder
  (<https://docs.coderabbit.ai/pr-reviews/summaries>).
- Round caps (Macroscope CLI, Anthropic, Cursor Bugbot) are in the
  [review loop record](2026-12-12-review-loop-record.md#round-cap-prior-art).

## Failures the design guards against

Risks, not incidents: an A on a missed defect; a broad claim covering an unintended change; a
confirmed claim on a line that exists but does not prove it; a grade from one commit shown after a
failed, cancelled or capped review of the next; a stopped run producing a grade; a sensitive change
whose risk fact was dropped; the block removed by an agent rewrite; text edited after the review
(partly covered); Wachiman reading its own block as the claim; an agent answering the human-check
thread with the owner's account; an agent marking findings `wrong` to make the loop converge; a loop
that never ends or says "converged" after fix commits only; a corrupt index breaking `history`.

## Acceptance criteria of slice 2

Fixture tests: two confirmed claims plus one unexplained file give B naming it; without it, A
marked trial; nothing checkable gives C with the reason; a `money` fact gives at most B; a ceiling
stop gives `cannot say`; text outside the markers is byte-identical and a second run replaces the
block; a body holding the block yields the same claims; a run cancelled during the push wait leaves
`cannot say` for the new commit. Not recorded as done: on the weekly Martian run, cost per pull
request under the ceiling and F1 inside earlier runs' spread.

## Build order

1 loop; 2a claims, grade and block; 2b human check; 2c plus signs; 3 index and dashboard (to show the
trial count). Slices 1, 2a and 3 shipped; 2b, 2c and judgement recording did not.

What each slice needed, and why it sat where it did:

| Slice | Needs | Why there |
| --- | --- | --- |
| 1. Loop | Finding id in result `/2`; the `loop` subcommand; the skill | Nothing to calibrate; most pieces existed (history, verdicts, `--agent-prompt`) |
| 2a. Claims, unexplained files, grade, description block | A claims step; a new result field; a description writer | The evidence must exist before the letter means anything |
| 2b. Human check in threads | Thread follow-up running in a real workflow (thread replies were then unimplemented, and thread follow-up had not run in one) | Depends on work not yet field-proven |
| 2c. Plus signs | The verifier judging claims, not only findings | Extra proof on top of 2a |
| 3. Index and dashboard | Loop rounds and grades recorded | Shows the trial count |

## Provenance

One design (2026-11-11, written on Claude Fable 5.2, tracker issue #181) created three feature
areas at once: PR Confidence, the [review loop](../features/review-loop.md) and the
[local store](../features/local-store.md). It amended the [risk map](../features/risk-map.md) (a
grade reads the map; the map stays "not a verdict") and the history decision whose first reopen
condition the loop met ([history](../features/history.md)). The loop and store parts are recorded
in their own feature docs and the [review loop record](2026-12-12-review-loop-record.md). The design
left a merge with the usage dashboard design open (see [Designed, not built](2026-12-12-spend-report-record.md#designed-not-built-usage-and-spend-by-model-from-github-data)); it is settled: the local index reads the ledger
day files and the spend report ([local store](../features/local-store.md)).

## Out of scope

- Approving, requesting changes, blocking, branch protection.
- Publishing the grade as a GitHub check run. Noted for later: it would bind the grade to a commit
  natively and show it in the pull request list.
- A cross-repository list of pull requests waiting for the owner.
- CI results as proof: the engine reads no checks, CI is usually still running when the review
  posts, and it would need a no-model run when CI ends.
- The linked issue's acceptance criteria as the source of intent.
- Per-rule check agents; anything for running agents on another machine.

## Sources

Code references in the design were collected on `origin/main` at `fd99401` and re-verified for this
record on 2026-12-12. The $0.48 baseline and Martian F1 came from the benchmarks repository's
`martian/history.md` and were not re-read. The verifier's default was unsettled when designed; it is
on by default with Claude Code since version 2 ([verify](../features/verify.md)).

## Status unclear (owner to confirm)

- **README sentence owed.** The design said the README's "What it will not do" gains a sentence
  when this ships: the grade is information; it approves nothing and blocks nothing. The grade has
  shipped (off by default) and the README has only the generic "does not approve, request changes,
  gate a merge". Confirm whether to add it now or when the trial ends.
- The trial-end rule and where judgements are recorded (issue #181) are unresolved, so the trial
  count can never move.
- Whether the Martian cost and F1 check for the claims step is still owed.
- **The tracker looks stale.** Issue #181 (the umbrella) and #183, #184 and #185 (slices 1, 2a and
  3) were still open on 2026-12-11, last updated 2026-11-12, although those slices shipped. Close
  them, or keep #181 open for slices 2b and 2c.
- **An open pull request contradicts the design.** PR #221 (`wachiman local --confidence`, idle
  since 2026-11-13) edits the removed design and adds PR Confidence to local runs, which the design
  put out of scope. Close it or reopen that scope.
