import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { buildIndex } from "../syntax/index.ts";
import { resolveModuleFiles, resolveName } from "./resolve.ts";
import { GO_FILES, TS_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
async function indexOf(files: Record<string, string>) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  return buildIndex(repo.root, repo.files);
}

describe("resolveName in Go", () => {
  test("finds a helper in another file of the same package", async () => {
    const index = await indexOf(GO_FILES);
    expect(resolveName(index, "capText", null, "pkg/store/store.go")).toMatchObject({ def: { file: "pkg/store/util.go" } });
  });

  test("prefers the same file, then the package, over a same-named definition elsewhere", async () => {
    const index = await indexOf({ ...GO_FILES, "other/util.go": "package other\n\nfunc capText(b string) string {\n\treturn b\n}\n" });
    expect(resolveName(index, "capText", null, "pkg/store/store.go")).toMatchObject({ def: { file: "pkg/store/util.go" } });
    expect(resolveName(index, "capText", null, "other/util.go")).toMatchObject({ def: { file: "other/util.go" } });
  });

  test("resolves a package-qualified call through the import path and drops the standard library", async () => {
    const index = await indexOf(GO_FILES);
    expect(resolveName(index, "Redact", "ks", "pkg/runner/runner.go")).toMatchObject({ def: { name: "Redact", container: "Store" } });
    const qualified = await indexOf({
      ...GO_FILES,
      "pkg/runner/b.go": 'package runner\n\nimport "example.com/app/pkg/store"\n\nfunc B() { store.Free() }\n',
      "pkg/store/free.go": "package store\n\nfunc Free() {}\n",
    });
    expect(resolveName(qualified, "Free", "store", "pkg/runner/b.go")).toMatchObject({ def: { file: "pkg/store/free.go" } });
  });

  test("regression guard: a Go package-qualified call resolves through its namespace import even when a method of that name exists elsewhere", async () => {
    const index = await indexOf({
      "pkg/store/store.go": "package store\n\nfunc Get(key string) string { return key }\n",
      "pkg/cache/cache.go": "package cache\n\ntype Cache struct{}\n\nfunc (c *Cache) Get(key string) string { return key }\n",
      "app/main.go": 'package app\n\nimport "example.com/app/pkg/store"\n\nfunc Run() {\n\tstore.Get("k")\n}\n',
    });
    expect(resolveName(index, "Get", "store", "app/main.go")).toMatchObject({ def: { file: "pkg/store/store.go" } });
  });

  test("a call through an imported standard-library package never resolves to a same-named definition in the repository", async () => {
    const index = await indexOf({
      "app/main.go": 'package app\n\nimport "fmt"\n\nfunc Run() {\n\tfmt.Println("x")\n}\n',
      "log/log.go": "package log\n\nfunc Println(text string) {}\n",
    });
    expect(resolveName(index, "Println", null, "app/main.go")).toMatchObject({ def: { file: "log/log.go" } });
    expect(resolveName(index, "Println", "fmt", "app/main.go")).toBeNull();
  });

  test("narrows a method call by the receiver type when it is known", async () => {
    const files = {
      "p/a.go": "package p\n\ntype A struct{}\n\nfunc (a *A) Run() {}\n",
      "p/b.go": "package p\n\ntype B struct{}\n\nfunc (b *B) Run() {}\n\ntype Holder struct {\n\tb *B\n}\n",
      "p/c.go": "package p\n\nfunc use() {}\n",
    };
    const index = await indexOf(files);
    expect(resolveName(index, "Run", "x", "p/c.go")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "B" }] });
    expect(resolveName(index, "Run", "x", "p/c.go", { types: { x: "B" } })).toMatchObject({ def: { container: "B" } });
    expect(resolveName(index, "Run", "h.b", "p/c.go")).toMatchObject({ def: { container: "B" } });
  });

  test("a method call on a receiver of unknown type is never resolved to the one same-named method of the repository", async () => {
    const index = await indexOf({
      "a/e.go":
        'package a\n\ntype MyErr struct{}\n\nfunc (m *MyErr) Encode() string {\n\treturn ""\n}\n\nfunc (m *MyErr) Error() string {\n\treturn ""\n}\n',
      "b/use.go": "package b\n\nfunc Use() {}\n",
    });
    expect(resolveName(index, "Encode", "err", "b/use.go")).toMatchObject({ ambiguous: [{ container: "MyErr" }] });
    // `Error` is a standard-library member: with no candidate in this package it is not asked about at all.
    expect(resolveName(index, "Error", "err", "b/use.go")).toBeNull();
    expect(resolveName(index, "Error", "err", "b/use.go", { types: { err: "MyErr" } })).toMatchObject({ def: { container: "MyErr" } });
  });

  test("a member call on a receiver of unknown type is ambiguous across containers even when one is in the same file or package", async () => {
    const index = await indexOf({
      "p/a.go": "package p\n\ntype A struct{}\n\nfunc (A) Run() {}\n\nfunc Use(b *B) {\n\tb.Run()\n}\n",
      "p/b.go": "package p\n\ntype B struct{}\n\nfunc (B) Run() {}\n",
    });
    expect(resolveName(index, "Run", "b", "p/a.go")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "B" }] });
    expect(resolveName(index, "Run", "b", "p/a.go", { types: { b: "B" } })).toMatchObject({ def: { container: "B", file: "p/b.go" } });
    expect(resolveName(index, "Run", "b", "p/b.go")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "B" }] });
  });

  test("falls back to a unique global definition, and reports several as ambiguous", async () => {
    const index = await indexOf({
      "a/x.go": "package a\n\nfunc Only() {}\nfunc Twice() {}\n",
      "b/y.go": "package b\n\nfunc Twice() {}\n",
      "c/z.go": "package c\n\nfunc Use() {}\n",
    });
    expect(resolveName(index, "Only", null, "c/z.go")).toMatchObject({ def: { file: "a/x.go" } });
    expect(resolveName(index, "Twice", null, "c/z.go")).toMatchObject({ ambiguous: [{ file: "a/x.go" }, { file: "b/y.go" }] });
    expect(resolveName(index, "Missing", null, "c/z.go")).toBeNull();
  });
});

describe("resolveName in TypeScript", () => {
  test("follows a relative import with extension guessing", async () => {
    const index = await indexOf({ ...TS_FILES, "src/other/math.ts": "export function double(n: number) { return n; }\n" });
    expect(resolveName(index, "double", null, "src/service.ts")).toMatchObject({ def: { file: "src/math.ts" } });
  });

  test("resolves index files, .js specifiers and renamed imports", async () => {
    const index = await indexOf({
      "src/lib/index.ts": "export function real() {}\n",
      "src/util.ts": "export const u = 1;\n",
      "src/app.ts": 'import { real as alias } from "./lib";\nimport { u } from "./util.js";\n',
    });
    expect(resolveModuleFiles(index, "src/app.ts", "./lib")).toEqual(["src/lib/index.ts"]);
    expect(resolveModuleFiles(index, "src/app.ts", "./util.js")).toEqual(["src/util.ts"]);
    expect(resolveName(index, "alias", null, "src/app.ts")).toMatchObject({ def: { name: "real" } });
  });

  test("resolves a workspace package best effort and never a builtin", async () => {
    const index = await indexOf({
      "packages/core/src/index.ts": "export function core() {}\n",
      "packages/core/src/other.ts": "export function core2() {}\n",
      "apps/web/src/main.ts": 'import { core } from "@acme/core";\nimport { readFileSync } from "node:fs";\n',
    });
    expect(resolveModuleFiles(index, "apps/web/src/main.ts", "@acme/core")).toEqual(["packages/core/src/index.ts"]);
    expect(resolveModuleFiles(index, "apps/web/src/main.ts", "node:fs")).toEqual([]);
    expect(resolveName(index, "core", null, "apps/web/src/main.ts")).toMatchObject({ def: { file: "packages/core/src/index.ts" } });
  });

  test("an explicit import of an external module stops resolution instead of falling to a same-named definition", async () => {
    const index = await indexOf({
      "src/app.ts":
        'import { readFileSync } from "node:fs";\nimport fs from "node:fs";\nimport { debounce } from "lodash";\n\nexport function run() {\n  readFileSync("x");\n  fs.readFileSync("y");\n  debounce(run);\n}\n',
      "src/fake.ts": "export function readFileSync() {}\nexport function debounce() {}\nexport function query() {}\n",
      "packages/core/src/index.ts": "export function core() {}\n",
    });
    expect(resolveName(index, "readFileSync", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "readFileSync", "fs", "src/app.ts")).toBeNull();
    expect(resolveName(index, "debounce", null, "src/app.ts")).toBeNull();
  });

  test("with no config, an @/ import falls through to the unique global definition; an external or undeclared scoped one does not", async () => {
    const index = await indexOf({
      "src/app.ts":
        'import { util } from "@/lib/util";\nimport { Button } from "@acme/ui";\nimport { readFileSync } from "node:fs";\nimport { debounce } from "lodash";\nimport { query } from "@anthropic-ai/sdk";\nimport { core } from "@acme/core";\n\nexport function run() {\n  util();\n  Button();\n  readFileSync("x");\n  debounce(run);\n  query();\n  core();\n}\n',
      "src/lib/util.ts": "export function util() {}\n",
      "packages/design-system/src/button.ts": "export function Button() {}\n",
      "src/fake.ts": "export function readFileSync() {}\nexport function debounce() {}\nexport function query() {}\n",
      "packages/core/src/index.ts": "export function core() {}\n",
    });
    expect(resolveName(index, "util", null, "src/app.ts")).toMatchObject({ def: { file: "src/lib/util.ts" } });
    expect(resolveName(index, "Button", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "query", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "core", null, "src/app.ts")).toMatchObject({ def: { file: "packages/core/src/index.ts" } });
    expect(resolveName(index, "readFileSync", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "debounce", null, "src/app.ts")).toBeNull();
  });

  test("a workspace package resolves by the name its package.json declares, whatever its directory is called", async () => {
    const index = await indexOf({
      "packages/design-system/package.json": '{ "name": "@acme/ui" }',
      "packages/design-system/src/index.ts": "export function Button() {}\n",
      "packages/design-system/src/forms/input.ts": "export function Input() {}\n",
      "src/fake.ts": "export function query() {}\n",
      "src/app.ts":
        'import { Button } from "@acme/ui";\nimport { Input } from "@acme/ui/forms/input";\nimport { query } from "@anthropic-ai/sdk";\n\nexport function run() {\n  Button();\n  Input();\n  query();\n}\n',
    });
    expect(resolveModuleFiles(index, "src/app.ts", "@acme/ui")).toEqual(["packages/design-system/src/index.ts"]);
    expect(resolveModuleFiles(index, "src/app.ts", "@acme/ui/forms/input")).toEqual(["packages/design-system/src/forms/input.ts"]);
    expect(resolveName(index, "Button", null, "src/app.ts")).toMatchObject({ def: { file: "packages/design-system/src/index.ts" } });
    expect(resolveName(index, "query", null, "src/app.ts")).toBeNull();
  });

  test("a tsconfig paths alias resolves, and the config may carry comments and trailing commas", async () => {
    const index = await indexOf({
      "tsconfig.json":
        '{\n  // aliases\n  "compilerOptions": {\n    /* base */\n    "baseUrl": ".",\n    "paths": {\n      "@utils/*": ["src/utils/*"],\n      "@cfg": ["src/config.ts",],\n    },\n  },\n}\n',
      "src/utils/format.ts": "export function format() {}\n",
      "src/config.ts": "export function config() {}\n",
      "src/app.ts": 'import { format } from "@utils/format";\nimport { config } from "@cfg";\n',
    });
    expect(resolveModuleFiles(index, "src/app.ts", "@utils/format")).toEqual(["src/utils/format.ts"]);
    expect(resolveModuleFiles(index, "src/app.ts", "@cfg")).toEqual(["src/config.ts"]);
    expect(resolveName(index, "format", null, "src/app.ts")).toMatchObject({ def: { file: "src/utils/format.ts" } });
  });

  test("a tsconfig that does not parse is skipped, and externals stay external next to same-named definitions", async () => {
    const index = await indexOf({
      "tsconfig.json": "{ not json",
      "package.json": '{ "name": "app" }',
      "src/fake.ts": "export function debounce() {}\nexport function query() {}\nexport function readFileSync() {}\n",
      "src/lodash/index.ts": "export function map() {}\n",
      "src/app.ts":
        'import { debounce } from "lodash";\nimport { query } from "@anthropic-ai/sdk";\nimport { readFileSync } from "node:fs";\n',
    });
    expect(index.modules.aliases).toEqual([]);
    expect(resolveName(index, "query", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "readFileSync", null, "src/app.ts")).toBeNull();
    expect(resolveModuleFiles(index, "src/app.ts", "node:fs")).toEqual([]);
  });

  test("a catch-all * alias that finds no file does not make an external package local", async () => {
    const index = await indexOf({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "*": ["src/types/*"] } } }',
      "src/types/env.ts": "export type Env = string;\n",
      "src/fake.ts": "export function debounce() {}\nexport function query() {}\n",
      "src/app.ts": 'import { debounce } from "lodash";\nimport { query } from "@anthropic-ai/sdk";\nimport type { Env } from "env";\n',
    });
    expect(resolveName(index, "debounce", null, "src/app.ts")).toBeNull();
    expect(resolveName(index, "query", null, "src/app.ts")).toBeNull();
    expect(resolveModuleFiles(index, "src/app.ts", "env")).toEqual(["src/types/env.ts"]);
  });

  test("a default-imported module qualifier resolves in the imported file even when a method of that name exists elsewhere", async () => {
    const index = await indexOf({
      "src/store.ts": "export function get() {}\nexport default { get };\n",
      "src/cache.ts": "export class Cache {\n  get() {}\n}\n",
      "src/app.ts": 'import store from "./store";\n\nexport function run() {\n  store.get();\n}\n',
    });
    expect(resolveName(index, "get", "store", "src/app.ts")).toMatchObject({ def: { file: "src/store.ts" } });
  });

  test("an import that does resolve to a repository file still resolves, and a name that is not imported still falls back", async () => {
    const index = await indexOf({
      "src/app.ts": 'import { helper } from "./lib";\n\nexport function run() {\n  helper();\n  other();\n}\n',
      "src/lib.ts": "export function helper() {}\n",
      "src/elsewhere.ts": "export function other() {}\n",
    });
    expect(resolveName(index, "helper", null, "src/app.ts")).toMatchObject({ def: { file: "src/lib.ts" } });
    expect(resolveName(index, "other", null, "src/app.ts")).toMatchObject({ def: { file: "src/elsewhere.ts" } });
  });

  test("this resolves to the class around the call when the line is given", async () => {
    const index = await indexOf({
      "src/a.ts": "export class A {\n  run() {}\n  go() {\n    this.run();\n  }\n}\n",
      "src/b.ts": "export class B {\n  run() {}\n  go() {\n    this.run();\n  }\n}\n",
    });
    expect(resolveName(index, "run", "this", "src/b.ts", { line: 4 })).toMatchObject({ def: { file: "src/b.ts", container: "B" } });
    expect(resolveName(index, "run", "this", "src/b.ts")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "B" }] });
  });

  test("never resolves a global's member to a repository method", async () => {
    const index = await indexOf({ "src/a.ts": "export class L {\n  log() {}\n}\nconsole.log(1);\n" });
    expect(resolveName(index, "log", "console", "src/a.ts")).toBeNull();
  });
});

describe("resolveName in Go: members of standard-library types on an untyped receiver", () => {
  test("cmd.Stdin, cmd.Dir, cmd.Run and buf.String resolve to nothing when the same names exist only in another package", async () => {
    const index = await indexOf({
      "a/t.go":
        'package a\n\ntype Config struct {\n\tDir string\n\tStdin string\n}\n\nfunc (Config) Run() {}\n\ntype Buf struct{}\n\nfunc (Buf) String() string {\n\treturn ""\n}\n',
      "b/use.go": "package b\n\nfunc Use() {}\n",
    });
    expect(resolveName(index, "Stdin", "cmd", "b/use.go")).toBeNull();
    expect(resolveName(index, "Dir", "cmd", "b/use.go")).toBeNull();
    expect(resolveName(index, "Run", "cmd", "b/use.go")).toBeNull();
    expect(resolveName(index, "String", "buf", "b/use.go")).toBeNull();
  });

  test("s.Run() with the receiver typed as Runner resolves to Runner.Run, even in another package", async () => {
    const index = await indexOf({
      "a/r.go": "package a\n\ntype Runner struct{}\n\nfunc (Runner) Run() {}\n",
      "b/use.go": "package b\n\nfunc Use() {}\n",
    });
    expect(resolveName(index, "Run", "s", "b/use.go", { types: { s: "Runner" } })).toMatchObject({
      def: { container: "Runner", file: "a/r.go" },
    });
  });

  test("a Run with a candidate in the same package is not dropped, even when another package has one too", async () => {
    const index = await indexOf({
      "p/a.go": "package p\n\ntype A struct{}\n\nfunc (A) Run() {}\n\nfunc Use(s *A) {\n\ts.Run()\n}\n",
      "q/o.go": "package q\n\ntype Q struct{}\n\nfunc (Q) Run() {}\n",
    });
    expect(resolveName(index, "Run", "s", "p/a.go")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "Q" }] });
  });
});

describe("resolveName: struct fields and built-in members never become candidates", () => {
  test("excludeFields drops struct fields so multi-struct fields are neither uses nor ambiguous", async () => {
    const index = await indexOf({
      "pkg/a.go": "package pkg\n\ntype A struct {\n\tStage string\n}\n",
      "pkg/b.go": "package pkg\n\ntype B struct {\n\tStage string\n}\n",
      "pkg/c.go": "package pkg\n\nfunc Use(x any) {\n\t_ = x\n}\n",
    });
    expect(resolveName(index, "Stage", "x", "pkg/c.go")).toMatchObject({ ambiguous: [{ container: "A" }, { container: "B" }] });
    expect(resolveName(index, "Stage", "x", "pkg/c.go", { excludeFields: false })).toMatchObject({ ambiguous: [{}, {}] });
    expect(resolveName(index, "Stage", "x", "pkg/c.go", { excludeFields: true })).toBeNull();
  });

  test("excludeFields keeps a package-qualified function value and a typed method", async () => {
    const index = await indexOf({
      "pkg/h.go": "package pkg\n\ntype S struct {\n\tOnError func()\n}\n\nfunc (S) Fire() {}\n\nfunc DefaultHandler() {}\n",
      "app/m.go": 'package app\n\nimport "example.com/app/pkg"\n\nfunc Run() {\n\tpkg.DefaultHandler()\n}\n',
    });
    expect(resolveName(index, "OnError", "cfg", "app/m.go", { excludeFields: true })).toBeNull();
    expect(resolveName(index, "DefaultHandler", "pkg", "app/m.go", { excludeFields: true })).toMatchObject({
      def: { name: "DefaultHandler" },
    });
    expect(resolveName(index, "Fire", "s", "app/m.go", { excludeFields: true, types: { s: "S" } })).toMatchObject({
      def: { container: "S" },
    });
  });

  test("database/sql untyped members resolve to nothing outside the package", async () => {
    const index = await indexOf({
      "pkg/other/db.go":
        "package other\n\ntype FakeDB struct{}\n\nfunc (FakeDB) QueryContext() {}\n\nfunc (FakeDB) Scan() {}\n\nfunc (FakeDB) Commit() {}\n",
      "pkg/app/app.go": "package app\n\nfunc Use() {}\n",
    });
    for (const name of [
      "Query", "QueryContext", "QueryRow", "QueryRowContext", "Exec", "ExecContext", "Next", "Scan",
      "Begin", "BeginTx", "Commit", "Rollback", "Prepare", "PrepareContext",
    ]) {
      const withMember = await indexOf({
        "pkg/other/db.go": `package other\n\ntype FakeDB struct{}\n\nfunc (FakeDB) ${name}() {}\n`,
        "pkg/app/app.go": "package app\n\nfunc Use() {}\n",
      });
      expect(resolveName(withMember, name, "db", "pkg/app/app.go")).toBeNull();
    } // prettier-ignore
    expect(resolveName(index, "QueryContext", "db", "pkg/app/app.go")).toBeNull();
    expect(resolveName(index, "Scan", "rows", "pkg/app/app.go")).toBeNull();
    const typed = await indexOf({
      "pkg/other/db.go": "package other\n\ntype MyStore struct{}\n\nfunc (MyStore) QueryContext() {}\n",
      "pkg/app/app.go": "package app\n\nfunc Use() {}\n",
    });
    expect(resolveName(typed, "QueryContext", "db", "pkg/app/app.go", { types: { db: "MyStore" } })).toMatchObject({
      def: { container: "MyStore" },
    });
  });

  const tsFiles = {
    "src/unrelated.ts": "export class Other {\n  join() {}\n  find() {}\n  push() {}\n  focus() {}\n}\n",
    "src/store.ts": "export class Store {\n  find() {}\n}\n",
    "src/plain.ts": "export const plain = 1;\n",
    "src/app.ts": 'import { Store } from "./store";\n\nexport function run() {\n  return Store;\n}\n',
  };

  test("TS common untyped members drop unrelated candidates but keep imported or typed ones", async () => {
    const index = await indexOf(tsFiles);
    for (const [name, qualifier] of [["join", "arr"], ["find", "arr"], ["push", "arr"], ["focus", "el"]] as const)
      expect(resolveName(index, name, qualifier, "src/plain.ts")).toBeNull();
    // `Store` is imported by app.ts, so `store.find` keeps the imported class among its candidates.
    expect(resolveName(index, "find", "store", "src/app.ts")).toMatchObject({ ambiguous: [{ container: "Other" }, { container: "Store" }] });
    expect(resolveName(index, "find", "s", "src/app.ts", { types: { s: "Store" } })).toMatchObject({
      def: { container: "Store", file: "src/store.ts" },
    });
  }); // prettier-ignore

  test("qualified TS call does not treat unimported top-level functions as ambiguous candidates", async () => {
    const index = await indexOf({
      "src/a.ts": "export function customOp() {}\n",
      "src/b.ts": "export function customOp() {}\n",
      "src/app.ts": "export function run(obj: unknown) {\n  return obj;\n}\n",
    });
    expect(resolveName(index, "customOp", "obj", "src/app.ts", { refKind: "call" })).toBeNull();
    expect(resolveName(index, "customOp", "obj", "src/app.ts")).toMatchObject({ ambiguous: [{}, {}] });
  });

  test("a qualified TS call still reaches a top-level function in the same file or an imported file", async () => {
    const index = await indexOf({
      "src/lib.ts": "export function sharedOp() {}\n",
      "src/other.ts": "export function sharedOp() {}\n",
      "src/app.ts":
        'import { sharedOp } from "./lib";\n\nfunction localOp() {}\n\nexport function run(obj: unknown) {\n  return [obj, sharedOp, localOp];\n}\n',
    });
    expect(resolveName(index, "localOp", "obj", "src/app.ts", { refKind: "call" })).toMatchObject({ def: { file: "src/app.ts" } });
    expect(resolveName(index, "sharedOp", "obj", "src/app.ts", { refKind: "call" })).toMatchObject({ def: { file: "src/lib.ts" } });
  });
});
