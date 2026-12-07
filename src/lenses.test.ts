import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildK9Prompt, EXPERIMENTAL_K9_UNITS, K9_UNITS, k9UnitsFor, SETTLE_TRIGGER } from "./lenses";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const k9Input = (evidence: string, scope?: string) => ({
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  dir: "/tmp/run",
  everyFile: "- src/a.ts +2 −0",
  fileList: "- src/a.ts +2 −0",
  rules: "RULES\n",
  instructions: "\n## Repository instructions\nbe kind\n",
  evidence,
  diff: "1 | const a = 1;",
  unit: K9_UNITS[0],
  ...(scope ? { scope } : {}),
});

describe("buildK9Prompt", () => {
  test("its text does not change: the K9 prompt is the same as before the own prompt existed", () => {
    expect(sha(buildK9Prompt(k9Input("")))).toBe("8e80e5211f99b81edba7f1728f57246c215558195ca29551c72cd2ebecc62681");
    expect(sha(buildK9Prompt(k9Input("Evidence text.", "the changes since abc")))).toBe(
      "374117fedb87a33e763c6538915bdf4df2c4fc86dd12e52e8ff37fa34b188279",
    );
  });

  test("the coverage paragraph is added only when requireCoverage is true, and nothing else changes", () => {
    const off = buildK9Prompt(k9Input(""));
    expect(buildK9Prompt({ ...k9Input(""), requireCoverage: false })).toBe(off);
    expect(off).not.toContain("checked_sites");
    const on = buildK9Prompt({ ...k9Input(""), requireCoverage: true });
    expect(on).toContain("fill `checked_sites` with one row for every production function or method changed in this batch");
    expect(on).toContain('set `outcome` to `"finding"`');
    // The paragraph is one block between the unit's last paragraph and the return instruction.
    expect(on.replace(/\nBefore returning[^\n]*\n/, "")).toBe(off);
  });

  test("a settle prompt carries its own task under the same framing", () => {
    const settle = buildK9Prompt({ ...k9Input(""), unit: EXPERIMENTAL_K9_UNITS[0] });
    expect(settle).toContain("## Your only task: Released or marked done too early");
    expect(settle).toContain("Find every place the change deletes, clears, releases or marks as done");
  });
});

describe("the K9 units a mode and WACHIMAN_LENSES select", () => {
  const ids = (units: readonly { id: string }[]) => units.map((u) => u.id);

  test("the built-in units are the three, and settle and repro are experimental", () => {
    expect(ids(K9_UNITS)).toEqual(["between", "outside", "twice"]);
    expect(ids(EXPERIMENTAL_K9_UNITS)).toEqual(["settle", "repro"]);
  });

  test("detective without an override runs exactly the three built-in units; patrol runs none", () => {
    expect(ids(k9UnitsFor("detective"))).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("detective", ""))).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("patrol"))).toEqual([]);
  });

  test("all+settle runs the built-in units and settle, in list order", () => {
    expect(ids(k9UnitsFor("detective", "all+settle"))).toEqual(["between", "outside", "twice", "settle"]);
    expect(ids(k9UnitsFor("patrol", "all+settle"))).toEqual(["between", "outside", "twice", "settle"]);
  });

  test("settle can be named in a comma list, alone or with some built-in units", () => {
    expect(ids(k9UnitsFor("detective", "settle"))).toEqual(["settle"]);
    expect(ids(k9UnitsFor("detective", "twice,settle"))).toEqual(["twice", "settle"]);
    expect(ids(k9UnitsFor("detective", "between,settle"))).toEqual(["between", "settle"]);
  });

  test("all alone and the zero words keep their meaning: no settle", () => {
    expect(ids(k9UnitsFor("patrol", "all"))).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("detective", "none"))).toEqual([]);
    expect(ids(k9UnitsFor("detective", "0"))).toEqual([]);
  });
});

describe("the settle trigger", () => {
  const settle = EXPERIMENTAL_K9_UNITS[0];
  const applies = (lines: string[]) => settle.applies?.(lines) ?? true;

  test("a batch that deletes, clears or releases something runs settle", () => {
    expect(applies(["  await DeleteSessionVersionMove(ctx, id);"])).toBe(true);
    expect(applies(["clearCache();"])).toBe(true);
    expect(applies(["releaseLock(key)"])).toBe(true);
  });

  test("one matching line among many is enough", () => {
    expect(applies(["const x = 1;", "markDone(id)", "return x;"])).toBe(true);
  });

  test("a batch of styles or copy does not run settle", () => {
    expect(applies([".card { color: #222; padding: 4px; }", "  <p>Welcome to our store.</p>"])).toBe(false);
    expect(applies([])).toBe(false);
  });

  test("the trigger is a case-insensitive word start, not a substring of an unrelated word", () => {
    expect(SETTLE_TRIGGER.test("ReleaseLock")).toBe(true);
    expect(SETTLE_TRIGGER.test("gcCollect")).toBe(true);
    expect(SETTLE_TRIGGER.test("forgetful")).toBe(true);
    expect(SETTLE_TRIGGER.test("const undone = true")).toBe(false);
  });
});

describe("the experimental repro unit", () => {
  const repro = EXPERIMENTAL_K9_UNITS.find((u) => u.id === "repro")!;
  const ids = (units: { id: string }[]) => units.map((u) => u.id);

  test("is not one of the detective units, so detective is unchanged", () => {
    expect(ids([...K9_UNITS])).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("detective"))).toEqual(["between", "outside", "twice"]);
    expect(k9UnitsFor("patrol")).toEqual([]);
  });

  test("is chosen by name, joined to all with a plus, and never by all alone", () => {
    expect(ids(k9UnitsFor("patrol", "repro"))).toEqual(["repro"]);
    expect(ids(k9UnitsFor("patrol", "between,repro"))).toEqual(["between", "repro"]);
    expect(ids(k9UnitsFor("patrol", "all+repro"))).toEqual(["between", "outside", "twice", "repro"]);
    expect(ids(k9UnitsFor("patrol", "all"))).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("detective", "none"))).toEqual([]);
  });

  test("--exec adds it to whatever the mode runs, once, and an explicit none still means none", () => {
    expect(ids(k9UnitsFor("patrol", undefined, true))).toEqual(["repro"]);
    expect(ids(k9UnitsFor("detective", undefined, true))).toEqual(["between", "outside", "twice", "repro"]);
    expect(ids(k9UnitsFor("patrol", "repro", true))).toEqual(["repro"]);
    expect(ids(k9UnitsFor("patrol", "all+repro", true))).toEqual(["between", "outside", "twice", "repro"]);
    expect(ids(k9UnitsFor("patrol", "none", true))).toEqual([]);
    expect(ids(k9UnitsFor("patrol", "between", true))).toEqual(["between", "repro"]);
  });

  test("without exec nothing about the existing selection changes", () => {
    expect(ids(k9UnitsFor("patrol", "between,twice", false))).toEqual(["between", "twice"]);
    expect(ids(k9UnitsFor("patrol", "all", false))).toEqual(["between", "outside", "twice"]);
    expect(ids(k9UnitsFor("patrol", "all,between", false))).toEqual(["between"]);
    expect(ids(k9UnitsFor("patrol", "bogus", false))).toEqual([]);
  });

  test("its task asks for a reproduction, caps the commands and says what to do without a shell", () => {
    const prompt = buildK9Prompt({ ...k9Input(""), unit: repro });
    expect(prompt).toContain("## Your only task: Reproduce a suspected defect by running it");
    expect(prompt).toMatch(/parser|regular expression|validator|state machine/);
    expect(prompt).toContain("at most 5 commands");
    expect(prompt).toContain("30 seconds");
    expect(prompt).toContain("ten lines or fewer");
    expect(prompt).toContain("observed output");
    expect(prompt).toContain("expected output");
    expect(prompt).toContain("report nothing");
  });
});
