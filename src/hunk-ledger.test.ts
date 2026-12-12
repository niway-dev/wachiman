import { describe, expect, test } from "bun:test";
import {
  HUNK_LEDGER_SCHEMA,
  checkHunkLedger,
  enumerateHunks,
  hunkGapFiles,
  promoteUnprovenClaims,
  renderHunkList,
  summarizeHunkLedger,
  type HunkClaim,
  type HunkRef,
} from "./hunk-ledger";

const patch = (...headers: string[]) => headers.map((h) => `${h}\n+x`).join("\n");

const hunk = (over: Partial<HunkRef> = {}): HunkRef => ({
  id: "H1",
  path: "src/a.ts",
  oldStart: 10,
  oldLines: 3,
  newStart: 10,
  newLines: 5,
  header: "",
  ...over,
});

const claim = (over: Partial<HunkClaim> = {}): HunkClaim => ({
  claim: "Null deref",
  disposition: "unproven",
  evidence: [],
  why: "the user is anonymous",
  if_true_severity: "blocker",
  missing_evidence: "no caller guard seen",
  ...over,
});

const rawClaim = (over: Record<string, unknown> = {}) => ({
  claim: "Safe",
  disposition: "safe",
  evidence: ["src/a.ts:5"],
  why: "",
  if_true_severity: "",
  missing_evidence: "",
  ...over,
});

const lines = (path: string) => (path === "src/a.ts" ? 20 : path === "src/b.ts" ? 5 : null);

describe("enumerateHunks", () => {
  test("numbers hunks across files and reads header text", () => {
    const hunks = enumerateHunks([
      { filename: "src/a.ts", patch: patch("@@ -1,2 +1,3 @@ function foo() {", "@@ -20,4 +21,6 @@") },
      { filename: "src/b.ts", patch: patch("@@ -5,0 +6,2 @@ class B") },
    ]);
    expect(hunks.map((h) => h.id)).toEqual(["H1", "H2", "H3"]);
    expect(hunks[0]).toEqual({
      id: "H1",
      path: "src/a.ts",
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      header: "function foo() {",
    });
    expect(hunks[1].header).toBe("");
    expect(hunks[2]).toMatchObject({ path: "src/b.ts", newStart: 6, newLines: 2, header: "class B" });
  });

  test("an omitted count is 1", () => {
    const [h] = enumerateHunks([{ filename: "a", patch: "@@ -3 +4 @@\n-x\n+y" }]);
    expect(h).toMatchObject({ oldStart: 3, oldLines: 1, newStart: 4, newLines: 1 });
  });

  test("a pure deletion has zero new lines", () => {
    const [h] = enumerateHunks([{ filename: "a", patch: "@@ -7,3 +6,0 @@\n-a\n-b\n-c" }]);
    expect(h).toMatchObject({ newStart: 6, newLines: 0 });
  });

  test("a file without a patch has no hunks", () => {
    expect(enumerateHunks([{ filename: "a" }, { filename: "b", patch: "" }])).toEqual([]);
  });
});

describe("renderHunkList", () => {
  test("renders ranges, single lines, deletions and headers", () => {
    const out = renderHunkList([
      hunk({ id: "H1", newStart: 10, newLines: 15, header: "fn()" }),
      hunk({ id: "H2", newStart: 3, newLines: 1 }),
      hunk({ id: "H3", newStart: 8, newLines: 0, header: "gone" }),
      hunk({ id: "H4", newStart: 9, newLines: 0 }),
    ]);
    expect(out.split("\n")).toEqual([
      "- H1: src/a.ts:+10-24 (fn())",
      "- H2: src/a.ts:+3",
      "- H3: src/a.ts:+8 (deletion) — gone",
      "- H4: src/a.ts:+9 (deletion)",
    ]);
  });

  test("is empty for no hunks", () => {
    expect(renderHunkList([])).toBe("");
  });
});

describe("HUNK_LEDGER_SCHEMA", () => {
  test("is Codex-strict everywhere", () => {
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node !== "object" || node === null) return;
      const n = node as Record<string, unknown>;
      expect(n.anyOf).toBeUndefined();
      expect(n.oneOf).toBeUndefined();
      if (n.type === "object") {
        expect(n.additionalProperties).toBe(false);
        expect([...(n.required as string[])].sort()).toEqual(Object.keys(n.properties as object).sort());
      }
      Object.values(n).forEach(walk);
    };
    walk(HUNK_LEDGER_SCHEMA);
    expect(JSON.stringify(HUNK_LEDGER_SCHEMA)).not.toContain("downgraded");
  });
});

describe("checkHunkLedger", () => {
  const hunks = [hunk({ id: "H1" }), hunk({ id: "H2", path: "src/b.ts" })];
  const run = (raw: unknown) => {
    const warnings: string[] = [];
    return { result: checkHunkLedger(raw, hunks, lines, (w) => warnings.push(w)), warnings };
  };

  test("full coverage has no missing hunks", () => {
    const { result, warnings } = run([
      { hunk: "H1", claims: [rawClaim()] },
      { hunk: "H2", claims: [rawClaim({ disposition: "trivial", evidence: [] })] },
    ]);
    expect(result.missingHunks).toEqual([]);
    expect(result.coveredIds).toEqual(["H1", "H2"]);
    expect(warnings).toEqual([]);
  });

  test("a missing hunk and an empty claims list are reported", () => {
    const { result } = run([{ hunk: "H1", claims: [] }]);
    expect(result.missingHunks.map((h) => h.id)).toEqual(["H1", "H2"]);
    expect(result.coveredIds).toEqual([]);
  });

  test("valid single-line and range citations stay safe", () => {
    const { result } = run([{ hunk: "H1", claims: [rawClaim({ evidence: ["src/a.ts:20"] }), rawClaim({ evidence: ["src/a.ts:3-9"] })] }]);
    expect(result.entries[0].claims.map((c) => c.disposition)).toEqual(["safe", "safe"]);
    expect(result.downgradedSafe).toBe(0);
  });

  test.each([
    ["no evidence", []],
    ["missing file", ["src/none.ts:1"]],
    ["line past the end", ["src/a.ts:21"]],
    ["line zero", ["src/a.ts:0"]],
    ["from after to", ["src/a.ts:9-3"]],
    ["traversal", ["../escape:1"]],
    ["absolute path", ["/abs/path:1"]],
    ["not a citation", ["see the code"]],
  ])("a safe claim with %s is downgraded", (_name, evidence) => {
    const { result, warnings } = run([{ hunk: "H1", claims: [rawClaim({ evidence })] }]);
    const c = result.entries[0].claims[0];
    expect(c.disposition).toBe("unproven");
    expect(c.downgraded).toBe(true);
    expect(c.missing_evidence).toContain("head path:line");
    expect(result.downgradedSafe).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(result.coveredIds).toEqual(["H1"]);
  });

  test("one valid citation is enough, and the model's missing_evidence is kept on downgrade", () => {
    const ok = run([{ hunk: "H1", claims: [rawClaim({ evidence: ["nope:1", "src/a.ts:2"] })] }]);
    expect(ok.result.entries[0].claims[0].disposition).toBe("safe");
    const kept = run([{ hunk: "H1", claims: [rawClaim({ evidence: [], missing_evidence: "need caller" })] }]);
    expect(kept.result.entries[0].claims[0].missing_evidence).toBe("need caller");
  });

  test("malformed input never throws", () => {
    for (const raw of [undefined, null, "x", 5, {}, [null], [{}], [{ hunk: 1, claims: [] }], [{ hunk: "H1", claims: "x" }]]) {
      expect(() => run(raw)).not.toThrow();
      expect(run(raw).result.missingHunks).toHaveLength(2);
    }
    expect(run("x").warnings).toHaveLength(1);
    expect(run(undefined).warnings).toEqual([]);
  });

  test("malformed claims are dropped with a warning", () => {
    const { result, warnings } = run([
      { hunk: "H1", claims: [null, { claim: "", disposition: "safe" }, { claim: "x", disposition: "bogus" }, rawClaim()] },
    ]);
    expect(result.entries[0].claims).toHaveLength(1);
    expect(warnings).toHaveLength(3);
  });

  test("unknown hunk ids warn and are dropped", () => {
    const { result, warnings } = run([{ hunk: "H9", claims: [rawClaim()] }]);
    expect(result.entries).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  test("a duplicate hunk id merges claims in order and warns", () => {
    const { result, warnings } = run([
      { hunk: "H1", claims: [rawClaim({ claim: "first" })] },
      { hunk: "H1", claims: [rawClaim({ claim: "second" })] },
    ]);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].claims.map((c) => c.claim)).toEqual(["first", "second"]);
    expect(warnings).toHaveLength(1);
  });
});

describe("hunkGapFiles", () => {
  test("returns files owning missing hunks once, in file order", () => {
    const files = [{ filename: "src/a.ts" }, { filename: "src/b.ts" }, { filename: "src/c.ts" }];
    const hunks = [hunk({ id: "H1", path: "src/c.ts" }), hunk({ id: "H2", path: "src/a.ts" }), hunk({ id: "H3", path: "src/a.ts" })];
    expect(hunkGapFiles(files, hunks, { missingHunks: hunks })).toEqual([files[0], files[2]]);
    expect(hunkGapFiles(files, hunks, { missingHunks: [] })).toEqual([]);
  });
});

describe("promoteUnprovenClaims", () => {
  const hunks = [hunk({ id: "H1", newStart: 10, newLines: 5 })];
  const promote = (
    c: HunkClaim | HunkClaim[],
    existing: { path: string; line: number; severity?: "blocker" | "fix" | "consider" | "info" }[] = [],
  ) => promoteUnprovenClaims([{ hunk: "H1", claims: Array.isArray(c) ? c : [c] }], hunks, existing);

  test("blocker becomes a fix-level question", () => {
    const [p] = promote(claim());
    expect(p).toMatchObject({ path: "src/a.ts", line: 10, severity: "fix", topic: "question", confidence: "low", title: "Null deref" });
    expect(p.body).toContain("the user is anonymous");
    expect(p.body).toContain("no caller guard seen");
  });

  test("fix becomes a consider-level question", () => {
    expect(promote(claim({ if_true_severity: "fix" }))[0].severity).toBe("consider");
  });

  test.each(["consider", "info", ""] as const)("severity %p is not promoted", (s) => {
    expect(promote(claim({ if_true_severity: s }))).toEqual([]);
  });

  test("needs a trigger and the missing evidence", () => {
    expect(promote(claim({ why: " " }))).toEqual([]);
    expect(promote(claim({ missing_evidence: "" }))).toEqual([]);
  });

  test("only unproven claims, and never a downgraded one", () => {
    expect(promote(claim({ disposition: "finding" }))).toEqual([]);
    expect(promote(claim({ downgraded: true }))).toEqual([]);
  });

  test("an existing finding inside the hunk suppresses promotion, unless it is only a consider/info nit", () => {
    expect(promote(claim(), [{ path: "src/a.ts", line: 14 }])).toEqual([]);
    expect(promote(claim(), [{ path: "src/a.ts", line: 14, severity: "fix" }])).toEqual([]);
    expect(promote(claim(), [{ path: "src/a.ts", line: 14, severity: "consider" }])).toHaveLength(1);
    expect(promote(claim(), [{ path: "src/a.ts", line: 14, severity: "info" }])).toHaveLength(1);
    expect(promote(claim(), [{ path: "src/a.ts", line: 15 }])).toHaveLength(1);
    expect(promote(claim(), [{ path: "src/other.ts", line: 12 }])).toHaveLength(1);
  });

  test("a deletion tolerates two lines of slack", () => {
    const del = [hunk({ id: "H1", newStart: 10, newLines: 0 })];
    const run = (line: number) => promoteUnprovenClaims([{ hunk: "H1", claims: [claim()] }], del, [{ path: "src/a.ts", line }]);
    expect(run(12)).toEqual([]);
    expect(run(8)).toEqual([]);
    expect(run(13)).toHaveLength(1);
  });

  test("identical claims on one hunk are promoted once; unknown hunks are skipped", () => {
    expect(promote([claim(), claim()])).toHaveLength(1);
    expect(promoteUnprovenClaims([{ hunk: "H9", claims: [claim()] }], hunks, [])).toEqual([]);
  });

  test("long titles are capped to one line", () => {
    const [p] = promote(claim({ claim: `${"word ".repeat(60)}\nmore` }));
    expect(p.title.length).toBeLessThanOrEqual(120);
    expect(p.title).not.toContain("\n");
  });
});

describe("summarizeHunkLedger", () => {
  test("a retry over gap files covers what the first pass missed", () => {
    const h1 = hunk({ id: "H1" });
    const h2 = hunk({ id: "H2", path: "src/b.ts", newStart: 1, newLines: 2 });
    const warn = () => {};
    const first = checkHunkLedger([{ hunk: "H1", claims: [rawClaim()] }], [h1, h2], lines, warn);
    const retry = checkHunkLedger([{ hunk: "H2", claims: [rawClaim({ evidence: [] })] }], [h2], lines, warn);
    const summary = summarizeHunkLedger([
      { expectedHunks: [h1, h2], check: first, promoted: 0 },
      { expectedHunks: [h2], check: retry, promoted: 1 },
    ]);
    expect(summary).toMatchObject({
      totalHunks: 2,
      coveredHunks: 2,
      missingHunks: [],
      downgradedSafe: 1,
      promotedUnproven: 1,
    });
    expect(summary.entries.map((e) => e.hunk)).toEqual(["H1", "H2"]);
  });

  test("still-missing hunks are listed", () => {
    const h1 = hunk({ id: "H1" });
    const check = checkHunkLedger([], [h1], lines, () => {});
    expect(summarizeHunkLedger([{ expectedHunks: [h1], check, promoted: 0 }])).toMatchObject({
      totalHunks: 1,
      coveredHunks: 0,
      missingHunks: ["H1"],
    });
  });

  test("assigns unique global hunk IDs across separate batches", () => {
    const batch1H1 = hunk({ id: "H1", path: "src/a.ts", newStart: 1, newLines: 3 });
    const batch2H1 = hunk({ id: "H1", path: "src/b.ts", newStart: 10, newLines: 4 });
    const batch2H2 = hunk({ id: "H2", path: "src/b.ts", newStart: 30, newLines: 2 });
    const c1 = checkHunkLedger([{ hunk: "H1", claims: [claim()] }], [batch1H1], lines, () => {});
    const c2 = checkHunkLedger([{ hunk: "H1", claims: [claim()] }], [batch2H1, batch2H2], lines, () => {});
    const summary = summarizeHunkLedger([
      { expectedHunks: [batch1H1], check: c1, promoted: 0 },
      { expectedHunks: [batch2H1, batch2H2], check: c2, promoted: 0 },
    ]);
    expect(summary).toMatchObject({ totalHunks: 3, coveredHunks: 2, missingHunks: ["H3"] });
    expect(summary.entries.map((e) => e.hunk)).toEqual(["H1", "H2"]);
  });
});
