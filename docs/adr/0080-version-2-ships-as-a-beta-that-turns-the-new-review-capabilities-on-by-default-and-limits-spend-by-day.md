# ADR 0080: Version 2 ships as a beta that turns the new review capabilities on by default and limits spend by day

- **Status:** accepted by the owner on 2026-12-09 (proposed on 2026-12-06). Version 2 ships first as
  beta pre-releases from `main` (decision 9), not as a stable release. It reverses the "off by
  default" rule of [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  for the capabilities listed in decision 3, and only on the new major version. It replaces
  `detective` from [ADR 0067, the review-depth setting](0067-review-depth-is-one-mode-setting-and-patrol-stays-the-default.md)
  and makes [ADR 0076, patrol v2](0076-patrol-v2-adds-a-checked-hunk-ledger-as-an-opt-in-review-mode.md)
  the meaning of `patrol`. Tracking issue: `niway-dev/wachiman` #423.
- **Date:** 2026-12-06 (amended 2026-12-09: the beta rollout, and the scope of decision 2)

## Context

Wachiman 1.x added many review capabilities behind switches that are off by default, as
[ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) requires, because
a floating `@v1` caller would otherwise change cost and comments without being asked. The result is
that a default install runs the oldest and weakest configuration: one prompt, no verifier, no context
graph, no memory proposals, and a cost model built around hard per-run gates.

Three things changed:

- The context graph, the verifier and the lean adversarial prompt with a checked hunk ledger
  ([ADR 0076](0076-patrol-v2-adds-a-checked-hunk-ledger-as-an-opt-in-review-mode.md)) are built, and
  `detective` (a primary call plus blind K9 calls) costs about four times as much for a gain that the
  other mechanisms cover.
- The usage log is always on ([ADR 0066](0066-the-usage-log-is-always-on-and-stays-on-the-machine.md)),
  so cost is measured on every run. A per-run gate that guesses is less useful than a measurement and
  a limit by day.
- `ADR 0064` decision 6 says a breaking change ships as a new major. Version 2 is that major, and
  `@v1` consumers are not touched by it.

## Decision

1. **`@v2` flips capabilities on. `@v1` does not change.** A caller that follows `@v1` keeps the 1.x
   behavior until it edits its pin. The release pull request that publishes 2.0.0 makes two edits and
   nothing else may: `DEFAULT_WORKFLOW_REF = "v2"` in `src/init/options.ts`, and `@v1` to `@v2` in
   `templates/wachiman-review-caller.yml`. The version pin tests compare these with the package major,
   so they cannot move before the release commit. [docs/upgrading.md](../upgrading.md) lists both.
2. **`patrol` is Patrol v2.** The default review is the lean adversarial prompt with the checked hunk
   ledger and the context graph. Risk-aware escalation, the adaptive lead squad of
   [ADR 0078](0078-patrol-escalates-by-risk-with-a-lead-and-at-most-three-specialists.md), is included
   and on by default: after the batches a free gate rates the change, and only a `standard` or
   `exhaustive` one gets a lead and at most three specialists. The squad gets the hunk ledger's unproven
   claims, because the ledger is on by default. `WACHIMAN_ADAPTIVE_SQUAD=0` turns it off, and it does
   not run when `WACHIMAN_LENSES` selects internal K9 units, which already add calls to every batch. The single `repro` unit that `--exec` adds does not count: it is one experimental, local-only call, and the squad still runs beside it.
   `WACHIMAN_EXP_PROMPT=v1` is the rollback to the 1.x prompt; the squad still runs there, without
   ledger claims. The words `patrol-v2` and `detective` stay parseable and mean `patrol`;
   each prints one notice that the word is retired.
3. **These are on by default:**
   - the context graph (already on in the engine since the 2026-12-06 amendment of [ADR 0074](0074-the-context-graph-goes-from-changed-code-to-what-it-uses-on-vendored-tree-sitter-with-an-optional-language-server.md); v2 is the first release to ship it on);
   - the verifier ([ADR 0027](0027-one-verifier-call-per-pull-request-drops-a-finding-only-with-a-checked-disproof.md));
   - `memory_proposals`;
   - `review.lockfile_check`, `review.rewritten_assertions` and `review.sibling_conventions`;
   - result version 2 as the default of `--result-version`
     ([ADR 0030](0030-review-result-2-carries-verification-and-origin-with-an-explicit-downgrade-to-1.md));
   - `wachiman local` on the signed-in Codex, without `WACHIMAN_EXP_LOCAL_CODEX`
     ([ADR 0073](0073-the-local-review-may-run-on-the-signed-in-codex-behind-an-experimental-switch.md));
   - `WACHIMAN_READ_DEPS` for `wachiman local`: the installed packages that the diff imports are read
     by the model, read-only ([ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)).
     The code already treats an unset variable as on, so v2 changes nothing for it; it is listed so
     the defaults of 2.0 are in one place. `0` or `false` turns it off.

   A repository turns any of them off in `.wachiman.yml` or with its variable.
4. **These stay off:** `ranker: jev`, `--exec`, `--allow-web-fetch`, `review.comments_point_to_docs`,
   the multi-provider ensemble, `pr_confidence` and `--history`. Each either runs code, sends code
   to a service the consumer did not choose, adds a call without a measured gain, or changes the
   comment in a way that needs its own decision.
5. **Detective and the K9 blind calls are no longer a user-facing mode.** `REVIEW_MODES` is
   `["patrol"]`. The K9 unit machinery stays in the engine behind the undocumented `WACHIMAN_LENSES`
   variable, as an internal research hook, so the next measurement does not need a rewrite. It has
   no documented setting and no stability promise.
6. **v1 settings are removed.** `size_gate_usd` and `WACHIMAN_SIZE_GATE_USD`, the `CLAUDE_REVIEW_*`
   variables, and `WACHIMAN_REASONING_EFFORT` are gone, and so is the `size_gate_usd` input of the
   reusable workflow. A 1.x caller that passes the input fails with "invalid input" on `@v2`, which is
   the point: the caller edit is the migration step. A removed repository setting or variable that is
   still present prints one notice and is ignored.
7. **Cost control moves from per-run gates to daily limits and generous fuses.**
   - `max_daily_runs` (default 20, `0` is unlimited) counts the automatic pull request runs of the
     repository since 00:00 UTC, through the GitHub API with the job token, and skips the next one
     with a short notice. It fails open: a read that fails posts one warning and the review runs. An
     operator comment `/wachiman review` and `--force` bypass it. It needs `actions: read`, which the
     caller templates now grant.
   - `WACHIMAN_LOCAL_DAILY_BUDGET_USD` is an optional cap for `wachiman local`, read from the usage
     log (exit 3 when it is spent, a warning when the log cannot be read).
   - The per-run budgets stay as safety fuses against a runaway, with larger defaults:
     `budget_usd` 10, `auto_budget_usd` 20, `batch_budget_usd` 1.5. They are not the way a team
     controls its spend any more.
8. **The cost model is "measure everything".** The usage log records every run and the footer shows
   the cost by phase. Estimates in `src/estimate.ts` are unchanged: there are no measurements that
   separate light batches from code batches, so a new estimate would be a guess.

9. **Version 2 ships first as beta pre-releases from `main`, until it is measured.** The release is not
   called proven: the capabilities in decision 3 are built and tested, and their cost and catch rate on
   real pull requests have not been measured. `v2.0.0-beta.1`, `v2.0.0-beta.2` and so on are published
   as GitHub pre-releases and to npm under the `next` tag; the 1.x line continues on the branch
   `release/v1` and keeps `latest` and the floating `v1` tag. A beta does not move a floating tag, does
   not change `DEFAULT_WORKFLOW_REF` or the caller template (both stay on `v1`), and does not rewrite the
   install documents. The stable `2.0.0` follows when the measurement supports it, and its release pull
   request makes the two edits of decision 1. The procedure is in
   [docs/releasing.md](../releasing.md#pre-releases-of-a-new-major).

## Alternatives rejected

- **Ship 2.0.0 as a stable release at once.** It would put defaults whose cost and catch rate are not
  measured on every caller that adopts `@v2`. A beta lets testers pin an exact tag while `@v1` and
  `latest` stay untouched.
- **Keep every capability off and document how to turn them on.** It leaves the default install on the
  weakest configuration, and a v2 with no change in behavior has no reason to be a major.
- **Flip the defaults inside 1.x.** It changes cost and comments for every `@v1` caller without a
  choice, which [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  forbids.
- **Keep `detective` as a documented mode.** It costs about four times as much for a gain the new
  default covers, and two review depths confuse a reader of the comment.
- **Delete the K9 code.** The machinery is small and was the base of the measurements. Removing it
  would make the next experiment start from nothing.
- **Count daily runs in the hosted ledger.** The count would need a service call for every run. The
  GitHub API already knows how many runs started, and it is the consumer's own data.
- **Make the daily limit fail closed.** A GitHub outage would then stop every review. A limit that
  protects money should not turn an unrelated error into a silent stop.

## Consequences

- Testers adopt 2.0 by pinning an exact beta tag, and the defaults may still change between betas.
  Nobody is moved to 2.0 by `@v1`, `wachiman init` or `npm install wachiman`.
- A repository that upgrades pays more per review on average: the context graph and the verifier add
  calls. The usage log and the daily limit are how it sees and bounds that. The fuses are larger on
  purpose, so a runaway is bounded and a normal pull request is never skipped for cost.
- A 1.x caller moved to `@v2` without the edits fails or warns: the `size_gate_usd` input fails the
  workflow, and a missing `actions: read` fails the workflow at startup, because the reusable
  workflow's jobs declare it and a called workflow cannot hold a permission its caller lacks.
- Findings can be more numerous and more specific, and comments carry result version 2.
- Anything that parsed result version 1 by default must pass `--result-version 1`.
- The tests that build a review directly keep the old behavior until they ask for the new one. The
  defaults are asserted in the configuration tests.

## Non-goals

- Changing `@v1`, or the 1.x line.
- Measuring cost per catch for the new default on production reviews. The data does not exist yet.
- Re-implementing the context graph in the verifier prompt.
- Giving normal reviews execution (`--exec`) or web access.

## Reopen when

- The betas measure well enough to release `2.0.0`, or measure badly enough to change decision 3: decide
  which, and record it here.
- The usage log shows a median review cost on `@v2` that a typical consumer cannot afford: tune the
  capabilities that are on, starting with the one that adds the most cost per catch.
- The daily run count proves wrong in practice (for example reruns or forks are counted so that a
  team is blocked): replace the count, keep the limit.
- A capability in decision 4 has measured evidence: write its own decision to turn it on.
- A second measurement needs the K9 hook to be a supported setting: document it then, with its own ADR.
