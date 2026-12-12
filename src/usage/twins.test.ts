import { describe, expect, test } from "bun:test";
import { pairTwins, twinDistance, type TwinKey } from "./twins.ts";

const key = (over: Partial<TwinKey> = {}): TwinKey => ({
  repoKey: "shop",
  headSha: "1a2b3c",
  findings: 2,
  costUsd: 0.5,
  startedAt: "2026-11-01T10:00:00.000Z",
  ...over,
});

describe("twinDistance", () => {
  test("two copies of one run are zero apart", () => {
    expect(twinDistance(key(), key())).toBe(0);
  });

  test("a cost that is not a number matches nothing", () => {
    expect(twinDistance(key({ costUsd: Number.NaN }), key())).toBeUndefined();
    expect(twinDistance(key({ costUsd: Number.NaN }), key({ costUsd: Number.NaN }))).toBeUndefined();
  });

  test("a start that is not a date matches nothing", () => {
    expect(twinDistance(key({ startedAt: "never" }), key())).toBeUndefined();
  });

  test("a start outside the window matches nothing", () => {
    expect(twinDistance(key(), key({ startedAt: "2026-11-01T10:00:02.001Z" }))).toBeUndefined();
  });
});

describe("pairTwins", () => {
  test("each live row pays for one candidate, nearest start first", () => {
    const pairs = pairTwins([key({ startedAt: "2026-11-01T10:00:00.900Z" }), key()], [key()]);
    expect([...pairs]).toEqual([[1, 0]]);
  });
});
