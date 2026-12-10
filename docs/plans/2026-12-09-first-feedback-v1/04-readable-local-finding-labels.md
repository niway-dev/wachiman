# 04 — Remove redundant severity word from local finding labels

Priority `P1` · Depends on `03` · Base `release/v1` · Branch `fix/readable-local-finding-labels`

## Problem

Local review sinks (`--format terminal`, `--format markdown`, and the embedded agent prompt) prefix every finding with three stacked qualifiers: priority, severity word, and topic — e.g. `Should · 🟠🐛 Fix · bug:` or `Could · 🟡🧪 Consider · tests:`. When a low-confidence `fix` finding becomes a `question`, the rendered header reads `Could · 🟠❓ Fix · question: ...`, where `Could` ("optional"), `Fix` ("must fix"), and `question` ("unsure") contradict each other in the same five words.

Verified on `1710ed51`:
- `src/sinks/common.ts:5-16,34-39` (`plainLabel`, `markdownLabel`):
  - `plainLabel` outputs ``${priorityLead(f)} · ${SEVERITY[f.severity].emoji}${TOPIC[f.topic].emoji} ${SEVERITY[f.severity].word} · ${TOPIC[f.topic].word}: ${neutralise(f.title)}${detail(f, statusOf(f))}``.
  - `markdownLabel` delegates to `label(f, statusOf(f))` from `src/engine.ts:560`.
- `src/sinks/terminal.ts:60`, `src/sinks/markdown.ts:61`, and `src/sinks/agent-prompt.ts:13` are the only consumers of `plainLabel` and `markdownLabel`.
- `src/engine.ts:543-568` (`oneLineLabel`, `label`, `legacyLabel`) and `src/precision.ts:37-55` (`parseLabel`) are used for GitHub comment parsing and tests (`src/engine.test.ts`, `src/review-labels.test.ts`); `githubReview` posts inline findings via `inlineFindingBody`, not `plainLabel`/`markdownLabel`.
- `src/sinks/verified.test.ts:12-28` (`fixture`, `withInconclusiveFix`): note that `fixture().findings[0]` carries `priority: "should"`, so any test building a low-confidence `fix` + `question` finding from `fixture()` must explicitly set `priority: "could"` (or delete `priority`) so `priorityLead(f)` renders `Could`.
- `package.json:33-41`: defines `test`, `check`, `lint`, and `fmt:check`.

## Scope

In scope:
- Omit `${SEVERITY[f.severity].word} · ` from `plainLabel` and `markdownLabel` in `src/sinks/common.ts`, keeping priority lead, severity emoji, topic emoji, topic word, neutralised title, and detail suffix (`confidence`, verification status).
- Remove the unused `label` import from `src/sinks/common.ts`.
- Update existing local-sink label assertions in `src/sinks/sinks.test.ts`, `src/sinks/verified.test.ts`, and `src/local.test.ts`, and add a test specifically asserting a low-confidence `fix` + `question` finding renders `Could · 🟠❓ question: <title> (confidence low, inconclusive)` (and Markdown bold equivalent) without `Fix · question`.

Out of scope:
- Changing `src/engine.ts` (`label`, `legacyLabel`, `inlineFindingBody`, `countLine`), `src/precision.ts` (`parseLabel`), or `src/pr-state.ts`.
- Changing JSON output (`wachiman.review-result/1` or `/2`, where `severity`, `topic`, `priority`, and `confidence` remain independent structured fields).
- Changing `priorityOf` or `enforceConfidenceRule` (handled in Issue 05).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/sinks/common.ts:5-16,34-39` | Remove unused `label` import from `"../engine"` (line 7); update `plainLabel` and `markdownLabel` (and their JSDoc examples) to omit `${SEVERITY[f.severity].word} · `. |
| Modify | `src/sinks/sinks.test.ts:78-82,121,188-190,305-308` | Update expected `agentPrompt`, `renderMarkdown`, and `renderTerminal` label strings to remove `Fix · `, `Consider · `, and `Info · ` (and on line 190 change `"apps/api/src/main/session/session-manager.ts  Could · 🟡🧪 Consider"` to `"apps/api/src/main/session/session-manager.ts  Could · 🟡🧪 tests"`). |
| Modify | `src/sinks/verified.test.ts:33-37,54,78,87-95,119` | Update existing expected `renderTerminal`, `renderMarkdown`, and `agentPrompt` label strings to remove `Fix · `, `Consider · `, and `Info · `; at the end of the file, add top-level test `"a low-confidence fix rewritten as a question does not print contradictory Could · Fix · question"` starting with `const r = fixture(); const [first] = r.findings; r.findings = [{ ...first, severity: "fix", topic: "question", confidence: "low", priority: "could", title: "Writes read stale rows", verification: { status: "inconclusive", reason: "depends on render timing", checked: [] }, origin: "unknown" }];`, asserting `renderTerminal(r, { agentPrompt: false })` and `agentPrompt(r)` contain `"Could · 🟠❓ question: Writes read stale rows (confidence low, inconclusive)"`, `renderMarkdown(r, {})` contains `"### Could · 🟠❓ **question: Writes read stale rows (confidence low, inconclusive)**"`, and none of the three contains `"Fix · question"`. |
| Modify | `src/local.test.ts:714,1450` | Update expected terminal output strings from `Should · 🟠🐛 Fix · bug: T (confidence high)` to `Should · 🟠🐛 bug: T (confidence high)` (line 1450 may shift slightly if stacked on Issue 03; match by regex/string). |

Contract:
- `src/sinks/common.ts:34-39`:
  ```ts
  /** `Should · 🟠🐛 bug: <title> (confidence high, supported)`: priority, severity/topic icons, topic, title and detail. */
  export const plainLabel = (f: Reported) =>
    `${priorityLead(f)} · ${SEVERITY[f.severity].emoji}${TOPIC[f.topic].emoji} ${TOPIC[f.topic].word}: ${neutralise(f.title)}${detail(f, statusOf(f))}`;

  /** `Should · 🟠🐛 **bug: <title> (confidence high, supported)**`: Markdown form of `plainLabel` for local reports. */
  export const markdownLabel = (f: Reported) =>
    `${priorityLead(f)} · ${SEVERITY[f.severity].emoji}${TOPIC[f.topic].emoji} **${TOPIC[f.topic].word}: ${neutralise(f.title)}${detail(f, statusOf(f))}**`;
  ```

Reuse: `priorityLead`, `SEVERITY`, `TOPIC`, `neutralise`, `detail` from `src/engine.ts` and `statusOf` in `src/sinks/common.ts:32`.

| Edge case | Expected behavior |
| --- | --- |
| Pre-existing finding (`origin: "pre-existing"`) | `priorityLead(f)` produces `Should · Pre-existing`, so label reads `Should · Pre-existing · 🟠🐛 bug: <title> (confidence high, supported)` |
| Low-confidence `fix` rewritten to `question` (`priority: "could"`, `verification.status: "inconclusive"`) | `plainLabel`: `Could · 🟠❓ question: <title> (confidence low, inconclusive)`; `markdownLabel`: `Could · 🟠❓ **question: <title> (confidence low, inconclusive)**` (never `Could · 🟠❓ Fix · question`) |
| `info` finding with no confidence and `unverified` status | `FYI · ⚪🏛️ adr: Edits an accepted decision record` (no trailing parentheses) |
| Finding with Markdown-breaking characters in `title` | `neutralise(f.title)` escapes them identically to before |
| GitHub comments and `precision.ts` `parseLabel` | Completely untouched; `src/engine.test.ts` and `src/review-labels.test.ts` pass without modification |

Decisions:
- Omit the severity word in local sinks while retaining the severity color emoji (`🔴`/`🟠`/`🟡`/`⚪`) and priority word (`Must`/`Should`/`Could`/`FYI`), and leave `engine.ts` `label()` intact so GitHub/precision parsers stay backward-compatible (listed for owner in `00-overview.md`; default: local sinks only).

## Acceptance criteria

- [ ] **AC1** (mechanical) `plainLabel` and `markdownLabel` in `src/sinks/common.ts` omit `${SEVERITY[f.severity].word} · ` and drop the unused `label` import — tests in `src/sinks/sinks.test.ts`, `src/sinks/verified.test.ts`, and `src/local.test.ts`
- [ ] **AC2** (mechanical) A low-confidence `fix` + `question` finding with `priority: "could"` and `verification.status: "inconclusive"` renders `Could · 🟠❓ question: Writes read stale rows (confidence low, inconclusive)` in terminal/agent-prompt and `### Could · 🟠❓ **question: Writes read stale rows (confidence low, inconclusive)**` in Markdown, and never contains `Fix · question` — test `"a low-confidence fix rewritten as a question does not print contradictory Could · Fix · question"` in `src/sinks/verified.test.ts`
- [ ] **AC3** (mechanical) `src/engine.ts` `label()`, `src/precision.ts` `parseLabel()`, `src/engine.test.ts`, and `src/review-labels.test.ts` pass unmodified — verified by running `bun test src/engine.test.ts src/review-labels.test.ts src/precision.test.ts`

## Verification

```sh
scripts/ci-install.sh
bun test src/sinks/sinks.test.ts src/sinks/verified.test.ts src/local.test.ts src/engine.test.ts src/review-labels.test.ts src/precision.test.ts
bun test
bun run check && bun run lint && bun run fmt:check && bun scripts/test-shard.ts --check 4
```

Before the fix, the new low-confidence `fix` + `question` test in `src/sinks/verified.test.ts` fails because `plainLabel` outputs `Could · 🟠❓ Fix · question: Writes read stale rows (confidence low, inconclusive)` instead of `Could · 🟠❓ question: Writes read stale rows (confidence low, inconclusive)`; after it, every command exits `0`.

## Stop and escalate if

- Any test outside `src/sinks/sinks.test.ts`, `src/sinks/verified.test.ts`, and `src/local.test.ts` fails on the updated `plainLabel`/`markdownLabel` string format.
- `src/sinks/common.ts` is imported by any GitHub comment formatter or `precision.ts` parser.
