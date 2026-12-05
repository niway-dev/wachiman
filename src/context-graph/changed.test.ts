import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { buildIndex } from "../syntax/index.ts";
import { changedSymbols, parseDiff, removedSymbols } from "./changed.ts";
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
