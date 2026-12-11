# Spend report: background, non-goals and open items

This record backs the [spend report](../features/spend-report.md) feature doc: why one report covers
laptop and Actions runs, what the design excluded, the details the code changed, and the question
left to the owner. Issue #205. It depends on the spend ledger of [pull request 129](https://github.com/niway-dev/wachiman/pull/129) (`GET /v1/entries`, ledger API contract v1): until it is deployed, `wachiman ledger pull` has nothing to talk to and everything else works without it.

## Why one report

The local index was designed with a reopen signal: "the owner wants one dashboard for laptop and
GitHub reviews". That signal was met. `status` and `dashboard` showed only what `local --history`
kept, while GitHub Actions runs spend too, and the spend ledger already recorded them per run, with
their calls and credential (`auth`: an API key is billed, a subscription token gives an estimate).
Reading the ledger on the laptop gave one view of both without the laptop sending anything.

The design depended on the ledger API's `GET /v1/entries`; without it `ledger pull` had nothing to
talk to and everything else still worked. The route now exists in the
[ledger API contract](../ledger-api.md#get-v1entries) and the spend ledger has shipped.

## Non-goals

- Laptop runs never count against the ledger limit; the limit is best-effort and Actions-only.
- No hosted page in this repository; Wachiman runs no service.
- The laptop sends no figure anywhere through this path. Opt-in usage metrics exist as a separate
  feature with their own consent; the spend report sends nothing.

## Superseded details

- The design bumped the index schema to version 3 for ledger entries and calls; the index is now at
  version 4 (`src/store/index.ts`). What holds: a version mismatch rebuilds the index.
- The design swept stale temporary files at every pull start; the code removes only those over an
  hour old.

## Status unclear (owner to confirm)

- **Repository identity.** The same repository can appear under two identities in the report: the
  ledger's `owner/name` and the local clone key. Unifying them was left undecided by the design and
  is not tracked anywhere found on 2026-12-12.
