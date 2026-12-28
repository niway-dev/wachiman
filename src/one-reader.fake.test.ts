import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRACE_FILES, tracePrompts } from "../test/contract-trace-batch";
import { loadConfig } from "./config";
import {
  buildBatchPrompt,
  buildBatchTaskSuffix,
  reviewChange,
  reviewOptionsOf,
  type CoreDeps,
  type ReviewContext,
  type ReviewInput,
  type ReviewOutput,
} from "./engine";
import {
  FINDER_CONTRACT,
  GAP_KIND_PROMPTS,
  ONE_READER_CANDIDATES,
  ONE_READER_COVERAGE,
  PROOF_DISCIPLINE_V2,
  SUPPORTING_ONLY_TASK,
  codeFirstTask,
  finderTask,
  oneReaderTask,
} from "./prompt-v2";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import type { PathRule } from "./repo-settings";
import { unprovenFindingsOf } from "./squad/gate";

// `WACHIMAN_EXP_ONE_READER`: one call reads the whole change in several passes and reports its doubts (docs/features/patrol.md).

const ROOT = join(import.meta.dir, "..");
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

const CONTEXT: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/store/cart.ts +9 −0\n- src/store/cart.test.ts +3 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
  expPrompt: "v2",
};
const PART = { index: 1, total: 1 };

describe("the one reader's prompt", () => {
  test("off: the batch prompts of both layouts keep every byte", () => {
    expect(tracePrompts(false)).toBe(readFileSync(join(ROOT, "test/fixtures/contract-trace-off.txt"), "utf8"));
  });

  test("on: both layouts carry the passes in place of the targeted-reading task and its proof rule", () => {
    const ctx: ReviewContext = { ...CONTEXT, oneReader: true };
    for (const prompt of [
      buildBatchPrompt(ctx, TRACE_FILES, false, PART, "/tmp/d", ""),
      buildBatchTaskSuffix(ctx, TRACE_FILES, false, PART, "/tmp/d"),
    ]) {
      expect(prompt).toContain(oneReaderTask(false));
      expect(prompt).not.toContain(PROOF_DISCIPLINE_V2);
      expect(prompt).not.toContain("never read a large file top to bottom");
      expect(prompt).not.toContain("## Hunk ledger");
    }
  });

  test("the passes run in one order: changed lines, removed behaviour, other files, repository rules", () => {
    const task = oneReaderTask(true);
    const at = ["1. Changed lines", "2. Removed behaviour", "3. Other files", "4. Repository rules"].map((name) => task.indexOf(name));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const kind of GAP_KIND_PROMPTS) expect(task).toContain(kind);
  });

  test("passes 2 and 3 ask what the removed code did and who else uses or mirrors the changed code", () => {
    const task = oneReaderTask(true);
    const [removed = "", others = ""] = [
      task.slice(task.indexOf("2. Removed behaviour"), task.indexOf("3. Other files")),
      task.slice(task.indexOf("3. Other files"), task.indexOf("4. Repository rules")),
    ];
    for (const name of ["Checks", "Actions and information", "Reach", "Fallbacks", "Old data"]) expect(removed).toContain(`   - ${name}:`);
    for (const name of ["Callers and readers", "Twins", "New values", "New files and names", "Stand-ins", "Pairs", "Surroundings"])
      expect(others).toContain(`   - ${name}:`);
  });

  test("a doubt with a nameable failure is reported, and only a line that disproves it drops it", () => {
    expect(ONE_READER_CANDIDATES).toMatch(/Report every candidate whose failure you can name/);
    expect(ONE_READER_CANDIDATES).toMatch(/only when you read the line that disproves it/);
    expect(ONE_READER_CANDIDATES).not.toMatch(/leave it out/);
  });

  test("the task mentions the context graph only when the review carries one", () => {
    expect(oneReaderTask(true)).toContain("<context-graph>");
    expect(oneReaderTask(false)).not.toContain("<context-graph>");
  });

  test("a repository prompt that runs instead still owns the task", () => {
    const ctx: ReviewContext = {
      ...CONTEXT,
      oneReader: true,
      ownPrompt: { runs: "instead", file: "review.md", text: "Look at locks.", readFrom: { kind: "working-tree" } },
    };
    const prompt = buildBatchPrompt(ctx, TRACE_FILES, false, PART, "/tmp/d", "");
    expect(prompt).toContain("Look at locks.");
    expect(prompt).not.toContain(ONE_READER_CANDIDATES);
  });
});

const finding = (over: Partial<ReviewOutput["findings"][number]> = {}): ReviewOutput["findings"][number] => ({
  path: "src/f0.ts",
  line: 2,
  severity: "fix",
  topic: "bug",
  confidence: "high",
  title: "c is read before init",
  body: "The caller runs first.",
  ...over,
});

describe("the reader's doubts reach the squad", () => {
  test("a low-confidence finding or a question at fix or above is an unproven claim; a sure one and a small one are not", () => {
    const claims = unprovenFindingsOf([
      finding({ title: "small", severity: "consider", confidence: "low" }),
      finding({ title: "sure" }),
      finding({ title: "medium", confidence: "medium" }),
      finding({ title: "asked", topic: "question", confidence: "medium" }),
      finding({ title: "doubt", severity: "blocker", confidence: "low" }),
    ]);
    expect(claims.map((c) => c.claim)).toEqual(["doubt", "asked"]);
    expect(claims[0]).toMatchObject({ path: "src/f0.ts", line: 2, severity: "blocker", why: "The caller runs first.", downgraded: false });
  });
});

const headDirs: string[] = [];
afterAll(() => {
  for (const d of headDirs) rmSync(d, { recursive: true, force: true });
});

/** `count` source files of `lines` added lines each. */
function bigChange(count: number, lines: number): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "one-reader-"));
  headDirs.push(headDir);
  mkdirSync(join(headDir, "src"));
  const base = structuredClone(branchFixture);
  const template = base.files.find((f: { filename: string }) => f.filename === "src/a.ts");
  base.files = Array.from({ length: count }, (_, i) => {
    const added = Array.from({ length: lines }, (_, n) => `export const v${n} = ${n};`);
    writeFileSync(join(headDir, `src/f${i}.ts`), `${added.join("\n")}\n`);
    return {
      ...structuredClone(template),
      filename: `src/f${i}.ts`,
      patch: `@@ -0,0 +1,${lines} @@\n${added.map((l) => `+${l}`).join("\n")}`,
      additions: lines,
      deletions: 0,
    };
  });
  return { ...base, headDir };
}

type Kind = "review" | "lead" | "specialist";
const kindOf = (request: ProviderRequest): Kind => {
  const props = Object.keys((request.outputSchema as { properties?: object } | undefined)?.properties ?? {});
  return props.includes("escalate") ? "lead" : props.includes("verdict") ? "specialist" : "review";
};

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly findings: ReviewOutput["findings"] = []) {}
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  of(kind: Kind) {
    return this.requests.filter((r) => kindOf(r) === kind);
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const prompt = requestPromptText(request);
    const structuredOutput =
      kindOf(request) === "lead"
        ? { escalate: false, reason: "nothing to ask", tasks: [] }
        : {
            files_reviewed: [...prompt.slice(prompt.lastIndexOf("<diff>")).matchAll(/^### (\S+)$/gm)].map((m) => m[1]),
            files_skipped: [],
            findings: this.findings,
            thread_replies: [],
            summary: "ok",
          };
    return { costUsd: 0.1, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput };
  }
}

function run(input: ReviewInput, env: Record<string, string>, findings: ReviewOutput["findings"] = []) {
  const provider = new FakeProvider(findings);
  const deps: CoreDeps = {
    provider,
    log: () => {},
    warn: () => {},
    lineCounter: undefined,
    sleep: () => {},
    rateLimitBackoffMs: 0,
    git: undefined,
    now: undefined,
    costs: undefined,
    engineVersion: undefined,
  };
  const options = reviewOptionsOf(loadConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_CONTEXT_GRAPH: "0", ...env }), 10);
  return reviewChange(input, options, deps).then((result) => ({ result, provider }));
}

describe("a review with the one reader", () => {
  const ON = { WACHIMAN_EXP_ONE_READER: "1" };

  test("a 3,000-line change that today is three separate calls is one call, with room to finish and no ledger to fill", async () => {
    const today = await run(bigChange(6, 500), { WACHIMAN_ADAPTIVE_SQUAD: "0" });
    expect(today.provider.of("review").length).toBeGreaterThanOrEqual(3);

    const { result, provider } = await run(bigChange(6, 500), { ...ON, WACHIMAN_ADAPTIVE_SQUAD: "0" });
    expect(provider.requests).toHaveLength(1);
    const [call] = provider.requests;
    expect(call.maxBudgetUsd).toBe(5);
    expect(requestPromptText(call)).toContain(ONE_READER_CANDIDATES);
    expect(JSON.stringify(call.outputSchema)).not.toContain("hunk_ledger");
    expect(result.hunkLedger).toBeUndefined();
  });

  test("a doubt sends the squad's lead, which sees it and keeps its own smaller cap", async () => {
    const doubt = finding({ title: "v1 may be read before it is set", confidence: "low" });
    const quiet = await run(bigChange(1, 3), ON);
    expect(quiet.provider.of("lead")).toHaveLength(0);

    const { provider, result } = await run(bigChange(1, 3), ON, [doubt]);
    const [lead] = provider.of("lead");
    expect(requestPromptText(lead)).toContain("src/f0.ts:2 (reported as a doubt, if true: fix): v1 may be read before it is set");
    expect(lead.maxBudgetUsd).toBeLessThanOrEqual(1.5);
    expect(result.escalation).toMatchObject({ tier: "standard" });
    expect(result.findings.map((f) => f.title)).toContain("v1 may be read before it is set");
  });

  test("a critical path rule still sends the squad", async () => {
    const rules: PathRule[] = [{ match: "src/f0.ts", severity: "critical", reason: "payments live here" }];
    const { provider } = await run({ ...bigChange(1, 3), pathRules: rules }, ON);
    expect(provider.of("lead")).toHaveLength(1);
  });
});

describe("the finder: the one reader with five questions", () => {
  test("a file with a finding is asked for in files_reviewed too, only with the one reader", async () => {
    for (const mode of ["1", "finder"]) {
      const { provider } = await run(bigChange(2, 5), { WACHIMAN_EXP_ONE_READER: mode, WACHIMAN_ADAPTIVE_SQUAD: "0" });
      const prompt = requestPromptText(provider.of("review")[0]!);
      expect(prompt).toContain(ONE_READER_COVERAGE);
      expect(prompt).not.toContain("found nothing worth flagging in goes in files_reviewed");
    }
    const { provider } = await run(bigChange(2, 5), { WACHIMAN_ADAPTIVE_SQUAD: "0" });
    expect(requestPromptText(provider.of("review")[0]!)).toContain("found nothing worth flagging in goes in files_reviewed");
  });

  test("`finder` turns the one reader on with its limits, and the v1 rollback turns both off", () => {
    const on = loadConfig({ WACHIMAN_EXP_ONE_READER: "finder" });
    expect(on).toMatchObject({ expOneReader: true, expFinder: true, batchLines: 5000, batchBudgetUsd: 5 });
    expect(loadConfig({ WACHIMAN_EXP_ONE_READER: "1" })).toMatchObject({ expOneReader: true, expFinder: false });
    expect(loadConfig({ WACHIMAN_EXP_ONE_READER: "finder", WACHIMAN_EXP_PROMPT: "v1" })).toMatchObject({
      expOneReader: false,
      expFinder: false,
    });
  });

  test("a large change is one call that carries the five questions and none of the four passes", async () => {
    const { provider } = await run(bigChange(6, 500), { WACHIMAN_EXP_ONE_READER: "finder", WACHIMAN_ADAPTIVE_SQUAD: "0" });
    expect(provider.requests).toHaveLength(1);
    const prompt = requestPromptText(provider.requests[0]);
    expect(prompt).toContain(finderTask(false));
    expect(prompt).toContain(FINDER_CONTRACT);
    expect(prompt).not.toContain(ONE_READER_CANDIDATES);
    expect(prompt).not.toContain(PROOF_DISCIPLINE_V2);
  });

  test("the graph is mentioned only when the review carries one", () => {
    expect(finderTask(true)).toContain("<context-graph>");
    expect(finderTask(false)).not.toContain("<context-graph>");
  });
});

describe("code-first: the five questions go to the code, tests and documents are its context", () => {
  const ON = { WACHIMAN_EXP_ONE_READER: "code-first", WACHIMAN_ADAPTIVE_SQUAD: "0" };
  /** `bigChange`, with its files after the first `code` ones moved to `name(i)`. */
  const mixed = (code: number, others: number, lines: number, name: (i: number) => string): ReviewInput => {
    const input = bigChange(code + others, lines);
    return { ...input, files: input.files.map((f, i) => (i < code ? f : { ...f, filename: name(i) })) };
  };
  const diffOf = (prompt: string) => prompt.slice(prompt.lastIndexOf("<diff>"));

  test("it turns the finder on with its limits, `finder` leaves it off, and the v1 rollback turns it off", () => {
    expect(loadConfig({ WACHIMAN_EXP_ONE_READER: "code-first" })).toMatchObject({
      expOneReader: true,
      expFinder: true,
      expCodeFirst: true,
      batchLines: 5000,
    });
    expect(loadConfig({ WACHIMAN_EXP_ONE_READER: "finder" }).expCodeFirst).toBe(false);
    expect(loadConfig({ WACHIMAN_EXP_ONE_READER: "code-first", WACHIMAN_EXP_PROMPT: "v1" })).toMatchObject({
      expOneReader: false,
      expCodeFirst: false,
    });
  });

  test("short tests stay in the prompt after the code, named as supporting files", async () => {
    const { provider } = await run(
      mixed(1, 1, 5, () => "src/f0.test.ts"),
      ON,
    );
    expect(provider.requests).toHaveLength(1);
    const prompt = requestPromptText(provider.requests[0]);
    expect(prompt).toContain(codeFirstTask(false, true));
    expect(prompt).toContain("the rest are code files:\n- src/f0.test.ts");
    expect(diffOf(prompt).indexOf("### src/f0.ts")).toBeLessThan(diffOf(prompt).indexOf("### src/f0.test.ts"));
  });

  test("long tests neither split the change nor fill the prompt: their diff is in a file that exists during the call, and no retry reads them", async () => {
    const input = mixed(2, 4, 2400, (i) => `src/f${i}.test.ts`);
    const finder = await run(input, { ...ON, WACHIMAN_EXP_ONE_READER: "finder" });
    expect(finder.provider.of("review").length).toBeGreaterThan(1);

    let spilled = "";
    const read = FakeProvider.prototype.run;
    FakeProvider.prototype.run = function (request) {
      const path = /it is in (\S+supporting\.diff)/.exec(requestPromptText(request))?.[1];
      if (path) spilled = readFileSync(path, "utf8");
      return read.call(this, request);
    };
    const { provider, result } = await run(input, ON).finally(() => {
      FakeProvider.prototype.run = read;
    });
    expect(provider.requests).toHaveLength(1);
    expect(diffOf(requestPromptText(provider.requests[0]))).not.toContain(".test.ts");
    expect(spilled).toContain("### src/f2.test.ts");
    expect(spilled).toContain("### src/f5.test.ts");
    expect(spilled).not.toContain("### src/f0.ts");
    // The fake reader lists only what the prompt's diff shows: the tests it never opened are reported as unread, not as read.
    expect(result.coverage.reviewed.toSorted()).toEqual(["src/f0.ts", "src/f1.ts"]);
    expect(result.coverage.partial).toBe(true);
  });

  test("a change with only tests or documents gets the short task and its whole diff", async () => {
    const { provider, result } = await run(
      mixed(0, 2, 5, (i) => `docs/page${i}.md`),
      ON,
    );
    const prompt = requestPromptText(provider.requests[0]);
    expect(prompt).toContain(SUPPORTING_ONLY_TASK);
    expect(prompt).not.toContain(FINDER_CONTRACT);
    expect(diffOf(prompt)).toContain("### docs/page1.md");
    expect(result.coverage.partial).toBe(false);
  });

  test("a test a path rule names is read as code", async () => {
    const rules: PathRule[] = [{ match: "src/f0.test.ts", severity: "high", reason: "the contract lives here" }];
    const { provider } = await run({ ...mixed(1, 1, 5, () => "src/f0.test.ts"), pathRules: rules }, ON);
    expect(requestPromptText(provider.requests[0])).toContain(codeFirstTask(false, false));
  });

  test("code-first forbids doubts whose only premise is an unread external black box, and only code-first", async () => {
    const exception = "Exception for external black boxes:";
    expect(codeFirstTask(false, false)).toContain(exception);
    expect(finderTask(false)).not.toContain(exception);
    expect(oneReaderTask(false)).not.toContain(exception);

    const codeFirst = await run(bigChange(1, 5), ON);
    expect(requestPromptText(codeFirst.provider.requests[0])).toContain(exception);
    const patrol = await run(bigChange(1, 5), { WACHIMAN_ADAPTIVE_SQUAD: "0" });
    expect(requestPromptText(patrol.provider.requests[0])).not.toContain(exception);
  });
});
