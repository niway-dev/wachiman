import { describe, expect, test } from "bun:test";
import type { ContextGraph, SymbolFact } from "../context-graph/build";
import type { Contract } from "../contracts";
import { fileKind, type ReviewFile } from "../engine";
import { selectQuestions } from "../questions";
import type { HunkLedgerEntry, HunkRef } from "../hunk-ledger";
import type { PathRule } from "../repo-settings";
import { LARGE_CHANGE_LINES, SMALL_CHANGE_LINES, TIER_MAX_TASKS, assessEscalation, unprovenClaimsOf, type UnprovenClaim } from "./gate";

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
    hop2: [],
    stateWriters: [],
    siblingCallers: [],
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

const LIGHT = { run: false, tier: "light", maxTasks: 0, signals: [] };

interface Extra {
  pathRules?: PathRule[];
  unproven?: UnprovenClaim[];
}

const gate = (
  files: ReviewFile[],
  graph?: ContextGraph,
  contracts: Contract[] = [],
  questions = selectQuestions(files),
  extra: Extra = {},
) => assessEscalation({ files, graph, patrol: { contracts }, questions, kindOf: fileKind, ...extra });

const unprovenClaim = (over: Partial<UnprovenClaim> = {}): UnprovenClaim => ({
  hunk: "H1",
  path: "src/format.ts",
  line: 3,
  claim: "the retry may double charge",
  why: "the first attempt timed out after the charge",
  missing: "whether the charge is idempotent",
  severity: "fix",
  downgraded: false,
  ...over,
});

const receiverOf = (changedHolds: { line: number } | null, heldBy: { method: string; line: number }[], changedUses = ["items"]) => ({
  file: "src/store.go",
  startLine: 5,
  endLine: 8,
  name: "Store",
  kind: "struct",
  fields: [{ name: "mu", typeText: "sync.Mutex", line: 6, lock: { heldBy, changedHolds, changedUses, provenance: "ast" as const } }],
  fieldsOmitted: 0,
  provenance: "ast" as const,
});

describe("the light tier: nothing to investigate, nothing to pay", () => {
  test("a change that touches only documentation, tests and styles is light however big it is", () => {
    const files = [
      file("README.md", plain(300)),
      file("src/store.test.ts", ["expect(state).toBe(1);", "switch (status) {}"]),
      file("src/app.css", plain(10)),
    ];
    expect(gate(files)).toMatchObject({ ...LIGHT, reason: "no production code changed" });
  });

  test("a docs change on a path that sounds dangerous is still light: nothing that runs changed", () => {
    const rules: PathRule[] = [{ match: "docs/**", severity: "critical", reason: "docs" }];
    const files = [file("docs/auth/billing.md", plain(5)), file("src/auth.test.ts", plain(5))];
    expect(gate(files, undefined, [], [], { pathRules: rules })).toMatchObject(LIGHT);
  });

  test("a ten-line production change with no signal is light", () => {
    expect(gate([file("src/format.ts", plain(10))])).toMatchObject({ ...LIGHT, reason: "no structural signal" });
  });

  test("a large production change with no structural signal is light: size alone is not a question", () => {
    expect(gate([file("src/format.ts", plain(LARGE_CHANGE_LINES * 2))])).toMatchObject(LIGHT);
    expect(gate([file("src/format.ts", plain(100), 60)])).toMatchObject(LIGHT);
  });

  test("a closed contract without window language, or with a word that only contains one, is light", () => {
    const closed = contract({ failure_mode: "a rejected request shows the error banner", visible_effect: "the windowed list is shown" });
    expect(gate([file("src/format.ts", plain(5))], undefined, [closed])).toMatchObject(LIGHT);
  });

  test("the same parser tokens in a change under 20 lines do not leave light on their own", () => {
    const small = [file("src/parse.ts", ["const m = text.match(/^`+/);", "switch (kind) {"])];
    expect(gate(small, undefined, [], [])).toMatchObject(LIGHT);
  });

  test("one mention of state, status or stage is not a state machine", () => {
    expect(gate([file("src/a.ts", [...plain(30), "const status = 1;"])], undefined, [], [])).toMatchObject(LIGHT);
  });

  test("tokens in test or documentation files do not count", () => {
    const files = [
      file("src/a.test.ts", ["switch (x) {", "new RegExp(y);"]),
      file("docs/a.md", ["state state state", "status", "stage"]),
      file("src/b.ts", plain(30)),
    ];
    expect(gate(files, undefined, [], [])).toMatchObject(LIGHT);
  });

  test("a path that merely contains a sensitive word is not on a boundary", () => {
    for (const path of [
      "src/authors.ts",
      "src/stripes.ts",
      "src/permissive-parser.ts",
      "src/aclimate.ts",
      "src/session.ts",
      "src/git-checkout.ts",
    ]) {
      expect(gate([file(path, plain(5))]).tier, path).toBe("light");
    }
  });

  test("a light change allows no specialist, whatever the tier table says for the others", () => {
    expect(TIER_MAX_TASKS.light).toBe(0);
    expect(gate([file("src/format.ts", plain(5))]).maxTasks).toBe(0);
  });
});

describe("the standard tier: a concrete signal patrol could not settle", () => {
  test("a high-severity unproven claim from the hunk ledger", () => {
    const result = gate([file("src/format.ts", plain(5))], undefined, [], [], { unproven: [unprovenClaim()] });
    expect(result).toMatchObject({ run: true, tier: "standard", maxTasks: 2 });
    expect(result.signals).toEqual(["unproven fix claim (H1, src/format.ts:3): the retry may double charge"]);
  });

  test("an unproven claim whose safe dismissal had no citation says so", () => {
    const result = gate([file("src/format.ts", plain(5))], undefined, [], [], {
      unproven: [unprovenClaim({ downgraded: true, severity: "blocker" })],
    });
    expect(result.signals[0]).toStartWith("unproven blocker claim");
    expect(result.signals[0]).toEndWith("[safe dismissal without a citation]");
  });

  test("an open patrol contract", () => {
    const result = gate([file("src/format.ts", plain(5))], undefined, [
      contract({ status: "open", open_question: "who clears the flag?" }),
    ]);
    expect(result).toMatchObject({ run: true, tier: "standard", signals: ["open contract: the new retry (src/retry.ts:10)"] });
  });

  test("a closed contract that admits a window, a race or a silent loss", () => {
    for (const word of ["brief", "narrow", "window", "race", "best-effort", "silently"]) {
      const result = gate([file("src/format.ts", plain(5))], undefined, [contract({ failure_mode: `the write is ${word} here` })]);
      expect(result.tier).toBe("standard");
      expect(result.signals[0]).toStartWith("closed contract with window language");
    }
  });

  test("a closed contract that denies a race or a window is light", () => {
    for (const text of [
      "no race: the writes are serialized",
      "the write is not a window",
      "this change closes the narrow window",
      "it works without a race",
      "the retry eliminates the race",
      "the window object is guarded",
      "nothing is silently lost",
    ]) {
      const result = gate([file("src/format.ts", plain(5))], undefined, [contract({ failure_mode: text })]);
      expect([text, result.tier]).toEqual([text, "light"]);
    }
  });

  test("a denial in one clause does not hide an admission in the next", () => {
    const text = "no data is lost on the happy path; there is a brief window on retry";
    expect(gate([file("src/format.ts", plain(5))], undefined, [contract({ failure_mode: text })]).tier).toBe("standard");
  });

  test("a negation before a denying verb still admits the window, however many words sit between", () => {
    for (const text of [
      "the window is not closed",
      "this does not close the window",
      "it cannot prevent a race",
      "it does not avoid the race",
      "this does not close the 50 ms window",
      "it never prevents the race",
      "doesn't eliminate the race",
    ]) {
      const result = gate([file("src/format.ts", plain(5))], undefined, [contract({ failure_mode: text })]);
      expect([text, result.tier]).toEqual([text, "standard"]);
    }
  });

  test("the parser tokens count from exactly 20 changed lines, not from 19", () => {
    const token = "const m = text.match(/^`+/);";
    expect(gate([file("src/parse.ts", [...plain(SMALL_CHANGE_LINES - 2), token])], undefined, [], []).tier).toBe("light");
    expect(gate([file("src/parse.ts", [...plain(SMALL_CHANGE_LINES - 1), token])], undefined, [], []).tier).toBe("standard");
  });

  test("a fired data-path question, one signal per question", () => {
    const files = [file("src/job.ts", ["await fs.rm(dir, { recursive: true });", "await save(dir);"])];
    const questions = selectQuestions(files);
    expect(questions.length).toBeGreaterThan(0);
    const result = gate(files, undefined, [], questions);
    expect(result.tier).toBe("standard");
    expect(result.signals).toEqual(questions.map((q) => `data-path question fired: ${q.id}`));
  });

  test("a regular expression or a parser step in a production change of 20 lines or more", () => {
    const added = [...plain(SMALL_CHANGE_LINES), "const m = text.match(/^`+/);"];
    expect(gate([file("src/parse.ts", added)], undefined, [], [])).toMatchObject({
      run: true,
      tier: "standard",
      signals: ["parser or pattern code in src/parse.ts"],
    });
    for (const line of ["const re = new RegExp(src);", "re.exec(text);", "switch (kind) {", "if (/^#\\d+$/.test(s)) {}"]) {
      expect(gate([file("src/parse.ts", [...plain(SMALL_CHANGE_LINES), line])], undefined, [], []).tier).toBe("standard");
    }
  });

  test("three lines of state handling make a state machine", () => {
    const many = [...plain(30), "let state = 'idle';", "state = next(state);", "if (status === 'x') stage++;"];
    expect(gate([file("src/a.ts", many)], undefined, [], [])).toMatchObject({ tier: "standard", signals: ["state handling in src/a.ts"] });
  });

  test("a destructive function called from another production file", () => {
    const deleter = symbol({
      name: "DeleteEntry",
      callers: {
        total: 2,
        shown: [
          { file: "src/refresh.ts", line: 40, snippet: "DeleteEntry(id)", test: false, provenance: "ast" },
          { file: "src/store.test.ts", line: 8, snippet: "DeleteEntry(id)", test: true, provenance: "ast" },
        ],
        commonName: null,
      },
    });
    const result = gate([file("src/store.ts", plain(5))], graphOf(deleter));
    expect(result).toMatchObject({ run: true, tier: "standard" });
    expect(result.signals).toEqual(["outside callers of a destructive change: DeleteEntry is called from src/refresh.ts:40"]);
  });

  test("a destructive function with only test callers, or only callers in its own file, stays light", () => {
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
    expect(gate([file("src/store.ts", plain(5))], graphOf(own, tested))).toMatchObject(LIGHT);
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
    expect(gate([file("src/store.ts", plain(5))], graphOf(other)).tier).toBe("light");
  });

  test("the graph's symbols in test files are not production signals", () => {
    const deleter = symbol({
      file: "src/store.test.ts",
      name: "deleteEntry",
      callers: { total: 1, shown: [{ file: "src/refresh.ts", line: 40, snippet: "x", test: false, provenance: "ast" }], commonName: null },
    });
    expect(gate([file("src/store.ts", plain(5)), file("src/store.test.ts", plain(5))], graphOf(deleter)).tier).toBe("light");
  });

  test("a large change with one open question below two unproven claims stays standard-sized, not exhaustive", () => {
    const small = gate([file("src/format.ts", plain(LARGE_CHANGE_LINES - 1))], undefined, [contract({ status: "open" })]);
    expect(small.tier).toBe("standard");
    const oneClaim = gate([file("src/format.ts", plain(LARGE_CHANGE_LINES))], undefined, [], [], { unproven: [unprovenClaim()] });
    expect(oneClaim.tier).toBe("standard");
  });
});

describe("the exhaustive tier: a change that can put the product in danger", () => {
  const pay: PathRule[] = [
    { match: "src/pay/**", severity: "critical", reason: "moves money" },
    { match: "src/ui/**", severity: "medium", reason: "screens" },
    { match: "src/jobs/**", severity: "high", reason: "runs unattended" },
  ];

  test("a file under a critical path rule", () => {
    const result = gate([file("src/pay/charge.ts", plain(3))], undefined, [], [], { pathRules: pay });
    expect(result).toMatchObject({ run: true, tier: "exhaustive", maxTasks: 3 });
    expect(result.signals).toEqual(["path rule critical: src/pay/charge.ts matches `src/pay/**` (moves money)"]);
  });

  test("a generated file is no production signal, so a generated-only change stays light", () => {
    const only = [file("internal/db/query.sql.go", plain(5)), file("api/v1/service.pb.go", plain(5))];
    expect(gate(only, undefined, [], [], { pathRules: [{ match: "internal/**", severity: "critical", reason: "db" }] }).tier).toBe(
      "exhaustive",
    );
    expect(gate(only, undefined, [], [], { pathRules: [{ match: "docs/**", severity: "critical", reason: "docs" }] }).tier).toBe("light");
  });

  test("a generated file does not count towards the changed lines or the token and boundary signals", () => {
    const generated = file("src/auth/token_generated.ts", [...plain(SMALL_CHANGE_LINES), "const x = parse(input);"]);
    expect(gate([generated, file("src/ui/button.ts", plain(3))]).tier).toBe("light");
    expect(gate([file("src/ui/button.ts", plain(3)), file("x.min.js", plain(LARGE_CHANGE_LINES))]).tier).toBe("light");
  });

  test("a path rule the maintainers wrote still fires on a generated file they named", () => {
    const rules: PathRule[] = [{ match: "internal/db/**", severity: "critical", reason: "schema" }];
    const result = gate([file("internal/db/query.sql.go", plain(3))], undefined, [], [], { pathRules: rules });
    expect(result.tier).toBe("exhaustive");
    expect(result.signals).toEqual(["path rule critical: internal/db/query.sql.go matches `internal/db/**` (schema)"]);
  });

  test("an identical signal line is recorded once", () => {
    const rules: PathRule[] = [{ match: "src/pay/**", severity: "critical", reason: "moves money" }];
    const twice = [file("src/pay/charge.ts", plain(3)), file("src/pay/charge.ts", plain(3))];
    const result = gate(twice, undefined, [], [], { pathRules: rules });
    expect(result.signals).toEqual(["path rule critical: src/pay/charge.ts matches `src/pay/**` (moves money)"]);
    expect(result.reason).toBe("1 danger signal");
  });

  test("a file under a high path rule", () => {
    expect(gate([file("src/jobs/run.ts", plain(3))], undefined, [], [], { pathRules: pay }).tier).toBe("exhaustive");
  });

  test("a medium path rule, or no rule, is not a danger by itself", () => {
    expect(gate([file("src/ui/button.ts", plain(3))], undefined, [], [], { pathRules: pay }).tier).toBe("light");
    expect(gate([file("src/pay/charge.ts", plain(3))], undefined, [], [], { pathRules: [] }).tier).toBe("light");
  });

  test("a renamed file keeps the rule of its old name", () => {
    const moved = { ...file("src/elsewhere/charge.ts", plain(3)), previous_filename: "src/pay/charge.ts" };
    expect(gate([moved], undefined, [], [], { pathRules: pay }).tier).toBe("exhaustive");
  });

  test("a test under a critical path rule is not a danger", () => {
    expect(gate([file("src/pay/charge.test.ts", plain(3))], undefined, [], [], { pathRules: pay }).tier).toBe("light");
  });

  test("a method that does not take a lock its siblings take", () => {
    const method = symbol({
      name: "Get",
      kind: "method",
      file: "src/store.go",
      receiver: receiverOf(null, [
        { method: "Set", line: 12 },
        { method: "Del", line: 20 },
      ]),
    });
    const result = gate([file("src/store.go", plain(5))], graphOf(method));
    expect(result).toMatchObject({ run: true, tier: "exhaustive", maxTasks: 3 });
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toContain("unheld lock: Get");
    expect(result.signals[0]).toContain("uses `items` without holding `mu`");
    expect(result.signals[0]).toContain("Set, Del");
  });

  test("a changed method that never names a field the lock guards is not an unheld lock", () => {
    const unrelated = symbol({
      name: "String",
      kind: "method",
      file: "src/store.go",
      receiver: receiverOf(null, [{ method: "Set", line: 12 }], []),
    });
    expect(gate([file("src/store.go", plain(5))], graphOf(unrelated))).toMatchObject(LIGHT);
  });

  test("a method that holds the lock itself, or a lock nobody holds, is not", () => {
    const holds = symbol({
      name: "Get",
      kind: "method",
      file: "src/store.go",
      receiver: receiverOf({ line: 3 }, [{ method: "Set", line: 12 }]),
    });
    const alone = symbol({ name: "Get", kind: "method", file: "src/store.go", receiver: receiverOf(null, []) });
    expect(gate([file("src/store.go", plain(5))], graphOf(holds, alone))).toMatchObject(LIGHT);
  });

  test("the sibling callers of a settling call", () => {
    const settler = symbol({
      name: "finishJob",
      siblingCallers: [
        {
          callee: "journal.Delete",
          file: "src/recover.ts",
          line: 31,
          enclosingName: "recover",
          contextLines: ["if (ok) journal.Delete(id)"],
        },
        { callee: "journal.Delete", file: "src/gc.ts", line: 9, enclosingName: "gc", contextLines: ["journal.Delete(id)"] },
      ],
    });
    const result = gate([file("src/store.ts", plain(4))], graphOf(settler));
    expect(result.tier).toBe("exhaustive");
    expect(result.signals).toEqual([
      "sibling callers of a destructive change: finishJob (src/store.ts:10) settles through journal.Delete, which 2 other call sites also make, e.g. src/recover.ts:31",
    ]);
  });

  test("state the changed lines test that another place writes", () => {
    const tester = symbol({
      name: "isReady",
      stateWriters: [
        {
          file: "src/boot.ts",
          startLine: 3,
          endLine: 9,
          field: "ready",
          enclosingName: "boot",
          writeLine: 5,
          body: ["ready = true"],
          bodyCut: false,
          provenance: "ast",
        },
      ],
    });
    const result = gate([file("src/store.ts", plain(4))], graphOf(tester));
    expect(result.tier).toBe("exhaustive");
    expect(result.signals).toEqual(["state written elsewhere: isReady (src/store.ts:10) tests ready, which is set at src/boot.ts:5"]);
  });

  test("a graph danger in a test file is no danger", () => {
    const tester = symbol({
      file: "src/store.test.ts",
      stateWriters: [
        {
          file: "src/boot.ts",
          startLine: 3,
          endLine: 9,
          field: "ready",
          enclosingName: "boot",
          writeLine: 5,
          body: [],
          bodyCut: false,
          provenance: "ast",
        },
      ],
    });
    expect(gate([file("src/store.ts", plain(4)), file("src/store.test.ts", plain(4))], graphOf(tester)).tier).toBe("light");
  });

  test("security, billing, cryptography, migration, permission and persistence boundaries by path", () => {
    const cases: [string, string][] = [
      ["src/auth/login.ts", "authentication"],
      ["src/middleware/requireAuthorization.ts", "authorization"],
      ["src/billing/invoice.ts", "billing"],
      ["src/payments.ts", "billing"],
      ["src/lib/crypto.ts", "cryptography"],
      ["db/migrations/0004_add_owner.sql", "migration"],
      ["src/permissions.ts", "permissions"],
      ["src/rbac/roles.ts", "permissions"],
      ["src/secrets/store.ts", "credentials"],
      ["src/persistence/queue.ts", "persistence"],
    ];
    for (const [path, boundary] of cases) {
      const result = gate([file(path, plain(3))]);
      expect(result.tier, path).toBe("exhaustive");
      expect(result.signals, path).toEqual([`${boundary} boundary: ${path} is on a ${boundary} path`]);
    }
  });

  test("a boundary by the name of a changed symbol, in a file whose path says nothing", () => {
    const authorize = symbol({ name: "checkPermission", file: "src/guard.ts" });
    const result = gate([file("src/guard.ts", plain(3))], graphOf(authorize));
    expect(result.tier).toBe("exhaustive");
    expect(result.signals).toEqual(["permissions boundary: checkPermission (src/guard.ts:10) changes"]);
  });

  test("a boundary by an added line, in a file whose path says nothing", () => {
    const cases: [string, string][] = [
      ["await db.run('ALTER TABLE users ADD COLUMN role text');", "migration"],
      ["const mac = createHmac('sha256', key);", "cryptography"],
      ["if (!timingSafeEqual(a, b)) throw new Error();", "cryptography"],
      ["headers.set('Authorization', `Bearer ${key}`);", "authentication"],
    ];
    for (const [line, boundary] of cases) {
      const result = gate([file("src/util.ts", [line, ...plain(2)])]);
      expect(result.tier, line).toBe("exhaustive");
      expect(result.signals, line).toEqual([`${boundary} boundary: src/util.ts adds ${boundary} code`]);
    }
    expect(gate([file("src/util.ts", ["const name = 'alter ego';", "const table = 'tables';"])]).tier).toBe("light");
    expect(gate([file("src/util.test.ts", ["createHmac('sha256', key);"])]).tier).toBe("light");
  });

  test("a large change with an open contract, or with two unproven claims", () => {
    const big = [file("src/format.ts", plain(LARGE_CHANGE_LINES))];
    const withContract = gate(big, undefined, [contract({ status: "open" })]);
    expect(withContract.tier).toBe("exhaustive");
    expect(withContract.signals[0]).toBe(
      `large change with open questions: ${LARGE_CHANGE_LINES} production lines, 1 open contract, 0 unproven claims`,
    );
    const withClaims = gate(big, undefined, [], [], { unproven: [unprovenClaim(), unprovenClaim({ line: 9, claim: "another" })] });
    expect(withClaims.tier).toBe("exhaustive");
    expect(withClaims.signals[0]).toContain("2 unproven claims");
  });

  test("a danger comes first, then every standard signal, in a fixed order", () => {
    const deleter = symbol({
      name: "removeEntry",
      file: "src/pay/store.ts",
      callers: { total: 1, shown: [{ file: "src/other.ts", line: 3, snippet: "x", test: false, provenance: "ast" }], commonName: null },
    });
    const files = [file("src/pay/store.ts", [...plain(LARGE_CHANGE_LINES), "const m = s.match(/a/);"])];
    const result = gate(
      files,
      graphOf(deleter),
      [contract({ status: "open" })],
      [{ id: "bounded-wait", title: "t", text: "t", applies: () => true }],
      { pathRules: [{ match: "src/pay/**", severity: "critical", reason: "moves money" }], unproven: [unprovenClaim()] },
    );
    expect(result.tier).toBe("exhaustive");
    expect(result.signals.map((s) => s.split(":")[0])).toEqual([
      "path rule critical",
      "large change with open questions",
      "unproven fix claim (H1, src/format.ts",
      "open contract",
      "data-path question fired",
      "outside callers of a destructive change",
      "parser or pattern code in src/pay/store.ts",
    ]);
  });
});

describe("the hunk ledger's unproven claims", () => {
  const hunk = (id: string, path: string, newStart: number): HunkRef => ({
    id,
    path,
    oldStart: newStart,
    oldLines: 1,
    newStart,
    newLines: 2,
    header: "",
  });
  const claim = (over: Partial<HunkLedgerEntry["claims"][number]>): HunkLedgerEntry["claims"][number] => ({
    claim: "c",
    disposition: "unproven",
    evidence: [],
    why: "w",
    if_true_severity: "fix",
    missing_evidence: "m",
    ...over,
  });

  test("unproven blocker, fix, and boundary consider claims count, once each, most severe first", () => {
    const expectedHunks = [hunk("H1", "src/a.ts", 4), hunk("H2", "src/b.ts", 9)];
    const entries: HunkLedgerEntry[] = [
      {
        hunk: "H1",
        claims: [
          claim({ claim: "fix one" }),
          claim({ claim: "consider style nit", if_true_severity: "consider" }),
          claim({
            claim: "stale lock state",
            why: "concurrent writer may race after await",
            missing_evidence: "lock ownership",
            if_true_severity: "consider",
          }),
          claim({
            claim: "downgraded stale consider",
            why: "race",
            missing_evidence: "lock",
            if_true_severity: "consider",
            downgraded: true,
          }),
          claim({ claim: "safe", disposition: "safe", evidence: ["src/a.ts:4"] }),
          claim({ claim: "finding", disposition: "finding" }),
          claim({ claim: "no severity", if_true_severity: "" }),
        ],
      },
      { hunk: "H2", claims: [claim({ claim: "blocker one", if_true_severity: "blocker", downgraded: true })] },
    ];
    const batch = { expectedHunks, check: { entries } };
    const got = unprovenClaimsOf([batch, batch]);
    expect(got.map((c) => [c.claim, c.severity, c.path, c.line, c.downgraded])).toEqual([
      ["blocker one", "blocker", "src/b.ts", 9, true],
      ["fix one", "fix", "src/a.ts", 4, false],
      ["stale lock state", "consider", "src/a.ts", 4, false],
    ]);
  });

  test("gate ranks guard-asymmetric siblings ahead of plain siblings, scopes stateWriters danger, ignores kebab status tokens, and scopes async gaps to one hunk", () => {
    // 1. Guard asymmetry is prefixed and ranked ahead of plain sibling callers.
    const plainSib = symbol({
      name: "PlainCleanup",
      file: "src/a.ts",
      siblingCallers: [{ callee: "removeItem", file: "src/other.ts", line: 10, enclosingName: "Other", contextLines: ["removeItem(id)"] }],
    });
    const asymSib = symbol({
      name: "AsymCleanup",
      file: "src/b.ts",
      siblingCallers: [
        {
          callee: "completeMove",
          file: "src/other.ts",
          line: 20,
          enclosingName: "Guarded",
          contextLines: ["if ready { completeMove(id) }"],
          guardAsymmetry: true,
        },
      ],
    });
    const asymGate = gate([file("src/a.ts", plain(3)), file("src/b.ts", plain(3))], graphOf(plainSib, asymSib));
    expect(asymGate.tier).toBe("exhaustive");
    expect(asymGate.signals[0]).toMatch(/^\[guard asymmetry\]/);

    // 2. Same-file struct field stateWriters do not force exhaustive, while cross-file and moduleVar writers do.
    const sameFileWriter = symbol({
      name: "CheckLocal",
      file: "src/local.ts",
      stateWriters: [
        {
          field: "ready",
          file: "src/local.ts",
          startLine: 4,
          endLine: 6,
          enclosingName: "setReady",
          writeLine: 5,
          body: ["s.ready = true"],
          bodyCut: false,
          provenance: "ast",
        },
      ],
    });
    expect(gate([file("src/local.ts", plain(3))], graphOf(sameFileWriter)).tier).toBe("light");
    const moduleVarWriter = symbol({
      name: "CheckGlobal",
      file: "src/local.ts",
      stateWriters: [
        {
          field: "adopted",
          file: "src/local.ts",
          startLine: 4,
          endLine: 6,
          enclosingName: "init",
          writeLine: 5,
          body: ["adopted = true"],
          bodyCut: false,
          provenance: "ast",
          moduleVar: true,
        },
      ],
    });
    expect(gate([file("src/local.ts", plain(3))], graphOf(moduleVarWriter)).tier).toBe("exhaustive");

    // 3. Kebab-case CSS/data tokens like `text-status-ready` do not trigger WEAK_TOKEN.
    const cssOnly = gate([
      file("src/view.tsx", ['const a = "text-status-ready";', 'const b = "bg-state-active";', 'const c = "data-stage-one";', ...plain(20)]),
    ]);
    expect(cssOnly.tier).toBe("light");

    // 4. Async gap fires when await precedes a destructive call in the same hunk (including `.delete()`),
    //    but NOT across separate hunks, NOT before await, and NOT for benign DOM/timer cleanup.
    const sameHunkGap = gate([file("src/sync.ts", [...plain(20), "const host = await fetchHost(id);", "cache.delete(host.id);"])]);
    expect(sameHunkGap.tier).toBe("standard");
    expect(sameHunkGap.signals).toContain("async gap before destructive call in src/sync.ts");

    const crossHunkPatch = [
      "@@ -1,0 +1,20 @@",
      "+const host = await fetchHost(id);",
      ...plain(19).map((l) => `+${l}`),
      "@@ -80,0 +100,2 @@",
      "+removeHost(otherId);",
      "+const done = true;",
    ].join("\n");
    const crossHunk = gate([{ filename: "src/sync.ts", additions: 22, deletions: 0, patch: crossHunkPatch }]);
    expect(crossHunk.signals).not.toContain("async gap before destructive call in src/sync.ts");

    const benignCleanup = gate([
      file("src/ui.ts", [...plain(20), "await loadView();", "window.removeEventListener('resize', onResize);", "clearTimeout(timer);"]),
    ]);
    expect(benignCleanup.signals).not.toContain("async gap before destructive call in src/ui.ts");

    const beforeAwait = gate([file("src/order.ts", [...plain(20), "removeHost(id);", "await saveState();"])]);
    expect(beforeAwait.signals).not.toContain("async gap before destructive call in src/order.ts");
  });

  test("an entry for a hunk the batch did not list is ignored, and no ledger is no claim", () => {
    expect(unprovenClaimsOf([{ expectedHunks: [], check: { entries: [{ hunk: "H9", claims: [claim({})] }] } }])).toEqual([]);
    expect(unprovenClaimsOf([])).toEqual([]);
  });
});

describe("the gate", () => {
  test("it is deterministic and does not change its input", () => {
    const files = [file("src/pay/format.ts", plain(LARGE_CHANGE_LINES))];
    const rules: PathRule[] = [{ match: "src/pay/**", severity: "high", reason: "r" }];
    const before = JSON.stringify([files, rules]);
    expect(gate(files, undefined, [], [], { pathRules: rules })).toEqual(gate(files, undefined, [], [], { pathRules: rules }));
    expect(JSON.stringify([files, rules])).toBe(before);
  });

  test("run is false exactly for the light tier, and signals are empty exactly then", () => {
    const cases = [
      gate([file("README.md", plain(3))]),
      gate([file("src/a.ts", plain(3))]),
      gate([file("src/a.ts", plain(3))], undefined, [contract({ status: "open" })]),
      gate([file("src/auth.ts", plain(3))]),
    ];
    for (const c of cases) {
      expect(c.run).toBe(c.tier !== "light");
      expect(c.signals.length === 0).toBe(c.tier === "light");
      expect(c.maxTasks).toBe(TIER_MAX_TASKS[c.tier]);
    }
    expect(cases.map((c) => c.tier)).toEqual(["light", "light", "standard", "exhaustive"]);
  });
});
