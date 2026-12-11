---
title: Static system prompt
description: An experimental split request for local Claude Code reviews, a static system prompt plus one byte-identical user prefix per batch with the per-call paths and task after it; off by default and not a cost lever on its own.
lastVerified: 2026-12-12
paths:
  - src/providers/review-system-prompt.ts
  - src/providers/locate.ts
  - src/providers/types.ts
  - test/provider-isolation.test.ts
  - test/support/mock-anthropic.ts
---

## What it does

`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1` replaces Claude Code's default system prompt with a short static one
and lays out each review call as one prefix shared by every call of a batch, then the call's own paths and
task. It was built to test whether repeated cold cache writes could be cut. Measured, the removable system
text is about 693 tokens and one live A/B could not show a saving, so it stays an off-by-default
experiment. Evidence and the live probe: [record](../research/2026-12-12-static-system-prompt-record.md).

## How it works

1. `reviewOptionsOf` (`src/engine.ts`) sets `staticSystemPrompt` only for `wachiman local` with the
   `claude-code` provider, and the review context keeps it only when the run is not Patrol v2.
2. A request is either the legacy `prompt` string or a split request with `systemPrompt`, `sharedPrefix`
   and `taskSuffix`; the types make the two mutually exclusive (`src/providers/types.ts`).
3. `buildBatchSharedPrefix` (`src/engine.ts`) renders once per batch the head identity, the review-wide file
   list, the common rules, the repository instructions, the optional context graph and the annotated diff.
   Patrol, the K9 units and the `beside` own-prompt call of that batch share it byte for byte.
4. The adapter is the single assembly point (`assembleSplitUserPrompt`, `src/providers/locate.ts`): the
   prefix unchanged, then its absolute head and scratch locators, then the task suffix (absolute paths,
   sibling snapshot paths, per-unit instructions, evidence locators, part and retry labels, thread handling).
5. `src/providers/claude-code.ts` passes `--system-prompt` with `STATIC_REVIEW_SYSTEM_PROMPT`
   (`src/providers/review-system-prompt.ts`): read-only role, ranged reading, head-relative citations,
   structured-output discipline, and the diff, files, `pr.json`, `threads.json`, graph, evidence and tool
   output named as untrusted data.
6. With `WACHIMAN_DUMP_PROMPTS`, a split call writes `<label>.<n>.system.txt` and `<label>.<n>.user.txt`
   under one call identifier (`src/prompt-dump.ts`); the flag-off dump format is unchanged.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` | off | Operator environment only, never `.wachiman.yml`; `1`/`true` on, `0`/`false` off; `wachiman local` with Claude Code, not under Patrol v2 | Static `--system-prompt` and the split request for Patrol, K9 and `beside` own-prompt calls | When a matched-base measurement promotes or rejects it |

## Contracts

- **Off means unchanged:** unset or `0`, the review prompt bytes, the Claude CLI arguments and the dump
  format are those of the legacy route for the same inputs (golden tests).
- **The prefix is byte-equal within a batch:** no harness-generated path or timestamp in it. Literal `/tmp/`
  paths and dates inside the diff are review data and stay. The diff comes before the task.
- **The isolation flags stay:** `--restricted`, `--strict-mcp-config`, the tool and deny lists, the empty
  process cwd, the credential allowlist, settings and session persistence rules are those of the legacy
  route. Each caller keeps its schema and tool list; K9 stays blind to patrol's output; the base-trusted
  repository prompt stays in both `ownPrompt` modes.
- **Out of the split path:** ask, threads, verification, GitHub mode, `patrol-v2`, other providers, and a
  K9 unit routed to Codex by `WACHIMAN_K9_PROVIDERS`.

## Decisions

- **One prompt representation per call, assembled in the adapter.** The caller supplies shared context and
  task; only the adapter knows its scratch and absolute paths, so it puts them after the prefix. The legacy
  string route and `locatePrompt` stay intact. *Rejected:* a prefix that also carries the locators (per-call
  paths would break byte equality).
- **Keep the parallel Patrol/K9 launch.** A cold parallel fan-out can make reuse less likely, but sequencing
  is its own probe. *Reopen when (proposed):* a sequential probe shows warm first-turn hits.
- **No new transport to force a cache boundary.** Claude Code sends prefix, locators and task as one `text`
  block with no cache marker at the join, so this is a deterministic layout, not a proven cross-call cache
  saving. *Rejected:* a custom transport to place the marker. *Reopen when:* the CLI can express a block
  boundary after the shared prefix.
- **Off by default, operator opt-in**, under the [opt-in rule](repository-settings.md#decisions); a live
  run spent more, not less, in one run per arm. *Reopen when:* the matched-base comparison runs.

## Gotchas

- Since version 2 `patrol` is Patrol v2, which the split path excludes: the flag changes nothing unless
  `WACHIMAN_EXP_PROMPT=v1` is also set (`!options.patrolV2` in `src/engine.ts`).
- The custom text replaces the default guidance only; Claude Code still adds its SDK and billing blocks.
- Byte-equal Wachiman strings do not prove a provider cache hit: the tool list, the schema envelope and the
  request boundaries are the provider's.
