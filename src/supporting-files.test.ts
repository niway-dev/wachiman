import { describe, expect, test } from "bun:test";
import { planReview, type ReviewFile } from "./engine";
import { SUPPORTING_DIFF_CHARS, isSupportingPath, splitSupporting } from "./supporting-files";

const file = (filename: string, lines = 1, patch = "@@ -0,0 +1 @@\n+x"): ReviewFile => ({
  filename,
  additions: lines,
  deletions: 0,
  patch,
});

describe("which files are supporting context", () => {
  test.each([
    "src/a.test.ts",
    "src/a.spec.tsx",
    "pkg/store_test.go",
    "tests/api/conftest.py",
    "spec/models/user_spec.rb",
    "src/main/java/FooTest.java",
    "cmuxTests/WindowTests.swift",
    "ui/__snapshots__/a.snap",
    "README.md",
    "docs/guide.txt",
    "docs/guide.mdx",
  ])("%s is", (path) => expect(isSupportingPath(path)).toBe(true));

  test.each([
    "src/a.ts",
    "requirements.txt",
    "CMakeLists.txt",
    "src/latest.ts",
    "src/contest.py",
    "src/testing/harness.ts",
    "specs/openapi.yaml",
    "api/openapi.spec.yaml",
    "src/style.css",
    ".github/workflows/ci.yml",
    "docs/conf.py",
    "skills/review/SKILL.md",
    "prompts/finder.md",
    "AGENTS.md",
    ".claude/agents/reviewer.md",
  ])("%s is code", (path) => expect(isSupportingPath(path)).toBe(false));
});

describe("the split", () => {
  test("the supporting diff leaves the prompt only above its limit, and only beside code", () => {
    const long = "x".repeat(SUPPORTING_DIFF_CHARS + 1);
    expect(splitSupporting([file("a.ts"), file("a.test.ts", 1, long.slice(1))]).spilled).toBe(false);
    expect(splitSupporting([file("a.ts"), file("a.test.ts", 1, long)]).spilled).toBe(true);
    expect(splitSupporting([file("a.test.ts", 1, long)]).spilled).toBe(false);
  });

  test("a test joins the batch of the code it is named after, and every file is in exactly one batch", () => {
    const files = [
      file("app/a.ts", 90),
      file("lib/b.ts", 90),
      file("tests/b_test.py", 500),
      file("app/a.test.ts", 500),
      file("README.md", 5),
    ];
    const batches = planReview(files, { maxLines: 100, maxChars: 1e6 }, true);
    expect(batches).toHaveLength(2);
    const homeOf = (name: string) => batches.findIndex((b) => b.files.some((f) => f.filename === name));
    expect(homeOf("tests/b_test.py")).toBe(homeOf("lib/b.ts"));
    expect(homeOf("app/a.test.ts")).toBe(homeOf("app/a.ts"));
    expect(batches.flatMap((b) => b.files.map((f) => f.filename)).toSorted()).toEqual(files.map((f) => f.filename).toSorted());
  });

  test("off, or with no code, the batches are the ordinary ones", () => {
    const tests = [file("a.test.ts", 90), file("b.test.ts", 90)];
    expect(planReview(tests, { maxLines: 100, maxChars: 1e6 }, true)).toHaveLength(2);
    expect(planReview([file("a.ts", 90), ...tests], { maxLines: 100, maxChars: 1e6 }, false)).toHaveLength(3);
  });
});
