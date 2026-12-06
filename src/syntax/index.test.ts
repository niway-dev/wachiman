import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIndex } from "./index.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wachiman-syntax-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function repo(files: Record<string, string>): string[] {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return Object.keys(files);
}

const TS_REPO = {
  "src/lib.ts": "export function helper(n: number): number {\n  return n * 2;\n}\n",
  "src/app.ts": [
    'import { helper } from "./lib";',
    "export class Service {",
    "  run(n: number) {",
    "    return helper(n);",
    "  }",
    "  stop() {",
    "    return this.run(0);",
    "  }",
    "}",
    "",
  ].join("\n"),
};

const GO_REPO = {
  "pkg/store.go": [
    "package pkg",
    "",
    'import "sync"',
    "",
    "type Store struct {",
    "\tmu   sync.Mutex",
    "\tdata map[string]string",
    "}",
    "",
    "func (s *Store) Set(k, v string) {",
    "\ts.mu.Lock()",
    "\tdefer s.mu.Unlock()",
    "\ts.data[k] = v",
    "}",
    "",
    "func (s *Store) Get(k string) string {",
    "\treturn trim(s.data[k])",
    "}",
    "",
  ].join("\n"),
  "pkg/util.go": "package pkg\n\nfunc trim(s string) string {\n\treturn s\n}\n",
  "other/util.go": "package other\n\nfunc trim(s string) string {\n\treturn s + s\n}\n",
};

describe("buildIndex", () => {
  test("TypeScript: definitions by name, references with their enclosing definition, imports", async () => {
    const files = repo(TS_REPO);
    const index = await buildIndex(root, files);
    expect(index.truncated).toBe(false);
    expect(index.defsByName.get("helper")).toMatchObject([{ kind: "function", file: "src/lib.ts", startLine: 1, endLine: 3 }]);
    expect(index.defsByName.get("run")).toMatchObject([{ kind: "method", container: "Service", file: "src/app.ts" }]);
    const calls = index.refsByName.get("helper") ?? [];
    expect(calls).toMatchObject([{ kind: "call", file: "src/app.ts", line: 4, qualifier: null }]);
    expect(calls[0]!.enclosing).toMatchObject({ name: "run", container: "Service" });
    expect(index.refsByName.get("run")).toMatchObject([{ qualifier: "this", line: 7, enclosing: { name: "stop" } }]);
    expect(index.importsByFile.get("src/app.ts")).toMatchObject([{ module: "./lib", bindings: [{ imported: "helper", local: "helper" }] }]);
    expect(index.packageByFile.has("src/app.ts")).toBe(false);
  });

  test("Go: struct fields with types, methods with receivers, package per file, qualified calls", async () => {
    const files = repo(GO_REPO);
    const index = await buildIndex(root, files);
    expect(index.packageByFile.get("pkg/store.go")).toBe("pkg");
    expect(index.packageByFile.get("pkg/util.go")).toBe("pkg");
    expect(index.packageByFile.get("other/util.go")).toBe("other");
    const fields = (index.defsByName.get("mu") ?? []).concat(index.defsByName.get("data") ?? []);
    expect(fields.map((d) => [d.name, d.container, d.typeText])).toEqual([
      ["mu", "Store", "sync.Mutex"],
      ["data", "Store", "map[string]string"],
    ]);
    expect(index.defsByName.get("Set")).toMatchObject([{ kind: "method", container: "Store", startLine: 10, endLine: 14 }]);
    expect(index.defsByName.get("Get")).toMatchObject([{ kind: "method", container: "Store" }]);
    expect((index.defsByName.get("trim") ?? []).map((d) => d.file).sort()).toEqual(["other/util.go", "pkg/util.go"]);
    const lock = (index.refsByName.get("Lock") ?? [])[0];
    expect(lock).toMatchObject({ kind: "call", qualifier: "s.mu", file: "pkg/store.go", line: 11 });
    expect(lock!.enclosing).toMatchObject({ name: "Set", container: "Store" });
    expect(index.importsByFile.get("pkg/store.go")).toMatchObject([{ module: "sync" }]);
  });

  test("enclosingDef returns the innermost definition that holds the line, and null outside any", async () => {
    const files = repo({ ...TS_REPO, ...GO_REPO });
    const index = await buildIndex(root, files);
    expect(index.enclosingDef("src/app.ts", 4)).toMatchObject({ name: "run", container: "Service" });
    expect(index.enclosingDef("src/app.ts", 2)).toMatchObject({ name: "Service", kind: "class" });
    expect(index.enclosingDef("src/app.ts", 1)).toBeNull();
    expect(index.enclosingDef("pkg/store.go", 13)).toMatchObject({ name: "Set" });
    expect(index.enclosingDef("pkg/store.go", 6)).toMatchObject({ name: "Store", kind: "struct" });
    expect(index.enclosingDef("nope.ts", 1)).toBeNull();
  });

  test("enclosingDef on a line inside a Go interface body is the interface, never its method signature", async () => {
    const files = repo({ "pkg/reader.go": "package p\n\ntype Reader interface {\n\tRead() int\n}\n" });
    const index = await buildIndex(root, files);
    expect(index.enclosingDef("pkg/reader.go", 3)).toMatchObject({ name: "Reader", kind: "interface" });
    expect(index.enclosingDef("pkg/reader.go", 4)).toMatchObject({ name: "Reader", kind: "interface" });
    expect(index.enclosingDef("pkg/reader.go", 1)).toBeNull();
  });

  test("a file with a syntax error still yields the definitions that parsed", async () => {
    const files = repo({
      "bad.ts": "export function ok() {\n  return 1;\n}\nexport function broken( {\n  const = ;\n",
      "bad.go": "package p\n\nfunc Fine() int {\n\treturn 1\n}\n\nfunc Broken( {\n",
    });
    const index = await buildIndex(root, files);
    expect(index.defsByName.get("ok")).toMatchObject([{ file: "bad.ts", startLine: 1, endLine: 3 }]);
    expect(index.defsByName.get("Fine")).toMatchObject([{ file: "bad.go", startLine: 3, endLine: 5 }]);
    expect(index.errorFiles.sort()).toEqual(["bad.go", "bad.ts"]);
  });

  test("skips unsupported files, files over 512 KB, minified files and unreadable ones, and says why", async () => {
    const files = repo({
      "a.py": "def f(): pass\n",
      "big.ts": `export const big = "${"x".repeat(512 * 1024)}";\n`,
      "dist/app.min.js": "function m(){}",
      "ok.ts": "export const fine = 1;\n",
    });
    const index = await buildIndex(root, [...files, "gone.ts"]);
    expect([...index.defsByName.keys()]).toEqual(["fine"]);
    expect(Object.fromEntries(index.skipped.map((s) => [s.file, s.reason]))).toEqual({
      "big.ts": "over 524288 bytes",
      "dist/app.min.js": "minified",
      "gone.ts": "unreadable",
    });
  });

  test("stops at the time budget and marks the index truncated", async () => {
    const files = repo({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n", "c.ts": "export const c = 1;\n" });
    let t = 0;
    const index = await buildIndex(root, files, { timeBudgetMs: 10, now: () => (t += 6) });
    expect(index.truncated).toBe(true);
    expect(index.parsed).toBeLessThan(3);
    expect(index.parsed).toBeGreaterThan(0);
  });

  test("never throws when the runtime cannot load: an empty index with the reason", async () => {
    const { resetParserForTests } = await import("./parser.ts");
    resetParserForTests({ vendorDir: "/nonexistent/vendor" });
    try {
      const index = await buildIndex(root, repo(TS_REPO));
      expect(index.defsByName.size).toBe(0);
      expect(index.failures.length).toBeGreaterThan(0);
    } finally {
      resetParserForTests();
    }
  });
});
