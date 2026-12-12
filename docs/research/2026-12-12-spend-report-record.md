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

## Designed, not built: usage and spend by model from GitHub data

An earlier design (proposed 2026-10-31, referencing issue #43; written when the product was still called "Wachi",
so its names read `wachi stats` and `wachi:usage`) answered the same need from the other side: read
spend from the reviews already posted in the consumer's GitHub, and send nothing anywhere. None of it
is on `main` on 2026-12-12: there is no hidden usage line (no `wachi:usage` in `src/`) and no `stats`
command. What was built instead covers part of the need from the laptop: this spend report (laptop runs
plus pulled ledger entries), the [usage log](../features/usage-log.md) and the opt-in
[telemetry](../features/telemetry.md). It reused three rules of its time: no hosted service, zero
dependencies, and the engine signature of issue #45 (`<!-- wachi:review -->`, built:
`SIGNATURE_REVIEW_SOURCE` in `src/engine.ts`).

**The need.** An organisation wants to see what Wachiman costs, by model, by repository and over time,
the way Pullfrog's console shows spend and runs. Pullfrog builds that console from data each run sends
to its backend (`PATCH /api/workflow-run/{id}` with model, tokens and `costUsd`, plus a `run-context`
call, read in its action source; [research note](2026-10-30-pullfrog-and-coderabbit.md)). Wachiman
already writes the model and the cost into every review it posts, so the data is in the consumer's
GitHub.

**Its decisions, as designed.**

1. Document the provider console as the zero-build answer: a dedicated API key or workspace for
   Wachiman gives spend by model and day, and a spend limit. Why: the user brings their own key, so the
   provider already meters it.
2. Every review carries one hidden, engine-written usage line, for example
   `<!-- wachi:usage {"v":1,"model":"claude-sonnet-5-5","cost":0.82,"batches":2,"files":14,"ms":95000} -->`.
   Why: the visible footer is for people and may change; after issue #45 the model cannot forge a hidden
   comment, so the line is trustworthy.
3. A `stats` command reads usage lines with `gh` and prints spend, runs and cost per model, per
   repository and per week. Why: the same read path as `src/precision.ts`; the data never leaves GitHub.
4. It joins spend with precision: cost per correct finding, by model. Why: the number that decides which
   model to run, and no hosted console offers it.
5. Reviews older than the usage line are parsed from the visible footer, with fewer fields. Why: keeps
   history without a migration.
6. No upload, anonymous or not, and no generated install ID (see the rejection below).

**The usage line, as designed.** Written by the engine after posting, never by the model; rendered after
the visible footer and before the incremental marker, which stays the final line (issue #45). Versioned
(`"v":1`). Fields: `model`, `provider`, `cost` (USD, nullable), `tokens` (input, output, cache read,
cache write, when the provider reports them), `batches`, `files`, `ms`, `partial` (budget or coverage
cut). The reader accepts the line only in a review that carries the engine signature and only as an
engine-written footer line, with the same position rule as the marker.

**The `stats` command, as designed.** Input: one repository or a list, a date range, `--json` or a
Markdown table. Output: runs, spend, cost per run and cost per correct finding, grouped by model,
repository and ISO week; precision comes from the existing verdict reader. Rate limits: one `gh api` page
walk per pull request, like `src/precision.ts`; large organisations use option 2 on a schedule.

**Options it weighed.**

0. Provider console only. Nothing to build; shows spend per key, model and day. Against: no
   per-repository or per-pull-request split, no link to precision. Kept as decision 1.
1. `stats` over GitHub data. Against: someone has to run it; it is not an always-open panel. Chosen.
2. Scheduled organisation report: a weekly workflow in a private organisation repository runs `stats`
   across the organisation's repositories, writes the result to the job summary, and commits a
   `usage.csv` plus a static HTML page with inline SVG charts (no dependencies). Against: it needs a
   read-only token that reaches every repository (fine-grained PAT or GitHub App), one more credential
   to maintain. Private GitHub Pages exists only on Enterprise Cloud (GitHub documentation, not
   re-checked); on other plans publishing to Pages would expose spend, so the page is read inside the
   private repository or downloaded. Left as open question 1.
3. Client-side encrypted sync to a Wachiman server: the key lives in the user's GitHub secret, the
   server stores blobs it cannot read, and the browser decrypts. Works, but it is a hosted service with
   availability, breach and GDPR duties, and contradicted the no-hosted-service non-goal of the time. Not
   pursued unless a customer requires it.

**Rejected: an upload keyed by a generated ID** (so that no user data leaks).

- A stable ID is a pseudonym, not anonymity: it links every run of one organisation, and timing,
  repository count and spend pattern can re-identify it.
- The owner must prove the ID is theirs to see their own dashboard; at that moment the server knows who
  they are.
- It is a hosted service, a non-goal whose reopen condition was not met.

Two needs were mixed in the idea: the user's dashboard needs full detail and can live entirely in
GitHub; the maintainer's product metrics need only coarse, opt-in aggregates. That second need later
became the opt-in [telemetry](../features/telemetry.md), which kept the pseudonym and says so
([telemetry record](2026-12-12-telemetry-record.md#why-a-generated-id-upload-was-rejected-before-and-what-changed)).

**Its open questions.**

1. An organisation-wide scheduled report (option 2). Default: documented as a recipe, built only when an
   organisation asks for it.
2. Codex cost detail. The Codex adapter must account for its own cost; whether it reports dollars or
   only tokens was not verified. Default: record tokens and leave `cost` empty when the provider gives
   none; never estimate silently.
3. Product telemetry for the maintainer (coarse, opt-in aggregates). Out of this design; it would change
   the promise that nothing leaves the repository and needed its own decision (since built as
   [telemetry](../features/telemetry.md)).

**Out of scope:** a hosted dashboard, any data sent to a Wachiman server, real-time charts.

**Unverified claims it rested on:** private GitHub Pages being Enterprise Cloud only (GitHub
documentation, not re-checked); the Anthropic and OpenAI consoles showing spend per key and model and
supporting spend limits (from their consoles; per-workspace limits not re-checked).

## Status unclear (owner to confirm)

- **The GitHub-data usage view.** Is reading spend from posted reviews (the hidden usage line, `stats`,
  cost per correct finding) still wanted now that the spend ledger, this report and the usage log exist?
  No open pull request builds it (checked 2026-12-12). The only id it carried, issue #43, is closed and
  is titled about repository memory, thread follow-up and incremental review, so nothing tracks it.

- **Repository identity.** The same repository can appear under two identities in the report: the
  ledger's `owner/name` and the local clone key. Unifying them was left undecided by the design and
  is not tracked anywhere found on 2026-12-12.
