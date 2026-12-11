# Recall Roadmap (Ola 0 – Ola 2): closing the bug-finding gap

- **Status:** draft plan (paired with draft PR #340; do not merge until measured)
- **Baseline reference (`fresh4`, 4 agent-orchestrator PRs, 8 important defects, blind Sonnet judge):**
  - `patrol`: **2 of 8** (+1 partial), ~$0.37/PR
  - `detective`: **5 of 8** (+1 partial), ~$1.45/PR
  - Pullfrog (Opus 5.5): **2 of 8** (+2 partial), ~$1.56/PR
  - `split patrol` (2026-12-05, rejected): **3 of 8** (+2 partial), ~$0.48/PR
- **Naming:** police names only (`patrol`, `detective`, `K9 unit`, `squad`, `judge`).
- **Rule:** every new capability is opt-in and off by default (the opt-in rule), zero new dependencies (ADR 0002), and every paid run is sequential, blind-judged, and counted from the TSV.

---

## Documents in this plan

| File | Wave | What it specifies |
| --- | --- | --- |
| [`01-ola0-context-graph-and-k9.md`](01-ola0-context-graph-and-k9.md) | **Ola 0 ($0 fixes)** | Fix `gopls` cached toolchain + Go stdlib filtering + external LSP handling; fix symbol ranking, diff-body deduplication, `stateWriters` and `siblingCallers`; stop silently dropping K9 out-of-batch findings and prioritize `k9:*` on severity ties in `dedupeFindings` |
| [`02-ola1-settle-coverage-and-lead.md`](02-ola1-settle-coverage-and-lead.md) | **Ola 1 (recall levers)** | `settle` K9 unit + mandatory `checked_sites` coverage schema; Lead Detective (`squad`) with a two-layer clean-PR escalation gate |
| [`03-ola1-codex-ensemble.md`](03-ola1-codex-ensemble.md) | **Ola 1 (multi-family)** | Fix Codex contract under-reporting and error classification; multi-family Sonnet + Codex ensemble inside `detective` with automatic fallback |
| [`04-ola2-exec-deps-and-invariants.md`](04-ola2-exec-deps-and-invariants.md) | **Ola 2 (new capabilities)** | Bounded local execution (`wachiman local --exec`), read-only access to installed dependencies (`node_modules` / `GOMODCACHE`), and `kind: invariant` repository memory mined from bugfix commits |

---

## How to run and call each step

### Step 0 — Prepare worktrees (never build on `main`)

```bash
git fetch origin
git worktree add -b <branch> .claude/worktrees/<name> origin/main
```

### Step 1 — Ola 0 offline gate ($0, mandatory before any paid benchmark)

Run unit tests and preview the Context Graph on every target PR without calling a model:

```bash
bun test

bun scripts/context-graph-preview.ts \
  --repo <clone-dir> \
  --base <base-sha> \
  --head <head-sha> \
  --lsp auto \
  --bytes 24576
```

Verify directly in the printed `<context-graph>` text (not just summary counts):
1. `gopls` reports `0 errors` and resolves local ambiguous names (using any cached Go toolchain in `GOMODCACHE` with `GOPROXY=off`).
2. Go stdlib members (`Stdin`, `Dir`, `Env`, `Run`, `String`, etc.) do not appear in `ambiguous:`.
3. Production functions/methods (never test helpers, constants, or 1-line interface methods) hold the top symbol slots, with round-robin fairness across changed production files.
4. Wholesale added functions are marked `(in diff)` instead of duplicating their bodies; shared callees print their body once.
5. `siblingCallers` shows pre-call guards on destructive/completion callees (`Delete*`, `Complete*`, `Clear*`, etc.) and `stateWriters` surfaces external writers of condition fields.

### Step 2 — Run the Context Graph benchmark (paid, serial, blind-scored)

Always pass `--result-version 2` (so output JSON keeps per-finding `sources` attribution) and `WACHIMAN_DUMP_PROMPTS` (so every sent prompt and `<context-graph>` is inspectable):

```bash
# 2a. Fresh patrol baseline on current engine (graph off)
WACHIMAN_CONTEXT_GRAPH=0 \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode patrol --format json --result-version 2 --output <out>/patrol.json

# 2b. Patrol + fixed Context Graph (context graph gate: continue if >= 4 of 8 at <= 1.5x patrol cost)
WACHIMAN_CONTEXT_GRAPH=1 \
WACHIMAN_CONTEXT_LSP=auto \
WACHIMAN_DUMP_PROMPTS=<out>/prompts \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode patrol --format json --result-version 2 --output <out>/patrol-graph.json
```

### Step 3 — Call Ola 1 experiments (each behind its own switch)

```bash
# 3a. Detective + Context Graph + settle K9 unit
WACHIMAN_CONTEXT_GRAPH=1 \
WACHIMAN_LENSES=all+settle \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode detective --format json --result-version 2 --output <out>/detective-settle.json

# 3b. Detective + mandatory K9 checked_sites coverage rows
WACHIMAN_CONTEXT_GRAPH=1 \
WACHIMAN_K9_COVERAGE=1 \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode detective --format json --result-version 2 --output <out>/detective-cov.json

# 3c. Patrol + Lead Detective (squad, two-layer clean-PR gate)
WACHIMAN_CONTEXT_GRAPH=1 \
WACHIMAN_EXP_LEAD=1 \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode patrol --format json --result-version 2 --output <out>/lead-squad.json

# 3d. Detective multi-family ensemble (Claude Sonnet + local Codex on selected K9 unit)
WACHIMAN_CONTEXT_GRAPH=1 \
WACHIMAN_EXP_LOCAL_CODEX=1 \
WACHIMAN_K9_PROVIDERS="outside=codex:gpt-6.1-sol" \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode detective --format json --result-version 2 --output <out>/detective-ensemble.json
```

### Step 4 — Call Ola 2 experiments (local-only opt-in capabilities)

```bash
# 4a. Read-only access to installed external dependencies (no network)
WACHIMAN_READ_DEPS=1 \
  wachiman local --repo-dir <wt> --base <base-sha> \
  --mode detective --format json --result-version 2 --output <out>/detective-deps.json

# 4b. Bounded local execution for repro/parser/state verification (developer-authored commits only)
wachiman local --repo-dir <wt> --base <base-sha> \
  --mode detective --exec --format json --result-version 2 --output <out>/detective-exec.json

# 4c. Seed invariant memory from historical bugfix commits strictly before <base-sha>
wachiman memory seed --invariants --at <base-sha> --repo-dir <clone-dir>
```

---

## Decision gates

| Gate | Requirement to keep / promote | Action if not met |
| --- | --- | --- |
| **Ola 0 offline** | `gopls` 0 errors; decisive symbols present in `<context-graph>`; `bun test` green | Fix before spending tokens |
| **Context Graph** | `patrol + graph` ≥ 4 of 8 at ≤ 1.5× `patrol` cost | Record in research note; keep off by default |
| **`settle` K9 unit** | Catches ≥ 1 defect on `9194` **and** ≥ 1 unseen defect on a held-out set, ≤ 1 false/PR | Keep experimental or drop |
| **Lead Detective (`squad`)** | ≤ 20% escalation on 10 clean PRs (0 false alarms) **and** ≥ 5 of 8 on `fresh4` / ≥ 4 of 13 on `t3code` | Tune gate or drop |
| **Sonnet + Codex ensemble** | Adds ≥ 1 important defect over Sonnet-only `detective` across 2 runs, ≤ 1 extra false | Keep opt-in only |
| **Ola 2 (`--exec`, deps, `invariant`)** | Measured held-out recall gain with 0 security-policy regressions | Keep local opt-in only |
