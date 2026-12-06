import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { readHeadLines } from "../evidence.ts";
import { buildIndex } from "../syntax/index.ts";
import { buildContextGraph, type ContextGraph, type ReceiverFact, type SiblingCallerFact, type SymbolFact, type UseFact } from "./build.ts";
import { rangesOf, renderContextGraph } from "./render.ts";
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
    const budgets = Array.from({ length: 300 }, (_, i) => 600 - i);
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
      removed: [{ file: "p/a.go", name: "Deleted", removed: true }],
      notes: [],
    });
    expect(text).toBe(['<context-graph head="abc">', "removed: Deleted   p/a.go", "</context-graph>", ""].join("\n"));
  });

  test("many removed rows are dropped, last and with the trimmed note, to fit the budget", () => {
    const removed = Array.from({ length: 200 }, (_, i) => ({ file: "p/a.go", name: `Deleted${i}`, removed: true as const }));
    const text = renderContextGraph({ head: "abc", pr: null, symbols: [], symbolsOmitted: 0, removed, notes: [] }, 1024);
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
    ...over,
  };
}

function graphWith(symbols: SymbolFact[], over: Partial<ContextGraph> = {}): ContextGraph {
  return { head: "abc", pr: null, symbols, symbolsOmitted: 0, removed: [], notes: [], ...over };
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
    { name: "mu", typeText: "sync.Mutex", line: 6, lock: { heldBy: [{ method: "Get", line: 17 }], changedHolds: null, provenance: "ast" } },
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
