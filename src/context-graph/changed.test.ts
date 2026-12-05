import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { buildIndex } from "../syntax/index.ts";
import { changedSymbols, parseDiff } from "./changed.ts";
import { GO_DIFF, GO_FILES, TS_DIFF, TS_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
async function indexOf(files: Record<string, string>) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  return buildIndex(repo.root, repo.files);
}

describe("parseDiff", () => {
  test("reads added lines on the new side and where a removal sits", () => {
    const diff = ["+++ b/a.go", "@@ -3,4 +3,3 @@", " keep", "-gone", "-gone too", "+new", " tail", "@@ -20,1 +20,2 @@", " x", "+y"].join("\n");
    expect(parseDiff(diff)).toEqual([{ file: "a.go", added: [4, 21], removedAt: [4] }]);
  });

  test("does not mistake a removed or added line that looks like a header for one", () => {
    const diff = ["+++ b/a.ts", "@@ -1,2 +1,2 @@", "--- not a header", "+++ not a header"].join("\n");
    expect(parseDiff(diff)).toEqual([{ file: "a.ts", added: [1], removedAt: [1] }]);
  });

  test("ignores a deleted file and accepts per-file patches", () => {
    expect(parseDiff("+++ /dev/null\n@@ -1,1 +0,0 @@\n-x")).toEqual([]);
    expect(parseDiff([{ file: "b.ts", patch: "@@ -1 +1 @@\n-a\n+b" }])).toEqual([{ file: "b.ts", added: [1], removedAt: [1] }]);
  });
});

describe("changedSymbols", () => {
  test("maps an edited line to its enclosing method with the changed line numbers", async () => {
    const index = await indexOf(GO_FILES);
    const symbols = changedSymbols(index, GO_DIFF);
    expect(symbols).toHaveLength(1);
    expect(symbols[0]).toMatchObject({ def: { name: "Redact", kind: "method", container: "Store" }, lines: [24], wholesale: false });
  });

  test("maps a TypeScript class method the same way", async () => {
    const index = await indexOf(TS_FILES);
    const symbols = changedSymbols(index, TS_DIFF);
    expect(symbols.map((s) => [s.def.name, s.def.container, s.lines])).toEqual([["add", "Service", [6]]]);
  });

  test("lists a definition added wholesale once, with every one of its lines", async () => {
    const index = await indexOf(GO_FILES);
    const diff = ["+++ b/pkg/store/util.go", "@@ -0,0 +1,8 @@", ...GO_FILES["pkg/store/util.go"]!.trimEnd().split("\n").map((l) => `+${l}`)].join("\n");
    const symbols = changedSymbols(index, diff);
    expect(symbols.map((s) => [s.def.name, s.wholesale, s.lines.length])).toEqual([["capText", true, 6]]);
  });

  test("counts a removal inside a body toward its enclosing definition", async () => {
    const index = await indexOf(GO_FILES);
    const diff = ["+++ b/pkg/store/store.go", "@@ -12,3 +12,2 @@", " \tdefer s.mu.Unlock()", "-\tlog()", " \ts.keys[k] = v"].join("\n");
    expect(changedSymbols(index, diff).map((s) => [s.def.name, s.lines])).toEqual([["Set", [13]]]);
  });
});
