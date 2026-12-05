import { afterEach, describe, expect, test } from "bun:test";
import { languageFor, loadGrammar, parse, parserFailures, resetParserForTests } from "./parser.ts";

afterEach(() => resetParserForTests());

describe("languageFor", () => {
  test("maps extensions to a grammar", () => {
    expect(languageFor("a/b.ts")).toBe("typescript");
    expect(languageFor("a/b.mts")).toBe("typescript");
    expect(languageFor("a/b.cts")).toBe("typescript");
    for (const ext of ["tsx", "jsx", "js", "mjs", "cjs"]) expect(languageFor(`a/b.${ext}`)).toBe("tsx");
    expect(languageFor("pkg/main.go")).toBe("go");
  });

  test("returns null for anything else, declaration files and test-looking names included only by extension", () => {
    for (const path of ["a.py", "a.rs", "README.md", "Makefile", "go.mod", "a.ts.map", "a.go.txt", ""])
      expect(languageFor(path)).toBeNull();
  });
});

describe("parse", () => {
  test("parses TypeScript, TSX and Go from the vendored grammars", async () => {
    const ts = await parse("a.ts", "export function f(x: number): number { return x + 1 }");
    const tsx = await parse("a.tsx", "export const A = () => <div>hi</div>;");
    const go = await parse("a.go", "package a\nfunc F() int { return 1 }\n");
    try {
      expect(ts?.language).toBe("typescript");
      expect(ts?.tree.rootNode.type).toBe("program");
      expect(ts?.hasError).toBe(false);
      expect(tsx?.language).toBe("tsx");
      expect(tsx?.hasError).toBe(false);
      expect(go?.language).toBe("go");
      expect(go?.tree.rootNode.type).toBe("source_file");
    } finally {
      ts?.tree.delete();
      tsx?.tree.delete();
      go?.tree.delete();
    }
  });

  test("a file that does not parse cleanly still returns a tree and says so", async () => {
    const r = await parse("a.ts", "export function ok() { return 1 }\nexport function broken( {\n");
    expect(r).not.toBeNull();
    expect(r?.hasError).toBe(true);
    r?.tree.delete();
  });

  test("an unsupported path returns null without recording a failure", async () => {
    expect(await parse("a.py", "x = 1")).toBeNull();
    expect(parserFailures()).toEqual([]);
  });

  test("initialisation is memoized: concurrent first calls share one load", async () => {
    const [a, b] = await Promise.all([loadGrammar("go"), loadGrammar("go")]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  test("loading the runtime and grammars and parsing never touch the network (docs/on-your-machine.md cites this test)", async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = ((input: unknown) => {
      calls.push(String(input));
      throw new Error("fetch must not be called");
    }) as unknown as typeof fetch;
    try {
      for (const [path, source] of [
        ["a.ts", "const a = 1"],
        ["a.tsx", "const b = <i/>"],
        ["a.go", "package a"],
      ] as const) {
        const r = await parse(path, source);
        expect(r).not.toBeNull();
        r?.tree.delete();
      }
    } finally {
      globalThis.fetch = real;
    }
    expect(calls).toEqual([]);
  });

  test("never throws: a runtime that cannot load returns null and records why", async () => {
    resetParserForTests({ vendorDir: "/nonexistent/vendor" });
    expect(await parse("a.ts", "const x = 1")).toBeNull();
    expect(await parse("a.go", "package a")).toBeNull();
    const failures = parserFailures();
    expect(failures.length).toBeGreaterThan(0);
    expect(failures[0]).toMatch(/tree-sitter|runtime|grammar/i);
  });
});
