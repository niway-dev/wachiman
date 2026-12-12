# 05 — Step high confidence down one level on explicit verifier inconclusive verdicts

Priority `P1` · Depends on `04` · Base `release/v1` · Branch `fix/inconclusive-one-step-confidence`

## Problem

When Patrol emits a `high`-confidence `fix` (or `blocker`) bug finding and the verifier honestly returns `verdict: "inconclusive"` — common for runtime/concurrency issues such as React `useDeferredValue` stale reads where static code inspection can neither prove nor disprove the race — `applyVerdicts` slams `confidence` two levels straight to `"low"`. That triggers `enforceConfidenceRule` (`topic: "bug"` → `"question"`) and `priorityOf` (`priority: "should"` → `"could"`, `rank: 40`), dropping the most important bug in the review below a `high`-confidence `consider` nit (`Should`, `rank: 70`).

Verified on `1710ed51`:
- `src/verify.ts:404-405` (`applyVerdicts` JSDoc): states `inconclusive` keeps findings at `low` confidence.
- `src/verify.ts:433-473` (`applyVerdicts` → `settle`): sets `const confidence: Confidence | undefined = outcome === "degraded" ? "low" : f.confidence;` (line 463) for every degraded outcome.
- `src/verify.ts:510-513`: explicit `verdict: "inconclusive"` calls `settle("inconclusive", reason, "degraded", { checked })`, identical to malformed/rejected `supported`/`refuted` verdicts (`downgrade` at lines 493-494) and unanswered verdicts without a stop (`unanswered` at lines 474-475).
- `src/verify.ts:167-177` (`sectionOf`): already moves demanding (`blocker`/`fix`) findings with `verification.status === "inconclusive"` and `!unreached` into the `Inconclusive` section regardless of confidence.
- `src/engine.ts:1083-1092,5047` (`enforceConfidenceRule`): rewrites `blocker`/`fix` findings to `topic: "question"` only when `confidence === "low"`.
- `src/priority.ts:70-89` (`priorityOf`): caps `blocker`/`fix` at `Could` (`rank: 40`) only when `confidence === "low"`; at `confidence: "medium"`, `blocker` stays `Must` (`90`) and `fix` stays `Should` (`70`).
- `src/verify.test.ts:133-147` and `src/verify.fake.test.ts:512-532`: assert the current `high` → `low` jump on explicit `verdict: "inconclusive"`.
- `package.json:33-41`: defines `test`, `check`, `lint`, and `fmt:check`.

## Scope

In scope:
- Add exported pure helper `stepDownConfidence(confidence: Confidence | undefined): Confidence` in `src/verify.ts` (`"high"` → `"medium"`, otherwise `"low"`).
- In `applyVerdicts` (`src/verify.ts:404-405,433-475,510-513`), use `stepDownConfidence(f.confidence)` when the verifier returns an explicit `verdict: "inconclusive"`, keep `"low"` for malformed/rejected verdicts (`downgrade`) and unanswered verdicts without a stop (`unanswered`), and update the JSDoc at lines 404–405.
- Update `src/verify.test.ts:133-147` and `src/verify.fake.test.ts:512-532`, and add unit/pipeline tests covering `high` → `medium`, `medium` → `low`, `low` → `low`, `undefined` → `low`, malformed verdicts still → `low`, and `applyVerdicts` + `enforceConfidenceRule` preserving `topic: "bug"` and `priority: "should"` for a `high`-confidence `fix` + `bug`.
- Record the step-down as one bullet in `## Decisions` of `docs/features/verify.md` (reason, *Rejected:*, *Reopen when:*; set `lastVerified` and keep the file at most 120 lines) and correct the sentence there that keeps every `inconclusive` finding at `low` confidence. No ADR is created or amended. `release/v1` has no `docs/features/` yet, so the layer PR creates `verify.md` with the four required sections and only this bullet; the later merge of `release/v1` into `main` keeps `main`'s version of the file and adds the bullet.

Out of scope:
- Changing `sectionOf` (`src/verify.ts:167-177`): demanding inconclusive findings stay grouped under `Inconclusive`.
- Changing `priorityOf` (`src/priority.ts`) or `enforceConfidenceRule` (`src/engine.ts:1083-1092`).
- Changing the verifier prompt or JSON schema (`VERDICTS` stays `["supported", "refuted", "inconclusive"]`).
- Changing malformed/rejected `supported`/`refuted` or unanswered-without-stop degradation (they stay `"low"`).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/verify.ts:404-405,433-475,510-513` | Export `stepDownConfidence(confidence: Confidence \| undefined): Confidence`; update lines 404–405 JSDoc to state explicit `inconclusive` steps `high` confidence down one level to `medium` (and `medium`/`low`/absent to `low`) while unverified/rejected evidence lands at `low`; add optional `confidence?: Confidence` to `settle`'s `extra` parameter (defaulting to `outcome === "degraded" ? "low" : f.confidence`); at line 511 (`known === "inconclusive"`), pass `confidence: stepDownConfidence(f.confidence)`. |
| Modify | `src/verify.test.ts:5-21,133-162` | Import `enforceConfidenceRule` from `./engine` (line 5) and `stepDownConfidence` from `./verify` (lines 7–21). Rename test at line 133 to `"a finding whose confidence the verifier degrades is prioritised at its final confidence"` and update the `c1` (`verdict: "inconclusive"` on `high`-confidence `blocker`) expectation to `["medium", "blocker", "must", 90, "Important"]` while `c2` (malformed `supported`) stays `["low", "fix", "could", 40, "Important"]`. Immediately after line 162, add `describe("stepDownConfidence and explicit inconclusive verdicts", ...)` (reusing `const snapshots: Snapshots = { headDir: "/head", head: lines({ "a.ts": 10 }) }; const ok = { reason: "r", checked: [head("a.ts", 1)] };`) testing `stepDownConfidence` on `"high"` (`"medium"`), `"medium"` (`"low"`), `"low"` (`"low"`), `undefined` (`"low"`), and `applyVerdicts` followed by `enforceConfidenceRule` on a `high`-confidence `fix` + `bug` (`confidence: "medium"`, `topic: "bug"`, `priority: "should"`, `rank: 70`) vs. a `medium`-confidence `fix` + `bug` (`confidence: "low"`, `topic: "question"`, `priority: "could"`, `rank: 40`). |
| Modify | `src/verify.fake.test.ts:512-532` | Pass `confidence: "medium"` on line 515 (`finding({ line: 2, title: "b is wrong", confidence: "medium" })`) so that test continues testing `medium` → `low` → `question` collapse; immediately after line 532, add test `"a high-confidence fix left inconclusive steps to medium and keeps its bug topic"` with the same two findings on line 2 (`finding({ line: 2, title: "b is wrong" })` at default `high` confidence, plus `finding({ line: 2, title: "is b meant?", topic: "question", severity: "consider" })`), verdicts `[{ id: "c1", verdict: "inconclusive", reason: "cannot tell", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] }, { id: "c2", verdict: "supported", reason: "yes", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] }]`, asserting `expect(result.findings).toHaveLength(2)` and `expect(result.findings.find((f) => f.title === "b is wrong")).toMatchObject({ topic: "bug", severity: "fix", confidence: "medium", priority: "should", verification: { status: "inconclusive" } })`. |
| Create or modify | `docs/features/verify.md` | Add one `## Decisions` bullet: an explicit verifier `inconclusive` verdict steps `high` confidence down one level to `medium`; `medium`, `low`, absent, and rejected or unanswered verdicts still land at `low`. Reason: verifier uncertainty stays visible in the confidence without the drop to `low`, which rewrites the topic to `question` and caps the priority at `Could`. *Rejected:* keeping the original confidence on `inconclusive` (hides the uncertainty) and applying the step only to `blocker` and `fix` (a second rule for one verdict). *Reopen when:* precision per confidence shows `medium` findings left inconclusive are wrong as often as `low` ones. Correct the `How it works` sentence that keeps `inconclusive` at `low`. |

Contract:
- `stepDownConfidence` in `src/verify.ts`:
  ```ts
  /** One step down for an explicit verifier `inconclusive` verdict: `high` -> `medium`; `medium`, `low` or absent -> `low`. */
  export function stepDownConfidence(confidence: Confidence | undefined): Confidence {
    return confidence === "high" ? "medium" : "low";
  }
  ```
- Inside `applyVerdicts` (`src/verify.ts:429-473`):
  - Extend `extra` of `settle` with `confidence?: Confidence;`.
  - Compute `const confidence: Confidence | undefined = extra.confidence ?? (outcome === "degraded" ? "low" : f.confidence);`.
  - At line 511:
    ```ts
    if (known === "inconclusive") {
      settle("inconclusive", reason, "degraded", { checked, confidence: stepDownConfidence(f.confidence) });
      continue;
    }
    ```
  - `entries` still records `outcome: "degraded"` and `status: "inconclusive"` (no schema/contract change to `VerificationEntry`).
  - `priorityFields({ severity, topic: f.topic, confidence })` at line 471 automatically computes the priority from the stepped confidence (`medium` → `Must` for `blocker`, `Should` for `fix`, `Could` for `consider`).

Reuse: `priorityFields` (`src/verify.ts:154`), `enforceConfidenceRule` (`src/engine.ts:1083`), and `sectionOf` (`src/verify.ts:167`).

| Edge case | Expected behavior |
| --- | --- |
| `high`-confidence `fix` + `bug` + explicit `verdict: "inconclusive"` | `confidence: "medium"`, `topic: "bug"`, `priority: "should"`, `rank: 70`, `sectionOf: "inconclusive"`, `entry.outcome: "degraded"` |
| `high`-confidence `blocker` + `security` + explicit `verdict: "inconclusive"` | `confidence: "medium"`, `topic: "security"`, `priority: "must"`, `rank: 90`, `sectionOf: "inconclusive"` |
| `high`-confidence `consider` + `tests` + explicit `verdict: "inconclusive"` | `confidence: "medium"`, `priority: "could"`, `rank: 40`, `sectionOf: "main"` |
| `medium`-confidence, `low`-confidence, or `confidence: undefined` `fix` + `bug` + explicit `verdict: "inconclusive"` | `confidence: "low"`, `enforceConfidenceRule` rewrites `topic` to `"question"`, `priority: "could"`, `rank: 40` |
| `high`-confidence `fix` + `bug` + malformed `supported` (no reason or invalid `checked`) or malformed `refuted` (`downgrade`) | Still degrades straight to `confidence: "low"` (no `extra.confidence` override) |
| `high`-confidence `fix` + `bug` + missing/duplicate/unknown verdict without a stop (`unanswered`) | Still degrades straight to `confidence: "low"` |
| `high`-confidence `fix` + `bug` + unanswered due to budget/timeout stop (`stop` set) | Unchanged: `outcome: "kept"`, keeps `confidence: "high"`, `unreached: true` |

Decisions:
- Step explicit `inconclusive` down one level (`high` → `medium`, else `low`) rather than keeping `high` unchanged, so verifier uncertainty is still reflected in confidence without triggering the `low`-confidence cliff into `Could`/`question` (listed for owner in `00-overview.md`; default: one-step drop).

## Acceptance criteria

- [ ] **AC1** (mechanical) `stepDownConfidence` is exported from `src/verify.ts` and maps `"high"` → `"medium"` and `"medium"` / `"low"` / `undefined` → `"low"` — test in `src/verify.test.ts`
- [ ] **AC2** (mechanical) `applyVerdicts` steps explicit `verdict: "inconclusive"` confidence via `stepDownConfidence(f.confidence)` and recomputes `priority` and `rank` from the stepped confidence, while malformed `supported`/`refuted` and unanswered-without-stop verdicts still degrade to `"low"` — new tests plus existing assertions at `src/verify.test.ts:138,219-249,304-324,401-426`
- [ ] **AC3** (mechanical) Through `reviewChange` (`applyVerdicts` + `enforceConfidenceRule` + `dedupeFindings`), a `high`-confidence `fix` + `bug` with explicit `verdict: "inconclusive"` retains `confidence: "medium"`, `topic: "bug"`, and `priority: "should"`, while a `medium`-confidence one still degrades to `"low"` and collapses with a `question` on the same line — tests in `src/verify.fake.test.ts`
- [ ] **AC4** (judgment) `docs/features/verify.md` `## Decisions` carries one bullet for the one-step drop with reason, *Rejected:* and *Reopen when:*, its `How it works` no longer says every `inconclusive` finding is kept at `low`, the file is at most 120 lines with `lastVerified` set, and no file under `docs/adr/` is created or modified — verified by file inspection, `git diff --stat -- docs/adr` (empty) and `bun run fmt:check`

## Verification

```sh
scripts/ci-install.sh
bun test src/verify.test.ts src/verify.fake.test.ts src/sinks/verified.test.ts
bun test
bun run check && bun run lint && bun run fmt:check && bun scripts/test-shard.ts --check 4
```

Before the fix, the new test for a `high`-confidence `fix` + `bug` with explicit `verdict: "inconclusive"` fails because `applyVerdicts` returns `confidence: "low"`, `priority: "could"`, `rank: 40` and `enforceConfidenceRule` rewrites `topic` to `"question"`; after it, every command exits `0`.

## Stop and escalate if

- Any test outside `src/verify.test.ts` and `src/verify.fake.test.ts` asserts `confidence: "low"` specifically for an explicit `verdict: "inconclusive"` on a `high`-confidence finding.
- `ReviewResult /2` JSON schema (`docs/formats/review-result.v2.schema.json`) restricts `outcome: "degraded"` to `confidence: "low"`.
