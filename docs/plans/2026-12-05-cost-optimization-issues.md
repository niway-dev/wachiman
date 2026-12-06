# Cost optimization issues: why recent experiments spiked and how to fix them

Status: working backlog, companion to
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
| **1** | **Repeated cold `cacheWrite` (~50% of cost) + bloated CLI system prompt** | **44%–54% of every run**; multiplies 3.3x–4x in multi-call modes | `src/providers/claude-code.ts`, `src/providers/locate.ts`, `src/engine.ts`, `src/lenses.ts`, `src/providers/codex.ts` | **Start here (PR 1)** |
| **2** | **High turn count & `output` inflation (`effort: high` + bureaucratic JSON + no Codex turn cap)** | **33%–40% of every run**; up to 101 turns in detective and 56 turns for 262 lines in Codex | `src/engine.ts` (`SCHEMA`, `FLOW_QUESTIONS`, `buildBatchPrompt`), `src/providers/codex.ts` | Queued (PR 2) |
| **3** | **Full-file reads and un-targeted exploration (`read that file in full`)** | Drives both `cacheWrite` (every newly read file is written to cache next turn) and turn count; `C-dev` costs $0.21 vs Wachiman $0.32–$0.39 | `src/engine.ts:6192-6198`, `src/context-graph/` | Queued (PR 2) |
| **4** | **Unconditional fan-out / blind escalation on 100% of PRs** | Detective always runs 4 calls on every code batch; Architect escalated on 26/26 runs (2.46 workers/PR) | `src/engine.ts` (`reviewBatch`), `src/lenses.ts` | Queued (PR 3) |
| **5** | **Expensive verifier model (`claude-opus-5-5` default for `--verify`)** | $0.16–$0.75 per verifier call alone ($20/M output, $5/M cacheWrite) — often more than patrol itself; Sonnet verifier is unmeasured | `src/config.ts:188`, `src/verify.ts` | Queued (post-PR 3) |

---

## Deep dive: Issue 1 — `cacheWrite` dominance (~50% of spend)

### 1.1 Exact mechanism of the leak

In prompt-cached agent loops (Anthropic, OpenAI, Gemini), turn 1 writes the full initial context
(system prompt + tool definitions + user prompt + diff) to cache (`cacheWrite`). On every subsequent
turn `t`, the previous prefix is billed as cheap `cacheRead`, **and every new tool result (`Read` file
contents, `Grep` output) plus the assistant's turn is appended and billed as new `cacheWrite`**.

Today Wachiman leaks `cacheWrite` at four distinct points:

1. **Unstripped default CLI system prompt (~12k–18k tokens per call):**
   `buildClaudeArgs` (`src/providers/claude-code.ts:199-241`) passes no `--system-prompt`, so every
   `claude -p` call writes Claude Code's full interactive coding system prompt into cache even though
   `--tools Read,Glob,Grep` disables `Edit`, `Write`, `Bash`, etc.
   - At `$2.50/M` (`5m` cache on Sonnet 5.5), 15k dead tokens cost **~$0.0375 per call**, or **~$0.15
     per 4-call detective batch** before a single line of code is read.
2. **Per-call random `cwd` invalidates cross-call system-prompt cache:**
   `ClaudeCodeProvider.run` (`src/providers/claude-code.ts:370`) creates a fresh
   `mkdtempSync(join(tmpdir(), "wachiman-review-claude-"))` per call. Claude Code injects `cwd` into its
   default system prompt, making every call's system prompt byte-distinct.
3. **Byte-divergent user prefixes prevent sharing the PR/diff cache across calls:**
   - `locatePrompt` (`src/providers/locate.ts:9-15`) prepends per-batch temp `dir` at byte 0.
   - `buildBatchPrompt` (`src/engine.ts:6156-6238`) and `buildK9Prompt` (`src/lenses.ts:148-164`)
     diverge on line 2 (`The repository's rules are in...` and `(${ctx.dropped} more...)`).
4. **Cold parallel fan-out multiplies writes by N:**
   `reviewBatch` (`src/engine.ts:6377-6530`) fires `patrol` and all 3 `K9` calls simultaneously via
   `Promise.all`. Because none has warmed the cache yet, all 4 miss and pay full `cacheWrite` on the
   system prompt, instructions, graph, diff, and every file they each independently `Read`.

### 1.2 Concrete solution (3 parts)

1. **Provider-neutral `systemPrompt` + `sharedPrefix` / `taskSuffix` in `ProviderRequest` (`src/providers/types.ts`):**
   - Split every review request into three explicit fields:
     - `systemPrompt`: static, ~450-token read-only reviewer prompt (no dynamic `cwd`, no timestamps,
       no random paths).
     - `sharedPrefix`: byte-identical PR context shared across every call of a batch/PR (framing,
       `repoDir`, `everyFile`, `RULES`, base repo instructions, `<context-graph>`, `<diff>`).
     - `taskSuffix`: small variable tail (scratch paths for `pr.json`/`threads.json`, batch metadata,
       and the specific task for Patrol / Lead / Specialist).
2. **Claude Code adapter (`src/providers/claude-code.ts`):**
   - Pass `--system-prompt <staticPrompt>` (behind `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT=1` first). This
     both removes ~14k–17k dead coding-agent tokens and suppresses Claude Code's dynamic system prompt
     sections (`cwd`, git status, memory paths), while keeping the empty scratch `workDir`,
     `--restricted`, `--strict-mcp-config`, `--add-dir`, and `--disallowedTools`.
   - Keep `locatePrompt` static in the prefix (repository root only; move random scratch `dir` into
     `taskSuffix`).
3. **Warm-first or native-subagent fan-out:**
   - **Engine 2-phase (cross-provider):** Phase 1 (Lead Triage) runs first and warms the 5m cache for
     `systemPrompt + sharedPrefix`. Phase 2 dispatches 0..3 specialists in parallel that hit
     `cacheRead` (~90%+ of initial prompt at 1/12.5x–1/25x write price).
   - **Native CLI subagents (per-adapter):** Each adapter can alternatively map `subagents?: SubagentSpec[]`
     to its CLI's native subagent mechanism while keeping the clean static system prompt.

### 1.3 Generalization across providers (Claude, Codex, Gemini)

The `ProviderRequest` contract (`systemPrompt`, `sharedPrefix`, `taskSuffix`, optional `subagents`) is
100% provider-neutral. Each adapter maps it to its native mechanism:

| Capability | **Claude Code (`claude -p`)** | **OpenAI Codex (`codex exec`)** | **Google Gemini (`gemini` CLI / Gemini API)** |
| --- | --- | --- | --- |
| Static system prompt | `--system-prompt <text>` (removes ~15k default prompt & dynamic `cwd`) | `-c model_instructions_file=<file>` or `-c developer_instructions=...` | CLI: `GEMINI_SYSTEM_MD=<file>`; API: `systemInstruction` |
| Prefix / context caching | Automatic 5m (`promptCacheTtl: "5m"`): write `$2.50/M`, read `$0.10/M` (**25x cheaper** read vs write on Sonnet 5.5) | Automatic prefix cache (`prompt_cache_key`): input `$2.00/M`, cache write up to `$5.00/M` (12h), cached read `$0.10/M` (**20x–50x cheaper** read) | Implicit prefix cache + **Explicit `CachedContent`** API (~75%–90% read discount, explicit TTL shared across Lead + Specialists) |
| Native subagents | `--tools Read,Glob,Grep,Agent` + `--agents <json>` | `--enable multi_agent` + `max_concurrent_threads_per_session` (Codex shares parent `prompt_cache_key` with internal subagents) | CLI: `.gemini/agents/*.md` (YAML frontmatter, isolated context + tool allowlist); API: engine-managed parallel calls sharing `CachedContent` |
| Auth & ToS boundary | Local: signed-in `claude` binary; CI: `ANTHROPIC_API_KEY` (recommended) or personal `CLAUDE_CODE_OAUTH_TOKEN` via `claude setup-token` (ADR 0037, personal repos only) | Local: signed-in `codex` binary (ADR 0073, experimental); CI: `OPENAI_API_KEY` (no official consumer CI token) | Local: official unmodified `gemini` binary only (never extract/proxy OAuth tokens); CI: **`GEMINI_API_KEY` / Vertex AI only** (third-party consumer OAuth wrapping violates Google ToS) |

### 1.4 Cost of building, testing, and running Issue 1

#### Implementation & verification cost (one-time)

| Step | API-equivalent cost | What it proves |
| --- | ---: | --- |
| Unit tests + `test/provider-isolation.test.ts` (mock Messages API) | **$0.00** | `--system-prompt` preserves isolation (no `CLAUDE.md` auto-load, no `Bash`, no `/proc`) and emits exact byte-identical prefix across calls |
| Live cache probe (1 PR, before vs after, `patrol` + 2-call prefix test) | **~$0.30–$0.60** | Confirms real `cacheWrite` drop and real `cacheRead` hit ratio on the second call |
| `fresh4` A/B confirmation (3 runs x 4 PRs, patrol before vs after) | **~$3.50–$4.50** | Confirms cost reduction with zero recall regression |

#### Expected runtime savings per review (Sonnet 5.5, 5m cache)

1. **Single-call `patrol` (baseline `t3code`: $0.38, 68k `cacheWrite`):**
   - Cutting ~15k dead default system-prompt tokens removes ~`$0.038` of `cacheWrite` plus ~`$0.025–$0.04`
     of `cacheRead` across ~18 turns → **~$0.06–$0.08 saved per call (~16%–21% off patrol alone)** before
     any prompt or turn reduction.
2. **Multi-call reviews (`detective` / 4 calls, baseline `t3code`: $0.98, 211k `cacheWrite`):**
   - Removing ~15k dead system prompt across 4 calls saves **~$0.15** in `cacheWrite` alone.
   - Sharing the ~20k–30k PR+graph+diff prefix across 3 warmed follow-up calls turns ~75k of `cacheWrite`
     (`$0.188`) into `cacheRead` (`$0.0075`), saving another **~$0.18**.
   - Combined Issue 1 savings on a 4-call review: **~$0.33–$0.40/PR (~34%–41% reduction)** before Issue
     2–4 (turn reduction + adaptive 0..3 specialists) are even added.
3. **Combined target after Issues 1–4:**
   - Trivial/docs PR (0 specialists): **~$0.12–$0.18/PR**.
   - Complex PR (Lead + 1–3 cached specialists): **~$0.45–$0.65/PR** (down from $0.98–$1.45 in detective).
   - **Codex & Gemini upside:** OpenAI (`$0.10` cached vs `$2.00–$5.00` uncached/write) and Gemini
     (`CachedContent` 75%–90% off) have even steeper cache discounts than Claude, so byte-identical
     shared prefixes yield an even higher percentage drop there once Codex gets a turn cap (Issue 2).
