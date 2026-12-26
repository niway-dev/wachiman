import { describe, expect, test } from "bun:test";
import { buildBatchPrompt, REWRITTEN_ASSERTION_RULE } from "./engine";
import { findRewrittenAssertions, renderRewrittenAssertionHint, rewrittenAssertionLines } from "./rewritten-assertion";

// Illustrative diffs shaped like a `>=` to `>` change and the test rewritten to match.
const SOURCE = {
  filename: "src/stock.ts",
  additions: 1,
  deletions: 1,
  patch: "@@ -40,3 +40,3 @@\n function canReserve(n) {\n-  return stock >= n;\n+  return stock > n;\n }",
};
const REWRITTEN_TEST = {
  filename: "src/stock.test.ts",
  additions: 1,
  deletions: 1,
  patch: [
    "@@ -22,6 +22,6 @@",
    ' test("reserves the last unit", () => {',
    "   const s = makeStock(1);",
    "-  expect(s.canReserve(1)).toBe(true);",
    "+  expect(s.canReserve(1)).toBe(false);",
    " });",
  ].join("\n"),
};
const NEW_CASE_TEST = {
  filename: "src/stock.test.ts",
  additions: 4,
  deletions: 0,
  patch: ["@@ -30,0 +31,4 @@", '+test("rejects zero", () => {', "+  expect(makeStock(1).canReserve(0)).toBe(false);", "+});", "+"].join(
    "\n",
  ),
};

describe("rewrittenAssertionLines", () => {
  test("reports the head line of a changed expected value", () => {
    expect(rewrittenAssertionLines(REWRITTEN_TEST.patch)).toEqual([24]);
  });
  test("ignores a patch that only adds test cases", () => {
    expect(rewrittenAssertionLines(NEW_CASE_TEST.patch)).toEqual([]);
  });
  test("ignores a whitespace-only change and a removed assertion", () => {
    expect(rewrittenAssertionLines("@@ -1,1 +1,1 @@\n-expect(a).toBe(1);\n+expect( a ).toBe( 1 );")).toEqual([]);
    expect(rewrittenAssertionLines("@@ -1,2 +1,1 @@\n-expect(a).toBe(1);\n x")).toEqual([]);
  });
  test("handles other frameworks and no patch", () => {
    expect(rewrittenAssertionLines("@@ -3,1 +3,1 @@\n-    self.assertEqual(f(1), 2)\n+    self.assertEqual(f(1), 3)")).toEqual([3]);
    expect(rewrittenAssertionLines(undefined)).toEqual([]);
  });
});

describe("other languages", () => {
  test("reads a Go test file and Rust macros", () => {
    const go = {
      filename: "pkg/stock_test.go",
      additions: 1,
      deletions: 1,
      patch: "@@ -5,1 +5,1 @@\n-\tassert.Equal(t, 1, f())\n+\tassert.Equal(t, 2, f())",
    };
    const src = { filename: "pkg/stock.go", additions: 1, deletions: 1, patch: "@@ -1,1 +1,1 @@\n-a\n+b" };
    expect(findRewrittenAssertions([src, go]).assertions).toEqual([{ path: "pkg/stock_test.go", line: 5 }]);
    expect(rewrittenAssertionLines("@@ -2,1 +2,1 @@\n-    assert_eq!(f(1), 2);\n+    assert_eq!(f(1), 3);")).toEqual([2]);
  });
});

describe("test file patterns and limits", () => {
  const src = { filename: "lib/stock.py", additions: 1, deletions: 1, patch: "@@ -1,1 +1,1 @@\n-a\n+b" };
  const patch = "@@ -5,1 +5,1 @@\n-    assert f() == 1\n+    assert f() == 2";
  test.each([
    "tests/test_stock.py",
    "test_stock.py",
    "lib/stock_test.py",
    "src/stock_test.rs",
    "src/StockTest.java",
    "src/StockTests.kt",
    "src/StockTests.swift",
    "e2e/stock.ts",
  ])("treats %s as a test file", (filename) => {
    expect(findRewrittenAssertions([src, { filename, additions: 1, deletions: 1, patch }]).assertions).toEqual([
      { path: filename, line: 5 },
    ]);
  });
  test("does not treat a source file as a test", () => {
    expect(findRewrittenAssertions([src, { filename: "lib/latest.py", additions: 1, deletions: 1, patch }]).assertions).toEqual([]);
  });
  test("a source file with no added or deleted lines is not a source change", () => {
    const idle = { filename: "src/stock.ts", additions: 0, deletions: 0, patch: "" };
    expect(findRewrittenAssertions([idle, REWRITTEN_TEST])).toEqual({ sources: [], assertions: [] });
  });
  test("lists at most five assertions and counts the rest", () => {
    const rows = Array.from({ length: 7 }, (_, i) => `-expect(f(${i})).toBe(1);\n+expect(f(${i})).toBe(2);\n x`).join("\n");
    const many = { filename: "src/stock.test.ts", additions: 7, deletions: 7, patch: `@@ -1,21 +1,21 @@\n x\n${rows}` };
    const hint = renderRewrittenAssertionHint([SOURCE, many]);
    expect(hint).toContain("(and 2 more)");
    expect(hint.match(/src\/stock\.test\.ts:\d+/g)?.length).toBe(5);
  });
});

describe("findRewrittenAssertions", () => {
  test("needs a source change in the same batch", () => {
    expect(findRewrittenAssertions([REWRITTEN_TEST]).assertions).toEqual([]);
    expect(findRewrittenAssertions([SOURCE, REWRITTEN_TEST])).toEqual({
      sources: ["src/stock.ts"],
      assertions: [{ path: "src/stock.test.ts", line: 24 }],
    });
  });
  test("does not fire when only new test cases accompany the source change", () => {
    expect(renderRewrittenAssertionHint([SOURCE, NEW_CASE_TEST])).toBe("");
  });
});

describe("the batch prompt", () => {
  const ctx = {
    describe: "pull request #1",
    headSha: "a".repeat(40),
    paths: [],
    dropped: 0,
    everyFile: "",
    meta: {},
    instructions: "",
  } as unknown as Parameters<typeof buildBatchPrompt>[0];
  const prompt = (files: unknown[], on = false) =>
    buildBatchPrompt(
      on ? { ...ctx, rewrittenAssertions: true } : ctx,
      files as Parameters<typeof buildBatchPrompt>[1],
      false,
      { index: 1, total: 1 },
      "/run",
      "",
    );

  // The golden prompts in test/fixtures/golden-prompts are recorded without the setting and pin the
  // off state byte for byte; this pins it for the diff that would trigger the rule.
  test("off by default (repository-settings opt-in rule): no rule and no hint, even for a rewritten assertion", () => {
    const rewritten = [SOURCE, REWRITTEN_TEST];
    expect(prompt(rewritten)).not.toContain(REWRITTEN_ASSERTION_RULE);
    expect(prompt(rewritten)).not.toContain("The engine noticed that this part changes logic");
  });
  test("on: carries the rule, which leaves out a documented change and never sets fix as the floor", () => {
    expect(prompt([SOURCE], true)).toContain(REWRITTEN_ASSERTION_RULE);
    const cases = REWRITTEN_ASSERTION_RULE.split(/\n(?=\d\. )/).slice(1);
    expect(cases).toHaveLength(4);
    const [contradicts, weaker, documented, undocumented] = cases;
    expect(contradicts).toContain('"fix" or higher');
    // Without this, a described change went to case 3 and the document left behind was never read.
    expect(contradicts).toContain("even when the pull request describes");
    expect(weaker).toContain('"fix"');
    expect(documented).toMatch(/do\s+not report it/);
    expect(undocumented).toContain('"consider"');
    expect(undocumented).not.toContain('"fix"');
    expect(REWRITTEN_ASSERTION_RULE).not.toContain("floor");
  });
  test("on: carries the hint only when an assertion was rewritten next to a source change", () => {
    expect(prompt([SOURCE, REWRITTEN_TEST], true)).toContain("src/stock.test.ts:24");
    expect(prompt([SOURCE, NEW_CASE_TEST], true)).not.toContain("The engine noticed that this part changes logic");
  });
});
