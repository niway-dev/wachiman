# Ola 2 — New capabilities: local execution (`--exec`), dependency inspection, and `invariant` memory

Three independent, opt-in capabilities targeting the 33+ of 108 catalogued misses that no prompt or static graph alone can close (needs execution: 11; outside library/protocol rule: 11; repo-specific invariants).

All execution and external-read capabilities are strictly **local-only and opt-in**, preserving `SECURITY.md` and the [consent rule](../../features/local-review.md#decisions)'s trust boundaries (never in GitHub Actions).

---

## 7A — Bounded local execution (`wachiman local --exec`)

- **Consent & isolation (the [consent rule](../../features/local-review.md#decisions) + the [review loop](../../features/review-loop.md) feature doc):**
  - Strictly `wachiman local --exec` (rejected in CI). Defaults to developer-authored commits (`git user.email`) unless `--trust-head` is passed.
  - Runs in an isolated temporary worktree/copy with scrubbed environment (`env -i`, `GOPROXY=off`, `GOTOOLCHAIN=local`, `CGO_ENABLED=0`, `npm_config_offline=true`, `BUN_INSTALL_OFFLINE=1`, zero API keys or GitHub tokens; `unshare -rn` when available on Linux).
- **Bounded tool surface:** never grant unrestricted `Bash`. Allow only scoped test/eval commands (`bun test`, `bun -e`, `go test -run`, `node -e`, `vitest`, `pytest`), 30 s per command, max 5 invocations per call.
- **Target caller:** a dedicated `repro` K9 unit or Lead Detective specialists when the diff touches parsers, regexes, validation, or state machines (e.g., reproducing delimiter/grammar bugs like `9309-i03` with a concrete counterexample).

---

## 7B — Read-only access to installed dependencies & opt-in specs

### Phase 1 — Installed local packages (`WACHIMAN_READ_DEPS=1`, zero network)
- Reuse `SyntaxIndex.importsByFile` (from `#396`) to identify up to 8 external packages imported by the diff.
- Resolve their read-only paths on disk (`<repoDir>/node_modules/<pkg>` for TS/JS; `$GOMODCACHE/<module>@<version>` from `go.mod` for Go) and pass only those exact directories via `ProviderRequest.addDirs`.
- Enables verifying upstream library behavior (e.g., Lexical transform loops in `9309-i01`) with zero network access and zero code execution.

### Phase 2 — Opt-in spec/code lookup (`wachiman local --allow-web-fetch`)
- Local-only explicit flag granting read-only `WebFetch` (capped at 3 fetches per call) for external CLIs or specifications absent from `node_modules`/`GOMODCACHE` (e.g., CommonMark or an external CLI's pinned version), with a clear banner warning when active.

---

## 7C — Repository memory `kind: "invariant"` mined from bugfix commits

- Extend `MemoryKind` in `src/memory/entries.ts` from `"convention" | "exception"` to `"convention" | "exception" | "invariant"`.
- Unlike `exception` (which mutes noise), `invariant` entries state positive correctness requirements tied to a `scope`, `holds while` file, and historical fix commit `evidence`.
- Inject matching `invariant` entries into both `patrol` and K9 prompts under `## Repository invariants (violations are bugs, severity "fix" or higher)`.
- Add `wachiman memory seed --invariants --at <commit>`:
  - Mines `git log <at> --no-merges --grep='^fix\|revert\|bug\|race\|leak\|crash' -n 80` strictly **before** `<at>` (leak-free for benchmarks).
  - Filters to focused commits (1–5 files, ≤ 120 changed lines) and rejects vague rules that do not name a concrete symbol or pattern present in the `<at>` tree.

---

## Recommended order inside Ola 2

1. **7B Phase 1** (local installed deps, read-only, zero network)
2. **7C** (`invariant` memory mined from `git log`, works in both local and CI)
3. **7A** (`wachiman local --exec` sandboxed reproduction)
4. **7B Phase 2** (`--allow-web-fetch` only if external CLI/spec misses remain significant)
