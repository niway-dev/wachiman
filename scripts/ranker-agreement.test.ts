import { describe, expect, test } from "bun:test";
import { benchmarkHeader, repeatStats, seededSample, spearman, spendLeft } from "./ranker-agreement";

describe("spearman", () => {
  test("a monotone relation is 1, a reversed one is -1, ties use average ranks", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 400])).toBeCloseTo(1, 12);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 12);
    expect(spearman([1, 1, 2], [1, 2, 3])).toBeCloseTo(Math.sqrt(3) / 2, 12);
  });
  test("a constant side has no correlation", () => {
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeUndefined();
    expect(spearman([1], [1])).toBeUndefined();
  });
});

describe("seededSample", () => {
  test("the same seed gives the same sample; it keeps n distinct items; fewer than n keeps all", () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const a = seededSample(items, 10, 7);
    expect(a).toEqual(seededSample(items, 10, 7));
    expect(new Set(a).size).toBe(10);
    expect(seededSample(items, 10, 8)).not.toEqual(a);
    expect(seededSample([1, 2, 3], 10, 1).sort()).toEqual([1, 2, 3]);
    expect(items).toHaveLength(100);
  });
});

describe("repeatStats", () => {
  test("counts a finding whose section differs across calls, and averages the pairwise difference in s", () => {
    const calls = [
      [
        { behaves: 2, importance: 2.5 },
        { behaves: 3, importance: 3 },
      ],
      [
        { behaves: 3, importance: 2.5 },
        { behaves: 3, importance: 3 },
      ],
      [
        { behaves: 2.5, importance: 2.5 },
        { behaves: 3, importance: 3 },
      ],
    ];
    const r = repeatStats(calls, 5);
    expect(r.findings).toBe(2);
    expect(r.changedSection).toBe(1);
    expect(r.shareChanged).toBe(0.5);
    expect(r.meanAbsDiff).toBeCloseTo((2 / 3 + 0) / 2, 12);
  });
  test("a score exactly at the threshold is main", () => {
    // s = 5 and s = 5.5 are both main under `<`; under `<=` the first would be minor and the section would change.
    const calls = [[{ behaves: 2.5, importance: 2.5 }], [{ behaves: 3, importance: 2.5 }]];
    expect(repeatStats(calls, 5).changedSection).toBe(0);
  });
});

describe("benchmarkHeader", () => {
  test("rewrites the engine's header to the benchmark's wording", () => {
    expect(benchmarkHeader("Source code of a.ts at the reviewed commit, lines 1-3 (x):\n1  a\n")).toBe(
      "Source code of a.ts at the pull request head, lines 1-3 (x):\n1  a\n",
    );
  });
});

describe("spendLeft", () => {
  test("the dollars left under the cap after some input tokens, at the price per million input tokens", () => {
    expect(spendLeft(0.5, 0)).toBeCloseTo(0.5, 12);
    expect(spendLeft(0.5, 5_000_000)).toBeCloseTo(0.5 - 0.21, 12);
  });
});
