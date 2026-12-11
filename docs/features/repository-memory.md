---
title: Repository memory
description: What a repository has taught Wachiman, kept as Markdown in the repository, read from the base commit and changed only through one draft pull request.
lastVerified: 2026-12-10
paths:
  - src/memory/
  - .github/workflows/wachiman-memory.yml
  - .github/workflows/wachiman-memory-seed.yml
---

## What it does

Wachiman keeps what a repository's owner taught it: how code is written there (conventions), which
findings are not wanted (exceptions), and which rules a past bug fix showed must hold (invariants).
The memory is Markdown under `.wachiman/memory/` in the reviewed repository. A person approves every
entry, and every change reaches the default branch through one draft pull request that a person
merges. A developer whose team has not adopted Wachiman can keep a personal memory that only their
laptop reviews use. Settings live under `memory:` in `.wachiman.yml` ([configuration.md](../configuration.md)).

## How it works

1. A review reads memory from the base commit only: `index.md` always, the area files whose glob
   the diff touches, never `archive.md`. Personal memory (under the Wachiman home, keyed by the
   `origin` URL) loads after it on laptop runs only. The run records the revision and files loaded.
2. Loading stops at a line budget. Over it, the most specific globs load first, and the review names
   what it left out.
3. Conventions and invariants whose scope matches a reviewed path go into the discovery prompt, after
   the hand-written instruction files, which win. Invariants get their own section.
4. Exceptions never reach discovery. After findings exist, one model step matches exceptions in
   scope against them; the engine applies the match and lists each muted finding under "Muted by
   memory" with the entry id.
5. Candidates come from an operator instruction, a finding judged wrong or intentional, a fix, or the
   seed. `wachiman memory propose <id>` (laptop) or `/wachiman remember <id>` (Actions, operator only)
   writes the approved text as one commit on `wachiman/memory`. Each [review loop](review-loop.md)
   round lists the candidates worth asking the owner about, and its skill says how to ask.
6. `memory seed` drafts first entries from repository files and past review threads; `memory seed
   --invariants --at <commit>` drafts invariants from small fix commits. Both are checked in code.
7. `memory check`, `memory report` and the hygiene suggestions point at problems and change nothing.

## Contracts

- **Base commit only:** an entry added or changed in the pull request under review has no effect on
  that review. `--no-memory` runs as if the repository had none.
- **Severity floor in the engine:** only a Consider or Info finding without the security topic can be
  muted. A Blocker, a Fix or a security finding is posted, with a note naming the exception that tried.
- **Memory never changes which files are read.** An exception names one kind of finding in a scope;
  a hand-written "do not review these files" is still bounded by the floor.
- **One write path:** one commit per entry on `wachiman/memory`, in one draft pull request titled
  `chore(wachiman): memory`, built on that branch's head (or the default branch's), never on the
  developer's branch or working tree. No force-push, nothing outside `.wachiman/memory/`.
- **Approved text is written text:** an entry's id is a digest of kind, scope, rule, reason and
  `holds while`; the write refuses a text whose digest differs from the approved id.
- **Write permission is one job:** the Actions write job has `contents: write` and
  `pull-requests: write` and makes no model call; the review job stays `contents: read`.
- **Spend ceiling:** `memory.max_loaded_lines` is clamped to 1000, so a merged edit cannot grow the
  prompt without limit.

## Decisions

- **Memory is files in the consumer's repository.** Git already gives storage, history, review and
  access control, and the owner wants git to be the record. *Rejected:* a hosted store of
  learnings, even encrypted per tenant: a hosted service with breach and availability duties.
  *Reopen when:* a consumer needs one memory shared across many repositories.
- **The path is fixed at `.wachiman/memory/`.** A path set in a file could be repointed by a pull
  request. *Rejected:* `.github/wachiman-memory/` (host-specific; the tool also runs on laptops).
- **Exceptions act after discovery, never in the prompt.** An exception in the prompt can stop a real
  bug from ever being generated, and nothing would show it. *Rejected:* all memory in the prompt;
  path-and-rule text filters, which miss rewordings or mute too much. *Reopen when:* a structured
  finding identity makes a deterministic match reliable, or the extra step costs more than the noise
  it removes.
- **Invariants never mute.** The matching step never sees them, so a stale exception cannot hide a
  bug they describe. *Rejected:* an invariant as a convention with a stronger sentence.
- **Conventions reach the prompt only in scope,** for committed and personal memory alike. This
  shipped as a bug fix, not as an opt-in setting: the scope field already meant "where this applies".
  *Reopen when:* the replay shows out-of-scope conventions catching Blocker or Fix findings.
- **Evidence before a rule.** An operator instruction is enough alone; a judged or fixed finding
  needs `memory.min_evidence` (default 2) different pull requests, and a fix supports only a
  convention. Reactions and silence never count; a bot finding counts only with a non-bot reply.
  *Rejected:* batch learning from `Verdict:` replies (the pilot emitted none), and learning from
  reactions (no reason attached).
- **One shared memory pull request for the whole team.** The same lesson arrives in several wordings;
  one pull request lets the team see and merge them together. A closed, unmerged memory pull request
  stops all writes until a person reopens it or deletes the branch. *Rejected:* one pull request per
  developer or per entry; writing the entry into the developer's working tree, where it is approved
  by being overlooked in a feature pull request.
- **A new committed entry goes to the most specific loadable area file that covers its scope,**
  else `index.md`, so area files gate loading as well as rendering.
- **The seed checks drafts in code and stores no code map.** Rule at most 240 characters, no pull
  request, commit, date, version or line number in rule or reason, no `!` glob, evidence that
  resolves, no duplicate, at most 10 drafts (15 for invariants). Invariants are mined only from
  history reachable from `--at`, so later fixes cannot leak into a replay. *Rejected:* scopes derived
  by tree-sitter (today's files are not where a rule applies); a model call to judge each draft.
  *Reopen when:* seeded entries are rejected in review often enough to show the checks let bad ones
  through.
- **The seed never runs on its own.** The remote seed is a reusable workflow with only
  `workflow_call`, dispatched by the operator; its drafting job holds no write token.

## Gotchas

- Over 90 days unused finds entries nobody needs, not entries that are wrong. `holds while` is the
  control for those: a diff that touches those paths suspends the exception and says it may be stale.
- An out-of-scope personal entry still uses load budget: the budget counts loaded lines, before the
  scope filter.
- Evidence counted across pull requests is not independent when the same agent wrote both replies;
  the owner's approval of the exact text is the control.
- Whether memory lowers noise without hiding bugs is not yet measured; the protocol is
  [memory-replay.md](../memory-replay.md). No doc may claim a benefit before it runs.
