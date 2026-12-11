# The adaptive squad: the record

This page keeps the context, the evidence and the history behind the decisions in
[adaptive squad](../features/adaptive-squad.md#decisions). The roadmap that built it is in
[the recall roadmap, wave 1](../plans/2026-12-06-recall-roadmap/02-ola1-settle-coverage-and-lead.md).

## Why a squad

`detective` added three fixed K9 calls to every review, so a one-line documentation fix cost the same
extra money as a change to a payment path. `patrol` costs one call per batch and never looks twice at a
risky hunk. What was missing was a way to spend more only where the change is dangerous, and to choose the
question to ask from the change itself instead of from a fixed list.

## Evidence before the gate

An earlier experiment, a lead that reads the change and starts specialists, showed that the reasoning
works, but it was opt-in and ran only on an engine signal. Offline on 2026-12-05, on 13 escaped `t3code`
bugs (`wachiman-benchmarks#72`), a lead call dispatching up to 3 narrow specialist calls caught 3 of 13 new
bugs per repetition, with 0 likely-wrong alarms, at $0.79 a review. It escalated on 26 of 26 runs, with no
clean-change control: that is why the shipped design puts a free gate in front of the lead. The design kept
the lead and the specialists and added that gate, the K9 reasoning as playbooks, and the hunk ledger's
doubts as input.

## Acceptance and the default-on exception

Accepted by the owner on 2026-12-06, as part of Wachiman v2.0.0 (the
[version 2 tracking issue](https://github.com/niway-dev/wachiman/issues/423)), including shipping the squad
on by default. That is an exception to the opt-in rule
([repository settings](../features/repository-settings.md#decisions)): existing consumers see new findings
and a `Squad:` footer note on risky changes after upgrading, which the opt-in rule's "the consumer turns it
on" clause calls a policy change.

Before 2.0.0 the squad was on for `patrol` and `patrol-v2` and off for `detective`, which already ran the
K9 units. Since version 2 `patrol` is the only mode, and the squad is skipped only when `WACHIMAN_LENSES`
selects K9 units. The word `squad`, which the mode setting had reserved for a multi-agent review mode, is
taken by this feature ([naming record](2026-12-11-naming-record.md#police-names)).

## Gate design versus the roadmap

The roadmap's spec 05 ("Lead Detective") proposed a two-layer clean-pull-request gate. The shipped gate
(`src/squad/gate.ts`) differs:

- it has no "0 Tier-0 symbols" rule;
- the 150-line rule is not "150 lines with an open question" as first worded: it needs at least 150 changed
  production lines and either an open contract or at least two unproven ledger claims (`assessEscalation`).

Code wins; the feature doc describes the code.

## Decision gates (not run)

The roadmap's gate for the squad, before it shipped on by default: at most 20% escalation on 10 clean pull
requests (0 false alarms), and at least 5 of 8 on `fresh4` or at least 4 of 13 on `t3code`; if not met,
tune the gate or drop it. No run against these gates is recorded. The squad shipped on by default with the version 2 beta, which is "until measured".

## Not in the original decision

`WACHIMAN_LEAD_MAX_TASKS` (default 3, never more than 3, `src/config.ts`), the lead's 10-turn cap
(`LEAD_MAX_TURNS`), the lead budget `min(callBudget, budget)`, and the equal split of the remaining room
between parallel specialists come from the code, not from the accepted decision.

## Status unclear (owner to confirm)

- The default-on exception was accepted; its *Reopen when* (the owner rejects it, or measured cost or
  false positives on `standard` reviews are worse than the tier choice justifies) has no measurement yet.
