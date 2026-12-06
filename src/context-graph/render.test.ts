import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { readHeadLines } from "../evidence.ts";
import { buildIndex } from "../syntax/index.ts";
import { buildContextGraph, type ContextGraph } from "./build.ts";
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
