# ADR 0075: The memory seed is a memory source, and conventions reach the prompt only in scope

- **Status:** proposed on 2026-12-05. Not implemented; built in the memory seed stack linked from the
  [memory seed issue](https://github.com/niway-dev/wachiman/issues/381).
- **Date:** 2026-12-05
- **Spec:** [memory seed](../specs/2026-12-05-memory-seed-design.md)
- **Amends:** [ADR 0056](0056-repository-memory-lives-in-wachiman-memory-and-changes-only-through-one-draft-pull-request.md)
  decision 4 (the sources of an entry gain a fourth, the seed), the write path (where a new entry
  is placed), and decisions 5, 7 and 11 for the remote seed only (its draft pull request, not an id shown
  to the operator, is the approval of each entry's exact text, and dispatching the workflow is the
  request to write a memory branch), and [ADR 0057](0057-a-memory-exception-is-applied-after-discovery-and-every-muted-finding-is-shown.md)
  decision 1 ("conventions are part of the review prompt" becomes "conventions in scope are"). It
  supersedes neither. It also amends
  [ADR 0066](0066-the-usage-log-is-always-on-and-stays-on-the-machine.md) decision 2: the local seed's
  drafting call joins the laptop entry points the usage log records. It supersedes none of them: memory's location, base-commit reads, budgets, the single write path, and the
  muting rules stay as those ADRs decide.
- **Relates to:** [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md)
  (decision 2 below classifies the scope filter as a bug fix under it); ADR 0074, the context graph,
  on its own branch (the tree-sitter layer decision 5 waits for).

## Context

Memory starts empty and grows one instruction or one judged finding at a time. A manual trial on
this repository, recorded in the memory seed issue (linked above), drafted entries from the
repository's files and from the review threads of its last 100 merged pull requests; the owner
approved 10 of 16. It showed three gaps:

1. The CLI has no source for such an entry. The trial recorded them as instructions and lost the
   per-entry pull request evidence.
2. A convention scoped to `src/**/*.test.ts, test/**` was applied to a file under `scripts/`.
   `renderConventions` in `src/memory/mute.ts` renders every loaded convention; scope is left to
   the model. Personal memory is one always-loaded file, and `propose` always appends to
   `index.md`, so area files do not gate loading for new entries either.
3. Tree-sitter was proposed to derive scopes; an independent attack (in the same issue) showed
   that where a pattern lives today is not where a rule applies.

## Decision

1. **The seed is a fourth source of entries.** Each evidence line names one item and its kind: a
   file at the base commit, or a pull request whose review thread shows an explicit instruction, a
   fixed finding or a finding rejected with a reason. A file is enough alone, and so is an instruction from
   the operator ADR 0056 names (the configured `operator` login in Actions; locally, the login `gh`
   is signed in as); any other
   instruction, and fixed and rejected findings, need `memory.min_evidence` different pull requests, and a fix
   supports only a convention, as ADR 0056 decision 4 already requires. A bot finding counts only
   with a reply from a non-bot account. A person accepts every seeded entry before it takes effect:
   locally by accepting drafts into personal memory; remotely by merging the draft pull request on
   `wachiman/memory`, which shows each entry's exact text in its own commit, and which takes effect
   only once merged because memory is read from the base commit. In Actions the model call runs in
   a job without write permission; the writing job makes no model call and re-checks the drafts.
   The seed never runs on its own.
2. **A convention reaches the prompt only when its scope matches a reviewed path** (the reviewable
   file names exception scopes are already matched against), for committed and personal
   memory. This is a bug fix under ADR 0064, not opt-in behavior, and accepting this ADR accepts
   that reading: the scope field already means
   where an entry applies, and exceptions already honor it in code.
3. **A new committed entry goes into the area file of the most specific area-table row that covers
   every glob in its scope** (equal globs, or a row `P/**` whose prefix starts every scope glob),
   among rows the loader would load (a plain `*.md` name other than `index.md` or `archive.md`,
   present), the first such row when two are equally specific; otherwise into `index.md`.
4. **Seeded drafts pass a hygiene check in code**, not only in the prompt: rule at most 240
   characters; no pull request, commit, date, version pin or line number in `rule` or `why`; no
   `!` glob in the scope; evidence that resolves; no duplicate of a loaded entry; at most 10 per run.
5. **The seed stores no code map.** Tree-sitter, when its layer is on `main`, checks scopes
   (counterexamples shown to the approver) and named symbols (three outcomes: `missing`,
   `ambiguous`, `unsupported`; base and head snapshots; the symbol's file joins `holds while`;
   never "validated"). It never derives a scope.

## Alternatives rejected

- **Scope filtering behind an off-by-default setting.** Keeps a defect the scope field exists to
  prevent; every repository with memory would need to opt in to correct behavior.
- **Area files alone, without a render filter.** Does not fix personal memory or `index.md`
  entries, which are always loaded.
- **Recording seeded entries as instructions** (what the trial did). Loses the evidence that lets a
  later reader judge the entry.
- **Tree-sitter-derived scopes.** A scope inferred from today's files misses the first new file in
  another folder.
- **A committed code map in memory.** Goes stale with every merge and takes the load budget from
  rules; it can be recomputed per run.
- **A new ADR superseding 0056.** The seed adds a source and a placement rule; the rest of 0056
  stands.

## Consequences

- Reviews with memory can see fewer conventions than before on changes outside their scope. That is
  the intended effect; the result JSON, Run details' memory line and the local summary report how
  many loaded conventions were in scope, so it is visible.
- An out-of-scope personal entry still uses load budget: the budget counts loaded lines.
- `memory add` gains `--source seed`; evidence lines name files or pull requests.
- The local seed's drafting call is a laptop entry point that calls the model, so it is recorded in
  the usage log like `local`, `loop` and `ask`. This amends decision 2 of
  [ADR 0066](0066-the-usage-log-is-always-on-and-stays-on-the-machine.md), which lists those three.
- The remote seed needs `contents: write` and `pull-requests: write` in its writing job, as
  `remember` does.

## Non-goals

- Automatic or scheduled seeding.
- Editing or removing existing entries from the seed (a follow-up).
- Any claim that the seed improves reviews before the replay in `docs/memory-replay.md` has run.

## Reopen if

- A held-out replay shows a compact committed code map beats both no map and a per-run map at the
  same budget (decision 5).
- The replay shows conventions out of their scope catch real Blocker or Fix findings that in-scope
  rendering loses (decision 2).
- Seeded entries are rejected in review at a rate that shows the hygiene check lets through what the
  issue's rules forbid (decision 4).
