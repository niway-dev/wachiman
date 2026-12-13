# Bring Your Own Prompt (BYOP): `wachiman init`, CLI discoverability, and onboarding

- **Status:** ready for `cs-cook` (2026-12-13).
- **Release framing:** **v2 Public Beta (`v2.0.0-beta.5+`, Apache-2.0)** — keep `v1.27.0` as `Latest` until early adopters validate v2 + BYOP in the field and the Patrol v2 A/B (`niway-dev/wachiman-benchmarks#87`) completes.
- **Predecessor:** [Own review prompt design](2026-12-03-own-review-prompt-design.md), [own-prompt feature doc](../features/own-prompt.md), Hunk Ledger fix landed in `niway-dev/wachiman#476`, and public 21-PR BYOP report merged in `niway-dev/wachiman-benchmarks#88`.
- **Execution model:** `cs-cook` — **one Sonnet high thread per layer** in a clean git worktree (`wachiman/.claude/worktrees/`), sequential PRs, no parallel subagents inside a layer.

## Summary (one minute)

Wachiman v2 already executes a repository's own review prompt via `--prompt <file> [--prompt-runs instead|beside]` in `wachiman local` and via `prompt:` in `.wachiman.yml` for both local and GitHub Actions runs. On 21 frozen OSS PRs (`claude-sonnet-5-5`, dual blind judge), wrapping an external 22-line prompt inside Wachiman v2 (`--prompt-runs instead`, with `#476`) more than doubled real defects caught compared to running the same prompt standalone (`14 -> 32` Sonnet / `14 -> 31` GPT, `$0.08 -> $0.33/PR`).

Today, however, **onboarding hides BYOP**: `wachiman init` never asks whether the user already has a review prompt, never writes a `prompt:` block into `.wachiman.yml`, and neither `wachiman --help` nor `README.md` gives a 60-second "test your prompt vs your prompt + Wachiman" entry point.

This spec closes that gap with **only two clear user paths** so developers never have to benchmark modes against themselves:
1. **Use my prompt instead of Patrol** (`runs: instead`, 1 pass, `~$0.33/PR`) — Wachiman's engine runs your prompt.
2. **Add my prompt alongside Patrol** (`runs: beside`, 2 parallel passes, `~$0.47/PR`) — Patrol + your prompt as a partner reviewer.

## Layers

| # | What it builds | Criteria | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | `wachiman init` BYOP flags, interactive prompt (2 simple choices), `.wachiman.yml` writer (`settings.ts`), and JSON report (`wachiman.init/1`) | AC1, AC2, AC3, AC4, AC5, AC6, AC7 | 🟡 Medium | — (`#476` merged on `main`) |
| 2 | CLI `--help` discoverability, `README.md` 60-second BYOP quickstart ("your prompt vs your prompt + Wachiman"), and reference doc alignment | AC8, AC9, AC10 | 🟢 Low | Layer 1 |

---

## Layer 1 — `wachiman init` BYOP onboarding & `.wachiman.yml` writer

### Goal
Let a developer configure a custom review prompt during `wachiman init` (both interactively and via non-interactive flags) without hand-editing `.wachiman.yml`, while preserving all existing `.wachiman.yml` lines and parser guarantees.

### Exact UX & CLI contract
- **New flags in `src/init/args.ts` and `src/init/options.ts`:**
  - `--prompt <path>` (optional, repo-relative POSIX path, e.g. `.github/review-prompt.md` or `docs/review-task.md`). Must be rejected if absolute, escapes repo root (`..`), or empty.
  - `--prompt-runs <instead|beside>` (optional; valid values strictly `instead` or `beside`; defaults to `beside` when `--prompt` is given without `--prompt-runs`, matching `src/own-prompt.ts` and `docs/features/own-prompt.md`; passing `--prompt-runs` without `--prompt` is a usage error).
- **Interactive wizard (`src/init/prompt.ts`):**
  - Ask one short optional question after project kind (skipped under `--yes`, `--json`, or non-interactive stdin unless flags are supplied):
    - *"Do you already have a review prompt file in this repository?"* (default: **No, use Wachiman's built-in review**).
  - If **Yes**:
    1. Ask for the repo-relative path (placeholder `.github/review-prompt.md`), validating path shape and warning (not blocking, or offering to create a starter stub? **Decision: do NOT invent prompt prose automatically; warn clearly if the file does not exist yet on disk so the user commits it before Actions runs**).
    2. Ask one 2-option choice — **never expose more than 2 BYOP paths**:
       - `instead` — *"Use my prompt instead of Wachiman's built-in task (1 pass, ~$0.33/PR)"*
       - `beside` — *"Add my prompt alongside Wachiman's review (2 passes, ~$0.47/PR)"*
- **`.wachiman.yml` writing (`src/init/settings.ts`):**
  - When no `prompt` option was chosen: `settingsContent(kind)` stays **commented-out template** (include a concise commented `prompt:` hint block matching `docs/configuration.md` so users discover it when reading `.wachiman.yml`, without changing parsed behavior).
  - When `prompt` option IS chosen:
    - For a new `.wachiman.yml`, emit the uncommented `prompt:` block (`file:` and `runs:`).
    - For an existing `.wachiman.yml`, add/replace the top-level `prompt:` block using plain string handling AND verify the resulting file parses cleanly through `parseRepoSettings` in `src/repo-settings.ts` with exact `prompt.file` and `prompt.runs` values (refusing safely if hand-edited syntax cannot be updated without corruption, matching `withKind`'s contract!).
  - Respect `--dry-run` (preview only, write nothing) and `--json` (`wachiman.init/1` report includes `settings` action cleanly).

### Files to inspect & touch
- `src/init/args.ts`
- `src/init/options.ts` + `src/init/options.test.ts`
- `src/init/prompt.ts`
- `src/init/settings.ts`
- `src/init/run.ts` + `src/init/run.test.ts` + `src/init/run-fancy.test.ts`
- `src/init/json.ts` + `src/init/json.test.ts`

### Acceptance criteria (Layer 1)
- [ ] **AC1** `wachiman init --mode local --project-kind single --prompt .github/review-prompt.md --prompt-runs instead --yes` writes `.wachiman.yml` containing `prompt:\n  file: .github/review-prompt.md\n  runs: instead` that round-trips through `parseRepoSettings`.
- [ ] **AC2** Passing `--prompt` without `--prompt-runs` defaults to `runs: beside`. Passing `--prompt-runs` without `--prompt`, an invalid `--prompt-runs` value, or an absolute/`..`-escaping `--prompt` path fails with a clear usage error (exit 2) before touching disk.
- [ ] **AC3** Running `wachiman init` WITHOUT `--prompt` (non-interactive `--yes` or interactive "No") leaves parsed repo settings identical (`prompt` unset; off-state invariant preserved).
- [ ] **AC4** Running `wachiman init --prompt ...` on an existing `.wachiman.yml` preserves custom `model`, `effort`, `paths`, and comments, updating only `kind`/`prompt` and verifying the output with `parseRepoSettings`.
- [ ] **AC5** Interactive wizard offers strictly two BYOP roles (`instead` and `beside`) with plain-English descriptions, and warns (without crashing) if the named file does not exist yet in the working tree.
- [ ] **AC6** `--dry-run` with `--prompt` prints the planned `.wachiman.yml` change and writes nothing; `--json` outputs valid `wachiman.init/1` JSON with no prompt hangs.
- [ ] **AC7** All existing and new unit tests pass (`bun test src/init/`), plus `bun run check`, `bun run fmt:check`, `bun run lint`, and `bun scripts/test-shard.ts --check 4`.

---

## Layer 2 — CLI `--help`, `README.md` quickstart & docs polish

### Goal
Make BYOP immediately discoverable in `wachiman local --help`, `wachiman init --help`, `README.md`, and `docs/local-review.md` / `docs/features/own-prompt.md`, with a copy-pasteable 60-second comparison ("your prompt alone vs your prompt + Wachiman") and crystal-clear distinction between the 2 BYOP modes (`instead` vs `beside`).

### Files to inspect & touch
- `src/local.ts` (verify `--prompt` / `--prompt-runs` help examples are concise and clear)
- `src/init/args.ts` (help text for `--prompt` / `--prompt-runs`)
- `README.md` (add a compact "Bring your own prompt" section showing the 2 modes + local 60-second test command + honest link to the public benchmark report once merged)
- `docs/local-review.md` & `docs/configuration.md` & `docs/features/own-prompt.md` (align `init` documentation and keep the 2-mode framing consistent; zero copy-paste of reference pages)

### Acceptance criteria (Layer 2)
- [ ] **AC8** `wachiman local --help` and `wachiman init --help` document `--prompt <file>` and `--prompt-runs instead|beside` clearly.
- [ ] **AC9** `README.md` includes a concise "Bring your own prompt" section with (a) the 2 simple paths (`instead` vs `beside`), (b) a copyable `wachiman local --prompt ./my-prompt.md --prompt-runs instead` example, and (c) clear note that Actions reads the prompt from the base commit.
- [ ] **AC10** `bun test`, `bun run check`, `bun run fmt:check`, `bun run lint`, and `bun src/cli.ts pr-template check` pass cleanly.

---

## Hard boundaries
- **Never** mention any private repository, private path, or unreleased internal benchmark draft.
- **Never** auto-generate a user's review prompt content behind their back, and never change default review behavior when `prompt` is unset.
- **Never** merge PRs; open clean PRs and hand off to `cs-babysit`.

## Ready-to-paste `cs-cook` starter brief (Layer 1 — Sonnet high)
> Execute Layer 1 of `docs/specs/2026-12-13-byop-cli-init-and-onboarding.md` using `cs-cook` on Sonnet high in a clean worktree branched from `origin/main` (after `niway-dev/wachiman#476` is merged, or stacked on it if still open). Implement `--prompt` and `--prompt-runs` in `wachiman init` (args, options, interactive 2-choice wizard, `.wachiman.yml` writer with `parseRepoSettings` round-trip guard, `--dry-run`, `--json`), write failing tests first (AC1–AC7), run full validation (`bun test src/init/`, `bun run check`, `bun run fmt:check`, `bun run lint`, `bun scripts/test-shard.ts --check 4`), run `cs-review-loop`, and open the PR. Do not merge.
