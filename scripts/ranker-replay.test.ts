import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auc, formatPrScope, main, movedRows, parseJsonl, prStats, runScope, type ReplayRow } from "./ranker-replay";

const row = (o: Partial<ReplayRow> & { id: string | number }): ReplayRow => ({
  run: "r1",
  pr: "p1",
  severity: "consider",
  confidence: "medium",
  behaves: 2,
  importance: 2,
  label: "neither",
  hc: false,
  ...o,
});

describe("auc", () => {
  test("perfect separation is 1, reversed is 0, a tie is 0.5", () => {
    expect(auc([3, 4], [1, 2])).toBe(1);
    expect(auc([1, 2], [3, 4])).toBe(0);
    expect(auc([2], [2])).toBe(0.5);
    expect(auc([], [1])).toBeUndefined();
  });
});

describe("--scope run", () => {
  const separated = [
    row({ id: 1, label: "golden", behaves: 4, importance: 4 }),
    row({ id: 2, label: "golden", behaves: 3, importance: 3 }),
    row({ id: 3, label: "fp", behaves: 1, importance: 1 }),
    row({ id: 4, label: "fp", behaves: 0, importance: 0 }),
    row({ id: 5, label: "neither", behaves: 2, importance: 2 }),
  ];
  test("equal severity and confidence: baseline is a tie, R1 and R2 separate perfectly", () => {
    const { runs, pooled } = runScope(separated);
    expect(runs[0]!.all.baseline).toBe(0.5);
    expect(runs[0]!.all.r1).toBe(1);
    expect(runs[0]!.all.r2).toBe(1);
    expect(pooled.all.r2).toBe(1);
  });
  test("reversed scores give 0, and hc goldens are measured on their own", () => {
    const reversed = separated.map((r) => (r.label === "neither" ? r : { ...r, behaves: 4 - r.behaves, importance: 4 - r.importance }));
    expect(runScope(reversed).pooled.all.r1).toBe(0);
    const hc = separated.map((r) => (r.id === 1 ? { ...r, hc: true } : r));
    expect(runScope(hc).runs[0]!.hc.r2).toBe(1);
  });
  test("the baseline orders by severity, then confidence", () => {
    const rows = [
      row({ id: 1, severity: "blocker", label: "golden" }),
      row({ id: 2, severity: "info", label: "fp" }),
      row({ id: 3, severity: "fix", confidence: "high", label: "golden" }),
      row({ id: 4, severity: "fix", confidence: null, label: "fp" }),
    ];
    expect(runScope(rows).runs[0]!.all.baseline).toBe(1);
  });
  test("the mean is over runs", () => {
    const other = separated.map((r) => ({ ...r, run: "r2", behaves: 4 - r.behaves, importance: 4 - r.importance }));
    expect(runScope([...separated, ...other]).pooled.all.r1).toBe(0.5);
  });
});

describe("--scope pr", () => {
  const rows = [
    row({ id: 1, label: "golden", behaves: 4, importance: 4 }),
    row({ id: 2, label: "golden", hc: true, behaves: 0, importance: 1 }),
    row({ id: 3, label: "fp", behaves: 0, importance: 0 }),
    row({ id: 4, label: "fp", behaves: 0, importance: 0, severity: "fix" }),
    row({ id: 5, label: "fp", behaves: 0, importance: 0, preExisting: true }),
    row({ id: 6, label: "fp", behaves: 0, importance: 0, topic: "security" }),
  ];
  test("only eligible Consider findings can move", () => {
    expect([...movedRows(rows, 2)].map((r) => r.id).sort()).toEqual([2, 3]);
  });
  test("stats count goldens, hc goldens and the precision of what stays visible", () => {
    const s = prStats(rows, 2);
    expect(s.moved).toBe(2);
    expect(s.movedGoldens).toBe(1);
    expect(s.movedHcGoldens).toBe(1);
    expect(s.shareGoldensMoved).toBe(0.5);
    expect(s.precisionVisible).toBe(1 / 4);
  });
  test("a threshold of zero moves nothing", () => {
    expect(prStats(rows, 0).moved).toBe(0);
  });
  test("the same findings in two pull requests each move", () => {
    const two = [...rows, ...rows.map((r) => ({ ...r, pr: "p2", id: `x${r.id}` }))];
    expect(movedRows(two, 2).size).toBe(4);
  });
  test("the denominators: all findings, and the eligible Consider ones", () => {
    const s = prStats(rows, 2);
    expect(s.findings).toBe(6);
    expect(s.eligible).toBe(3);
    expect(s.moved).toBe(2);
    const more = [...rows, row({ id: 7, severity: "blocker", label: "fp" }), row({ id: 8, severity: "info", label: "fp" })];
    const s2 = prStats(more, 2);
    expect(s2.findings).toBe(8);
    expect(s2.eligible).toBe(3);
    expect(s2.moved).toBe(2);
    expect(formatPrScope(more, [2])).toContain("moved 2/8 findings (25.0%), 2/3 eligible Consider (66.7%)");
  });
});

describe("baseline order", () => {
  test("a blocker with no confidence ranks above a fix with high confidence", () => {
    const rows = [
      row({ id: 1, label: "golden", severity: "blocker", confidence: null }),
      row({ id: 2, label: "fp", severity: "fix", confidence: "high" }),
    ];
    expect(runScope(rows).pooled.all.baseline).toBe(1);
  });
});

describe("parseJsonl", () => {
  const line = (o: Record<string, unknown>) => JSON.stringify({ ...row({ id: 1 }), ...o });
  test("a line that is not JSON, or is JSON null, is named instead of thrown raw", () => {
    expect(() => parseJsonl(`${line({})}\n{oops`)).toThrow("line 2: not JSON");
    expect(() => parseJsonl("null")).toThrow("line 1: not an object");
  });
  test("a severity that is only an inherited property is bad", () => {
    expect(() => parseJsonl(line({ severity: "toString" }))).toThrow("line 1: bad severity");
  });
  test.each([
    ["behaves", 4.5],
    ["behaves", -1],
    ["behaves", "2"],
    ["importance", null],
    ["importance", 5],
  ])("rejects %s of %p, naming the line", (field, value) => {
    expect(() => parseJsonl(`${line({})}\n${line({ [field]: value })}`)).toThrow(`line 2: bad ${field}`);
  });
  test.each([
    ["run", ""],
    ["run", 3],
    ["pr", null],
    ["hc", "yes"],
    ["preExisting", "true"],
    ["topic", 5],
    ["topic", "Security"],
  ])("rejects %s of %p, naming the line", (field, value) => {
    expect(() => parseJsonl(`${line({})}\n${line({ [field]: value })}`)).toThrow(new RegExp(`line 2: bad ${field}`));
  });
  test("accepts optional fields when well formed", () => {
    expect(parseJsonl(line({ preExisting: true, topic: "security" }))).toHaveLength(1);
    expect(parseJsonl(line({ preExisting: null, topic: null }))).toHaveLength(1);
  });
  test("rejects a confidence that is not high, medium, low or null, and accepts null", () => {
    expect(() => parseJsonl(line({ confidence: "certain" }))).toThrow("line 1: bad confidence");
    expect(parseJsonl(line({ confidence: null }))).toHaveLength(1);
  });
  test("rejects a bad label", () => {
    expect(() => parseJsonl('{"label":"x","severity":"fix"}')).toThrow("bad label");
  });
  test("skips blank lines", () => {
    expect(parseJsonl(`${JSON.stringify(row({ id: 1 }))}\n\n`)).toHaveLength(1);
  });
});

describe("main", () => {
  const file = join(mkdtempSync(join(tmpdir(), "replay-")), "rows.jsonl");
  writeFileSync(
    file,
    [row({ id: 1, label: "golden", behaves: 4 }), row({ id: 2, label: "fp", behaves: 0 })].map((r) => JSON.stringify(r)).join("\n"),
  );
  const run = (argv: string[]) => {
    const out: string[] = [];
    const log = spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    const err = spyOn(console, "error").mockImplementation((m: string) => void out.push(m));
    try {
      return { code: main(argv), out: out.join("\n") };
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  };
  test("finds the file wherever it stands among the flags, and prints each scope", () => {
    expect(run(["--scope", "run", file])).toMatchObject({ code: 0, out: expect.stringContaining("pooled") });
    expect(run(["--threshold", "2,3", file, "--scope", "pr"])).toMatchObject({ code: 0, out: expect.stringContaining("T=3") });
  });
  test("a missing file, scope or threshold, or a bad threshold, is a usage error", () => {
    expect(run(["--scope", "run"]).code).toBe(2);
    expect(run([file]).code).toBe(2);
    expect(run([file, "--scope", "pr"]).code).toBe(2);
    expect(run([file, "--scope", "pr", "--threshold", "2,,3"]).code).toBe(2);
    expect(run([file, "--scope", "pr", "--threshold", "x"]).code).toBe(2);
  });
});
