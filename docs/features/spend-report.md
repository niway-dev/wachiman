---
title: Spend report
description: The laptop reads a connected spend ledger into local day files, and one pure report covers laptop and GitHub Actions runs for `status` and `dashboard`, split by source and credential.
lastVerified: 2026-12-22
paths:
  - src/ledger-read/
  - src/ledger-sync/
  - src/spend/
  - src/status/
---

## What it does

Without a ledger connection, `status` and `dashboard` show only what `local --history` kept, but GitHub Actions runs
spend too and the [spend ledger](spend-ledger.md) records them per run, with their calls and
credential. A developer may connect the laptop to that ledger, download its entries, and
explicitly upload finished local runs from `usage.sqlite`; one report then covers laptop and
Actions runs without counting uploaded local runs twice or against the Actions limit. A laptop
that never connects sees no change except one line on the dashboard saying how to connect.
Commands for users: [`ledger`](../cli.md#ledger) and
[the local dashboard](../local-dashboard.md). Issue #205.

## How it works

1. `wachiman ledger connect <url>` reads the ledger token (read for `pull`, or sync-scoped for
   `push`) from standard input without echo and writes `<home>/ledger/credentials.json`
   (`{url, token}`, mode 0600, via a temporary file); `ledger disconnect` deletes it. `WACHIMAN_LEDGER_URL` and `WACHIMAN_LEDGER_TOKEN` override the file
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
   `--refresh` on either pulls first; `status --source laptop|actions|all` filters. Entries whose
   additive `source` is `"local"` are skipped when building Actions rows in both surfaces.
6. **Explicit on-demand push (current repository only).** `wachiman ledger push` (and its top-level
   alias `wachiman sync`) resolves the current git repository and requires a normalized GitHub
   `origin` remote (`owner/repo`), refusing locally with a `UsageError` before any network call
   otherwise. It reads finished runs (`complete`/`failed`, `uploaded_at IS NULL`) from
   `<home>/usage.sqlite` for that repository only — never sweeping other repositories on the
   machine. `src/ledger-sync/payload.ts` maps them through a strict allowlist into `POST /v1/ingest`
   batches split by both 50 runs and the 512 KiB body limit, requiring `project.repository`; calls
   past the 200-per-run cap are dropped from the batch, reported in `droppedCalls` and never marked
   uploaded. `src/ledger-sync/push.ts` refuses redirects, times out after 30 s, honors `Retry-After`
   on 429/503, handles `403 not_linked` (repository not linked and approved on the account)
   distinctly from `403 forbidden` (read-only token), and marks `runs.uploaded_at` and
   `calls.uploaded_at` only for ids the ledger confirmed. `--dry-run` prints counts for the current
   repository without credentials or network; `--machine` overrides the label for that push only
   (`sync-config --machine` stores it persistently), and `DO_NOT_TRACK` stops the upload.
7. **Sync configuration.** `wachiman ledger sync-config` reads or writes `<home>/ledger/sync.json`
   (mode `0600`: `{machineLabel?}`) via `--machine <label>` and `--status`. There is no background
   or post-run auto-sync: `local`, `loop`, and `ask` never contact the spend ledger.

## Contracts

- **Requests only on demand:** `ledger pull`, `ledger push`/`sync`, and `--refresh` are the only
  laptop requests to the ledger, to the connected URL only. `local`, `loop`, and `ask` never make
  ledger requests. The read side uses `GET /v1/entries`; push uses `POST /v1/ingest` for the current
  GitHub repository only; both refuse redirects. Without them nothing is requested. `--dry-run`
  makes no request and needs no credentials; a non-GitHub repository or `DO_NOT_TRACK` stops push
  as a usage error before any network call.
- **The token stays in one file:** never printed, logged, put in an error, the page or the index.
  The URL must be https, or http only for `localhost`, `127.0.0.1` or `[::1]`, with no user info.
  A read token can call only `GET /v1/entries` and is refused (403) on upload; a sync-scoped token
  uploads local runs. Anyone who can read the home folder can read the entries and tokens.
- **Spend is finished runs.** Unsettled reservations and unreserved runs are their own lines; a period
  outside the downloaded days (or before the first laptop run) is "no data", never zero; weeks start
  Monday UTC.
- **Billed and estimated dollars are never merged without the split;** every figure is split by
  source and credential.
- **Laptop runs never count against the ledger limit.** The limit is best-effort and counts Actions
  runs only; entries uploaded with `source: "local"` are marked so and skipped when building
  Actions rows.
- **Pure report:** rows in, report out; no file, network or Bun-only API, so a web page can reuse it.

## Decisions

- **Read by default; strictly on-demand single-repo push only.** Local mode makes no GitHub request
  and sends no telemetry unless the developer opted in (`wachiman init` or `wachiman telemetry on`,
  see [telemetry](telemetry.md)). Uploading local spend happens strictly on demand when the
  developer connects a sync-scoped token and runs `wachiman ledger push` or `wachiman sync` inside a
  linked GitHub repository; there is no post-run auto-sync and no cross-project `--all` sweep, so a
  developer can never accidentally upload personal repositories or trigger background network calls
  from `local`/`loop`/`ask`. *Rejected:* sending on connect or by default (contradicts the read-only
  default); post-run auto-sync hooks and `--all` / `--all-projects` sweeps (risk sweeping unapproved
  or personal repositories in the background); accepting repositories without a linked GitHub
  `owner/repo` (the CLI refuses missing or non-GitHub `origin` remotes locally before any request,
  and the ledger refuses unlinked or unapproved GitHub repositories with `403 not_linked`, storing
  nothing); a second credential store or OAuth device flow (reuses `~/.wachiman/ledger/credentials.json`, mode
  0600, while read-only tokens get `403 forbidden` on write); uploading `history/*.json` run files
  (they quote code; the always-on `usage.sqlite` holds only figures and names); the dashboard
  calling the ledger live (breaks the offline page with no request and no script, and needs network
  and token when opened). *Reopen when:* self-serve OAuth device flow (`wachiman login`) ships, or
  local runs need finding-level verdicts synced.
- **Read split by source.** `GET /v1/entries` entries carry an additive optional
  `source: "actions" | "local"`; `pull` keeps them, while `status` and `dashboard` skip
  `source === "local"` when building Actions rows. *Rejected:* a second route or filter only for
  local entries (another contract), or counting both sources in Actions rows (double-counts
  `status` and the limit). *Reopen when:* the local dashboard must read remote laptop runs from
  another machine, or the ledger API changes `GET /v1/entries` incompatibly.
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
- **Sync is explicit and idempotent:** `local`, `loop`, and `ask` never touch the ledger; an
  explicit `wachiman ledger push` / `wachiman sync` reports its error and exit code directly. Only
  confirmed ids are watermarked, so a retry resends the rest idempotently. Calls past 200 per run
  are dropped from the wire body, counted in the summary, and left unmarked.
- **Mixed-credential laptop runs land in `unknown`:** when active roles of one local run use
  different credentials, history stores the single label `mixed` and has no per-role dollar split,
  so `status` and the dashboard show the run's dollars as unknown credential rather than guessing a
  billed/estimated split; the run's own report names the mixed credentials.
