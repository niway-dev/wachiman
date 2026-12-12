# Static system prompt: the record

This page keeps the evidence, the probes and the build order behind
[static system prompt](../features/static-system-prompt.md#decisions). It absorbs Plan 1 of the
2026-12-05 prompt-efficiency plan suite ("static system instructions and a shared review prefix"), merged in
[PR #408](https://github.com/niway-dev/wachiman/pull/408) as `65856895` and then deleted. The suite's
master plan ([adaptive patrol and prompt redesign](../plans/2026-12-05-adaptive-patrol-and-prompt-redesign.md))
and its [cost backlog](../plans/2026-12-05-cost-optimization-issues.md) remain and own the benchmark protocol.

## Why it was tried

The cost backlog attributed 44–54% of the measured Claude review cost to cache writes. That total includes
newly read material and assistant turns. The audit confirmed that Wachiman sent a scratch locator before its
prompt and that Patrol and K9 rendered different framing. It did not establish that the random process cwd
caused misses, or that 12k–18k removable system tokens accounted for those writes.

## Mock evidence ($0)

- Against a loopback Messages mock, Claude Code 2.1.304, 2.1.332 and 2.1.336 accepted
  `--restricted --system-prompt --json-schema` and returned `structured_output`. The request kept `Read`,
  `Glob`, `Grep`, `StructuredOutput` and `DeferredToolPlaceholder`. The 2.1.304 and 2.1.332 probes returned
  permitted file content and withheld an outside file's content. The custom text replaces the default
  guidance; SDK and billing blocks still appear around it. The first hardened request did not contain the
  random process cwd in its system or user prompt. These fixtures establish request and tool behavior only.
- Measured on 2026-12-06 with `claude` 2.1.336 (`--restricted --tools Read,Glob,Grep`, $0 loopback mock):
  - **Test repair.** `test/provider-isolation.test.ts` passes 11/11 on Claude Code 2.1.304 and 2.1.336: a
    permitted Read, an outside-root denial, the Linux `/proc` denial and schema-valid `StructuredOutput`.
  - **System prompt size.** The default `system` prompt is 4,372 characters (~1,093 tokens); the static one
    1,601 characters (~400 tokens). Net reduction about 693 tokens, ~$0.0017 per call at $2.50/M
    cacheWrite. This refutes the earlier 12k–18k estimate.
  - **Cache boundary (2.1.304 and 2.1.336).** The last `cache_control` sits on `system[2]`.
    `messages[0].content` is one `text` block holding `sharedPrefix + locator + taskSuffix`, with
    `cache_control: null`. Cross-call reuse of the diff prefix through `claude -p` stdin is not established.

## Build order (as merged)

1. **Repair the isolation harness.** Await the asynchronous adapter call before inspecting the log or
   deleting fixtures; require a successful result and a nonempty captured request (stdin included) in every
   positive case. At the audited head the opt-in suite gave five passes and two failures, and one pass
   accepted an empty log. The mock (`test/support/mock-anthropic.ts`) returns schema-valid
   `StructuredOutput`, performs a permitted read and exercises an outside-root denial. The unhardened
   controls stay, so a broken mock cannot make the isolation tests pass.
2. **One prompt representation per call** (split request beside the legacy string).
3. **Shared context once per batch**, with `pr.json` and `threads.json` kept in scratch.
4. **Static system instructions** only on the experimental local Claude path.
5. **An auditable dump**, with distinct identifiers for concurrent calls and retries; provider-injected SDK
   blocks belong to the mock capture.

Language such as "diff at the end" was updated, and untrusted data is escaped or delimited consistently so it
cannot forge the surrounding instructions.

## Acceptance before spending quota

- Golden tests pin the flag-off arguments and prompt bytes. Flag-on tests compare the `systemPrompt` and
  `sharedPrefix` bytes across Patrol, K9 and `beside` own-prompt, covering graph off and on, multiple
  batches, retry paths, distributed siblings, threads, literal temp paths in a diff and both own-prompt
  modes, and check that task and coverage behavior survive.
- The real-CLI mock tests cover 2.1.304 and a recorded local version: the static block within `system`,
  permitted reads, outside-root denial, schema-validated output, no auto-loaded head instructions, no shell
  or write tools, the Linux-only `/proc` denial on Linux, and system/tool definitions and user prefix bytes
  compared across temp directories at equal schema and settings.
- Inspect the first Messages payload for the cache boundary: a single text block holding prefix and suffix
  does not establish a reusable entry at their join. Anthropic hashes through a content-block boundary, and
  tool definitions precede system and messages
  ([Anthropic cache boundaries](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#explicit-cache-breakpoints)).
  If the pinned CLI cannot express the boundary, report the split as deterministic layout and leave
  cross-call savings unverified; do not add a transport to force it in this change.
- Run the focused provider, engine, lenses, dump and isolation tests, with failures and version coverage.

## Live gate

**Result (2026-12-06, one run each).** Sonnet 5.5 at `high`, `wachiman` `8b13b50`, 12 files (+333/−38), one
batch, `--profile personal`, `WACHIMAN_BUDGET_USD=1.00`, graph off.

| Arm | API-equivalent cost | Turns | cacheWrite | cacheRead | output | Wall time | Findings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Control (`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=0`) | $0.325 | 21 | 61,706 | 439,305 | 12,628 | 92.5 s | 2 `consider` |
| Split (`=1`) | $0.443 (+36.6%) | 24 | 79,988 (+29.6%) | 747,776 (+70.2%) | 16,843 (+33.4%) | 120.5 s | 3: one `fix` (rewritten assertion, `src/memory/review.fake.test.ts:104`) and the 2 control issues at higher confidence |

Both arms returned valid JSON and reviewed 12/12 files. The split arm's extra turns most likely explain the
higher `cacheRead`. One run per arm cannot establish a saving or a regression, so this is neither a
promotion nor a rejection. The static prompt keeps structured output and adherence but is not a standalone
cost lever. An estimated 75–80% of `cacheWrite` comes from repository files opened by `Read` across 21–24
turns (an attribution estimate, not a per-block measurement).

Protocol for the next live probe: one small fixed change and a capped run budget; the flag-off baseline and
the split variant with the same task, tools, schema and model; cold first-turn input and cache writes and
total cost measured separately; if the split boundary becomes available, a sequential pair with different
suffixes inside the TTL, recording first-turn cache read and write per request, then output, turns, wall
time, end-to-end cost and schema success. Repeat the prompt-order comparison on a long diff during
screening. A schema, toolset, model or effort change is a separate cache experiment (this includes
Confidence's extra schema fields, and the tool-less Lead against a reading Specialist).

## Status unclear (owner to confirm)

- Since version 2 made Patrol v2 the default, the split path runs only with `WACHIMAN_EXP_PROMPT=v1`
  (`!options.patrolV2` in `src/engine.ts`), while [configuration](../configuration.md) says the two
  experiments combine. Extend the split layout to Patrol v2, or retire the flag? The matched-base `Split` arm
  of the master plan cannot run on the default prompt until this is decided.
