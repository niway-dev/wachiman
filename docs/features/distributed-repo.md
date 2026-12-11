---
title: Distributed-repo review
description: How a local review reads sibling repositories of a workspace as fixed snapshots, cites them as member@sha:path:line, and keeps what it read from private siblings on the laptop.
lastVerified: 2026-12-12
paths:
  - src/distributed.ts
  - src/sibling-references.ts
  - src/workspace/snapshot.ts
  - src/workspace/git.ts
---

## What it does

`wachiman local --distributed-repo` (also `ask`, `loop`) reviews one member of a multi-repo
workspace and reads the siblings a declared contract ties to the change, so a finding can rest on
another repository's line (`billing-service@3f2a9c1:src/routes/invoices.ts:42`). [Workspace
contracts](workspace-contracts.md) choose siblings and commits; this doc covers how they are read,
cited and kept out of public places. Local only: no GitHub request, and no [telemetry](telemetry.md) without opt-in.

## How it works

1. The destination is fixed first. In this version it is always the laptop (terminal, Markdown,
   JSON, history), so every cloned sibling may be read.
2. Each `(member, sha)` becomes a snapshot (`snapshotSibling`): the engine lists the tree at the
   commit (`git ls-tree -r -z --full-tree`), matches it with the glob matcher that decides whether a
   contract applies, and writes each blob from `git cat-file --batch` into a fresh temporary
   directory. Symlinks and submodules are dropped and listed.
3. Only batches holding a file that triggered a contract get the snapshots as read directories and
   a prompt section naming each contract, roles, source of truth, member, SHA and what to check (a
   copy drifting from its source; consumers of a changed provider path) (`batchDistributed`).
   `--sibling` members go to every batch; the verifier gets every snapshot ([verify](verify.md)).
4. `src/sibling-references.ts` settles each `member@sha:path:line` in model text.
   `distributedResultFields` adds `siblings`, applied contracts and `privateContext`; history
   stores them, and `ask` snapshots the same commits again ([ask](ask.md)).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--distributed-repo` / `--no-distributed-repo` | off, or the per-user default | flag > `~/.wachiman/workspaces.json` | `local`, `ask`, `loop` read siblings | Never in this version |
| `--sibling <dir>` | none | per run, repeatable | reads that member's whole tracked tree | Never |

`ask` never selects siblings: `ask --distributed-repo` on a stored review with no siblings, or none
stored, exits 2 and points to `wachiman local --distributed-repo --history` (a per-user default of
`on` there does nothing and says so); without the flag, a review that read siblings is still
re-materialised and its answer labelled. `--result-version 1` exits 2 for a distributed-repo run.

## Contracts

- **Destination first:** what may be read follows from where output can go, decided before
  anything is read, never from the model's ask. Output that can reach a place others read never
  reads a private sibling nor the manifest's private entries. Missing, misspelled or unknown
  `visibility` counts as private ([format](../formats/workspace-manifest.md)).
- **The label:** a result that read a non-public sibling carries `privateContext` (its members) in
  JSON and history; `ask` answers grounded in it are labelled; terminal, Markdown and the review
  loop print "Built with private context from: `<members>`. Do not paste its text into a public
  place." (`privateContextLine`).
- **The GitHub sink refuses every distributed-repo result,** labelled or not (`refuseDistributed`
  in `src/engine.ts`), before building anything. *Enforced by:* `src/github-mode-canary.fake.test.ts`
  (a canary in a manifest and a sibling never reaches a GitHub-mode provider input),
  `src/sinks/distributed.test.ts`.
- **Guarantee scope:** Wachiman's own reads and automated sinks. A person or agent copying a
  private-context finding by hand is outside it (they already have access; the rule is about where
  Wachiman puts it). No name or path filter is relied on. A new sink or prompt input (instruction
  file, manifest, diagnostic) declares its destination class and whether it can carry private context.
- **Snapshots only:** tracked files under the chosen paths at one commit; no `.git`, untracked
  files or uncommitted edits; the live checkout never reaches the model; nothing is fetched.
  Unsafe paths and `dir`s are refused first ([workspace contracts](workspace-contracts.md#contracts)).
  *Enforced by:* `src/workspace/snapshot.test.ts`, `src/distributed-no-fetch.test.ts`.
- **A reference is `{member, sha, path, line}`** (short SHA in text, full in JSON; no member means
  the reviewed head), on finding evidence, contract-line facts, risk facts, verifier disproofs and
  `ask` references. It survives only if the run read that member, the SHA is the snapshot's commit
  and the line exists there; the count is `removedSiblingReferences`. A finding's own location
  stays in the reviewed diff; impact on a sibling is reported as references.
- **Same snapshots for every reader** (triggering batches, verifier, `ask`); without the flag every
  prompt is byte-identical to a run without the feature. *Enforced by:*
  `src/local-ask-distributed.test.ts`, `src/verify.test.ts`, `src/distributed.fake.test.ts`.

## Decisions

- **Read by destination; this version has only the laptop.** A run that never read private code
  cannot paraphrase it, and the siblings are already on disk (no token or app install).
  *Rejected:* read everything unlabelled (history and `ask` reuse results); a name and path filter
  (catches names, not information; `refuseLeak` checks credential shapes only); visibility-only
  rules (two private repositories can have different readers); asking the model to omit private
  details (not checkable). Detail and scope:
  [record](../research/2026-12-12-distributed-repo-record.md#why-the-destination-decides).
  *Reopen when:* a remote run with siblings is designed (needs a public manifest projection and an
  audience rule); a labelled result reaches a public place through an automated path (move the
  check earlier); a coordinator's instruction file is shown to reach the `claude -p` subprocess
  ([unverified](../research/2026-12-12-distributed-repo-record.md#unverified-claims)): block that
  input for non-laptop destinations.
- **A sibling is a snapshot, never the live checkout.** A checkout as a read directory grants the
  whole tree, and files change mid-run, so a reference would not name a fixed commit. *Rejected:*
  `--add-dir` on the checkout. *Reopen when:* (proposed) a consumer needs uncommitted sibling edits.
- **Wachiman writes the blobs; `git archive` is not used:** it applies `export-ignore` and
  `export-subst` from attributes the sibling controls; raw blobs need no line-ending options. One
  matcher decides "applies" and "is read"; NUL-separated names are never split. *Rejected:* `git
  archive` with git pathspecs (the first design). *Reopen when:* (proposed) the blob writer becomes
  a measurable share of snapshot time.
- **References carry member and commit, and are checked.** A head-only check drops sibling
  references or leaves premises as prose. Without the mode the head-only rule of the
  [risk map](risk-map.md#contracts) and [ask](ask.md#contracts) holds; extending ask past its
  repository was the owner's decision of 2026-11-13, not a reopen. *Rejected:* prose citations
  (unchecked premises); coordinator-relative paths (no commit; a member cloned elsewhere breaks).
  *Reopen when:* more than a few sibling references per run are removed on real runs.
- **Every reader sees the same snapshots.** *Rejected:* a verifier reading only the reviewed
  repository (refutes cross-repository findings for lack of evidence it was not given). *Reopen
  when:* over the trial, it drops correct cross-repository findings more often than wrong ones.
- **No snapshot cache.** *Reopen when:* snapshot time exceeds 10% of wall time (the design's
  proposed threshold): cache by `(member, sha)`
  ([designed, not built](../research/2026-12-12-distributed-repo-record.md#designed-not-built)).

## Gotchas

- The v2 schema is closed (`additionalProperties: false`): a new reference or sibling field needs
  schema, examples and tests in the same change, or strict validators reject flagged runs.
- A removed reference reads "[sibling reference removed: it could not be checked]"; a commit under
  7 hex characters is always removed. A member read at two commits is two snapshots (disk, time).
  No leak in N runs proves none can happen: report "zero observed in N runs".
