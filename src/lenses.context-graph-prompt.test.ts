import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTEXT_GRAPH_PARAGRAPH } from "./engine";
import { buildK9Prompt, K9_UNITS } from "./lenses";

const FIXTURES = join(import.meta.dir, "..", "test", "fixtures");

const base = (unit = K9_UNITS[0]!, dir = "/tmp/d1", fileList = "- src/a.ts +2 −1") => ({
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  dir,
  everyFile: "- src/a.ts +2 −1\n- src/c.ts +1 −0",
  fileList,
  rules: "Every finding has a severity.",
  instructions: "\n\n## Repository instructions\n\nKeep it small.\n",
  evidence: "The engine searched the repository head\nEvidence for the symbols: call at src/x.ts:4\n",
  diff: "src/a.ts\n 1 const a = 1;",
  unit,
});

const GRAPH = '<context-graph pr="#7" head="abc1234">\nchanged: function b   src/a.ts:2-2\n</context-graph>';
const graphText = `${CONTEXT_GRAPH_PARAGRAPH}\n\n${GRAPH}`;

describe("buildK9Prompt with the context graph off", () => {
  test("a K9 prompt is byte for byte what it was before the graph", () => {
    const text = buildK9Prompt({ ...base(), scope: "the changes since abc" });
    if (process.env.UPDATE_PROMPT_FIXTURES) writeFileSync(join(FIXTURES, "k9-prompt-graph-off.txt"), text);
    expect(text).toBe(readFileSync(join(FIXTURES, "k9-prompt-graph-off.txt"), "utf8"));
  });

  test("an empty graph is the same prompt as none", () => {
    expect(buildK9Prompt({ ...base(), graph: "" })).toBe(buildK9Prompt(base()));
  });
});

describe("buildK9Prompt with the context graph on", () => {
  test("the K9 calls of a change share every byte up to and including the graph, whatever the unit or the batch", () => {
    const a = buildK9Prompt({ ...base(K9_UNITS[0]!, "/tmp/d1"), graph: graphText });
    const b = buildK9Prompt({ ...base(K9_UNITS[1]!, "/tmp/d2", "- src/c.ts +1 −0"), graph: graphText });
    const end = a.indexOf("</context-graph>") + "</context-graph>".length;
    expect(end).toBeGreaterThan(0);
    expect(b.slice(0, end)).toBe(a.slice(0, end));
    expect(a.slice(0, end)).not.toContain("/tmp/d1");
    expect(a.slice(0, end)).not.toContain(K9_UNITS[0]!.title);
    expect(a.slice(0, end)).toContain(CONTEXT_GRAPH_PARAGRAPH);
    expect(a.slice(end)).toContain("/tmp/d1/pr.json");
    expect(a.slice(end)).toContain(K9_UNITS[0]!.title);
  });

  test("it carries the same text as the off prompt, only moved, and the diff stays last", () => {
    const off = buildK9Prompt(base());
    const on = buildK9Prompt({ ...base(), graph: graphText });
    const onLines = new Set(on.split("\n").filter((l) => l !== ""));
    for (const line of off.split("\n").filter((l) => l !== "")) expect(onLines.has(line)).toBe(true);
    expect(on.trimEnd().endsWith("</diff>")).toBe(true);
    expect(on.split("<diff>").length).toBe(2);
  });
});
