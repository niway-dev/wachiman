import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewOptionsOf, type ReviewFile } from "../engine";
import { explicitConfig } from "../test-config";
import { statePrompts } from "./fixtures/state-off-prompts";
import { STATE_PATTERN_FILES } from "./fixtures/state-pattern-files";
import { renderDataPathQuestions, selectQuestions, STATE_QUESTIONS, STATE_SECTION_BYTES } from "./index";

/** Recorded from the engine before these questions existed, and never regenerated. */
const OFF = join(import.meta.dir, "..", "..", "test", "fixtures", "state-questions-off.txt");
const ids = (files: ReviewFile[], on: boolean) => selectQuestions(files, false, false, on).map((q) => q.id);
const stateIds = new Set(STATE_QUESTIONS.map((q) => q.id));

const patched = (filename: string, patch: string): ReviewFile => ({ filename, additions: 1, deletions: 0, patch });

describe("WACHIMAN_EXP_STATE_QUESTIONS", () => {
  test("off, a batch with every pattern keeps every prompt byte", () => {
    expect(statePrompts()).toBe(readFileSync(OFF, "utf8"));
    expect(ids(STATE_PATTERN_FILES, false).filter((id) => stateIds.has(id))).toEqual([]);
  });

  test("on, the prompts carry at most three of the new questions, the most specific first", () => {
    const on = statePrompts({ stateQuestions: true });
    expect(on).not.toBe(readFileSync(OFF, "utf8"));
    expect(ids(STATE_PATTERN_FILES, true).filter((id) => stateIds.has(id))).toEqual([
      "identical-branches",
      "route-auth-sibling",
      "hook-dependencies",
    ]);
    expect(on).toContain("Left out to keep this prompt short: 3 more risk questions");
    expect(on).toContain("contract-sibling, async-lifecycle, state-write-ordering");
  });

  test("the new questions add at most STATE_SECTION_BYTES to a section", () => {
    const off = renderDataPathQuestions(selectQuestions(STATE_PATTERN_FILES));
    const on = renderDataPathQuestions(selectQuestions(STATE_PATTERN_FILES, false, false, true));
    const header = off === "" ? renderDataPathQuestions([STATE_QUESTIONS[0]!]).indexOf("###") : 0;
    expect(Buffer.byteLength(on) - Buffer.byteLength(off) - header).toBeLessThanOrEqual(STATE_SECTION_BYTES);
  });

  test("identical branches are reported with their head line, and paths cannot break the prompt", () => {
    const file = patched("src/a`<\n>.ts", "@@ -1,2 +40,4 @@\n x\n+const v = a\n+  ? build(row)\n+  : build(row);");
    const [q] = selectQuestions([file], false, false, true);
    expect(q!.id).toBe("identical-branches");
    expect(q!.text).toContain("Seen at: `src/a.ts:42`");
  });

  test("a change that only removes a cleanup is still asked about", () => {
    const file = patched("src/a.ts", "@@ -1,3 +1,2 @@\n x\n-  clearInterval(id);\n y");
    expect(ids([file], true)).toEqual(["async-lifecycle"]);
    expect(ids([file], false)).toEqual([]);
  });

  test("a batch with no pattern selects nothing and pays nothing", () => {
    const plain = patched("src/a.ts", "@@ -1 +1,2 @@\n x\n+export const a = 1;");
    expect(ids([plain], true)).toEqual([]);
  });

  test("is read like the other experiment switches, from the operator environment only", () => {
    expect(reviewOptionsOf(explicitConfig({}), 5).stateQuestions).toBeUndefined();
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_STATE_QUESTIONS: "1" }), 5).stateQuestions).toBe(true);
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_STATE_QUESTIONS: "true" }), 5).stateQuestions).toBe(true);
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_STATE_QUESTIONS: "yes" }), 5).stateQuestions).toBeUndefined();
  });
});
