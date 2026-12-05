import { describe, expect, test } from "bun:test";
import { buildState, GitReadError } from "./state";

const finding = { severity: "consider" as const, path: "a.ts", line: 50, title: "T", body: "B" };
const file = Array.from({ length: 100 }, (_, i) => `l${i + 1}`).join("\n");

describe("buildState", () => {
  test("the header names the reviewed commit, not the pull request head", () => {
    const s = buildState(finding, () => file)!;
    expect(s).toContain("at the reviewed commit");
    expect(s).not.toContain("pull request head");
  });

  test("header then 61 lines centred on the cited line, which is marked", () => {
    const s = buildState(finding, () => file)!;
    expect(s.startsWith("Code review finding\nSeverity: consider\nLocation: a.ts:50\nTitle: T\n\nB\n\n")).toBe(true);
    expect(s).toContain("lines 20-80 (the cited line is marked >)");
    expect(s).toContain("\n50> l50\n");
    expect(s).toContain("\n20  l20\n");
    expect(s.split("\n").filter((l) => /^\d+[ >] /.test(l))).toHaveLength(61);
  });

  test("no line sends the first 61 lines", () => {
    const s = buildState({ ...finding, line: 0 }, () => file)!;
    expect(s).toContain("Location: a.ts\n");
    expect(s).toContain("lines 1-61 (the first lines of the file)");
    expect(s).not.toContain(">");
  });

  test("a missing file sends the finding alone", () => {
    const s = buildState(finding, () => undefined)!;
    expect(s.endsWith("Source code: not available.\n")).toBe(true);
    expect(s).not.toContain("lines ");
  });

  test("a line beyond the end of the file does not throw and shows the tail", () => {
    const s = buildState({ ...finding, line: 500 }, () => file)!;
    expect(s).toContain("the cited line is beyond the end of the file");
    expect(s).toContain("100  l100");
  });

  test("a short file and a line near the top are clamped", () => {
    const s = buildState({ ...finding, line: 2 }, () => "x\ny\nz")!;
    expect(s).toContain("lines 1-3");
    expect(s).toContain("2> y");
  });

  test("an empty path reads nothing", () => {
    let called = false;
    buildState({ ...finding, path: "" }, () => ((called = true), "x"));
    expect(called).toBe(false);
  });
});

describe("buildState construction", () => {
  test("a file ending in a newline keeps its empty last line, as the benchmark's split does", () => {
    expect(buildState({ ...finding, line: 1 }, () => "a\n")).toContain("1> a\n2  \n");
  });
});

describe("buildState limits", () => {
  test("each code line is cut to 500 characters and the body to 4,000", () => {
    const long = "x".repeat(700);
    const s = buildState({ ...finding, line: 2, body: "b".repeat(5000) }, () => `short\n${long}\nshort`)!;
    expect(s).toContain(`2> ${"x".repeat(500)}\n`);
    expect(s).not.toContain("x".repeat(501));
    expect(s).toContain("b".repeat(4000));
    expect(s).not.toContain("b".repeat(4001));
  });
  test("lines and a body within the limits are unchanged", () => {
    const line = "y".repeat(500);
    const s = buildState({ ...finding, line: 1, body: "b".repeat(4000) }, () => line)!;
    expect(s).toContain(`1> ${line}\n`);
    expect(s).toContain("b".repeat(4000));
  });
});

describe("buildState when git failed", () => {
  test("a GitReadError gives no state, and any other error is not swallowed", () => {
    const finding = { severity: "consider" as const, path: "a.ts", line: 1, title: "T", body: "B" };
    expect(
      buildState(finding, () => {
        throw new GitReadError("x");
      }),
    ).toBeUndefined();
    expect(() =>
      buildState(finding, () => {
        throw new Error("other");
      }),
    ).toThrow("other");
  });
});
