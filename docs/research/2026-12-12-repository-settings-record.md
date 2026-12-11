# Repository settings: the record

This page keeps the context, first application, exceptions and consequences behind the decision
"New review behavior is opt-in, off by default" in [repository settings](../features/repository-settings.md).
The keys and their defaults are in [configuration.md](../configuration.md).

## The opt-in rule

Dated 2026-11-22 and accepted by the owner on 2026-11-23. It built on the settings file and on the
rule that keys which change what a review costs or does are read from the base commit
([repository settings](../features/repository-settings.md)). No code changed with it; it governs the
behavior added after it.

**Context.** Wachiman runs inside other people's repositories, in their CI, on their pull requests.
Each new review rule is a chance to change what an existing consumer sees: a finding that was not
there, a comment that now blocks, a check that goes red. The consumer did not ask for it and may find
out only when a build fails. The project already leaned this way without having said it: the verifier
(`verify`) and PR Confidence (`pr_confidence`) were off by default as workflow inputs and environment
variables, and `.wachiman.yml` existed so a repository could carry its own choices. What was missing
was the rule: nothing said that a new behavior must start off, so the next one could ship on by
default.

**First application.** The comment rule of [NIW2-902](https://linear.app/niway/issue/NIW2-902), part
B: source comments are allowed only as pointers to documentation. Repositories that comment freely
would see a new class of findings overnight; the rule suits some codebases and would be noise in
others. Its key and wording were left to that change; it shipped as `review.comments_point_to_docs`,
off by default (`src/repo-settings.ts`), and it is still off in v2.

**Evidence that the duties are kept.** This repository's `.wachiman.yml` turns on
`comments_point_to_docs`, `lockfile_check`, `rewritten_assertions` and `sibling_conventions`, and
`ranker: jev`. Off-state tests: `src/comment-review.fake.test.ts`, `src/rewritten-assertion.test.ts`,
`src/engine.test.ts` (sibling conventions), `src/connectors/local-git.test.ts`,
`src/repo-settings.test.ts`, `src/lockfile-check.fake.test.ts`.

**Consequences accepted.** Every new flag costs a settings key, a documentation entry and an
off-state test, and adoption of a good rule is slower, because it spreads one repository at a time.
The configuration reference grows with each flag and must say the default and what turning it on
changes. A flag that nobody turns on is dead weight; this repository using it first is the cheap
signal that a flag is worth keeping. Settings that already shipped on by default were not changed by
the rule.

**Non-goals.** Deciding the key names, wording or severity of any particular rule. A remote or
per-organization settings service: the file stays in the repository. Gating bug and security fixes
behind flags. Removing a flag once a behavior is widely used; making a flag's behavior the default is
a separate decision, with a changelog note and the release type that change warrants.

## Exceptions on main

Each is argued in the doc of its own feature; this list only names them.

- **v2.0.0 default flips, on the new major only:** `review.sibling_conventions`,
  `review.rewritten_assertions` and `review.lockfile_check` are on unless the file says `false`;
  `review.comments_point_to_docs` stays off (`reviewPolicyOf` in `src/repo-settings.ts`). A repository
  with no settings file has the three on. `@v1` callers are untouched. The decision is the v2.0.0
  beta ([upgrading.md](../upgrading.md#upgrading-from-v1-to-v2)).
- **The adaptive squad** is on by default for `patrol` (the retired `patrol-v2` reads as `patrol`), with an operator switch to turn
  it off (`WACHIMAN_ADAPTIVE_SQUAD`). Accepted by the owner on 2026-12-06, as part of Wachiman v2.0.0
  ([#423](https://github.com/niway-dev/wachiman/issues/423)).
- **`ranker`** is ignored on local reads of the file and has its own workflow input, `WACHIMAN_RANKER`
  and `--ranker`, because the setting sends code off the machine. When the rule was written this was
  a pending exception; it is built (`ranker` applies only on a base-commit read in Actions).
- **`WACHIMAN_READ_DEPS`** is on by default for `wachiman local` only (an environment variable, not a
  settings key): the installed packages the diff imports are read by the model, read-only
  (`src/config.ts`, `src/deps/resolve-local.ts`).
- **Operator-only experiments** run behind environment variables, not settings keys, while they are
  measured: `WACHIMAN_EXP_PROMPT`, matching `WACHIMAN_CONTEXT_GRAPH` (`src/config.ts`).

### What version 2 turns on, and what stays off

Version 2 (proposed 2026-12-06, accepted 2026-12-09, [#423](https://github.com/niway-dev/wachiman/issues/423))
reverses "off by default" for a named list, on the new major only. Why: 1.x kept every new capability
behind a switch that is off, so a default install ran the oldest and weakest configuration (one prompt,
no verifier, no context graph, no memory proposals, and a cost model of hard per-run gates). The
opt-in rule itself says a change that is not backward compatible ships as a new major, and version 2 is
that major; `@v1` callers are not touched.

On by default in version 2, each turned off in `.wachiman.yml` or with its variable:

- the context graph (already on in the engine since 2026-12-06; version 2 is the first release that
  ships it on);
- the [verifier](../features/verify.md);
- `memory_proposals`;
- `review.lockfile_check`, `review.rewritten_assertions` and `review.sibling_conventions`;
- result version 2 as the default of `--result-version` ([review core](../features/review-core.md#decisions));
  anything that parsed version 1 by default must pass `--result-version 1`;
- `wachiman local` on the signed-in Codex without `WACHIMAN_EXP_LOCAL_CODEX` ([local review on Codex](../features/local-codex.md));
- `WACHIMAN_READ_DEPS` for `wachiman local` (the code already treated unset as on; it is listed so the
  defaults of 2.0 are in one place);
- the hunk ledger and the [adaptive squad](../features/adaptive-squad.md), as the meaning of `patrol`
  ([patrol](../features/patrol.md)).

Off in version 2: `ranker: jev`, `--exec`, `--allow-web-fetch`, `review.comments_point_to_docs`, the
multi-provider ensemble, `pr_confidence` and `--history`. Each either runs code, sends code to a service
the consumer did not choose, adds a call without a measured gain, or changes the comment in a way that
needs its own decision. Giving normal reviews execution or web access was a non-goal.

Rejected: keeping every capability off and documenting how to turn them on (it leaves the default
install on the weakest configuration, and a version 2 with no change in behavior has no reason to be a
major); flipping the defaults inside 1.x (it changes cost and comments for every `@v1` caller without a
choice, which the opt-in rule forbids).

Consequences recorded: findings can be more numerous and more specific, and comments carry result
version 2. Tests that build a review directly keep the 1.x behavior until they ask for the new one; the
defaults are asserted in the configuration tests.

Reopen when: the betas measure well enough to release 2.0.0, or badly enough to change this list; a
capability that stays off gets measured evidence (it then gets its own decision to turn on).

## Status unclear (owner to confirm)

- The rule is now a short invariant in [architecture](../architecture.md) ("New review behavior is
  opt-in"), because it applies to every review feature; the owner confirms that placement in review.
