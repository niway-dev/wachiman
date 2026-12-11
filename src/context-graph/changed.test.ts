import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { buildIndex } from "../syntax/index.ts";
import type { DefKind } from "../syntax/queries.ts";
import { changedSymbols, parseDiff, rankChangedSymbols, removedSymbols, symbolTier, type ChangedSymbol } from "./changed.ts";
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
    const diff = ["+++ b/a.go", "@@ -3,4 +3,3 @@", " keep", "-gone", "-gone too", "+new", " tail", "@@ -20,1 +20,2 @@", " x", "+y"].join(
      "\n",
    );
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
    const diff = [
      "+++ b/pkg/store/util.go",
      "@@ -0,0 +1,8 @@",
      ...GO_FILES["pkg/store/util.go"]!.trimEnd()
        .split("\n")
        .map((l) => `+${l}`),
    ].join("\n");
    const symbols = changedSymbols(index, diff);
    expect(symbols.map((s) => [s.def.name, s.wholesale, s.lines.length])).toEqual([["capText", true, 6]]);
  });

  test("counts a removal inside a body toward its enclosing definition", async () => {
    const index = await indexOf(GO_FILES);
    const diff = ["+++ b/pkg/store/store.go", "@@ -12,3 +12,2 @@", " \tdefer s.mu.Unlock()", "-\tlog()", " \ts.keys[k] = v"].join("\n");
    expect(changedSymbols(index, diff).map((s) => [s.def.name, s.lines])).toEqual([["Set", [13]]]);
  });
});

describe("definitions nested in a function body", () => {
  const GO = [
    "package p",
    "",
    "func open() int {",
    "\ttype value struct {",
    "\t\tname string",
    "\t}",
    "\tconst limit = 3",
    "\treturn limit",
    "}",
    "",
  ].join("\n");
  const TS = [
    "export function open() {",
    "  interface Local {",
    "    name: string;",
    "  }",
    "  type Value = Local | null;",
    "  const limit = 3;",
    "  return limit;",
    "}",
    "",
  ].join("\n");

  test("Go: a local type is not a definition, and its lines belong to the enclosing function", async () => {
    const index = await indexOf({ "a.go": GO });
    expect(index.defsByName.has("value")).toBe(false);
    expect(index.defsByName.has("name")).toBe(false);
    const changed = changedSymbols(index, [{ file: "a.go", patch: "@@ -3,0 +4,3 @@\n+\ttype value struct {\n+\t\tname string\n+\t}" }]);
    expect(changed.map((c) => [c.def.name, c.lines])).toEqual([["open", [4, 5, 6]]]);
  });

  test("TypeScript: a local interface, type and const are not definitions", async () => {
    const index = await indexOf({ "a.ts": TS });
    for (const name of ["Local", "Value", "limit", "name"]) expect(index.defsByName.has(name)).toBe(false);
    const changed = changedSymbols(index, [{ file: "a.ts", patch: "@@ -1,0 +2,3 @@\n+  interface Local {\n+    name: string;\n+  }" }]);
    expect(changed.map((c) => c.def.name)).toEqual(["open"]);
  });
});

describe("a definition the diff removed whole", () => {
  const FILES = { "p/a.go": "package p\n\nfunc Survives() {\n\tdo()\n}\n\nfunc Other() {\n\tdo()\n}\n" };
  const WHOLE = ["+++ b/p/a.go", "@@ -2,5 +2,3 @@", " ", "-func Deleted() {}", "-", " func Survives() {", " \tdo()"].join("\n");

  test("is a removed symbol, and the definition after it is not reported as changed", async () => {
    const index = await indexOf(FILES);
    expect(changedSymbols(index, WHOLE)).toEqual([]);
    expect(removedSymbols(WHOLE)).toEqual([{ file: "p/a.go", name: "Deleted" }]);
  });

  test("a multi-line Go function, a doc comment, a TypeScript function and a const arrow are each named", () => {
    const go = [
      "+++ b/p/a.go",
      "@@ -2,7 +2,1 @@",
      "-// Deleted does it.",
      "-func (s *S) Deleted(x int) int {",
      "-\tif x > 0 {",
      "-\t\treturn x",
      "-\t}",
      "-\treturn 0",
      "-}",
      " func Survives() {",
    ].join("\n");
    expect(removedSymbols(go)).toEqual([{ file: "p/a.go", name: "Deleted" }]);
    const ts = [
      "+++ b/a.ts",
      "@@ -1,5 +1,1 @@",
      "-export function gone(a: string) {",
      "-  return `}${a}`;",
      "-}",
      "-export const arrow = (n: number) => n + 1;",
      " keep()",
    ].join("\n");
    expect(removedSymbols(ts)).toEqual([
      { file: "a.ts", name: "gone" },
      { file: "a.ts", name: "arrow" },
    ]);
  });

  test("a removal inside a definition keeps the current behaviour", async () => {
    const index = await indexOf(FILES);
    const inside = ["+++ b/p/a.go", "@@ -3,3 +3,2 @@", " func Survives() {", "-\tdo()", " }"].join("\n");
    expect(removedSymbols(inside)).toEqual([]);
    expect(changedSymbols(index, inside).map((c) => c.def.name)).toEqual(["Survives"]);
  });

  test("a removal that is only part of a definition, or sits in a hunk that adds lines, is not a removed symbol", () => {
    const part = ["+++ b/p/a.go", "@@ -2,3 +2,1 @@", "-func Deleted() {", "-\tdo()", " func Survives() {"].join("\n");
    expect(removedSymbols(part)).toEqual([]);
    const replaced = ["+++ b/p/a.go", "@@ -2,1 +2,1 @@", "-func Old() {}", "+func New() {}"].join("\n");
    expect(removedSymbols(replaced)).toEqual([]);
  });
});

describe("symbolTier", () => {
  const sym = (file: string, kind: DefKind, startLine: number, endLine: number): ChangedSymbol => ({
    def: { name: "x", kind, file, startLine, endLine, container: null, typeText: null },
    lines: [startLine],
    wholesale: false,
  });

  test("a production function or method of three lines or more is tier 0", () => {
    expect(symbolTier(sym("src/a.ts", "function", 1, 3))).toBe(0);
    expect(symbolTier(sym("src/a.ts", "method", 4, 20))).toBe(0);
  });

  test("a one- or two-line function, and any other production definition, is tier 1", () => {
    expect(symbolTier(sym("src/a.ts", "function", 1, 2))).toBe(1);
    expect(symbolTier(sym("src/a.ts", "method", 7, 7))).toBe(1);
    expect(symbolTier(sym("src/a.ts", "const", 1, 40))).toBe(1);
    expect(symbolTier(sym("src/a.ts", "struct", 1, 40))).toBe(1);
    expect(symbolTier(sym("src/a.ts", "class", 1, 40))).toBe(1);
  });

  test("anything in a test file is tier 2, whatever its kind", () => {
    expect(symbolTier(sym("src/service.test.ts", "function", 1, 30))).toBe(2);
    expect(symbolTier(sym("pkg/store/store_test.go", "method", 1, 30))).toBe(2);
    expect(symbolTier(sym("tests/helpers.ts", "const", 1, 2))).toBe(2);
  });

  test("anything in a generated file is tier 2, whatever its kind", () => {
    expect(symbolTier(sym("db/queries.sql.go", "function", 1, 30))).toBe(2);
    expect(symbolTier(sym("api/x.pb.go", "function", 1, 30))).toBe(2);
    expect(symbolTier(sym("db/queries.sql.go", "struct", 1, 2))).toBe(2);
  });
});

describe("rankChangedSymbols", () => {
  const changedOf = (
    file: string,
    name: string,
    kind: DefKind,
    startLine: number,
    endLine: number,
    lines: number[],
    wholesale = false,
  ): ChangedSymbol => ({ def: { name, kind, file, startLine, endLine, container: null, typeText: null }, lines, wholesale });
  const names = (list: ChangedSymbol[]) => list.map((s) => s.def.name);

  test("production logic comes first, then the rest of production, then tests, whatever their changed lines", () => {
    const ranked = rankChangedSymbols([
      changedOf("src/a.test.ts", "testBig", "function", 1, 30, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      changedOf("src/b.ts", "Config", "struct", 1, 20, [5, 6, 7, 8, 9]),
      changedOf("src/a.ts", "handle", "function", 1, 3, [2]),
    ]);
    expect(names(ranked)).toEqual(["handle", "Config", "testBig"]);
  });

  test("production logic is dealt one per file per round, so a file with many small changes does not crowd out another", () => {
    const many = [1, 10, 20, 30].map((start) =>
      changedOf("src/big.ts", `step${start}`, "function", start, start + 2, [start, start + 1, start + 2]),
    );
    const other = changedOf("src/small.ts", "pick", "function", 1, 3, [1, 2]);
    expect(names(rankChangedSymbols([...many, other]))).toEqual(["step1", "pick", "step10", "step20", "step30"]);
  });

  test("files with more changed lines lead each round, and equal totals fall back to the file name", () => {
    const ranked = rankChangedSymbols([
      changedOf("src/z.ts", "zed", "function", 1, 4, [1, 2]),
      changedOf("src/m.ts", "emm", "function", 1, 4, [1, 2, 3]),
      changedOf("src/a.ts", "ay", "function", 1, 4, [1, 2]),
    ]);
    expect(names(ranked)).toEqual(["emm", "ay", "zed"]);
  });

  test("inside a file: more changed lines first, then an edited definition before one added whole, then by line", () => {
    const ranked = rankChangedSymbols([
      changedOf("src/a.ts", "whole", "function", 30, 33, [30, 31], true),
      changedOf("src/a.ts", "late", "function", 20, 23, [21, 22]),
      changedOf("src/a.ts", "added", "function", 1, 4, [1, 2, 3, 4], true),
      changedOf("src/a.ts", "early", "function", 10, 13, [11, 12]),
    ]);
    expect(names(ranked)).toEqual(["added", "early", "late", "whole"]);
  });

  test("tiers 1 and 2 go by changed lines, then file, then line", () => {
    const ranked = rankChangedSymbols([
      changedOf("src/b.ts", "B", "const", 1, 5, [1, 2]),
      changedOf("src/a.ts", "A9", "var", 9, 12, [9, 10, 11]),
      changedOf("src/a.ts", "A2", "const", 2, 3, [2, 3]),
      changedOf("src/b.test.ts", "t2", "function", 1, 2, [1]),
      changedOf("src/a.test.ts", "t1", "function", 1, 2, [1, 2]),
    ]);
    expect(names(ranked)).toEqual(["A9", "A2", "B", "t1", "t2"]);
  });

  test("the same symbols give the same order whatever the input order", () => {
    const input = [
      changedOf("src/a.ts", "f1", "function", 1, 4, [1, 2]),
      changedOf("src/a.ts", "f2", "function", 10, 13, [10, 11], true),
      changedOf("src/b.ts", "g1", "function", 1, 4, [1, 2]),
      changedOf("src/b.ts", "C", "const", 5, 5, [5]),
      changedOf("src/a.test.ts", "t", "function", 1, 3, [1, 2]),
      changedOf("src/c.ts", "h1", "method", 1, 4, [1, 2]),
    ];
    const expected = names(rankChangedSymbols(input));
    expect(expected).toHaveLength(input.length);
    expect(names(rankChangedSymbols([...input].reverse()))).toEqual(expected);
    expect(names(rankChangedSymbols([input[3]!, input[5]!, input[1]!, input[4]!, input[0]!, input[2]!]))).toEqual(expected);
  });
});

describe("Go interface methods", () => {
  const GO_IFACE = ["package p", "", "type Reader interface {", "\tRead() int", "}", ""].join("\n");

  test("a method signature the diff adds whole is not listed as a changed symbol; its interface is", async () => {
    const index = await indexOf({ "p/reader.go": GO_IFACE });
    const diff = [{ file: "p/reader.go", patch: "@@ -0,0 +1,5 @@\n+package p\n+\n+type Reader interface {\n+\tRead() int\n+}" }];
    expect(changedSymbols(index, diff).map((c) => [c.def.name, c.wholesale])).toEqual([["Reader", true]]);
  });

  test("an edited interface method line belongs to the interface, not to a method of its own", async () => {
    const index = await indexOf({ "p/reader.go": GO_IFACE });
    const diff = [{ file: "p/reader.go", patch: "@@ -4 +4 @@\n-\tRead() int\n+\tRead() string" }];
    expect(changedSymbols(index, diff).map((c) => [c.def.name, c.def.kind, c.lines])).toEqual([["Reader", "interface", [4]]]);
  });
});
