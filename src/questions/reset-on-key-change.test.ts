import { describe, expect, test } from "bun:test";
import { QUESTION } from "./reset-on-key-change";

const lines = (block: string): string[] => block.split("\n");

// Illustrative fixtures: invented code in the shapes the question targets, not lines seen in a repository.

describe("reset-on-key-change question", () => {
  test("is a well-formed question", () => {
    expect(QUESTION.id).toBe("reset-on-key-change");
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^\s*#/m);
    expect(QUESTION.text.endsWith("Answer from the code and cite the lines.")).toBe(true);
  });

  describe("fires", () => {
    test("TS: a changed-key check that resets two fields", () => {
      const added = lines(`    if (snapshot.harness !== prev.harness) {
      setModels([]);
      setConfigOptions([]);
    }`);
      expect(QUESTION.applies(added, "src/useConversation.ts")).toBe(true);
    });

    test("TSX: an effect keyed by a host that resets two states", () => {
      const added = lines(`  useEffect(() => {
    setModels([]);
    setSelected(null);
  }, [hostId, harness]);`);
      expect(QUESTION.applies(added, "src/Picker.tsx")).toBe(true);
    });

    test("JS: instance fields reset after a mode compare", () => {
      const added = lines(`  if (mode != this.mode) {
    this.mode = mode;
    this.cache = new Map();
    this.pending = [];
  }`);
      expect(QUESTION.applies(added, "src/store.js")).toBe(true);
    });

    test("Go: a key compare whose block clears two fields", () => {
      const added = lines(`	if s.hostID != hostID {
		s.hostID = hostID
		s.models = nil
		s.options = []Option{}
	}`);
      expect(QUESTION.applies(added, "internal/session/session.go")).toBe(true);
    });

    test("Go: clear() of a map counts as a reset", () => {
      const added = lines(`	if prev.Project != next.Project {
		clear(s.byName)
		s.selected = ""
	}`);
      expect(QUESTION.applies(added, "internal/session/session.go")).toBe(true);
    });
  });

  describe("stays off", () => {
    test.each([
      ["presence tests are not key changes (JS)", ["if (x !== null) {", "  setA(null);", "  setB([]);", "}"]],
      ["presence tests are not key changes (Go)", ["\tif err != nil {", "\t\ts.models = nil", "\t\ts.options = nil", "\t}"]],
      ["one reset after a change check", ["if (a !== b) {", "  setPage(0);", "}"]],
      ["an effect with one reset", ["useEffect(() => {", "  setPage(0);", "}, [query]);"]],
      ["an effect with an empty dependency list", ["useEffect(() => {", "  setA(null);", "  setB([]);", "}, []);"]],
      ["resets with no key change near them", ["setA(null);", "setB([]);", "setC(false);"]],
      ["the same reset line twice (one field)", ["if (reduce !== last) {", "  clock.value = 0;", "  clock.value = 0;", "}"]],
      [
        "a check with resets farther away than the block",
        ["if (a !== b) {", ...Array.from({ length: 10 }, (_, i) => `  work(${i});`), "  setA(null);", "  setB([]);", "}"],
      ],
      ["a commented reset", ["if (a !== b) {", "  // setA(null);", "  // setB([]);", "}"]],
    ])("TS: %s", (_name, added) => {
      expect(QUESTION.applies(added, "src/a.tsx")).toBe(false);
    });

    test.each([
      ["a compare that resets one field", ["\tif a != b {", "\t\ts.models = nil", "\t}"]],
      ["resets in a deferred cleanup with no compare", ["\tdefer func() {", "\t\ts.models = nil", "\t\ts.options = nil", "\t}()"]],
    ])("Go: %s", (_name, added) => {
      expect(QUESTION.applies(added, "internal/a.go")).toBe(false);
    });

    test("tests, stories and non-source files never apply", () => {
      const added = ["if (a !== b) {", "  setA(null);", "  setB([]);", "}"];
      for (const f of ["src/a.test.ts", "src/a.stories.tsx", "src/__tests__/a.ts", "internal/a_test.go", "docs/a.md"]) {
        expect(QUESTION.applies(added, f)).toBe(false);
      }
    });
  });
});
