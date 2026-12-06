# Plan 1 — Static system instructions and a shared review prefix

Status: [merged in PR #408](https://github.com/niway-dev/wachiman/pull/408) as `65856895`.
`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` defaults to off. It enables split prompts only for local
Claude Code calls in Patrol and Detective. Flag-off tests confirmed the legacy prompt bytes,
CLI arguments and dump format. GitHub Actions and `patrol-v2` keep their existing request paths. See the
[opt-in ADR](../adr/0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md).

## Evidence and limits

The [cost backlog](2026-12-05-cost-optimization-issues.md) attributes 44–54% of the measured Claude
review cost to cache writes. That total includes newly read material and assistant turns. The audit
confirmed that Wachiman sends a scratch locator before its prompt and that Patrol and K9 render
different framing. It did not establish that the random process cwd caused misses or that
12k–18k removable system tokens account for those writes.

Against a loopback Messages mock, Claude Code 2.1.304, 2.1.332 and 2.1.336 accepted
`--restricted --system-prompt --json-schema` and returned `structured_output`. The request kept
`Read`, `Glob`, `Grep`, `StructuredOutput` and `DeferredToolPlaceholder`. The 2.1.304 and 2.1.332
probes also returned permitted file content and withheld an outside file's content. The custom
text replaces the default guidance. SDK and billing blocks still appear around it. The first
hardened mock request did not contain the random process cwd in its system or user prompt.
These fixtures establish request and tool behavior.

Measured on 2026-12-06 with `claude` 2.1.336 (`--restricted --tools Read,Glob,Grep`, $0 loopback mock):

- **Test repair.** [provider-isolation.test.ts](../../test/provider-isolation.test.ts) passes 11/11 on
  Claude Code 2.1.304 and 2.1.336. The cases cover a permitted Read, an outside-root denial, the
  Linux `/proc` denial and schema-valid `StructuredOutput`.
- **System prompt size.** The default `system` prompt is 4,372 characters (~1,093 tokens). The static
  `--system-prompt` is 1,601 characters (~400 tokens). The net reduction is about 693 tokens, or
  ~$0.0017 per call at $2.50/M cacheWrite. This refutes the earlier 12k–18k estimate.
- **Cache boundary, 2.1.304 and 2.1.336.** The last `cache_control` sits on `system[2]`.
  `messages[0].content` is one `text` block holding `sharedPrefix + locator + taskSuffix`, with
  `cache_control: null`. Cross-call reuse of the diff prefix through `claude -p` stdin is therefore
  not established.

Live instruction adherence and cross-call cache hits: see the live result below.

## Implementation order

1. **Repair the baseline isolation harness.** In
   [provider-isolation.test.ts](../../test/provider-isolation.test.ts), await the asynchronous
   adapter call before inspecting the log or deleting fixtures. Require a successful result and a
   nonempty captured request in every positive case, including stdin. At the audited head the
   opt-in suite gave five passes and two failures. One of the passes accepted an empty log.
   Extend the [mock](../../test/support/mock-anthropic.ts) to return schema-valid
   `StructuredOutput`, to perform a permitted read, and to exercise an outside-root denial.
   Preserve the unhardened controls so a broken mock cannot make the isolation tests pass.
2. **Give the request one prompt representation per call.** Keep the legacy string route.
   Add a split request with required `systemPrompt`, `sharedPrefix` and `taskSuffix`, mutually
   exclusive with the legacy `prompt`. Keep the existing cwd, allowed roots, tools, budget, timeout,
   schema and stdin fields. Define the single assembly point in the adapter. The caller supplies
   the shared context and task. The adapter appends its scratch and absolute path locators after
   the prefix and before the task. Leave the old `locatePrompt` path intact.
3. **Build the shared context once per batch.** In `reviewBatch`, share one render of the
   head identity, review-wide file list, common rules, base instructions, optional context graph and
   annotated batch diff with Patrol, K9 and the beside own-prompt call. Put absolute head and
   sibling snapshot paths, scratch locations, per-unit instructions, evidence locators, part/retry
   labels and thread handling after the prefix. Keep `pr.json` and `threads.json` in scratch.
   Preserve the base-trusted repository prompt in both `ownPrompt` modes and keep K9 blind to
   Patrol's output. Keep each caller's original schema and tool inventory.
4. **Pass static system instructions.** Pass `--system-prompt` only for the split request on
   the experimental Claude local review path. Define the read-only role, ranged reading, relative
   head citations, output discipline and the boundary for untrusted diff, files, metadata and tool
   output. Preserve `--restricted`, `--strict-mcp-config`, the tool and deny lists, empty process cwd,
   credential allowlist, settings and session persistence rules. Keep the current parallel
   Patrol/K9 launch schedule. Keep ask, threads, verification, other providers and GitHub mode on
   their existing paths in this PR.
5. **Make the dump auditable.** When the split request is active, dump the configured
   system text and the exact Wachiman-assembled user text under the same call identifier.
   Keep the legacy `WACHIMAN_DUMP_PROMPTS` file format for the flag-off route. Use distinct identifiers
   for concurrent calls and retries. Provider-injected SDK blocks belong to the mock capture.

The prefix invariant is byte equality within one batch, with no paths or timestamps generated by
the harness for an individual call in that prefix. Literal `/tmp/` paths and dates from the diff are
valid review data and survive intact. A head checkout may itself live under a temporary path.
The diff goes before the task suffix. Update language such as “diff at the end” accordingly and
escape or delimit untrusted data consistently so it cannot forge the surrounding instructions.

## Acceptance before spending quota

- Golden tests pin the flag-off arguments and prompt bytes. Flag-on tests compare the
  `systemPrompt` and `sharedPrefix` bytes directly across Patrol, K9 and beside own-prompt. Cover
  graph off/on, multiple batches, retry paths, distributed siblings, threads, literal temp paths
  in a diff and both own-prompt modes. Verify that the task and coverage behavior survive.
- The real-CLI mock tests cover 2.1.304 and an explicitly recorded local version. Check the
  static *block* within `system`, permitted reads, outside-root denial, schema-validated output,
  absent auto-loaded head instructions, and absent shell/write tools. Run the Linux-specific
  `/proc` denial check on Linux. Compare system/tool definitions and user prefix bytes across
  different temp directories at equal schema and settings.
- Inspect the first Messages payload for the cache boundary. A single text block containing both
  prefix and suffix does not establish a reusable cache entry at their join. Anthropic hashes
  through a content-block boundary and tool definitions precede system and messages. Capture
  both requests with different suffixes and record whether a cacheable block ends at the shared
  prefix. If the pinned CLI cannot express that boundary on this route, report the split as
  deterministic prompt layout and keep cross-call diff-cache savings unverified. Do not add a
  new transport just to force the claim in PR 1.
- Run the focused provider, engine, lenses, dump and isolation tests and report failures and version
  coverage. See [Anthropic cache boundaries](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#explicit-cache-breakpoints).

## Live gate

**Result (2026-12-06, one run each).** Sonnet 5.5 at `high`, `wachiman` `8b13b50`, 12 files
(+333/−38), one batch, `--profile personal`, `WACHIMAN_BUDGET_USD=1.00`, graph off.

| Arm | API-equivalent cost | Turns | cacheWrite | cacheRead | output | Wall time | Findings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Control (`WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=0`) | $0.325 | 21 | 61,706 | 439,305 | 12,628 | 92.5 s | 2 `consider` |
| Split (`=1`) | $0.443 (+36.6%) | 24 | 79,988 (+29.6%) | 747,776 (+70.2%) | 16,843 (+33.4%) | 120.5 s | 3: one `fix` (rewritten assertion, `src/memory/review.fake.test.ts:104`) and the 2 control issues at higher confidence |

Both arms returned valid JSON and reviewed 12/12 files. The split arm's extra turns most likely
explain the higher cacheRead. This is one run per arm, and single-run variance here is about ±30%.
The cost change is therefore not established as a regression or a saving. The static prompt
keeps structured output and adherence, but it is not a standalone cost lever. The measured
removable system text is only ~693 tokens. An estimated 75–80% of cacheWrite comes from repository
files opened by `Read` across 21–24 turns. This is an attribution estimate, not a per-block
measurement; see the [cost backlog](2026-12-05-cost-optimization-issues.md).

Use one small fixed change and a capped run budget. Measure the flag-off baseline and the split
variant with the same task, tools, schema and model. Measure cold first-turn input/cache writes
and total cost separately. If the split boundary is available, run a sequential pair with different
suffixes inside the TTL. Record first-turn cache read/write by request, then output, turns, wall
time, end-to-end cost and schema success. Repeat the prompt-order comparison on a long diff during
screening. A schema, toolset, model or effort change creates a separate cache experiment. This
includes Confidence's extra schema fields and the tool-less Lead versus a reading Specialist.
