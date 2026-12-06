# Memory seed: propose first entries from the repository's files and past reviews

- **Status:** proposed (2026-12-05). Tracker: [memory seed issue](https://github.com/niway-dev/wachiman/issues/381).
- **ADRs:** [the memory seed is a memory source and conventions reach the prompt only in scope](../adr/0075-memory-seed-is-a-memory-source-and-conventions-reach-the-prompt-only-in-scope.md).

## Summary (one minute)

A repository starts with no memory, and memory grows only when someone gives an instruction or
judges a finding. The seed reads the repository's own files (ADRs, linter config, `CODEOWNERS`,
`CONTRIBUTING.md`) and the review threads of its last 100 merged pull requests, and drafts at most
10 entries under strict hygiene rules. Locally the drafts go to personal memory only after the
developer accepts them; in Actions a manual run opens one draft pull request on `wachiman/memory`.
Before any of that, conventions are filtered by their scope before they reach the prompt, which
today they are not. Nothing in the docs claims a benefit until the replay has run.

<!-- visual: seed-flow -->

```mermaid
flowchart LR
  F[Files at the base commit] --> D[Draft, at most 10]
  H[Threads of the last 100 merged PRs] --> D
  D --> V{Hygiene check in code}
  V -- rejected --> X[Shown with the reason]
  V -- valid --> L{Mode}
  L -- local --> A[memory seed --accept] --> P[Personal memory]
  L -- remote, workflow_dispatch --> W[One draft PR on wachiman/memory]
  P --> R[Review: conventions filtered by scope against changed paths]
  W --> R
```

## What changes

| Thing | Today | After |
| --- | --- | --- |
| Conventions in the prompt | Every loaded convention, whatever its scope | Only those whose scope matches a changed reviewable path |
| Where `propose` writes a new committed entry | Always `index.md` | The area file whose area-table row covers the entry's scope, else `index.md` |
| Evidence sources | `instruction`, `judged`, `fixed` | Plus `seed`: a file at the base commit, or pull requests |
| First entries for a repository | Written by hand, one instruction at a time | `wachiman memory seed` drafts up to 10; the developer accepts them into personal memory |
| Seeding a team's committed memory | Not possible | A manual reusable workflow opens one draft pull request on `wachiman/memory` |
| Result JSON `memory` | Loaded entries | Plus how many loaded conventions were in scope |

## Decisions

| # | Decision | Why | ADR |
| --- | --- | --- | --- |
| 1 | A convention reaches the prompt only when its scope matches a reviewed path: the reviewable file names that `planExceptions` already matches exception scopes against (`reviewedPaths`). This holds for `index.md`, area files and personal memory. Exceptions already behave this way. Run details' memory line and the local summary say how many loaded conventions were in scope | The scope field already means "where this applies"; exceptions honor it in code; the trial on the memory seed issue saw a convention applied outside its scope because personal memory is one always-loaded file | 0075 (new), amends 0057 |
| 2 | Decision 1 is a bug fix, not opt-in behavior | ADR 0064 lets bug fixes change reviews without a setting. A setting that is off by default would keep a defect the scope field was written to prevent | 0075 (new), applies 0064 |
| 3 | A new committed entry goes into the area file of the most specific area-table row that covers every glob in its scope (a row `P/**` covers globs that start with `P/`, or the globs are equal), among rows the loader would load (a plain `*.md` name, not `index.md` or `archive.md`, present), the first such row in the table when two are equally specific; otherwise `index.md`. Personal memory stays one file | Area files make scope gate loading as well as rendering; picking only loadable rows and the fallback keep every entry reachable | 0075 (new), amends 0056 |
| 4 | `seed` is a fourth evidence source, one evidence line per item, each naming its kind: a file at the base commit, or a pull request whose thread shows an explicit instruction, a fixed finding or a finding rejected with a reason. A file is enough alone; so is an instruction written by the operator ADR 0056 names (the configured `operator` login in Actions; locally, the login `gh` is signed in as); any other instruction counts like a rejected finding; fixed and rejected findings need `memory.min_evidence` different pull requests, and a fix supports only a convention, as ADR 0056 already requires | The trial lost per-entry pull request evidence by recording seeded entries as instructions; the existing evidence rule keeps a one-off from becoming a rule | 0075 (new), amends 0056 |
| 5 | Local: `wachiman memory seed` writes drafts and shows each one in full with its id; `memory seed --accept <id>...` moves the named drafts into personal memory. There is no "accept all". Nothing takes effect before acceptance | Memory premise: a person approves every entry's exact text; naming each id keeps acceptance a deliberate act, while two steps keep the command usable by an agent the developer directs | reuses 0056 |
| 6 | Hygiene is enforced in code on the model's output: rule at most 240 characters, no pull request, commit, date, version pin or line number in `rule` or `why`, no path exclusion in `scope`, evidence that resolves, and no duplicate of a loaded entry | A prompt rule alone is a request; the issue's acceptance criterion asks for a test on the drafting output | 0075 (new) |
| 7 | A bot finding counts as evidence only with a reply from a non-bot account that fixes or rejects it with a reason | The memory seed issue's default for its open question 3; matches the "never on its own say-so" rule | reuses 0056 |
| 8 | Without `--force`, the seed runs only when fewer than 5 entries are loaded | The memory seed issue's default for its open question 1 | — |
| 9 | `--at <commit>` reads files at that commit and only pull requests merged before it | The replay needs the seed to see only history before the evaluated commits | — |
| 10 | Remote: a reusable workflow with only a `workflow_call` trigger; the consumer's caller uses `workflow_dispatch`. A drafting job with read-only permissions calls the model and hands the drafts on as an artifact; a writing job with no model call re-runs the hygiene check and writes through the existing `wachiman/memory` path, one commit per entry, one draft pull request; when the branch or its draft pull request already exists, the commits are added to it, as `proposeCandidate` does today. That pull request is the approval: memory is read from the base commit, so nothing takes effect until a person merges it. The workflow takes the same `operator` input as `wachiman-memory.yml` and refuses a run dispatched by anyone else; that dispatch is the explicit request ADR 0056 decision 11 requires before Wachiman writes a memory branch to a repository with no memory. The pull request body says the entries are seed drafts awaiting review and lists each entry's evidence; each entry is its own commit, so a reviewer drops an unwanted one before merging | Wachiman never pushes a memory branch unasked. Review threads hold text other people wrote, so the job that reads them holds no write token; what reaches the writing job is model output, re-checked by the hygiene rules in code, and a person still merges the pull request | 0075 (new), amends 0056 |
| 11 | The seed stores no code map. Tree-sitter (layer 4, built) checks scopes and named symbols; it never derives a scope | The independent attack in the memory seed issue showed where code is today is not where a rule applies | 0075 (new) |

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Scope filtering before the prompt, and where `propose` writes a new committed entry | AC1, AC2, AC3, AC4, AC19 | 🟡 Medium | — |
| 2 | `seed` evidence source and `wachiman memory seed` in local mode | AC5, AC6, AC7, AC8, AC9, AC10, AC18 (its own outbound calls) | 🟡 Medium | 1 |
| 3 | Remote mode: manual reusable workflow, one draft pull request | AC11, AC12, AC13, AC18 (the workflow) | 🟡 Medium | 1, 2 |
| 4 | Tree-sitter assists: scope counterexamples, named-symbol check, area-table proposal | AC14, AC15, AC16 | 🔴 High | 2, the syntax index on `main` (ADR 0074) |
| 5 | Replay with and without the seed, and the docs | AC17, AC18 | 🟢 Low | 2 |

## Open questions

1. **Replay repository.** Default: kaipu-record, the pilot in `docs/memory-replay.md`, seeded with
   `--at` the freeze commit so no evaluated change is in the seed's window.
2. **Editing existing entries.** The issue's "edit before adding" rule: this spec drops a draft that
   duplicates a loaded entry and names the entry it duplicates. Proposing edits and removals is a
   follow-up.

## Out of scope

- Running the seed automatically, on a schedule or on push.
- A stored code map, personal or committed (decision 11; reopen condition in ADR 0075).
- Proposing edits to, or removal of, existing entries.
- Checking named symbols during a review (against the base and head snapshots, with the symbol's file added to `holds while`): layer 4 checks them in `memory check` only, on the working tree. Review-time checks are a follow-up.

## Failures this must protect against

- A convention scoped to `src/**` shapes findings on a change that touches only `scripts/`.
- A seeded entry's `rule` carries a pull request number or a date, and goes stale on the next merge.
- A seeded entry excludes generated paths, which belongs in `.wachiman.yml`.
- A finding the bot posted and nobody answered becomes a rule on the bot's say-so.
- The seed writes to personal memory without a person accepting the entries, or pushes a branch nobody dispatched.
- The remote workflow runs on its own (schedule, push, pull request).
- The replay's seed sees the pull requests whose commits it then evaluates.
- A draft cites a file that does not exist at the base commit.

## Acceptance criteria

- [ ] **AC1** With a convention scoped `src/**` in `index.md` and another in personal memory, a review whose changed paths are only `scripts/a.ts` renders neither into the prompt; a review that changes `src/x.ts` renders both (unit test on the renderer with the changed paths).
- [ ] **AC2** The result JSON `memory` object reports the number of loaded conventions and the number rendered in scope, and Run details' memory line and the local summary show "n of m conventions in scope" when n < m.
- [ ] **AC3** An exception whose scope matches no changed path never reaches the matcher (existing behavior, covered by a test).
- [ ] **AC4** `propose` of a committed entry scoped `src/memory/**` writes it into the area file that `index.md` maps `src/memory/**` to; with rows for both `src/**` and `src/memory/**` it picks the `src/memory/**` file; a covering row that names `archive.md`, a missing file or a non-plain name is skipped; with no usable row it writes `index.md`; personal `propose` is unchanged.
- [ ] **AC5** `memory add --source seed` with `--seed-file <path>` or `--seed-pr <n>=fixed|rejected|instruction` (repeatable; `--file` keeps its current meaning, the entry-fields file) writes one evidence line per item; `memory check` accepts the entry, the evidence parser reads every line back, and `propose --from-personal` accepts it when its evidence meets decision 4 (a fix-only exception and a single rejected finding are refused).
- [ ] **AC6** On a repository with no memory, `memory seed` writes at most 10 drafts, each with evidence naming files that exist at the base commit or merged pull requests in the window; personal memory is unchanged until `memory seed --accept`.
- [ ] **AC7** A draft with a pull request number, commit hash, date, version pin or line number in `rule` or `why`, a rule over 240 characters, a `!` glob in `scope` (the enforceable form of a path exclusion; a rule that asks to skip files is caught at review), unresolvable evidence, or a rule that duplicates a loaded entry is rejected with a reason (test on fixed model output).
- [ ] **AC8** With 5 or more entries loaded, `memory seed` makes no model call, exits 0 and says why; `--force` drafts anyway.
- [ ] **AC9** `memory seed --at <commit>` reads files at that commit and lists only pull requests merged before that commit's date.
- [ ] **AC10** A bot comment with no reply from a non-bot account is not counted as evidence (unit test on the thread filter).
- [ ] **AC11** The reusable seed workflow's only trigger is `workflow_call`, the caller example in the docs uses `workflow_dispatch`, and the job that calls the model has no write permission; a test fails on any other trigger or on write permission in the drafting job.
- [ ] **AC12** The remote seed opens one draft pull request on `wachiman/memory` with one commit per valid draft, through the existing write path, and its body says the entries are seed drafts awaiting review with each entry's evidence (fake test with git and `gh` seams).
- [ ] **AC13** A remote seed with no valid draft opens no pull request and says so.
- [x] **AC14** When the syntax index can parse the repository and the checked-out tree is the commit the seed reads, the seed lists scope counterexamples (files outside the proposed scope that define or use a symbol the draft names) next to each draft, in the convention seed and in `--invariants`; it never changes the scope itself. Without a checked-out commit it says so in one line.
- [x] **AC15** `memory check` checks every symbol an entry names against the syntax index of the working tree and reports `missing` and `ambiguous` as warnings and `unsupported` as a note; a found symbol never marks the entry validated, and when its defining file is outside the scope and `holds while` a suggestion names it. *Review time, with base and head snapshots and adding the file to `holds while` automatically, is not built: the follow-up in "Out of scope".*
- [x] **AC16** The seed proposes an area table from the parsed module structure (workspace packages, Go packages), falling back to directory structure without a grammar, only when the repository has no `index.md`.
- [ ] **AC17** `docs/memory-replay.md` Results holds a run with the seeded arm and the no-memory arm per its protocol, or says it has not run and why.
- [ ] **AC18** `docs/cli.md` documents `memory seed` and the workflow, `docs/on-your-machine.md` lists what the seed sends (repository files and review comments to the model provider, the `gh` reads, and in remote mode the branch and pull request it writes), and no doc claims the seed improves reviews unless AC17 shows it.
- [ ] **AC19** Layer 1 lands as a `fix(memory):` commit whose message says reviews with memory no longer show conventions outside their scope, so the release changelog carries the note ADR 0064 asks of a bug fix a consumer may rely on.

---

## Detail

### Scope filtering (layer 1)

`renderConventions` in `src/memory/mute.ts` receives the loaded memory and renders every
convention. It gains the reviewed paths that `planExceptions` already matches exception scopes
against (`reviewedPaths`, the reviewable file names; the touched paths, which include renames'
old names, stay what `holds while` is checked against), and keeps a convention only when one of its
scope globs matches one of those paths (`matchesGlob` in `src/memory/load.ts`). Exceptions need no
change: `planExceptions` already activates only exceptions in scope. The loader's budget is
unchanged: it still counts loaded lines, so an out-of-scope personal entry still uses budget. A
later change may filter before the budget; this one keeps the budget rule of ADR 0056.

Placement: `propose` today appends a new entry to `index.md` (`src/memory/propose.ts`). It reads
the area table in `index.md` (rows `| glob | file.md |`), keeps only the rows the loader would load
(`src/memory/load.ts`), and picks the most specific row (`globSpecificity`) that covers every glob
in the entry's scope. "Covers" is literal on purpose: equal globs, or a row ending in `/**` whose
prefix starts every scope glob. Glob inclusion in general is undecidable cheaply; a literal rule
that falls back to `index.md` never loses an entry, because `index.md` is always loaded and the
render filter still applies.

### The seed (layer 2)

Command shape, reusing the account and provider selection of `wachiman local` and `wachiman ask`:

```text
wachiman memory seed [--at <commit>] [--limit-prs 100] [--force] [--format terminal|json] [--output <file>]
wachiman memory seed --accept <draft-id>...
wachiman memory seed --write-remote <drafts.json>      # Actions writing job only
```

Steps:

1. Read every entry: `index.md`, every area file the area table names, and personal memory, with
   no changed-path gate and outside the review load budget (this is not a prompt). With 5 or more
   entries and no `--force`, stop. The same set is what drafts are checked against for duplicates.
2. Collect files at the base (or `--at`) commit: `docs/adr/**`, linter and formatter configs
   (`biome.json*`, `.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `tsconfig*.json`),
   `CODEOWNERS`, `.github/CODEOWNERS`, `CONTRIBUTING.md`. Each file is size-capped.
3. Collect the last 100 merged pull requests before the commit's date and their review threads
   through `gh api graphql` (as `fetchThreadPages` in `src/engine.ts` does). Keep threads that end
   in a fix (the cited lines changed in a later commit of the pull request) or a reply with a reason,
   with the reply from a non-bot account.
4. One model call drafts candidates as JSON: kind, scope, rule, why, `holds while`, evidence. The
   prompt carries the issue's hygiene rules, the loaded entries (to avoid duplicates), and the
   instruction to check the code rather than an ADR's status line, and not to restate what the
   engine's built-in lenses already check.
5. The hygiene validator (decision 6) rejects drafts with a reason; at most 10 valid drafts are
   stored under `~/.wachiman/memory-seed/<repository key>.json` with stable draft ids.
6. `--accept` writes each accepted draft through the personal write path with
   `--source seed` evidence.

Evidence lines extend `evidenceLine` and `parseEvidenceLine` in `src/memory/candidates.ts`, one
line per item: `<date> seed from a file, file docs/adr/0056-….md`, or `<date> seed from a fixed
finding, pull request 12` (also `from a rejected finding`, `from an operator instruction`, `from an
instruction`; only the operator kind is enough alone). `proposability`
counts them under decision 4.

### Remote mode (layer 3)

A reusable workflow `.github/workflows/wachiman-memory-seed.yml` with `workflow_call` only and two
jobs. Both check out the default branch's head, which is the base commit the seed reads; the seed
reads files with git and runs nothing from the checkout, so the engine stays isolated from
repository code as in a review. The drafting job (`contents: read`, `pull-requests: read` to list merged pull requests and
their threads, the consumer's model key) runs `wachiman memory seed --format json --output
drafts.json` and uploads the drafts as an artifact. The writing job (`contents: write`,
`pull-requests: write`, no model key) downloads them and runs `wachiman memory seed
--write-remote drafts.json`, which re-runs the hygiene check and writes each valid draft as one commit on `wachiman/memory` through `proposeCandidate`. The
re-check covers every field it writes: `kind`, `scope`, `rule`, `why`, `holds while`, the evidence
lines (each a file that exists at the base commit or a merged pull request in the window), each
evidence kind (an `operator-instruction` item must be a thread comment by the `operator` login,
which the writing job confirms with a read of that pull request's threads, otherwise it is
downgraded to `instruction` and the proposability rule applies again), and the count cap. The drafts are model output from text other people wrote, so this check and the person
who merges are the controls; the job split only keeps that text away from the write token. In
remote mode there is no `--accept`: the draft pull request is the approval step, and because memory
is read from the base commit, nothing takes effect until a person merges it. The pull request body
for a seed run is its own text (seed drafts awaiting review, each entry's evidence), not the body
`propose` writes for approved entries. The consumer's caller is documented in
`docs/cli.md` next to the `remember` caller.

### Tree-sitter assists (layer 4)

Built in `src/memory/ast-assist.ts` on the syntax index of ADR 0074 (`buildIndex`, the files of
`indexableFiles`). It reports and never decides, as decision 11 says: a scope counterexample is a
file outside the draft's scope that defines or uses a symbol the draft names, listed for the person
approving; a named symbol is `found`, `missing`, `ambiguous` (several files define it and the entry's
scope does not pick one) or `unsupported` (no grammar for its scope); an area table comes from the
workspace packages and Go packages the index read, falling back to directories. A found symbol is
never validation. The index reads the files on disk, so the seed runs it only when the commit it reads
is the checked-out one, and otherwise says so; `memory check` reads the working tree, which is the
tree an author is about to commit. The assists add output only: nothing is written and no draft or
entry changes.

### Replay (layer 5)

`docs/memory-replay.md` protocol with two arms that differ only in the seed: both load the
committed memory at F, and each runs with its own `WACHIMAN_HOME`; the seeded arm's home holds the
personal memory filled by `memory seed --at F --force`, every valid draft accepted by naming its id,
and the other arm's home holds no personal memory. The seed's window ends at
F, so no evaluated pull request is in its evidence (the protocol's rule 5).

### References

- Memory seed issue, with the manual trial, the with/without comparison and the tree-sitter attack:
  https://github.com/niway-dev/wachiman/issues/381
- Qodo first mined batch capped at 10: https://docs.qodo.ai/governance/rule-enforcement/onboarding
- Generated context files neutral to harmful: https://arxiv.org/abs/2602.11988
