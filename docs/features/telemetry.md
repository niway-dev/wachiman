---
title: Usage telemetry
description: The opt-in usage summary a laptop review or answer sends after an explicit yes, with a random installation ID and never an account identifier.
lastVerified: 2026-12-12
paths:
  - src/telemetry/
  - src/tracking.ts
  - src/init/telemetry.ts
---

## What it does

Wachiman has no view of how it is used outside the owner's machines: diff sizes, chunk counts, tokens,
failures. After a developer says yes, each finished `wachiman local` review and each `wachiman ask`
answer sends one small summary of numbers and fixed categories to a usage receiver; without that yes
nothing is sent. It carries a random installation ID and never code, paths, repository names or any
account's identifier. The user page is [on-your-machine.md](../on-your-machine.md#telemetry) and the
wire contract is [telemetry-api.md](../telemetry-api.md); this page keeps the rules behind them.

## How it works

1. Consent: interactive `wachiman init` asks once, default No (`askTelemetry`); `wachiman telemetry on`
   shows the same text and asks `[y/N]`. Both store the choice in `<home>/telemetry.json` (mode 0600),
   never in a repository. A first yes creates a random v4 UUID, kept across `off` and `on`;
   `telemetry reset` makes a new one; `off` and `status` work anywhere (`src/telemetry/command.ts`).
2. Without a terminal, with `--json`, `--yes` or `--dry-run`, `init` stores nothing; `init --json`
   reports `telemetry: "pending"` (or `yes`, `no`, `blocked`) so an agent relays the question and
   never answers it.
3. `telemetryAllowed` sends only with a stored yes and its ID, and nothing blocking: `DO_NOT_TRACK`,
   `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no`, or any non-empty `CI` or
   `GITHUB_ACTIONS`. `usageDataAllowed` in `src/tracking.ts` is the one gate any collection must pass.
4. After the report is written, `reportRun` (`src/telemetry/report.ts`) turns the result into a
   `TelemetryRun` from numbers and enums only, and `buildSummary` builds the `wachiman.telemetry/1`
   document field by field. It never throws and never prints. An interrupted run sends nothing.
5. `sendSummary` (`src/telemetry/send.ts`) makes one POST to `https://usage.wachiman-api.dev/v1/usage`,
   one attempt, a 2-second timeout, no redirect, no queue; every failure is swallowed.
   `WACHIMAN_TELEMETRY_URL` replaces the address only with `https:` or loopback `http:`.

## Contracts

- **The review never depends on it:** the send runs after the report, so it cannot change the output
  or the exit code; a hanging endpoint adds at most about 2 seconds (`src/telemetry/send.test.ts`).
- **An allowlisted body:** the fields, limits (4096 bytes) and answers are in
  [telemetry-api.md](../telemetry-api.md); `src/telemetry/contract.test.ts` keeps that page equal to
  the code, and `src/telemetry/summary.test.ts` plants a login, an email, a repository name, a token
  and a path in a run and asserts none reaches the summary.
- **The local-mode promise:** "Wachiman makes no GitHub requests in local mode and sends no telemetry
  unless you opted in (in `wachiman init` or with `wachiman telemetry on`); your code is sent to your
  configured Claude account for the review." Public pages carry it, not "sends no telemetry". This is the
  2026-11 wording: with `WACHIMAN_PROVIDER=codex` the code goes to the signed-in Codex instead
  ([local Codex](local-codex.md)); the README names both, the other public pages still say only "Claude account".
- **Network inventory:** the receiver is listed in [on-your-machine.md](../on-your-machine.md), and
  `test/egress.test.ts` checks the inventory against the call sites.
- **Announced:** `wachimanDataCollection` in `package.json` names the release that started sending
  (1.22.0); `wachiman upgrade` prints it (`src/upgrade/command.ts`).
- **The receiver is hosted, and separate:** it is not in this repository and shares no account, key or
  storage with the spend ledger. Its promises (no IP kept, 90-day retention) are stated in
  [telemetry-api.md](../telemetry-api.md#what-the-receiver-does) and not verifiable here.

## Decisions

- **Opt-in only, by two routes.** `init` asks once, default No; `wachiman telemetry on` asks the same
  and needs a terminal outside CI. No terminal, CI or an agent never counts as a yes, and
  `DO_NOT_TRACK` ([donottrack.sh](https://donottrack.sh/)) overrides a stored yes and stops the `init`
  question. *Rejected:* on by default with an opt-out (more data, but it breaks the promise already
  published, which said "possible to turn off", and the trust it bought). *Reopen when:* telemetry
  from Actions runs is wanted; that is a later decision with its own switch.
- **No account identifier, ever.** Nothing is read for identification, hashed, derived or sent from a
  GitHub, Claude, OpenAI or other account, nor from email, credentials, hostname, machine IDs,
  repository names, remotes or paths; credentials used for a review do not authorize using that
  identity. *Rejected:* hashed account IDs to count people (a hash of a known login is recovered by
  hashing the login: an identifier with extra steps); a route on the spend ledger (less
  infrastructure, but the ledger knows accounts, and keeping them apart is what makes this checkable).
  *Reopen when:* anyone shows a summary can be linked back to an account or a repository.
- **A random installation UUID, and the docs say pseudonymous.** It names an installation, not a
  person, and is resettable; the docs never promise anonymity.
  *Reopen when:* (proposed) a question needs to tell installations of one person apart, or the ID
  is shown to link to a person.
- **An allowlisted summary, one per review.** Built field by field from a published schema of numbers
  and bounded categories; never the SQLite index, history files, code, prompts, model output or error
  text. *Rejected:* uploading the local SQLite history (simplest, but it carries finding text, paths
  and repository keys, and nothing guarantees what it holds next release); manual export only
  (`wachiman telemetry export`, the user sends a file: safe, but almost nobody sends it, so it measures
  nothing). *Reopen when:* a question needs a field outside the schema: add it to the schema, the
  docs and the prompt (the consent text in `src/telemetry/text.ts`) first, and bump the schema version.
- Not goals: telemetry from Actions runs, publishing usage statistics, measuring review quality from
  finding counts. [Record](../research/2026-12-12-telemetry-record.md).

## Gotchas

- The data comes only from people who said yes, a biased sample; it shows usage, not quality, and
  finding counts are output volume, not confirmed bugs.
- `telemetry off` stops sending from the next review; it deletes nothing already received. Send the
  installation ID from `telemetry status` with a deletion request before any `reset`.
- `layout` values `single` and `monorepo` are reserved; only `distributed` and `unknown` are sent.
