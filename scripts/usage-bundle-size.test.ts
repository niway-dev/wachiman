import { describe, expect, test } from "bun:test";
import { MAX_GROWTH_PCT, checkSize } from "./usage-bundle-size";

describe("usage-bundle-size", () => {
  test("the threshold is 20 percent", () => {
    expect(MAX_GROWTH_PCT).toBe(20);
  });

  test("without a base file it reports only the size and passes", () => {
    const r = checkSize(211_000, null);
    expect(r.failed).toBe(false);
    expect(r.summary).toContain("211000 bytes");
    expect(r.summary).not.toContain("%");
  });

  test("growth at the threshold passes, above it fails", () => {
    expect(checkSize(120, 100).failed).toBe(false);
    const r = checkSize(121, 100);
    expect(r.failed).toBe(true);
    expect(r.summary).toContain("+21.0%");
  });

  test("the override reports the growth but does not fail", () => {
    const r = checkSize(200, 100, true);
    expect(r.failed).toBe(false);
    expect(r.summary).toContain("+100.0%");
    expect(r.summary).toContain("allowed by the override");
  });

  test("shrinking never fails", () => {
    const r = checkSize(50, 100);
    expect(r.failed).toBe(false);
    expect(r.summary).toContain("-50.0%");
  });

  test("an empty base cannot give a percentage, so only the size is reported", () => {
    expect(checkSize(10, 0).failed).toBe(false);
  });
});
