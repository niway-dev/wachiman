---
title: Ask
description: One ask core that answers a question about a change, or explains it, on a pull request comment, a line comment or `wachiman ask`, grounded in the review and with checked references.
lastVerified: 2026-12-12
paths:
  - src/ask.ts
  - src/local-ask.ts
  - src/workspace/ask.ts
---

## What it does

One core answers a question about a change, or explains the change when no question is given. It
serves a pull request comment that starts with the mention, a line comment in the review panel, and
`wachiman ask` on the laptop. What it adds over asking a chat agent about the same diff is the
review that already ran, references the engine has checked, and the same answer on both surfaces
(the owner wanted to ask about a teammate's change from all three places, issue #170).

## How it works

1. Routing: `parseCommand` keeps `review` for reviews; anything else after the mention is a
   question. A comment with nothing after the mention, or only `explain`, asks for the walkthrough.
2. Scope: a pull request comment gets the whole change and one comment back; a line comment gets
   that file and line first, the whole change available, and the answer goes in the same thread;
   `wachiman ask [question]` takes the scope flags `local` has and prints terminal, Markdown or JSON.
3. Prompt (`buildAskPrompt`): the annotated diff and file list, the title and body on GitHub, the
   repository instructions, the question, the thread's earlier comments when asked in a thread, and
   the latest review: on GitHub the latest review's body and the engine's finding threads; on the
   laptop the latest stored review (`--history`) of the same repository, scope, base, head and kept
   files. With none, the prompt says no review is available and the answer says so first.
4. Output is structured (`ASK_SCHEMA`): sections with a title, a body and `{path, line}` references,
   plus `not_answered`. A walkthrough has five fixed sections in order: what the change does, how it
   is built (in reading order), what it connects to (from the contracts), open findings and how they
   bear on the rest, and what was not covered.
5. `checkRefs` keeps a reference only if its file exists in the head snapshot and the line is within
   it; `renderAnswer` links a kept reference at the head commit on GitHub and adds one notice line
   with how many were removed.
6. The answer is in the language of the question; with no question, in English.
7. On GitHub write access is read from `repos/{repo}/collaborators/{login}/permission` (`admin`,
   `maintain` or `write`, or the `maintain` role); the event's `author_association` is not read,
   bots are never allowed, and any error is a no. The caller templates' author check admits write
   collaborators only when `askers: write` is set (`src/workflow-askers.test.ts`).
8. The per-PR ask ceiling is summed from the cost footers of the engine's own answers on that pull
   request; the ceiling notice is posted once, while it is the latest Wachiman comment.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `askers` (`WACHIMAN_ASKERS`) | `operator` | Workflow input, shared with [thread replies](thread-replies.md) | `write`: collaborators with write access may ask (only ask, never start a review) | Never: it is the trust boundary |
| `answer_budget_usd` | `1` | Workflow input or env | Cap of the one call per question | Never |
| `ask_ceiling_usd` | `3` | Workflow input or env, per pull request | Total that non-operator questions may spend | Never |

## Contracts

- **Who is answered:** every login in the comma-separated `operator` list always (one login or
  several with no spaces); with `askers: write` a collaborator GitHub confirms has write access;
  nobody else, ever. A non-operator question that would pass the ceiling
  (`spent + answer_budget_usd > ask_ceiling_usd`) is refused with a comment and spends nothing.
- **Grounded and checked:** every reference in a posted answer exists at the head; the text names
  a path or line only when the same reference is in its section. The prompt tells the model to stay
  consistent with the review and mention any open finding that bears on the answer (not checked).
- **Untrusted text:** the question, thread and body are wrapped and their closing tags defused; a
  collaborator's question gets an instruction to refuse requests for secrets or actions. Model text
  goes through `neutralise`, and a reply shaped like a provider credential is withheld (`refuseLeak`).
- **Never acts:** an answer never resolves a thread, never edits code and never runs code to
  answer. A human thread is answered only when its comment invokes the mention.
- **Local is local:** `wachiman ask` uses the signed-in `claude` like `local`, makes no GitHub request
  and never runs a review. Exit codes: 0 answered, 1 no answer, 2 usage, 130 interrupted.
- **Outside the repository only through siblings:** an answer about a review made with
  `--distributed-repo` may cite a sibling line as `member@sha:path:line`, checked in that sibling's
  snapshot (`src/workspace/ask.ts`); otherwise answers stay inside the change's repository. That
  exception was the owner's decision of 2026-11-13, not a reopen ([distributed-repo review](distributed-repo.md)).

## Decisions

- **One core, three entries, a structured answer the engine checks.** A wrong reference costs the
  reader more than a missing one. *Rejected:* leaving questions to the developer's agent with only a
  skill (nothing on the pull request; review context and checked references not guaranteed);
  free-text answers with references in prose (they cannot be checked reliably); a separate
  `explain` command (one command with an optional question is enough). Why it differs from a chat
  agent: [record](../research/2026-12-12-risk-map-and-ask-record.md#what-sets-ask-apart).
  *Reopen when:* more than a few references per answer are removed by the check (the output shape
  is not working); or the operator marks answers wrong more often than review findings.
- **No stored conversation.** On GitHub a follow-up reads the thread it is in; on the laptop the
  developer's agent converses and calls `wachiman ask --format json` (the `wachiman-review` skill
  says how). Wachiman does not run the developer's agent. *Rejected:* a conversation Wachiman keeps
  (better follow-ups, but it needs stored state or a service, against the rule that Wachiman runs
  no service, and competes with the agent the
  developer already has). *Reopen when:* (proposed) follow-ups on GitHub regularly need context the
  thread does not hold.
- **The operator list by default; write collaborators opt in.** `operator` may hold one GitHub
  login or a comma-separated list with no spaces, matched as exact logins. *Rejected:* anyone who can comment (a
  stranger could spend the operator's money and feed the model crafted text); write collaborators
  by default (the owner's first stated default, but an upgrade would silently widen who can spend;
  it is one setting away). *Reopen when:* non-operator questions regularly hit the ask ceiling, or a
  repository needs askers who lack write access; flip the default if widening on upgrade stops being
  a concern.
- **A line comment that invokes the mention is answered in its thread.** Scope follows where the
  person comments, as in other tools. This amended the thread-replies non-goal on human threads
  (owner's direction, 2026-11-11); see [thread replies](thread-replies.md#decisions). *Rejected:*
  answering only pull request comments (no way to ask from the review panel). *Reopen when:*
  (proposed) line-comment answers are marked wrong more often than review findings. Diagrams and
  visual explainers are out of scope.

## Gotchas

- Answers carry the review in the prompt, so they cost more than the old free-text answer; raise
  `answer_budget_usd` if answers stop on the budget.
- Whether answers have run in a real workflow against a real provider is not recorded
  ([record](../research/2026-12-12-risk-map-and-ask-record.md#status-unclear-owner-to-confirm)).
