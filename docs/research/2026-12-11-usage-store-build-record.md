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

Checked with `reylo@0.9.0`, Bun 1.4.5 and Reylo's own Bun example, built through `Bun.build` and the
`reylo/esbuild` plugin: one built file of 125 kB, importing only `bun:sqlite`, ran alone with no
`node_modules`. The text `DATABASE_URL` is absent from the file, and it ran the same with the variable
unset and set to an unrelated database. The 125 kB is for three queries, almost all of it Reylo's runner, so more queries add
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

## How Reylo was chosen (2026-12-01 to 2026-12-02)

**The ask.** In the intake of the usage log (2026-12-01) the owner wanted one of Reylo (reylo.dev) or
Drizzle ORM (orm.drizzle.team/benchmarks), so that the same model could serve SQLite locally and
PostgreSQL remotely, with Bun staying the runtime. The owner preferred Reylo, subject to research, and
forked it to read its code. Its author said (reported by the owner, not verified here): Reylo is almost
entirely a build-time tool; at run time it is bring-your-own-driver, so speed is the driver's; it adds
custom decoding only for some (mostly older) drivers, with low single-digit-percent overhead; it
recommends benchmarking against the current setup; and it compares itself favourably with Prisma's
round trips. The base decisions then recorded "the owner trusts and adopts Reylo", with Reylo Migrate
for migrations.

**What its pages said** (reylo.dev and reylo.dev/docs/migrate, read 2026-12-01): a type-inference engine
for SQL, where `.sql` files with named parameters are imported into TypeScript with inferred parameter
and result types, by sending each query to a live development database and mapping its type
descriptors; a migration CLI (`reylo migrate init|new|dev|deploy|status`, plain-SQL migrations, a lock
file, refuses drops and ambiguous renames without a flag); PostgreSQL, MySQL, SQLite and ClickHouse,
with the drivers `pg`, postgres.js, `mysql2`, `better-sqlite3` and `@clickhouse/client`. Not stated
there: `bun:sqlite` or Bun support, licence, version or release dates, any performance figure, and
whether type generation is build-time or runtime; each was checked in its repository before the choice.

**What was checked in the fork (2026-12-02):**

- Setup, run, type check and tests pass with `bun:sqlite` on `reylo@0.9.0` (MIT).
- It requires TypeScript 7.1, which its own README calls beta, for type checking only.
- Its bundler plugins read each query's types from a live database while building. For SQLite that is
  a file created by `reylo migrate dev`, cheap in CI; PostgreSQL would later need a real database in CI.
- On Cloudflare Workers with a Durable Object, its docs describe queries on the object's SQLite storage
  and migrations embedded in the bundle. The standard Wrangler bundler takes no plugins, so a Worker
  needs Vite or a custom build step, and a rule so `.sql` files are not treated as text. Its own example
  was copied and run locally: type check passes, six tests pass inside the Workers runtime, the Durable
  Object runs its migrations and queries, and the built Worker is 127 kB. Not deployed. Not confirmed:
  whether an older Cloudflare test pool works with it.

**Speed** (local lab, `reylo@0.9.0`, Bun 1.4.5; illustrative: one `SELECT` by primary key on a
three-row SQLite file, 200,000 iterations, one machine; the package pinned Bun 1.3.4 then, where none of
it was run):

| Layer on `bun:sqlite` | Time per query |
| --- | --- |
| `bun:sqlite` used directly, prepared | 2.4 µs |
| Drizzle, statement prepared once | 2.6 µs |
| Reylo `runSync` | 4.0 µs |
| Drizzle, query built on every call | 16.0 µs |

Prisma was not measured. A review makes a handful of writes and takes tens of seconds, so none of these
differences reaches the developer.

**Runtime preload against building ahead of time**, tested both ways:

| | Runtime preload (`reylo/register`) | Built ahead of time |
| --- | --- | --- |
| Start cost | About 45 ms for the first import, in a worker thread | None at run time |
| Needs at run time | The analysis cache (`reylo/.cache/`) or a database; with neither, the import throws | Nothing but `bun:sqlite`: one built file of 125 kB, runner included, ran alone with no `node_modules` |
| Reads `DATABASE_URL` | Yes: with the variable set, it tried to open that database before falling back to the cache | No |
| Ships | The loader, plus a native engine package of about 33 MB per platform | The built queries and the query runner |

The preload row was the risk: a developer's shell often has `DATABASE_URL` set for their own
application, and Wachiman would point Reylo at it. The built file also starts no worker thread and loads
no native engine. Building ahead of time removed that risk and became the decision. Before it, the
stage 1 plan treated the build as a gate with two unknowns (does the built file need Reylo installed,
and what does it import), both answered by the lab above. What the first unit still had to settle, and
did: where the built file lives in the package and that the tarball contains it, that the type check
on the beta TypeScript 7.1 runs in CI, and that the build first needs a SQLite file with the migrations
applied. The fallback, had one failed, was the same schema and `.sql` files run through `bun:sqlite`
directly. The build was the package's first build step, which contradicted the toolchain rule "no
bundle, no build step"; the dependency decision of the time was amended to name it, Reylo's exact
version and where it may be imported ([runtime and dependencies](../features/runtime-and-dependencies.md)).
The lab ran on Bun 1.4.5 only; moving the package to that Bun is in the
[development toolchain record](2026-12-12-development-toolchain-record.md#moving-to-145).
