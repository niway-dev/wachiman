import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBatchPrompt,
  parseCommand,
  reviewChange,
  reviewOptionsOf,
  SCHEMA,
  type CoreDeps,
  type ReviewContext,
  type ReviewInput,
  type ReviewOptions,
  type ReviewOutput,
} from "./engine";
import { enumerateHunks, renderHunkList, type HunkLedgerEntry } from "./hunk-ledger";
import { buildPatrolV2Section } from "./hunk-ledger-prompt";
import { toResultV1 } from "./formats";
import { parseLocalArgs } from "./local";
import { modeNote, parseMode, k9UnitsFor, REVIEW_MODES } from "./lenses";
import { strictSchema } from "./providers/codex";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { validate } from "../test/support/json-schema";
import { explicitConfig } from "./test-config";

class FakeProvider implements ProviderAdapter {
  readonly requests: ProviderRequest[] = [];
  constructor(
    private readonly script: ((request: ProviderRequest) => Partial<ProviderResult>)[],
    readonly name = "fake",
  ) {}
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error("the fake provider has no answer left");
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

const ROOT = join(import.meta.dir, "..");
const resultSchema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

/** Two source files with one hunk each (H1 in src/a.ts, H2 in src/b.ts) and a binary file with none. */
function input(): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "patrol-v2-head-"));
  mkdirSync(join(headDir, "src"));
  mkdirSync(join(headDir, "assets"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\nexport const e = 5;\n");
  writeFileSync(join(headDir, "assets/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
  const base = structuredClone(branchFixture);
  const a = base.files.find((f: { filename: string }) => f.filename === "src/a.ts");
  const b = {
    ...structuredClone(a),
    filename: "src/b.ts",
    patch: "@@ -1,1 +1,2 @@\n export const d = 4;\n+export const e = 5;",
    additions: 1,
  };
  base.files = [a, b, ...base.files.filter((f: { filename: string }) => f.filename !== "src/a.ts")];
  return { ...base, headDir };
}

function coreDeps(provider: FakeProvider) {
  const warnings: string[] = [];
  const logs: string[] = [];
  const target: CoreDeps = {
    provider,
    log: (l: string) => void logs.push(l),
    warn: (l: string) => void warnings.push(l),
    lineCounter: undefined,
    sleep: () => {},
    rateLimitBackoffMs: 0,
    git: undefined,
    now: undefined,
    costs: undefined,
    engineVersion: undefined,
  };
  return { deps: target, warnings, logs };
}

const options = (over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  ...reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "0" }), 5),
  ...over,
});

const v2 = () => options({ expPrompt: "v2", patrolV2: true });
const reviewed = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  files_reviewed: ["src/a.ts", "src/b.ts"],
  files_skipped: [{ path: "assets/icon.png", reason: "binary" }],
  findings: [],
  thread_replies: [],
  summary: "ok",
  ...over,
});
const trivial = (hunk: string): HunkLedgerEntry => ({
  hunk,
  claims: [{ claim: "A plain addition.", disposition: "trivial", evidence: [], why: "", if_true_severity: "", missing_evidence: "" }],
});
const partFiles = (prompt: string) =>
  [
    ...prompt
      .split("This part holds exactly these files")[1]
      .split("\n\n")[0]
      .matchAll(/^- (\S+) \+/gm),
  ].map((m) => m[1]);

const ctx = (over: Partial<ReviewContext> = {}): ReviewContext => ({
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/a.ts +2 −0",
  meta: {},
  instructions: "",
  ...over,
});
const file = {
  filename: "src/a.ts",
  status: "modified",
  additions: 2,
  deletions: 0,
  changes: 2,
  patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;",
};
const prompt = (
  c: ReviewContext,
  files: readonly { filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string }[] = [file],
) => buildBatchPrompt(c, files as never, false, { index: 1, total: 1 }, "/tmp/run", "");

describe("patrol-v2: the mode and its words", () => {
  test("the mode list, the parser and the K9 units", () => {
    expect(REVIEW_MODES).toEqual(["patrol"]);
    expect(parseMode(" Patrol ")).toBe("patrol");
    expect(parseMode(" Patrol-V2 ")).toBe("patrol");
    expect(parseMode("detective")).toBe("patrol");
    expect(parseMode("squad")).toBeUndefined();
    expect(k9UnitsFor(undefined)).toEqual([]);
    expect(k9UnitsFor("patrol-v2")).toEqual([]);
    expect(k9UnitsFor("none")).toEqual([]);
    expect(k9UnitsFor("all").length).toBe(3);
    expect(k9UnitsFor("between,twice").map((u) => u.id)).toEqual(["between", "twice"]);
  });

  test("modeNote: empty for a plain review, the K9 units when the research hook ran them", () => {
    expect(modeNote("patrol", 0)).toBe("");
    expect(modeNote("patrol", 3)).toBe("patrol + 3 K9 units");
    expect(modeNote("patrol", 1)).toBe("patrol + 1 K9 unit");
    expect(modeNote("patrol", 3, 2)).toBe("patrol + 3 K9 units, 2 K9 calls dropped");
  });

  test("the CLI flag and the comment commands", () => {
    expect(parseLocalArgs(["--mode", "patrol"]).mode).toBe("patrol");
    expect(parseLocalArgs(["--mode=patrol"]).mode).toBe("patrol");
    const retired = parseLocalArgs(["--mode", "patrol-v2"]);
    expect(retired.mode).toBe("patrol");
    expect(retired.modeNotice).toContain("`patrol-v2` is now `patrol`");
    expect(() => parseLocalArgs(["--mode", "bogus"])).toThrow("must be one of patrol");
    expect(parseCommand("/wachiman patrol-v2")).toEqual({
      kind: "review",
      paths: [],
      force: false,
      modeRequest: { mode: "patrol", notice: expect.stringContaining("`patrol-v2` is now `patrol`") },
    });
    expect(parseCommand("/wachiman review --mode patrol")).toMatchObject({ modeRequest: { mode: "patrol" } });
    expect(parseCommand("/wachiman patrol-v2 --mode detective")).toMatchObject({
      modeRequest: { problem: expect.stringContaining("cannot follow `patrol-v2`") },
    });
  });

  test("Codex makes hunk_ledger required when the schema offers it", () => {
    const schema = { type: "object", required: ["a"], properties: { a: {}, hunk_ledger: {} } };
    expect(strictSchema(schema)).toEqual({ ...schema, required: ["a", "hunk_ledger"] });
    expect(strictSchema({ type: "object", required: ["a"], properties: { a: {} } })).toEqual({
      type: "object",
      required: ["a"],
      properties: { a: {} },
    });
  });
});

describe("patrol-v2: the prompt", () => {
  test("patrol (and detective) carry no ledger section", () => {
    expect(prompt(ctx())).not.toContain("## Hunk ledger");
  });

  test("patrol-v2 lists every hunk as H1..Hn and includes the redaction and encoding invariant", () => {
    const text = prompt(ctx({ patrolV2: true }));
    expect(text).toContain("## Hunk ledger");
    expect(text).toContain("- H1: src/a.ts:+1-3");
    expect(text).not.toContain("- H2:");
    expect(text).toContain("Redaction and encoding:");
    expect(text).toContain("both keys and values");
    expect(text).toContain("URL-encoded `%XX`");
    // Nothing else in the prompt moved: taking the section out gives the patrol prompt, byte for byte.
    const section = buildPatrolV2Section(renderHunkList(enumerateHunks([file])));
    expect(text.replace(`\n\n${section}`, "")).toBe(prompt(ctx()));
  });

  test("patrol-v2 hunk ledger flags log-error-but-return-success branches and requires checking the caller before marking safe", () => {
    const text = prompt(ctx({ patrolV2: true }));
    expect(text).toContain("logs an error (ERR/error/warn)");
    expect(text).toContain("returns a success sentinel (true, nil, ok, 200)");
    expect(text).toContain('"The error is logged" or "another path retries later"');
    expect(text).toContain("Check the caller before marking the branch safe.");
  });

  test("a binary-only batch has no hunk, so no section", () => {
    const binary = { ...file, filename: "assets/icon.png", patch: undefined };
    expect(prompt(ctx({ patrolV2: true }), [binary])).not.toContain("## Hunk ledger");
  });

  test("an own prompt that runs instead gets the ledger when the repository opts into patrol-v2, and none otherwise", () => {
    const own = { file: "p.md", text: "Look for X.", runs: "instead", readFrom: "base" } as never;
    const on = prompt(ctx({ patrolV2: true, ownPrompt: own }));
    expect(on).toContain("## Hunk ledger");
    expect(on).toContain("- H1: src/a.ts:+1-3");
    expect(on).toContain("Look for X.");
    expect(prompt(ctx({ ownPrompt: own }))).not.toContain("## Hunk ledger");
  });
});

describe("patrol-v2: through the review core", () => {
  test("off state: patrol sends the standard schema, no ledger, source patrol, no mode note", async () => {
    const provider = new FakeProvider([() => ({ structuredOutput: reviewed({ findings: [finding()] }) })]);
    const result = await reviewChange(input(), options(), coreDeps(provider).deps);
    const request = provider.requests[0];
    expect(request.prompt).not.toContain("## Hunk ledger");
    expect(request.outputSchema).toEqual(SCHEMA);
    expect("hunk_ledger" in (request.outputSchema as { properties: object }).properties).toBe(false);
    expect("hunkLedger" in result).toBe(false);
    expect(result.findings[0].sources).toEqual([expect.objectContaining({ call: "patrol" })]);
    expect(result.provider.mode).toBe("patrol");
  });

  test("patrol v2 asks for the ledger, stamps patrol-v2 on its findings, and summarizes it; /1 omits it", async () => {
    const provider = new FakeProvider([
      () => ({ structuredOutput: reviewed({ findings: [finding()], hunk_ledger: [trivial("H1"), trivial("H2")] }) }),
    ]);
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input(), v2(), deps);
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0];
    const schema = request.outputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(request.prompt).toContain("## Hunk ledger");
    expect(request.prompt).toContain("- H2: src/b.ts:");
    expect(Object.keys(schema.properties)).toContain("hunk_ledger");
    expect(schema.required).toContain("hunk_ledger");
    expect(result.findings[0].sources).toEqual([expect.objectContaining({ call: "patrol-v2" })]);
    expect(result.provider.mode).toBe("patrol");
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2, missingHunks: [], downgradedSafe: 0, promotedUnproven: 0 });
    expect(logs.some((l) => l.includes("Hunk ledger: 2/2 hunks covered"))).toBe(true);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    expect("hunkLedger" in toResultV1(result)).toBe(false);
  });

  test("the static prompt experiment leaves the local Claude hunk ledger on the legacy prompt", async () => {
    const provider = new FakeProvider(
      [() => ({ structuredOutput: reviewed({ hunk_ledger: [trivial("H1"), trivial("H2")] }) })],
      "claude-code",
    );
    const config = explicitConfig({ WACHIMAN_EXP_PROMPT: "v2", WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "1" });
    const result = await reviewChange(input(), reviewOptionsOf(config, 5, "default", true), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].prompt).toContain("## Hunk ledger");
    expect(provider.requests[0].systemPrompt).toBeUndefined();
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2 });
  });

  test("a missing hunk triggers the one retry, only for the file that owns it", async () => {
    const provider = new FakeProvider([
      // All files accounted for, but H2 (src/b.ts) is not in the ledger.
      () => ({ structuredOutput: reviewed({ hunk_ledger: [trivial("H1")] }) }),
      (r) => ({
        structuredOutput: reviewed({ files_reviewed: partFiles(requestPromptText(r)), files_skipped: [], hunk_ledger: [trivial("H1")] }),
      }),
    ]);
    const result = await reviewChange(input(), v2(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(2);
    expect(partFiles(requestPromptText(provider.requests[1]))).toEqual(["src/b.ts"]);
    expect(provider.requests[1].prompt).toContain("second pass");
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2, missingHunks: [] });
    expect(result.hunkLedger?.entries.map((e) => e.hunk)).toEqual(["H1", "H2"]);
    expect(result.batches[0].status).toBe("reviewed after a retry");
  });

  test("a ledger that copies the rendered label instead of the bare ID covers its hunks without a retry", async () => {
    const provider = new FakeProvider([
      (r) => {
        const labels = requestPromptText(r)
          .split("\n")
          .filter((l) => /^- H\d+: /.test(l))
          .map((l) => l.slice(2));
        return { structuredOutput: reviewed({ hunk_ledger: labels.map((label) => ({ ...trivial("H1"), hunk: label })) }) };
      },
    ]);
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input(), v2(), deps);
    expect(provider.requests).toHaveLength(1);
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2, missingHunks: [] });
    expect(result.hunkLedger?.entries.map((e) => e.hunk)).toEqual(["H1", "H2"]);
    expect(logs.some((l) => l.includes("2 rendered label(s) read as hunk IDs"))).toBe(true);
    expect(result.batches[0].status).not.toBe("reviewed after a retry");
  });

  test("head-prefixed citations in hunk_ledger are relativised before checking", async () => {
    const inp = input();
    const ledger: HunkLedgerEntry[] = [
      {
        hunk: "H1",
        claims: [
          {
            claim: "b is checked before use.",
            disposition: "safe",
            evidence: [`${inp.headDir}/src/a.ts:2`],
            why: "line 2 sets b.",
            if_true_severity: "",
            missing_evidence: "",
          },
        ],
      },
      trivial("H2"),
    ];
    const provider = new FakeProvider([() => ({ structuredOutput: reviewed({ hunk_ledger: ledger }) })]);
    const result = await reviewChange(inp, v2(), coreDeps(provider).deps);
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2, downgradedSafe: 0 });
    expect(result.hunkLedger?.entries[0].claims[0].evidence).toEqual(["src/a.ts:2"]);
  });

  test("a hunk still missing after the retry is reported, and there is no second retry", async () => {
    const provider = new FakeProvider([
      () => ({ structuredOutput: reviewed({ hunk_ledger: [trivial("H1")] }) }),
      () => ({ structuredOutput: reviewed({ files_reviewed: ["src/b.ts"], files_skipped: [], hunk_ledger: [] }) }),
    ]);
    const result = await reviewChange(input(), v2(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(2);
    expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 1, missingHunks: ["H2"] });
  });

  test("a safe claim without a citation is downgraded, and a dangerous unproven claim becomes a question", async () => {
    const ledger: HunkLedgerEntry[] = [
      {
        hunk: "H1",
        claims: [
          {
            claim: "b could overflow.",
            disposition: "safe",
            evidence: ["no citation"],
            why: "",
            if_true_severity: "fix",
            missing_evidence: "",
          },
          {
            claim: "c may be read before it is set.",
            disposition: "unproven",
            evidence: [],
            why: "the caller runs before init.",
            if_true_severity: "blocker",
            missing_evidence: "Whether init always runs first.",
          },
        ],
      },
      trivial("H2"),
    ];
    const provider = new FakeProvider([() => ({ structuredOutput: reviewed({ hunk_ledger: ledger }) })]);
    const result = await reviewChange(input(), v2(), coreDeps(provider).deps);
    expect(result.hunkLedger).toMatchObject({ downgradedSafe: 1, promotedUnproven: 1 });
    const question = result.findings.find((f) => f.title.startsWith("c may be read"));
    expect(question).toMatchObject({ path: "src/a.ts", topic: "question", confidence: "low", severity: "fix" });
    expect(question?.sources).toEqual([expect.objectContaining({ call: "patrol-v2" })]);
    // The downgraded safe claim is never promoted.
    expect(result.findings.some((f) => f.title.startsWith("b could overflow"))).toBe(false);
  });

  test.each([
    ["v1", () => options({ patrolV2: true })],
    ["v2", () => v2()],
  ])(
    "an own prompt that runs instead still gets the checked hunk ledger under patrol-v2 (%s), and its findings stay marked prompt",
    async (_label, makeOpts) => {
      const provider = new FakeProvider([
        () => ({ structuredOutput: reviewed({ findings: [finding()], hunk_ledger: [trivial("H1"), trivial("H2")] }) }),
      ]);
      const own = { file: "p.md", text: "Look for X.", runs: "instead", readFrom: { kind: "working-tree" } } as never;
      const result = await reviewChange({ ...input(), ownPrompt: own }, makeOpts(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(1);
      const request = provider.requests[0];
      const schema = request.outputSchema as { properties: Record<string, unknown>; required: string[] };
      expect(request.prompt).toContain("## Hunk ledger");
      expect(request.prompt).toContain("- H1: src/a.ts:");
      expect(request.prompt).toContain("- H2: src/b.ts:");
      expect(request.prompt).toContain("Look for X.");
      expect(Object.keys(schema.properties)).toContain("hunk_ledger");
      expect(schema.required).toContain("hunk_ledger");
      expect(result.hunkLedger).toMatchObject({ totalHunks: 2, coveredHunks: 2, missingHunks: [] });
      expect(result.findings[0].sources).toEqual([expect.objectContaining({ call: "prompt" })]);
      expect(result.provider.ownPrompt).toMatchObject({ runs: "instead" });
    },
  );

  test("an own prompt that runs instead gets neither the section nor the ledger schema when the mode is patrol", async () => {
    const provider = new FakeProvider([() => ({ structuredOutput: reviewed() })]);
    const own = { file: "p.md", text: "Look for X.", runs: "instead", readFrom: "base" } as never;
    const result = await reviewChange({ ...input(), ownPrompt: own }, options(), coreDeps(provider).deps);
    expect(provider.requests[0].prompt).not.toContain("## Hunk ledger");
    expect(provider.requests[0].outputSchema).toEqual(SCHEMA);
    expect("hunkLedger" in result).toBe(false);
  });
});

function finding() {
  return {
    path: "src/a.ts",
    line: 2,
    severity: "fix" as const,
    topic: "bug" as const,
    confidence: "high" as const,
    title: "b is wrong",
    body: "It should be 3.",
  };
}
