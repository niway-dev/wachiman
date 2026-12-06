import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildBatchPrompt,
  buildBatchTaskSuffix,
  CONTEXT_GRAPH_PARAGRAPH,
  reviewReadingTask,
  type ReviewContext,
  type ReviewFile,
} from "./engine";

const FIXTURES = join(import.meta.dir, "..", "test", "fixtures");

const file = (filename: string, additions: number, deletions: number, patch: string): ReviewFile => ({
  filename,
  additions,
  deletions,
  patch,
});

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

const FULL: ReviewContext = {
  ...MINIMAL,
  since: "def5678",
  rebased: true,
  carried: ["src/b.test.ts"],
  changedSince: 1,
  paths: ["src"],
  instructions: "\n\n## Repository instructions\n\nKeep it small.\n",
  pathRules: [{ match: "src/**", severity: "fix", reason: "reviewed by the owner" }] as unknown as ReviewContext["pathRules"],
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

describe("buildBatchPrompt with the context graph on", () => {
  const GRAPH = '<context-graph pr="#7" head="abc1234">\nchanged: function b   src/a.ts:2-2\n</context-graph>\n';
  const withGraph = (ctx: ReviewContext, files: ReviewFile[], index: number, dir: string, threads = false) =>
    buildBatchPrompt(ctx, files, threads, { index, total: 2 }, dir, ctx.instructions, EVIDENCE, undefined, GRAPH);

  test("two batches of one change share every byte up to and including the graph block", () => {
    const first = withGraph(FULL, FILES, 1, "/tmp/d1", true);
    const second = withGraph(FULL, OTHER_FILES, 2, "/tmp/d2");
    const end = first.indexOf("</context-graph>") + "</context-graph>".length;
    expect(end).toBeGreaterThan(0);
    expect(second.slice(0, end)).toBe(first.slice(0, end));
    expect(first.slice(end)).toContain("part 1 of 2");
    expect(second.slice(end)).toContain("part 2 of 2");
    expect(first.slice(0, end)).not.toContain("/tmp/d1");
    expect(first.slice(0, end)).not.toContain("This part holds exactly");
  });

  test("the PR-wide blocks come first, then the per-part blocks in their old relative order, the diff last", () => {
    const text = withGraph(FULL, FILES, 1, "/tmp/d", true);
    const at = (needle: string) => {
      const i = text.indexOf(needle);
      expect(i).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at("You are reviewing pull request #7"),
      at("Every file the review covers"),
      at("Every finding has a severity"),
      at(CONTEXT_GRAPH_PARAGRAPH),
      at("<context-graph "),
      at("The pull request's title, body and author"),
      at("This part holds exactly these files"),
      at("The engine searched the repository head"),
      at("/tmp/d/threads.json lists"),
      at("</context-graph>"),
    ];
    expect(order[9]).toBeLessThan(order[5]!);
    expect(order.slice(0, 9)).toEqual([...order.slice(0, 9)].sort((a, b) => a - b));
    expect(text.indexOf("<diff>")).toBeGreaterThan(text.indexOf("Review every file of this part"));
    expect(text.trimEnd().endsWith("</diff>")).toBe(true);
    expect(text.split("<diff>").length).toBe(2);
  });

  test("it carries the same text as the off prompt, only moved, except the reading task", () => {
    const off = render(FULL, FILES, true);
    const on = withGraph(FULL, FILES, 1, "/tmp/d", true);
    const lines = (text: string) => text.split("\n").filter((line) => line !== "");
    const onLines = new Set(lines(on));
    const legacy = reviewReadingTask(false);
    const missing = lines(off).filter((line) => !onLines.has(line));
    expect(missing.length).toBeGreaterThan(0);
    // The task's last line runs on into the next sentence, so compare the part before it.
    for (const line of missing) expect(legacy).toContain(line.split(" A file you read")[0]!);
  });

  test("graph-first targeted reads replace the blind full-file read mandate", () => {
    const on = withGraph(FULL, FILES, 1, "/tmp/d", true);
    expect(on).toContain("Start from\n<context-graph>");
    expect(on).toContain("Read with offset and limit");
    expect(on).toContain("Read a whole\nfile only when <context-graph> does not cover it");
    expect(on).not.toContain("read that file in full");
    expect(on).not.toContain("never shorten your reading to save effort");
    expect(on).toContain("never shorten the verification of a premise you rely on");
  });

  test("an own prompt that runs instead keeps its own task and no reading task", () => {
    const own = { ...FULL, ownPrompt: { file: "REVIEW.md", runs: "instead", text: "Find bugs.\n" } } as ReviewContext;
    const on = withGraph(own, FILES, 1, "/tmp/d");
    expect(on).toContain("Find bugs.");
    expect(on).not.toContain("offset and limit");
    expect(on).not.toContain("read that file in full");
  });
});

describe("the reading task by graph", () => {
  test("with no graph the prompt keeps the legacy full-file wording verbatim", () => {
    const off = render(FULL, FILES, true);
    expect(off).toContain("read that file in full: the line that disproves a finding is often");
    expect(off).toContain("never shorten your reading to save effort.");
    expect(off).not.toContain("offset and limit");
    expect(off).toContain(reviewReadingTask(false));
  });

  test("the split-prompt task suffix follows the graph the context carries", () => {
    const suffix = (ctx: ReviewContext) => buildBatchTaskSuffix(ctx, FILES, false, { index: 1, total: 2 }, "/tmp/d", EVIDENCE);
    const off = suffix(FULL);
    expect(off).toContain(reviewReadingTask(false));
    expect(off).not.toContain("offset and limit");
    const on = suffix({ ...FULL, contextGraph: { block: "<context-graph>\n</context-graph>\n", json: "{}" } });
    expect(on).toContain(reviewReadingTask(true));
    expect(on).toContain("Read with offset and limit");
    expect(on).not.toContain("read that file in full");
  });
});
