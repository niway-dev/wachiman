# Usage log: architecture and flows (draft)

**Status:** draft, 2026-12-02. It draws what the [base decisions](2026-12-02-usage-log-base-decisions.md)
say. Nothing is built. The stage 1 ADRs are proposed ([the usage log decisions](../features/usage-log.md#decisions)
and its amendments); those for sending (flows 3, 4 and 6) are not written. Where a flow depends on a
choice still open, the diagram says so.

## Summary

| Where Wachiman runs | Where the log goes |
| --- | --- |
| A laptop | Always a local SQLite database. Rows of projects the user enabled are also sent, in batches. |
| GitHub Actions | No local database. Two independent switches: the team's store (dashboard, spend analysis, spend limit) and anonymous telemetry for Niway. With both off, nothing new is recorded; a spend ledger the repository already configured still records the run, as today. |

Three ids per project keep any later change from rewriting rows: a **local id** each machine creates
and never changes, an **upload-only id** that anonymous telemetry sends and that is never committed, and
a **shared id** committed in `.wachiman.yml` when a team adopts the project.

## 1. A review on a laptop

The row is written before the model is called, so a run that dies still leaves evidence.

```mermaid
flowchart TD
    A[wachiman local, loop or ask on a laptop] --> B[Resolve machine, project and root]
    B --> C[Insert run row: target, sizes, versions, state pending]
    C --> D[Insert call row, state pending]
    D --> E[Model call]
    E -->|ends| F[Complete call row: tokens, cost, duration, reason]
    E -->|process dies| G[Call row stays pending]
    F --> H{More batches?}
    H -->|yes| D
    H -->|no| I[Complete run row]
    I --> J{Project enabled to send?}
    J -->|no| K[Stays local]
    J -->|yes| L[Upload flow, after the review, never blocking it]
```

A local write that fails never stops the review: the row goes to a spill file and is imported later.
The [stage 1 design](2026-12-02-local-usage-log-design.md) has the rules.

## 2. What a run records as its target

A review of a finished pull request and a review of one commit are different things and are stored as such.

```mermaid
flowchart LR
    R[Run] --> T{Target kind}
    T --> P[Pull request: number, round, head commit]
    T --> B[Branch against its base]
    T --> C[One commit]
    T --> G[A range of commits]
    T --> W[Uncommitted working tree]
    R --> S[Size facts: commits, files, lines added and removed, files reviewed, files skipped]
```

## 3. A run on GitHub Actions

A runner sends to two places that have nothing to do with each other, each behind its own switch.

```mermaid
flowchart LR
    CI[Review on a runner] -->|team store on| T[Team store: the team's dashboard, spend analysis and spend limit]
    CI -->|telemetry on| N[Anonymous telemetry: Niway's own figures]
    CI -->|both off| X[Nothing new is recorded; a configured spend ledger still records]
```

| | Team store | Anonymous telemetry |
| --- | --- | --- |
| For | The team that owns the repository | Niway |
| Holds | The team tier of the base decisions, with real names | Figures and a placeholder name |
| Exists today | Partly: the spend ledger ([contract](../ledger-api.md)) already reserves before a run, settles after it with the calls, and enforces the limit | No: telemetry excludes CI today |

The telemetry decisions rejected the spend ledger as the route for Niway's telemetry, because the ledger knows
accounts. That rejection stands for telemetry. The team store is something else: the customer's own
data, under the customer's account, never read for Niway's figures. Stage 2's ADR says so explicitly.
The team store is proposed as the spend ledger with more fields, not a third receiver: it already has
the repository's identity, an idempotent record per run and attempt (version 1 cannot tell apart two jobs of one attempt; see the
contract's "Limit of version 1"), and the limit. Its contract today
promises that no pull request title or finding text is sent and that it has no field to store one; the
team tier's finding titles break that promise, so stage 2 must change the contract openly, as an opt-in
field, not quietly. Open: which fields
its contract gains, and whether a run killed between reserve and settle keeps any cost (today its
reservation stays counted; the real amount is lost).

Proposed for stage 2: each call is sent when it ends, so a cancelled run loses at most the call in
flight. Today's [ledger contract](../ledger-api.md) settles once, after the run, with all its calls, so
this needs a contract change; until then a cancelled run loses its calls, as it does today.
A send that fails logs a warning and never changes the review result.

SQLite is never opened here: only the laptop path does. An input written in the workflow is the
repository owner's explicit yes; the telemetry decision "Opt-in only, by two routes" says CI never counts as one, so it must be amended.

Open for this path: which project id a runner sends, since it has no local database to hold a local id
or a link. The per-project send flag lives in the local database, so on Actions the workflow input is
the only gate.

## 4. Upload in batches, without duplicates

```mermaid
sequenceDiagram
    participant L as Local SQLite
    participant C as Wachiman client
    participant S as Receiver
    C->>L: Select rows in a final state (complete or failed) with empty uploaded_at, of enabled projects, after the project's send-from date
    L-->>C: Up to N rows, each with its own UUID
    C->>S: POST batch
    alt accepted
        S->>S: Insert new ids; replace a known id only if its state is further along
        S-->>C: 200, ids accepted
        C->>L: Set uploaded_at on those rows
    else 429 or 503
        S-->>C: Retry-After
        C->>C: Wait, then retry later with growing delays
    else no network
        C->>C: Leave the rows. The next run tries again
    end
```

Sending the same batch twice changes nothing, because the row's UUID is its identity on both sides.
A row still pending is never sent: its figures are not final, and a receiver would count a run in
progress as spend. A row left by a dead process becomes `failed` by the stale-run rule of the stage 1 design,
and only rows in a final state are sent. Because a late completion can still turn `failed` into
`complete`, the receiver applies the same forward-only rule: an incoming row replaces a stored one only
when its state is further along. On the machine, any change to a row after it was sent (a state that
moves forward, or run totals recomputed by a late call) clears its `uploaded_at`, so the next batch sends
it again; stage 2 adds an `updated_at` to each row (stage 1 has none), and for the same state the receiver keeps
the later one. Both are stage 2 contract points.

## 5. Project identity

```mermaid
flowchart TD
    A[Wachiman runs in a checkout] --> B{Local project row for this repository and root?}
    B -->|no| C[Create local id. Never changes]
    B -->|yes| D[Use it]
    C --> E{Shared id in .wachiman.yml?}
    D --> E
    E -->|no| F[Rows carry only the local id]
    E -->|yes| G{Already linked?}
    G -->|no| H[Link local id to shared id, with the date it starts]
    G -->|yes| F2[Rows carry the local id, resolved to the shared id]
    H --> F2
```

The cases the owner raised:

| Case | What happens | Rows rewritten |
| --- | --- | --- |
| A uses it alone, later the company adopts it | A shared id is committed. A's machine links its local id to it. B and C create their local ids and link the same way. | None |
| A does not want to send earlier data | The project's "send from" date is set to the day of adoption. Older rows stay local. | None |
| A, B and C share a project | Each has their own local database. Whether the receiver can join their rows depends on which id is sent; see "What may leave the machine". | None |
| `origin` renamed or removed | Deliberate; no special handling for now. | None |
| A fork or a copied `.wachiman.yml` carries the same shared id | Open: proposed, the shared id together with the remote decides, so a different remote is a different project. | — |

## 6. What may leave the machine

The telemetry model is figures that describe no project: costs, tokens, durations, sizes of changes,
versions, model, effort, credential kind, target kind. Never code, paths, remotes, branch names, pull
request titles or the project's name.

```mermaid
flowchart LR
    subgraph Machine
        N[Project name: acme-api] --> M[Local database]
        M --> D[Local dashboard shows acme-api]
        M --> P[Placeholder name: singing-frog]
    end
    P --> R[Receiver stores singing-frog and the figures]
    R --> O[Niway sees singing-frog]
```

The placeholder is generated on the machine, so the real name never travels, and the user's own view
resolves it back to the name locally.

Closed on 2026-12-02: anonymous telemetry sends the upload-only id (second row below). Still open, for
stage 2: what a team project sends, and whether the shared id is the team's id; the shared id is one candidate, not a decision. The reasoning: the shared id is committed in `.wachiman.yml`, so for a public repository
anyone, the receiver included, can match a received shared id to the repository; a placeholder derived
from it hides nothing. Two ways out, each with a cost:

| Option | Hides the project | Cost |
| --- | --- | --- |
| Send the shared id | No, for any repository whose `.wachiman.yml` the receiver can read | None: rows of A, B and C join into one project |
| Send an upload-only id kept in the local database, never committed | Yes | Each machine has its own, so the receiver cannot tell that A, B and C work on one project unless they share that id some other way |

The claim "project details never travel" is about anonymous telemetry, which uses the second option.

The owner also wants a hosted dashboard where a customer creates a project and their managers see it.
That needs the rows of every member joined, so it would be the first option, chosen on purpose by that team, if stage 2 adopts it.
The two are kept apart as "Two kinds of sending" in the base decisions.

## 7. Backfill

```mermaid
flowchart TD
    A[Existing run files, one JSON per review] --> B[Importer]
    B --> C{Run already in SQLite?}
    C -->|yes| D[Skip]
    C -->|no| E[Insert run and calls, marked imported]
    E --> F[Fields the old file lacks stay empty; credential is 'unknown']
```

It is run by hand (`wachiman usage import`) and can run again safely: a run already imported is skipped. It
is the first load test of the migrations.

## 8. Reylo: what was measured

Run in a local lab on this date with `reylo@0.9.0` and Bun 1.4.5. When this was measured the package pinned Bun 1.3.4, where
none of it was run; stage 1 moved the pin and the floor to 1.4.5. The benchmark is illustrative: one
`SELECT` by primary key on a three-row SQLite file, 200,000 iterations, one machine.

| Layer on `bun:sqlite` | Time per query |
| --- | --- |
| `bun:sqlite` used directly, prepared | 2.4 µs |
| Drizzle, statement prepared once | 2.6 µs |
| Reylo `runSync` | 4.0 µs |
| Drizzle, query built on every call | 16.0 µs |

Prisma was not measured. A review makes a handful of writes and takes tens of seconds, so none of these
differences reaches the developer.

How the `.sql` imports get loaded, tested both ways:

| | Runtime preload (`reylo/register`) | Built ahead of time |
| --- | --- | --- |
| Start cost | About 45 ms for the first import, in a worker thread | None at run time |
| Needs at run time | The analysis cache (`reylo/.cache/`) or a database; with neither, the import throws | Nothing but `bun:sqlite`: one built file of 125 kB, runner included, ran alone with no `node_modules` |
| Reads `DATABASE_URL` from the environment | **Yes.** With the variable set, it tried to open that database before falling back to the cache | No |
| Ships | The loader, plus a native engine package of about 33 MB per platform | The built queries and the query runner |

The preload row is the risk: a developer's shell often has `DATABASE_URL` set for their own application,
and Wachiman would point Reylo at it. Building ahead of time avoids it and is the proposed route; it adds
a build step this package does not have today.

On Cloudflare Workers, Reylo's own example was copied and run locally: type check passes, six tests pass
inside the Workers runtime, the Durable Object runs its migrations and queries, and the built Worker is
127 kB. It was not deployed.
