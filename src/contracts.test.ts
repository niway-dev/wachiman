import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_SCHEMA,
  checkContracts,
  citationProblem,
  contractLapses,
  countLines,
  mergeContracts,
  parseContracts,
  repoLineCounter,
  type Contract,
  type LineCounter,
} from "./contracts";

const entry = (over: Record<string, unknown> = {}) => ({
  action: "Back from the card's page",
  location: "src/card.ts:12",
  equivalent_path: "",
  before_after: "",
  visible_effect: "the card re-floats",
  failure_mode: "",
  status: "closed",
  evidence: ["src/card.ts:12"],
  open_question: "",
  candidates: [],
  ...over,
});

const contract = (over: Partial<Contract> = {}): Contract => ({
  action: "drag a ready copy",
  location: "src/panel.ts:174",
  status: "closed",
  evidence: ["src/panel.ts:174"],
  ...over,
});

/** A head with two files: `src/a.ts` has 10 lines, `src/empty.ts` has none. */
const head: LineCounter = (path) => ({ "src/a.ts": 10, "src/card.ts": 40, "src/panel.ts": 200, "src/empty.ts": 0 })[path] ?? null;

describe("CONTRACT_SCHEMA", () => {
  test("requires every field, so a strict-schema provider accepts it, and allows two statuses", () => {
    expect([...CONTRACT_SCHEMA.required].sort()).toEqual(Object.keys(CONTRACT_SCHEMA.properties).sort());
    expect(CONTRACT_SCHEMA.properties.status.enum).toEqual(["closed", "open"]);
    expect(CONTRACT_SCHEMA.additionalProperties).toBe(false);
  });
});

describe("parseContracts", () => {
  test("turns empty strings and lists into absent fields", () => {
    const [c] = parseContracts([entry()], () => {});
    expect(c).toEqual({
      action: "Back from the card's page",
      location: "src/card.ts:12",
      visible_effect: "the card re-floats",
      status: "closed",
      evidence: ["src/card.ts:12"],
    });
  });

  test("keeps an open question and its candidates", () => {
    const [c] = parseContracts(
      [entry({ status: "open", evidence: [], open_question: "Who calls it?", candidates: ["src/x.ts", ""] })],
      () => {},
    );
    expect(c).toMatchObject({ status: "open", open_question: "Who calls it?", candidates: ["src/x.ts"] });
  });

  test("a missing contracts is an empty list and says nothing", () => {
    const warnings: string[] = [];
    expect(parseContracts(undefined, (w) => warnings.push(w))).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("drops a malformed entry with a warning and keeps the good ones", () => {
    const warnings: string[] = [];
    const bad = [
      "text",
      entry({ action: "" }),
      entry({ location: 3 }),
      entry({ status: "maybe" }),
      entry({ evidence: "src/a.ts:1" }),
      entry({ evidence: [1] }),
      entry({ failure_mode: 5 }),
      entry({ candidates: "x" }),
    ];
    const kept = parseContracts([...bad, entry({ action: "good" })], (w) => warnings.push(w));
    expect(kept.map((c) => c.action)).toEqual(["good"]);
    expect(warnings).toHaveLength(bad.length);
    expect(warnings[3]).toContain("status");
  });

  test("a contracts value that is not a list is ignored with a warning", () => {
    const warnings: string[] = [];
    expect(parseContracts({ action: "x" }, (w) => warnings.push(w))).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

describe("citationProblem", () => {
  test("accepts a line inside an existing file, a range, and the last line", () => {
    expect(citationProblem("src/a.ts:1", head)).toBeNull();
    expect(citationProblem("src/a.ts:10", head)).toBeNull();
    expect(citationProblem("src/a.ts:3-10", head)).toBeNull();
  });

  test("names a file that is missing", () => {
    expect(citationProblem("src/gone.ts:3", head)).toBe("src/gone.ts does not exist in the head");
  });

  test("names a line past the end, with the file's length", () => {
    expect(citationProblem("src/a.ts:11", head)).toBe("src/a.ts:11 is past the end of src/a.ts (10 lines)");
    expect(citationProblem("src/a.ts:8-12", head)).toContain("past the end");
    expect(citationProblem("src/empty.ts:1", head)).toContain("0 lines");
  });

  test("rejects line zero, a backwards range and a citation with no line", () => {
    expect(citationProblem("src/a.ts:0", head)).toContain("not a valid line range");
    expect(citationProblem("src/a.ts:5-2", head)).toContain("not a valid line range");
    expect(citationProblem("src/a.ts", head)).toContain("not path:line");
    expect(citationProblem("the toast's drag", head)).toContain("not path:line");
  });
});

describe("checkContracts", () => {
  test("marks an entry whose citations all resolve as checked, with no warning", () => {
    const warnings: string[] = [];
    const [c] = checkContracts([contract()], head, (w) => warnings.push(w));
    expect(c.evidence_checked).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("marks an entry with a missing file or an out-of-range line unchecked, warns once, and changes nothing else", () => {
    const warnings: string[] = [];
    const input = contract({ evidence: ["src/panel.ts:174", "src/gone.ts:3", "src/a.ts:99"] });
    const [c] = checkContracts([input], head, (w) => warnings.push(w));
    expect(c.evidence_checked).toBe(false);
    expect(c.status).toBe("closed");
    expect(c.evidence).toEqual(input.evidence);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("src/gone.ts does not exist");
    expect(warnings[0]).toContain("past the end of src/a.ts");
  });

  test("a closed entry with no citation is unchecked; an open one with none is fine", () => {
    const warnings: string[] = [];
    const [closed, open] = checkContracts(
      [contract({ evidence: [] }), contract({ status: "open", evidence: [], open_question: "?" })],
      head,
      (w) => warnings.push(w),
    );
    expect(closed.evidence_checked).toBe(false);
    expect(open.evidence_checked).toBe(true);
    expect(warnings).toHaveLength(1);
  });
});

describe("mergeContracts", () => {
  test("keeps one entry per action and location, ignoring case and spacing", () => {
    const merged = mergeContracts([contract(), contract({ action: "Drag a  READY copy" }), contract({ location: "src/other.ts:1" })]);
    expect(merged).toHaveLength(2);
  });

  test("prefers a closed, checked answer over an unchecked one, and any closed over open", () => {
    const open = contract({ status: "open", evidence: [] });
    const unchecked = contract({ evidence_checked: false });
    const checked = contract({ evidence_checked: true, visible_effect: "checked" });
    expect(mergeContracts([open, unchecked, checked])).toEqual([checked]);
    expect(mergeContracts([open, unchecked])).toEqual([unchecked]);
    expect(mergeContracts([checked, open])).toEqual([checked]);
  });

  test("on a tie, the first stays", () => {
    const first = contract({ visible_effect: "first", evidence_checked: true });
    const second = contract({ visible_effect: "second", evidence_checked: true });
    expect(mergeContracts([first, second])).toEqual([first]);
  });
});

describe("countLines", () => {
  test("counts a trailing newline once and an empty file as zero", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("\n")).toBe(1);
  });
});

describe("repoLineCounter", () => {
  const dir = mkdtempSync(join(tmpdir(), "contracts-head-"));
  const outside = mkdtempSync(join(tmpdir(), "contracts-outside-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "one\ntwo\nthree\n");
  writeFileSync(join(outside, "secret.txt"), "a\nb\nc\nd\n");
  symlinkSync(join(outside, "secret.txt"), join(dir, "src", "link.txt"));
  const lines = repoLineCounter(dir);

  test("counts the lines of a file in the head", () => {
    expect(lines("src/a.ts")).toBe(3);
  });

  test("a missing file, a directory and an empty path do not exist", () => {
    expect(lines("src/nope.ts")).toBeNull();
    expect(lines("src")).toBeNull();
    expect(lines("")).toBeNull();
  });

  test("never reads outside the head: parent paths, absolute paths and symlinks that point out", () => {
    const rel = `../${outside.split("/").pop()}/secret.txt`;
    expect(lines(rel)).toBeNull();
    expect(lines(join(outside, "secret.txt"))).toBeNull();
    expect(lines("src/link.txt")).toBeNull();
  });

  test("a head that does not exist has no files", () => {
    expect(repoLineCounter(join(dir, "missing"))("src/a.ts")).toBeNull();
  });
});

describe("contractLapses: a closed contract that names a defect and sets it aside", () => {
  type Case = { contract: Contract; findings: { path: string; title: string; body: string }[] };
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "..", "test", "fixtures", "contract-lapses.json"), "utf8")) as {
    cases: Record<string, Case>;
    stays_closed: Case;
  };

  test.each(Object.keys(fixture.cases))("surfaces the real contract of event %s", (event) => {
    const { contract: real, findings } = fixture.cases[event];
    const lapses = contractLapses([real], findings);
    expect(lapses).toHaveLength(1);
    expect(lapses[0].contract.action).toBe(real.action);
  });

  test("quotes the sentence that names the defect and the one that waves it away", () => {
    const [lapse] = contractLapses([fixture.cases["9055-r1"].contract], []);
    expect(lapse.defect).toContain("the first to finish deletes the entry the second set");
    expect(lapse.dismissal).toContain("the window is brief");
    const [narrow] = contractLapses([fixture.cases["9086-r1"].contract], []);
    expect(narrow.defect).toContain("leaves the device owned but unparked");
    expect(narrow.dismissal).toBe("This is a narrow window.");
  });

  test("the quoted dismissal is the one about the defect, not an unrelated sentence", () => {
    const c = contract({
      visible_effect: "The panel is a small widget. The write is dropped when the queue is full.",
      failure_mode: "A dropped write in the queue is a rare case.",
    });
    const [lapse] = contractLapses([c], []);
    expect(lapse.dismissal).toBe("A dropped write in the queue is a rare case.");
    const unrelated = contract({
      visible_effect: "The panel is a small widget.",
      failure_mode: "The second write is dropped when the queue is full.",
    });
    expect(contractLapses([unrelated], [])[0].dismissal).toBeUndefined();
  });

  test("a closed contract that names no loss stays closed, though it describes failures and retries", () => {
    const { contract: real } = fixture.stays_closed;
    expect(real.failure_mode).toContain("retried every 30s");
    // No finding to hide behind: the contract stays closed on its own words.
    expect(contractLapses([real], [])).toEqual([]);
  });

  test("describing a failure without dismissing it is not a lapse, and neither is dismissing something that is not a defect", () => {
    const described = contract({ failure_mode: "A crash in between leaves the device owned but unparked and it is never powered off." });
    const dismissed = contract({ failure_mode: "The panel redraws once more. This is a brief flicker." });
    expect(contractLapses([described, dismissed], [])).toEqual([]);
  });

  test("'no data is lost' is not a defect, and an open contract is left to its own question", () => {
    expect(contractLapses([contract({ failure_mode: "The user retries. Nothing is lost, a rare case." })], [])).toEqual([]);
    const open = { ...fixture.cases["9055-r1"].contract, status: "open" as const };
    expect(contractLapses([open], [])).toEqual([]);
  });

  test("a finding about the same thing in a file the entry rests on covers it; one about something else does not", () => {
    const { contract: real } = fixture.cases["9055-r1"];
    const file = real.location.replace(/:\d+$/, "");
    const same = {
      path: file,
      title: "Cleanup deletes an entry it does not own",
      body: "The finally block deletes the restoresInFlight entry that a second resume set, so a stager no longer waits.",
    };
    const other = { path: file, title: "Only the happy path is covered", body: "The new test covers a send that lands first." };
    const elsewhere = { ...same, path: "src/other.ts" };
    expect(contractLapses([real], [same])).toEqual([]);
    expect(contractLapses([real], [other])).toHaveLength(1);
    expect(contractLapses([real], [elsewhere])).toHaveLength(1);
  });
});
