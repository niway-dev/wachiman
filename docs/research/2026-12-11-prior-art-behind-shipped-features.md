# Prior art behind four shipped features

The research sections of the design specs for review history, the findings verifier, the daily
spend limit and reviews on push, kept here when those specs were folded into their feature docs
([history](../features/history.md) and [finding tracking](../features/finding-tracking.md), [verify](../features/verify.md),
[spend ledger](../features/spend-ledger.md), [reviews on push](../features/review-on-push.md)).
Text is as written at the time; claims marked unverified there are still unverified.

The labels in this page (D5, D6, D7, D11, "open question 3", "the acceptance criteria") are the decision,
question and criteria numbers of the design specs the sections came from. Those specs are deleted from
`main`; read them at commit `901bc6dd`:

- How other tools track a finding across runs: [local review history](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-11-05-local-review-history-design.md)
- Findings verifier: [findings verifier](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-11-08-findings-verifier-design.md)
- Daily spend limit: [daily spend limit](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-11-06-daily-spend-limit-design.md)
- Reviews on push: [re-review on push](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-11-01-re-review-on-push-design.md)
- Finding labels: [finding labels](https://github.com/niway-dev/wachiman/blob/901bc6dd/docs/specs/2026-10-26-finding-labels.md)

## How other tools track a finding across runs

Fetched on 2026-11-05 by a Haiku research agent; each line links what was read. What is marked
*unverified* was not read in full.

- **SARIF 2.1.0** ([spec](https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/sarif-v2.1.0-os.html)):
  a result may carry `partialFingerprints` and `fingerprints` (§3.27.17, §3.27.16; their full
  definitions were not read, so the hashing guidance is *unverified*). `baselineState` (§3.27.24)
  takes `new` (not in the baseline run), `unchanged`, `updated` (in both, changed in a way the tool
  finds significant) and `absent` (in the baseline, not in this run). D6's `new`/`open` map onto
  `new`/`unchanged`; `probably-fixed` and `not-repeated` split SARIF's `absent` by whether the code
  changed, which SARIF leaves to the tool.
- **GitHub code scanning** ([SARIF support](https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning),
  [about alerts](https://docs.github.com/en/code-security/code-scanning/managing-code-scanning-alerts/about-code-scanning-alerts)):
  results are matched across runs by `partialFingerprints`, of which only
  `primaryLocationLineHash` is used, and the `ruleId` must stay the same; the pages do not say
  what the hash contains. Alerts are open, closed or dismissed, per branch; "you can fix the
  problem in the code, or you can dismiss the alert". D5's `topic` is the `ruleId` analogue;
  D7's verdict is the dismissal with a reason.
- **SonarQube** ([process steps](https://docs.sonarsource.com/sonarqube-server/discovering/analysis-overview/process-steps)):
  the line hash is "calculated based on the content of the first line the issue is reported on,
  excluding the white spaces"; matching tries same rule and line hash, then same rule, line number
  and message, then same rule with the block moved; no match means Fixed, a match of a Fixed
  issue reopens it. D5's tier (a) is Sonar's first rule; tier (b) replaces "line number and
  message" with the title key because a model's line numbers drift; block-move matching is not
  needed since tier (a) already ignores the line number.
- **Semgrep `--baseline-commit`** ([CLI reference](https://docs.semgrep.dev/cli-reference),
  [remove duplicates](https://docs.semgrep.dev/semgrep-code/remove-duplicates)): "only show
  results that are not found in this commit hash"; the finding id hashes the file path, the rule
  name and the rule pattern with metavariable values substituted, so a moved match keeps its id;
  the page says the calculation "is subject to change at any time". That is the reason D11
  versions the history format: a change to D5's hash rule is a `/2`.

Takeaways applied: every tool infers "fixed" from absence in a later run of the same scope, never
from observation, so D6 names it `probably-fixed` and gates it on `coverage.reviewed`; every tool
hashes content, not line numbers, so moved code keeps its identity; none publishes the hash as a
stable contract, so Wachiman keeps the file format internal and versioned.

## Findings verifier: sources and unverified claims

- Martian bench rows and reference tools, same judge: [history.md](https://github.com/niway-dev/wachiman-benchmarks/blob/feat/martian-cal-pilot/martian/history.md);
  arms and decision rules: [PLAN.md](https://github.com/niway-dev/wachiman-benchmarks/blob/feat/martian-cal-pilot/martian/PLAN.md).
  One run each; run-to-run variance on this bench is 1 to 3 High/Critical goldens.
- Field run numbers: [README](https://github.com/niway-dev/wachiman-benchmarks/blob/field/2026-11-kaipu/2026-11-field-kaipu/README.md)
  as of 2026-11-08, 20 PRs, kept counts not yet judged. Dollar figures are Claude Code's
  API-equivalent estimate on a subscription.
- crysk's refuter: per BLOCKER/CRITICAL finding, zero real bugs lost to it, and a refuter on all
  severities lowered F1 ([repository](https://github.com/cryskai/crysk), its
  `docs/research/local-logic-misses.md`; own run, unreplicated).
- Same-model vs cross-model review: [When Does a Second Model Help? (arXiv 2610.01471)](https://arxiv.org/abs/2610.01471),
  900 review sessions, 150 planted errors; a top-tier cross-model reviewer was not significantly
  different in F1 from same-model review, a lightweight one scored no higher; two reviewers find
  partly different errors (Jaccard 41.2%). Not code-specific in the abstract.
- Developer rejection of agentic review comments, false positives the top reason: 56.3% of 31,073
  CodeRabbit comments ([arXiv 2607.07980](https://arxiv.org/pdf/2607.07980)). Unverified beyond the
  abstract.
- Anthropic's own review separates finding from verifying (hunters, then a group that votes):
  research note on #90's branch, read
  through a summary; numbers not quoted here.
- CodeAnt's "three models, two must agree, 60% fewer false positives" is a vendor claim
  ([page](https://codeant.ai/blogs/ai-code-review-false-positives)); not used for any decision.

## Daily spend limit: what the state of the art does

- [Pullfrog](https://github.com/pullfrog/pullfrog) runs the agent in the consumer's Actions with
  the consumer's secrets and keeps a hosted console for toggles and spend; its action code is
  MIT. Whether the console's code is public was not verified. The split first planned
  here (public ledger code, private data) was reversed: the ledger's source stays outside this
  repository and its contract is public.
- Anthropic's [Usage and Cost API](https://platform.claude.com/en/docs/build-with-claude/usage-cost-api)
  reports real spend per day but needs an organization Admin key and is daily only; rejected
  for a per-run decision.
- GitHub's [OIDC reference](https://docs.github.com/en/actions/reference/security/oidc) defines
  `repository_id`, `job_workflow_ref`, `run_id`, `run_attempt`, the `id-token: write` requirement
  and the `ACTIONS_ID_TOKEN_REQUEST_*` variables; the discovery document is at
  `https://token.actions.githubusercontent.com/.well-known/openid-configuration`. The page does
  not state the token lifetime (open question 3).
- Cloudflare's [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits)
  and [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/): the Free
  plan allows SQLite-backed objects only, 100,000 requests, 5 million rows read and 100,000 rows
  written per day, 5 GB storage, limits reset at 00:00 UTC, no charge on the free plan. Their
  [known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/) page
  states global uniqueness: one instance per id at a time, checked on each event and storage
  access. Single-threaded request handling inside one object is general knowledge about the
  platform and is to be confirmed by the concurrency test in the acceptance criteria.


## Daily spend limit: sources and unverified claims

- The owner's decisions are in [#122](https://github.com/niway-dev/wachiman/issues/122).
- Unverified: GitHub OIDC token lifetime; that a Durable Object serializes requests (the
  acceptance test is the proof); Free-plan row limits are quoted from the pricing page and not
  measured; the JWKS URL comes from the discovery document, not from a page that names it.

## Reviews on push: references

- CodeRabbit auto review: <https://docs.coderabbit.ai/configuration/auto-review>; rate limits:
  <https://docs.coderabbit.ai/management/rate-limits>
- GitHub Copilot automatic review ("Review new pushes", off by default):
  <https://docs.github.com/en/copilot/how-tos/copilot-on-github/set-up-copilot/configure-automatic-review>
- claude-code-action, `pull_request_review_comment` trigger:
  <https://github.com/anthropics/claude-code-action/blob/main/examples/claude.yml>
- [Pullfrog and CodeRabbit research](../research/2026-10-30-pullfrog-and-coderabbit.md)

## Finding labels: references

- Current labels and rules: `src/engine.ts` (`label`, `RULES`, `buildReview`).
- The review that motivated this change: a pull request in a consumer repository, whose only finding,
  a stale documentation cell with a one-line fix, was posted as `Note (other)`.
- Invariant: the "Two label axes" rule in [architecture invariants](../architecture.md).
