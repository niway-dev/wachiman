# Plan: Combine State and Pinned Dependency Source in the Second Look

Status: **working** (draft PR 3 of 4 from the 2026-12-26 severe-recall track).

## Problem

Roughly a quarter of missed severe bugs in Validation Bench require knowing the real behavior of a dependency or external contract outside the repository (`outside_repository` / `external_contract`). Reading only repository files cannot prove these defects.

Lab results documented in [LESSONS.md](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-12-23-validation-bench/LESSONS.md#give-the-agent-the-source-of-the-libraries) established three constraints:

1. **Unpacking pinned dependency source (without installing or executing anything) works with Opus:** it raised external-contract bugs found from 4 to 7 of 13 across two runs.
2. **Timing matters:** supplying dependency source from the very first turn steals attention from repository code; it works best as a **second question** when the change adds, updates, or starts calling a dependency.
3. **Model capability and ecosystem gaps:** the library second look failed on Sonnet 5.5 (1 of 7 known library bugs), and the prototype fetcher only covers npm, PyPI, and crates.io — not Go modules, Swift packages, Maven, or C/C++. Some external-service bugs (`vb-225`, `vb-1041`) also cannot be proved from library source alone and would require changelogs/service documentation.

## Goal

Design and build an opt-in experimental switch (default OFF) for a combined second look in the engine that:

1. Always asks the state/concurrency follow-up question when the second look triggers.
2. Detects when the change adds, bumps, or introduces calls to an external dependency, and only then makes read-only pinned dependency source available to the second look (never installed, never executed, strictly redacted/sandboxed).
3. Extends source resolution beyond npm/PyPI/crates.io to Go modules and Swift packages where feasible, and documents the clear boundary for live-service behavior that source reading alone cannot verify.

## Expected Integration Points

- `src/config.ts` — experimental switch (default OFF) and security/size boundaries.
- `src/dependency-source.ts` (new) — read-only dependency detection from lockfiles/manifests and safe source lookup (local installed packages or pinned tarball extraction without running install scripts).
- `src/prompt-v2.ts` & `src/engine.ts` — wire the combined second-look prompt (state + conditional dependency verification) behind the switch.
- `docs/features/patrol.md` & `SECURITY.md` — document trust boundaries (no package execution, no leaking reviewed private code into external searches).

## Verification Plan

- Security and unit tests: zero code execution during extraction, symlink/path-traversal protection, no private diff text sent to external endpoints, byte/file caps enforced, default review unchanged when OFF.
- Validation Bench trial on Opus 5.5 (`work` first, declared under `PROTOCOL.md`) comparing combined state+dependency second look against state-only second look.
