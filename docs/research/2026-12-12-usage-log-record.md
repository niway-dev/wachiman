# Usage log: the record behind the always-on decision

This record keeps the provenance of the [usage log](../features/usage-log.md#decisions) decisions, the
decisions as first written where the code later differed, and the consequences that are intent rather
than built behavior. The current behavior is in the feature doc and the user page
[usage-log.md](../usage-log.md).

## Provenance

- Proposed 2026-12-02; the owner accepted the decisions in the design conversation, and they took effect
  with the release that shipped stage 1 of the usage log. All of them are built.
- It amended the first [review history](../features/history.md#decisions) decision and the
  [local store](../features/local-store.md#contracts) rule "the run files stay the record".
- The design it followed is the [stage 1 spec](../specs/2026-12-02-local-usage-log-design.md); the wider
  picture, including what may later be sent, is in the
  [base decisions](../specs/2026-12-02-usage-log-base-decisions.md).
- [Repository memory](../features/repository-memory.md) amended it: the drafting call of `memory seed` is
  also recorded ([memory seed issue](https://github.com/niway-dev/wachiman/issues/381)). Built:
  `src/memory/seed-command.ts` opens a usage run unless `GITHUB_ACTIONS` is set, with command `seed`.

## Why the log is not behind a setting

The [opt-in rule](../features/repository-settings.md#decisions) covers what could change a consumer's
reviews or fail their build. This log changes no review, nothing on standard output and no exit code,
never runs on GitHub Actions, and a write that fails is only a warning on standard error. A
per-repository switch would also bring back the lost spend the log exists to stop.

## What changed after the decision

- **Import.** The decision said existing run files are imported once, marked as imported, with what
  they lack left empty. The code made it a manual, repeatable command, `wachiman usage import`
  (`src/usage-admin.ts`, `src/usage/admin.ts`): each run file is added once and running it again adds
  nothing.
- **Status line.** The decision was written as "none is implemented"; stage 1 and the memory-seed
  amendment have since shipped.

## Consequences as written

- Every laptop run writes a few rows to a local SQLite file; the review itself is unchanged.
- Paths and branch names stay on the machine for up to a year, against 30 days for run files; project
  rows (repository key, root, name) stay until forget. None of it leaves the machine, and forget removes
  it, except a database set aside as damaged, which forget names for the user to delete.
- The package gained a store module built ahead of time (the zero-dependency amendment of 2026-12-02,
  now in [usage store build](../features/usage-store-build.md)).
- The local dashboard can answer spend questions across projects from one query. **Designed, not
  built:** on 2026-12-12 the dashboard still reads run files, not `usage.sqlite`.
- Reference pages that said a laptop run stores nothing without `--history` changed in the same release
  ([history](../features/history.md), [local store](../features/local-store.md)).

## Designed, not built: stage 2

Sending anything, to Niway or to a team, is stage 2. It needs its own amendment of the
[telemetry](../features/telemetry.md#decisions) decisions, which today exclude Actions telemetry and any
account identifier. The upload id per project and the unused `shared_id`, `send` and `send_from`
columns are there so a later upload rewrites no rows. The stage-2 design is in the
[usage log architecture spec](../specs/2026-12-02-usage-log-architecture.md) and the base decisions.
