# Cost optimization issues: why recent experiments spiked and how to fix them

Status: backlog updated after the zero-cost audit at `8b3da39d`, companion to
[2026-12-05-adaptive-patrol-and-prompt-redesign.md](2026-12-05-adaptive-patrol-and-prompt-redesign.md)
(draft PR [#401](https://github.com/niway-dev/wachiman/pull/401)). Baseline: `0f4e6cd`.

Goal: first close the recall gap against CodeRabbit ([#327](https://github.com/niway-dev/wachiman/pull/327)),
then systematically cut review cost across **Claude**, **Codex**, and **Gemini** without losing
important catches. Each issue below is tracked independently and solved one at a time, starting with
**Issue 1 (`cacheWrite`)**.

---

## Measured cost anatomy across recent experiments

Fitted from real run JSONs in `wachiman-benchmarks` on Sonnet 5.5 (`promptCacheTtl: "5m"`, fitted rates
`$2/M input`, `$0.10/M cacheRead`, `$2.50/M cacheWrite`, `$10/M output`, error < 0.01%):

| Experiment / arm | Mean cost / run | Calls | Mean turns | `cacheWrite` (% of $) | `output` (% of $) | `cacheRead` (% of $) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Plain dev prompt (`C-dev` isolated) | $0.21 | 1.0 | ~6–10 | low | low | low |
| `agent-orchestrator` v1.22.2 Patrol (`n=24`) | $0.28 | 1.0 | 15.4 | 58k (**50.8%**) | 10.1k (**35.5%**) | 389k (**13.7%**) |
| `t3code` Patrol (`n=6`) | $0.38 | 1.0 | 19.7 | 68k (**44.1%**) | 15.1k (**39.5%**) | 627k (**16.4%**) |
| Three-phase (dev + R1 + Verifier Opus) | $0.58 | 3.0 | — | cold 2nd/3rd call | +Verifier Opus | — |
| Architect + Specialists (`t3code`, `n=26`) | $0.79 (+$0.45 1st = $1.24) | 3.5 (+1) | — | 3.5x cold writes | 3.5x output | — |
| `t3code` Detective (`n=6`) | $0.98 | 4.0 | 52.2 | 211k (**53.9%**) | 32.6k (**33.3%**) | 1.25M (**12.8%**) |
| `fresh4` Detective (`n=4`) | $1.45 (vs $0.37 Patrol) | 4.0+ | — | ~50–55% | ~33–38% | ~13% |

**Headline finding:** Across both `patrol` and `detective`, **44% to 54% of every dollar goes to
`cacheWrite`**, **33% to 40% goes to `output` (thinking + structured JSON)**, and only **13% to 16%
goes to `cacheRead`**.

---

## Backlog of all 5 cost issues (in priority order)

| # | Issue | Share of spend / impact | Primary code locations | Status |
| --- | --- | --- | --- | --- |
| **1** | **Repeated cold `cacheWrite` (~50% of cost)** | **44%–54% of every run**; multiplies 3.3x–4x in multi-call modes. The system-prompt part is measured at ~693 tokens, not the earlier 12k–18k. | `src/providers/claude-code.ts`, `src/providers/locate.ts`, `src/engine.ts`, `src/lenses.ts`, `src/providers/codex.ts` | PR 1 merged (`65856895`, #408). One-PR live probe could not establish a saving; remaining `cacheWrite` is dominated by file reads (see Issue 3). |
| **2** | **Turn count and output volume** | Output accounted for roughly a third to two fifths of measured cost. Codex currently has no enforced turn cap. | `src/providers/codex.ts`, `src/prompt-v2.ts`, `src/engine.ts` | PR 2a (independent) adds an observed-command limit. PR 3 (#412, Arm D) reduces prompt/output pressure while preserving consumers. |
| **3** | **Full-file reads and unfocused exploration** | Adds tool-result input and turns (estimated 75–80% of `cacheWrite` in the `8b13b50` probe). | `src/prompt-v2.ts`, `src/engine.ts`, `src/context-graph/` | PR 3 (#412, Arm D) tests targeted reads with the context graph; matched-base `fresh4` screen pending. |
| **4** | **Blind fan-out** | Detective has one primary and three K9 calls per qualifying batch. The Architect experiment escalated on 26/26 selected buggy reviews. | `src/engine.ts`, `src/lenses.ts` | PR 4a tests an engine pre-gate and bounded specialists; PR 4b tests qualified native execution. |
| **5** | **Opt-in verifier cost** | Reported Opus calls cost $0.16–$0.75. The Sonnet trade-off is unmeasured. | `src/verifier.ts` | PR 5 compares models on frozen findings and snapshots. |

---

## Deep dive: Issue 1 — `cacheWrite` dominance (~50% of spend)

### 1.1 Measured aggregate and hypotheses

The fitted rates above describe the cited Sonnet 5.5 Claude Code runs. Cache writes can include
tool schemas, system text, diff, tool responses and the growing conversation at cache
boundaries. The aggregate cannot assign cost to individual blocks. Claude Code's tool inventory
is restricted already. The audit observed default system text and divergent prefixes, but its
mock did not measure tokens or a hit. It did not see the random process cwd in the first
hardened request's system or user prompt. The 12k–18k removable-token hypothesis is refuted: on
`claude` 2.1.336 the default system prompt is ~1,093 tokens and the static one ~400 (net ~693).
Cwd invalidation remains a hypothesis. Cold parallel fan-out can make reuse less likely. Keep launch scheduling fixed in
PR 1 and isolate sequencing in probes.

### 1.2 What each adapter can measure

| Adapter | Experiment | Evidence required |
| --- | --- | --- |
| Claude Code | Static system override and a shared batch prefix. | Actual API block boundary, equal tools/schema/model, cold writes and warm first-turn reads with different suffixes. |
| Codex | Static base instructions and stable front of user input. | Usage from the tested CLI, model, auth and cache policy. The current adapter's estimated write pricing cannot establish the selected TTL. |
| Gemini | Engine calls with stable input. Explicit cache only on a qualified model and endpoint. | Cache create/storage/expiry and usage, with endpoint-specific rates. Include any extra requests in the cost. |

See [Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md) for the exact layout and
[Plan 2](2026-12-05-plan-2-multi-provider-native-adapters.md) for auth and native capabilities.
A provider may change the tool list, schema envelope, instructions or request boundaries before
sending user text. Byte-equal strings in Wachiman do not establish cross-call cache reuse.

### 1.3 Conditional savings at the fitted Claude rates

- **Static prompt alone (measured, superseding the earlier scenario).** The removable system text
  is ~693 tokens, so one avoided write saves `693 × $2.50 / 1,000,000 ≈ $0.0017` per call (~`$0.007`
  across four calls). The earlier 15k-token scenario (`$0.0645` per call, `$0.15` across four calls)
  is withdrawn. A live one-PR probe on 2026-12-06 ran +36.6% higher in cost in one run; one run per
  arm cannot establish either a saving or a regression.
- **Sequential shared-prefix reuse (hypothetical — unconfirmed on the current CLI route).** If
  three follow-up calls converted 25k written tokens each to reads, the saving would be
  `75,000 × ($2.50 − $0.10) / 1,000,000 = $0.18`. Combined with the revised four-call static-prompt
  saving (`~$0.007`), the conditional total is about **`$0.187`**, or **~19%** of a `$0.98` review,
  assuming disjoint token sets and all three hypothetical prefix hits occurring. Because `claude -p`
  currently sends prefix and suffix as one `text` block without a mid-message cache marker, those
  cross-call hits are unverified. Ordinary parallel Detective and a Lead with a different tool
  inventory or schema must show their own hits.
- **Fewer turns and smaller output.** Measure these effects separately under Issues 2–4. Keep
  the cost projections for cheap docs and complex runs provisional until coverage, recall and
  the actual number of specialists are observed.

### 1.4 Measured probe (2026-12-06)

One PR (`wachiman` `8b13b50`, 12 files, +333/−38), one batch, Sonnet 5.5 `high`, graph off, one
run per arm, $0.325 control versus $0.443 split (+36.6%). Full table in
[Plan 1](2026-12-05-plan-1-provider-request-and-cache-prefix.md#live-gate).

- cacheWrite rose 61,706 → 79,988 (+29.6%) and cacheRead rose 439,305 → 747,776 (+70.2%). Both
  arms returned valid JSON and reviewed 12/12 files.
- Under an attribution estimate (not per-block billing telemetry), ~75–80% of `cacheWrite` comes
  from files opened by `Read` over 21–24 turns rather than from the system prompt. The primary cost
  levers are therefore targeted reads (Issue 3, PR 3 Arm D) and fewer turns and blind fan-out
  (Issues 2 and 4, PR 4a).
- One run per arm cannot establish a saving or a regression, so this probe is neither a promotion
  nor a rejection of the split flag.
- An exploratory one-PR smoke run of PR 3 Arm D ([PR #412](https://github.com/niway-dev/wachiman/pull/412),
  `WACHIMAN_EXP_PROMPT=v2` with `WACHIMAN_CONTEXT_GRAPH=1` on `8b13b50`) ran at `$0.285`, 18 turns,
  `56,109` `cacheWrite`, `9,767` `output`, `75.4 s` (12/12 files, 1 `consider`). Because graph was
  also enabled and `n=1`, treat this only as a smoke signal; prompt-only cost and recall require the
  matched-base `fresh4` screen in the master plan.

### 1.5 Stage costs

| Stage | Budget basis | Evidence |
| --- | --- | --- |
| Tests and real binaries against loopback mocks | $0 | Request bytes, schema, tool behavior and process isolation. |
| One-change live probe | Price and cap each planned call before authorization. | Cold write delta and a sequential warm first-turn hit, if the CLI can express the shared boundary. |
| `fresh4` full Plan 1 A/B | 4 PRs × 3 runs × 2 arms. At $0.37 baseline and $0.29–$0.31 candidate, both arms total about **$7.92–$8.16**. | Read and cost measurements plus any lost important catch at fixed settings. |

Keep the API-price equivalent distinct from a subscription charge. A reused baseline must match
the exact fixture, model, settings and scoring protocol. Record all planned arms and repetitions
when requesting a stage budget.
