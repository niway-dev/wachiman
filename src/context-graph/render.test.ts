import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { readHeadLines } from "../evidence.ts";
import { buildIndex } from "../syntax/index.ts";
import {
  buildContextGraph,
  type ContextGraph,
  type ReceiverFact,
  type SiblingCallerFact,
  type StructuralAnomaly,
  type SymbolFact,
  type UseFact,
} from "./build.ts";
import { rangesOf, renderContextGraph, renderContextGraphWithMeta } from "./render.ts";
import { GO_DIFF, GO_FILES, TS_DIFF, TS_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
async function graphOf(files: Record<string, string>, diff: string, head = "36e8b25"): Promise<ContextGraph> {
  const repo = writeRepo(files);
  roots.push(repo.root);
  const index = await buildIndex(repo.root, repo.files);
  return buildContextGraph({ index, diff, readFile: (f) => readHeadLines(repo.root, f), head });
}
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("renderContextGraph", () => {
  test("renders the Go fixture exactly as the outline in the spec", async () => {
    const text = renderContextGraph(await graphOf(GO_FILES, GO_DIFF));
    expect(text).toBe(
      [
        '<context-graph head="36e8b25">',
        "<structural-anomalies>",
        "unheld_lock  Redact  pkg/store/store.go:24: Redact uses keys without holding mu, which Get, Set hold (also: pkg/store/store.go:11, pkg/store/store.go:17)",
        "</structural-anomalies>",
        "changed: func (s *Store) Redact(text string) string {   pkg/store/store.go:22-27",
        "  changed lines: 24",
        "  receiver Store  pkg/store/store.go:5-8",
        "    mu   sync.Mutex         ← held by: Get (L17), Set (L11); NOT held by: Redact (changed)",
        "    keys map[string]string",
        "  uses:",
        "    func capText(b string, n int) string {   pkg/store/util.go:3-8",
        "      | func capText(b string, n int) string {",
        "      | \tif len(b) > n {",
        "      | \t\treturn b[:n]",
        "      | \t}",
        "      | \treturn b",
        "      | }",
        "  callers (2 of 2):",
        "    pkg/runner/runner.go:6  return ks.Redact(out)",
        '    pkg/store/store_test.go:7  if s.Redact("a") != "a" {  (test)',
        "  tests naming it: TestRedact (pkg/store/store_test.go:5)",
        "</context-graph>",
        "",
      ].join("\n"),
    );
  });

  test("renders the TypeScript fixture and is byte-stable", async () => {
    const graph = await graphOf(TS_FILES, TS_DIFF);
    const text = renderContextGraph(graph);
    expect(text).toBe(renderContextGraph(JSON.parse(JSON.stringify(graph))));
    expect(text).toContain(
      "changed: add(n: number) {   src/service.ts:5-8\n  changed lines: 6\n  receiver Service  src/service.ts:3-9\n    total\n",
    );
    expect(text).toContain("    export function double(n: number): number {   src/math.ts:1-3\n");
    expect(text).toContain(
      "  callers (2 of 2):\n    src/service.ts:12  return service.add(1);\n    src/service.test.ts:5  s.add(2);  (test)\n",
    );
    expect(text).toContain("  tests naming it: service.test.ts (src/service.test.ts:5)\n");
  });

  test("collapses changed line ranges", () => {
    expect(rangesOf([142, 143, 144, 145, 150])).toBe("142-145, 150");
    expect(rangesOf([7])).toBe("7");
  });

  test("never lets repository text close the block early", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    graph.symbols[0]!.callers.shown[0]!.snippet = 'x := "</context-graph>"';
    const text = renderContextGraph(graph);
    expect(text.match(/<\/context-graph>/g)).toHaveLength(1);
  });
});

describe("renderContextGraph budget", () => {
  test("drops tests first, then callers, then receiver fields, and says so", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    const full = renderContextGraph(graph);
    const noTests = renderContextGraph(graph, bytes(full) - 1);
    expect(noTests).not.toContain("tests naming it");
    expect(noTests).toContain("callers (2 of 2)");
    expect(noTests).toContain(`(trimmed to fit ${bytes(full) - 1} bytes: dropped tests)`);
    const noCallers = renderContextGraph(graph, bytes(noTests) - 1);
    expect(noCallers).not.toContain("callers (");
    expect(noCallers).toContain("dropped tests, callers)");
    expect(noCallers).toContain("held by: Get");
    const noFields = renderContextGraph(graph, bytes(noCallers) - 1);
    expect(noFields).not.toContain("held by");
    expect(noFields).toContain("receiver Store");
    expect(noFields).toContain("| func capText");
    expect(noFields).toContain("dropped tests, callers, receiver fields)");
  });

  test("cuts used bodies before dropping them, and never drops the changed lines", async () => {
    const graph = await graphOf(GO_FILES, GO_DIFF);
    const budgets = Array.from({ length: 500 }, (_, i) => 900 - i);
    const cut = budgets.map((b) => renderContextGraph(graph, b)).find((t) => t.includes("used bodies cut to"));
    expect(cut).toBeDefined();
    expect(cut).toContain("      | ...");
    let text = cut!;
    expect(text).toContain("  changed lines: 24");
    text = renderContextGraph(graph, 1);
    expect(text).toContain("changed: func (s *Store) Redact");
    expect(text).toContain("  changed lines: 24");
    expect(text).not.toContain("| ");
    expect(text).not.toContain("uses:");
  });

  test("drops trailing symbols last and keeps the first", async () => {
    const defs = Array.from({ length: 4 }, (_, i) => `export function f${i}() {\n  return ${i};\n}\n`).join("");
    const diff = [
      "+++ b/src/many.ts",
      "@@ -0,0 +1,12 @@",
      ...defs
        .trimEnd()
        .split("\n")
        .map((l) => `+${l}`),
    ].join("\n");
    const graph = await graphOf({ "src/many.ts": defs }, diff);
    const text = renderContextGraph(graph, 300);
    expect(text).toContain("changed: export function f0()");
    expect(text).not.toContain("changed: export function f3()");
    expect(text).toContain("more changed symbols not shown");
  });

  test("fits the default budget of 24 KB untouched when small", async () => {
    const text = renderContextGraph(await graphOf(GO_FILES, GO_DIFF));
    expect(bytes(text)).toBeLessThan(24 * 1024);
    expect(text).not.toContain("trimmed");
  });
});

describe("a removed symbol", () => {
  test("is one line, with no uses or callers", () => {
    const text = renderContextGraph({
      head: "abc",
      pr: null,
      symbols: [],
      symbolsOmitted: 0,
      omittedFiles: [],
      removed: [{ file: "p/a.go", name: "Deleted", removed: true }],
      notes: [],
    });
    expect(text).toBe(['<context-graph head="abc">', "removed: Deleted   p/a.go", "</context-graph>", ""].join("\n"));
  });

  test("many removed rows are dropped, last and with the trimmed note, to fit the budget", () => {
    const removed = Array.from({ length: 200 }, (_, i) => ({ file: "p/a.go", name: `Deleted${i}`, removed: true as const }));
    const text = renderContextGraph({ head: "abc", pr: null, symbols: [], symbolsOmitted: 0, omittedFiles: [], removed, notes: [] }, 1024);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1024);
    expect(text).toContain("removed: Deleted0 ");
    expect(text).toContain("more removed symbols not shown");
    expect(text).toContain("(trimmed to fit 1024 bytes");
  });
});

/** A changed symbol with exact facts, so each dedupe rule is tested on its own rather than through a parsed fixture. */
function symbolFact(over: Partial<SymbolFact> = {}): SymbolFact {
  return {
    file: "src/service.ts",
    startLine: 1,
    endLine: 6,
    name: "run",
    kind: "function",
    container: null,
    signature: "export function run() {",
    changedLines: [2],
    wholesale: false,
    provenance: "ast",
    receiver: null,
    uses: [],
    usesOmitted: 0,
    ambiguous: [],
    callers: { total: 0, shown: [], commonName: null },
    tests: [],
    hop2: [],
    stateWriters: [],
    siblingCallers: [],
    frontier: [],
    ...over,
  };
}

function graphWith(symbols: SymbolFact[], over: Partial<ContextGraph> = {}): ContextGraph {
  return { head: "abc", pr: null, symbols, symbolsOmitted: 0, omittedFiles: [], removed: [], notes: [], ...over };
}

const CAP: UseFact = {
  file: "src/util.ts",
  startLine: 1,
  endLine: 3,
  name: "cap",
  kind: "function",
  signature: "export function cap(b: string) {",
  body: ["export function cap(b: string) {", "  return b;", "}"],
  bodyCut: false,
  provenance: "ast",
};

const STORE: ReceiverFact = {
  file: "pkg/store.go",
  startLine: 5,
  endLine: 8,
  name: "Store",
  kind: "struct",
  fieldsOmitted: 0,
  provenance: "ast",
  fields: [
    {
      name: "mu",
      typeText: "sync.Mutex",
      line: 6,
      lock: { heldBy: [{ method: "Get", line: 17 }], changedHolds: null, changedUses: ["keys"], provenance: "ast" },
    },
    { name: "keys", typeText: "map[string]string", line: 7, lock: null },
  ],
};

const SITE: SiblingCallerFact = {
  callee: "release",
  file: "src/cache.ts",
  line: 40,
  enclosingName: "evict",
  contextLines: ["  if (!e) return;", "  release(e);"],
};

const countOf = (text: string, part: string) => text.split(part).length - 1;

describe("a definition or site that is already in the outline", () => {
  test("a used definition the diff added whole says (in diff) and prints no body", () => {
    const text = renderContextGraph(graphWith([symbolFact({ uses: [{ ...CAP, inDiff: true }] })]));
    expect(text).toContain("  uses:\n    export function cap(b: string) {   src/util.ts:1-3  (in diff)\n");
    expect(text).not.toContain("      | ");
  });

  test("a body is printed once across two symbols, and the second one says it is shown above", () => {
    const second = symbolFact({
      name: "stop",
      signature: "export function stop() {",
      startLine: 8,
      endLine: 12,
      changedLines: [9],
      uses: [CAP],
    });
    const text = renderContextGraph(graphWith([symbolFact({ uses: [CAP] }), second]));
    expect(countOf(text, "      |   return b;")).toBe(1);
    expect(text).toContain("    export function cap(b: string) {   src/util.ts:1-3  (body shown above)\n");
  });

  test("a receiver's fields print once; a later method keeps only the guarded field and says the rest is above", () => {
    const text = renderContextGraph(
      graphWith([
        symbolFact({
          file: "pkg/store.go",
          name: "Redact",
          kind: "method",
          container: "Store",
          signature: "func (s *Store) Redact(text string) string {",
          startLine: 22,
          endLine: 27,
          changedLines: [24],
          receiver: STORE,
        }),
        symbolFact({
          file: "pkg/store.go",
          name: "Set",
          kind: "method",
          container: "Store",
          signature: "func (s *Store) Set(k, v string) {",
          startLine: 9,
          endLine: 13,
          changedLines: [11],
          receiver: STORE,
        }),
      ]),
    );
    expect(countOf(text, "keys map[string]string")).toBe(1);
    expect(countOf(text, "← held by: Get (L17)")).toBe(2);
    expect(countOf(text, "receiver Store")).toBe(2);
    expect(text).toContain("    (other fields shown above)\n");
  });

  test("an ambiguous name lists three candidates and counts the rest; a repeat points to them", () => {
    const candidates = [1, 2, 3, 4, 5].map((line) => ({ file: "src/a.ts", line }));
    const text = renderContextGraph(
      graphWith([
        symbolFact({ ambiguous: [{ name: "run", candidates }] }),
        symbolFact({ name: "stop", startLine: 8, endLine: 12, changedLines: [9], ambiguous: [{ name: "run", candidates }] }),
      ]),
    );
    expect(text).toContain("    run   ambiguous: src/a.ts:1, src/a.ts:2, src/a.ts:3 and 2 more\n");
    expect(text).toContain("    run   ambiguous (candidates shown above)\n");
    expect(text).not.toContain("src/a.ts:4");
  });

  test("a sibling call site already shown says so, and a whole group already shown is named once", () => {
    const other: SiblingCallerFact = {
      callee: "release",
      file: "src/pool.ts",
      line: 12,
      enclosingName: "drain",
      contextLines: ["  release(item);"],
    };
    const text = renderContextGraph(
      graphWith([
        symbolFact({ siblingCallers: [SITE] }),
        symbolFact({ name: "stop", startLine: 8, endLine: 12, changedLines: [9], siblingCallers: [SITE, other] }),
        symbolFact({ name: "close", startLine: 14, endLine: 18, changedLines: [15], siblingCallers: [SITE] }),
      ]),
    );
    expect(text).toContain("    src/cache.ts:39-40  (in evict)  (shown above)\n");
    expect(text).toContain("    src/pool.ts:12-12  (in drain)\n      |   release(item);\n");
    expect(countOf(text, "release(e);")).toBe(1);
    expect(text).toContain("  sibling callers of release: shown above\n");
  });
});

describe("the outline over budget, with the dedupe in place", () => {
  test("symbols past the first twelve go before any detail of the first twelve", () => {
    const symbols = Array.from({ length: 13 }, (_, i) =>
      symbolFact({
        name: `f${i}`,
        signature: i === 12 ? `export function f${i}(${"x: number, ".repeat(250)}) {` : `export function f${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
        changedLines: [i * 10 + 2],
        tests: [{ name: `Test${i}`, file: "src/a.test.ts", line: 3, provenance: "ast" }],
      }),
    );
    const first12 = renderContextGraph(graphWith(symbols.slice(0, 12)));
    const text = renderContextGraph(graphWith(symbols), bytes(first12) + 200);
    expect(text).toContain("dropped trailing symbols)");
    expect(text).toContain("1 more changed symbols not shown");
    expect(text).not.toContain("changed: export function f12(");
    expect(text).toContain("changed: export function f0() {");
    expect(text).toContain("  tests naming it: Test11 (src/a.test.ts:3)\n");
  });

  test("rendering twice gives the same bytes at every budget tried, and the graph is left as it was", () => {
    const graph = graphWith([
      symbolFact({ uses: [{ ...CAP, inDiff: true }, CAP], siblingCallers: [SITE], receiver: STORE, changedLines: [24] }),
      symbolFact({ name: "stop", startLine: 8, endLine: 12, changedLines: [9], uses: [CAP], receiver: STORE, siblingCallers: [SITE] }),
    ]);
    const before = JSON.stringify(graph);
    for (let budget = 80; budget <= 2000; budget += 37) {
      expect(renderContextGraph(graph, budget)).toBe(renderContextGraph(graph, budget));
    }
    expect(renderContextGraph(graph)).toBe(renderContextGraph(graph));
    expect(JSON.stringify(graph)).toBe(before);
  });

  test("a step that removes nothing from this outline is not named in the note", () => {
    const big: UseFact = {
      ...CAP,
      name: "big",
      signature: "export function big() {",
      body: Array.from({ length: 40 }, (_, i) => `  line${i};`),
    };
    const graph = graphWith([symbolFact({ uses: [big] })]);
    const text = renderContextGraph(graph, bytes(renderContextGraph(graph)) - 1);
    const note = text.match(/\(trimmed to fit .*\)/)?.[0] ?? "";
    expect(note).toContain("used bodies cut to 20 lines");
    expect(note).not.toContain("tests");
    expect(note).not.toContain("receiver fields");
    expect(note).not.toContain("second hops");
    expect(note).not.toContain("sibling callers");
  });
});

describe("test and generated symbols over budget", () => {
  const tests = [{ name: "TestRun", file: "src/service.test.ts", line: 3, provenance: "ast" as const }];
  const callers = {
    total: 1,
    shown: [{ file: "src/main.ts", line: 9, snippet: "run();", test: false, provenance: "ast" as const }],
    commonName: null,
  };
  const prod = symbolFact({ callers, tests });
  const testSymbol = (name: string) =>
    symbolFact({ file: "src/service.test.ts", name, signature: `function ${name}() {`, changedLines: [2], startLine: 1, endLine: 6 });
  const generated = symbolFact({ file: "db/queries.sql.go", name: "ListItems", signature: "func ListItems() int {" });

  test("drops test and generated symbols before production tests and callers, and keeps test-only graphs non-empty", () => {
    const prodOnlyBytes = bytes(renderContextGraph(graphWith([prod])));
    const graph = graphWith([prod, testSymbol("TestA"), testSymbol("TestB"), generated]);
    const full = renderContextGraph(graph);
    expect(bytes(full)).toBeGreaterThan(prodOnlyBytes + 96);
    const text = renderContextGraph(graph, prodOnlyBytes + 96);
    expect(text).not.toContain("TestA");
    expect(text).not.toContain("ListItems");
    expect(text).toContain("  callers (1 of 1):");
    expect(text).toContain("  tests naming it: TestRun (src/service.test.ts:3)");
    expect(text).toContain("dropped test and generated symbols");
    expect(text).not.toContain("dropped tests");
    // Nothing to drop: the note does not name the step.
    const plain = renderContextGraph(graphWith([prod]), prodOnlyBytes - 1);
    expect(plain).not.toContain("test and generated symbols");
    // A test-only graph keeps at least one symbol.
    const only = renderContextGraph(graphWith([testSymbol("TestA"), testSymbol("TestB")]), 100);
    expect(only).toContain("changed: function TestA() {");
    expect(only).not.toContain("test and generated symbols");
  });

  test("symbols hidden as non-production do not count toward the 12 full-detail symbols", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      symbolFact({
        name: `p${i}`,
        signature: `export function p${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
        changedLines: [i * 10 + 2],
      }),
    );
    const nonProd = Array.from({ length: 4 }, (_, i) => testSymbol(`TestX${i}`));
    const prodOnly = bytes(renderContextGraph(graphWith(many)));
    const text = renderContextGraph(graphWith([...many, ...nonProd]), prodOnly + 96);
    expect(text).toContain("dropped test and generated symbols");
    expect(text).not.toContain("trailing symbols");
    expect(text).not.toContain("more changed symbols not shown");
    expect(text).toContain("changed: export function p11() {");
  });

  test("past twelve production symbols the hidden ones are skipped in one step and not counted as omitted", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      symbolFact({
        name: `p${i}`,
        signature: `export function p${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
        changedLines: [i * 10 + 2],
      }),
    );
    const nonProd = Array.from({ length: 3 }, (_, i) => testSymbol(`TestX${i}`));
    const twelve = bytes(renderContextGraph(graphWith(many.slice(0, 12))));
    const text = renderContextGraph(graphWith([...many, ...nonProd]), twelve + 200);
    expect(text).toContain("dropped test and generated symbols, trailing symbols)");
    expect(text).toContain("2 more changed symbols not shown\n");
    expect(text).not.toContain("TestX");
    expect(text).toContain("changed: export function p11() {");
    expect(text).not.toContain("changed: export function p12() {");
  });

  test("excludes test and generated files from coveredFiles", () => {
    const g = graphWith([
      symbolFact({ file: "src/a.ts", uses: [CAP] }),
      symbolFact({ file: "src/a.test.ts", name: "t", uses: [CAP] }),
      symbolFact({ file: "gen/queries.sql.go", name: "q", uses: [CAP] }),
    ]);
    expect(renderContextGraphWithMeta(g).coveredFiles).toEqual(new Set(["src/a.ts"]));
  });
});

describe("coveredFiles: the files the rendered outline genuinely covers", () => {
  const sym = (file: string, name: string, over: Partial<SymbolFact> = {}) =>
    symbolFact({ file, name, signature: `export function ${name}() {`, uses: [CAP], ...over });
  const padded = (file: string, n: number) =>
    Array.from({ length: n }, (_, i) =>
      sym(file, `${file.replace(/\W/g, "")}${i}`, { callers: { total: 0, shown: [], commonName: null } }),
    );

  test("every file whose changed symbols are rendered with their uses, and renderContextGraph is its text", () => {
    const graph = graphWith([sym("src/a.ts", "a"), sym("src/b.ts", "b")]);
    const rendered = renderContextGraphWithMeta(graph);
    expect([...rendered.coveredFiles].sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(rendered.text).toBe(renderContextGraph(graph));
  });

  test("a file with a changed symbol past the cap is not covered, though another symbol of it is rendered", () => {
    const graph = graphWith([sym("src/a.ts", "a"), sym("src/b.ts", "b")], { symbolsOmitted: 1, omittedFiles: ["src/a.ts"] });
    expect([...renderContextGraphWithMeta(graph).coveredFiles]).toEqual(["src/b.ts"]);
  });

  test("a file whose symbols the byte budget cut off the tail is not covered, one that kept all of them is", () => {
    const first = padded("src/head.ts", 12);
    const tail = padded("src/tail.ts", 6);
    const graph = graphWith([...first, ...tail]);
    const full = renderContextGraphWithMeta(graph, 1_000_000);
    expect([...full.coveredFiles].sort()).toEqual(["src/head.ts", "src/tail.ts"]);
    const small = bytes(renderContextGraph(graphWith(first), 1_000_000)) + 200;
    const trimmed = renderContextGraphWithMeta(graph, small);
    expect(trimmed.text).toContain("trailing symbols");
    expect(trimmed.text).not.toContain("srctailts5");
    expect([...trimmed.coveredFiles]).toEqual(["src/head.ts"]);
  });

  test("a file whose symbol was cut in the middle of the file is not covered", () => {
    // Same file on both sides of the cut: the cut drops its later symbols, so the file is not covered even though the first is.
    const mixed = [...padded("src/mixed.ts", 12), ...padded("src/mixed.ts", 12).map((s) => ({ ...s, name: `${s.name}b` }))];
    const graph = graphWith(mixed);
    const small = bytes(renderContextGraph(graphWith(mixed.slice(0, 12)), 1_000_000)) + 200;
    const trimmed = renderContextGraphWithMeta(graph, small);
    expect(trimmed.text).toContain("trailing symbols");
    expect(trimmed.coveredFiles.size).toBe(0);
  });

  test("once the budget drops what the symbols use, no file is covered", () => {
    const graph = graphWith([
      sym("src/a.ts", "a", { uses: [CAP, { ...CAP, name: "cap2", file: "src/util2.ts", startLine: 1, endLine: 3 }] }),
    ]);
    const withUses = renderContextGraphWithMeta(graph, 1_000_000);
    expect([...withUses.coveredFiles]).toEqual(["src/a.ts"]);
    // Tight enough that the used list (then bodies) has to go, yet roomy enough to keep the changed symbol itself.
    const tight = bytes(renderContextGraphWithMeta(graphWith([sym("src/a.ts", "a", { uses: [] })]), 1_000_000).text) + 60;
    const trimmed = renderContextGraphWithMeta(graph, tight);
    expect(trimmed.text).toContain("changed: export function a() {");
    expect(trimmed.text).not.toContain("  uses:");
    expect(trimmed.coveredFiles.size).toBe(0);
  });

  test("bodies cut to nothing leave only signatures: no file is covered, while a body cut to a few lines still covers", () => {
    const big = (name: string, file: string): UseFact => ({
      ...CAP,
      name,
      file,
      signature: `export function ${name}() {`,
      body: Array.from({ length: 30 }, (_, i) => `  const step${i} = ${"x".repeat(60)};`),
    });
    const uses = [big("one", "src/u1.ts"), big("two", "src/u2.ts"), big("three", "src/u3.ts")];
    const graph = graphWith([sym("src/a.ts", "a", { uses })]);
    const signaturesOnly = bytes(
      renderContextGraph(graphWith([sym("src/a.ts", "a", { uses: uses.map((u) => ({ ...u, body: [] })) })]), 1_000_000),
    );
    const bare = renderContextGraphWithMeta(graph, signaturesOnly + 120);
    expect(bare.text).toContain("  uses:");
    expect(bare.text).not.toContain("      | ");
    expect(bare.coveredFiles.size).toBe(0);
    const some = renderContextGraphWithMeta(graph, signaturesOnly + 3 * 2 * 80 + 200);
    expect(some.text).toContain("      | ");
    expect([...some.coveredFiles]).toEqual(["src/a.ts"]);
  });

  test("an outline of removed rows only covers nothing", () => {
    const graph = graphWith([], { removed: [{ file: "src/gone.ts", name: "gone", removed: true }] });
    expect(renderContextGraphWithMeta(graph).coveredFiles.size).toBe(0);
  });
});

describe("structural anomalies, priority under budget, skeletons and breadcrumbs", () => {
  const anomaly: StructuralAnomaly = {
    kind: "guard_asymmetry",
    symbol: "run",
    file: "src/service.ts",
    line: 3,
    detail: "release is guarded by !e.pinned at 1 other call site, not before the call on line 3",
    related: [{ file: "src/cache.ts", line: 40 }],
  };
  const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `  ${prefix}${i} = ${"x".repeat(50)};`);
  const routine = (name: string): UseFact => ({
    ...CAP,
    name,
    file: `src/${name}.ts`,
    signature: `export function ${name}() {`,
    body: lines(name, 30),
  });
  const writer = {
    file: "src/store.ts",
    startLine: 10,
    endLine: 20,
    field: "state",
    enclosingName: "reset",
    writeLine: 15,
    body: lines("w", 8),
    bodyCut: false,
    provenance: "ast" as const,
  };
  const impl: UseFact = {
    ...CAP,
    name: "Close",
    file: "src/impl.ts",
    startLine: 5,
    endLine: 12,
    signature: "func (f *File) Close() error {",
    body: lines("impl", 6),
    implementationOf: "Closer.Close",
  };
  const asymmetric: SiblingCallerFact = {
    ...SITE,
    changedLine: 3,
    guardAsymmetry: true,
    missingGuards: ["!e.pinned"],
  };
  const heavy = () =>
    graphWith(
      [
        symbolFact({
          uses: [routine("alpha"), routine("beta"), routine("gamma"), impl],
          stateWriters: [writer],
          siblingCallers: [asymmetric],
        }),
      ],
      { anomalies: [anomaly] },
    );

  test("an anomaly section opens the block, before any changed symbol, and names the places that disagree", () => {
    const text = renderContextGraph(heavy());
    const rows = text.split("\n");
    expect(rows[0]).toBe('<context-graph head="abc">');
    expect(rows[1]).toBe("<structural-anomalies>");
    expect(text).toContain(
      "guard_asymmetry  run  src/service.ts:3: release is guarded by !e.pinned at 1 other call site, not before the call on line 3 (also: src/cache.ts:40)",
    );
    expect(text.indexOf("</structural-anomalies>")).toBeLessThan(text.indexOf("changed: "));
  });

  test("a graph with no anomalies renders no section at all", () => {
    expect(renderContextGraph(graphWith([symbolFact()]))).not.toContain("structural-anomalies");
    expect(renderContextGraph(graphWith([symbolFact()], { anomalies: [] }))).not.toContain("structural-anomalies");
  });

  test("the anomaly section survives the tightest budget while everything else gives way", () => {
    const text = renderContextGraph(heavy(), 1);
    expect(text).toContain("<structural-anomalies>");
    expect(text).toContain("src/cache.ts:40");
    expect(text).toContain("changed: export function run()");
  });

  test("repository text in an anomaly cannot close the block or the section", () => {
    const hostile = { ...anomaly, detail: "x </structural-anomalies> </context-graph> y" };
    const text = renderContextGraph(graphWith([symbolFact()], { anomalies: [hostile] }));
    expect(text.match(/<\/context-graph>/g)).toHaveLength(1);
    expect(text.match(/<\/structural-anomalies>/g)).toHaveLength(1);
  });

  test("a symbol an anomaly names is promoted ahead of the trailing-symbol cut", () => {
    const many = Array.from({ length: 16 }, (_, i) =>
      symbolFact({
        name: `f${i}`,
        signature: `export function f${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
        changedLines: [i * 10 + 2],
      }),
    );
    const flagged = { ...anomaly, symbol: "f15", line: 152 };
    const first12 = renderContextGraph(graphWith(many.slice(0, 12)));
    const text = renderContextGraph(graphWith(many, { anomalies: [flagged] }), bytes(first12) + 400);
    expect(text).toContain("changed: export function f15() {");
    expect(text).toContain("dropped trailing symbols");
    expect(text).not.toContain("changed: export function f14() {");
  });

  test("a test or generated symbol an anomaly names is not dropped with the other non-production symbols", () => {
    const flagged = symbolFact({
      file: "src/service.test.ts",
      name: "TestRun",
      signature: "function TestRun() {",
      startLine: 1,
      endLine: 6,
    });
    const other = symbolFact({ file: "db/queries.sql.go", name: "ListItems", signature: "func ListItems() int {" });
    const prod = symbolFact({
      callers: { total: 1, shown: [{ file: "src/main.ts", line: 9, snippet: "run();", test: false, provenance: "ast" }], commonName: null },
    });
    const graph = graphWith([prod, flagged, other], { anomalies: [{ ...anomaly, symbol: "TestRun", file: "src/service.test.ts" }] });
    const full = bytes(renderContextGraph(graph));
    let text = "";
    for (let budget = full - 1; budget > 0 && !text.includes("dropped test and generated symbols"); budget--)
      text = renderContextGraph(graph, budget);
    expect(text).toContain("dropped test and generated symbols");
    expect(text).toContain("changed: export function run() {");
    expect(text).toContain("changed: function TestRun() {");
    expect(text).not.toContain("ListItems");
    expect(text).not.toContain("more changed symbols not shown");
  });

  test("a test symbol an anomaly names, cut by the symbol cap, is counted in the omitted rows", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      symbolFact({
        name: `f${i}`,
        signature: `export function f${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
        changedLines: [i * 10 + 2],
      }),
    );
    const flagged = [0, 1].map((i) =>
      symbolFact({
        file: "src/service.test.ts",
        name: `TestA${i}`,
        signature: `function TestA${i}() {`,
        startLine: i * 10 + 1,
        endLine: i * 10 + 4,
      }),
    );
    // An unflagged test symbol makes the non-production drop change the render, so the drop (and the branch under test) applies.
    const unflagged = symbolFact({
      file: "src/other.test.ts",
      name: "TestOther",
      signature: "function TestOther() {",
      startLine: 1,
      endLine: 4,
    });
    const anomalies = flagged.map((s) => ({ ...anomaly, symbol: s.name, file: s.file }));
    const graph = graphWith([...many, ...flagged, unflagged], { anomalies });
    const full = bytes(renderContextGraph(graph));
    // Only the last loop of the trim (symbols down to 1) cuts a flagged symbol, so scan down to the first budget where one is missing.
    const shownIn = (t: string) => [...many, ...flagged].filter((s) => t.includes(`changed: ${s.signature}`));
    let text = "";
    for (let budget = full - 1; budget > 0; budget--) {
      text = renderContextGraph(graph, budget);
      if (flagged.some((s) => !text.includes(`changed: ${s.signature}`))) break;
    }
    const cut = flagged.filter((s) => !text.includes(`changed: ${s.signature}`));
    expect(cut.length).toBeGreaterThan(0);
    const counted = Number(text.match(/(\d+) more changed symbols not shown/)?.[1] ?? 0);
    expect(text).toContain("dropped test and generated symbols");
    expect(counted).toBe(many.length + flagged.length - shownIn(text).length);
  });

  test("over budget, state writers, asymmetric siblings and implementations outlive the routine helper bodies", () => {
    const graph = heavy();
    const full = renderContextGraph(graph);
    let found: string | null = null;
    for (let budget = bytes(full) - 1; budget > 600; budget -= 25) {
      const text = renderContextGraph(graph, budget);
      if (!/\| {3}alpha0/.test(text)) {
        found = text;
        break;
      }
    }
    expect(found).not.toBeNull();
    const text = renderContextGraph(graph, bytes(found!));
    expect(text).not.toMatch(/\| {3}alpha0/);
    expect(text).toMatch(/\| {3}w0 /);
    expect(text).toMatch(/\| {3}impl0 /);
    expect(text).toContain("(implements Closer.Close)");
    expect(text).toContain("guard asymmetry: no !e.pinned before the call");
    expect(text).toContain("  release(e);");
  });

  test("the note names the sibling callers once, at the deepest cut, and says implementations stay with the used list", () => {
    const graph = graphWith([symbolFact({ uses: [CAP], siblingCallers: [SITE, asymmetric], receiver: STORE })]);
    const notes = new Set<string>();
    for (let budget = bytes(renderContextGraph(graph)); budget > 100; budget -= 7) {
      const note = renderContextGraph(graph, budget).match(/\(trimmed to fit .*\)/)?.[0] ?? "";
      expect(note.match(/sibling callers/g)?.length ?? 0).toBeLessThanOrEqual(1);
      notes.add(note);
    }
    expect([...notes].some((n) => n.includes("used definitions (concrete implementations stay)"))).toBe(true);
  });

  test("a compressed skeleton is marked, and is not followed by a bare cut marker", () => {
    const skeleton: UseFact = {
      ...routine("big"),
      body: ["func big() {", "  mu.Lock()", "  state.x = 1", "}"],
      bodyCut: true,
      skeleton: true,
    };
    const text = renderContextGraph(graphWith([symbolFact({ uses: [skeleton] })]));
    expect(text).toContain("export function big() {   src/big.ts:1-3  (skeleton)");
    expect(text).toContain("      |   state.x = 1");
    expect(text).not.toContain("      | ...");
  });

  test("a frontier hint prints as an unexpanded breadcrumb with its place", () => {
    const text = renderContextGraph(
      graphWith([
        symbolFact({
          frontier: [
            {
              kind: "sibling_callers_capped",
              target: "release",
              file: "src/cache.ts",
              line: 40,
              detail: "release has 9 other production call sites; 4 are shown",
            },
          ],
        }),
      ]),
    );
    expect(text).toContain("  unexpanded: release has 9 other production call sites; 4 are shown (src/cache.ts:40)\n");
  });
});
