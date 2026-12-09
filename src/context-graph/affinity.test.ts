import { describe, expect, test } from "bun:test";
import { planBatches, type ReviewFile } from "../engine.ts";
import { fileAffinity } from "./affinity.ts";
import type { ContextGraph, SymbolFact } from "./build.ts";

const file = (filename: string, lines: number): ReviewFile => ({ filename, additions: lines, deletions: 0, patch: "x".repeat(lines) });
const names = (batches: ReturnType<typeof planBatches>) => batches.map((b) => b.files.map((f) => f.filename).sort());

const symbol = (over: { file: string; uses?: string[]; callers?: string[] }) =>
  ({
    file: over.file,
    name: "s",
    uses: (over.uses ?? []).map((f) => ({ file: f })),
    receiver: null,
    callers: { total: 0, shown: (over.callers ?? []).map((f) => ({ file: f })), commonName: null },
  }) as unknown as SymbolFact;
const graphOf = (...symbols: SymbolFact[]): ContextGraph => ({
  head: null,
  pr: null,
  symbols,
  symbolsOmitted: 0,
  omittedFiles: [],
  removed: [],
  notes: [],
});

describe("fileAffinity", () => {
  test("weighs the edges from a changed symbol's file to the files it uses and is called from, both ways, for files in the change", () => {
    const affinity = fileAffinity(
      graphOf(
        symbol({ file: "a.ts", uses: ["b.ts", "b.ts", "vendor/x.ts"], callers: ["c.ts", "a.ts"] }),
        symbol({ file: "b.ts", callers: ["a.ts"] }),
      ),
      ["a.ts", "b.ts", "c.ts"],
    );
    expect(affinity("a.ts", "b.ts")).toBe(3);
    expect(affinity("b.ts", "a.ts")).toBe(3);
    expect(affinity("a.ts", "c.ts")).toBe(1);
    expect(affinity("b.ts", "c.ts")).toBe(0);
    expect(affinity("a.ts", "vendor/x.ts")).toBe(0);
    expect(affinity("a.ts", "a.ts")).toBe(0);
  });
});

describe("planBatches with an affinity", () => {
  const limits = { maxLines: 800, maxChars: 1_000_000 };
  const files = [file("a/x.ts", 400), file("b/y.ts", 400), file("c/z.ts", 400)];

  test("without one, or with no edge, the batches are the ones it always made", () => {
    const plain = planBatches(files, limits);
    expect(names(plain)).toEqual([["a/x.ts", "b/y.ts"], ["c/z.ts"]]);
    expect(planBatches(files, limits, undefined, undefined)).toEqual(plain);
    expect(planBatches(files, limits, undefined, () => 0)).toEqual(plain);
  });

  test("puts a file with the file it is connected to, when the limits allow", () => {
    const edge = (a: string, b: string) => ((a === "a/x.ts" && b === "c/z.ts") || (a === "c/z.ts" && b === "a/x.ts") ? 2 : 0);
    expect(names(planBatches(files, limits, undefined, edge))).toEqual([["a/x.ts", "c/z.ts"], ["b/y.ts"]]);
  });

  test("never breaks the limits for an edge, and the batch lines stay exact", () => {
    const big = [file("a/x.ts", 600), file("b/y.ts", 100), file("c/z.ts", 600)];
    const edge = (a: string, b: string) => (a !== b && [a, b].every((f) => f !== "b/y.ts") ? 5 : 0);
    const batches = planBatches(big, limits, undefined, edge);
    for (const b of batches) expect(b.lines).toBeLessThanOrEqual(800);
    expect(names(batches)).toEqual([["a/x.ts", "b/y.ts"], ["c/z.ts"]]);
    expect(batches.map((b) => b.lines)).toEqual([700, 600]);
  });

  test("every file lands in exactly one batch", () => {
    const many = Array.from({ length: 9 }, (_, i) => file(`m${i % 3}/f${i}.ts`, 300));
    const edge = (a: string, b: string) => (a !== b ? 1 + ((a.length + b.length) % 3) : 0);
    const out = planBatches(many, limits, undefined, edge).flatMap((b) => b.files.map((f) => f.filename));
    expect(out.sort()).toEqual(many.map((f) => f.filename).sort());
  });
});
