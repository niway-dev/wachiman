# The usage store build: the record behind the decisions

This page keeps the measurements and the compiler details behind
[the usage store build](../features/usage-store-build.md): why the store is built ahead of time, what
the lab showed, and why a separate TypeScript compiler checks it.

## Why build ahead of time

The owner asked for Reylo by name in the design conversation of 2026-12-02 and chose to build it ahead
of time rather than load it at run time. The build is byte-reproducible: the same bytes came out of two
checkouts at different paths, built from different working directories (`scripts/build-usage.ts`
changes into the repository root, because Bun writes each bundled file's path, relative to the working
directory, into the output). It was checked on Linux only; a rebuild on another operating system is not
yet shown to match, and CI on Linux is the authority.

## The lab run (2026-12-02)

Checked with `reylo@0.9.0`, Bun 1.4.5 and Reylo's own Bun example: one built file of 125 kB, importing
only `bun:sqlite`, ran alone with no `node_modules`, the same with `DATABASE_URL` unset and set to an
unrelated database. The 125 kB is for three queries, almost all of it Reylo's runner, so more queries add
little.

## What the dependency test checks

The built module imports nothing at all today (the caller passes the connection in), so the dependency
test requires "no package other than `bun:sqlite` and `node:*`", not that `bun:sqlite` appears.

Reylo's native engine (`@reylosql/engine-*`, an optional dependency of `reylo`, which 0.9.0 pins to
exactly 0.9.0 for every platform) and TypeScript's native compiler (`@typescript/typescript-*`) are
installed by those two packages for development only; neither is bundled or published.

## Why a pinned TypeScript 7.1 checks the store

- `bun check` cannot type a `.sql` import (TS2307, also with `contentMappers` in the tsconfig), and only
  TypeScript 7.1 can run Reylo's content mapper.
- The root `tsconfig.json` leaves `src/usage` out of `bun check` and the ratchet; `bun run check:usage`
  checks `src/usage/` alone.
- A separate step with one pinned compiler has fewer moving parts than emitting declarations, which
  would leave the store's own code untyped.
- `typescript` 7.1.0-beta was a beta on 2026-12-02: its `contentMappers` entry needs
  `extensions: [".sql"]`, which the 7.1.0-dev snapshot of 2026-11-18 did not. Licence: Apache-2.0.
- `src/usage/` imports a few root modules (`repositoryKey`, the cost constants), so `tsc` also checks
  them, and the root ratchet's known errors would fail the step. That is why `check:usage` prints and
  counts only diagnostics of files under `src/usage/` and of `scripts/usage-schema-fixture.ts`.

## The size guard

The `usage` CI job fails when the built file grows by more than 20% over the base branch tip's. The PR
label `usage-bundle-growth` lets a legitimate Reylo upgrade through, and the job still reports the
growth.
