# The verifier inside result `/2`: the record

This page keeps the verifier rules that came with result `/2` and are not in the feature doc: limits,
accounting, snapshots, admission, status words and rejected shortcuts. It backs
[the verifier](../features/verify.md) and extends the [earlier verifier record](2026-12-11-verify-record.md);
the result-version side is in the [review-core record](2026-12-12-review-core-record.md).

## Provenance

Decided on 2026-11-09 with result `/2`. It amended the verifier contract proposed in
[PR #138](https://github.com/niway-dev/wachiman/pull/138); both landed, and the verifier is now one
feature doc.

## Default chronology

- 2026-11-09: verification on by default (the owner's call); the benchmark gate checks the default
  instead of conditioning it.
- 2026-11-10: the default became Opus 5.5 at effort `high`, with verification off; it was enabled with
  `verify: true`, the verify variable set to 1, or `local --verify`.
- 2026-11-12: the default reviewer became Sonnet 5.5 at effort `high`, verification still off, the
  verifier model still Opus 5.5. Reason and data:
  [wachiman-benchmarks `martian/models.md` at 8acba099](https://github.com/niway-dev/wachiman-benchmarks/blob/8acba099ec3a00020a19d58294be25366055e906/martian/models.md).
- v2.0.0: verification on again (`src/config.ts`). Off with `verify: false`, `WACHIMAN_VERIFY=0` or
  `local --no-verify`; the old `AGENT_REVIEW_VERIFY` names are no longer read.
- 2026-12-12: `DEFAULT_VERIFIER_MODEL` aligned to `claude-sonnet-5-5` (`src/config.ts`) and
  `buildVerifyPrompt` (`src/verify.ts`) calibrated to refute non-defect `consider` style/test-style
  nits (still requiring a checked head `disproof`) while protecting `blocker`/`fix` candidates and
  real minor defects and keeping `severity` unchanged unless clearly wrong. On offline replay across
  the 8-PR OSS pilot and a 4-PR defect set (22 candidates), Opus 5.5 cost `$1.76` with 0 drops,
  while calibrated Sonnet 5.5 cost `$0.79` (`$0.03/PR` across the 8 OSS PRs, `$0.14/PR` on the 4-PR
  defect set), dropped 2 of 2 `style-nit` findings, dropped 0 of 20 real defects, and introduced 0
  unjustified `fix` to `consider` downgrades.

## Limits

One bounded call after coverage merge and dedupe, in the shared review core. No retry, no fan-out, no
recursive investigation, no second engine. The verifier runs with the same
`--restricted --strict-mcp-config --tools Read,Glob,Grep` restrictions as a batch, so it cannot spawn
agents or run code. It never adds a finding.

## Accounting

All verifier cost, usage, calls and turns count in the execution totals, on the same account and
hardening as coverage. Coverage cannot spend the verifier's reserve. On a subscription the dollar guard
is an API-price equivalent (`costUsd` in the verification block is that equivalent, not a separate
bill). A model or profile is never switched silently when the account cannot use it.

## Snapshots

The falsifier reads original code, not a reviewer summary: the immutable head, plus a base snapshot
materialised lazily, once per review, only when verification is on and candidates exist, beside the
head and read-only through the provider's allowed-directory mechanism. Removed or renamed code can then
be cited at `base`. Snapshot files are data and never executed; no snapshot directory is a wire field.
Base materialisation adds local I/O only when needed and never a whole-repository model pass. Citations
are checked inside the named snapshot: the path must stay inside it (symlinks included) and line 0 or a
negative line is not evidence (`src/verify.ts`, `headLines`). When no base can be made, origin stays
`unknown`; absence of a nearby changed line is not proof of pre-existence.

## Admission

Only fully parsed, schema-valid envelopes are used: one violation anywhere voids the answer
(`verdictsOf`, `src/engine.ts`), and arbitrary truncated JSON is never salvaged. A complete valid
envelope returned alongside a non-success stop is accepted. Candidate ids are assigned once and matched
exactly; unknown ids are ignored, duplicate ids make that candidate inconclusive.

## Status words

The batch status is `verified` when every candidate got a usable verdict (not proof that every bug is
true), `partial` when only some did, `failed` when none did, `skipped` when enabled but no allowance
permits a call, and `nothing` when there are no candidates. Disabled verification leaves findings
`unverified` and origin `unknown`, unless an independent origin check has evidence; `info` notices are
never sent to the verifier and stay unverified. The verification block has one entry per selected
candidate, including dropped and never-answered ones; each entry's `outcome` is `dropped`, `kept`,
`degraded` or `moved`, with `severityAfter` when the severity changed.

## Labels

Inconclusive findings stay visibly separate, and the low-confidence question rule still applies to
high-severity assertions; they are never shown as "verified Nits".

## Rejected

- Reporting `supported` because the refutation failed without evidence: absence of disproof is not
  proof (the feature doc has the converse rule only).
- Presenting findings as verified when the verifier failed: fail-open preserves the findings, "not the
  appearance that verification passed". Dropping them all is also rejected (the feature doc's
  fail-open rule).
- Raising confidence because a second model agreed: the verifier moves severity at most one adjacent
  level and keeps confidence unless it degrades it (`src/verify.ts`).

## Reconciliation with the first verifier

How the first implementation (branch `feat/findings-verifier`) was changed by the `/2` design:

| First implementation | Now | Why |
| --- | --- | --- |
| Verdicts `refuted`, `confirmed`, `unconfirmed` | `supported`, `refuted`, `inconclusive` (`confirmed` to `supported`, `unconfirmed` to `inconclusive`) | The owner's words; one vocabulary in schema, JSON and report |
| `refuted` covered "the claim is false" and "this change neither causes it nor makes it reachable" | `refuted` is "false for this code"; a true claim the change did not introduce is `supported` with origin `pre-existing` | A real pre-existing bug is information the author wants, not a dropped finding |
| No origin | `origin` on each verdict; missing or unsupported attribution stays `unknown` | Origin encoded separately, as the owner asked |
| Status `verified`, `failed`, `nothing`, with no entries on `failed` | Adds `partial` and `skipped`; usable verdicts survive a stop, unanswered candidates get `inconclusive` with `not verified: <stop>` | A stop must not erase statuses |
| Verification block at the root of a `/1` result | At the root of `/2`; `toResultV1` removes it | The `/1` root is closed |
| Outcome only in the entries | Also on each finding (`verification`, `origin`) | Sinks render per finding without joining on ids |
| Off by default | On by default | The owner turned it on before the benchmark gate (2026-11-09) |

The candidate selection, budget reserve, fail-open policy and report structure were reused; the
head-only evidence check was extended to snapshot-qualified citations and origin attribution.
