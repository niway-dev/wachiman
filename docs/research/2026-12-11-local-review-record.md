# Local review: the record behind the decisions

This page keeps the reasons, measurements and open questions behind [local review](../features/local-review.md)
and the profile rules in [accounts](../features/accounts.md). The probes themselves are in
[the subscription probes](2026-11-03-claude-code-subscription-probes.md); the core and its formats
have their own [record](2026-12-11-review-core-record.md).

## Local and CI: who each serves

Local is the review before the pull request, on the author's account. CI is the record on the pull
request, for everyone: it needs an API key or a token, because a subscription serves only its
subscriber. Where CI is not allowed, local is the whole product. The owner's own case: reviewing an
employer's code, where a local tool is far easier to approve than a CI job with a key (permission for
exactly that was granted on 2026-11-03).

## Reviews on request, within the plan's limits

Subscription usage is governed by the plan's limits, not by dollars. A run that fires many batches is
heavier than "ordinary, individual usage" (Anthropic's wording for the advertised plan use), so the
local mode reviews on request, never on every save or in a loop.

## The terms of the signed-in account

The reviewed code leaves the machine once, to Anthropic, under the terms of the account that is
signed in. The guide explains Consumer versus commercial terms and the training setting; the tool
cannot check either: it does not know which kind of account is signed in or how its training
setting is set.

## The isolated profile's directory

Wachiman sets `CLAUDE_CONFIG_DIR` itself for an isolated profile rather than inheriting it, because a
shell function can override the variable (the owner's `claude` function does), and the sign-in is
keyed to the directory's path, so the directory must not move. An empty `CLAUDE_CONFIG_DIR` or `HOME`
answers "Not logged in", so the profile is signed in once, not created per run.

## If the populated-home harness fails

The populated-home harness of 2026-11-04 found nothing from a populated `~/.claude` reaching the
review with Wachiman's flags (plugins untested). If a later run shows that the developer's
customisations reach the review and no flag stops them: shrink the guide's isolation claim to what
the harness shows, or require a dedicated `CLAUDE_CONFIG_DIR` for local runs. The harness is re-run on
each new Claude Code version the guide names, and a plugin sentinel is still to be added.

## The cost estimate on a subscription

The 2026-11-03 probe found that Claude Code 2.1.318, signed in with a subscription, reports
`total_cost_usd` and enforces `--max-budget-usd` (after the call that crosses it). If a release stops
reporting `total_cost_usd` or stops enforcing `--max-budget-usd` under a subscription: drop the
estimate guard and bound the run by work only (calls, turns, time).

## Why the run directory is removed

Each batch's run directory holds `pr.json`, `threads.json` and `evidence.json`. Before the review
core was extracted, `reviewBatch` wrote them to a `mkdtemp` directory and never removed it (no
`rmSync` in `reviewBatch`; the adapter removed only its own scratch directory). On a laptop that
left an employer's code in temporary directories. The extraction made the core remove its run
directory on success and on failure, in both modes, and `local` removes the snapshot too.

## Why Ctrl-C needs its own path

`spawnSync` blocks Bun's signal handlers while `claude` runs, so `local` cannot catch `SIGINT`
itself. The adapter, in subscription mode only, throws `InterruptedError` when `claude` dies of
`SIGINT` or `SIGTERM`; `local` then fails every later call without starting `claude`, removes the
snapshot and exits 130.

## The snapshot index (issue #193)

The snapshot first built its index with `git add -A -f`, which rehashed every file and took about
50 s on a 32k-file repository, past the fixed 60 s timeout (t3code, 31.9k files, 660 MB, failed
with a raw `ETIMEDOUT`). The snapshot now borrows the clone's objects through
`objects/info/alternates`, fills the index with `git read-tree <head>` and trims it to the extracted
files; `git add -A -f` stays as the fallback when `read-tree` fails. Timeouts scale with the head's
file count ([pipeline](../pipeline.md#the-review-core-and-its-ports)).

## Status unclear (owner to confirm)

- **"Never in a loop."** The design said the local mode reviews on request, never on every save or in
  a loop. `wachiman loop` now exists ([cli.md](../cli.md)): it runs review rounds until clean. It is
  still started by the developer, but whether a loop of rounds counts as "ordinary, individual usage"
  was not decided.
- **No local-only model table.** The design said that once the engine's tier exists, `local --tier`
  uses the engine's table and there is no local table, because "a local-only model table would be a
  second place to measure", and that a tier with a judge role runs the judge call on the same
  subscription, counted in `execution.calls`. Today local runs take the model and effort from
  `.wachiman.yml` at the merge-base, with `WACHIMAN_MODEL` and `WACHIMAN_EFFORT` winning
  ([local-review.md](../local-review.md#2-before-you-run-it-on-someone-elses-code)). Whether the
  rule against a separate local table still holds was not checked.
