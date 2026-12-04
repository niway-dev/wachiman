import { describe, expect, test } from "bun:test";
import { averageRanks, MINOR_THRESHOLD, rankFindings } from "./rule";

describe("averageRanks", () => {
  test("ties share the average rank", () => {
    expect(averageRanks([5, 1, 5, 3])).toEqual([3.5, 1, 3.5, 2]);
  });
});

describe("rankFindings", () => {
  test("orders by combined rank, highest first", () => {
    const out = rankFindings(
      [
        { behaves: 1, importance: 1, confidence: "low" },
        { behaves: 4, importance: 4, confidence: "high" },
        { behaves: 3, importance: 2, confidence: "medium" },
      ],
      { threshold: 0 },
    );
    expect(out.map((x) => x.index)).toEqual([1, 2, 0]);
  });

  test("confidence breaks a score tie, and a missing confidence is lowest", () => {
    const out = rankFindings(
      [
        { behaves: 2, importance: 2 },
        { behaves: 2, importance: 2, confidence: "low" },
        { behaves: 2, importance: 2, confidence: "high" },
      ],
      { threshold: 0 },
    );
    expect(out.map((x) => x.index)).toEqual([2, 1, 0]);
  });

  test("full ties keep the input order", () => {
    const same = { behaves: 2, importance: 2, confidence: "medium" as const };
    expect(rankFindings([same, same, same]).map((x) => x.index)).toEqual([0, 1, 2]);
  });

  test("a finding goes to minor only when its score is below the threshold", () => {
    const out = rankFindings(
      [
        { behaves: 2, importance: 2 },
        { behaves: 1, importance: 2 },
      ],
      { threshold: 4 },
    );
    expect(out.find((x) => x.index === 0)?.section).toBe("main");
    expect(out.find((x) => x.index === 1)?.section).toBe("minor");
  });

  test("with the default threshold, a score just below it moves and one at it stays", () => {
    const out = rankFindings([
      { behaves: MINOR_THRESHOLD - 2, importance: 1 },
      { behaves: MINOR_THRESHOLD - 2, importance: 2 },
    ]);
    expect(out.find((x) => x.index === 0)?.section).toBe("minor");
    expect(out.find((x) => x.index === 1)?.section).toBe("main");
  });

  test("unscored findings come after the scored main ones and are never minor", () => {
    const out = rankFindings([{}, { behaves: 0, importance: 0 }, { behaves: 4, importance: 4 }, {}], { threshold: 4 });
    expect(out.map((x) => [x.index, x.section])).toEqual([
      [2, "main"],
      [1, "minor"],
      [0, "main"],
      [3, "main"],
    ]);
  });

  test("a finding with only one score is unscored under R2", () => {
    expect(rankFindings([{ behaves: 0 }], { threshold: 4 })[0]?.section).toBe("main");
  });

  test("R1 uses behaves alone", () => {
    const items = [
      { behaves: 1, importance: 4 },
      { behaves: 3, importance: 0 },
    ];
    expect(rankFindings(items, { threshold: 0, variant: "r2" }).map((x) => x.index)).toEqual([0, 1]);
    expect(rankFindings(items, { threshold: 0, variant: "r1" }).map((x) => x.index)).toEqual([1, 0]);
  });

  test("empty input", () => {
    expect(rankFindings([])).toEqual([]);
  });
});
