# ADR 0077: Invariant memory never mutes and is mined only from history reachable from the base commit

- **Status:** proposed on 2026-12-06. The owner's acceptance is pending. It extends the entry format
  of [ADR 0056, repository memory](0056-repository-memory-lives-in-wachiman-memory-and-changes-only-through-one-draft-pull-request.md)
  with a third kind, and the seed of
  [ADR 0075, memory seed](0075-memory-seed-is-a-memory-source-and-conventions-reach-the-prompt-only-in-scope.md)
  with a second source. It adds no dependency ([ADR 0002](0002-typescript-on-bun-zero-dependencies.md)).
- **Date:** 2026-12-06

## Context

Memory has two kinds. A convention says how code is written here and goes into the prompt. An
exception says a kind of finding is not wanted and mutes Consider and Info findings after
discovery. Neither says "this rule keeps the code correct, and breaking it is a bug". A fix commit
often carries exactly that knowledge: the next change that breaks the same rule will reintroduce the
bug, and a reviewer who never saw the fix cannot know.

## Decision

1. **A third kind, `invariant`.** An entry with `kind: invariant` states a rule of correctness whose
   violation is a bug. It has the same fields as the other kinds, and `holds while` is required: the
   files its rule depends on. `wachiman memory check` reports a missing `holds while` and a path in
   it that matches no file.
2. **An invariant reaches the prompt in scope and never mutes.** It is rendered like a convention,
   only when a scope glob matches a reviewed file, into both `patrol` and the K9 unit, under
   `## Repository invariants (violations are bugs, severity "fix" or higher)`. The section is not
   written when nothing is in scope, so a repository without invariants gets byte-identical prompts.
   The matching call that applies exceptions never sees an invariant, so no invariant can lower or
   remove a finding.
3. **`memory seed --invariants --at <commit>` mines focused fix commits.** It reads
   `git log <commit> --no-merges`, so the history is bounded by the commit and nothing later can
   leak in. It keeps fixes of 1 to 5 files and at most 120 changed lines that touch a production
   file, makes one read-only model call in a copy of the commit and drafts at most 15 entries.
4. **A draft is accepted only by deterministic checks against the tree at `<commit>`.** Its scope and
   `holds while` globs match files there, its evidence is a commit that was shown to the model and
   is reachable from `<commit>`, its rule names a concrete symbol present in the scoped or
   `holds while` files, and it repeats no committed entry. A vague rule is rejected in code, not by a
   second model call.
5. **The result is a file for a person to review.** The command writes nothing to the repository or
   to personal memory; `--output` produces a memory file to edit and commit, and the change then
   follows ADR 0056's one-draft-pull-request path.

## Alternatives rejected

- **An invariant as a convention with a stronger sentence.** A convention is style guidance that a
  hand-written file may overrule; a violation of an invariant is a bug, and the prompt needs to say
  so in a section of its own.
- **Letting an exception mute an invariant violation.** It would let a stale exception hide a real
  bug. The floor stays in the engine: only exceptions mute, and only Consider or Info findings.
- **Mining the whole history, or the working tree.** A result that depends on commits after the
  review base cannot be replayed, and a fix made later would teach the model the answer.
- **A model call to judge each draft.** It adds cost and variance where a symbol check is enough.

## Consequences

- Repositories gain a way to keep the rules their bug fixes taught, with evidence a reader can open.
- A seed is reproducible for one `--at` and one model answer; the checks around the answer are not
  model-dependent.
- A rule without a symbol in code (a pure convention of behaviour) cannot be seeded; it can still be
  written by hand.

## Non-goals

- No automatic acceptance: nothing is written without a person committing it.
- No mining of pull request threads for invariants; the convention seed keeps that source.
- No change to how conventions or exceptions behave.

## Reopen condition

Reopen when invariants seeded this way show a false-positive rate that makes reviews noisier
(measured by the [memory replay](../memory-replay.md)), or when a rule that matters cannot be
expressed with a symbol check.
