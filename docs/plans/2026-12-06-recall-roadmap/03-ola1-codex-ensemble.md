# Ola 1 — Codex reporting fix and Sonnet + Codex ensemble in `detective`

**Branch 1 (bugfix):** `fix/codex-findings-and-errors`  
**Branch 2 (ensemble, opt-in local only):** `feat/detective-multi-provider` (`WACHIMAN_K9_PROVIDERS`)  
**Files:** `src/providers/codex.ts`, `src/providers/codex.test.ts`, `src/engine.ts`, `src/review-core.fake.test.ts`

---

## 1. Observed Codex behavior (`gpt-6.1-sol` on `fresh4`)

1. **Contract under-reporting:** on PR `9298`, Codex completed 56 turns ($0.57), traced the exact `catalogCacheMu` mutex wait defect into a closed `contracts` entry (*"The mutex wait cannot be canceled by the request"*), and returned `findings: []`.
2. **Missing error classification:** `CodexProvider.run()` sets `isError: true, terminalReason: "error"` without populating `errorText` or `providerError` (`classifyProviderError`), preventing callers from distinguishing quota/rate-limit failures from crashes.

---

## 2. Immediate Codex fixes (`fix/codex-findings-and-errors`)

1. **`locatePrompt` in `src/providers/codex.ts`:** when the prompt asks for `contracts`, append a concise reporting rule instructing Codex never to leave an established unhandled failure, race, unbounded/uncancellable wait, or lost state solely inside `contracts` without also emitting a finding in `findings`.
2. **`CodexProvider.run()` in `src/providers/codex.ts`:** when `isError && !timedOut`, populate `errorText` from `failure ?? stderrTail` and `providerError: classifyProviderError(errorText)` (matching `ClaudeCodeProvider`).

---

## 3. Multi-family ensemble inside `detective` (local opt-in)

Instead of running a full review twice, split `detective`'s existing per-batch calls across two model families at roughly the same call count:

- **`patrol` + `K9:between` (+ `K9:settle`):** primary provider (Claude Sonnet 5.5 — shares the cached Context Graph prefix).
- **`K9:outside` (and/or `K9:twice`):** secondary provider (`codex:gpt-6.1-sol`) via `WACHIMAN_K9_PROVIDERS="outside=codex:gpt-6.1-sol"`. Because K9 prompts force `contracts: []`, Codex cannot bury a defect in a contract.

### Engine mechanics (`src/engine.ts`)
- Extend `CoreDeps` with optional `k9Providers?: ReadonlyMap<string, { provider: ProviderAdapter; limits: CallLimits }>` (rejected with `UsageError` outside `wachiman local` to preserve the single-vendor CI trust model in `SECURITY.md`).
- Apply a 300 s timeout cap to Codex K9 calls (since `codex exec` has no `--max-turns`).
- **Automatic fallback:** if a secondary-provider K9 fails (`rate_limit`, `billing`/quota, or error), log the fallback and rerun that single K9 unit on the primary provider so quota limits never degrade `detective` below its Sonnet baseline.
- `callSource()` automatically stamps `{ call: "k9:<id>", provider, model }` into `sources` ([finding sources](../../features/finding-sources.md)).

### Evaluation gate
- Adds ≥ 1 important defect on `fresh4` that Sonnet-only `detective` misses across 2 runs, with ≤ 1 extra false positive and controlled Codex quota usage.
