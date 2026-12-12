# PR Confidence: the two attacks, unchanged

The two attacks behind [PR Confidence](../features/pr-confidence.md), kept as they were written on
2026-11-11. What was done with each weak point is in the
[PR Confidence record](2026-12-12-pr-confidence-record.md#weak-points-and-what-was-done). Only the
links in each opening note were repointed and the headings outside the fenced text were demoted by
two levels; the briefs and replies are otherwise unchanged. Attack 1 had no title; attack 2 was
titled "Weak points of the fidelity grade".

## Attack 1: the merge-readiness grade

> **Working record, attack 1 of 2, 2026-11-11.** Behind the spec
> PR Confidence, a review loop and a local store (absorbed into [PR Confidence](../features/pr-confidence.md) and [its record](2026-12-12-pr-confidence-record.md)).
> GPT-6.1 Sol at high reasoning effort was given only the claim and the facts it had to hold
> against, never the reasoning behind it, and was asked where the claim is weak. It attacked the first design: a merge-readiness grade from A to C.
> The reply below is unchanged. That design was replaced: the grade became a measure of fidelity, attacked in [attack 2](#attack-2-the-fidelity-grade).
> What was done with each weak point was in the spec, section 7, and is now in the [PR Confidence record](2026-12-12-pr-confidence-record.md#weak-points-and-what-was-done).

<details>
<summary>Brief sent to the attacker</summary>

~~~text
Someone is confident in the claim below. Your job is to find where it is
weak. Do not balance it with its strengths and do not soften findings.
Do not edit, create or commit any file; reply with the document as your final message only.

Claim:
After every review of a pull request, an AI code-review tool ("Wachiman") can publish a merge-readiness grade as one of three letter tiers (A: a person needs to read nothing more; B: a person must look at up to three named places; C: a person must review the whole change), plus a fourth "cannot say" state. The grade is computed by a pure engine function, never stated by the model, from four inputs the review already produces: a path-and-fact risk level (low/medium/high), the open findings by severity, whether each finding passed a verifier, and review coverage. The tool writes the grade and the named places as a marker-delimited block inside the PR description (mirroring the review body, which stays the record), each named place as a markdown checkbox; the developer ticking the checkboxes is the "human check", and a no-model run triggered by the description edit recomputes and answers. With A restricted to "risk level low + no open finding + full coverage + verifier ran", grade A is trustworthy enough to skip human reading from the first day, without any calibration data, for a solo developer whose PRs are mostly written by coding agents.

Facts it must hold against (verified or assumed):
- (verified, repo docs) The tool runs as a GitHub Action with the default GITHUB_TOKEN, and also as a local CLI. No hosted service, no queue, no server-side state: both are explicit non-goals. State between runs lives in an HTML marker inside the posted review.
- (verified, the [risk map](../features/risk-map.md) feature doc) The risk level is `low|medium|high`, computed by a pure function from path rules plus "risk facts" of a closed kind list, each with path and line; facts whose path/line do not exist are dropped; the model never states a level; unreviewed files make the level a floor ("at least"). Thresholds are uncalibrated and the feature has never run against a real model or in a real workflow.
- (verified, the [risk map](../features/risk-map.md) feature doc + README) Current documented promises: "The map is not a verdict: it approves nothing, blocks nothing and sets no check status" and "It never approves, requests changes or blocks a merge".
- (verified, ADR 0011/0012) The tool re-reviews on every push, incrementally, with a per-PR automatic spend ceiling (default $6); a run can stop at the ceiling or at a depth cap before reviewing everything.
- (verified, benchmark notes) On the Martian benchmark the reviewer's F1 is roughly 48 (best run), i.e. it misses a large share of known bugs; an audit of 85 of its "false positives" found 40% real defects, 55% minor, 2% wrong.
- (verified, ADR 0009) The engine reads the PR description as the author's claim to verify.
- (verified, GitHub docs) PR descriptions keep an edit history capped at 100 revisions (original + latest 99); users with write access can delete a revision's content. GitHub does not let a PR author approve their own PR.
- (verified, owner workflow) One developer is the only user. PRs are opened under the developer's own GitHub account by coding agents, which routinely rewrite the whole PR body (e.g. `gh pr edit --body`). Other bots (CodeRabbit) also review the same PRs and may write into the description.
- (verified, research) No published tool shows an outcome-calibrated LLM-stated percentage. Meta's Diff Risk Score is a model trained on incident history; Meta's auto-land system (RADAR) chains eligibility gates, rules, the score and an LLM review. Anthropic's internal process: a classifier sets a risk tier from the change; low tier needs no human once automated review is green; approval covers one specific commit.
- (assumed) The developer will tick checkboxes honestly and only after looking.
- (assumed) A `pull_request: edited` workflow event fires on a checkbox tick in the description and can run a job with no model call.

Write a Markdown document with these sections:
1. Weak points, most serious first. For each: what breaks, the concrete
   scenario (inputs, state, sequence) in which it breaks, how likely it is,
   the evidence that would confirm or rule it out, and one way to fix or
   contain it.
2. Hidden assumptions the claim needs to be true.
3. Alternatives that beat the claim, and under which conditions.
4. What would change your mind: the observation that would make the claim
   safe.
Mark what you know versus what you infer. Say so if you found nothing
serious; do not invent weak points to fill the list.
~~~

</details>

---

### Review: merge-readiness grades for Wachiman

**The claim fails at its central promise: the proposed inputs do not establish that an A-rated change is safe to merge without human reading.** A pure function makes the decision reproducible; it does not establish that the evidence supporting it is sufficient.

**Evidence labels:** **Known** means supplied as verified in the brief, or supported by the linked GitHub documentation. **Assumed** means explicitly assumed in the brief. **Inferred** identifies a consequence or hypothetical failure scenario. No repository implementation was inspected; scenarios below are counterexamples to the design claim, not reports of observed bugs.

#### 1. Weak points, most serious first

##### 1. A can certify a missed defect

**What breaks:** The rule treats “the reviewer found nothing” as sufficient evidence that a human need not read anything.

**Known:** The risk thresholds are uncalibrated. The feature has not run against a real model or workflow. The supplied benchmark demonstrates substantial detection limitations. F1 around 48 does **not** establish a particular recall rate or the defect rate among A-rated PRs.

**Concrete scenario — inferred:**

1. A small change touches a path classified as low risk.
2. It introduces a behavioral bug that the model neither reports as a finding nor represents as a risk fact.
3. Every changed file is processed, satisfying full coverage.
4. The verifier runs successfully but has no finding concerning that bug to verify.
5. Inputs are `low`, no open findings, full coverage, verifier ran.
6. The engine emits A, and the developer skips reading the defective change.

A verifier that checks reported findings cannot recover an unreported defect merely by running.

**Likelihood:** Credible and unquantified. Detection failures are established; their frequency inside the proposed A subset is unknown. That missing conditional rate is exactly what the safety claim needs.

**Evidence to confirm or rule out:** Independently adjudicate representative A candidates, including missed defects, downstream failures and serious near misses. Measure defects among A candidates rather than aggregate reviewer performance.

**Containment:** Launch A as an advisory eligibility result in shadow mode. Require human review until the eligible subset has evidence supporting an explicitly accepted residual risk.

##### 2. Valid risk-fact coordinates do not establish low risk

**What breaks:** The risk engine can receive incomplete but structurally valid evidence and output low risk.

**Known:** Risk facts use a closed kind list. Nonexistent locations are dropped. Unreviewed files make the risk level a floor.

**Concrete scenario — inferred:**

A change in an ordinary helper alters tenant isolation through a caller elsewhere. The changed lines exist, but the model fails to identify the security implication, or the implication does not fit the fact taxonomy. Path rules do not elevate the file. All changed files were processed, so the unreviewed-file safeguard does not apply. The engine returns low risk.

Location validation proves that a cited line exists. It does not prove that all consequential facts were identified.

**Likelihood:** Plausible for cross-file behavior and unfamiliar code. Its frequency is unknown because the classification has not been evaluated in operation.

**Evidence to confirm or rule out:** Test risk classification against independently labeled historical changes, especially incidents in paths that appear routine. Measure consequential changes incorrectly classified low.

**Containment:** Start with a narrow eligibility allowlist backed by enforceable properties. Treat unsupported change kinds and unresolved behavioral dependencies as ineligible for A.

##### 3. The four inputs cannot establish freshness or authorize human acknowledgment

**What breaks:** Identical grading inputs can describe both a current review and an obsolete review. The proposed function cannot distinguish them without additional context.

**Concrete scenario — inferred:**

1. Commit H1 receives A.
2. An agent pushes H2.
3. The new review is pending, fails, or stops at the spend ceiling.
4. The description still displays H1’s A.

A related sequence leaves three checked boxes from H1 in a rewritten description for H2. An honest developer checked the old change; nobody checked the new one.

Neither sequence requires dishonest checkbox use.

**Known:** Pushes trigger incremental reviews, and reviews can stop early. The proposed inputs do not explicitly include the reviewed head SHA, current head SHA, or acknowledgment identity.

**Likelihood:** Concurrent pushes and interrupted reviews are normal workflow conditions. Whether they produce false readiness depends on safeguards the claim does not specify.

**Evidence to confirm or rule out:** Exercise pushes during review, delayed completion, cancellation, failed publication and checkbox preservation across commits. Demonstrate that old results cannot be interpreted as readiness for the current head.

**Containment:** Bind review results and acknowledgments to the exact head SHA, review generation and checklist contents. Check currentness before publication and at the decision point. An old grade must remain visibly historical.

##### 4. Full coverage is undefined for incremental review

**What breaks:** “All files reviewed” can be true while the current change has never been reviewed as a coherent whole.

**Known:** Wachiman reviews incrementally and can stop at a spend or depth limit.

**Concrete scenario — inferred:**

H1 changes a parser and receives review. H2 changes its caller, invalidating an assumption used during the parser review. The incremental run reviews the caller and retains the parser’s previous coverage. Every file now has a reviewed flag, but nobody examined the current interaction.

A second failure arises if processing a file counts as coverage despite truncation or incomplete analysis.

**Likelihood:** Plausible whenever coverage is accumulated across runs. It is not established that the implementation makes either mistake.

**Evidence to confirm or rule out:** A precise coverage definition and tests covering dependency changes, rebases, truncation, skipped files, depth limits and budget exhaustion. Show what invalidates previously earned coverage.

**Containment:** Track coverage against content versions and review assumptions. Use “cannot say” when completeness cannot be established. If reliable incremental invalidation is unavailable, require a complete final review before A eligibility.

##### 5. The PR description is an unreliable acknowledgment and publication channel

**What breaks:** A marker-delimited block has no exclusive writer. Valid output can disappear, regress or acquire stale checkboxes through ordinary edits.

**Known:** Coding agents routinely replace the whole description. Other bots may write there. Description history is capped and revision content can be deleted. The posted review remains the intended record.

**Concrete scenario — inferred:**

An agent reads the body before Wachiman updates it. Wachiman publishes a new checklist. The developer checks one item. The agent then replaces the body using its older copy, restoring an earlier grade or checklist.

Markers identify a region; they do not prevent this lost update.

The review record may preserve what Wachiman published. It does not automatically preserve which checklist the human acknowledged.

**Likelihood:** Material in this owner’s stated workflow because full-body replacement already occurs. Collision frequency is unmeasured.

**Evidence to confirm or rule out:** Run interleaved edits by Wachiman, the developer and a body-rewriting agent. Check whether stale blocks are rejected, missing blocks become unknown, and acknowledgments remain associated with the correct review.

**Containment:** Keep authoritative grading state in the existing review record. Treat the description as a disposable projection. Record acknowledgments separately with their exact review and commit identity; never reconstruct authority solely from checkbox text.

##### 6. B promises bounded human work without establishing bounded uncertainty

**What breaks:** At most three named places does not establish that those places contain everything a human needs to inspect.

**Concrete scenario — inferred:**

A PR has no findings but elevated risk from a behavioral change spanning several files. The engine selects three locations. The developer honestly inspects them and ticks the boxes. A consequential assumption remains in a fourth location.

Even one checkbox can conceal unbounded work: “verify all callers” names a place while requiring broad review.

**Known:** The proposed risk input is a level. A level alone does not identify the locations responsible for that risk. Findings supply locations only for detected findings.

**Likelihood:** Plausible for changes whose risk comes from interactions rather than isolated defects. The claim supplies no rule proving that three places suffice.

**Evidence to confirm or rule out:** Define how B locations are selected, what each inspection must establish, and how the engine detects dependencies outside those locations. Independently review B candidates for material omissions.

**Containment:** Reserve B for independently justified, bounded review tasks. Use C when required human judgment spreads beyond them. Completing B should record “requested inspections acknowledged”; it must not imply A’s stricter conditions became true.

##### 7. Description edits can change the author’s claim without changing the code

**What breaks:** A no-model handler cannot generally revalidate a changed natural-language claim.

**Known:** Wachiman reads the PR description as the author’s claim to verify.

**Concrete scenario — inferred:**

Wachiman reviews a PR whose description says “changes display formatting.” An agent later rewrites it to claim “also preserves backward compatibility.” The same edit preserves checked boxes. A handler recomputes from existing risk, findings and coverage and republishes readiness without assessing the new claim.

There is also a feedback risk if Wachiman’s generated grade and checklist become part of the author claim on the next review.

**Likelihood:** Plausible because whole-body rewrites are routine. It depends on whether the implementation separates generated output from substantive author text.

**Evidence to confirm or rule out:** Tests distinguishing checkbox-only edits, generated-block edits and changes to substantive claims. Verify that generated output is excluded from the author-claim input.

**Containment:** Permit no-model acknowledgment only when the substantive author claim is unchanged. Invalidate claim verification after substantive edits and require review before restoring readiness.

##### 8. The event assumption covers a human tick, not every state transition

**What breaks:** The workflow cannot rely on every description update triggering a follow-up run.

**Known:** GitHub documents that `pull_request: edited` events caused by the repository’s `GITHUB_TOKEN` do not create workflow runs. A human edit is a different case. [GitHub workflow-trigger documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)

**Concrete scenario — inferred:**

Wachiman writes or repairs its description block using `GITHUB_TOKEN`, expecting the resulting edit to invoke the acknowledgment/reconciliation handler. No run starts.

Conversely, an edit under a user credential may trigger the handler even when it was a coding agent rewriting the body rather than a human acknowledging an item.

**Likelihood:** The token-trigger suppression is deterministic where applicable. Whether it breaks this design depends on its event dependencies.

**Evidence to confirm or rule out:** A real workflow exercise covering human ticks, token-authenticated writes, agent edits and CLI publication. Verify which paths execute reconciliation directly.

**Containment:** Reconcile within the publishing run rather than depending on its own edit event. Explicitly configure human-edit handling, distinguish meaningful changes, and provide a CLI path that performs the same validation.

##### 9. “Skip human reading” changes the product’s approval promise

**What breaks:** The proposed meaning contradicts the existing documented boundary.

**Known:** Current documentation says the map is not a verdict and approves nothing. A means a person needs to read nothing more.

**Concrete scenario — inferred:**

An A-rated PR introduces a defect. The developer skipped reading because that is the advertised meaning of A. The absence of a GitHub approval or blocking check does not change the fact that Wachiman supplied the decision to dispense with review.

**Likelihood:** Certain at the level of product semantics if A retains the claimed meaning.

**Evidence to confirm or rule out:** An explicit policy decision replacing the existing promise, defining what readiness covers and the residual risk the owner accepts. Renaming the grade does not resolve its behavioral meaning.

**Containment:** Keep the result advisory, or deliberately adopt and validate an approval policy. Do not present the existing non-verdict promise and the proposed A promise as compatible.

#### 2. Hidden assumptions the claim needs to be true

- **A candidates have sufficiently few serious missed defects.** No supplied evidence establishes that conditional rate.
- **Reviewing every changed file captures consequential interactions.** File coverage alone does not establish this.
- **Low risk means low consequence even when the model omits facts.** Coordinate validation cannot establish completeness.
- **“Verifier ran” has meaningful semantics when there are zero findings.** Invocation alone supplies no negative evidence.
- **Verifier errors cannot erase real findings.** If verifier rejection removes findings, its false negatives could improve the grade incorrectly.
- **The grade is current for the exact merge candidate.** Freshness requires identity and lifecycle checks beyond the four summarized inputs.
- **Human acknowledgments survive edits without transferring to different work.** Honest checking does not prevent stale checkbox reuse.
- **An edit under the developer’s account identifies human action.** Coding agents use that same account.
- **Three inspections bound the remaining review obligation.** A numerical cap on locations does not establish this.
- **All non-A combinations have defined behavior.** High risk with no findings, verifier failure and partial coverage need explicit outcomes.
- **The solo developer’s accepted risk has been defined.** Being the only user does not establish that agent-written changes are safe to leave unread.
- **Industrial precedents transfer to this tool.** The supplied precedents include historical outcome training, eligibility gates or commit-specific approval. They do not validate these four inputs.

#### 3. Alternatives that beat the claim, and under which conditions

| Alternative | When it beats the claim |
|---|---|
| **Shadow grading with independent human review** | At launch, when neither risk thresholds nor the A subset have outcome evidence. It measures the exact promise before relying on it. |
| **A narrow, enforceable no-human-review allowlist** | When eligible changes have mechanically checkable boundaries, such as constrained generated output. Eligibility need not depend on the reviewer successfully noticing every risk. |
| **Review routing without a readiness verdict** | When the immediate need is to direct attention. Wachiman can name useful inspection locations without claiming all remaining uncertainty is contained there. |
| **Commit-bound acknowledgments stored alongside the review record** | When agents and bots rewrite descriptions. This preserves the existing no-service architecture while making the description a projection rather than authority. |
| **A separate readiness policy combining current review, required checks and explicit eligibility gates** | When the owner actually wants to delegate merge decisions. Review summaries alone cannot establish all merge prerequisites. |
| **Full human review for agent-written behavioral changes** | While the proposed unattended subset remains unvalidated, particularly where consequences or dependencies are difficult to bound. |

#### 4. What would change my mind: the observation that would make the claim safe

**The first-day, no-calibration promise cannot be established by observing that the engine follows its rules.** The disputed question is whether those rules admit consequential defects.

I would reconsider an operationally bounded version after observing:

1. **An explicit safety target:** the owner defines acceptable residual risk and excluded consequences.
2. **Representative shadow results:** independent review of A candidates demonstrates that serious missed defects fall within that target, with uncertainty reported.
3. **Validated eligibility:** low-risk classification and coverage hold against representative historical defects, cross-file changes and incremental-review invalidation.
4. **A verifier contract:** zero findings, verifier failure and verifier disagreement have defined, conservative meanings.
5. **Proven lifecycle behavior:** real workflow exercises show that pushes, canceled runs, body rewrites and reordered completions cannot transfer a grade or acknowledgment to another revision.
6. **Bounded B obligations:** independent review confirms that the named inspections actually contain the remaining human review task.
7. **An explicit replacement for the non-verdict promise:** documentation matches the authority the tool is asking the developer to delegate.

Until then, A establishes only that **the available review outputs satisfied a policy**. It does not establish that skipping human reading is safe.

## Attack 2: the fidelity grade

> **Working record, attack 2 of 2, 2026-11-11.** Behind the spec
> PR Confidence, a review loop and a local store (absorbed into [PR Confidence](../features/pr-confidence.md) and [its record](2026-12-12-pr-confidence-record.md)).
> GPT-6.1 Sol at high reasoning effort was given only the claim and the facts it had to hold
> against, never the reasoning behind it, and was asked where the claim is weak. It attacked the second design: a grade for how faithful the diff is to what the pull request says.
> The reply below is unchanged. The first design and its attack are in [attack 1](#attack-1-the-merge-readiness-grade).
> What was done with each weak point was in the spec, section 7, and is now in the [PR Confidence record](2026-12-12-pr-confidence-record.md#weak-points-and-what-was-done).

<details>
<summary>Brief sent to the attacker</summary>

~~~text
Someone is confident in the claim below. Your job is to find where it is
weak. Do not balance it with its strengths and do not soften findings.
Do not edit, create or commit any file; reply with the document as your final message only. Keep it under 900 words.

Claim:
An AI code-review tool ("Wachiman") can grade every pull request for fidelity: how much proof there is that the diff does what the PR says and nothing else. The grade is computed by a pure engine function, never stated by the model. A: every claim taken from the PR title and body is marked confirmed by the model with a path and line that the engine checks exist; every changed region is assigned to a claim or is explained by a fixed rule (tests of a confirmed claim, lockfiles, generated files, formatting-only changes); no open finding. A plus sign is added per extra countable proof (CI tests passed; a second model call tried to refute each claim and failed). A-: as A, but with listed questions the engine could not settle. B: a claim is unconfirmed or a change is unexplained; the grade names where to look. C: the PR does not say what it changes, a claim is contradicted, or a blocker is open. A change touching a sensitive kind (auth, money, data migration, irreversible) is capped at B. During a trial the developer still reads every A-graded PR and records whether the grade was right; after 30 A-graded PRs with no serious miss, A becomes a sound basis for that developer to stop reading A-graded PRs. The grade is shown in a marker-delimited block in the PR description, rewritten on every review from the review body (which is the record) and stamped with the reviewed commit.

Facts it must hold against (verified or assumed):
- (verified, code) Today the engine only tells the model in the prompt that the PR title and body are the author's claim to verify. No output lists claims, their status, or which change serves which claim. The engine does not read CI results.
- (verified, code) Reviews run in batches of files; each batch is a separate model call that sees the PR metadata. A separate verifier call per PR exists and judges findings (supported / refuted / inconclusive); it is off by default.
- (verified, code) A risk map already exists: closed fact kinds (data-migration, irreversible, auth, money -> high; concurrency, public-contract, config-or-ci -> medium; dependency -> low) plus path rules; facts whose path or line do not exist are dropped; thresholds are uncalibrated and it has never run in a real workflow.
- (verified, benchmark notes) The reviewer's best F1 on a public code-review benchmark is about 48; an audit of 85 of its reported "false positives" found 40% real defects, 55% minor, 2% wrong.
- (verified, owner workflow) One developer is the only user. Coding agents write both the code and the PR title and body, under the developer's GitHub account, and routinely rewrite the whole PR body. The same developer directs those agents.
- (verified, repo docs) No hosted service, no queue, no server-side state. The tool runs as a GitHub Action with the default token and as a local CLI. It re-reviews on every push, incrementally, under a per-PR spend ceiling, and a run can stop before reviewing everything.
- (verified, measured) Baseline cost is about $0.48 per PR.
- (verified, GitHub docs) PR description edit history is capped at 100 revisions.
- (assumed) The developer judges trial PRs honestly and reads them fully.
- (assumed) PRs are small to medium (tens to a few hundred changed lines) and arrive at several per day.

Write a Markdown document with these sections:
1. Weak points, most serious first. For each: what breaks, the concrete
   scenario (inputs, state, sequence) in which it breaks, how likely it is,
   the evidence that would confirm or rule it out, and one way to fix or
   contain it.
2. Hidden assumptions the claim needs to be true.
3. Alternatives that beat the claim, and under which conditions.
4. What would change your mind: the observation that would make the claim
   safe.
Mark what you know versus what you infer. Say so if you found nothing
serious; do not invent weak points to fill the list.
~~~

</details>

---

#### 1. Weak points, most serious first

“Known” below means supplied as verified; scenarios and likelihood judgments are inferences unless stated otherwise.

##### 1. An A can certify an incomplete account of the change

**Break:** Fidelity to an agent-written description does not establish fidelity to the developer’s intent.

**Scenario:** An agent implements a requested cache change and accidentally changes expiration behavior. It writes “update cache behavior,” then maps both changes to that claim. The reviewer confirms the broad claim; every region is assigned; A follows despite an unintended regression.

**Likelihood:** Plausible and recurrent given the known workflow: agents write both code and descriptions. Frequency is unmeasured.

**Evidence:** Compare grades against developer-authored acceptance criteria fixed before implementation, including deliberately vague descriptions.

**Containment:** Require independently stated acceptance criteria and explicit exclusions. Broad claims must not qualify merely because they accommodate every change.

##### 2. Existing coordinates do not prove a claim

**Break:** The pure engine computes a deterministic grade from fallible semantic judgments. Checking that cited lines exist validates coordinates, not entailment, completeness, or absence of side effects.

**Scenario:** “Retries preserve ordering” cites a real retry loop. The model confirms it while missing concurrent completion elsewhere. Tests exercise sequential execution. A second model repeats the same assumption.

**Likelihood:** Unknown. The supplied benchmark establishes fallibility, but its F1 cannot estimate the false-A rate.

**Evidence:** Seed plausible, correctly cited false confirmations and measure how often the complete grading process awards A.

**Containment:** Describe A as model-assessed evidence coverage. Permit unattended acceptance only for narrowly defined behaviors backed by executable checks or independently calibrated review.

##### 3. Thirty clean PRs cannot justify stopping review

**Break:** The trial supplies insufficient evidence about serious misses.

**Scenario:** All 30 trial As are judged correctly. Even assuming independent, representative PRs and perfect human detection, zero misses leaves a one-sided 95% upper bound of approximately **9.5%** on the per-PR miss probability. Correlated PRs or changing models weaken the inference further.

**Likelihood:** The statistical insufficiency is certain; the actual miss rate is unknown. Honest, complete reading does not guarantee detecting every defect.

**Evidence:** Predefine “serious miss,” an acceptable rate, and confidence level; then collect representative outcomes and delayed defect discoveries.

**Containment:** Keep randomized human audits and reset calibration after material changes. Under the same ideal assumptions, demonstrating a rate below 1% requires approximately 299 clean observations, not 30.

##### 4. Partial and incremental reviews can manufacture apparent completeness

**Break:** “Every changed region” requires a complete, current inventory across batches and pushes. That mechanism does not exist in the supplied current output.

**Scenario:** A push changes a caller and helper in separate batches. Each looks correct locally; their interaction fails. Alternatively, the spending ceiling stops the run before the helper is reviewed, while earlier confirmations remain available for grading.

**Likelihood:** Partial completion is explicitly possible; interaction failures and stale evidence are plausible but unmeasured.

**Evidence:** Test budget exhaustion, cross-batch contradictions, and pushes invalidating previously confirmed claims. Require an accounting of every region against the exact reviewed snapshot.

**Containment:** Fail closed on incomplete coverage. Revalidate dependent evidence after changes and perform a PR-wide consistency assessment before awarding A.

##### 5. The sensitive-change cap depends on an unvalidated detector

**Break:** A guaranteed B cap cannot rest on uncalibrated model facts and path rules.

**Scenario:** A generic utility change alters monetary rounding. Its path does not look financial; the model omits the money fact or cites an invalid location. The fact is dropped, and the cap never activates.

**Likelihood:** Unknown; the risk map has never run in a real workflow. Dropping invalid facts creates a concrete route from detection failure to apparent safety.

**Evidence:** Measure recall on sensitive changes hidden in ordinary paths, including malformed citations.

**Containment:** Treat invalid risk evidence as unresolved. Require conservative ownership rules or human classification before sensitive changes become eligible for unattended acceptance.

##### 6. Plus signs and the description block overstate evidence durability

**Break:** Neither extra proof nor the published record has the claimed reliability.

**Scenario:** CI passes tests unrelated to a claim; a refutation call shares the original model’s blind spot. The PR receives plus signs. Later, an agent rewrites the whole description and removes the block, or edits claims without changing the stamped commit.

**Likelihood:** Description rewrites are routine. Correlated model errors are plausible. CI evidence is currently unavailable to the engine, and the existing verifier judges findings rather than claims.

**Evidence:** Test metadata-only edits, concurrent description writes, claim-specific test coverage, and refuter independence.

**Containment:** Bind evidence to both commit and claim-text digest; invalidate on either changing. Preserve immutable review records and show separate evidence dimensions instead of additive plus signs.

#### 2. Hidden assumptions the claim needs

- Claim extraction captures omissions, qualifications, and externally defined intent.
- Allowed exceptions cannot conceal behavioral changes in generated files, dependencies, or tests.
- “No open finding” means adequate investigation rather than depleted budget.
- Trial PRs represent future PRs, models, prompts, and dependency behavior.
- A- questions have defined severity; unresolved correctness questions cannot coexist with unattended acceptance.

#### 3. Alternatives that beat the claim

- **Coverage report without a trust grade:** better immediately, while calibration and structured outputs are absent.
- **Narrow unattended acceptance rules:** better for mechanically verifiable changes with complete checks and conservative exclusions.
- **Risk-directed human review plus random audits:** better when semantic intent dominates and serious misses remain unmeasured.

#### 4. What would change my mind

A frozen implementation must fail closed under incomplete runs, stale metadata, invalid evidence, and missed sensitive classifications; survive seeded semantic counterexamples; and demonstrate an independently audited false-A rate below a predefined acceptable threshold on representative future traffic. Thirty clean PRs do not establish that observation.
