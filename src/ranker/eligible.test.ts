import { describe, expect, test } from "bun:test";
import { isRankerEligible } from "./eligible";

describe("isRankerEligible (AC5)", () => {
  test("an introduced Consider finding about a bug is eligible", () => {
    expect(isRankerEligible({ severity: "consider", topic: "bug" })).toBe(true);
    expect(isRankerEligible({ severity: "consider", topic: "docs", origin: "introduced" })).toBe(true);
    expect(isRankerEligible({ severity: "consider", topic: "bug", origin: "unknown" })).toBe(true);
  });

  test.each(["blocker", "fix", "info"] as const)("%s is never eligible", (severity) => {
    expect(isRankerEligible({ severity, topic: "bug" })).toBe(false);
  });

  test("pre-existing is never eligible", () => {
    expect(isRankerEligible({ severity: "consider", topic: "bug", origin: "pre-existing" })).toBe(false);
  });

  test("security is never eligible", () => {
    expect(isRankerEligible({ severity: "consider", topic: "security" })).toBe(false);
  });
});
