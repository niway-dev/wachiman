import { describe, expect, test } from "bun:test";
import { estimateReview, PER_BATCH_USD } from "./estimate";
import { approvalBudget, batchRoom, estimateFor, estimateTerms, ownPromptRunsOn, type ReviewFile } from "./engine";
import type { ExceptionPlan } from "./memory/mute";
import { explicitConfig } from "./test-config";

const file = (filename: string, additions: number, deletions = 0): ReviewFile => ({ filename, additions, deletions });

describe("estimateReview", () => {
  const files = [file("a.ts", 10, 5), file("b.ts", 20)];
  const opts = { batches: 4, batchBudgetUsd: 0.75 };

  test("prices a batch by model family, matched on the model id", () => {
    expect(estimateReview(files, { ...opts, model: "claude-sonnet-5-5" }).perBatchUsd).toBe(PER_BATCH_USD.sonnet);
    expect(estimateReview(files, { ...opts, model: "claude-opus-5-5" }).perBatchUsd).toBe(PER_BATCH_USD.opus);
    expect(estimateReview(files, { ...opts, model: "claude-haiku-5-5" }).perBatchUsd).toBe(PER_BATCH_USD.haiku);
    expect(PER_BATCH_USD).toEqual({ sonnet: 0.32, opus: 0.5, haiku: 0.28 });
  });

  test("totals files, changed lines and dollars", () => {
    const e = estimateReview(files, { ...opts, model: "claude-sonnet-5-5" });
    expect(e).toMatchObject({ files: 2, lines: 35, batches: 4 });
    expect(e.usd).toBeCloseTo(1.28, 10);
  });

  test("a model with no measurement is priced at the per-call cap, and DeepSeek models use measured batch averages", () => {
    const e = estimateReview(files, { ...opts, model: "gpt-6.1-sol" });
    expect(e.perBatchUsd).toBe(0.75);
    expect(e.usd).toBe(3);
    expect(estimateReview(files, { ...opts, model: "opencode-go/deepseek-v4.1-flash" }).perBatchUsd).toBe(0.05);
    expect(estimateReview(files, { ...opts, model: "opencode-go/deepseek-v4.1-flash-fast" }).perBatchUsd).toBe(0.15);
  });

  test("a cap lower than the measured figure wins", () => {
    const e = estimateReview(files, { batches: 2, batchBudgetUsd: 0.2, model: "claude-opus-5-5" });
    expect(e.perBatchUsd).toBe(0.2);
    expect(e.usd).toBeCloseTo(0.4, 10);
  });
});

describe("estimateFor", () => {
  test("counts the batches planBatches makes: one per 600-line file when two do not fit in 1,000", () => {
    const config = explicitConfig({ WACHIMAN_BATCH_LINES: "1000", WACHIMAN_MODEL: "claude-sonnet-5-5" });
    const files = [file("a/x.ts", 600), file("b/y.ts", 600), file("c/z.ts", 600)];
    const e = estimateFor(files, config);
    expect(e.batches).toBe(3);
    expect(e.lines).toBe(1800);
    expect(e.usd).toBeCloseTo(0.96, 10);
  });

  test("small files share a batch", () => {
    const config = explicitConfig({ WACHIMAN_BATCH_LINES: "1000" });
    expect(estimateFor([file("a/x.ts", 100), file("b/y.ts", 100)], config).batches).toBe(1);
  });
});

describe("the estimate with the K9 research hook (WACHIMAN_LENSES)", () => {
  const files = [file("a/x.ts", 600), file("b/y.ts", 600), file("c/z.ts", 600)];
  const env = { WACHIMAN_BATCH_LINES: "1000", WACHIMAN_MODEL: "claude-sonnet-5-5" };

  test("is four times a plain patrol's for the same files: the review call and three K9 units a batch", () => {
    const patrol = estimateFor(files, explicitConfig(env));
    const withK9 = estimateFor(files, explicitConfig({ ...env, WACHIMAN_LENSES: "all" }));
    expect(withK9.batches).toBe(patrol.batches);
    expect(withK9.perBatchUsd).toBe(patrol.perBatchUsd);
    expect(withK9.callsPerBatch).toBe(4);
    expect(withK9.usd).toBeCloseTo(patrol.usd * 4, 10);
  });

  test("patrol's estimate has no calls figure, so its comment reads as before", () => {
    const patrol = estimateFor(files, explicitConfig(env));
    expect("callsPerBatch" in patrol).toBe(false);
    expect(estimateTerms(patrol)).toBe("3 batches × $0.32 a batch");
  });

  test("the comment says how many calls a batch makes with the K9 units, so the figure adds up", () => {
    const withK9 = estimateFor(files, explicitConfig({ ...env, WACHIMAN_LENSES: "all" }));
    expect(estimateTerms(withK9)).toBe("3 batches × 4 calls a batch (the review and 3 K9 units) × $0.32 a call");
  });

  describe("K9 units run only in a batch with code", () => {
    const k9Config = explicitConfig({ ...env, WACHIMAN_LENSES: "all" });
    const patrolConfig = explicitConfig(env);

    test("a change of only docs and tests costs what patrol costs: one call a batch", () => {
      const quiet = [file("docs/guide.md", 600), file("src/a.test.ts", 600)];
      const withK9 = estimateFor(quiet, k9Config);
      const patrol = estimateFor(quiet, patrolConfig);
      expect(withK9.batches).toBe(patrol.batches);
      expect("callsPerBatch" in withK9).toBe(false);
      expect(withK9.usd).toBe(patrol.usd);
      expect(estimateTerms(withK9)).toBe(estimateTerms(patrol));
    });

    test("a code batch and a docs batch count 4 + 1 calls, and the comment says so", () => {
      const mixed = [file("src/a.ts", 600), file("docs/guide.md", 600)];
      const withK9 = estimateFor(mixed, k9Config);
      const patrol = estimateFor(mixed, patrolConfig);
      expect(withK9.batches).toBe(2);
      expect(withK9.callsPerBatch).toBe(4);
      expect(withK9.k9Batches).toBe(1);
      expect(withK9.usd).toBeCloseTo(patrol.perBatchUsd * (4 + 1), 10);
      expect(estimateTerms(withK9)).toBe(
        "2 batches: 1 × 4 calls (the review and 3 K9 units) + 1 × 1 call (no code, no K9 units) × $0.32 a call",
      );
    });

    test("when every batch has code the estimate is unchanged", () => {
      expect("k9Batches" in estimateFor(files, k9Config)).toBe(false);
    });
  });
});

describe("batchRoom: what the batches get once the reserves are taken (AC4)", () => {
  const none = { active: [], stale: [] } as ExceptionPlan;
  const exceptions = { active: [{ id: "e" }], stale: [] } as unknown as ExceptionPlan;

  test("with no verifier and no exception the batches get the whole total", () => {
    expect(batchRoom(3, undefined, none)).toBe(3);
  });

  test("the verifier reserve is its budget, at most half the total", () => {
    expect(batchRoom(3, { budgetUsd: 1 }, none)).toBe(2);
    expect(batchRoom(1, { budgetUsd: 1 }, none)).toBe(0.5);
  });

  test("an active exception reserves a matching call: $0.25 at most, a quarter of what is left", () => {
    expect(batchRoom(3, undefined, exceptions)).toBe(2.75);
    expect(batchRoom(0.4, undefined, exceptions)).toBeCloseTo(0.3, 10);
    expect(batchRoom(3, { budgetUsd: 1 }, exceptions)).toBe(1.75);
  });

  test("the gate's room takes the PR Confidence claims call out too: $0.15 at most, a quarter of the room", () => {
    expect(batchRoom(3, undefined, none, true)).toBeCloseTo(2.85, 10);
    expect(batchRoom(0.4, undefined, none, true)).toBeCloseTo(0.3, 10);
    expect(batchRoom(3, undefined, none, false)).toBe(3);
  });
});

describe("approvalBudget: the smallest whole dollar whose batch room is 1.5 times the estimate (AC5)", () => {
  const none = { active: [], stale: [] } as ExceptionPlan;

  test("with no reserve it is 1.5 times the estimate rounded up", () => {
    expect(approvalBudget(9.6, (n) => batchRoom(n, undefined, none))).toBe(15);
    expect(approvalBudget(5.76, (n) => batchRoom(n, undefined, none))).toBe(9);
  });

  test("a verifier reserve is paid out of N, so N grows to leave the batches their share (AC15)", () => {
    expect(approvalBudget(9.6, (n) => batchRoom(n, { budgetUsd: 1 }, none))).toBe(16);
  });

  test("an estimate that needs less than a dollar still asks for $1", () => {
    expect(approvalBudget(0.1, (n) => batchRoom(n, undefined, none))).toBe(1);
  });
});

describe("the estimate counts the own prompt's extra call (AC8)", () => {
  const env = { WACHIMAN_BATCH_LINES: "1000", WACHIMAN_MODEL: "claude-sonnet-5-5" };
  const patrolConfig = explicitConfig(env);
  const k9Config = explicitConfig({ ...env, WACHIMAN_LENSES: "all" });
  const code = [file("a/x.ts", 600), file("b/y.ts", 600), file("c/z.ts", 600)];

  test("off state: no own prompt, no figure of it, and the estimate is what it was", () => {
    const e = estimateFor(code, patrolConfig, undefined, undefined);
    expect("ownPromptCalls" in e).toBe(false);
    expect(e.usd).toBeCloseTo(0.96, 10);
    expect(estimateTerms(e)).toBe("3 batches × $0.32 a batch");
  });

  test("beside adds one call to every patrol batch, and the terms say so", () => {
    const e = estimateFor(code, patrolConfig, undefined, "beside");
    expect(e.ownPromptCalls).toBe(3);
    expect(e.usd).toBeCloseTo(0.96 * 2, 10);
    expect(estimateTerms(e)).toBe("3 batches × $0.32 a batch + 3 own-prompt calls × $0.32 a call");
  });

  test("instead counts no extra call: the estimate and its terms are the off state's", () => {
    for (const config of [patrolConfig, k9Config]) {
      const e = estimateFor(code, config, undefined, "instead");
      expect("ownPromptCalls" in e).toBe(false);
      expect(e).toEqual(estimateFor(code, config, undefined, undefined));
      expect(estimateTerms(e)).toBe(estimateTerms(estimateFor(code, config)));
    }
  });

  test("a batch with the K9 units with code makes 1 + 3 + 1 calls and a batch with none makes 1 + 1", () => {
    const mixed = [file("src/a.ts", 600), file("docs/guide.md", 600)];
    const e = estimateFor(mixed, k9Config, undefined, "beside");
    expect(e.batches).toBe(2);
    expect(e.ownPromptCalls).toBe(2);
    expect(e.usd).toBeCloseTo(0.32 * (4 + 1 + 1 + 1), 10);
    expect(estimateTerms(e)).toBe(
      "2 batches: 1 × 4 calls (the review and 3 K9 units) + 1 × 1 call (no code, no K9 units) × $0.32 a call + 2 own-prompt calls × $0.32 a call",
    );
  });

  test("a model with no measurement prices the extra call at the per-call cap", () => {
    const e = estimateReview([file("a.ts", 1)], { batches: 2, batchBudgetUsd: 0.75, model: "gpt-6.1-sol", ownPromptCalls: 2 });
    expect(e.usd).toBe(3);
  });

  describe("with a `paths` scope", () => {
    test("counts the call only on batches that hold a matching file", () => {
      const e = estimateFor(code, patrolConfig, undefined, { runs: "beside", paths: ["b/**"] });
      expect(e.batches).toBe(3);
      expect(e.ownPromptCalls).toBe(1);
      expect(e.usd).toBeCloseTo(0.32 * 4, 10);
    });

    test("a scope that matches nothing adds no figure at all, as when the prompt is off", () => {
      const e = estimateFor(code, patrolConfig, undefined, { runs: "beside", paths: ["nothing/**"] });
      expect("ownPromptCalls" in e).toBe(false);
      expect(e).toEqual(estimateFor(code, patrolConfig));
    });

    test("one batch with two matching files still counts one call", () => {
      const e = estimateFor([file("a/x.ts", 100), file("a/y.ts", 100)], patrolConfig, undefined, { runs: "beside", paths: ["a/**"] });
      expect(e.batches).toBe(1);
      expect(e.ownPromptCalls).toBe(1);
    });

    test("without paths every batch counts, whatever the object form", () => {
      expect(estimateFor(code, patrolConfig, undefined, { runs: "beside" }).ownPromptCalls).toBe(3);
    });
  });
});

describe("ownPromptRunsOn", () => {
  const f = (filename: string, previous_filename?: string) => ({
    ...file(filename, 1),
    ...(previous_filename ? { previous_filename } : {}),
  });

  test("is true for an unscoped prompt and for instead whatever the scope, and false with no prompt", () => {
    expect(ownPromptRunsOn({ runs: "beside" }, [f("a.ts")])).toBe(true);
    expect(ownPromptRunsOn({ runs: "beside", paths: [] }, [f("a.ts")])).toBe(true);
    expect(ownPromptRunsOn({ runs: "instead", paths: ["docs/**"] }, [f("a.ts")])).toBe(true);
    expect(ownPromptRunsOn(undefined, [f("a.ts")])).toBe(false);
  });

  test("a scoped beside prompt runs when any file, or the name a file was renamed from, matches any glob", () => {
    const own = { runs: "beside" as const, paths: ["docs/**", "*.sql"] };
    expect(ownPromptRunsOn(own, [f("src/a.ts"), f("docs/x.md")])).toBe(true);
    expect(ownPromptRunsOn(own, [f("src/a.ts"), f("db/init.sql")])).toBe(false);
    expect(ownPromptRunsOn(own, [f("src/a.ts", "docs/old.md")])).toBe(true);
    expect(ownPromptRunsOn(own, [f("src/a.ts")])).toBe(false);
  });
});
