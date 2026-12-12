import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { readHeadLines } from "../evidence.ts";
import { buildIndex } from "../syntax/index.ts";
import {
  buildContextGraph,
  type ContextGraphInput,
  EXTERNAL_TYPE,
  frontierOf,
  goLocalTypes,
  guardPredicates,
  mutates,
  skeletonOf,
} from "./build.ts";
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
});

const rows = (list: string[]) => `${list.join("\n")}\n`;
const oneLine = (file: string, line: number, before: string, after: string) =>
  [`+++ b/${file}`, `@@ -${line},1 +${line},1 @@`, `-${before}`, `+${after}`].join("\n");

describe("state writers of a widely read domain field", () => {
  const recordFiles = (reads: number, writes: number): Record<string, string> => ({
    "pkg/domain/record.go": rows(["package domain", "", "type Record struct {", "\tStaleBinary *string", "\tName string", "}"]),
    "pkg/domain/reads.go": rows([
      "package domain",
      "",
      "func Reads(r Record) int {",
      "\tn := 0",
      ...Array.from({ length: reads }, () => "\tif r.StaleBinary != nil { n++ }"),
      "\treturn n",
      "}",
    ]),
    "pkg/store/rows.go": rows([
      "package store",
      "",
      'import "example.com/app/pkg/domain"',
      "",
      "func staleBinaryFromRow(row string) *string {",
      "\treturn &row",
      "}",
      "",
      "func Load(row string) domain.Record {",
      "\tvar rec domain.Record",
      "\trec.StaleBinary = staleBinaryFromRow(row)",
      "\treturn rec",
      "}",
      ...Array.from({ length: Math.max(0, writes - 1) }, (_, i) => `func extra${i}(r *domain.Record) {\n\tr.StaleBinary = nil\n}`),
    ]),
    "pkg/store/rows_test.go": rows(["package store", "", "func TestRows(t *testing.T) {", "\tr.StaleBinary = nil", "}"]),
    "pkg/mgr/check.go": rows([
      "package mgr",
      "",
      'import "example.com/app/pkg/domain"',
      "",
      "func Check(rec domain.Record) bool {",
      "\tif rec.StaleBinary == nil {",
      "\t\treturn false",
      "\t}",
      "\treturn true",
      "}",
    ]),
  });
  const guardDiff = oneLine("pkg/mgr/check.go", 6, "\tif rec.StaleBinary != nil {", "\tif rec.StaleBinary == nil {");

  test("a field with 150 repo-wide references still surfaces its production writer and the derivation it calls", async () => {
    const check = (await graphOf(recordFiles(150, 1), guardDiff)).symbols[0]!;
    expect(check.name).toBe("Check");
    expect(check.stateWriters.map((w) => [w.field, w.file, w.enclosingName, w.writeLine])).toEqual([
      ["StaleBinary", "pkg/store/rows.go", "Load", 11],
    ]);
    expect(check.hop2.map((h) => [h.name, h.via])).toEqual([["staleBinaryFromRow", "Load (sets StaleBinary)"]]);
    expect(check.frontier).toEqual([]);
  });

  test("a field with more production write sites than the cap is not expanded, and the frontier says so", async () => {
    const check = (await graphOf(recordFiles(5, 21), guardDiff)).symbols[0]!;
    expect(check.stateWriters).toEqual([]);
    expect(check.frontier).toEqual([
      {
        kind: "write_sites_capped",
        target: "StaleBinary",
        file: "pkg/mgr/check.go",
        line: 6,
        detail: "StaleBinary has 21 production write sites, over the cap of 20; none are shown",
      },
    ]);
  });

  test("exactly the cap of write sites is still expanded", async () => {
    const check = (await graphOf(recordFiles(5, 20), guardDiff)).symbols[0]!;
    expect(check.stateWriters).toHaveLength(2);
    expect(check.frontier.filter((h) => h.kind === "write_sites_capped")).toEqual([]);
  });

  test("the write-site cap is a graph cap", async () => {
    const check = (await graphOf(recordFiles(5, 3), guardDiff, { caps: { writeSites: 2 } })).symbols[0]!;
    expect(check.stateWriters).toEqual([]);
    expect(check.frontier[0]).toMatchObject({ kind: "write_sites_capped", target: "StaleBinary" });
  });
});

describe("module-level mutable state tested in a changed guard", () => {
  test("a Go package var tested in the guard finds the function that sets it, in another file of the package", async () => {
    const files = {
      "pkg/srv/state.go": rows(["package srv", "", "var draining bool"]),
      "pkg/srv/drain.go": rows(["package srv", "", "func StartDrain() {", "\tdraining = true", "}"]),
      "pkg/srv/accept.go": rows([
        "package srv",
        "",
        "func Accept(id string) bool {",
        "\tif draining {",
        "\t\treturn false",
        "\t}",
        '\treturn id != ""',
        "}",
      ]),
      "pkg/other/other.go": rows(["package other", "", "func Reset() {", "\tdraining = false", "}"]),
    };
    const accept = (await graphOf(files, oneLine("pkg/srv/accept.go", 4, "\tif !draining {", "\tif draining {"))).symbols[0]!;
    expect(accept.stateWriters.map((w) => [w.field, w.file, w.enclosingName, w.writeLine])).toEqual([
      ["draining", "pkg/srv/drain.go", "StartDrain", 4],
    ]);
  });

  test("a Go local that shadows the package var is not a writer", async () => {
    const files = {
      "pkg/srv/state.go": rows(["package srv", "", "var draining bool"]),
      "pkg/srv/local.go": rows(["package srv", "", "func Local() bool {", "\tdraining := true", "\treturn draining", "}"]),
      "pkg/srv/accept.go": rows([
        "package srv",
        "",
        "func Accept() bool {",
        "\tif draining {",
        "\t\treturn false",
        "\t}",
        "\treturn true",
        "}",
      ]),
    };
    const accept = (await graphOf(files, oneLine("pkg/srv/accept.go", 4, "\tif !draining {", "\tif draining {"))).symbols[0]!;
    expect(accept.stateWriters).toEqual([]);
  });

  test("a TypeScript module-level let tested in the guard finds the other function of the module that sets it", async () => {
    const files = {
      "src/state.ts": rows([
        "let ready = false;",
        "",
        "export function markReady() {",
        "  ready = true;",
        "}",
        "",
        "export function run(job: string) {",
        "  if (!ready) {",
        "    return job;",
        "  }",
        "  return job.trim();",
        "}",
      ]),
    };
    const run = (await graphOf(files, oneLine("src/state.ts", 8, "  if (ready) {", "  if (!ready) {"))).symbols[0]!;
    expect(run.name).toBe("run");
    expect(run.stateWriters.map((w) => [w.field, w.file, w.enclosingName, w.writeLine])).toEqual([
      ["ready", "src/state.ts", "markReady", 4],
    ]);
  });

  test("a module-level const or a name the guard does not test gives no writers", async () => {
    const files = {
      "src/state.ts": rows([
        "const limit = 3;",
        "let other = 0;",
        "",
        "export function bump() {",
        "  other = other + 1;",
        "}",
        "",
        "export function run(n: number) {",
        "  if (n > limit) {",
        "    return 0;",
        "  }",
        "  return n;",
        "}",
      ]),
    };
    const run = (await graphOf(files, oneLine("src/state.ts", 9, "  if (n > 4) {", "  if (n > limit) {"))).symbols[0]!;
    expect(run.stateWriters).toEqual([]);
  });
});

describe("a call through an interface method", () => {
  const impl = (type: string, extra = "") =>
    rows([
      "package store",
      "",
      `type ${type} struct{}`,
      "",
      `func (s *${type}) Save(id string) error {`,
      "\treturn nil",
      "}",
      ...(extra ? ["", extra] : []),
    ]);
  const repo = (types: string[], mockLike: string[] = []): Record<string, string> => ({
    "pkg/store/iface.go": rows(["package store", "", "type Saver interface {", "\tSave(id string) error", "\tClose() error", "}"]),
    ...Object.fromEntries(
      types.map((t) => [`pkg/store/${t.toLowerCase()}.go`, impl(t, `func (s *${t}) Close() error {\n\treturn nil\n}`)]),
    ),
    ...Object.fromEntries(
      mockLike.map((t) => [`pkg/store/${t.toLowerCase()}.go`, impl(t, `func (s *${t}) Close() error {\n\treturn nil\n}`)]),
    ),
    "pkg/store/partial.go": rows([
      "package store",
      "",
      "type Partial struct{}",
      "",
      "func (p *Partial) Save(id string) error {",
      "\treturn nil",
      "}",
    ]),
    "pkg/store/saver_test.go": rows([
      "package store",
      "",
      "type testSaver struct{}",
      "",
      "func (s *testSaver) Save(id string) error {",
      "\treturn nil",
      "}",
      "",
      "func (s *testSaver) Close() error {",
      "\treturn nil",
      "}",
    ]),
    "pkg/svc/svc.go": rows([
      "package svc",
      "",
      'import "example.com/app/pkg/store"',
      "",
      "func Do(s store.Saver, id string) error {",
      "\treturn s.Save(id)",
      "}",
    ]),
  });
  const svcDiff = oneLine("pkg/svc/svc.go", 6, '\treturn s.Save("")', "\treturn s.Save(id)");

  test("without a language server it takes the production types that hold every method of the interface", async () => {
    const files = repo(["SQLSaver", "MemSaver"], ["MockSaver", "FakeSaver"]);
    const doIt = (await graphOf(files, svcDiff)).symbols[0]!;
    expect(doIt.uses.map((u) => [u.name, u.kind, u.file, u.provenance, u.implementationOf ?? null])).toEqual([
      ["Save", "interface_method", "pkg/store/iface.go", "ast", null],
      ["Save", "method", "pkg/store/memsaver.go", "ast", "Saver.Save"],
      ["Save", "method", "pkg/store/sqlsaver.go", "ast", "Saver.Save"],
    ]);
    expect(doIt.frontier.filter((h) => h.kind === "interface_impls_capped")).toEqual([]);
  });

  test("more than two implementations show two and the frontier counts the rest", async () => {
    const doIt = (await graphOf(repo(["AlphaSaver", "BetaSaver", "GammaSaver"]), svcDiff)).symbols[0]!;
    expect(doIt.uses.filter((u) => u.implementationOf).map((u) => u.file)).toEqual(["pkg/store/alphasaver.go", "pkg/store/betasaver.go"]);
    expect(doIt.frontier).toContainEqual({
      kind: "interface_impls_capped",
      target: "Saver.Save",
      file: "pkg/svc/svc.go",
      line: 6,
      detail: "Saver.Save has 3 production implementations; 2 are shown",
    });
  });

  test("the language server's implementations come first, with provenance lsp, and the question is asked at the call", async () => {
    const asked: [string, number, number][] = [];
    const resolver: Resolver = {
      definition: async () => null,
      implementation: async (file, line, col) => {
        asked.push([file, line, col]);
        return [{ file: "pkg/store/memsaver.go", line: 5, col: 13 }];
      },
    };
    const doIt = (await graphOf(repo(["SQLSaver", "MemSaver"]), svcDiff, { resolver })).symbols[0]!;
    expect(asked).toEqual([["pkg/svc/svc.go", 6, "\treturn s.Save(id)".indexOf("Save")]]);
    expect(doIt.uses.filter((u) => u.implementationOf).map((u) => [u.file, u.provenance])).toEqual([["pkg/store/memsaver.go", "lsp"]]);
  });

  test("an implementation the language server places in a test or a mock is dropped, and an empty answer falls back to the index", async () => {
    const files = repo(["SQLSaver"], ["MockSaver"]);
    for (const answer of [
      [{ file: "pkg/store/mocksaver.go", line: 5, col: 13 }],
      [{ file: "pkg/store/saver_test.go", line: 5, col: 13 }],
      null,
    ]) {
      const resolver: Resolver = { definition: async () => null, implementation: async () => answer };
      const doIt = (await graphOf(files, svcDiff, { resolver })).symbols[0]!;
      expect(doIt.uses.filter((u) => u.implementationOf).map((u) => [u.file, u.provenance])).toEqual([["pkg/store/sqlsaver.go", "ast"]]);
    }
  });

  test("an interface of one method is not guessed from the index: too many types would match", async () => {
    const files = {
      ...repo(["SQLSaver"]),
      "pkg/store/iface.go": rows(["package store", "", "type Saver interface {", "\tSave(id string) error", "}"]),
    };
    const doIt = (await graphOf(files, svcDiff)).symbols[0]!;
    expect(doIt.uses.filter((u) => u.implementationOf)).toEqual([]);
  });

  test("a decorator that calls the interface it implements is not shown as its own implementation", async () => {
    const files = {
      ...repo(["SQLSaver"]),
      "pkg/store/logging.go": rows([
        "package store",
        "",
        "type Logging struct{ inner Saver }",
        "",
        "func (l *Logging) Save(id string) error {",
        "\treturn l.inner.Save(id)",
        "}",
        "",
        "func (l *Logging) Close() error {",
        "\treturn nil",
        "}",
      ]),
    };
    const diff = oneLine("pkg/store/logging.go", 6, '\treturn l.inner.Save("")', "\treturn l.inner.Save(id)");
    const resolver: Resolver = {
      definition: async () => null,
      implementation: async () => [
        { file: "pkg/store/logging.go", line: 5, col: 17 },
        { file: "pkg/store/sqlsaver.go", line: 5, col: 17 },
      ],
    };
    const save = (await graphOf(files, diff, { resolver })).symbols[0]!;
    const impls = save.uses.filter((u) => u.implementationOf).map((u) => u.file);
    expect(impls).not.toContain("pkg/store/logging.go");
    expect(impls).toContain("pkg/store/sqlsaver.go");
  });

  test("the implementation question has its own cap, and the frontier says when it is used up", async () => {
    let asked = 0;
    const resolver: Resolver = {
      definition: async () => null,
      implementation: async () => {
        asked++;
        return null;
      },
    };
    const doIt = (await graphOf(repo(["SQLSaver"]), svcDiff, { resolver, caps: { implementationCalls: 0 } })).symbols[0]!;
    expect(asked).toBe(0);
    expect(doIt.uses.filter((u) => u.implementationOf)).toHaveLength(1);
    expect(doIt.frontier.map((h) => h.kind)).toContain("resolver_capped");
  });
});

describe("a callee longer than the body cap", () => {
  const long = (inner: string[]) =>
    rows([
      "package store",
      "",
      "func Persist(s *Store, id string) error {",
      ...Array.from({ length: 30 }, (_, i) => `\tx${i} := ${i}`),
      ...inner,
      ...Array.from({ length: 30 }, (_, i) => `\ty${i} := ${i}`),
      "\treturn nil",
      "}",
    ]);
  const files = (inner: string[]) => ({
    "pkg/store/persist.go": long(inner),
    "pkg/store/store.go": rows([
      "package store",
      "",
      "type Store struct{}",
      "",
      "func (s *Store) Run(id string) error {",
      "\treturn Persist(s, id)",
      "}",
    ]),
  });
  const diff = oneLine("pkg/store/store.go", 6, "\treturn Persist(nil, id)", "\treturn Persist(s, id)");
  const INNER = [
    "\ts.mu.Lock()",
    "\tdefer s.mu.Unlock()",
    "\ts.count++",
    "\ts.items[id] = x1",
    "\tif err := s.db.Exec(id); err != nil {",
    '\t\treturn fmt.Errorf("persist: %w", err)',
    "\t}",
    "\tgo s.notify(id)",
  ];

  test("keeps the signature, lock operations, field writes, store calls, spawns and error returns, and marks it a skeleton", async () => {
    const use = (await graphOf(files(INNER), diff)).symbols[0]!.uses[0]!;
    expect(use.skeleton).toBe(true);
    expect(use.bodyCut).toBe(true);
    expect(use.body.length).toBeLessThanOrEqual(25);
    expect(use.body[0]).toBe("func Persist(s *Store, id string) error {");
    for (const kept of INNER.filter((l) => !/^\s*\}$/.test(l))) expect(use.body).toContain(kept);
    expect(use.body.some((l) => l.includes("x7 :="))).toBe(false);
    expect(use.body.some((l) => l.includes("…"))).toBe(true);
    expect(use.body.at(-1)).toBe("}");
  });

  test("is the same on every run", async () => {
    const a = (await graphOf(files(INNER), diff)).symbols[0]!.uses[0]!;
    const b = (await graphOf(files(INNER), diff)).symbols[0]!.uses[0]!;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("a body of 40 lines or fewer stays whole, and one with nothing structural is cut at 40 as before", async () => {
    const short = rows(["package store", "", "func Persist(s *Store, id string) error {", "\ts.mu.Lock()", "\treturn nil", "}"]);
    const whole = (await graphOf({ ...files(INNER), "pkg/store/persist.go": short }, diff)).symbols[0]!.uses[0]!;
    expect(whole.skeleton).toBeUndefined();
    expect(whole.body).toHaveLength(4);
    const plain = (await graphOf(files([]), diff)).symbols[0]!.uses[0]!;
    expect(plain.skeleton).toBeUndefined();
    expect(plain.body).toHaveLength(40);
  });

  test("names the cut in the frontier", async () => {
    const symbol = (await graphOf(files(INNER), diff)).symbols[0]!;
    expect(symbol.frontier.map((h) => [h.kind, h.target, h.file, h.line])).toContainEqual([
      "body_truncated",
      "Persist",
      "pkg/store/persist.go",
      3,
    ]);
  });
});

describe("sibling callers of a settling call across the whole changed function", () => {
  const RETRY = rows([
    "package jobs",
    "",
    "func RetryVersionMoves(st *Store, id string, rec Record) error {",
    '\tif rec.Status != "failed" {',
    "\t\treturn nil",
    "\t}",
    "\tn := len(id)",
    "\treturn st.DeleteMove(id, n)",
    "}",
  ]);
  const EXPIRE = rows([
    "package jobs",
    "",
    "func ExpireMoves(st *Store, id string, rec Record) error {",
    '\tif rec.Status != "failed" {',
    "\t\treturn nil",
    "\t}",
    "\tif rec.Locked || rec.Pinned {",
    "\t\treturn nil",
    "\t}",
    "\treturn st.DeleteMove(id, 0)",
    "}",
  ]);
  const SAME = EXPIRE.replace("\tif rec.Locked || rec.Pinned {", "\tif len(id) > 0 {");
  const jobs = (expire: string, retry = RETRY): Record<string, string> => ({
    "pkg/jobs/store.go": rows([
      "package jobs",
      "",
      "type Store struct{}",
      "",
      "type Record struct {",
      "\tStatus string",
      "\tLocked bool",
      "\tPinned bool",
      "}",
    ]),
    "pkg/jobs/retry.go": retry,
    "pkg/jobs/expire.go": expire,
  });
  /** The change touches line 7, `n := len(id)`: an input of the settling call on line 8, which is not a changed line. */
  const inputDiff = oneLine("pkg/jobs/retry.go", 7, "\tn := len(id) + 1", "\tn := len(id)");

  test("a settling call the change did not touch is still compared when a changed line feeds its inputs", async () => {
    const retry = (await graphOf(jobs(EXPIRE), inputDiff)).symbols[0]!;
    expect(retry.name).toBe("RetryVersionMoves");
    expect(retry.siblingCallers).toHaveLength(1);
    expect(retry.siblingCallers[0]).toMatchObject({
      callee: "DeleteMove",
      file: "pkg/jobs/expire.go",
      line: 10,
      enclosingName: "ExpireMoves",
      changedLine: 8,
      guardAsymmetry: true,
      missingGuards: ["rec.Locked", "rec.Pinned"],
    });
  });

  test("a settling call with more other call sites than the cap compares the nearest and the frontier counts the rest", async () => {
    const files = jobs(EXPIRE);
    for (let i = 0; i < 6; i++)
      files[`pkg/jobs/extra${i}.go`] = rows([
        "package jobs",
        "",
        `func Extra${i}(st *Store, id string) error {`,
        "\treturn st.DeleteMove(id, 1)",
        "}",
      ]);
    const retry = (await graphOf(files, inputDiff)).symbols[0]!;
    expect(retry.siblingCallers).toHaveLength(4);
    expect(retry.frontier.map((h) => h.kind)).toContain("sibling_callers_capped");
  });

  test("a settling call named everywhere is not compared, and the frontier says so", async () => {
    const files = jobs(EXPIRE);
    for (let i = 0; i < 50; i++)
      files[`pkg/jobs/many${i}.go`] = rows([
        "package jobs",
        "",
        `func Many${i}(st *Store, id string) error {`,
        "\treturn st.DeleteMove(id, 1)",
        "}",
      ]);
    const retry = (await graphOf(files, inputDiff)).symbols[0]!;
    expect(retry.siblingCallers).toEqual([]);
    expect(retry.frontier.map((h) => h.kind)).toContain("sibling_callers_capped");
  });

  test("a sibling with an extra predicate is asymmetric, and one with the same predicates is not", async () => {
    const retry = (await graphOf(jobs(SAME), inputDiff)).symbols[0]!;
    expect(retry.siblingCallers[0]).toMatchObject({ guardAsymmetry: true, missingGuards: ["len(id) > 0"] });
    const same = (await graphOf(jobs(EXPIRE.replace("\tif rec.Locked || rec.Pinned {", '\tif rec.Status != "failed" {')), inputDiff))
      .symbols[0]!;
    expect(same.siblingCallers[0]).toMatchObject({ guardAsymmetry: false, missingGuards: [] });
  });

  test("a guard that only differs by the variable it is read from is the same guard", async () => {
    const renamed = EXPIRE.replace("rec.Status", "record.Status")
      .replace("rec Record", "record Record")
      .replace("\tif rec.Locked || rec.Pinned {", "\tif true {");
    const retry = (await graphOf(jobs(renamed), inputDiff)).symbols[0]!;
    expect(retry.siblingCallers[0]!.missingGuards).toEqual([]);
  });

  test("a change after the settling call, touching nothing it uses, gives no siblings", async () => {
    const retry = rows([
      "package jobs",
      "",
      "func RetryVersionMoves(st *Store, id string, rec Record) error {",
      "\terr := st.DeleteMove(id, 1)",
      "\tmetrics.Count(1)",
      "\treturn err",
      "}",
    ]);
    const diff = oneLine("pkg/jobs/retry.go", 5, "\tmetrics.Count(0)", "\tmetrics.Count(1)");
    expect((await graphOf(jobs(EXPIRE, retry), diff)).symbols[0]!.siblingCallers).toEqual([]);
  });

  test("a wrapper that settles through a method of its own name is not compared, nor is a sibling that is such a wrapper", async () => {
    const wrapper = rows([
      "package jobs",
      "",
      "func (s *Service) DeleteMove(id string) error {",
      '\tif id == "" {',
      "\t\treturn nil",
      "\t}",
      "\treturn s.repo.DeleteMove(id, 1)",
      "}",
    ]);
    const files = {
      ...jobs(EXPIRE),
      "pkg/jobs/service.go": wrapper,
      "pkg/jobs/wrapper2.go": rows([
        "package jobs",
        "",
        "func (w *Wrapper) DeleteMove(id string) error {",
        "\treturn w.st.DeleteMove(id, 2)",
        "}",
      ]),
    };
    const wrapped = (await graphOf(files, oneLine("pkg/jobs/service.go", 4, '\tif id == "x" {', '\tif id == "" {'))).symbols[0]!;
    expect(wrapped.name).toBe("DeleteMove");
    expect(wrapped.siblingCallers).toEqual([]);
    const retry = (await graphOf(files, inputDiff)).symbols[0]!;
    expect(retry.siblingCallers.map((s) => s.enclosingName)).toEqual(["ExpireMoves"]);
  });
});

describe("guardPredicates", () => {
  const texts = (lines: string[]) => guardPredicates(lines).map((p) => p.text);

  test("splits conditions on && and || and drops the wrapper of an if", () => {
    expect(texts(["\tif rec.Locked || (rec.Pinned && ok) {"])).toEqual(["rec.Locked", "rec.Pinned"]);
    expect(texts(["\t} else if x > 3 {", "\t\t&& y < 2 &&"])).toEqual(["x > 3", "y < 2"]);
  });

  test("takes the condition after a Go init statement and ignores error checks, constants and plain lines", () => {
    expect(texts(["\tif err := load(); err != nil {", "\tif v := m[id]; v.Closed {", "\tn := 3", "\tif true {"])).toEqual(["v.Closed"]);
  });

  test("compares by the member read, not the variable it is read from", () => {
    expect(guardPredicates(['\tif rec.Status != "x" {'])[0]!.key).toBe(guardPredicates(['\tif record.Status != "x" {'])[0]!.key);
  });
});

describe("skeletonOf", () => {
  test("returns null for a short body and for a long one with no structural line", () => {
    expect(skeletonOf(["func f() {", "\treturn", "}"])).toBeNull();
    expect(skeletonOf(["func f() {", ...Array.from({ length: 40 }, (_, i) => `\tx${i} := ${i}`), "}"])).toBeNull();
  });

  test("keeps the higher tiers first when the structural lines do not fit", () => {
    const body = [
      "func f() {",
      ...Array.from({ length: 40 }, (_, i) => `\thelper${i}(${i})`),
      "\ts.mu.Lock()",
      ...Array.from({ length: 10 }, (_, i) => `\tother${i}(${i})`),
      '\tpanic("x")',
      "}",
    ];
    const out = skeletonOf(body)!;
    expect(out.length).toBeLessThanOrEqual(25);
    expect(out).toContain("\ts.mu.Lock()");
    expect(out).toContain('\tpanic("x")');
    expect(out[0]).toBe("func f() {");
    expect(out.at(-1)).toBe("}");
  });
});

describe("structural anomalies", () => {
  const sibling = (retry: string, expire: string) => ({
    "pkg/jobs/store.go": rows([
      "package jobs",
      "",
      "type Store struct{}",
      "",
      "type Record struct {",
      "\tStatus string",
      "\tLocked bool",
      "}",
    ]),
    "pkg/jobs/retry.go": retry,
    "pkg/jobs/expire.go": expire,
  });

  test("a sibling settling call with a guard the changed call lacks is a guard_asymmetry anomaly, placed on the changed call", async () => {
    const retry = rows([
      "package jobs",
      "",
      "func RetryVersionMoves(st *Store, id string, rec Record) error {",
      "\tn := len(id)",
      "\treturn st.DeleteMove(id, n)",
      "}",
    ]);
    const expire = rows([
      "package jobs",
      "",
      "func ExpireMoves(st *Store, id string, rec Record) error {",
      "\tif rec.Locked {",
      "\t\treturn nil",
      "\t}",
      "\treturn st.DeleteMove(id, 0)",
      "}",
    ]);
    const graph = await graphOf(sibling(retry, expire), oneLine("pkg/jobs/retry.go", 4, "\tn := len(id) + 1", "\tn := len(id)"));
    expect(graph.anomalies).toEqual([
      {
        kind: "guard_asymmetry",
        symbol: "RetryVersionMoves",
        file: "pkg/jobs/retry.go",
        line: 5,
        detail: "DeleteMove is guarded by rec.Locked at 1 other call site, not before the call on line 5",
        related: [{ file: "pkg/jobs/expire.go", line: 7 }],
      },
    ]);
  });

  test("a method that uses a field the lock holders mutate, without holding the lock, is an unheld_lock anomaly", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    expect(graph.anomalies).toEqual([
      {
        kind: "unheld_lock",
        symbol: "Redact",
        file: "pkg/store/store.go",
        line: 24,
        detail: "Redact uses keys without holding mu, which Get, Set hold",
        related: [
          { file: "pkg/store/store.go", line: 11 },
          { file: "pkg/store/store.go", line: 17 },
        ],
      },
    ]);
  });

  test("a method that holds the lock has no unheld_lock anomaly", async () => {
    const files = {
      ...GO_FILES,
      "pkg/store/store.go": GO_FILES["pkg/store/store.go"]!.replace(
        "\tfor k := range s.keys {",
        "\ts.mu.Lock()\n\tfor k := range s.keys {",
      ).replace("\treturn text\n}", "\ts.mu.Unlock()\n\treturn text\n}"),
    };
    const diff = oneLine("pkg/store/store.go", 25, "\t\ttext = x(text)", "\t\ttext = capText(text, len(k))");
    expect((await graphOf(files, diff)).anomalies).toEqual([]);
  });

  const registry = (read: string, yieldLine: string, use: string, mutator = "this.sessions.delete(oldId);") =>
    rows([
      "export class Registry {",
      "  private sessions = new Map<string, Session>();",
      "",
      "  async renew(id: string) {",
      `    ${read}`,
      `    ${yieldLine}`,
      `    ${use}`,
      "  }",
      "",
      "  rekey(oldId: string, newId: string) {",
      `    ${mutator}`,
      "  }",
      "}",
    ]);

  test("a variable read from shared state, held across an await and passed to a mutating call while another method rekeys the state, is a toctou_yield anomaly", async () => {
    const files = {
      "src/registry.ts": registry("const session = this.sessions.get(id);", "await this.refresh(id);", "this.store.save(session);"),
    };
    const graph = await graphOf(files, oneLine("src/registry.ts", 7, "    this.store.save(null);", "    this.store.save(session);"));
    expect(graph.anomalies).toEqual([
      {
        kind: "toctou_yield",
        symbol: "renew",
        file: "src/registry.ts",
        line: 7,
        detail:
          "session is read from sessions on line 5, an await on line 6 follows, then it is passed to save on line 7, while rekey also mutates sessions",
        related: [{ file: "src/registry.ts", line: 11 }],
      },
    ]);
  });

  test("no yield between the read and the use, a use that is not a mutating call, or no other writer of the state gives no anomaly", async () => {
    const changed = oneLine("src/registry.ts", 7, "    this.store.save(null);", "    this.store.save(session);");
    const noYield = registry("const session = this.sessions.get(id);", "this.audit(id);", "this.store.save(session);");
    expect((await graphOf({ "src/registry.ts": noYield }, changed)).anomalies).toEqual([]);
    const readOnly = registry("const session = this.sessions.get(id);", "await this.refresh(id);", "this.log(session);");
    expect(
      (await graphOf({ "src/registry.ts": readOnly }, oneLine("src/registry.ts", 7, "    this.log(null);", "    this.log(session);")))
        .anomalies,
    ).toEqual([]);
    const alone = registry(
      "const session = this.sessions.get(id);",
      "await this.refresh(id);",
      "this.store.save(session);",
      "this.other = 1;",
    );
    expect((await graphOf({ "src/registry.ts": alone }, changed)).anomalies).toEqual([]);
  });

  test("a changed line outside the read-to-use window gives no anomaly", async () => {
    const files = {
      "src/registry.ts": registry("const session = this.sessions.get(id);", "await this.refresh(id);", "this.store.save(session);"),
    };
    expect(
      (
        await graphOf(
          files,
          oneLine("src/registry.ts", 2, "  private sessions = new Map();", "  private sessions = new Map<string, Session>();"),
        )
      ).anomalies,
    ).toEqual([]);
  });

  test("a Go value read from a map, held across an Unlock and passed to a settling call while another method rekeys the map", async () => {
    const files = {
      "pkg/srv/srv.go": rows([
        "package srv",
        "",
        "type Server struct {",
        "\tmu       sync.Mutex",
        "\tsessions map[string]*Session",
        "}",
        "",
        "func (s *Server) Renew(id string) {",
        "\ts.mu.Lock()",
        "\tsess := s.sessions[id]",
        "\ts.mu.Unlock()",
        "\ts.store.Save(sess)",
        "}",
        "",
        "func (s *Server) Rekey(oldID, newID string) {",
        "\ts.mu.Lock()",
        "\ts.sessions[newID] = s.sessions[oldID]",
        "\tdelete(s.sessions, oldID)",
        "\ts.mu.Unlock()",
        "}",
      ]),
    };
    const graph = await graphOf(files, oneLine("pkg/srv/srv.go", 12, "\ts.store.Save(nil)", "\ts.store.Save(sess)"));
    const toctou = graph.anomalies!.filter((a) => a.kind === "toctou_yield");
    expect(toctou).toHaveLength(1);
    expect(toctou[0]).toMatchObject({ symbol: "Renew", file: "pkg/srv/srv.go", line: 12, related: [{ file: "pkg/srv/srv.go", line: 17 }] });
    expect(toctou[0]!.detail).toContain("an Unlock on line 11");
  });

  test("anomalies are capped, sorted, and the rest is counted in a note", async () => {
    const files = {
      "src/registry.ts": registry("const session = this.sessions.get(id);", "await this.refresh(id);", "this.store.save(session);"),
    };
    const graph = await graphOf(files, oneLine("src/registry.ts", 7, "    this.store.save(null);", "    this.store.save(session);"), {
      caps: { anomalies: 0 },
    });
    expect(graph.anomalies).toEqual([]);
    expect(graph.notes).toContain("1 more structural anomalies not shown");
  });
});

describe("frontier hints", () => {
  test("a graph with nothing cut has an empty frontier on every symbol", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    expect(graph.symbols.map((s) => s.frontier)).toEqual([[]]);
  });

  test("a hop2 budget that runs out is named for the callee it left", async () => {
    const files = {
      "src/a.ts": 'import { w1 } from "./w";\nimport { w2 } from "./w";\nexport function main() {\n  w1();\n  w2();\n}\n',
      "src/w.ts": [
        "export function w1() {\n  return inner1();\n}",
        "export function w2() {\n  return inner2();\n}",
        "export function inner1() {\n  return 1;\n}",
        "export function inner2() {\n  return 2;\n}",
        "",
      ].join("\n"),
    };
    const diff = "+++ b/src/a.ts\n@@ -4,2 +4,2 @@\n-  w0();\n-  w9();\n+  w1();\n+  w2();";
    const main = (await graphOf(files, diff, { caps: { hop2: 1 } })).symbols[0]!;
    expect(main.hop2.map((h) => h.name)).toEqual(["inner1"]);
    expect(main.frontier).toContainEqual(expect.objectContaining({ kind: "hop2_capped", target: "inner2", file: "src/w.ts" }));
  });

  test("the frontier is sorted by place and holds no duplicates", async () => {
    const symbol = (await graphOf(GO_FILES, GO_DIFF, { caps: { resolverCalls: 0 } })).symbols[0]!;
    const places = symbol.frontier.map((h) => `${h.file}:${h.line}`);
    expect(places).toEqual([...places].sort());
    expect(new Set(symbol.frontier.map((h) => JSON.stringify(h))).size).toBe(symbol.frontier.length);
  });
});

describe("determinism", () => {
  test("the graph of the same change is the same bytes on every run, with the new facts in it", async () => {
    const files = {
      "src/registry.ts": [
        "export class Registry {",
        "  private sessions = new Map<string, Session>();",
        "",
        "  async renew(id: string) {",
        "    const session = this.sessions.get(id);",
        "    await this.refresh(id);",
        "    this.store.save(session);",
        "  }",
        "",
        "  rekey(oldId: string, newId: string) {",
        "    this.sessions.delete(oldId);",
        "  }",
        "}",
        "",
      ].join("\n"),
    };
    const diff = oneLine("src/registry.ts", 7, "    this.store.save(null);", "    this.store.save(session);");
    const first = JSON.stringify(await graphOf(files, diff));
    expect(JSON.stringify(await graphOf(files, diff))).toBe(first);
    expect(first).toContain('"anomalies":[{"kind":"toctou_yield"');
    expect(first).toContain('"frontier":[]');
  });
});

describe("mutating callee names", () => {
  test("a name that starts like a mutating verb but is another word is not a mutating call", () => {
    for (const name of ["address", "settings", "setup", "putty", "closer", "markdown"]) expect(mutates(name)).toBe(false);
    for (const name of ["set", "Set", "SetState", "saveUser", "delete_row", "Close", "Update2"]) expect(mutates(name)).toBe(true);
  });
});

describe("frontierOf", () => {
  test("keeps the first sixteen hints in place order and counts the rest", () => {
    const hints = Array.from({ length: 20 }, (_, i) => ({
      kind: "hop2_capped" as const,
      target: `callee${i}`,
      file: "a.go",
      line: i + 1,
      detail: "not expanded",
    }));
    const out = frontierOf([...hints, ...hints]);
    expect(out).toHaveLength(17);
    expect(out[15]!.line).toBe(16);
    expect(out[16]).toMatchObject({ kind: "frontier_capped", detail: "4 more hints not shown" });
  });
});
