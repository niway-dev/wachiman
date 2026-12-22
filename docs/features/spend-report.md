---
title: Spend report
description: The laptop reads a connected spend ledger into local day files, and one pure report covers laptop and GitHub Actions runs for `status` and `dashboard`, split by source and credential.
lastVerified: 2026-12-12
paths:
  - src/ledger-read/
  - src/spend/
  - src/status/
---

## What it does

Without a ledger connection, `status` and `dashboard` show only what `local --history` kept, but GitHub Actions runs
spend too and the [spend ledger](spend-ledger.md) records them per run, with their calls and
credential. A developer may connect the laptop to that ledger and download its entries; one report
then covers laptop and Actions runs. A laptop that never connects sees no change except one line on
the dashboard saying how to connect. Commands for users: [`ledger`](../cli.md#ledger) and
[the local dashboard](../local-dashboard.md). Issue #205.

## How it works

1. `wachiman ledger connect <url>` reads the read token from standard input without echo and writes
   `<home>/ledger/credentials.json` (`{url, token}`, mode 0600, via a temporary file);
   `ledger disconnect` deletes it. `WACHIMAN_LEDGER_URL` and `WACHIMAN_LEDGER_TOKEN` override the file
   field by field (`src/ledger-read/credentials.ts`).
2. `wachiman ledger pull [--since <n>d]` (35 days by default, at most 92) calls `GET /v1/entries` of the
   [ledger API](../ledger-api.md#get-v1entries) with a 30 s timeout and refuses a redirect, so the token
   is never sent to another address.
3. The pull writes one file per UTC day, `<home>/ledger/<account>/<day>.json`
   (`wachiman.ledger-day/1`), replaced whole so no entry is stored twice, and `pull.json`
   (`wachiman.ledger-pull/1`): when it pulled, the merged ranges of days covered, and the limits the
   ledger reported. Temporary files over an hour old are swept first.
4. `src/spend/report.ts` builds the report from rows: `source` (`laptop` or `actions`), `state`
   (`settled`, `reserved`, `unsettled`, `unreserved`) and credential (`api-key` is billed; an OAuth
   token or subscription is an estimate; anything else unknown).
5. `status` reads the history and the pulled day files directly; `dashboard` reads them through the
   [local store](local-store.md) index, rebuilt from the day files. Both render the same report.
   `--refresh` on either pulls first; `status --source laptop|actions|all` filters.

## Contracts

- **Requests only on demand:** `ledger pull` and `--refresh` are the only laptop requests to the
  ledger, to the connected URL only. Without them nothing is requested.
- **The token stays in one file:** never printed, logged, put in an error, the page or the index.
  The URL must be https, or http only for `localhost`, `127.0.0.1` or `[::1]`, with no user info.
  Anyone who can read the home folder can read the entries; the read token can call only
  `GET /v1/entries`.
- **Spend is finished runs.** Unsettled reservations and unreserved runs are their own lines; a period
  outside the downloaded days (or before the first laptop run) is "no data", never zero; weeks start
  Monday UTC.
- **Billed and estimated dollars are never merged without the split;** every figure is split by
  source and credential.
- **Laptop runs never count against the ledger limit.** The limit is best-effort and counts Actions
  runs only.
- **Pure report:** rows in, report out; no file, network or Bun-only API, so a web page can reuse it.

## Decisions

- **The laptop reads; it never sends.** Local mode makes no GitHub request and sends no telemetry unless the developer opted in
  (`wachiman init` or `wachiman telemetry on`, see [telemetry](telemetry.md));
  reading from a service the user connected is not sending, but must be explicit and opt-in.
  *Rejected:* the laptop sending its runs to the ledger (contradicts that rule; may return as a
  separately designed opt-in); the dashboard calling the ledger live (breaks the offline page with no
  request and no script, and needs network and token when opened). *Reopen when:* a platform login
  replaces the read token; or the ledger API changes `GET /v1/entries` incompatibly.
- **Day files are the record; no second store.** The index is rebuilt from them. *Rejected:* a
  separate store for ledger data (a second thing to corrupt). `status` reads the day files, never the
  index, so it answers when the index cannot be written. *Reopen when:* (proposed) reading the day
  files directly makes `status` noticeably slow.
- **One pure report for both commands.** Both surfaces show the same figures and a hosted page could
  reuse the module. *Rejected:* no alternative was recorded. *Reopen when:* (proposed) one surface
  needs a figure the shared report cannot express. Background and non-goals:
  [record](../research/2026-12-12-spend-report-record.md#why-one-report).

## Gotchas

- **Limit lines ignore filters:** they show the whole account's figure from every pulled ledger row,
  whatever `--source` or repository is selected.
- **Only the account pulled last is read.** Earlier accounts' folders stay and are ignored, so a
  figure never adds two accounts or compares one account's spend with another's limit.
- **A narrower later pull** keeps day files outside its range; a day inside the range with no
  entries has its file deleted, and the command prints how many.
- **The same repository may appear under two identities:** the ledger's `owner/name` and the local
  clone key. Unifying them is undecided
  ([record](../research/2026-12-12-spend-report-record.md#status-unclear-owner-to-confirm)).
- **Billed is a credential category, not an invoice:** `billed (API key)` means spend metered to an
  API key, as opposed to `estimated` on a subscription; the dollar amount on both sources is
  computed from token counts at configured prices. Local api-key runs (OpenCode
  `WACHIMAN_OPENCODE_AUTH=api-key`) are therefore estimates of the API-key charge, not the
  provider's final bill.
- **Mixed-credential laptop runs land in `unknown`:** when active roles of one local run use
  different credentials, history stores the single label `mixed` and has no per-role dollar split,
  so `status` and the dashboard show the run's dollars as unknown credential rather than guessing a
  billed/estimated split; the run's own report names the mixed credentials.
