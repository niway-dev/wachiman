# 04 — Frame context-graph as a callee shortcut, not an exhaustive risk list

Priority `P1` · Kind `feature` · Depends on `03` · Branch `fix/context-graph-prompt-framing` · Criteria `AC15`–`AC16`

## Problem

In the `fresh4` blind comparison, Patrol v2 with `--context-graph` on saved substantial turns (e.g., PR 9309 batch 1 dropped from 16 turns to 3), which is desirable, but twice anchored on the specific callee body inlined in `<context-graph>` (`V2DataHome` in PR 9298, `loadHosts` in PR 9265) and dismissed diff-local multi-call state bugs or uncached-error/lock-wait paths as `[safe]`.

`reviewTaskV2(true)` (`src/prompt-v2.ts:69-72`) currently warns only about missing, partial, or truncated sections of `<context-graph>`, not about treating the printed outline as a complete inventory of what can break.

Verified on `c1311c95`:
- `src/prompt-v2.ts:47`: `CONTEXT_GRAPH_PARAGRAPH_V2` defines the shared prefix paragraph describing `<context-graph>`.
- `src/prompt-v2.ts:69-73` (`reviewTaskV2`):
  ```ts
  const start = graph
    ? "Start from each changed hunk and the function or block around it. Use the <context-graph> where it covers the callee or shared state a hunk depends on; where it does not, or it is partial or truncated, or the language is not covered, do not assume the code is fine."
    : "Start from each changed hunk and the function or block around it. No outline of what the changed code uses was supplied, so take every premise from the code.";
  ```
- `src/lean-prompt-v2.fake.test.ts:30-37`: imports symbols from `./prompt-v2` (can import `reviewTaskV2` directly).
- `src/lean-prompt-v2.fake.test.ts:278-284` and `672`: line 282-283 checks graph-off `oneLean` (`< 0.9`), and line 672 checks graph-on `Arm D` (`requestPromptText(d).length < requestPromptText(c).length * 0.95`).
- `src/engine.context-graph-prompt.test.ts:60-72`: asserts graph-off golden prompts (`batch-prompt-graph-off-minimal.txt`, `batch-prompt-graph-off-full.txt`) are byte-for-byte unchanged.

## Scope

In scope:
- Append one concise sentence to the `graph === true` branch of `reviewTaskV2` in `src/prompt-v2.ts:70-71`:
  > `Treat <context-graph> as a shortcut for reading callees, never as an exhaustive list of what can break: still trace repeated-call state, error and uncached paths, and lock waits inside the changed code.`
- Import `reviewTaskV2` in `src/lean-prompt-v2.fake.test.ts` and add a unit test verifying that `reviewTaskV2(true)` carries the exact sentence while `reviewTaskV2(false)` does not contain `"context-graph"`.

Out of scope:
- Changing `reviewTaskV2(false)` or any graph-off prompt text or fixture.
- Changing `CONTEXT_GRAPH_PARAGRAPH_V2` (`src/prompt-v2.ts:47`) or v1 `CONTEXT_GRAPH_PARAGRAPH` (`src/engine.ts:6783`).
- Changing `src/verify.ts` or squad specialist prompts.

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/prompt-v2.ts:70-71` | Add the one-sentence shortcut/non-exhaustive framing to the `graph === true` `start` string in `reviewTaskV2` |
| Modify | `src/lean-prompt-v2.fake.test.ts:30-37,185` | Import `reviewTaskV2` from `./prompt-v2`; add test `"frames context-graph as a callee shortcut rather than an exhaustive risk list"` |

Contract — exact `start` string in `src/prompt-v2.ts:70-72`:
```ts
const start = graph
  ? "Start from each changed hunk and the function or block around it. Use the <context-graph> where it covers the callee or shared state a hunk depends on; where it does not, or it is partial or truncated, or the language is not covered, do not assume the code is fine. Treat <context-graph> as a shortcut for reading callees, never as an exhaustive list of what can break: still trace repeated-call state, error and uncached paths, and lock waits inside the changed code."
  : "Start from each changed hunk and the function or block around it. No outline of what the changed code uses was supplied, so take every premise from the code.";
```

Reuse: existing `reviewTaskV2` builder in `src/prompt-v2.ts:69-79` and existing Arm D prompt assertions in `src/lean-prompt-v2.fake.test.ts`.

| Edge case | Expected behavior |
| --- | --- |
| `WACHIMAN_CONTEXT_GRAPH=0` (graph off) | `reviewTaskV2(false)` is byte-for-byte unchanged; golden fixtures in `src/engine.context-graph-prompt.test.ts` pass untouched |
| `WACHIMAN_EXP_PROMPT=v1` (legacy v1 prompt) | Unaffected (`reviewTaskV2` is only used by v2) |
| Arm D length check (`src/lean-prompt-v2.fake.test.ts:672`) | Adding 32 words (~195 chars) keeps `requestPromptText(d).length` below `requestPromptText(c).length * 0.95` |

Decisions:
- Settled: place the guidance in `reviewTaskV2(true)` (not `CONTEXT_GRAPH_PARAGRAPH_V2`) so K9 units and verifier prompts stay lean while Patrol's batch reading task gets the anti-anchoring framing directly next to its reading instruction.

## Acceptance criteria

- [ ] **AC15** `reviewTaskV2(true)` contains `"Treat <context-graph> as a shortcut for reading callees, never as an exhaustive list of what can break: still trace repeated-call state, error and uncached paths, and lock waits inside the changed code."` and `reviewTaskV2(false)` does not contain `"context-graph"` — test `"frames context-graph as a callee shortcut rather than an exhaustive risk list"` in `src/lean-prompt-v2.fake.test.ts`
- [ ] **AC16** All graph-off golden prompt tests and Arm D length assertions pass unmodified — verified by `bun test src/engine.context-graph-prompt.test.ts src/lean-prompt-v2.fake.test.ts src/context-graph-evidence.fake.test.ts`

## Verification

```sh
bun test src/engine.context-graph-prompt.test.ts src/lean-prompt-v2.fake.test.ts src/context-graph-evidence.fake.test.ts
```

Before the fix, `"frames context-graph as a callee shortcut rather than an exhaustive risk list"` fails because `reviewTaskV2(true)` does not contain the new sentence. After the fix, all three test files exit `0` with 0 failures.

## Stop and escalate if

- Adding the 32-word sentence breaks the length/word check at `src/lean-prompt-v2.fake.test.ts:672` or `282-283` (report the exact numbers before tightening the sentence or changing the test).
