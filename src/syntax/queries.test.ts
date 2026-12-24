import { describe, expect, test } from "bun:test";
import { parse, type LanguageName } from "./parser.ts";
import { extractFacts, queryFor, type FileFacts } from "./queries.ts";

async function facts(path: string, source: string): Promise<FileFacts> {
  const parsed = await parse(path, source);
  expect(parsed).not.toBeNull();
  try {
    const f = await extractFacts(path, parsed!);
    expect(f).not.toBeNull();
    return f!;
  } finally {
    parsed!.tree.delete();
  }
}

const GO = `package keystore

import (
	"sync"
	ks "example.com/x/keystore"
	"fmt"
)

const Limit = 4

var global int

type KeyStore struct {
	mu   sync.Mutex
	keys map[string]string
	a, b int
	sync.RWMutex
}

type Reader interface {
	Read() int
}

type ID string

func (k *KeyStore) Redact(s string) string {
	k.mu.Lock()
	defer k.mu.Unlock()
	x := ks.Redact(s)
	return capStderr(x, k.n)
}

func capStderr(b []byte) []byte { return b }
`;

const TS = `import { f, g as h } from "./lib";
import def from "pkg";
import * as ns from "ns";
export { re } from "./re";

export function foo(a: number) {
  return h(a) + ns.run(a);
}
export const bar = (x: number) => x + 1;
const hidden = function () {};
const top: number = 5;
export class C extends D {
  name: string;
  handler = () => 1;
  method(x: number) {
    return this.helper(x);
  }
}
export interface I { m(): void }
export type T = { a: number };
const o = { q: 1 };
function inner() { const local = () => 1; }
window.electronAPI.start(1);
const z = new Foo();
obj?.go();
const read = a.b.c;
`;

describe("Go queries", () => {
  test("definitions with kinds, receivers and containers", async () => {
    const { defs } = await facts("pkg/ks.go", GO);
    const by = (name: string, container: string | null = null) => defs.find((d) => d.name === name && d.container === container);
    expect(by("KeyStore")).toMatchObject({ kind: "struct", startLine: 13, endLine: 18, file: "pkg/ks.go" });
    expect(by("Reader")?.kind).toBe("interface");
    expect(by("Read", "Reader")?.kind).toBe("interface_method");
    expect(by("ID")).toMatchObject({ kind: "type", typeText: "string" });
    expect(by("Redact", "KeyStore")).toMatchObject({ kind: "method", startLine: 26, endLine: 31 });
    expect(by("capStderr")).toMatchObject({ kind: "function", startLine: 33, endLine: 33 });
    expect(by("Limit")?.kind).toBe("const");
    expect(by("global")).toMatchObject({ kind: "var", typeText: "int" });
  });

  test("a Go interface method signature is an interface_method with the interface as its container, never a method", async () => {
    const { defs } = await facts("pkg/ks.go", GO);
    expect(defs.filter((d) => d.name === "Read")).toEqual([
      expect.objectContaining({ kind: "interface_method", container: "Reader", startLine: 21, endLine: 21 }),
    ]);
    expect(defs.some((d) => d.kind === "method" && d.name === "Read")).toBe(false);
  });

  test("struct fields carry their type text, including grouped and embedded fields", async () => {
    const { defs } = await facts("ks.go", GO);
    const fields = defs.filter((d) => d.kind === "field").map((d) => [d.name, d.container, d.typeText]);
    expect(fields).toEqual([
      ["mu", "KeyStore", "sync.Mutex"],
      ["keys", "KeyStore", "map[string]string"],
      ["a", "KeyStore", "int"],
      ["b", "KeyStore", "int"],
      ["RWMutex", "KeyStore", "sync.RWMutex"],
    ]);
  });

  test("calls keep the qualifier and selectors that are not callees are listed apart", async () => {
    const { occurrences } = await facts("ks.go", GO);
    const calls = occurrences.filter((o) => o.kind === "call").map((o) => [o.name, o.qualifier, o.line]);
    expect(calls).toContainEqual(["Redact", "ks", 29]);
    expect(calls).toContainEqual(["Lock", "k.mu", 27]);
    expect(calls).toContainEqual(["capStderr", null, 30]);
    const selectors = occurrences.filter((o) => o.kind === "selector").map((o) => [o.name, o.qualifier, o.line]);
    expect(selectors).toContainEqual(["mu", "k", 27]);
    expect(selectors).toContainEqual(["n", "k", 30]);
    expect(selectors.map((s) => s[0])).not.toContain("Lock");
  });

  test("each occurrence carries the column of its own name, in UTF-16 units", async () => {
    const { occurrences } = await facts("c.go", 'package c\n\nfunc f() {\n\ts := "😀"; g(h(1), g(2)); _ = s\n}\n');
    const calls = occurrences.filter((o) => o.kind === "call").map((o) => [o.name, o.column]);
    const text = '\ts := "😀"; g(h(1), g(2)); _ = s';
    expect(calls).toEqual([
      ["g", text.indexOf("g(")],
      ["h", text.indexOf("h(")],
      ["g", text.lastIndexOf("g(")],
    ]);
  });

  test("a major-version suffix or a version dot is not the package name, and an alias always wins", async () => {
    const src =
      'package c\n\nimport (\n\t"example.com/x/foo/v2"\n\t"gopkg.in/yaml.v3"\n\tbar "example.com/x/bar/v3"\n\t"example.com/x/plain"\n)\n';
    const { imports } = await facts("c.go", src);
    expect(imports.map((i) => [i.module, i.bindings[0]!.local])).toEqual([
      ["example.com/x/foo/v2", "foo"],
      ["gopkg.in/yaml.v3", "yaml"],
      ["example.com/x/bar/v3", "bar"],
      ["example.com/x/plain", "plain"],
    ]);
  });

  test("imports: the path, and the alias or the last path element as the local name", async () => {
    const { imports } = await facts("ks.go", GO);
    expect(imports.map((i) => [i.module, i.bindings[0]!.local])).toEqual([
      ["sync", "sync"],
      ["example.com/x/keystore", "ks"],
      ["fmt", "fmt"],
    ]);
  });
});

describe("TypeScript queries", () => {
  test("top-level definitions, exported arrow functions and class members", async () => {
    const { defs } = await facts("src/a.ts", TS);
    const by = (name: string) => defs.find((d) => d.name === name);
    expect(by("foo")).toMatchObject({ kind: "function", container: null, startLine: 6, endLine: 8 });
    expect(by("bar")).toMatchObject({ kind: "function", startLine: 9, endLine: 9 });
    expect(by("hidden")?.kind).toBe("function");
    expect(by("top")).toMatchObject({ kind: "const", typeText: "number" });
    expect(by("C")).toMatchObject({ kind: "class", startLine: 12, endLine: 18 });
    expect(by("name")).toMatchObject({ kind: "field", container: "C", typeText: "string" });
    expect(by("handler")).toMatchObject({ kind: "method", container: "C" });
    expect(by("method")).toMatchObject({ kind: "method", container: "C", startLine: 15, endLine: 17 });
    expect(by("I")?.kind).toBe("interface");
    expect(by("T")?.kind).toBe("type");
    expect(defs.map((d) => d.name)).not.toContain("local");
  });

  test("calls with qualifiers, constructors, optional chains and selectors", async () => {
    const { occurrences } = await facts("src/a.ts", TS);
    const calls = occurrences.filter((o) => o.kind === "call").map((o) => [o.name, o.qualifier]);
    expect(calls).toContainEqual(["h", null]);
    expect(calls).toContainEqual(["run", "ns"]);
    expect(calls).toContainEqual(["helper", "this"]);
    expect(calls).toContainEqual(["start", "window.electronAPI"]);
    expect(calls).toContainEqual(["Foo", null]);
    expect(calls).toContainEqual(["go", "obj"]);
    const selectors = occurrences.filter((o) => o.kind === "selector").map((o) => [o.name, o.qualifier]);
    expect(selectors).toContainEqual(["c", "a.b"]);
    expect(selectors.map((s) => s[0])).not.toContain("run");
  });

  test("imports with module strings and bindings, re-exports included", async () => {
    const { imports } = await facts("src/a.ts", TS);
    expect(imports).toEqual([
      {
        module: "./lib",
        bindings: [
          { imported: "f", local: "f" },
          { imported: "g", local: "h" },
        ],
        line: 1,
      },
      { module: "pkg", bindings: [{ imported: "default", local: "def" }], line: 2 },
      { module: "ns", bindings: [{ imported: "*", local: "ns" }], line: 3 },
      { module: "./re", bindings: [{ imported: "re", local: "re" }], line: 4 },
    ]);
  });

  test("TSX and JavaScript files go through the TSX grammar", async () => {
    const tsx = await facts("a.tsx", "export const A = () => <div onClick={go()}>x</div>;\nfunction go() {}");
    expect(tsx.defs.map((d) => [d.name, d.kind])).toEqual([
      ["A", "function"],
      ["go", "function"],
    ]);
    expect(tsx.occurrences.map((o) => o.name)).toContain("go");
    const js = await facts("a.js", "class K { m() { return other(); } }\nmodule.exports = K;");
    expect(js.defs.map((d) => [d.name, d.kind, d.container])).toEqual([
      ["K", "class", null],
      ["m", "method", "K"],
    ]);
  });
});

describe("queries", () => {
  const languages: LanguageName[] = ["typescript", "tsx", "go", "python"];
  const compiled = Promise.all(languages.map((l) => queryFor(l)));
  test("compile on every grammar", async () => {
    expect((await compiled).map((q) => q !== null)).toEqual([true, true, true, true]);
  });
});
