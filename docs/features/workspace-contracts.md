---
title: Workspace contracts
description: How a distributed-repo run decides which sibling repositories to read and at which commit, from contracts declared in the workspace manifest and version rules with one precedence.
lastVerified: 2026-12-12
paths:
  - src/workspace/manifest.ts
  - src/workspace/versions.ts
  - src/workspace/discover.ts
  - src/workspace/user-file.ts
  - src/workspace/run.ts
---

## What it does

A multi-repo workspace is a coordinator folder whose manifest lists member repositories cloned
side by side. Its *workspace contracts* say which sibling to read when a change touches a file,
which side holds the real source, and which version counts; the engine, never the model, applies
them. Reading and citing the siblings is the [distributed-repo review](distributed-repo.md); keys
and rules are in the [workspace manifest format](../formats/workspace-manifest.md).

## How it works

1. `decideDistributed` (`src/workspace/run.ts`) settles the mode from the flag or the per-user file
   only, before the change is built. An explicit `--distributed-repo` with no workspace exits 2
   with the reason; a per-user default of `on` outside a workspace does nothing.
2. `findWorkspace` looks in the per-user file first, then walks up to the first
   `workspace.manifest.json`; `readManifest` reads `format` (exactly `workspace/1`), `members[]`
   and `contracts[]`, refusing unsafe paths before any sibling is touched.
3. A contract has sides (a member, `role: provider | consumer`, path globs) and a source of truth
   (a member and paths, possibly a third member). It applies when a changed path (both paths of a
   rename, deleted paths) matches the reviewed member's side, or the source of truth's paths when
   the reviewed member holds it. A consumer change reads its providers (upward), a provider change
   its consumers (downward, for impact); a side without the source also reads the source.
4. `resolveVersion` (`src/workspace/versions.ts`) picks each `(contract, member)` rule by one
   precedence, first match: per-user file per contract, then per member; the manifest's contract,
   then its member; then `pinned`. Rules: `pinned` (the tag the consumer pins), `local` (`HEAD`),
   `tip` (`refs/remotes/origin/HEAD` as last fetched). An unresolvable rule falls back with a reason.
5. `prepareDistributed` snapshots what was chosen and reports, per sibling: rule, its source, any
   fallback and why, the SHA read, the last fetch's age for `tip` (`FETCH_HEAD`, or "unknown"), or
   why it was not read.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `distributedRepo` in `~/.wachiman/workspaces.json` | `off` | the flags win for one run | every run in that workspace reads siblings, and announces it | Never |
| `--sibling <dir>` | none | per run | adds one manifest member by hand (matched by `dir`), keeping its name, visibility and version rule; a non-member exits 2 | Never |

## Contracts

- **The engine picks:** no model call, network or reading of unchanged code to decide; the selection
  is logged and reported, and "No workspace contract applied to this change." when none applied.
- **Nothing is skipped silently:** a member not cloned, not watched or unreadable is named; an
  uncloned source of truth reads "source of truth not cloned: not checked".
- **A default never widens reads silently:** a run turned on by the per-user default prints
  `distributed-repo: on (default from ~/.wachiman/workspaces.json)` before reading anything, and
  the report repeats it (`src/local.ts`).
- **The report states the rule** per sibling (rule, source, fallback and reason, SHA, `tip` fetch
  age). *Enforced by:* `src/workspace/versions.test.ts`, `src/workspace/run.test.ts`.
- **Unsafe places are refused, never cleaned up:** an absolute or `..` path glob; a manifest member
  `dir` that resolves, after `realpath`, outside the coordinator. Only a `dir` the user writes in
  their own per-user file may point elsewhere, because the user wrote it.
- **Home-kept input:** the per-user file (under `WACHIMAN_HOME`, never committed; the user or their
  agent on the user's word edits it) is never read from a reviewed repository, like
  [account bindings](accounts.md). It also says where a member is cloned outside the coordinator,
  which cloned members are not watched, and per-user version rules.
- **`kind: distributed` is informative:** in `.github/wachiman.yml` it describes the repository
  ([repository settings](repository-settings.md)); it never turns the mode on or changes what is
  read. `decideDistributed` reads only the flag and the per-user file.
- **One snapshot per `(member, sha)`:** contracts may read one member at different commits.

## Decisions

- **Opt-in, named `--distributed-repo`.** Reading siblings costs more and widens what the model
  sees. "Workspace" collides with package-manager workspaces, so the flag names the shape. *Rejected:*
  `--workspace`, `--cross-repo` (the owner chose this name), "repo cluster" (Greptile's term).
  *Reopen when:* (proposed) users misread the flag in practice.
- **Declared contracts, picked by the engine.** Reproducible and testable, like
  [review questions](review-questions.md); a silent miss would read as coverage. *Rejected:* let the
  model pick, or give it every member (not reproducible; every member multiplies cost on changes
  touching no contract); discover couplings from imports (copies across languages have no import,
  and cross-repository discovery needs an index; `--sibling` and the "no contract applied" line
  cover misses). *Reopen when:* most cross-repository defects found come through `--sibling`
  rather than a contract.
- **"Workspace contract" is its own name.** The review already has *contract lines* (claims a
  change makes about an interface, `src/contracts.ts`); docs say "workspace contract" where both
  could be meant and result fields carry the prefix (`workspaceContractsApplied`). *Rejected:*
  renaming the manifest key (the manifest has no other kind). *Reopen when:* (proposed) the
  manifest gains a second kind of contract.
- **Each contract names its source of truth,** its own field because provider and source can
  differ (the service provides routes; the client keeps the document both must match). The owner:
  the source of truth does not move, but every side must know where it is and try to consult it.
  *Reopen when:* (proposed) a contract needs two sources of truth.
- **`pinned` is the default, scoped to a JSON key or a literal ref.** Reading the latest commit of
  a dependency the consumer pins checks the wrong version (false alarms and false passes). Lockfiles,
  Swift packages and Gradle catalogs are not parsed; they fall back to `tip`. *Rejected:* always
  `tip` (simplest). *Reopen when:* `pinned` falls back on more than half of the reads where the
  consumer has a pin; a team needs a rule none of the three expresses (release channel, deployed
  commit; checking deployed versions is out of scope).
- **`tip` without a recorded `origin/HEAD` falls back to `local` visibly,** so a read of unpushed
  work never passes as `tip`. *Reopen when:* (proposed) Wachiman ever fetches.
- **One precedence, one place per level.** Per-project version conventions live in one place (the
  owner). *Rejected:* rules only in the committed manifest (an all-local test with a made-up
  version is one developer's choice, not the team's). *Reopen when:* (proposed) a rule is needed at
  a level the precedence lacks.
- **`kind` never turns the mode on.** *Rejected:* `kind: distributed` as the switch (an edit nobody
  reviews as a security change would widen every cloner's reads; the per-user default widens only
  its owner's, on the laptop, and announces itself). *Reopen when:* (proposed) a non-laptop
  destination is designed.
- **Report impact, never edit a sibling.** Propagating edits is delicate when not everyone can see
  them, and the [review loop](review-loop.md) never edits code. Out of scope:
  [record](../research/2026-12-12-distributed-repo-record.md#out-of-scope).

## Gotchas

- A stale glob triggers nothing; the manifest's writer keeps `contracts` accurate, and the
  "no contract applied" line is the signal.
- `pinned` often falls back to `tip` (copies have no pin; only JSON pins are read); every fallback
  is reported so the rate can be measured. The size-gate estimate does not price sibling reads
  ([spend limits](spend-limits.md)).
