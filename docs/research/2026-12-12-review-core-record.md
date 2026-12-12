# Result `/2`, origin and the `/1` downgrade: the record

This page keeps the reasons, the rejected alternatives, the non-goals and the open items behind the
result-version and origin decisions of [the review core](../features/review-core.md). It extends the
[earlier review-core record](2026-12-11-review-core-record.md); what the verifier itself does is in the
[verifier record](2026-12-12-verify-record.md).

## Provenance

Accepted on 2026-11-09 and built by slice 2 of the CLI plan (verified results `/2`), with working-tree
results added by slice 6. The designs were the canonical CLI and verified-reviews design, the types
contract (section 5) and the command contract of 2026-11-09, now absorbed in the
[CLI and accounts design record](2026-12-12-cli-and-accounts-design-record.md). Git keeps the branches.
The one exception at acceptance is still true: no base evidence in GitHub mode (see
[open items](#open-items)).

## Why result `/2` is a new version

The `/1` root and its provider object are closed (`additionalProperties: false`). The first verifier
implementation added a root `verification` block with `confirmed`/`unconfirmed`/`refuted`, which no
`/1` reader could accept. The owner wanted familiar report labels, explicit verification and the same
procedure in local and Actions runs; a real pre-existing bug must not be hidden as a refutation, and
an unknown causal origin must not be invented. A new shape cannot be emitted as `/1`, so `/2` was
introduced with severity unchanged (`blocker`/`fix`/`consider`/`info`), origin
(`introduced`/`pre-existing`/`unknown`), and per-finding verification (`supported`/`refuted`/
`inconclusive`/`unverified`, a short reason, citations qualified `base` or `head`).

Rejected alternatives, in full:

- Adding top-level verification to `/1`: existing validators reject it.
- Switching the JSON default in a minor feature release: breaks existing consumers unnecessarily.
- A second local-only review orchestrator: doubles the contracts and makes evaluations nonportable
  (this is also the review core's first decision).

Default chronology. At acceptance committed JSON kept `/1` by default, `--result-version 2` opted in,
`--result-version 1` downgraded explicitly, and the decision said a default switch needed a separately
announced major release. The command contract of 2026-11-09 recorded the default as `1` for committed
changes and `2` for working trees. That major release was v2.0.0: the default is `/2` since then
(`src/local.ts`, `args.resultVersion ?? 2`; `docs/cli.md`, `docs/upgrading.md`). `/1` is still
accepted for a committed change.

Consequences recorded at acceptance: extend the existing verifier rather than write a parallel one;
schemas, serializers, sinks, history and the parity checks change together; reference validation does
not guarantee that the model is right; no quality or cost advantage is claimed without a measured
comparison.

## Origin and the display word

Origin is separate from severity because a pre-existing bug can still be a blocker. Known origin needs
base, head or diff evidence about the causal behaviour: an unchanged line can become reachable because
of changed code elsewhere, so "only an unchanged line was observed" leaves origin `unknown`, and so does
missing base evidence. The types contract puts it as "Unknown origin is not an error; invented origin
is." The `/2` schema closes root and provider and requires each finding's origin, verification and
tier.

The display word comes from one function: `Pre-existing` when origin is `pre-existing` (checked first),
`Important` for `blocker` and `fix`, otherwise `Nit`; severity, topic and confidence stay independent.
The design rendered terminal and Markdown labels as
`Important · 🟠🐛 Fix · bug: <title> (confidence high, supported)` and put Pre-existing findings in the
GitHub body under "### Pre-existing", not inline, "so the author's diff is not annotated for code they
did not write". The reviewer is shown the evidence-linked reason, never private chain of thought. The
priority word later took the lead in labels; `tier` stays in `/2` as deprecated
(`src/formats.ts`). Current rendering is in `docs/cli.md` and `docs/reviews.md`.

## The `/1` downgrade

`toResultV1` maps committed changes only: it keeps the surviving findings and every unchanged `/1`
field, removes `provider.account`, the root verification and every new per-finding field, leaves the
reserved `/1` verification stub (`{checked, example?}`) absent, appends one textual verification
summary to `execution.notices`, exposes no paths or account details, and never encodes an unsupported
meaning as an old value. A working-tree change cannot downgrade: exit 2 before any call. The design
added that new terminal, Markdown and GitHub rendering did not need the external default to change.

## History wrapper

The internal `wachiman.history-run/1` wrapper reads both embedded result versions. Existing `/1` files
are preserved; a file of another version is skipped with a warning and left in place, never renamed as
unreadable (`src/history/store.ts`). Working-tree results keep their explicit `workingTree` metadata
(mode, base commit, tree), and a tree id is never fed to `git merge-base` or an ancestry lookup
(`src/history/index.ts`). If an old snapshot cannot be rebuilt, tracking marks the finding `unknown`
rather than claiming it fixed; fingerprints still match the reported path, line and text; attribution
across committed and working-tree runs needs its own tests. The tracking rules today are in
[finding tracking](../features/finding-tracking.md).

## Illustrative `/2` finding

A literal illustrative fragment from the types contract, not observed output:

```json
{
  "path": "src/cache.ts", "line": 42, "severity": "fix", "topic": "bug", "confidence": "high",
  "title": "stale write-back after a failed refresh", "body": "Failure path explanation", "anchor": "diff",
  "origin": "unknown", "tier": "Important",
  "verification": {
    "candidateId": "c1", "status": "supported", "reason": "The failure path retains stale state.",
    "checked": [{ "snapshot": "head", "path": "src/cache.ts", "line": 42 }]
  }
}
```

## Non-goals

At acceptance: automatic fixes or issue publication, unbounded agents, changing the coverage prompt,
and proving competitive superiority. A fifth non-goal, "enabling verification by default before the
existing benchmark gate", was contradicted by the decision text itself (verification on by default
since the owner's call of 2026-11-09) and by the code (`src/config.ts`, verify on); the
[verifier record](2026-12-11-verify-record.md#the-measured-verified-run-and-the-default-since-then)
holds that chronology.

## Open items

- **Base evidence in GitHub mode.** The shallow, credential-free Actions checkout has no base commit,
  so only the local connector supplies `baseSnapshot` (`src/local.ts`) and GitHub-mode origin is always
  `unknown`. Build it, or keep it unknown? The decision's reopen condition is "base evidence cannot be
  supplied under the current provider boundary".
- **Benchmark consumers.** The decision asked to coordinate benchmark consumers before using `/2`
  there. Whether that happened is not recorded (owner to confirm).
- Reopen conditions at acceptance, beyond those in the feature doc: measured refutation accuracy or
  recall loss does not justify the work (now the verifier's own reopen conditions); new required or
  retyped wire semantics require an explicit version review.
