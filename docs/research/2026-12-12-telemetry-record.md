# Usage telemetry: the record behind the opt-in decision

This record keeps the history and context of the [telemetry](../features/telemetry.md#decisions)
decisions: when they were taken, what promise they amended, why an earlier design rejected an upload,
and what is still open. The current behavior is in the feature doc and the wire contract in
[telemetry-api.md](../telemetry-api.md).

## Provenance

- Dated 2026-11-25, accepted 2026-11-26, built in the release that added `wachiman telemetry`
  (1.22.0, the value of `wachimanDataCollection` in `package.json`). The CLI side is `src/telemetry/`,
  the `init` question (`src/init/telemetry.ts`) and the `wachiman telemetry` command. The design it
  followed is the [optional usage telemetry spec](../specs/2026-11-24-optional-usage-telemetry-design.md).
- It amended the local-review promise in [local review](../features/local-review.md#contracts) and the
  statements of it that [spend report](../features/spend-report.md#decisions) and the
  [distributed-repo review](../features/distributed-repo.md) relied on.
- It superseded in part the old "no hosted service" non-goal of the architecture invariants, for the
  usage receiver only. That non-goal no longer appears in [architecture.md](../architecture.md); the
  receiver is still the one hosted piece the CLI talks to besides the opt-in spend ledger, and the two
  share nothing.

## The promise it replaced

The local-review decisions fixed the promise of local mode as "Wachiman sends no telemetry and makes
no GitHub requests". The same sentence was in the README, the local-review guide, the FAQ and
on-your-machine.md, which also promised that any future usage data would be listed before the release
that adds it, could be turned off, and would not be needed for local review. The new sentence (quoted
in the feature doc's Contracts) replaced it in the same release that first sent, and not before.

## Why a generated-ID upload was rejected before, and what changed

The [usage dashboard spec](../specs/2026-10-31-usage-dashboard-design.md) rejected an upload keyed by a
generated ID, because a stable ID is a pseudonym and the receiver would be a hosted service, and left
product telemetry to its own decision. What changed: the upload is opt-in rather than the dashboard's
data path, it carries counts instead of review data, and the owner accepts hosting one small receiver.
The pseudonym remains, and the installation-ID decision says so.

## Motivation and prior art

Wachiman had no view of how it is used outside the owner's machines: diff sizes, chunk counts,
tokens, failures. Those numbers steer work on coverage, cost and reliability. Angular CLI asks once
during setup and sends counts only after a yes; other CLIs, such as Next.js, collect by default with
an opt-out. The public argument around them is about what identity is attached, not about counting.

## Consequences as written

- The public pages that said "sends no telemetry" were to change in the release that starts sending.
  Two feature docs still said it on 2026-12-12 (spend report and distributed-repo review); this
  migration fixed them.
- A new outbound call site joined the network inventory in
  [on-your-machine.md](../on-your-machine.md) and its test (`test/egress.test.ts`).
- A hosted receiver must exist, with a published contract, no IP retention and a retention limit; the
  limit was settled at 90 days ([telemetry-api.md](../telemetry-api.md#what-the-receiver-does)).
- Data comes only from people who said yes, a biased sample; it shows usage, not quality.

## Status unclear (owner to confirm)

- `layout`: `single` and `monorepo` stay reserved until a rule tells them apart; keep them reserved or
  drop them from the schema?
- Whether the CLI shows the last payload (`wachiman telemetry show`) or only writes it to a file was
  left open in the spec; neither is built. Keep it as an open question, or drop it?
