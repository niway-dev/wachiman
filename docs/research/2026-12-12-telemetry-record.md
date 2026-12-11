# Usage telemetry: the record behind the opt-in decision

This record keeps the history and context of the [telemetry](../features/telemetry.md#decisions)
decisions: when they were taken, what promise they amended, why an earlier design rejected an upload,
and what is still open. The current behavior is in the feature doc and the wire contract in
[telemetry-api.md](../telemetry-api.md).

## Provenance

- Dated 2026-11-25, accepted 2026-11-26, built in the release that added `wachiman telemetry`
  (1.22.0, the value of `wachimanDataCollection` in `package.json`). The CLI side is `src/telemetry/`,
  the `init` question (`src/init/telemetry.ts`) and the `wachiman telemetry` command. The design it
  followed (the optional usage telemetry spec, 2026-11-24, deleted once built) is kept in
  [the design as written](#the-design-as-written).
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

The [usage dashboard design](2026-12-12-spend-report-record.md#designed-not-built-usage-and-spend-by-model-from-github-data) rejected an upload keyed by a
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

## The design as written

The spec was dated 2026-11-25 with the status "designed, not built", and building it waited for a
trigger. Either was enough: an installation outside the owner's machines became known (a user report,
an issue, a download that is not the owner's), or the owner had a question about real usage that the
local history could not answer. The reason to wait: with one user, telemetry would only measure the
owner, whose own runs were already in the local history and `wachiman status`, and building it replaced
a public promise ("Wachiman sends no telemetry") in the README, the guides and the website. Until then
the code kept saying what it said. Which trigger was met before 1.22.0 is not recorded.

Details of the design that the feature doc does not carry:

- **Laptop only in the first version.** Consent belongs to the environment that runs; a workflow needs
  its own explicit switch, designed later. That is why `CI` and `GITHUB_ACTIONS` block sending.
- **Publish the rules first.** The intended rules went into the public pages before anything was sent,
  so the later change fulfilled a published promise instead of reversing one; "sends no telemetry"
  changed only in the release that started sending, and never claimed what was not running.
- **Past runs are never sent.** A yes sends a summary after each later review only; uploading past runs
  on opt-in was out of scope.
- **The question is asked again only where it was never answered.** No (or Enter) stores No and is
  never asked again; without a terminal nothing is stored, so the next interactive `init` asks. The
  consent text shown by `init` and `telemetry on` is `src/telemetry/text.ts`.
- **`layout` and siblings.** `distributed` is sent when the run read sibling repositories from the
  workspace manifest, which the run already knows; sibling names are never sent. Telling `monorepo`
  from `single` needed a rule, so until then the value is `unknown` rather than a guess.
- **The receiver's contract came first.** Its HTTP contract was written in this repository before the
  endpoint existed, like the spend ledger's ([ledger-api.md](../ledger-api.md)), so anyone can check
  what the client sends against it. The service itself is not in this repository.
- **No queue.** One attempt in the same process after the result is written, with no retry queue on
  disk, so nothing is ever pending between commands.
- **Out of scope:** telemetry from Actions runs; uploading past runs; publishing usage statistics;
  collecting review text or raw error messages; treating finding counts as evidence of correctness; a
  deletion command (to ask for deletion, `wachiman telemetry status` prints the installation ID, which
  the owner sends with the request before any reset).
- **Retention** was an open question, proposed as deletion after 90 days with no aggregates kept; it
  was settled that way ([telemetry-api.md](../telemetry-api.md#what-the-receiver-does)).
- **What had to change in the same release:** [on-your-machine.md](../on-your-machine.md#telemetry)
  (fields, endpoint, how to turn it off; the rules its Telemetry section had already published were
  met by the design); "sends no telemetry" became "sends no telemetry unless you opted in (in
  `wachiman init` or with `wachiman telemetry on`)" in `README.md`, [local-review.md](../local-review.md)
  and [faq.md](../faq.md); the local-review decision on the promise and the spend report and
  distributed-repo feature docs; the network-call inventory test; an entry in
  `wachimanDataCollection` (printed by `wachiman upgrade`) and a `CHANGELOG.md` call-out, as
  CONTRIBUTING.md requires for any change that sends usage data; [cli.md](../cli.md) (the `init`
  question, the `wachiman telemetry` command, the `init --json` field, and its old "Wachiman sends no
  usage data today" line). The website, privacy policy and terms were to change with the receiver,
  outside this repository.
- **The checks it required**, all present: a summary built from a run whose config, remotes, paths and
  environment hold marker strings (a GitHub login, an email, a repository name, a token) carries none
  of them (`src/telemetry/summary.test.ts`); no call without the stored yes, in `init` without a
  terminal, or with `WACHIMAN_TELEMETRY=0` (`src/telemetry/consent.test.ts`,
  `src/telemetry/report.test.ts`); a failing or hanging endpoint leaves output and exit code unchanged
  and adds no more than the timeout (`src/telemetry/send.test.ts`); with a stored yes and `CI` or
  `GITHUB_ACTIONS` set no call is made, and `telemetry on` refuses without a terminal
  (`src/telemetry/command.test.ts`); with `DO_NOT_TRACK` no call is made and interactive `init` does
  not ask (`src/init/telemetry.test.ts`); the schema in `docs/` and the
  client's builder are checked against each other (`src/telemetry/contract.test.ts`).

## Status unclear (owner to confirm)

- `layout`: `single` and `monorepo` stay reserved until a rule tells them apart; keep them reserved or
  drop them from the schema?
- Whether the CLI shows the last payload (`wachiman telemetry show`) or only writes it to a file was
  left open in the spec; neither is built. Keep it as an open question, or drop it?
