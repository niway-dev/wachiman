# Plan 2: Multi-provider native adapters (Claude, Codex, Gemini) — local CLI first

Status: ready for independent audit (Codex) before implementation.
Target PRs: **PR 2a** (Codex static instructions + turn cap + native `multi_agent`), **PR 2b**
(Gemini local CLI + API adapter).
Companion to
[2026-12-05-plan-1-provider-request-and-cache-prefix.md](2026-12-05-plan-1-provider-request-and-cache-prefix.md)
and
[2026-12-05-cost-optimization-issues.md](2026-12-05-cost-optimization-issues.md).

---

## 1. Strategic direction

Priority is **`wachiman local` CLI first** so the developer can run reviews locally on their own
installed, signed-in official CLIs (`claude`, `codex`, `gemini`) during development and benchmarking,
while keeping CI strictly on compliant credentials (`ANTHROPIC_API_KEY` or personal
`CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`).

Instead of locking Wachiman to Claude-only flags, `ProviderRequest` defines a **provider-neutral
contract** and each adapter translates it to its **native** CLI (or API) mechanism:

```ts
export interface SubagentSpec {
  /** Short identifier, e.g. "interleaving", "outside-facts", "invariants". */
  name: string;
  /** When the lead agent should delegate to this specialist. */
  description: string;
  /** Focused single-purpose system/task prompt for the specialist. */
  prompt: string;
  /** Read-only tools allowed for the subagent (always subset of NeutralTool). */
  tools: NeutralTool[];
  /** Optional model tier hint: "strong" | "balanced" | "fast", mapped per provider. */
  modelTier?: "strong" | "balanced" | "fast";
}

export interface ProviderRequest {
  // ...Plan 1 fields: prompt, systemPrompt?, sharedPrefix?, taskSuffix?
  /**
   * Optional native subagents offered to the lead session. Adapters that support native subagents
   * translate this into their CLI's native format; adapters without native subagents ignore it (and
   * the engine uses Option 2 two-phase orchestration instead).
   */
  subagents?: SubagentSpec[];
  /** Hard cap on parallel subagents if the provider exposes one. */
  maxSubagents?: number;
  /** Optional per-call model override (for mixed-tier lead/specialist or contracts calls). */
  model?: string;
}
```

---

## 2. Model tier mapping across all three providers

To replicate the "architect with top tier, execute/verify with fast+balanced tiers" workflow across
every provider:

| Role | **Claude** | **Codex (OpenAI)** | **Gemini (Google)** |
| --- | --- | --- | --- |
| **Strong (Architecture / Hard Lead / Deep Concurrency)** | `claude-opus-5-5` (or Sonnet `high` where Opus showed no recall lift) | `gpt-6.2-sol` (`high`) | Gemini Pro / Neon top tier (e.g. `gemini-2.5-pro` / latest Pro) |
| **Balanced (Default Patrol / Specialist)** | `claude-sonnet-5-5` (`high`) | `gpt-6.1-sol` (`high`) | Gemini Pro (standard) or Flash (`thinking` enabled) |
| **Fast (Docs / Simple triage / Narrow file sweep)** | `claude-haiku-5-5` | `gpt-6.1-sol` (`medium` / `low`) | Gemini Flash / Flash-Lite |

---

## 3. Per-provider adapter specifications

### 3.1 Claude Code adapter (`src/providers/claude-code.ts`)

Already supports `api-key`, `oauth-token` (`CLAUDE_CODE_OAUTH_TOKEN` via `claude setup-token`, ADR
0037), and `subscription` (local `claude` binary, ADR 0019).

- **Static system prompt & prefix cache (Plan 1):** `--system-prompt <systemPrompt>`, `promptCacheTtl: "5m"`,
  byte-identical `sharedPrefix`.
- **Native subagents (when `request.subagents` is non-empty, behind experimental flag):**
  - Add `Agent` to `--tools` and `--allowedTools` (`Read,Glob,Grep,Agent`).
  - Pass `--agents <json>` (or temp file path) mapping each `SubagentSpec` to
    `{ description, prompt, tools: ["Read", "Glob", "Grep"], ...(model ? { model } : {}) }`.
  - Keep `--restricted`, `--strict-mcp-config`, `--disallowedTools Bash,Read(//proc/**),Grep(//proc/**),Glob(//proc/**)`.
- **Hardening gate (must pass before any live run):** extend `test/provider-isolation.test.ts` to prove
  that a subagent invoked via `Agent` under `--restricted` + `--agents` cannot run `Bash`, cannot
  read `/proc`, and cannot auto-load head `CLAUDE.md`.

### 3.2 OpenAI Codex adapter (`src/providers/codex.ts`)

Already exists for CI (`OPENAI_API_KEY`) and local experimental mode (`WACHIMAN_EXP_LOCAL_CODEX=1`,
PR #389 / ADR 0073, lending only `auth.json` to an isolated `CODEX_HOME`).

Three targeted upgrades (PR 2a):

1. **Static instructions & cache prefix:**
   - Write `request.systemPrompt` to a scratch file inside the adapter's temp dir and pass
     `-c model_instructions_file="<path>"` (verify exact config key name against `codex 0.174.0`
     with `--strict-config`!).
   - Keep `sharedPrefix` strictly free of random temp paths so OpenAI prefix caching
     (`$0.10/M` cached vs `$2.00/M` input / `$5.00/M` 12h write = **20x–50x cheaper**) hits across
     calls and turns.
2. **Enforce a turn / command cap (fixes Cost Issue 2 in Codex):**
   - Today Codex has **no turn cap and no spend cap** (`docs/providers/codex.md:49`), and ran 56 turns
     on a 262-line diff in the patrol-split experiment.
   - Check if `codex exec` supports a native max-turns config key under `--strict-config`. If not,
     stream `stdout` JSONL lines in `CodexProvider.run` (counting `turn.completed` and
     `command_execution` events) and terminate cleanly with `terminalReason: "turns"` when
     `request.maxTurns` is exceeded (or emit a warning and cut off runaway tool loops).
3. **Native `multi_agent` subagents (opt-in behind experimental flag):**
   - Currently `DISABLED_FEATURES` (`src/providers/codex.ts:54`) passes `--disable multi_agent`.
   - When `request.subagents` is non-empty, omit `"multi_agent"` from `--disable`, pass
     `--enable multi_agent`, cap concurrency (`-c max_concurrent_threads_per_session=<maxSubagents>`),
     and inject subagent role guidance via developer instructions.
   - Big efficiency win: Codex CLI routes internal subagents with `{source}:{parent_thread_id}`
     `prompt_cache_key`, so subagents automatically read the parent's warmed prefix cache!
   - **Hardening gate:** verify inside the read-only sandbox that child agents inherit
     `--sandbox read-only`, `web_search="disabled"`, and `shell_environment_policy.inherit="none"`.

### 3.3 Google Gemini adapter (`src/providers/gemini.ts`, new — PR 2b)

Register `"gemini"` in `PROVIDER_NAMES` (`src/providers/index.ts`), gated locally behind
`WACHIMAN_EXP_LOCAL_GEMINI=1` (mirroring `WACHIMAN_EXP_LOCAL_CODEX=1` in ADR 0073).

Supports **two strictly separated modes** to respect Google's Terms of Service:

#### Mode A — Local CLI mode (`wachiman local`, official unmodified `gemini` binary)
- Invokes the user's installed official `gemini` CLI binary directly (`gemini --headless -p ...`).
- **Never** reads, copies, extracts, or proxies Google OAuth tokens from `~/.gemini` into custom HTTP
  clients (third-party OAuth token-shimming violates Google ToS).
- **Static system prompt:** write `request.systemPrompt` to a scratch file and pass
  `GEMINI_SYSTEM_MD=<path>` in the allowlisted child env.
- **Native subagents:** when `request.subagents` is provided, write isolated `.gemini/agents/<name>.md`
  files (YAML frontmatter restricting tools to read-only file/search tools) inside the empty scratch
  `workDir` (never inside the reviewed repo head!).
- **Hardening (to verify empirically against the installed `gemini` CLI version):**
  - Start in an empty scratch `workDir`; grant read access to `repoDir` + `addDirs` only.
  - Disable shell/write/web tools via CLI policy/flags; disable user extensions/MCP/memory auto-load;
    never load head `.gemini/` or `GEMINI.md` as instructions.
  - Enforce `timeoutMs` (`SIGKILL`) and JSON output parsing (`--output-format json`).
  - Add `test/gemini-isolation.test.ts` proving head `GEMINI.md` and `.gemini/` are never loaded as
    instructions and shell tools are blocked.

#### Mode B — Gemini API mode (`GEMINI_API_KEY` / Vertex AI, for CI and guaranteed ToS compliance)
- Zero CLI overhead, zero shell surface, 100% ToS-compliant for CI, automated pipelines, and teams.
- Uses standard `fetch` (zero new dependencies, per ADR 0002) against the Gemini GenerateContent API:
  - `systemInstruction` = `STATIC_REVIEW_SYSTEM_PROMPT`.
  - **Explicit `CachedContent`** created once per batch for `sharedPrefix` (rules + context-graph +
    diff, 5–10m TTL), reused across Lead Triage and all 0..3 Specialists at 75%–90% read discount.
  - Built-in ~150-line read-only tool loop executing `read`, `glob`, `grep` directly in Bun (confined
    strictly to `repoDir` and `addDirs` via `repoFileResolver` — no shell exists at all!).
  - Native `responseSchema` for structured `ReviewOutput`, exact token-level `maxTurns` and
    `maxBudgetUsd` enforcement on every turn!

---

## 4. Auth & ToS compliance matrix (hard boundaries)

| Provider | Local CLI (`wachiman local`) | GitHub Actions / Automated CI | Prohibited |
| --- | --- | --- | --- |
| **Claude** | Official signed-in `claude` binary (`--profile isolated`) | `ANTHROPIC_API_KEY` (orgs/teams) or personal `CLAUDE_CODE_OAUTH_TOKEN` via `claude setup-token` (ADR 0037, personal repos only) | Extracting `~/.claude` OAuth tokens to call API directly |
| **Codex** | Official signed-in `codex` binary (`WACHIMAN_EXP_LOCAL_CODEX=1`, ADR 0073) | `OPENAI_API_KEY` (`CODEX_API_KEY`) only | Exporting personal ChatGPT `auth.json` into CI secrets |
| **Gemini** | Official unmodified `gemini` binary (`WACHIMAN_EXP_LOCAL_GEMINI=1`) OR `GEMINI_API_KEY` | **`GEMINI_API_KEY` (AI Studio) or Vertex AI only** | Extracting/proxying `gemini-cli` or Google One AI Pro/Ultra OAuth tokens in third-party wrappers or CI |

---

## 5. Verification & test plan

1. **Contract tests (`src/providers/contract.test.ts`):** verify every adapter (`claude-code`, `codex`,
   `gemini`) honors `systemPrompt`, `sharedPrefix`, `taskSuffix`, `maxTurns`, `timeoutMs`,
   `leaksSecret`, and `TokenUsage` reporting against stub binaries / mock HTTP servers ($0).
2. **Isolation tests per adapter:**
   - Claude: `test/provider-isolation.test.ts` (including `--agents` subagent isolation).
   - Codex: verify `model_instructions_file`, `--strict-config`, `multi_agent` sandbox inheritance,
     and Linux runner parity (`ubuntu-latest`).
   - Gemini: verify CLI isolation (no head `GEMINI.md` auto-load, no shell) and API mode path-traversal
     denial via `repoFileResolver`.
3. **Local smoke run (1 small PR per provider):** verify end-to-end JSON output, token counts, cost
   estimation, and cache hit metrics on `claude`, `codex`, and `gemini`.

---

## 6. Questions for the Codex audit before coding

1. On `codex-cli 0.174.0` with `--strict-config`, what is the exact config key for custom system /
   developer instructions (`model_instructions_file`, `developer_instructions`, or another key), and
   does `codex exec` expose a native max-turns setting or must the adapter count JSONL events and stop
   the child process?
2. When `multi_agent` is enabled in `codex exec --sandbox read-only`, do spawned subagents strictly
   inherit `read-only` sandbox, `web_search="disabled"`, and `shell_environment_policy.inherit="none"`?
3. For Gemini local CLI (`gemini`), what exact CLI flags pin read-only tools and disable user
   extensions/MCP/auto-discovered `GEMINI.md` in the latest 2026 release, and should we build Mode B
   (Gemini API with explicit `CachedContent`) first or Mode A (local `gemini` CLI) first?
4. Should `ProviderAdapter` declare a `capabilities` object (`{ nativeSubagents: boolean;
   explicitCache: boolean; hardTurnCap: boolean; hardBudgetCap: boolean }`) so `engine.ts` chooses
   native subagents vs engine 2-phase cleanly without branching on `provider.name`?
