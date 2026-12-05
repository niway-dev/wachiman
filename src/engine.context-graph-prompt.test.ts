import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildBatchPrompt, type ReviewContext, type ReviewFile } from "./engine";

const FIXTURES = join(import.meta.dir, "..", "test", "fixtures");

const file = (filename: string, additions: number, deletions: number, patch: string): ReviewFile => ({ filename, additions, deletions, patch });

const FILES = [
  file("src/a.ts", 2, 1, "@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = call(a);\n+const c = 3;"),
  file("src/b.test.ts", 1, 0, "@@ -1 +1,2 @@\n x\n+expect(b).toBe(2);"),
];
const OTHER_FILES = [file("src/c.ts", 1, 0, "@@ -1 +1,2 @@\n y\n+const d = 4;")];

const MINIMAL: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 2,
  everyFile: "- src/a.ts +2 −1\n- src/b.test.ts +1 −0\n- src/c.ts +1 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};

// Every optional block on: the order of the prompt with the graph off must not move.
const FULL: ReviewContext = {
  ...MINIMAL,
  since: "def5678",
  rebased: true,
  carried: ["src/b.test.ts"],
  changedSince: 1,
  paths: ["src"],
  instructions: "\n\n## Repository instructions\n\nKeep it small.\n",
  pathRules: [{ match: "src/**", severity: "fix", reason: "reviewed by the owner" }] as ReviewContext["pathRules"],
  siblingConventions: true,
  commentsPointToDocs: true,
  rewrittenAssertions: true,
  claims: ["adds call", "tests it"],
};

const EVIDENCE = "Evidence for the symbols: call at src/x.ts:4\n";

const render = (ctx: ReviewContext, files = FILES, threads = false, index = 1) =>
  buildBatchPrompt(ctx, files, threads, { index, total: 2 }, "/tmp/d", ctx.instructions, EVIDENCE);

describe("buildBatchPrompt with the context graph off", () => {
  test("a minimal change is byte for byte what it was before the graph", () => {
    const text = render(MINIMAL);
    if (process.env.UPDATE_PROMPT_FIXTURES) writeFileSync(join(FIXTURES, "batch-prompt-graph-off-minimal.txt"), text);
    expect(text).toBe(readFileSync(join(FIXTURES, "batch-prompt-graph-off-minimal.txt"), "utf8"));
  });

  test("a change with every optional block on is byte for byte what it was before the graph", () => {
    const text = render(FULL, FILES, true);
    if (process.env.UPDATE_PROMPT_FIXTURES) writeFileSync(join(FIXTURES, "batch-prompt-graph-off-full.txt"), text);
    expect(text).toBe(readFileSync(join(FIXTURES, "batch-prompt-graph-off-full.txt"), "utf8"));
  });
});
