import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { readHeadLines } from "../evidence.ts";
import { buildIndex } from "../syntax/index.ts";
import { buildContextGraph, type ContextGraphInput, EXTERNAL_TYPE, goLocalTypes, skeletonOf } from "./build.ts";
import type { Resolver } from "./resolve.ts";
import { GO_DIFF, GO_FILES, TS_DIFF, TS_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
async function graphOf(files: Record<string, string>, diff: string, extra: Partial<ContextGraphInput> = {}) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  const index = await buildIndex(repo.root, repo.files);
  return buildContextGraph({ index, diff, readFile: (f) => readHeadLines(repo.root, f), ...extra });
}

describe("buildContextGraph for Go", () => {
  test("records the changed method, its receiver, who holds the lock and who does not", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    expect(graph.symbols).toHaveLength(1);
    const redact = graph.symbols[0]!;
    expect(redact).toMatchObject({
      name: "Redact",
      kind: "method",
      container: "Store",
      signature: "func (s *Store) Redact(text string) string {",
      file: "pkg/store/store.go",
      startLine: 22,
      endLine: 27,
      changedLines: [24],
      provenance: "ast",
    });
    expect(redact.receiver).toMatchObject({ name: "Store", kind: "struct", startLine: 5, endLine: 8 });
    expect(redact.receiver!.fields.map((f) => [f.name, f.typeText, f.lock !== null])).toEqual([
      ["mu", "sync.Mutex", true],
      ["keys", "map[string]string", false],
    ]);
    expect(redact.receiver!.fields[0]!.lock).toEqual({
      heldBy: [
        { method: "Get", line: 17 },
        { method: "Set", line: 11 },
      ],
      changedHolds: null,
      changedUses: ["keys"],
      provenance: "ast",
    });
  });

  test("a changed method that never names a field the lock holders use has no guarded use", async () => {
    const files = {
      ...GO_FILES,
      "pkg/store/store.go": GO_FILES["pkg/store/store.go"]!.replace(
        "\tfor k := range s.keys {\n\t\ttext = capText(text, len(k))\n\t}\n\treturn text",
        "\treturn capText(text, 3)",
      ),
    };
    const diff = [
      "+++ b/pkg/store/store.go",
      "@@ -22,2 +22,2 @@",
      " func (s *Store) Redact(text string) string {",
      "+\treturn capText(text, 3)",
    ].join("\n");
    const redact = (await graphOf(files, diff)).symbols[0]!;
    expect(redact.receiver!.fields[0]!.lock).toMatchObject({
      changedHolds: null,
      changedUses: [],
      heldBy: [{ method: "Get" }, { method: "Set" }],
    });
  });

  test("resolves the helper in another file and carries its body, skipping the standard library", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    const redact = graph.symbols[0]!;
    expect(redact.uses.map((u) => [u.name, u.file, u.startLine, u.endLine, u.provenance])).toEqual([
      ["capText", "pkg/store/util.go", 3, 8, "ast"],
    ]);
    expect(redact.uses[0]!.body).toEqual([
      "func capText(b string, n int) string {",
      "\tif len(b) > n {",
      "\t\treturn b[:n]",
      "\t}",
      "\treturn b",
      "}",
    ]);
    expect(redact.ambiguous).toEqual([]);
  });

  test("lists callers production first, then the test, and the tests naming the symbol", async () => {
    const redact = (await graphOf(GO_FILES, GO_DIFF)).symbols[0]!;
    expect(redact.callers.total).toBe(2);
    expect(redact.callers.shown.map((c) => [c.file, c.line, c.test, c.snippet])).toEqual([
      ["pkg/runner/runner.go", 6, false, "return ks.Redact(out)"],
      ["pkg/store/store_test.go", 7, true, 'if s.Redact("a") != "a" {'],
    ]);
    expect(redact.tests).toMatchObject([{ name: "TestRedact", file: "pkg/store/store_test.go", line: 5 }]);
  });

  test("marks the changed method as holding the lock when it locks it", async () => {
    const files = {
      ...GO_FILES,
      "pkg/store/store.go": GO_FILES["pkg/store/store.go"]!.replace("\tfor k := range", "\ts.mu.Lock()\n\tfor k := range"),
    };
    const diff = [
      "+++ b/pkg/store/store.go",
      "@@ -22,2 +22,3 @@",
      " func (s *Store) Redact(text string) string {",
      "+\ts.mu.Lock()",
      " \tfor k := range s.keys {",
    ].join("\n");
    const redact = (await graphOf(files, diff)).symbols[0]!;
    expect(redact.receiver!.fields[0]!.lock).toMatchObject({ changedHolds: { line: 23 }, heldBy: [{ method: "Get" }, { method: "Set" }] });
  });
});

describe("buildContextGraph for TypeScript", () => {
  test("resolves an imported function, lists the class fields, callers and tests", async () => {
    const graph = await graphOf(TS_FILES, TS_DIFF);
    expect(graph.symbols).toHaveLength(1);
    const add = graph.symbols[0]!;
    expect(add).toMatchObject({ name: "add", container: "Service", signature: "add(n: number) {", changedLines: [6] });
    expect(add.receiver).toMatchObject({ name: "Service", kind: "class" });
    expect(add.receiver!.fields.map((f) => [f.name, f.lock])).toEqual([["total", null]]);
    expect(add.uses.map((u) => [u.name, u.file])).toEqual([["double", "src/math.ts"]]);
    expect(add.callers.shown.map((c) => [c.file, c.line, c.test])).toEqual([
      ["src/service.ts", 12, false],
      ["src/service.test.ts", 5, true],
    ]);
    expect(add.tests.map((t) => [t.name, t.file])).toEqual([["service.test.ts", "src/service.test.ts"]]);
  });
});

describe("caps and limits", () => {
  test("cuts a used body to 40 lines and every line to 160 characters", async () => {
    const body = Array.from({ length: 60 }, (_, i) => `  const v${i} = ${"x".repeat(200)};`);
    const files = {
      "src/big.ts": ["export function big() {", ...body, "}", ""].join("\n"),
      "src/main.ts": 'import { big } from "./big";\nexport function main() {\n  return big();\n}\n',
    };
    const diff = "+++ b/src/main.ts\n@@ -3,1 +3,1 @@\n-  return 1;\n+  return big();";
    const use = (await graphOf(files, diff)).symbols[0]!.uses[0]!;
    expect(use.body).toHaveLength(40);
    expect(use.bodyCut).toBe(true);
    expect(Math.max(...use.body.map((l) => l.length))).toBe(160);
  });

  const hotRepo = (references: number) => {
    const callers = Array.from({ length: references - 1 }, (_, i) => `export const c${i} = () => hot();`).join("\n");
    return {
      "src/hot.ts": "export function hot() {\n  return 1;\n}\n",
      "src/callers.ts": `import { hot } from "./hot";\n${callers}\n`,
      "src/hot.test.ts": 'import { hot } from "./hot";\ntest("hot", () => hot());\n',
    };
  };
  const hotDiff = "+++ b/src/hot.ts\n@@ -2,1 +2,1 @@\n-  return 0;\n+  return 1;";

  test("drops callers and tests for a name with exactly 50 references repo-wide", async () => {
    const hot = (await graphOf(hotRepo(50), hotDiff)).symbols[0]!;
    expect(hot.callers).toEqual({ total: 0, shown: [], commonName: 50 });
    expect(hot.tests).toEqual([]);
  });

  test("keeps a name with exactly 49 references and caps the callers shown at 6", async () => {
    const hot = (await graphOf(hotRepo(49), hotDiff)).symbols[0]!;
    expect(hot.callers.total).toBe(49);
    expect(hot.callers.shown).toHaveLength(6);
    expect(hot.callers.commonName).toBeNull();
    expect(hot.tests).not.toEqual([]);
  });

  test("keeps the changed symbols to the cap and counts the rest", async () => {
    const defs = Array.from({ length: 4 }, (_, i) => `export function f${i}() {\n  return ${i};\n}\n`).join("");
    const diff = [
      "+++ b/src/many.ts",
      "@@ -0,0 +1,12 @@",
      ...defs
        .trimEnd()
        .split("\n")
        .map((l) => `+${l}`),
    ].join("\n");
    const graph = await graphOf({ "src/many.ts": defs }, diff, { caps: { symbols: 3 } });
    expect(graph.symbols.map((s) => s.name)).toEqual(["f0", "f1", "f2"]);
    expect(graph.symbolsOmitted).toBe(1);
    expect(graph.omittedFiles).toEqual(["src/many.ts"]);
  });

  test("names the file of the changed symbols past the cap, and none when nothing was cut", async () => {
    const def = (name: string) => `export function ${name}() {\n  return 1;\n}\n`;
    const patch = (file: string, text: string) => {
      const rows = text.trimEnd().split("\n");
      return [`+++ b/${file}`, `@@ -0,0 +1,${rows.length} @@`, ...rows.map((l) => `+${l}`)].join("\n");
    };
    const a = def("fa");
    const b = def("fb");
    const diff = `${patch("src/a.ts", a)}\n${patch("src/b.ts", b)}`;
    const cut = await graphOf({ "src/a.ts": a, "src/b.ts": b }, diff, { caps: { symbols: 1 } });
    expect(cut.symbols).toHaveLength(1);
    expect(cut.symbolsOmitted).toBe(1);
    const kept = cut.symbols[0]!.file;
    expect(cut.omittedFiles).toEqual([kept === "src/a.ts" ? "src/b.ts" : "src/a.ts"]);
    const whole = await graphOf({ "src/a.ts": a, "src/b.ts": b }, diff);
    expect(whole.symbolsOmitted).toBe(0);
    expect(whole.omittedFiles).toEqual([]);
  });
});

describe("a call on a parameter of the changed function", () => {
  const files = {
    "p/a.go": "package p\n\ntype A struct{}\n\nfunc (A) Run() {}\n\nfunc Use(x int, a, b *B) {\n\tb.Run()\n}\n",
    "p/b.go": "package p\n\ntype B struct{}\n\nfunc (B) Run() {}\n",
  };

  test("is typed by the signature, so a same-file method of another type is not taken", async () => {
    const graph = await graphOf(files, "+++ b/p/a.go\n@@ -8,1 +8,1 @@\n-\tb.Walk()\n+\tb.Run()");
    expect(graph.symbols[0]!.uses.map((u) => [u.name, u.file])).toEqual([["Run", "p/b.go"]]);
  });
});

describe("a definition the diff removed whole", () => {
  test("is listed as removed, and the definition after it is not a changed symbol", async () => {
    const files = { "p/a.go": "package p\n\nfunc Survives() {\n\tdo()\n}\n" };
    const graph = await graphOf(
      files,
      ["+++ b/p/a.go", "@@ -2,3 +2,2 @@", " ", "-func Deleted() {}", " func Survives() {", " \tdo()"].join("\n"),
    );
    expect(graph.symbols).toEqual([]);
    expect(graph.removed).toEqual([{ file: "p/a.go", name: "Deleted", removed: true }]);
  });
});

describe("removed definitions past the symbol cap", () => {
  test("are capped, and the rest is counted in a note", async () => {
    const files = { "p/a.go": "package p\n\nfunc Survives() {\n\tdo()\n}\n" };
    const gone = Array.from({ length: 5 }, (_, i) => `-func Gone${i}() {}`);
    const diff = ["+++ b/p/a.go", "@@ -2,7 +2,2 @@", " ", ...gone, " func Survives() {", " \tdo()"].join("\n");
    const graph = await graphOf(files, diff, { caps: { symbols: 2 } });
    expect(graph.removed.map((r) => r.name)).toEqual(["Gone0", "Gone1"]);
    expect(graph.notes).toContain("3 more removed symbols not shown");
  });
});

describe("a call to a same-named definition", () => {
  const files = {
    "srv/db.go": "package srv\n\ntype DB struct{}\n\nfunc (d *DB) Close() error {\n\treturn nil\n}\n",
    "srv/server.go": "package srv\n\ntype Server struct {\n\tdb *DB\n}\n\nfunc (s *Server) Close() error {\n\treturn s.db.Close()\n}\n",
  };

  test("a wrapper that delegates to another type's method lists the callee", async () => {
    const graph = await graphOf(files, "+++ b/srv/server.go\n@@ -8,1 +8,1 @@\n-\treturn nil\n+\treturn s.db.Close()");
    expect(graph.symbols[0]!.uses.map((u) => [u.name, u.file])).toEqual([["Close", "srv/db.go"]]);
  });

  test("recursion is still not a use", async () => {
    const recursive = { "srv/server.go": "package srv\n\nfunc Walk(n int) int {\n\treturn Walk(n - 1)\n}\n" };
    const graph = await graphOf(recursive, "+++ b/srv/server.go\n@@ -4,1 +4,1 @@\n-\treturn 0\n+\treturn Walk(n - 1)");
    expect(graph.symbols[0]!.uses).toEqual([]);
    expect(graph.symbols[0]!.ambiguous).toEqual([]);
  });
});

describe("ambiguous names and the resolver", () => {
  const files = {
    "a/one.go": "package a\n\nfunc Shared() int {\n\treturn 1\n}\n",
    "b/two.go": "package b\n\nfunc Shared() int {\n\treturn 2\n}\n",
    "c/main.go": "package c\n\nfunc Main() int {\n\treturn Shared()\n}\n",
  };
  const diff = "+++ b/c/main.go\n@@ -4,1 +4,1 @@\n-\treturn 0\n+\treturn Shared()";

  test("lists the candidates only when no resolver is given", async () => {
    const main = (await graphOf(files, diff)).symbols[0]!;
    expect(main.uses).toEqual([]);
    expect(main.ambiguous).toEqual([
      {
        name: "Shared",
        candidates: [
          { file: "a/one.go", line: 3 },
          { file: "b/two.go", line: 3 },
        ],
      },
    ]);
  });

  test("asks the resolver for an ambiguous name and uses its answer, with provenance lsp", async () => {
    const asked: [string, number, number][] = [];
    const resolver: Resolver = {
      async definition(file, line, col) {
        asked.push([file, line, col]);
        return { kind: "local", loc: { file: "b/two.go", line: 3 } };
      },
    };
    const main = (await graphOf(files, diff, { resolver })).symbols[0]!;
    expect(asked).toEqual([["c/main.go", 4, 8]]);
    expect(main.uses.map((u) => [u.name, u.file, u.provenance])).toEqual([["Shared", "b/two.go", "lsp"]]);
    expect(main.ambiguous).toEqual([]);
  });

  test("asks about the column of the reference itself, not of the first occurrence of the name on the line", async () => {
    const lines = { ...files, "c/main.go": "package c\n\nfunc Main() int {\n\treturn Wrap(ReShared) + Shared()\n}\n" };
    const asked: number[] = [];
    const resolver: Resolver = {
      definition: async (_file, _line, col) => (asked.push(col), { kind: "local", loc: { file: "b/two.go", line: 3 } }),
    };
    await graphOf(lines, "+++ b/c/main.go\n@@ -4,1 +4,1 @@\n-\treturn 0\n+\treturn Wrap(ReShared) + Shared()", { resolver });
    expect(asked).toEqual(["\treturn Wrap(ReShared) + Shared()".lastIndexOf("Shared")]);
  });

  test("never asks the resolver about a name the index resolved, and caps the questions", async () => {
    let asked = 0;
    const resolver: Resolver = { definition: async () => (asked++, null) };
    await graphOf(GO_FILES, GO_DIFF, { resolver });
    expect(asked).toBe(0);
    const twice = (name: string) => ({
      [`a/${name}.go`]: `package a\n\nfunc ${name}() {}\n`,
      [`b/${name}.go`]: `package b\n\nfunc ${name}() {}\n`,
    });
    const main = ["package c", "", "func Main() {", "\tP()", "\tQ()", "\tR()", "}", ""].join("\n");
    const many = { ...twice("P"), ...twice("Q"), ...twice("R"), "c/main.go": main };
    const wide = [
      "+++ b/c/main.go",
      "@@ -0,0 +1,7 @@",
      ...main
        .trimEnd()
        .split("\n")
        .map((l) => `+${l}`),
    ].join("\n");
    asked = 0;
    const capped = await graphOf(many, wide, { resolver, caps: { resolverCalls: 2 } });
    expect(asked).toBe(2);
    expect(capped.symbols[0]!.ambiguous.map((a) => a.name)).toEqual(["P", "Q", "R"]);
    expect(capped.notes).toEqual(["language server questions capped at 2"]);
  });

  test("falls back to the candidates when the resolver throws or answers nothing useful", async () => {
    const resolver: Resolver = {
      definition: async () => {
        throw new Error("down");
      },
    };
    const main = (await graphOf(files, diff, { resolver })).symbols[0]!;
    expect(main.ambiguous).toHaveLength(1);
  });
});

describe("struct field selectors", () => {
  const files = {
    "pkg/work/a.go": "package work\n\ntype A struct {\n\tStage string\n}\n\nfunc (A) Sync() error {\n\treturn nil\n}\n",
    "pkg/work/b.go": "package work\n\ntype B struct {\n\tStage string\n}\n\nfunc (B) Sync() error {\n\treturn nil\n}\n",
    "pkg/work/check.go": "package work\n\nfunc Check(a any, b any) error {\n\t_ = a.Stage\n\treturn b.Sync()\n}\n",
  };
  const diff = "+++ b/pkg/work/check.go\n@@ -4,2 +4,2 @@\n-\t_ = 0\n-\treturn nil\n+\t_ = a.Stage\n+\treturn b.Sync()";

  test("struct field selectors do not burn resolver calls or appear as ambiguous", async () => {
    const asked: number[] = [];
    const resolver: Resolver = { definition: async (_file, line) => (asked.push(line), null) };
    const check = (await graphOf(files, diff, { resolver, caps: { resolverCalls: 1 } })).symbols.find((s) => s.name === "Check")!;
    expect(asked).toEqual([5]);
    expect(check.ambiguous.map((a) => a.name)).toEqual(["Sync"]);
  });
});

describe("tier-2 changed symbols", () => {
  const files = {
    "pkg/a/a.go": "package a\n\nfunc Helper() int {\n\treturn 1\n}\n",
    "pkg/b/b.go": "package b\n\nfunc Helper() int {\n\treturn 2\n}\n",
    "pkg/c/c_test.go": "package c\n\nfunc TestFoo() {\n\t_ = Helper()\n}\n",
    "pkg/c/queries.sql.go": "package c\n\nfunc ListItems() int {\n\treturn Helper()\n}\n",
  };
  const diff = [
    "+++ b/pkg/c/c_test.go",
    "@@ -4,1 +4,1 @@",
    "-\t_ = 0",
    "+\t_ = Helper()",
    "+++ b/pkg/c/queries.sql.go",
    "@@ -4,1 +4,1 @@",
    "-\treturn 0",
    "+\treturn Helper()",
  ].join("\n");

  test("test and generated symbols do not expand uses or spend resolver calls", async () => {
    let asked = 0;
    const resolver: Resolver = {
      async definition() {
        asked++;
        return { kind: "local", loc: { file: "pkg/a/a.go", line: 3 } };
      },
    };
    const graph = await graphOf(files, diff, { resolver });
    expect(graph.symbols.map((s) => s.name).sort()).toEqual(["ListItems", "TestFoo"]);
    for (const symbol of graph.symbols) {
      expect(symbol.uses).toEqual([]);
      expect(symbol.ambiguous).toEqual([]);
      expect(symbol.receiver).toBeNull();
      expect(symbol.hop2).toEqual([]);
      expect(symbol.stateWriters).toEqual([]);
      expect(symbol.siblingCallers).toEqual([]);
    }
    expect(asked).toBe(0);
  });
});

describe("ambiguous names the language server answers", () => {
  const files = {
    "a/one.go": "package a\n\nfunc Shared() int {\n\treturn 1\n}\n",
    "b/two.go": "package b\n\nfunc Shared() int {\n\treturn 2\n}\n",
    "c/main.go": "package c\n\nfunc Main() int {\n\treturn Shared()\n}\n",
  };
  const diff = "+++ b/c/main.go\n@@ -4,1 +4,1 @@\n-\treturn 0\n+\treturn Shared()";

  test("a name the server proved external is neither ambiguous nor a use", async () => {
    const resolver: Resolver = {
      async definition() {
        return { kind: "external" };
      },
    };
    const main = (await graphOf(files, diff, { resolver })).symbols[0]!;
    expect(main.ambiguous).toEqual([]);
    expect(main.uses).toEqual([]);
  });

  test("a name the server could not answer falls back to the candidates", async () => {
    const resolver: Resolver = {
      async definition() {
        return null;
      },
    };
    const main = (await graphOf(files, diff, { resolver })).symbols[0]!;
    expect(main.uses).toEqual([]);
    expect(main.ambiguous).toEqual([
      {
        name: "Shared",
        candidates: [
          { file: "a/one.go", line: 3 },
          { file: "b/two.go", line: 3 },
        ],
      },
    ]);
  });
});

describe("goLocalTypes: the local variables of a Go body", () => {
  const exec = [{ module: "os/exec", bindings: [{ local: "exec" }] }];
  const bytes = [{ module: "bytes", bindings: [{ local: "bytes" }] }];

  test("a variable built by a standard-library call is external", () => {
    expect(goLocalTypes(['\tcmd := exec.Command("go", "env")'], exec)).toEqual({ cmd: EXTERNAL_TYPE });
  });

  test("a variable of a composite literal takes the literal's type", () => {
    expect(goLocalTypes(["\ts := &Store{}"], [])).toEqual({ s: "Store" });
  });

  test("a variable of a NewX constructor takes X", () => {
    expect(goLocalTypes(["\ts := NewStore(x)"], [])).toEqual({ s: "Store" });
  });

  test("a var declaration of a standard-library type is external", () => {
    expect(goLocalTypes(["\tvar buf bytes.Buffer"], bytes)).toEqual({ buf: EXTERNAL_TYPE });
  });

  test("a package from a dotted module path does not make its calls external", () => {
    const imports = [{ module: "github.com/x/exec", bindings: [{ local: "exec" }] }];
    expect(goLocalTypes(['\tcmd := exec.Command("go")'], imports)).toEqual({});
  });
});

describe("state writers scoped by the struct that holds the field", () => {
  const goLines = (rows: string[]) => `${rows.join("\n")}\n`;
  const replaceDiff = (file: string, line: number, before: string, after: string) =>
    [`+++ b/${file}`, `@@ -${line},1 +${line},1 @@`, `-${before}`, `+${after}`].join("\n");

  test("stateWriters ignores same-named fields on unrelated structs in other packages", async () => {
    const files = {
      "pkg/auth/catalog.go": goLines([
        "package auth",
        "",
        "type cacheEntry struct {",
        "\tmodTime int64",
        "}",
        "",
        "func check(c cacheEntry) bool {",
        "\tif c.modTime > 0 {",
        "\t\treturn true",
        "\t}",
        "\treturn false",
        "}",
      ]),
      "pkg/other/other.go": goLines([
        "package other",
        "",
        "type binaryIdentity struct {",
        "\tmodTime int64",
        "}",
        "",
        "func probe(prev binaryIdentity) binaryIdentity {",
        "\tif prev.modTime == 0 {",
        "\t\treturn binaryIdentity{modTime: 1}",
        "\t}",
        "\treturn prev",
        "}",
      ]),
    };
    const check = (await graphOf(files, replaceDiff("pkg/auth/catalog.go", 8, "\tif c.modTime > 1 {", "\tif c.modTime > 0 {"))).symbols[0]!;
    expect(check.name).toBe("check");
    expect(check.stateWriters).toEqual([]);
  });

  test("stateWriters keeps writers of the matching struct across packages and skips other struct literals", async () => {
    const files = {
      "pkg/domain/move.go": goLines(["package domain", "", "type SessionVersionMove struct {", "\tAttempts int", "}"]),
      "pkg/store/move_store.go": goLines([
        "package store",
        "",
        'import "example.com/app/pkg/domain"',
        "",
        "func Save() domain.SessionVersionMove {",
        "\treturn domain.SessionVersionMove{Attempts: 1}",
        "}",
      ]),
      "pkg/lifecycle/reactions.go": goLines([
        "package lifecycle",
        "",
        'import "example.com/app/pkg/domain"',
        "",
        "type reactionPayload struct {",
        "\tAttempts int",
        "}",
        "",
        "func Persist(m domain.SessionVersionMove) reactionPayload {",
        "\treturn reactionPayload{",
        "\t\tAttempts: m.Attempts + 1,",
        "\t}",
        "}",
      ]),
      "pkg/mgr/recovery.go": goLines([
        "package mgr",
        "",
        'import "example.com/app/pkg/domain"',
        "",
        "func recoverMove(m domain.SessionVersionMove) bool {",
        "\tif m.Attempts > 0 {",
        "\t\treturn true",
        "\t}",
        "\treturn false",
        "}",
      ]),
    };
    const recovered = (await graphOf(files, replaceDiff("pkg/mgr/recovery.go", 6, "\tif m.Attempts > 1 {", "\tif m.Attempts > 0 {")))
      .symbols[0]!;
    expect(recovered.name).toBe("recoverMove");
    expect(recovered.stateWriters.map((w) => [w.field, w.file, w.writeLine])).toEqual([["Attempts", "pkg/store/move_store.go", 6]]);
  });
});

describe("state writers beyond the typed Go struct", () => {
  const lines = (rows: string[]) => `${rows.join("\n")}\n`;
  const diffAt = (file: string, line: number, before: string, after: string) =>
    [`+++ b/${file}`, `@@ -${line},1 +${line},1 @@`, `-${before}`, `+${after}`].join("\n");

  test("a field promoted from an embedded Go struct still finds its writers", async () => {
    const files = {
      "pkg/rec/rec.go": lines([
        "package rec",
        "",
        "type Record struct {",
        "\tStaleBinary *int",
        "}",
        "",
        "type Wrapper struct {",
        "\tRecord",
        "}",
        "",
        "func check(w Wrapper) bool {",
        "\tif w.StaleBinary == nil {",
        "\t\treturn true",
        "\t}",
        "\treturn false",
        "}",
        "",
        "func clear(r *Record) {",
        "\tr.StaleBinary = nil",
        "}",
      ]),
    };
    const check = (await graphOf(files, diffAt("pkg/rec/rec.go", 12, "\tif w.StaleBinary != nil {", "\tif w.StaleBinary == nil {")))
      .symbols[0]!;
    expect(check.name).toBe("check");
    expect(check.stateWriters.map((w) => [w.field, w.enclosingName, w.writeLine])).toEqual([["StaleBinary", "clear", 19]]);
  });

  test("a Go defined type over a struct and a TypeScript subclass with a multi-line heritage clause keep their writers", async () => {
    const go = {
      "pkg/rec/rec.go": lines([
        "package rec",
        "",
        "type Record struct {",
        "\tStaleBinary *int",
        "}",
        "",
        "type Alias Record",
        "",
        "func check(a Alias) bool {",
        "\tif a.StaleBinary == nil {",
        "\t\treturn true",
        "\t}",
        "\treturn false",
        "}",
        "",
        "func clear(r *Record) {",
        "\tr.StaleBinary = nil",
        "}",
      ]),
    };
    const alias = (await graphOf(go, diffAt("pkg/rec/rec.go", 10, "\tif a.StaleBinary != nil {", "\tif a.StaleBinary == nil {")))
      .symbols[0]!;
    expect(alias.stateWriters.map((w) => w.enclosingName)).toEqual(["clear"]);
    const ts = {
      "src/base.ts": lines(["export class Base {", "  stale: boolean | null = null;", "}"]),
      "src/sub.ts": lines([
        'import { Base } from "./base";',
        "",
        "export class Sub",
        "  extends Base {}",
        "",
        "export function check(rec: Sub) {",
        "  if (rec.stale == null) {",
        "    return 1;",
        "  }",
        "  return 2;",
        "}",
        "",
        "export function mark(rec: Sub) {",
        "  rec.stale = true;",
        "  return rec;",
        "}",
      ]),
    };
    const sub = (await graphOf(ts, diffAt("src/sub.ts", 7, "  if (rec.stale != null) {", "  if (rec.stale == null) {"))).symbols[0]!;
    expect(sub.name).toBe("check");
    expect(sub.stateWriters.map((w) => w.enclosingName)).toEqual(["mark"]);
  });

  test("a typed Go struct that embeds nothing does not borrow a same-named field from another struct", async () => {
    const files = {
      "pkg/rec/rec.go": lines([
        "package rec",
        "",
        "type Wrapper struct {",
        "\tName string",
        "}",
        "",
        "type Other struct {",
        "\tStaleBinary *int",
        "}",
        "",
        "func check(w Wrapper) bool {",
        "\tif w.StaleBinary == nil {",
        "\t\treturn true",
        "\t}",
        "\treturn false",
        "}",
        "",
        "func clear(o *Other) {",
        "\to.StaleBinary = nil",
        "}",
      ]),
    };
    const check = (await graphOf(files, diffAt("pkg/rec/rec.go", 12, "\tif w.StaleBinary != nil {", "\tif w.StaleBinary == nil {")))
      .symbols[0]!;
    expect(check.name).toBe("check");
    expect(check.stateWriters).toEqual([]);
  });

  test("a TypeScript field finds writers in files that import its declaration and ignores other files", async () => {
    const files = {
      "src/types.ts": lines(["export class Rec {", "  stale: boolean | null = null;", "}"]),
      "src/check.ts": lines([
        'import type { Rec } from "./types";',
        "",
        "export function check(rec: Rec) {",
        "  if (rec.stale == null) {",
        "    return 1;",
        "  }",
        "  return 2;",
        "}",
      ]),
      "src/writer.ts": lines([
        'import type { Rec } from "./types";',
        "",
        "export function mark(rec: Rec) {",
        "  rec.stale = true;",
        "  return rec;",
        "}",
      ]),
      "src/other.ts": lines(["export function unrelated(box: { stale: boolean }) {", "  box.stale = false;", "  return box;", "}"]),
    };
    const check = (await graphOf(files, diffAt("src/check.ts", 4, "  if (rec.stale != null) {", "  if (rec.stale == null) {"))).symbols[0]!;
    expect(check.name).toBe("check");
    expect(check.stateWriters.map((w) => [w.field, w.file, w.writeLine])).toEqual([["stale", "src/writer.ts", 4]]);
  });
});

describe("lock-guarded fields the changed method uses", () => {
  test("lockInfo ignores unmutated or widely unlocked fields and still flags genuinely guarded fields", async () => {
    const service = [
      "package svc",
      "",
      'import "sync"',
      "",
      "type Service struct {",
      "\tkeysMu  sync.Mutex",
      "\tdataDir string",
      "\tcache   map[string]string",
      "}",
      "",
      "func (s *Service) Save(k, v string) {",
      "\ts.keysMu.Lock()",
      "\tdefer s.keysMu.Unlock()",
      "\t_ = s.dataDir",
      "\ts.cache[k] = v",
      "}",
      "",
      "func (s *Service) Load(k string) string {",
      "\ts.keysMu.Lock()",
      "\tdefer s.keysMu.Unlock()",
      "\treturn s.cache[k]",
      "}",
      "",
      "func (s *Service) ReadDir() string {",
      "\treturn s.dataDir",
      "}",
      "",
      "func (s *Service) Start() string {",
      "\t_ = s.dataDir",
      '\treturn s.cache["x"]',
      "}",
    ];
    const diff = ["+++ b/pkg/svc/service.go", "@@ -29,1 +29,1 @@", '-\treturn ""', '+\treturn s.cache["x"]'].join("\n");
    const start = (await graphOf({ "pkg/svc/service.go": `${service.join("\n")}\n` }, diff)).symbols[0]!;
    expect(start.name).toBe("Start");
    expect(start.receiver!.fields.find((f) => f.name === "keysMu")!.lock!.changedUses).toEqual(["cache"]);
  });

  test("lockInfo counts index increments as mutations and index comparisons as reads", async () => {
    const service = (loader: string) =>
      [
        "package svc",
        "",
        'import "sync"',
        "",
        "type Service struct {",
        "\tkeysMu sync.Mutex",
        "\thits    map[string]int",
        "}",
        "",
        "func (s *Service) Load(k string) int {",
        "\ts.keysMu.Lock()",
        "\tdefer s.keysMu.Unlock()",
        loader,
        "}",
        "",
        "func (s *Service) Start(k string) int {",
        "\treturn s.hits[k]",
        "}",
      ].join("\n");
    const usesFor = async (loader: string) => {
      const text = service(loader);
      const line = text.split("\n").length;
      const diff = ["+++ b/pkg/svc/service.go", `@@ -${line},1 +${line},1 @@`, "-\treturn 0", "+\treturn s.hits[k]"].join("\n");
      const start = (await graphOf({ "pkg/svc/service.go": `${text}\n` }, diff)).symbols[0]!;
      expect(start.name).toBe("Start");
      return start.receiver!.fields.find((f) => f.name === "keysMu")!.lock!.changedUses;
    };
    expect(await usesFor("\ts.hits[k]++\n\treturn 0")).toEqual(["hits"]);
    expect(await usesFor("\tif s.hits[k] == 0 {\n\t\treturn 1\n\t}\n\treturn 0")).toEqual([]);
  });

  test("stateWritersFor keeps core domain fields with >50 total reads/test refs when production write sites are few", async () => {
    const store = [
      "package svc",
      "",
      "type Session struct { StaleBinary *string }",
      "",
      "func staleBinaryFromRow() *string { return nil }",
      "",
      "func loadSession() Session {",
      "\treturn Session{StaleBinary: staleBinaryFromRow()}",
      "}",
      "",
      "func recoverMove(rec Session) bool {",
      "\tif rec.StaleBinary == nil {",
      "\t\treturn true",
      "\t}",
      "\treturn false",
      "}",
    ].join("\n");
    // 60 read-only test references exceed commonRefs (50), yet only 1 production write site exists.
    const testReads = [
      "package svc",
      "func TestManyReads() {",
      "\tvar s Session",
      ...Array.from({ length: 60 }, () => "\t_ = s.StaleBinary"),
      "}",
    ].join("\n");
    const diff = ["+++ b/pkg/svc/store.go", "@@ -12,1 +12,1 @@", "-\tif false {", "+\tif rec.StaleBinary == nil {"].join("\n");
    const graph = await graphOf({ "pkg/svc/store.go": `${store}\n`, "pkg/svc/store_test.go": `${testReads}\n` }, diff);
    const rec = graph.symbols.find((s) => s.name === "recoverMove")!;
    expect(rec.stateWriters.map((w) => [w.field, w.enclosingName])).toEqual([["StaleBinary", "loadSession"]]);
  });

  test("stateWritersFor tracks module-level mutable variables tested in changed guards", async () => {
    const mod = [
      "let adoptedFromNoId: string | null = null;",
      "",
      "export function adoptHost(next: string) {",
      "  adoptedFromNoId = next;",
      "}",
      "",
      "export function forgetHost(id: string): boolean {",
      "  if (adoptedFromNoId !== null && id === adoptedFromNoId) {",
      "    return true;",
      "  }",
      "  return false;",
      "}",
    ].join("\n");
    const diff = [
      "+++ b/src/hosts.ts",
      "@@ -8,1 +8,1 @@",
      "-  if (false) {",
      "+  if (adoptedFromNoId !== null && id === adoptedFromNoId) {",
    ].join("\n");
    const graph = await graphOf({ "src/hosts.ts": `${mod}\n` }, diff);
    const fn = graph.symbols.find((s) => s.name === "forgetHost")!;
    expect(fn.stateWriters.map((w) => [w.field, w.enclosingName])).toEqual([["adoptedFromNoId", "adoptHost"]]);
  });

  test("siblingCallersFor detects unchanged settling calls in a modified function and flags guardAsymmetry", async () => {
    const code = [
      "package svc",
      "",
      "type Manager struct{}",
      "func (m *Manager) HasLiveController(id string) bool { return true }",
      "func (m *Manager) completeMove(id string) {}",
      "",
      "func (m *Manager) refreshStale(id string) {",
      "\tif m.HasLiveController(id) {",
      "\t\tm.completeMove(id)",
      "\t}",
      "}",
      "",
      "func (m *Manager) retryMoves(id string) {",
      "\t_ = id",
      "\tm.completeMove(id)",
      "}",
    ].join("\n");
    // Only line 14 changed, line 15 (`completeMove`) is unchanged inside the modified function `retryMoves`.
    const diff = ["+++ b/pkg/svc/refresh.go", "@@ -14,1 +14,1 @@", '-\t_ = ""', "+\t_ = id"].join("\n");
    const graph = await graphOf({ "pkg/svc/refresh.go": `${code}\n` }, diff);
    const retry = graph.symbols.find((s) => s.name === "retryMoves")!;
    expect(retry.siblingCallers).toHaveLength(1);
    expect(retry.siblingCallers[0]).toMatchObject({
      callee: "completeMove",
      enclosingName: "refreshStale",
      guardAsymmetry: true,
    });
  });

  test("resolves interface method calls to their concrete production implementation", async () => {
    const files = {
      "pkg/mgr/mgr.go": [
        "package mgr",
        "type Launcher interface { StartChat(id string) error }",
        "type Manager struct { chat Launcher }",
        "func (m *Manager) Run(id string) error {",
        "\treturn m.chat.StartChat(id)",
        "}",
      ].join("\n"),
      "pkg/chat/service.go": [
        "package chat",
        "type Service struct{}",
        "func (s *Service) StartChat(id string) error {",
        "\treturn nil",
        "}",
      ].join("\n"),
    };
    const diff = ["+++ b/pkg/mgr/mgr.go", "@@ -5,1 +5,1 @@", "-\treturn nil", "+\treturn m.chat.StartChat(id)"].join("\n");
    const graph = await graphOf(files, diff);
    const run = graph.symbols.find((s) => s.name === "Run")!;
    expect(run.uses.some((u) => u.file === "pkg/chat/service.go" && u.name === "StartChat")).toBe(true);
  });

  test("resolves an interface method call on the line immediately following an edited guard", async () => {
    const files = {
      "pkg/mgr/mgr.go": [
        "package mgr",
        "type Launcher interface { StartChat(id string) error }",
        "type Other struct { chat string }",
        "type Manager struct { chat Launcher }",
        "func (m *Manager) markStarting(id string) error { return nil }",
        "func (m *Manager) Resume(id string) error {",
        "\tif err := m.markStarting(id); err != nil {",
        "\t\treturn err",
        "\t}",
        "\treturn m.chat.StartChat(id)",
        "}",
      ].join("\n"),
      "pkg/chat/service.go": [
        "package chat",
        "type Service struct{}",
        "func (s *Service) StartChat(id string) error {",
        "\treturn nil",
        "}",
      ].join("\n"),
    };
    const diff = [
      "+++ b/pkg/mgr/mgr.go",
      "@@ -7,0 +7,3 @@",
      "+\tif err := m.markStarting(id); err != nil {",
      "+\t\treturn err",
      "+\t}",
    ].join("\n");
    const graph = await graphOf(files, diff);
    const resume = graph.symbols.find((s) => s.name === "Resume")!;
    expect(resume.uses.some((u) => u.file === "pkg/chat/service.go" && u.name === "StartChat")).toBe(true);
  });

  test("stateWritersFor skips package-level var initializers and prioritizes fields with fewer write sites", async () => {
    const code = [
      "package svc",
      "",
      "type Record struct { Common string; StaleBinary *string }",
      "",
      "var (",
      "\tpattern = compilePattern()",
      ")",
      "",
      'func compilePattern() string { return "x" }',
      'func w1() Record { return Record{Common: "a"} }',
      'func w2() Record { return Record{Common: "b"} }',
      'func w3() Record { return Record{Common: "c"} }',
      "func loadRow() Record { return Record{StaleBinary: nil} }",
      "",
      "func check(rec Record) bool {",
      '\tif rec.Common != "" && rec.StaleBinary == nil && pattern != "" {',
      "\t\treturn true",
      "\t}",
      "\treturn false",
      "}",
    ].join("\n");
    const diff = [
      "+++ b/pkg/svc/check.go",
      "@@ -16,1 +16,1 @@",
      "-\tif false {",
      '+\tif rec.Common != "" && rec.StaleBinary == nil && pattern != "" {',
    ].join("\n");
    // Cap hop2 to 1 so only the highest-priority (fewest write sites) field fits.
    const graph = await graphOf({ "pkg/svc/check.go": `${code}\n` }, diff, { caps: { hop2: 1 } });
    const check = graph.symbols.find((s) => s.name === "check")!;
    expect(check.stateWriters.map((w) => [w.field, w.enclosingName])).toEqual([["StaleBinary", "loadRow"]]);
  });

  test("siblingCallersFor skips external/stdlib callees and far-away unchanged calls in large functions", async () => {
    const filler = Array.from({ length: 20 }, (_, i) => `\t_ = ${i}`);
    const code = [
      "package svc",
      "",
      "func completeMove(id string) {}",
      "func otherCaller(id string) {",
      '\tif id != "" {',
      "\t\tcompleteMove(id)",
      "\t}",
      "}",
      "func otherStdlib(xs []int) {",
      "\tif len(xs) > 0 {",
      "\t\tslices.DeleteFunc(xs, nil)",
      "\t}",
      "}",
      "func bigHandler(id string, xs []int) {",
      "\tslices.DeleteFunc(xs, nil)",
      ...filler,
      "\tcompleteMove(id)",
      "}",
    ].join("\n");
    const diff = ["+++ b/pkg/svc/handler.go", "@@ -15,1 +15,1 @@", "-\t_ = xs", "+\tslices.DeleteFunc(xs, nil)"].join("\n");
    const graph = await graphOf({ "pkg/svc/handler.go": `${code}\n` }, diff);
    const handler = graph.symbols.find((s) => s.name === "bigHandler")!;
    expect(handler.siblingCallers).toEqual([]);
  });

  test("AST interface fallback rejects unrelated generic methods and mismatched parameter arity", async () => {
    const files = {
      "pkg/mgr/mgr.go": [
        "package mgr",
        "type Closer interface { Close() error }",
        "type Launcher interface { StartChat(id string, force bool) error }",
        "type Manager struct { c Closer; l Launcher }",
        "func (m *Manager) Stop(id string) error {",
        "\t_ = m.l.StartChat(id, true)",
        "\treturn m.c.Close()",
        "}",
      ].join("\n"),
      "pkg/unrelated/db.go": [
        "package unrelated",
        "type DB struct{}",
        "func (d *DB) Close() error { return nil }",
        "func (d *DB) StartChat(id string) error { return nil }",
      ].join("\n"),
    };
    const diff = [
      "+++ b/pkg/mgr/mgr.go",
      "@@ -6,2 +6,2 @@",
      "-\t_ = id",
      "-\treturn nil",
      "+\t_ = m.l.StartChat(id, true)",
      "+\treturn m.c.Close()",
    ].join("\n");
    const graph = await graphOf(files, diff);
    const stop = graph.symbols.find((s) => s.name === "Stop")!;
    expect(stop.uses.some((u) => u.file === "pkg/unrelated/db.go")).toBe(false);
  });

  test("AST interface fallback counts Go chan<- and unnamed pointer params accurately and rejects wrong arity", async () => {
    const goFiles = {
      "pkg/bus/iface.go": [
        "package bus",
        "type Event struct{}",
        "type EventBus interface {",
        "\tSubscribeTopic(cb func(string) error, ch chan<- string, *Event) error",
        "}",
        "type Runner struct { bus EventBus }",
        "func (r *Runner) Attach(cb func(string) error, ch chan<- string, ev *Event) error {",
        "\treturn r.bus.SubscribeTopic(cb, ch, ev)",
        "}",
      ].join("\n"),
      "pkg/local/bus.go": [
        "package local",
        "type LocalBus struct{}",
        "func (b *LocalBus) SubscribeTopic(cb func(string) error, ch chan<- string, ev *Event) error {",
        "\treturn nil",
        "}",
      ].join("\n"),
      "pkg/other/bad.go": [
        "package other",
        "type BadBus struct{}",
        "func (b *BadBus) SubscribeTopic(cb func(string) error) error {",
        "\treturn nil",
        "}",
      ].join("\n"),
    };
    const goDiff = ["+++ b/pkg/bus/iface.go", "@@ -8,1 +8,1 @@", "-\treturn nil", "+\treturn r.bus.SubscribeTopic(cb, ch, ev)"].join("\n");
    const goGraph = await graphOf(goFiles, goDiff);
    const attachGo = goGraph.symbols.find((s) => s.name === "Attach")!;
    expect(attachGo.uses.some((u) => u.file === "pkg/local/bus.go" && u.name === "SubscribeTopic")).toBe(true);
    expect(attachGo.uses.some((u) => u.file === "pkg/other/bad.go")).toBe(false);
  });

  test("AST interface fallback skips => in TS arity, allows fewer-arg TS impls, and rejects extra-arg impls", async () => {
    const tsFiles = {
      "src/bus/iface.ts": [
        "export type Handler = (e: string) => void;",
        "export interface EventBus {",
        "  subscribeTopic(cb: (e: string) => void, once: boolean): void;",
        "}",
        "export function attach(bus: EventBus, fn: Handler) {",
        "  bus.subscribeTopic(fn, true);",
        "}",
      ].join("\n"),
      "src/bus/pair.ts": [
        "export class PairBus {",
        "  subscribeTopic(cb: Handler, once: boolean) {",
        "    cb(String(once));",
        "  }",
        "}",
      ].join("\n"),
      "src/bus/short.ts": ["export class ShortBus {", "  subscribeTopic(cb: Handler) {", "    cb('ready');", "  }", "}"].join("\n"),
      "src/bus/extra.ts": [
        "export class ExtraBus {",
        "  subscribeTopic(cb: Handler, once: boolean, extra: number) {",
        "    cb(String(once) + extra);",
        "  }",
        "}",
      ].join("\n"),
    };
    const repo = writeRepo(tsFiles);
    roots.push(repo.root);
    const index = await buildIndex(repo.root, repo.files);
    const ifaceMethod = {
      name: "subscribeTopic",
      kind: "interface_method" as const,
      container: "EventBus",
      file: "src/bus/iface.ts",
      startLine: 3,
      endLine: 3,
      typeText: null,
    };
    index.defsByName.set("subscribeTopic", [...(index.defsByName.get("subscribeTopic") ?? []), ifaceMethod]);
    index.defsByFile.set("src/bus/iface.ts", [...(index.defsByFile.get("src/bus/iface.ts") ?? []), ifaceMethod]);
    const tsDiff = ["+++ b/src/bus/iface.ts", "@@ -6,1 +6,1 @@", "-  return;", "+  bus.subscribeTopic(fn, true);"].join("\n");
    const tsGraph = await buildContextGraph({ index, diff: tsDiff, readFile: (f) => readHeadLines(repo.root, f) });
    const attachTs = tsGraph.symbols.find((s) => s.name === "attach")!;
    expect(attachTs.uses.some((u) => u.file === "src/bus/pair.ts" && u.name === "subscribeTopic")).toBe(true);
    expect(attachTs.uses.some((u) => u.file === "src/bus/short.ts" && u.name === "subscribeTopic")).toBe(true);
    expect(attachTs.uses.some((u) => u.file === "src/bus/extra.ts")).toBe(false);
  });
});

describe("a callee longer than the body cap is shown as a skeleton", () => {
  const long = (inner: string[]) => ["func (s *Store) Flush(id string) error {", ...inner, "}"];
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `\tlocal${i} := ${i}`);

  test("skeletonOf keeps the signature, the lock, write, store and error lines in order, and marks the gaps", () => {
    const lines = long([
      ...filler(10),
      "\ts.mu.Lock()",
      ...filler(10),
      "\ts.count = s.count + 1",
      ...filler(10),
      "\tif err := tx.Commit(); err != nil {",
      "\t\treturn err",
      "\t}",
      ...filler(10),
    ]);
    const skeleton = skeletonOf(lines)!;
    expect(skeleton.length).toBeLessThanOrEqual(25);
    expect(skeleton[0]).toBe(lines[0]!);
    expect(skeleton.at(-1)).toBe("}");
    expect(skeleton.filter((l) => !l.trimStart().startsWith("// …"))).toEqual([
      lines[0]!,
      "\ts.mu.Lock()",
      "\ts.count = s.count + 1",
      "\tif err := tx.Commit(); err != nil {",
      "\t\treturn err",
      "}",
    ]);
    expect(skeleton).toContain("\t// … 10 lines");
  });

  test("skeletonOf keeps the most important lines when more than the cap qualify, and leaves a short or shapeless body to the cut", () => {
    const many = long(Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? `\ts.mu.Lock() // ${i}` : `\thelper${i}()`)));
    const skeleton = skeletonOf(many)!;
    expect(skeleton.length).toBeLessThanOrEqual(25);
    expect(skeleton.filter((l) => l.includes("s.mu.Lock()")).length).toBeGreaterThan(5);
    expect(skeletonOf(long(filler(5)))).toBeNull();
    const pointers = long(Array.from({ length: 40 }, (_, i) => `\t*p.n${i} = ${i}`));
    expect(skeletonOf(pointers)).not.toBeNull();
    expect(skeletonOf(long(filler(60)))).toBeNull();
  });

  test("a body with no closing line says how many lines follow the last one shown", () => {
    const python = ["def flush(self):", ...Array.from({ length: 50 }, (_, i) => `    self.v${i} = ${i}`), "    return 1"];
    const skeleton = skeletonOf(python)!;
    expect(skeleton.length).toBeLessThanOrEqual(25);
    expect(skeleton.at(-1)).toMatch(/^ *\/\/ … \d+ lines$/);
  });

  const store = (inner: string[]) => ({
    "pkg/store/util.go": ["package store", "", ...long(inner), ""].join("\n"),
    "pkg/store/store.go": [
      "package store",
      "type Store struct{ count int }",
      "func (s *Store) Run(id string) error {",
      "\treturn s.Flush(id)",
      "}",
      "",
    ].join("\n"),
  });
  const runDiff = "+++ b/pkg/store/store.go\n@@ -4,1 +4,1 @@\n-\treturn nil\n+\treturn s.Flush(id)";

  test("a used body over 40 lines carries its skeleton, flagged, instead of its first 40 lines", async () => {
    const files = store([
      ...filler(20),
      "\ts.count = s.count + 1",
      ...filler(30),
      "\tif err := tx.Commit(); err != nil {",
      "\t\treturn err",
      "\t}",
    ]);
    const run = (await graphOf(files, runDiff)).symbols.find((s) => s.name === "Run")!;
    const use = run.uses.find((u) => u.name === "Flush")!;
    expect(use.skeleton).toBe(true);
    expect(use.bodyCut).toBe(true);
    expect(use.body.length).toBeLessThanOrEqual(25);
    expect(use.body.some((l) => l.includes("tx.Commit()"))).toBe(true);
  });

  test("a used body of 40 lines or fewer, or one with no shape to keep, is not a skeleton", async () => {
    const short = (await graphOf(store([...filler(10), "\ts.count = s.count + 1"]), runDiff)).symbols.find((s) => s.name === "Run")!;
    expect(short.uses.find((u) => u.name === "Flush")!.skeleton).toBeUndefined();
    const shapeless = (await graphOf(store(filler(60)), runDiff)).symbols.find((s) => s.name === "Run")!;
    const use = shapeless.uses.find((u) => u.name === "Flush")!;
    expect(use.skeleton).toBeUndefined();
    expect(use.body).toHaveLength(40);
    expect(use.bodyCut).toBe(true);
  });
});

describe("interface resolution skips test doubles", () => {
  const files = (doubles: Record<string, string>) => ({
    "pkg/mgr/mgr.go": [
      "package mgr",
      "type Launcher interface { StartChat(id string) error }",
      "type Manager struct { chat Launcher }",
      "func (m *Manager) Run(id string) error {",
      "\treturn m.chat.StartChat(id)",
      "}",
    ].join("\n"),
    "pkg/chat/service.go": [
      "package chat",
      "type Service struct{}",
      "func (s *Service) StartChat(id string) error {",
      "\treturn nil",
      "}",
    ].join("\n"),
    ...doubles,
  });
  const double = (type: string) =>
    ["package chat", `type ${type} struct{}`, `func (s *${type}) StartChat(id string) error {`, "\treturn nil", "}"].join("\n");
  const diff = ["+++ b/pkg/mgr/mgr.go", "@@ -5,1 +5,1 @@", "-\treturn nil", "+\treturn m.chat.StartChat(id)"].join("\n");

  test("mock, fake and stub types and files are not implementations, so the one real type is found and labelled", async () => {
    const graph = await graphOf(
      files({
        "pkg/chat/mock_service.go": double("MockService"),
        "pkg/chat/fakes.go": double("FakeLauncher"),
        "pkg/chat/spy.go": double("StubLauncher"),
      }),
      diff,
    );
    const uses = graph.symbols.find((s) => s.name === "Run")!.uses.filter((u) => u.name === "StartChat");
    expect(uses.map((u) => [u.file, u.implementationOf])).toEqual([["pkg/chat/service.go", "Launcher.StartChat"]]);
  });

  test("a mock directory is a double, and a type or path that only contains the word is not", async () => {
    const graph = await graphOf(files({ "pkg/mocks/chat.go": double("Chat"), "pkg/ab-testing/assign.go": double("Assigner") }), diff);
    const uses = graph.symbols.find((s) => s.name === "Run")!.uses.filter((u) => u.name === "StartChat");
    expect(uses.map((u) => u.file).sort()).toEqual(["pkg/ab-testing/assign.go", "pkg/chat/service.go"]);
    const bird = await graphOf(files({ "pkg/chat/mockingbird.go": double("Mockingbird") }), diff);
    const birds = bird.symbols.find((s) => s.name === "Run")!.uses.filter((u) => u.name === "StartChat");
    expect(birds.map((u) => u.file).sort()).toEqual(["pkg/chat/mockingbird.go", "pkg/chat/service.go"]);
  });

  test("type patterns: Spy and test prefixes and Mock, Fake, Spy suffixes are doubles; a gRPC Stub client is not", async () => {
    const doubles = ["SpyLauncher", "testLauncher", "LauncherSpy", "LauncherFake"];
    const extra = Object.fromEntries(doubles.map((t, i) => [`pkg/chat/d${i}.go`, double(t)]));
    const graph = await graphOf(files({ ...extra, "pkg/chat/grpc.go": double("LauncherBlockingStub") }), diff);
    const uses = graph.symbols.find((s) => s.name === "Run")!.uses.filter((u) => u.name === "StartChat");
    expect(uses.map((u) => u.file).sort()).toEqual(["pkg/chat/grpc.go", "pkg/chat/service.go"]);
  });

  test("a language server answer is filtered before it is capped, and a plain call carries no implementationOf", async () => {
    const resolver: Resolver = {
      definition: async () => null,
      implementation: async () => [
        { file: "pkg/chat/mock_service.go", line: 3 },
        { file: "pkg/chat/fakes.go", line: 3 },
        { file: "pkg/chat/service.go", line: 3 },
      ],
    };
    const graph = await graphOf(
      files({ "pkg/chat/mock_service.go": double("MockService"), "pkg/chat/fakes.go": double("FakeLauncher") }),
      diff,
      {
        resolver,
      },
    );
    const uses = graph.symbols.find((s) => s.name === "Run")!.uses.filter((u) => u.name === "StartChat");
    expect(uses.map((u) => [u.file, u.provenance, u.implementationOf])).toEqual([["pkg/chat/service.go", "lsp", "Launcher.StartChat"]]);
    const plain = (await graphOf(GO_FILES, GO_DIFF)).symbols[0]!.uses[0]!;
    expect(plain.implementationOf).toBeUndefined();
  });
});

describe("state writers are not searched for a field with too many references", () => {
  const lines = (rows: string[]) => `${rows.join("\n")}\n`;
  const repo = (readers: number) => ({
    "pkg/rec/rec.go": lines([
      "package rec",
      "",
      "type Record struct {",
      "\tStaleBinary *int",
      "}",
      "",
      "func check(w *Record) bool {",
      "\tif w.StaleBinary == nil {",
      "\t\treturn true",
      "\t}",
      "\treturn false",
      "}",
      "",
      "func clear(r *Record) {",
      "\tr.StaleBinary = nil",
      "}",
    ]),
    "pkg/rec/readers.go": lines([
      "package rec",
      "func readers(r *Record) {",
      ...Array.from({ length: readers }, () => "\t_ = r.StaleBinary"),
      "}",
    ]),
  });
  const diff = ["+++ b/pkg/rec/rec.go", "@@ -8,1 +8,1 @@", "-\tif w.StaleBinary != nil {", "+\tif w.StaleBinary == nil {"].join("\n");

  test("a field referenced fewer than 1000 times still finds its writer", async () => {
    const check = (await graphOf(repo(500), diff)).symbols.find((s) => s.name === "check")!;
    expect(check.stateWriters.map((w) => [w.field, w.enclosingName])).toEqual([["StaleBinary", "clear"]]);
  });

  test("a field referenced 1000 times or more is skipped without a search", async () => {
    const check = (await graphOf(repo(1100), diff)).symbols.find((s) => s.name === "check")!;
    expect(check.stateWriters).toEqual([]);
  });
});
