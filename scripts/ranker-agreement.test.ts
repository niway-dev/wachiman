import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ScoreStep } from "../src/ranker/jev";
import {
  BatchFailed,
  NoCall,
  batchFitsCap,
  benchmarkHeader,
  CapReached,
  type Cache,
  cacheKey,
  FlagError,
  numberFlag,
  repeatStats,
  scoreWithCache,
  seededSample,
  spearman,
  spendLeft,
} from "./ranker-agreement";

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
  test("a score exactly at the threshold is main: 5 and 5.5 do not change section", () => {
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

describe("numberFlag", () => {
  const opts = { min: 0 };
  test("uses the default when the flag is absent and parses a valid value", () => {
    expect(numberFlag([], "--seed", 1, opts)).toBe(1);
    expect(numberFlag(["--seed", "7"], "--seed", 1, opts)).toBe(7);
    expect(numberFlag(["--threshold", "5.1"], "--threshold", 5, opts)).toBe(5.1);
  });
  test("a missing, empty, non-numeric, negative, infinite or fractional-integer value is an error", () => {
    for (const argv of [["--seed"], ["--seed", ""], ["--seed", "abc"], ["--seed", "NaN"], ["--seed", "-1"], ["--seed", "Infinity"]])
      expect(() => numberFlag(argv, "--seed", 1, opts)).toThrow(FlagError);
    expect(() => numberFlag(["--reps", "2.5"], "--reps", 3, { min: 2, integer: true })).toThrow(FlagError);
    expect(() => numberFlag(["--reps", "1"], "--reps", 3, { min: 2, integer: true })).toThrow(FlagError);
  });
  test("the script exits 2 with the message on a bad numeric flag, before reading any file", () => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "ranker-agreement.ts"),
        "--inputs",
        "/nonexistent",
        "--cache",
        "/nonexistent",
        "--threshold",
        "abc",
      ],
      {
        env: { PATH: process.env.PATH ?? "" },
        cwd: join(import.meta.dir, ".."),
      },
    );
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain("--threshold must be a number");
  });
});

describe("cacheKey", () => {
  test("depends on the state, the repeat, the model and the prompt version", () => {
    expect(cacheKey("a", "main")).toBe(cacheKey("a", "main"));
    expect(cacheKey("a", "main")).not.toBe(cacheKey("b", "main"));
    expect(cacheKey("a", "main")).not.toBe(cacheKey("a", "rep1"));
    expect(cacheKey("a", "main")).toMatch(/#main#jev-[\d.]+#nf1$/);
  });
  test("an answer cached under another model or prompt is never reused", async () => {
    const cache: Cache = {
      inputTokens: 0,
      calls: 0,
      failedCalls: 0,
      scores: {
        [cacheKey("a", "main").replace("#nf1", "#nf0")]: { behaves: 1, importance: 1 },
        [cacheKey("a", "main").replace(/#jev-[\d.]+#/, "#jev-0.0.1#")]: { behaves: 1, importance: 1 },
      },
    };
    const calls: string[][] = [];
    await scoreWithCache(["a"], "main", cache, { key: "k", capUsd: 1, save: () => {}, batch: 10, score: fake(calls) });
    expect(calls).toEqual([["a"]]);
  });
});

const fake =
  (calls: string[][], fail = false) =>
  async (batch: string[]) => {
    calls.push(batch);
    return {
      scores: batch.map(() => (fail ? undefined : { behaves: 2, importance: 3 })),
      calls: batch.length,
      errors: fail ? ["boom"] : [],
      inputTokens: batch.length * 1000,
      unscored: fail ? batch.length : 0,
      usd: 0,
      refused: false,
      noKey: false,
    } as ScoreStep;
  };

describe("scoreWithCache", () => {
  const empty = (): Cache => ({ inputTokens: 0, calls: 0, failedCalls: 0, scores: {} });
  const base = { key: "k", capUsd: 1, save: () => {}, batch: 2 };
  test("scores each distinct state once, in batches, and a rerun makes no call", async () => {
    const cache = empty();
    const calls: string[][] = [];
    const out = await scoreWithCache(["a", "b", "a", "c"], "main", cache, { ...base, score: fake(calls) });
    expect(calls).toEqual([["a", "b"], ["c"]]);
    expect(out.every((x) => x?.behaves === 2)).toBe(true);
    await scoreWithCache(["a", "b", "c"], "main", cache, { ...base, score: fake(calls) });
    expect(calls).toHaveLength(2);
  });
  test("stops before a batch that could pass the cap", async () => {
    expect(batchFitsCap(0.5, 0, 100, 2400)).toBe(true);
    expect(batchFitsCap(0.001, 0, 100, 2400)).toBe(false);
    const calls: string[][] = [];
    await expect(scoreWithCache(["a"], "main", empty(), { ...base, capUsd: 0, score: fake(calls) })).rejects.toThrow(CapReached);
    expect(calls).toHaveLength(0);
  });
  test("stops when every call in a batch fails, and keeps the estimated tokens as spend", async () => {
    const cache = empty();
    await expect(scoreWithCache(["a", "b"], "main", cache, { ...base, score: fake([], true) })).rejects.toThrow(BatchFailed);
    expect(cache.inputTokens).toBe(2000);
  });
  test("a client that made no call (no key) stops the run like the cap", async () => {
    const noKey = async (batch: string[]) => ({ ...(await fake([])(batch)), scores: batch.map(() => undefined), noKey: true }) as ScoreStep;
    await expect(scoreWithCache(["a"], "main", empty(), { ...base, score: noKey })).rejects.toThrow(NoCall);
  });
});
