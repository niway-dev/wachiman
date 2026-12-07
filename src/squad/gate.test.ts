import { describe, expect, test } from "bun:test";
import type { ContextGraph, SymbolFact } from "../context-graph/build";
import type { Contract } from "../contracts";
import { fileKind, type ReviewFile } from "../engine";
import { selectQuestions } from "../questions";
import { LARGE_CHANGE_LINES, SMALL_CHANGE_LINES, shouldRunLead } from "./gate";

const file = (filename: string, added: string[], deleted = 0): ReviewFile => ({
  filename,
  additions: added.length,
  deletions: deleted,
  patch: `@@ -1,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}`,
});

/** `n` plain lines that carry none of the gate's tokens. */
const plain = (n: number) => Array.from({ length: n }, (_, i) => `const value${i} = ${i};`);

const symbol = (over: Partial<SymbolFact>): SymbolFact =>
  ({
    file: "src/store.ts",
    startLine: 10,
    endLine: 20,
    name: "set",
    kind: "function",
    container: null,
    signature: "set()",
    changedLines: [12],
    wholesale: false,
    provenance: "ast",
    receiver: null,
    uses: [],
    usesOmitted: 0,
    ambiguous: [],
    callers: { total: 0, shown: [], commonName: null },
    tests: [],
    ...over,
  }) as SymbolFact;

const graphOf = (...symbols: SymbolFact[]): ContextGraph => ({
  head: null,
  pr: null,
  symbols,
  symbolsOmitted: 0,
  omittedFiles: [],
  removed: [],
  notes: [],
});

const contract = (over: Partial<Contract>): Contract => ({
  action: "the new retry",
  location: "src/retry.ts:10",
  status: "closed",
  evidence: ["src/retry.ts:10"],
  ...over,
});

const gate = (files: ReviewFile[], graph?: ContextGraph, contracts: Contract[] = [], questions = selectQuestions(files)) =>
  shouldRunLead(files, graph, { contracts }, questions, fileKind);

describe("the lead squad's pre-gate", () => {
  test("a change that touches only documentation, tests and styles never runs the lead", () => {
    const files = [
      file("README.md", plain(300)),
      file("src/store.test.ts", ["expect(state).toBe(1);", "switch (status) {}"]),
      file("src/app.css", plain(10)),
    ];
    expect(gate(files)).toEqual({ run: false, signals: [] });
  });

  test("a ten-line production change with no signal does not run the lead", () => {
    expect(gate([file("src/format.ts", plain(10))])).toEqual({ run: false, signals: [] });
  });

  test("a change below the large-change line with no structural signal does not run the lead", () => {
    const files = [file("src/format.ts", plain(LARGE_CHANGE_LINES - 1))];
    expect(gate(files)).toEqual({ run: false, signals: [] });
  });

  test("a change at the large-change line runs the lead on size alone", () => {
    const result = gate([file("src/format.ts", plain(LARGE_CHANGE_LINES))]);
    expect(result.run).toBe(true);
    expect(result.signals).toEqual([`large change: ${LARGE_CHANGE_LINES} production lines`]);
  });

  test("deleted production lines count toward the size", () => {
    expect(gate([file("src/format.ts", plain(100), 60)]).run).toBe(true);
  });

  test("a method that does not take a lock its siblings take runs the lead", () => {
    const method = symbol({
      name: "Get",
      kind: "method",
      receiver: {
        file: "src/store.go",
        startLine: 5,
        endLine: 8,
        name: "Store",
        kind: "struct",
        fields: [
          {
            name: "mu",
            typeText: "sync.Mutex",
            line: 6,
            lock: {
              heldBy: [
                { method: "Set", line: 12 },
                { method: "Del", line: 20 },
              ],
              changedHolds: null,
              provenance: "ast",
            },
          },
          { name: "keys", typeText: "map[string]string", line: 7, lock: null },
        ],
        fieldsOmitted: 0,
        provenance: "ast",
      },
      file: "src/store.go",
    });
    const result = gate([file("src/store.go", plain(5))], graphOf(method));
    expect(result.run).toBe(true);
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toContain("unheld lock: Get");
    expect(result.signals[0]).toContain("`mu`");
    expect(result.signals[0]).toContain("Set, Del");
  });

  test("a method that holds the lock itself, or a lock nobody holds, does not", () => {
    const receiver = (changedHolds: { line: number } | null, heldBy: { method: string; line: number }[]) => ({
      file: "src/store.go",
      startLine: 5,
      endLine: 8,
      name: "Store",
      kind: "struct",
      fields: [{ name: "mu", typeText: "sync.Mutex", line: 6, lock: { heldBy, changedHolds, provenance: "ast" as const } }],
      fieldsOmitted: 0,
      provenance: "ast" as const,
    });
    const holds = symbol({
      name: "Get",
      kind: "method",
      file: "src/store.go",
      receiver: receiver({ line: 3 }, [{ method: "Set", line: 12 }]),
    });
    const alone = symbol({ name: "Get", kind: "method", file: "src/store.go", receiver: receiver(null, []) });
    expect(gate([file("src/store.go", plain(5))], graphOf(holds, alone))).toEqual({ run: false, signals: [] });
  });

  test("a destructive function called from another production file runs the lead", () => {
    const deleter = symbol({
      name: "DeleteSession",
      callers: {
        total: 2,
        shown: [
          { file: "src/refresh.ts", line: 40, snippet: "DeleteSession(id)", test: false, provenance: "ast" },
          { file: "src/session.test.ts", line: 8, snippet: "DeleteSession(id)", test: true, provenance: "ast" },
        ],
        commonName: null,
      },
    });
    const result = gate([file("src/store.ts", plain(5))], graphOf(deleter));
    expect(result.run).toBe(true);
    expect(result.signals).toEqual(["outside callers of a destructive change: DeleteSession is called from src/refresh.ts:40"]);
  });

  test("a destructive function with only test callers, or only callers in its own file, does not", () => {
    const own = symbol({
      name: "clearAll",
      callers: {
        total: 1,
        shown: [{ file: "src/store.ts", line: 40, snippet: "clearAll()", test: false, provenance: "ast" }],
        commonName: null,
      },
    });
    const tested = symbol({
      name: "resetCache",
      callers: {
        total: 1,
        shown: [{ file: "src/a.test.ts", line: 1, snippet: "resetCache()", test: true, provenance: "ast" }],
        commonName: null,
      },
    });
    expect(gate([file("src/store.ts", plain(5))], graphOf(own, tested))).toEqual({ run: false, signals: [] });
  });

  test("a name that merely starts with a destructive word is not destructive", () => {
    const other = symbol({
      name: "closedAt",
      callers: {
        total: 1,
        shown: [{ file: "src/other.ts", line: 3, snippet: "closedAt()", test: false, provenance: "ast" }],
        commonName: null,
      },
    });
    expect(gate([file("src/store.ts", plain(5))], graphOf(other)).run).toBe(false);
  });

  test("the graph's symbols in test files are not production signals", () => {
    const deleter = symbol({
      file: "src/store.test.ts",
      name: "deleteSession",
      callers: { total: 1, shown: [{ file: "src/refresh.ts", line: 40, snippet: "x", test: false, provenance: "ast" }], commonName: null },
    });
    expect(gate([file("src/store.ts", plain(5)), file("src/store.test.ts", plain(5))], graphOf(deleter)).run).toBe(false);
  });

  test("an open patrol contract runs the lead", () => {
    const result = gate([file("src/format.ts", plain(5))], undefined, [
      contract({ status: "open", open_question: "who clears the flag?" }),
    ]);
    expect(result).toEqual({ run: true, signals: ["open contract: the new retry (src/retry.ts:10)"] });
  });

  test("a closed contract that admits a window, a race or a silent loss runs the lead", () => {
    for (const word of ["brief", "narrow", "window", "race", "best-effort", "silently"]) {
      const result = gate([file("src/format.ts", plain(5))], undefined, [contract({ failure_mode: `the write is ${word} here` })]);
      expect(result.run).toBe(true);
      expect(result.signals[0]).toStartWith("closed contract with window language");
    }
  });

  test("a closed contract without that language, or with a word that only contains one, does not", () => {
    const closed = contract({ failure_mode: "a rejected request shows the error banner", visible_effect: "the windowed list is shown" });
    expect(gate([file("src/format.ts", plain(5))], undefined, [closed])).toEqual({ run: false, signals: [] });
  });

  test("a fired data-path question runs the lead, one signal per question", () => {
    const files = [file("src/job.ts", ["await fs.rm(dir, { recursive: true });", "await save(dir);"])];
    const questions = selectQuestions(files);
    expect(questions.length).toBeGreaterThan(0);
    const result = gate(files, undefined, [], questions);
    expect(result.run).toBe(true);
    expect(result.signals).toEqual(questions.map((q) => `data-path question fired: ${q.id}`));
  });

  test("a regular expression or a parser step in a production change of 20 lines or more runs the lead", () => {
    const added = [...plain(SMALL_CHANGE_LINES), "const m = text.match(/^`+/);"];
    const result = gate([file("src/parse.ts", added)], undefined, [], []);
    expect(result).toEqual({ run: true, signals: ["parser or pattern code in src/parse.ts"] });
    for (const line of ["const re = new RegExp(src);", "re.exec(text);", "switch (kind) {", "if (/^#\\d+$/.test(s)) {}"]) {
      expect(gate([file("src/parse.ts", [...plain(SMALL_CHANGE_LINES), line])], undefined, [], []).run).toBe(true);
    }
  });

  test("the same tokens in a change under 20 lines do not run the lead on their own", () => {
    const small = [file("src/parse.ts", ["const m = text.match(/^`+/);", "switch (kind) {"])];
    expect(gate(small, undefined, [], [])).toEqual({ run: false, signals: [] });
  });

  test("one mention of state, status or stage is not a state machine, three lines of it are", () => {
    const one = [...plain(30), "const status = 1;"];
    expect(gate([file("src/a.ts", one)], undefined, [], []).run).toBe(false);
    const many = [...plain(30), "let state = 'idle';", "state = next(state);", "if (status === 'x') stage++;"];
    expect(gate([file("src/a.ts", many)], undefined, [], []).signals).toEqual(["state handling in src/a.ts"]);
  });

  test("tokens in test or documentation files do not count", () => {
    const files = [
      file("src/a.test.ts", ["switch (x) {", "new RegExp(y);"]),
      file("docs/a.md", ["state state state", "status", "stage"]),
      file("src/b.ts", plain(30)),
    ];
    expect(gate(files, undefined, [], [])).toEqual({ run: false, signals: [] });
  });

  test("every signal that fires is listed, in a fixed order", () => {
    const deleter = symbol({
      name: "removeEntry",
      callers: { total: 1, shown: [{ file: "src/other.ts", line: 3, snippet: "x", test: false, provenance: "ast" }], commonName: null },
    });
    const files = [file("src/store.ts", [...plain(LARGE_CHANGE_LINES), "const m = s.match(/a/);"])];
    const result = gate(
      files,
      graphOf(deleter),
      [contract({ status: "open" })],
      [{ id: "bounded-wait", title: "t", text: "t", applies: () => true }],
    );
    expect(result.run).toBe(true);
    expect(result.signals.map((s) => s.split(":")[0])).toEqual([
      "outside callers of a destructive change",
      "open contract",
      "data-path question fired",
      "parser or pattern code in src/store.ts",
      `large change`,
    ]);
  });

  test("it is deterministic and does not change its input", () => {
    const files = [file("src/format.ts", plain(LARGE_CHANGE_LINES))];
    const before = JSON.stringify(files);
    expect(gate(files)).toEqual(gate(files));
    expect(JSON.stringify(files)).toBe(before);
  });
});
