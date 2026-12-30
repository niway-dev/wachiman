import { describe, expect, onTestFinished, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { UsageError } from "./config";
import { armFor } from "./priority";
import { EXEC_ALLOWED_BASH_PATTERNS } from "./exec/sandbox";
import { providerLine } from "./sinks/common";
import { evaluate, type LoopFinding } from "./loop/stop-rule";
import {
  WEB_FETCH_PARAGRAPH,
  reviewChange,
  reviewOptionsOf,
  type CoreDeps,
  type ReviewInput,
  type ReviewOptions,
  type ReviewOutput,
  type Thread,
} from "./engine";
import type { FindingSource } from "./finding-sources";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { validate } from "../test/support/json-schema";
import { explicitConfig } from "./test-config";

// docs/features/review-core.md: the review core runs from a ReviewInput alone. No `gh` exists in these
// tests: the deps are a proxy that throws on any name the core is not given.

/** Plays back one scripted answer per call and records what the core asked for. */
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
  leaksSecret(texts: string[]) {
    return texts.some((t) => t.includes("SECRET"));
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error("the fake provider has no answer left");
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

const out = (over: Partial<ReviewOutput>): ReviewOutput => ({
  files_reviewed: [],
  files_skipped: [],
  findings: [],
  thread_replies: [],
  summary: "",
  ...over,
});

const ROOT = join(import.meta.dir, "..");
const resultSchema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

/** The branch fixture, with a head directory holding the files its patches describe. */
function branchInput(over: Partial<ReviewInput> = {}): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "core-head-"));
  mkdirSync(join(headDir, "src"));
  mkdirSync(join(headDir, "assets"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\nexport const e = 5;\n");
  // The PNG signature and the start of its header: the NUL bytes are what make it binary to the engine.
  writeFileSync(join(headDir, "assets/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
  return { ...structuredClone(branchFixture), headDir, ...over };
}

/** CoreDeps behind a proxy: reading any name that is not one of them (`gh`, `config`, `repoDir`) throws. */
function coreDeps(provider: FakeProvider, verifier?: FakeProvider) {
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
    ...(verifier ? { verifier } : {}),
  };
  const deps = new Proxy(target, {
    get(t, prop) {
      if (!(prop in t)) throw new Error(`the core reached for deps.${String(prop)}`);
      return Reflect.get(t, prop);
    },
    has: (t, prop) => prop in t,
  });
  return { deps, warnings, logs };
}

const options = (over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  ...reviewOptionsOf(explicitConfig({ WACHIMAN_MODEL: "claude-sonnet-5-5", WACHIMAN_VERIFY: "0" }), 5),
  ...over,
});

/** The files a part's prompt lists, so a fake answer accounts for exactly them. */
const partFiles = (prompt: string) =>
  [
    ...prompt
      .split("This part holds exactly these files")[1]
      .split("\n\n")[0]
      .matchAll(/^- (\S+) \+/gm),
  ].map((m) => m[1]);

/** The files a K9 prompt says its batch holds. */
const k9Files = (prompt: string) =>
  [
    ...prompt
      .split("You look at these files, and their diff is at the end of this prompt:\n")[1]
      .split("\n\n")[0]
      .matchAll(/^- (\S+) \+/gm),
  ].map((m) => m[1]);

describe("the priority trial arm (spec decision 13 and 20)", () => {
  const prFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.pull-request.json"), "utf8"));
  const finding = {
    path: "src/a.ts",
    line: 2,
    severity: "fix" as const,
    topic: "bug" as const,
    confidence: "high" as const,
    title: "b is wrong",
    body: "It should be 3.",
  };
  const review = async (change: ReviewInput["change"], over: Partial<ReviewOptions>) => {
    const provider = new FakeProvider([
      () => ({ structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding], summary: "s" }) }),
    ]);
    const input = { ...branchInput(), change };
    return reviewChange(input, options(over), coreDeps(provider).deps);
  };
  const pr = (n: number): ReviewInput["change"] => ({ ...prFixture.change, identifier: `#${n}` });

  test("with the trial off, a pull request review records no arm and every finding has its priority", async () => {
    const result = await review(pr(7), {});
    expect(result.arm).toBeUndefined();
    expect("arm" in result).toBe(false);
    expect(result.findings[0]).toMatchObject({ priority: "should", rank: 70, tier: "Important" });
  });

  test("with the trial on, a pull request review records the arm armFor gives, and priority is computed in both arms", async () => {
    const seen = new Set<string>();
    for (let n = 1; n <= 12; n++) {
      const result = await review(pr(n), { priorityTrial: true });
      expect(result.arm).toBe(armFor("o/r", n));
      expect(result.findings[0]).toMatchObject({ priority: "should", rank: 70 });
      expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
      seen.add(result.arm as string);
    }
    expect([...seen].sort()).toEqual(["priority", "word"]);
  });

  test("a local review never records an arm, trial or not", async () => {
    const result = await review(branchInput().change, { priorityTrial: true });
    expect(result.arm).toBeUndefined();
  });

  test("a pull request without a number has no arm to hash", async () => {
    const { identifier: _dropped, ...noNumber } = pr(7) as { identifier?: string };
    expect((await review(noNumber as ReviewInput["change"], { priorityTrial: true })).arm).toBeUndefined();
  });
});

describe("the priority changes nothing the review decides (AC15)", () => {
  const prFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.pull-request.json"), "utf8"));
  // Illustrative findings that land on every priority, including a blocker the confidence caps.
  const findings = [
    {
      path: "src/a.ts",
      line: 1,
      severity: "blocker" as const,
      topic: "bug" as const,
      confidence: "high" as const,
      title: "one",
      body: "b",
    },
    {
      path: "src/a.ts",
      line: 2,
      severity: "blocker" as const,
      topic: "security" as const,
      confidence: "low" as const,
      title: "two",
      body: "b",
    },
    {
      path: "src/a.ts",
      line: 3,
      severity: "fix" as const,
      topic: "bug" as const,
      confidence: "medium" as const,
      title: "three",
      body: "b",
    },
    {
      path: "src/b.ts",
      line: 1,
      severity: "consider" as const,
      topic: "tests" as const,
      confidence: "low" as const,
      title: "four",
      body: "b",
    },
    { path: "src/b.ts", line: 2, severity: "info" as const, topic: "docs" as const, title: "five", body: "b" },
  ];
  const run = async (identifier: string, over: Partial<ReviewOptions>) => {
    const provider = new FakeProvider([
      () => ({ structuredOutput: out({ files_reviewed: ["src/a.ts", "src/b.ts"], findings, summary: "s" }) }),
    ]);
    const input = { ...branchInput(), change: { ...prFixture.change, identifier } };
    const result = await reviewChange(input, options(over), coreDeps(provider).deps);
    return {
      result,
      requests: provider.requests.map((r) => ({
        prompt: requestPromptText(r).replace(/wachiman-review-\w+/g, "wachiman-review-TMP"),
        allowedTools: r.allowedTools,
        maxBudgetUsd: r.maxBudgetUsd,
        maxTurns: r.maxTurns,
        outputSchema: r.outputSchema,
      })),
    };
  };
  const withoutPriority = (r: Awaited<ReturnType<typeof run>>["result"]) => r.findings.map(({ priority: _p, rank: _r, ...rest }) => rest);
  const decisionOf = (r: Awaited<ReturnType<typeof run>>["result"]) => {
    const loop: LoopFinding[] = r.findings.map((f) => ({
      id: `${f.path}:${f.line}`,
      path: f.path,
      line: f.line,
      severity: f.severity,
      topic: f.topic,
      title: f.title,
      status: "new",
      refuted: false,
    }));
    return evaluate(loop);
  };

  test("the trial arms and the trial off make the same provider calls, find the same findings and reach the same stop-rule decision", async () => {
    const off = await run("#1", {});
    // 1 and 2 land in different arms (see armFor); the loop below asserts both are present.
    const arms = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => run(`#${n}`, { priorityTrial: true })));
    expect(new Set(arms.map((a) => a.result.arm))).toEqual(new Set(["word", "priority"]));
    for (const other of arms) {
      expect(other.requests).toEqual(off.requests);
      expect(other.result.findings.length).toBe(off.result.findings.length);
      expect(withoutPriority(other.result)).toEqual(withoutPriority(off.result));
      expect(other.result.findings.map((f) => [f.priority, f.rank])).toEqual(off.result.findings.map((f) => [f.priority, f.rank]));
      expect(decisionOf(other.result)).toEqual(decisionOf(off.result));
    }
    expect(off.requests.length).toBe(1);
    expect(decisionOf(off.result).converged).toBe(false);
  });

  test("the words follow the floors: a low-confidence blocker is capped at could, info is fyi", async () => {
    const { result } = await run("#1", {});
    expect(result.findings.map((f) => f.priority)).toEqual(["must", "could", "should", "could", "fyi"]);
  });

  test("the stop rule never reads a priority, a rank or an arm", () => {
    const source = readFileSync(join(ROOT, "src/loop/stop-rule.ts"), "utf8");
    expect(source).not.toMatch(/priority|rank|\barm\b/i);
  });
});

describe("a pure rename, a real binary and an unreadable file without a patch", () => {
  const ROUTE = "src/routes/[...key].ts";
  const OLD_ROUTE = "src/routes/[key].ts";

  /** The branch input with the routes renamed (R100), a binary beside it and a removed file too large for a patch. */
  function renameInput() {
    const input = branchInput();
    mkdirSync(join(input.headDir, "src/routes"), { recursive: true });
    writeFileSync(join(input.headDir, ROUTE), "export const key = 1;\n");
    input.files = [
      { filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+const a = 1;\n+const b = 2;" },
      { filename: ROUTE, additions: 0, deletions: 0, previous_filename: OLD_ROUTE },
      { filename: "assets/icon.png", additions: 0, deletions: 0 },
      { filename: "db/gone.sql", additions: 0, deletions: 40 },
    ];
    return input;
  }

  test("reads the rename as a rename and is complete when the model reviews it", async () => {
    const provider = new FakeProvider([
      (request) => {
        const listed = partFiles(requestPromptText(request));
        expect(listed).toContain(ROUTE);
        expect(requestPromptText(request)).toContain(`- ${ROUTE} +0 −0 (renamed from ${OLD_ROUTE})`);
        expect(requestPromptText(request)).toContain(`(renamed from ${OLD_ROUTE}; no line changed.`);
        expect(requestPromptText(request)).not.toContain("no diff from GitHub");
        return {
          structuredOutput: out({
            files_reviewed: [...listed.filter((f) => f !== "db/gone.sql")],
            files_skipped: [{ path: "db/gone.sql", reason: "no_diff_and_unreadable" }],
          }),
        };
      },
    ]);
    const { deps } = coreDeps(provider);
    const result = await reviewChange(renameInput(), options(), deps);
    // The binary is the engine's to set aside; the rename was reviewed; only the unreadable file is left.
    expect(result.coverage.unreviewable).toEqual([{ path: "assets/icon.png", reason: "binary" }]);
    expect(result.coverage.reviewed).toEqual(["src/a.ts", ROUTE]);
    expect(result.coverage.skipped.map((f) => f.path)).toEqual(["db/gone.sql"]);
    expect(result.coverage.partial).toBe(true);
  });

  test("a rename the model skips as binary is asked for again, and a read that works completes the review", async () => {
    const provider = new FakeProvider([
      (request) => ({
        structuredOutput: out({
          files_reviewed: partFiles(requestPromptText(request)).filter((f) => f === "src/a.ts"),
          files_skipped: [{ path: ROUTE, reason: "binary" }],
        }),
      }),
      (request) => {
        expect(partFiles(requestPromptText(request))).toEqual([ROUTE]);
        return { structuredOutput: out({ files_reviewed: [ROUTE] }) };
      },
    ]);
    const input = renameInput();
    input.files = input.files.filter((f) => f.filename !== "db/gone.sql");
    const { deps } = coreDeps(provider);
    const result = await reviewChange(input, options(), deps);
    expect(provider.requests).toHaveLength(2);
    expect(result.coverage.partial).toBe(false);
    expect(result.coverage.reviewed).toEqual(["src/a.ts", ROUTE]);
  });

  test("a rename the model skips as binary twice stays not reviewed, with no reason the file does not have", async () => {
    const skipAsBinary = (request: ProviderRequest) => ({
      structuredOutput: out({
        files_reviewed: partFiles(requestPromptText(request)).filter((f) => f !== ROUTE),
        files_skipped: [{ path: ROUTE, reason: "binary" }],
      }),
    });
    const provider = new FakeProvider([skipAsBinary, skipAsBinary]);
    const input = renameInput();
    input.files = input.files.filter((f) => f.filename !== "db/gone.sql");
    const { deps } = coreDeps(provider);
    const result = await reviewChange(input, options(), deps);
    expect(provider.requests).toHaveLength(2);
    expect(result.coverage.partial).toBe(true);
    expect(result.coverage.reviewed).toEqual(["src/a.ts"]);
    expect(result.coverage.skipped).toEqual([]);
    expect(result.coverage.unreviewable).toEqual([{ path: "assets/icon.png", reason: "binary" }]);
  });
});

describe("reviewChange from a ReviewInput", () => {
  test("reviews a branch input end to end and never touches gh", async () => {
    const provider = new FakeProvider([
      () => ({
        costUsd: 0.2,
        turns: 4,
        structuredOutput: out({
          files_reviewed: ["src/a.ts"],
          findings: [
            { path: "src/a.ts", line: 2, severity: "fix", topic: "bug", confidence: "high", title: "b is wrong", body: "It should be 3." },
            { path: "src/a.ts", line: 0, severity: "consider", topic: "tests", confidence: "medium", title: "No test", body: "Add one." },
          ],
          summary: "One bug.",
        }),
      }),
    ]);
    const { deps } = coreDeps(provider);
    expect("gh" in deps).toBe(false);
    expect(() => (deps as unknown as { gh: unknown }).gh).toThrow("the core reached for deps.gh");
    const input = branchInput();
    const result = await reviewChange(input, options(), deps);

    expect(result.format).toBe("wachiman.review-result/2");
    expect(result.coverage).toEqual({
      // The engine, not the model, sets the binary icon aside: it is not expected, so the review is complete.
      expected: ["src/a.ts"],
      reviewed: ["src/a.ts"],
      skipped: [],
      excluded: 0,
      unreviewable: [{ path: "assets/icon.png", reason: "binary" }],
      partial: false,
    });
    expect(result.findings.map((f) => [f.line, f.anchor])).toEqual([
      [2, "diff"],
      [0, "outside"],
    ]);
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0].status).toBe("reviewed");
    expect(result.execution).toMatchObject({ calls: 1, callsWithOutput: 1, turns: 4, costUsdEstimate: 0.2, stop: "complete" });
    expect(result.execution.rejection).toBeUndefined();
    expect(result.provider).toEqual({
      label: "Fake Model 1 via Fake CLI 0.1",
      model: options().model,
      effort: "high",
      profile: "ci",
      mode: "patrol",
    });
    expect(result.engine.version).toBe("unknown");
    expect(result.threadReplies).toEqual([]);
    expect(result.summary).toBe("One bug.");
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].prompt).toStartWith(
      "You are reviewing branch `feat/x` of repo against main (merge-base 1234567), checked out at its head commit",
    );
    expect(provider.requests[0].cwd).toBe(input.headDir);
  });

  test("the result survives JSON and validates against the result schema", async () => {
    const provider = new FakeProvider([
      () => ({
        costUsd: 0.1,
        structuredOutput: out({
          files_reviewed: ["src/a.ts"],
          findings: [{ path: "src/a.ts", line: 3, severity: "info", topic: "docs", title: "Note", body: "Fine." }],
          summary: "ok",
        }),
      }),
    ]);
    const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
    const written = JSON.parse(JSON.stringify(result));
    expect(written).toEqual(result);
    expect(validate(resultSchema, written)).toEqual([]);
  });

  test("a stop with no output: budget, turns, timeout, error", async () => {
    const stopOf = async (answer: Partial<ProviderResult>) => {
      const provider = new FakeProvider([() => answer, () => answer]);
      const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
      expect(result.execution.callsWithOutput).toBe(0);
      expect(result.findings).toEqual([]);
      expect(result.execution.calls).toBe(provider.requests.length);
      return result.execution;
    };
    expect((await stopOf({ terminalReason: "budget" })).stop).toBe("budget");
    expect((await stopOf({ terminalReason: "turns" })).stop).toBe("turns");
    expect((await stopOf({ terminalReason: "timeout" })).stop).toBe("timeout");
    const failed = await stopOf({ isError: true, terminalReason: "error", errorText: "boom" });
    expect(failed.stop).toBe("error");
    expect(failed.rejection).toEqual({ kind: "other", text: "boom" });
    const billing = await stopOf({ isError: true, terminalReason: "error", providerError: "billing", errorText: "credit balance too low" });
    expect(billing.stop).toBe("quota");
    expect(billing.rejection).toEqual({ kind: "billing", text: "credit balance too low" });
    expect(billing.calls).toBe(1);
    const auth = await stopOf({ isError: true, terminalReason: "error", providerError: "auth", errorText: "invalid x-api-key" });
    expect(auth.stop).toBe("error");
    expect(auth.rejection?.kind).toBe("auth");
  });

  test.each([
    ["findings", undefined],
    ["files_reviewed", undefined],
    ["files_skipped", undefined],
    ["files_reviewed", "a.ts"],
    ["files_skipped", null],
  ] as const)("a batch with %s set to %j stays unreviewed while another batch keeps its finding", async (field, invalid) => {
    const input = branchInput({
      files: [
        { filename: "src/a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+const a = 1;" },
        { filename: "src/b.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+export const d = 4;" },
      ],
    });
    const answer = (request: ProviderRequest) => {
      const [path] = partFiles(requestPromptText(request));
      const output = out({
        files_reviewed: [path],
        findings: [{ path, line: 1, severity: "fix", topic: "bug", title: "Bug", body: "Details" }],
      });
      return { costUsd: 0.1, structuredOutput: path === "src/a.ts" ? { ...output, [field]: invalid } : output };
    };
    const provider = new FakeProvider([answer, answer, answer]);
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input, options({ batchLines: 1 }), deps);
    expect(result.coverage.partial).toBe(true);
    expect(result.coverage.reviewed).toEqual(["src/b.ts"]);
    expect(result.coverage.expected).toContain("src/a.ts");
    expect(result.batches.map((b) => b.status)).toContain("1 file(s) left after a retry");
    expect(result.findings.map((f) => f.path)).toEqual(["src/b.ts"]);
    expect(result.execution.callsWithOutput).toBe(1);
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.3);
    expect(logs.some((line) => line.includes(`${field} array`))).toBe(true);
  });

  test("budget spent after the first batch: the rest is not reached and partial is true", async () => {
    const input = branchInput({
      files: [
        { filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;" },
        { filename: "src/b.ts", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+export const d = 4;\n+export const e = 5;" },
      ],
    });
    const provider = new FakeProvider([
      (request) => ({ costUsd: 0.09, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(request)), summary: "ok" }) }),
    ]);
    const result = await reviewChange(input, options({ batchLines: 1, totalBudgetUsd: 0.25 }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    const first = partFiles(requestPromptText(provider.requests[0]));
    const second = ["src/a.ts", "src/b.ts"].filter((f) => !first.includes(f));
    expect(second).toHaveLength(1);
    expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "not run: budget spent"]);
    expect(result.coverage.skipped).toEqual([{ path: second[0], reason: "not reached: the pull request's budget was spent" }]);
    expect(result.coverage.partial).toBe(true);
    expect(result.execution.stop).toBe("complete");
  });

  test("a batch does not start with less room than 60% of a mean batch ($0.06 left: no call, files not reached)", async () => {
    const input = branchInput({
      files: [
        { filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;" },
        { filename: "src/b.ts", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+export const d = 4;\n+export const e = 5;" },
      ],
    });
    const provider = new FakeProvider([
      (request) => ({ costUsd: 0.14, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(request)), summary: "ok" }) }),
    ]);
    const result = await reviewChange(input, options({ batchLines: 1, totalBudgetUsd: 0.2 }), coreDeps(provider).deps);
    // $0.06 is above the $0.05 minimum but below the floor for the default model, so no second call.
    expect(provider.requests).toHaveLength(1);
    const first = partFiles(requestPromptText(provider.requests[0]));
    const second = ["src/a.ts", "src/b.ts"].filter((f) => !first.includes(f));
    expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "not run: budget spent"]);
    expect(result.coverage.skipped).toEqual([{ path: second[0], reason: "not reached: the pull request's budget was spent" }]);
  });

  test("a call cut on a budget that was the run's remaining room is not retried; one cut at the per-call cap is", async () => {
    const input = branchInput({
      files: [{ filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;" }],
    });
    const cut = () => ({ costUsd: 0.1, terminalReason: "budget" as const, isError: true });
    const room = new FakeProvider([cut, cut]);
    // Room $0.30 is below the $1 per-call cap: the retry would meet the same limit with less room.
    const limited = await reviewChange(input, options({ totalBudgetUsd: 0.3, batchBudgetUsd: 1 }), coreDeps(room).deps);
    expect(room.requests).toHaveLength(1);
    expect(limited.coverage.skipped).toEqual([{ path: "src/a.ts", reason: "not reached: the call ran out of its budget" }]);
    // The same cut at the full cap, with room left: retried as before.
    const capped = new FakeProvider([cut, cut]);
    await reviewChange(input, options({ totalBudgetUsd: 5, batchBudgetUsd: 0.3 }), coreDeps(capped).deps);
    expect(capped.requests).toHaveLength(2);
  });

  test("a retried batch splits its spend into the first call and the retry, and the two add up to the batch total", async () => {
    const input = branchInput({
      files: [{ filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;" }],
    });
    const provider = new FakeProvider([
      () => ({ costUsd: 0.3, turns: 4, terminalReason: "turns", isError: true }),
      (request) => ({
        costUsd: 0.1,
        turns: 2,
        structuredOutput: out({ files_reviewed: partFiles(requestPromptText(request)), summary: "ok" }),
      }),
    ]);
    const result = await reviewChange(input, options(), coreDeps(provider).deps);
    const [batch] = result.batches;
    expect(batch?.status).toBe("reviewed after a retry");
    expect(batch?.initialCostUsd).toBeCloseTo(0.3, 9);
    expect(batch?.retryCostUsd).toBeCloseTo(0.1, 9);
    expect(batch?.retryTurns).toBe(2);
    expect((batch?.initialCostUsd ?? 0) + (batch?.retryCostUsd ?? 0)).toBeCloseTo(batch?.costUsd ?? -1, 9);
    expect(batch?.turns).toBe(6);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("a batch with no retry leaves the split fields unset", async () => {
    const provider = new FakeProvider([
      (request) => ({ costUsd: 0.2, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(request)), summary: "ok" }) }),
    ]);
    const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
    const [batch] = result.batches;
    expect(batch?.status).toBe("reviewed");
    expect(batch).not.toHaveProperty("initialCostUsd");
    expect(batch).not.toHaveProperty("retryCostUsd");
    expect(batch).not.toHaveProperty("retryTurns");
  });

  test("a run whose room is below the start floor makes no call and stops on its budget", async () => {
    const provider = new FakeProvider([]);
    const result = await reviewChange(branchInput(), options({ totalBudgetUsd: 0.1 }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(0);
    expect(result.execution.stop).toBe("budget");
  });

  test("an unknown format is a usage error before any call", async () => {
    const provider = new FakeProvider([]);
    const input = { ...branchInput(), format: "wachiman.review-input/3" } as unknown as ReviewInput;
    await expect(reviewChange(input, options(), coreDeps(provider).deps)).rejects.toThrow(UsageError);
    expect(provider.requests).toEqual([]);
  });

  test("a scope that matches nothing reviews nothing and calls nothing", async () => {
    const provider = new FakeProvider([]);
    const result = await reviewChange(branchInput({ scope: ["nope/"] }), options(), coreDeps(provider).deps);
    expect(result.coverage.expected).toEqual([]);
    // Out-of-scope files are not counted as excluded: only the exclude globs' drops are.
    expect(result.coverage.excluded).toBe(0);
    expect(result.execution).toMatchObject({ calls: 0, callsWithOutput: 0, stop: "complete" });
    expect(provider.requests).toEqual([]);
  });

  test("conversation ids the model did not get are dropped from threadReplies", async () => {
    const thread: Thread = { comment_id: 11, path: "src/a.ts", line: 2, finding: "b is wrong", replies: [] };
    const provider = new FakeProvider([
      () => ({
        structuredOutput: out({
          files_reviewed: ["src/a.ts"],
          thread_replies: [
            { comment_id: 11, status: "addressed", reply: "Fixed at src/a.ts:2." },
            { comment_id: 99, status: "still_open", reply: "Made up." },
          ],
          summary: "ok",
        }),
      }),
    ]);
    const result = await reviewChange(branchInput({ conversation: [thread] }), options(), coreDeps(provider).deps);
    expect(result.threadReplies).toEqual([{ comment_id: 11, status: "addressed", reply: "Fixed at src/a.ts:2." }]);
    expect(provider.requests[0].prompt).toContain("threads.json");
  });
});

// The one behaviour change of the extraction: each batch's run directory (pr.json, threads.json,
// evidence.json) holds the reviewed change's text and is removed after its call, on every path.
describe("the run directory", () => {
  const twoFiles = (): Partial<ReviewInput> => ({
    files: [{ filename: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;" }],
  });

  test("the run directory is removed after the call, on success", async () => {
    const during: boolean[] = [];
    const provider = new FakeProvider([
      (request) => {
        const dir = request.addDirs[0];
        during.push(["pr.json", "threads.json", "evidence.json"].every((f) => existsSync(join(dir, f))));
        return { structuredOutput: out({ files_reviewed: ["src/a.ts"], summary: "ok" }) };
      },
    ]);
    const result = await reviewChange(branchInput(twoFiles()), options(), coreDeps(provider).deps);
    expect(result.execution.stop).toBe("complete");
    expect(during).toEqual([true]);
    expect(existsSync(provider.requests[0].addDirs[0])).toBe(false);
  });

  test("the run directory is removed when the provider throws", async () => {
    const during: boolean[] = [];
    const dies = (request: ProviderRequest): Partial<ProviderResult> => {
      during.push(existsSync(request.addDirs[0]));
      throw new Error("the CLI died");
    };
    // The first call and its one retry both throw.
    const provider = new FakeProvider([dies, dies]);
    const result = await reviewChange(branchInput(twoFiles()), options(), coreDeps(provider).deps);
    expect(result.execution).toMatchObject({ calls: 2, callsWithOutput: 0, stop: "error" });
    expect(during).toEqual([true, true]);
    expect(provider.requests).toHaveLength(2);
    for (const request of provider.requests) expect(existsSync(request.addDirs[0])).toBe(false);
  });
});

describe("review modes", () => {
  const finding = (title: string, line = 2) => ({
    path: "src/a.ts",
    line,
    severity: "fix" as const,
    topic: "bug" as const,
    confidence: "high" as const,
    title,
    body: "It breaks.",
  });
  const isK9 = (request: ProviderRequest) => requestPromptText(request).includes("## Your only task:");
  /** One answer per call, chosen by what the call is, so the order the calls start in does not matter. */
  const byKind = (
    review: (r: ProviderRequest) => Partial<ProviderResult>,
    k9: (r: ProviderRequest) => Partial<ProviderResult>,
    calls: number,
  ) => new FakeProvider(Array.from({ length: calls }, () => (r: ProviderRequest) => (isK9(r) ? k9(r) : review(r))));
  const reviewAnswer = () => ({
    costUsd: 0.2,
    structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("review found this", 1)], summary: "ok" }),
  });
  const k9 = () => options({ lenses: "all" });

  test("off state: no mode set makes exactly one model call per batch and builds no K9 prompt", async () => {
    const provider = byKind(reviewAnswer, () => ({}), 4);
    const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests.some(isK9)).toBe(false);
    expect(result.provider.mode).toBe("patrol");
    expect(result.provider.k9Units).toBeUndefined();
    expect(result.execution.calls).toBe(1);
  });

  test("the K9 units make four calls per batch, and the K9 findings join the output without a label", async () => {
    const provider = byKind(
      reviewAnswer,
      (r) => ({
        costUsd: 0.1,
        structuredOutput: out({
          files_reviewed: ["src/a.ts"],
          findings: [
            finding(
              `k9 ${requestPromptText(r).includes("between two steps") ? "between" : "other"} found this`,
              requestPromptText(r).includes("between two steps") ? 3 : 2,
            ),
          ],
        }),
      }),
      4,
    );
    const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests.filter(isK9)).toHaveLength(3);
    expect(result.provider).toMatchObject({ mode: "patrol", k9Units: ["between", "outside", "twice"] });
    const titles = result.findings.map((f) => f.title);
    expect(titles).toContain("review found this");
    expect(titles).toContain("k9 between found this");
    expect(titles.some((t) => /\[(lens|K9)/i.test(t))).toBe(false);
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.5, 5);
    expect(result.execution.calls).toBe(4);
  });

  test("a K9 batch reserves room for all four calls, so their caps never add up past the run's budget", async () => {
    const roomy = byKind(reviewAnswer, () => ({ costUsd: 0.1 }), 4);
    await reviewChange(branchInput(), options({ lenses: "all", totalBudgetUsd: 5, batchBudgetUsd: 0.75 }), coreDeps(roomy).deps);
    // Room for every call: each one, review or K9 unit, is capped by batch_budget_usd.
    expect(roomy.requests.map((r) => r.maxBudgetUsd)).toEqual([0.75, 0.75, 0.75, 0.75]);

    const tight = byKind(reviewAnswer, () => ({ costUsd: 0.1 }), 4);
    await reviewChange(branchInput(), options({ lenses: "all", totalBudgetUsd: 2, batchBudgetUsd: 0.75 }), coreDeps(tight).deps);
    const caps = tight.requests.map((r) => r.maxBudgetUsd);
    expect(caps).toHaveLength(4);
    expect(new Set(caps).size).toBe(1);
    expect(caps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2);
    expect(caps[0]).toBeLessThan(0.75);
  });

  test("a K9 unit that fails, returns no output or hits its cap is dropped, and its cost still counts", async () => {
    let n = 0;
    const provider = byKind(
      reviewAnswer,
      () => {
        n += 1;
        if (n === 1) throw new Error("the K9 call crashed");
        if (n === 2) return { costUsd: 0.05, structuredOutput: undefined };
        return { costUsd: 0.1, terminalReason: "budget", isError: true, structuredOutput: out({ findings: [finding("cut off")] }) };
      },
      4,
    );
    const { deps, warnings: seen } = coreDeps(provider);
    const result = await reviewChange(branchInput(), k9(), deps);
    expect(result.findings.map((f) => f.title)).toEqual(["review found this"]);
    expect(result.batches[0].status).toBe("reviewed");
    expect(seen.filter((w) => w.includes("K9 unit"))).toHaveLength(3);
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.2 + 0.75 + 0.05 + 0.1, 5);
  });

  test("a dropped K9 call is counted in the result and named in the footer; a clean run names none", async () => {
    let first = true;
    const dropOne = byKind(
      reviewAnswer,
      (r) => {
        if (first && requestPromptText(r).includes("between two steps")) {
          first = false;
          throw new Error("the K9 call crashed");
        }
        return { costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [] }) };
      },
      4,
    );
    const dropped = await reviewChange(branchInput(), k9(), coreDeps(dropOne).deps);
    expect(dropped.provider.k9Units).toEqual(["between", "outside", "twice"]);
    expect(dropped.provider.k9Dropped).toBe(1);
    expect(providerLine(dropped)).toContain("Mode: patrol + 3 K9 units, 1 K9 call dropped");

    const clean = byKind(reviewAnswer, () => ({ costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [] }) }), 4);
    const whole = await reviewChange(branchInput(), k9(), coreDeps(clean).deps);
    expect(whole.provider.k9Dropped).toBeUndefined();
    expect(providerLine(whole)).toContain("Mode: patrol + 3 K9 units ");
  });

  /** A change of exactly these files (their size in changed lines is `lines`), with each one on disk at the head. */
  const inputOf = (paths: string[], over: Partial<ReviewInput> = {}, lines = 2) => {
    const input = branchInput(over);
    for (const path of paths) {
      mkdirSync(dirname(join(input.headDir, path)), { recursive: true });
      writeFileSync(join(input.headDir, path), "one\ntwo\nthree\n");
    }
    input.files = paths.map((filename) => ({ filename, additions: lines, deletions: 0, patch: "@@ -1,1 +1,3 @@\n one\n+two\n+three" }));
    return input;
  };
  /** Answers a review call for exactly the files its prompt lists. */
  const reviewsItsFiles = (r: ProviderRequest) => ({
    costUsd: 0.2,
    structuredOutput: out({ files_reviewed: partFiles(requestPromptText(r)), summary: "ok" }),
  });

  describe("a batch without code", () => {
    test("a K9 review of only docs and tests makes one call and builds no K9 prompt", async () => {
      const provider = byKind(reviewsItsFiles, () => ({}), 4);
      const result = await reviewChange(inputOf(["docs/guide.md", "src/a.test.ts"]), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests.some(isK9)).toBe(false);
      expect(result.execution.calls).toBe(1);
      expect(result.coverage.partial).toBe(false);
      // No K9 unit ran, so the footer names no mode, as in patrol.
      expect(result.provider.k9Units).toBeUndefined();
      expect(providerLine(result)).not.toContain("Mode:");
    });

    test("a code batch and a docs batch make 4 + 1 calls, and the docs batch reserves one call, not four", async () => {
      const provider = byKind(reviewsItsFiles, () => ({ costUsd: 0.1 }), 8);
      // Room for exactly 5 full caps: 4 for the code batch, 1 for the docs batch.
      const result = await reviewChange(
        inputOf(["src/a.ts", "docs/guide.md"], {}, 600),
        options({ lenses: "all", totalBudgetUsd: 3.75, batchBudgetUsd: 0.75, batchLines: 1000 }),
        coreDeps(provider).deps,
      );
      expect(result.batches).toHaveLength(2);
      expect(provider.requests).toHaveLength(5);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      for (const r of provider.requests.filter(isK9)) expect(r.prompt).toContain("src/a.ts");
      expect(provider.requests.map((r) => r.maxBudgetUsd)).toEqual([0.75, 0.75, 0.75, 0.75, 0.75]);
      expect(result.provider.k9Units).toEqual(["between", "outside", "twice"]);
    });
  });

  test("a batch whose room funds the review call but not its K9 units runs the review call alone", async () => {
    const provider = byKind(reviewsItsFiles, () => ({ costUsd: 0.1, structuredOutput: out({}) }), 8);
    const totalBudgetUsd = 1;
    const batchBudgetUsd = 0.75;
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(
      inputOf(["src/a.ts", "src/b.ts"], {}, 600),
      options({ lenses: "all", totalBudgetUsd, batchBudgetUsd, batchLines: 1000 }),
      deps,
    );
    expect(result.batches).toHaveLength(2);
    expect(provider.requests).toHaveLength(5);
    expect(provider.requests.filter(isK9)).toHaveLength(3);
    const second = provider.requests.filter((r) => !isK9(r))[1];
    expect(second.prompt).toContain("src/");
    // Every file got its review, and the batch that skipped its units is not a partial review.
    expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "reviewed"]);
    expect(result.coverage.partial).toBe(false);
    expect(logs).toContain("batch 2/2: room for the review call only; its K9 units are skipped.");
    expect(logs.filter((l) => l.includes("K9 units are skipped"))).toHaveLength(1);
    // The skipped units were never run, so none was paid for and lost.
    expect(result.provider.k9Dropped).toBeUndefined();
    expect(result.execution.calls).toBe(5);
  });

  describe("a failing review call keeps the K9 findings", () => {
    const topics = { between: "security", outside: "perf", twice: "cleanup" } as const;
    const unitOf = (r: ProviderRequest) =>
      requestPromptText(r).includes("between two steps")
        ? "between"
        : requestPromptText(r).includes("The outside answer")
          ? "outside"
          : "twice";
    const k9Answer = (r: ProviderRequest) => ({
      costUsd: 0.1,
      structuredOutput: out({
        // A K9 unit lists files it read; that never counts as the batch reviewed.
        files_reviewed: ["src/a.ts"],
        findings: [{ ...finding(`k9 ${unitOf(r)} found this`, 3), topic: topics[unitOf(r)] }],
      }),
    });
    const k9Titles = (titles: string[]) => titles.filter((t) => t.startsWith("k9 ")).sort();
    const allThree = ["k9 between found this", "k9 outside found this", "k9 twice found this"];

    test.each([
      [
        "throws",
        () => {
          throw new Error("the review call crashed");
        },
      ],
      ["returns no output", () => ({ costUsd: 0.05, structuredOutput: undefined })],
    ] as const)("when the review call %s, the K9 findings are posted and the files stay unreviewed", async (_name, failing) => {
      // The retry of the review call fails the same way: only the K9 units ever gave an answer.
      const provider = byKind(failing, k9Answer, 6);
      const { deps, warnings } = coreDeps(provider);
      const result = await reviewChange(branchInput(), k9(), deps);
      // 3 K9 units and the review call, then the gap retry: one call and no K9 unit.
      expect(provider.requests).toHaveLength(5);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      expect(provider.requests.filter((r) => isK9(r) && requestPromptText(r).includes("src/a.ts"))).toHaveLength(3);
      expect(k9Titles(result.findings.map((f) => f.title))).toEqual(allThree);
      expect(result.coverage.reviewed).toEqual([]);
      expect(result.coverage.partial).toBe(true);
      expect(result.execution.stop).toBe("complete");
      // The K9 calls that answered are not dropped.
      expect(result.provider.k9Dropped).toBeUndefined();
      expect(warnings.some((w) => w.includes("K9 unit"))).toBe(false);
    });

    test("the log says the review call failed and the K9 findings were kept", async () => {
      const provider = byKind(() => ({ structuredOutput: undefined }), k9Answer, 6);
      const logs: string[] = [];
      const { deps } = coreDeps(provider);
      const logging = new Proxy(deps, { get: (t, prop) => (prop === "log" ? (l: string) => void logs.push(l) : Reflect.get(t, prop)) });
      await reviewChange(branchInput(), k9(), logging);
      expect(logs.some((l) => /review call failed or gave no output; 3 K9 finding\(s\) kept/.test(l))).toBe(true);
    });

    test("when the gap retry succeeds, its findings and the kept K9 findings both appear, and no K9 call repeats", async () => {
      let reviews = 0;
      const provider = byKind(
        (r) => {
          if (++reviews === 1) throw new Error("the review call crashed");
          return {
            costUsd: 0.2,
            structuredOutput: out({ files_reviewed: partFiles(requestPromptText(r)), findings: [finding("retry found this", 1)] }),
          };
        },
        k9Answer,
        6,
      );
      const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(5);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      const titles = result.findings.map((f) => f.title);
      expect(titles).toContain("retry found this");
      expect(k9Titles(titles)).toEqual(allThree);
      expect(result.coverage.reviewed).toEqual(["src/a.ts"]);
      expect(result.coverage.partial).toBe(false);
      expect(result.batches[0].status).toBe("reviewed after a retry");
    });
  });

  describe("K9 findings on files outside the batch", () => {
    const at = (path: string, line: number, title: string) => ({ ...finding(title, line), path });
    const outsideOnly = (findings: ReturnType<typeof at>[]) => (r: ProviderRequest) =>
      requestPromptText(r).includes("The outside answer")
        ? { costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"], findings }) }
        : { costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"] }) };
    const withSibling = () => {
      const input = branchInput();
      writeFileSync(join(input.headDir, "src/sibling.ts"), Array.from({ length: 10 }, (_, i) => `const s${i} = ${i};`).join("\n") + "\n");
      return input;
    };

    test("a finding on an untouched file that exists at the head is kept, outside the diff, with the unit as its source", async () => {
      const provider = byKind(reviewAnswer, outsideOnly([at("src/sibling.ts", 4, "sibling forgets the new case")]), 4);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(withSibling(), k9(), deps);
      const kept = result.findings.find((f) => f.title === "sibling forgets the new case");
      expect(kept).toMatchObject({ path: "src/sibling.ts", line: 4, anchor: "outside" });
      expect(kept?.sources?.map((s) => s.call)).toEqual(["k9:outside"]);
      expect(logs.some((l) => l.includes("dropped"))).toBe(false);
    });

    test("a finding on a file of another batch of the same change is dropped, and the log says so", async () => {
      const provider = byKind(
        reviewsItsFiles,
        (r) => {
          const other = k9Files(requestPromptText(r)).includes("src/a.ts") ? "src/b.ts" : "src/a.ts";
          return { costUsd: 0.1, structuredOutput: out({ findings: [at(other, 2, `k9 on ${other} from the other batch`)] }) };
        },
        8,
      );
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(inputOf(["src/a.ts", "src/b.ts"], {}, 600), options({ lenses: "all", batchLines: 1000 }), deps);
      expect(result.batches).toHaveLength(2);
      expect(provider.requests.filter(isK9)).toHaveLength(6);
      expect(result.findings.filter((f) => f.title.includes("from the other batch"))).toEqual([]);
      const drops = logs.filter((l) => /k9:\w+: dropped 1 finding\(s\) on other batches' files and 0 on nonexistent path\/line\./.test(l));
      expect(drops).toHaveLength(6);
    });

    test("a finding on a path that leaves the head, a missing file or a line past the end is dropped, and the log says so", async () => {
      const input = withSibling();
      // A real file beside the head: `../` reaches it, and it must still never be read or kept.
      // Named after the head so parallel runs never share it, and removed once the test ends.
      const secret = `${basename(input.headDir)}-secret.txt`;
      const secretPath = join(dirname(input.headDir), secret);
      writeFileSync(secretPath, "one\ntwo\nthree\n");
      onTestFinished(() => rmSync(secretPath, { force: true }));
      const outside = [
        at(`../${basename(input.headDir)}/../${secret}`, 1, "traversal"),
        at(`../${secret}`, 1, "parent file"),
        at("src/missing.ts", 1, "missing file"),
        at("src/sibling.ts", 9999, "line past the end"),
        at("src/sibling.ts", 10, "last line"),
      ];
      const provider = byKind(reviewAnswer, outsideOnly(outside), 4);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(input, k9(), deps);
      const titles = result.findings.map((f) => f.title);
      for (const dropped of ["traversal", "parent file", "missing file", "line past the end"]) expect(titles).not.toContain(dropped);
      expect(titles).toContain("last line");
      expect(logs.some((l) => l.includes("k9:outside: dropped 0 finding(s) on other batches' files and 4 on nonexistent path/line."))).toBe(
        true,
      );
    });
  });

  describe("K9 findings on files the change touches but the review does not cover", () => {
    const at = (path: string, line: number, title: string) => ({ ...finding(title, line), path });
    const outsideAnswers = (findings: ReturnType<typeof at>[]) => (r: ProviderRequest) =>
      requestPromptText(r).includes("The outside answer")
        ? { costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"], findings }) }
        : { costUsd: 0.1, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(r)) }) };
    const withSibling = (input: ReviewInput) => {
      writeFileSync(join(input.headDir, "src/sibling.ts"), Array.from({ length: 10 }, (_, i) => `const s${i} = ${i};`).join("\n") + "\n");
      return input;
    };

    test("a finding on a changed file the exclusions left out is dropped and logged; an untouched file's finding is kept", async () => {
      const input = withSibling(inputOf(["src/a.ts", "dist/app.js", "gen/api.ts"]));
      const provider = byKind(
        reviewsItsFiles,
        outsideAnswers([at("dist/app.js", 2, "built file"), at("gen/api.ts", 2, "generated file"), at("src/sibling.ts", 3, "sibling")]),
        4,
      );
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(input, options({ lenses: "all", exclude: ["gen/**"] }), deps);
      expect(result.findings.map((f) => f.title)).toEqual(["sibling"]);
      expect(result.findings[0]).toMatchObject({ path: "src/sibling.ts", anchor: "outside" });
      expect(
        logs.some((l) =>
          l.includes(
            "k9:outside: dropped 0 finding(s) on other batches' files and 0 on nonexistent path/line. Also dropped 2 on files the change touches",
          ),
        ),
      ).toBe(true);
    });

    test("a finding on a changed file outside the review's scope is dropped, never taken for an untouched file", async () => {
      const input = withSibling(inputOf(["src/a.ts", "src/b.ts"], { scope: ["src/a.ts"] }));
      const provider = byKind(reviewsItsFiles, outsideAnswers([at("src/b.ts", 2, "out of scope"), at("src/sibling.ts", 3, "sibling")]), 4);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(input, k9(), deps);
      expect(result.findings.map((f) => f.title)).toEqual(["sibling"]);
      expect(
        logs.some((l) => l.includes("Also dropped 1 on files the change touches that this review excludes or leaves out of its scope.")),
      ).toBe(true);
    });

    test("a rename's old name, which the whole change touches, is not an untouched file", async () => {
      const input = withSibling(inputOf(["src/a.ts"]));
      writeFileSync(join(input.headDir, "src/old-a.ts"), "one\ntwo\nthree\n");
      const provider = byKind(reviewsItsFiles, outsideAnswers([at("src/old-a.ts", 2, "old name")]), 4);
      const result = await reviewChange(
        input,
        options({ lenses: "all", changedPaths: ["src/a.ts", "src/old-a.ts"] }),
        coreDeps(provider).deps,
      );
      expect(result.findings.map((f) => f.title)).toEqual([]);
    });

    test("path spellings of a batch's own file, another batch's file and an untouched file collapse to one repository path", async () => {
      const input = withSibling(inputOf(["src/a.ts", "src/b.ts"], {}, 600));
      const provider = byKind(
        reviewsItsFiles,
        (r) => {
          const mine = k9Files(requestPromptText(r)).includes("src/a.ts") ? "src/a.ts" : "src/b.ts";
          const other = mine === "src/a.ts" ? "src/b.ts" : "src/a.ts";
          const dot = (p: string) => `./${p}`;
          return {
            costUsd: 0.1,
            structuredOutput: out({
              files_reviewed: [mine],
              findings: [
                at(dot(mine), 2, `own ${mine}`),
                at(dot(other), 2, `alias of ${other}`),
                at(other.replace("/", "/./"), 2, `inner dot of ${other}`),
                at(other.replace("/", "\\"), 2, `backslash of ${other}`),
                at("./src/sibling.ts", 4, "sibling dot"),
                at("src\\sibling.ts", 4, "sibling backslash"),
                at("src/./sibling.ts", 4, "sibling inner dot"),
              ],
            }),
          };
        },
        8,
      );
      const { deps } = coreDeps(provider);
      const result = await reviewChange(input, options({ lenses: "all", batchLines: 1000 }), deps);
      expect(result.batches).toHaveLength(2);
      const titles = result.findings.map((f) => f.title);
      expect(titles.filter((t) => t.startsWith("alias of") || t.startsWith("inner dot") || t.startsWith("backslash"))).toEqual([]);
      expect(result.findings.filter((f) => f.path === "src/sibling.ts")).toHaveLength(1);
      expect(result.findings.filter((f) => f.title.startsWith("own "))).toHaveLength(2);
      expect(new Set(result.findings.map((f) => f.path))).toEqual(new Set(["src/a.ts", "src/b.ts", "src/sibling.ts"]));
    });

    test("a spelling that climbs out of the head is still dropped after normalising", async () => {
      const input = withSibling(inputOf(["src/a.ts"]));
      // Named after the head so parallel runs never share it, and removed once the test ends.
      const secret = `${basename(input.headDir)}-secret.txt`;
      const secretPath = join(dirname(input.headDir), secret);
      writeFileSync(secretPath, "one\ntwo\nthree\n");
      onTestFinished(() => rmSync(secretPath, { force: true }));
      const provider = byKind(
        reviewsItsFiles,
        outsideAnswers([
          at(`src/../../${secret}`, 1, "climbs"),
          at(`src\\..\\..\\${secret}`, 1, "climbs backslash"),
          at("src/../src/sibling.ts", 2, "stays"),
        ]),
        4,
      );
      const result = await reviewChange(input, k9(), coreDeps(provider).deps);
      expect(result.findings.map((f) => f.title)).toEqual(["stays"]);
      expect(result.findings[0].path).toBe("src/sibling.ts");
    });

    test("a line in an untouched file too large to count is dropped; a whole-file finding on it is kept", async () => {
      const input = withSibling(inputOf(["src/a.ts"]));
      writeFileSync(join(input.headDir, "src/big.ts"), Buffer.alloc(9 * 1024 * 1024, "x\n"));
      const provider = byKind(
        reviewsItsFiles,
        outsideAnswers([at("src/big.ts", 5, "big line"), at("src/big.ts", 0, "big file"), at("src/sibling.ts", 5, "small line")]),
        4,
      );
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(input, k9(), deps);
      expect(result.findings.map((f) => f.title).sort()).toEqual(["big file", "small line"]);
      expect(logs.some((l) => l.includes("Also dropped 1 on a line of a file too large to check."))).toBe(true);
    });
  });

  describe("K9 prompts state the scope", () => {
    const k9Prompts = (provider: FakeProvider) => provider.requests.filter(isK9).map((r) => r.prompt);
    const answer = () => ({ costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"] }) });

    test("a re-review says what it covers, in the review call's words", async () => {
      const provider = byKind(reviewAnswer, answer, 4);
      await reviewChange(branchInput({ since: { sha: "abc1234", rebased: false } }), k9(), coreDeps(provider).deps);
      const review = provider.requests.find((r) => !isK9(r))!.prompt;
      expect(review).toContain("The review covers only the changes since commit abc1234, the last reviewed one");
      for (const prompt of k9Prompts(provider)) {
        expect(prompt).toContain("The review covers only the changes since commit abc1234, the last reviewed one.");
      }
      expect(k9Prompts(provider)).toHaveLength(3);
    });

    test("a rebased re-review and the files the previous review did not reach are worded as the review call words them", async () => {
      const provider = byKind(reviewAnswer, answer, 4);
      const since = { sha: "abc1234", rebased: true, carried: ["src/a.ts"] };
      await reviewChange(branchInput({ since }), k9(), coreDeps(provider).deps);
      const review = requestPromptText(provider.requests.find((r) => !isK9(r))!);
      const scope = review.match(/The review covers (.*?)\.\nIt is split/s)![1];
      expect(scope).toContain("1 file(s) the previous review, at commit abc1234, did not reach");
      for (const prompt of k9Prompts(provider)) {
        expect(prompt).toContain(`The review covers ${scope}.`);
        expect(prompt).toContain("- src/a.ts +2 −0 (not reached by the previous review: whole diff)");
      }
    });

    test("a first review's K9 prompt carries no scope sentence", async () => {
      const provider = byKind(reviewAnswer, answer, 4);
      await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      expect(k9Prompts(provider)).toHaveLength(3);
      for (const prompt of k9Prompts(provider)) {
        expect(prompt).not.toContain("The review covers");
        expect(prompt).not.toContain("not reached by the previous review");
        expect(prompt).toContain("pr.json.\n\nEvery file the review covers, for orientation:");
      }
    });
  });

  describe("a rate-limited review call", () => {
    const limitedOnce = () => {
      let n = 0;
      return () =>
        ++n === 1
          ? { costUsd: 0.05, isError: true, terminalReason: "error", providerError: "rate_limit" as const, errorText: "429" }
          : reviewAnswer();
    };
    // Each unit finds a different topic, so the merge keeps all three.
    const topics = { between: "security", outside: "perf", twice: "cleanup" } as const;
    const k9Answer = (r: ProviderRequest) => ({
      costUsd: 0.1,
      structuredOutput: out({
        files_reviewed: ["src/a.ts"],
        findings: [{ ...finding(`k9 ${k9Id(r)} found this`, 3), topic: topics[k9Id(r)] }],
      }),
    });
    const k9Id = (r: ProviderRequest) =>
      requestPromptText(r).includes("between two steps")
        ? "between"
        : requestPromptText(r).includes("The outside answer")
          ? "outside"
          : "twice";

    test("the retry pays for the review call alone when every K9 unit already answered", async () => {
      const provider = byKind(limitedOnce(), k9Answer, 8);
      const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      // Three units and the review call, then the review call again.
      expect(provider.requests).toHaveLength(5);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      expect(result.batches[0].status).toBe("reviewed");
      const titles = result.findings.map((f) => f.title);
      expect(titles).toContain("review found this");
      expect(titles.filter((t) => t.startsWith("k9 "))).toHaveLength(3);
      expect(result.execution.calls).toBe(5);
      expect(result.execution.costUsdEstimate).toBeCloseTo(0.05 + 3 * 0.1 + 0.2, 5);
    });

    test("the retry runs again only the K9 unit that failed, and keeps the other findings", async () => {
      let crashed = false;
      const provider = byKind(
        limitedOnce(),
        (r) => {
          if (!crashed && requestPromptText(r).includes("between two steps")) {
            crashed = true;
            throw new Error("the K9 call crashed");
          }
          return k9Answer(r);
        },
        8,
      );
      const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(6);
      const k9Prompts = provider.requests.filter(isK9);
      expect(k9Prompts.filter((r) => requestPromptText(r).includes("between two steps"))).toHaveLength(2);
      expect(k9Prompts).toHaveLength(4);
      expect(result.findings.map((f) => f.title)).toContain("k9 between found this");
      expect(result.findings.map((f) => f.title)).toContain("k9 outside found this");
      expect(result.findings.map((f) => f.title)).toContain("k9 twice found this");
      // The unit was re-run and answered, so nothing is dropped.
      expect(result.provider.k9Dropped).toBeUndefined();
      // No call, first or retried, is capped above the batch budget.
      expect(Math.max(...provider.requests.map((r) => r.maxBudgetUsd))).toBeLessThanOrEqual(0.75);
    });
  });

  test("WACHIMAN_LENSES is the only way to K9 units: units by id, all, or none", async () => {
    const run = async (lenses: string | undefined) => {
      const provider = byKind(reviewAnswer, () => ({ structuredOutput: out({ files_reviewed: ["src/a.ts"] }) }), 4);
      await reviewChange(branchInput(), options(lenses === undefined ? {} : { lenses }), coreDeps(provider).deps);
      return provider.requests.filter(isK9).length;
    };
    expect(await run("between,twice")).toBe(2);
    expect(await run("all")).toBe(3);
    expect(await run("none")).toBe(0);
    expect(await run(undefined)).toBe(0);
  });

  describe("the settle unit and the checked_sites coverage (WACHIMAN_LENSES, WACHIMAN_K9_COVERAGE)", () => {
    /** One file whose one added line is `added`: the trigger of settle is the only thing this varies. */
    const fileWith = (added: string): Partial<ReviewInput> => ({
      files: [{ filename: "src/a.ts", additions: 2, deletions: 0, patch: `@@ -1,1 +1,3 @@\n const a = 1;\n+${added}\n+const c = 3;` }],
    });
    const isSettle = (r: ProviderRequest) => (r.prompt ?? "").includes("## Your only task: Released or marked done too early");
    const k9Answer =
      (extra: object = {}) =>
      () => ({ structuredOutput: { ...out({ files_reviewed: ["src/a.ts"] }), ...extra } });

    test("settle is skipped in a batch whose added lines match no trigger: no call for it, and the skip is logged", async () => {
      const provider = byKind(reviewAnswer, k9Answer(), 5);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(branchInput(fileWith("const b = 2;")), options({ lenses: "all+settle" }), deps);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      expect(provider.requests.some(isSettle)).toBe(false);
      expect(logs).toContain("batch 1/1: K9 settle skipped: no added line of this batch matches its trigger");
      // A unit that no batch ran is not reported as run.
      expect(result.provider).toMatchObject({ k9Units: ["between", "outside", "twice"] });
    });

    test("settle runs beside the built-in units when a batch releases something, and is not logged as skipped", async () => {
      const provider = byKind(reviewAnswer, k9Answer(), 5);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(branchInput(fileWith("releaseLock(key);")), options({ lenses: "all+settle" }), deps);
      expect(provider.requests.filter(isK9)).toHaveLength(4);
      expect(provider.requests.filter(isSettle)).toHaveLength(1);
      expect(logs.some((l) => l.includes("K9 settle skipped"))).toBe(false);
      expect(result.provider).toMatchObject({ k9Units: ["between", "outside", "twice", "settle"] });
    });

    test("the default K9 calls keep the review's schema and prompt, and warn about nothing", async () => {
      const provider = byKind(reviewAnswer, k9Answer(), 4);
      const { deps, warnings } = coreDeps(provider);
      await reviewChange(branchInput(), options({ lenses: "all" }), deps);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      for (const request of provider.requests) {
        expect(JSON.stringify(request.outputSchema)).not.toContain("checked_sites");
        expect(request.prompt).not.toContain("checked_sites");
      }
      expect(warnings.some((w) => w.includes("checked_sites"))).toBe(false);
    });

    test("the coverage switch reaches the options only when it is on", () => {
      expect(reviewOptionsOf(explicitConfig({}), 5).k9Coverage).toBeUndefined();
      expect(reviewOptionsOf(explicitConfig({ WACHIMAN_K9_COVERAGE: "0" }), 5).k9Coverage).toBeUndefined();
      expect(reviewOptionsOf(explicitConfig({ WACHIMAN_K9_COVERAGE: "1" }), 5).k9Coverage).toBe(true);
    });

    test("with the coverage switch, every K9 call requires checked_sites and asks for it; the review call does not", async () => {
      const provider = byKind(reviewAnswer, k9Answer(), 4);
      await reviewChange(branchInput(), options({ lenses: "all", k9Coverage: true }), coreDeps(provider).deps);
      const k9 = provider.requests.filter(isK9);
      expect(k9).toHaveLength(3);
      for (const request of k9) {
        const schema = request.outputSchema as { required: string[]; properties: Record<string, unknown> };
        expect(schema.required).toContain("checked_sites");
        expect(schema.properties).toHaveProperty("checked_sites");
        expect(request.prompt).toContain("fill `checked_sites` with one row for every production function or method changed in this batch");
      }
      const review = provider.requests.find((r) => !isK9(r));
      expect(JSON.stringify(review?.outputSchema)).not.toContain("checked_sites");
      expect(review?.prompt).not.toContain("checked_sites");
    });

    test("checked_sites is counted in the log and never becomes a finding or part of the result", async () => {
      const marker = "ROW-MARKER-7f3";
      const answer = k9Answer({
        checked_sites: [
          { symbol: "releaseLock", path: "src/a.ts", line: 2, worst_case: marker, outcome: "safe", evidence: "src/a.ts:1" },
          { symbol: "releaseLock", path: "src/a.ts", line: 2, worst_case: marker, outcome: "finding", evidence: "none" },
        ],
      });
      const provider = byKind(reviewAnswer, answer, 4);
      const { deps, logs, warnings } = coreDeps(provider);
      const result = await reviewChange(branchInput(), options({ lenses: "all", k9Coverage: true }), deps);
      expect(logs).toContain("batch 1/1: K9 unit between: 2 checked_sites, 1 of them findings");
      expect(warnings.some((w) => w.includes("returned no checked_sites list"))).toBe(false);
      expect(result.findings.map((f) => f.title)).toEqual(["review found this"]);
      expect(JSON.stringify(result)).not.toContain(marker);
    });

    test("a K9 answer without checked_sites keeps its result and warns, once for each unit, when coverage is on", async () => {
      const provider = byKind(reviewAnswer, k9Answer(), 4);
      const { deps, warnings } = coreDeps(provider);
      await reviewChange(branchInput(), options({ lenses: "all", k9Coverage: true }), deps);
      expect(warnings.filter((w) => w.includes("returned no checked_sites list"))).toHaveLength(3);
    });
  });

  describe("finding sources", () => {
    const adrFile = { filename: "docs/adr/0001-x.md", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n x\n+y" };
    const withAdr = () => {
      const input = branchInput();
      return { ...input, files: [...input.files, adrFile] };
    };
    const unitOf = (r: ProviderRequest) =>
      requestPromptText(r).includes("between two steps")
        ? "between"
        : requestPromptText(r).includes("The outside answer")
          ? "outside"
          : "twice";
    const lineOfUnit = { between: 3, outside: 4, twice: 5 } as const;
    const k9OwnLine = (r: ProviderRequest) => ({
      structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding(`k9 ${unitOf(r)}`, lineOfUnit[unitOf(r)])] }),
    });

    test("every finding of a K9 run names its calls, and an ADR notice names the engine alone", async () => {
      const provider = byKind(reviewAnswer, k9OwnLine, 4);
      const result = await reviewChange(withAdr(), k9(), coreDeps(provider).deps);
      const { model } = result.provider;
      const byTitle = new Map(result.findings.map((f) => [f.title, f.sources]));
      expect(byTitle.get("review found this")).toEqual([{ call: "patrol", provider: "fake", model }]);
      for (const unit of ["between", "outside", "twice"] as const)
        expect(byTitle.get(`k9 ${unit}`)).toEqual([{ call: `k9:${unit}`, provider: "fake", model }]);
      expect(byTitle.get("Edits an accepted decision record")).toEqual([{ call: "engine" }]);
      for (const f of result.findings) expect(f.sources?.length).toBeGreaterThan(0);
    });

    test("the schema sent to the model has no sources, and a sources field in its answer is replaced by the engine's", async () => {
      const lie: FindingSource[] = [{ call: "engine" }, { call: "k9:twice", provider: "other", model: "other-1" }];
      const provider = byKind(
        () => ({
          structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [{ ...finding("review found this", 1), sources: lie }] }),
        }),
        () => ({}),
        1,
      );
      const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
      expect(JSON.stringify(provider.requests[0].outputSchema)).not.toContain("sources");
      expect(result.findings[0].sources).toEqual([{ call: "patrol", provider: "fake", model: result.provider.model }]);
    });

    test("two calls that report the same path, line and topic give one finding listing both calls", async () => {
      const provider = byKind(
        () => ({ structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("review found this", 3)] }) }),
        (r) => ({
          structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("k9 same defect", unitOf(r) === "between" ? 3 : 4)] }),
        }),
        4,
      );
      const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      const { model } = result.provider;
      const merged = result.findings.filter((f) => f.line === 3);
      expect(merged).toHaveLength(1);
      // Same severity: the K9 unit's text is kept, and the sources stay in the order they arrived.
      expect(merged[0].title).toBe("k9 same defect");
      expect(merged[0].sources).toEqual([
        { call: "patrol", provider: "fake", model },
        { call: "k9:between", provider: "fake", model },
      ]);
    });

    test("a source names the model each call reported, not the one configured, and a merge keeps each call's own", async () => {
      const provider = byKind(
        () => ({
          model: "patrol-ran-on",
          structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("review found this", 3)] }),
        }),
        (r) => ({
          model: `k9-ran-on-${unitOf(r)}`,
          structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("k9 same defect", unitOf(r) === "between" ? 3 : 4)] }),
        }),
        4,
      );
      const result = await reviewChange(branchInput(), k9(), coreDeps(provider).deps);
      const merged = result.findings.filter((f) => f.line === 3);
      expect(merged).toHaveLength(1);
      expect(merged[0].sources).toEqual([
        { call: "patrol", provider: "fake", model: "patrol-ran-on" },
        { call: "k9:between", provider: "fake", model: "k9-ran-on-between" },
      ]);
      expect(result.findings.find((f) => f.line === 4)?.sources).toEqual([
        { call: "k9:outside", provider: "fake", model: "k9-ran-on-outside" },
        { call: "k9:twice", provider: "fake", model: "k9-ran-on-twice" },
      ]);
    });

    test("a finding the verifier keeps has the same sources after verification as before it", async () => {
      const unverified = await reviewChange(branchInput(), options(), coreDeps(byKind(reviewAnswer, () => ({}), 1)).deps);
      const verdicts = {
        verdicts: [{ id: "c1", verdict: "supported", reason: "yes", checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }] }],
      };
      const verifier = new FakeProvider([() => ({ costUsd: 0.1, structuredOutput: verdicts })]);
      const verified = await reviewChange(
        branchInput(),
        { ...reviewOptionsOf(explicitConfig({ WACHIMAN_MODEL: "claude-sonnet-5-5", WACHIMAN_VERIFY: "1" }), 5) },
        coreDeps(
          byKind(reviewAnswer, () => ({}), 1),
          verifier,
        ).deps,
      );
      expect(verifier.requests).toHaveLength(1);
      expect(verified.findings[0].verification.status).toBe("supported");
      expect(unverified.findings[0].sources).toEqual([{ call: "patrol", provider: "fake", model: unverified.provider.model }]);
      expect(verified.findings[0].sources).toEqual(unverified.findings[0].sources);
    });
  });

  describe("the repository's own prompt, beside patrol (own-prompt spec, layer 2)", () => {
    const MARK = "OWN-TASK-MARKER";
    const ownPrompt = (over: Partial<NonNullable<ReviewInput["ownPrompt"]>> = {}): NonNullable<ReviewInput["ownPrompt"]> => ({
      file: "docs/review-task.md",
      text: `Look for ${MARK}: every public function needs a unit test.`,
      runs: "beside",
      readFrom: { kind: "working-tree" },
      ...over,
    });
    const isOwn = (r: ProviderRequest) => requestPromptText(r).includes(MARK);
    const byRole = (
      handlers: {
        review?: (r: ProviderRequest) => Partial<ProviderResult>;
        k9?: (r: ProviderRequest) => Partial<ProviderResult>;
        own?: (r: ProviderRequest) => Partial<ProviderResult>;
      },
      calls = 12,
    ) =>
      new FakeProvider(
        Array.from({ length: calls }, () => (r: ProviderRequest) => {
          if (isOwn(r)) return (handlers.own ?? (() => ({})))(r);
          if (isK9(r)) return (handlers.k9 ?? (() => ({})))(r);
          return (handlers.review ?? reviewAnswer)(r);
        }),
      );
    const ownAnswer =
      (title = "own prompt found this", line = 3) =>
      () => ({
        costUsd: 0.1,
        structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding(title, line)] }),
      });

    test("off state: with no own prompt the call count and every prompt are what they were", async () => {
      const provider = byRole({});
      const result = await reviewChange(branchInput(), options(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests.some(isOwn)).toBe(false);
      expect(result.provider.ownPrompt).toBeUndefined();
      expect(result.execution.calls).toBe(1);
      const k9Run = byRole({});
      await reviewChange(branchInput(), k9(), coreDeps(k9Run).deps);
      expect(k9Run.requests).toHaveLength(4);
    });

    test("the prompts of patrol's call and of the K9 units are the same with the feature on and off (AC5)", async () => {
      const prompts = (rs: ProviderRequest[], keep: (r: ProviderRequest) => boolean) =>
        rs.filter(keep).map((r) => requestPromptText(r).replace(/\/\S*wachiman[^\s/]*/g, "<dir>"));
      const off = byRole({});
      await reviewChange(branchInput(), k9(), coreDeps(off).deps);
      const on = byRole({ own: ownAnswer() });
      await reviewChange(branchInput({ ownPrompt: ownPrompt() }), k9(), coreDeps(on).deps);
      expect(prompts(on.requests, (r) => !isOwn(r) && !isK9(r))).toEqual(prompts(off.requests, (r) => !isK9(r)));
      expect(prompts(on.requests, isK9)).toEqual(prompts(off.requests, isK9));
      expect(prompts(on.requests, isK9)).toHaveLength(3);
    });

    test("one more call per batch holds the file's text as its task inside the engine's framing and schema (AC6)", async () => {
      const provider = byRole({ own: ownAnswer() });
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(2);
      const own = provider.requests.find(isOwn)!;
      const patrol = provider.requests.find((r) => !isOwn(r))!;
      expect(own.prompt).toContain("Look for OWN-TASK-MARKER: every public function needs a unit test.");
      expect(own.prompt).toContain("You are reviewing ");
      expect(own.prompt).toContain("- src/a.ts +");
      expect(own.prompt).toContain("<diff>");
      expect(own.prompt).toContain("Every finding has a severity");
      expect(own.prompt).toContain("Return `contracts` and `thread_replies` as empty lists");
      expect(own.outputSchema).toEqual(patrol.outputSchema);
      expect(own.prompt).not.toContain("## Your only task:");
      expect(own.prompt).not.toContain("This part holds exactly these files");
      expect(patrol.prompt).not.toContain(MARK);
      const found = result.findings.find((f) => f.title === "own prompt found this");
      expect(found?.sources).toEqual([{ call: "prompt", provider: "fake", model: result.provider.model }]);
      expect(result.findings.find((f) => f.title === "review found this")?.sources?.[0].call).toBe("patrol");
    });

    test("the own prompt's call is not a K9 unit: the K9 run keeps its three units and adds this call (1 + 3 + 1)", async () => {
      const provider = byRole({ own: ownAnswer() });
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(5);
      expect(provider.requests.filter(isOwn)).toHaveLength(1);
      expect(provider.requests.filter(isK9)).toHaveLength(3);
      expect(result.provider.k9Units).toEqual(["between", "outside", "twice"]);
    });

    test("a batch with no code still makes the own prompt's call, and nothing else beside patrol", async () => {
      const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
      const result = await reviewChange(inputOf(["docs/guide.md"], { ownPrompt: ownPrompt() }), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(2);
      expect(provider.requests.filter(isK9)).toHaveLength(0);
      expect(result.execution.calls).toBe(2);
    });

    test("the call has the same tool list, readable directories and turn and time limits as patrol's call of the batch (AC15)", async () => {
      const provider = byRole({ own: ownAnswer() });
      await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      const own = provider.requests.find(isOwn)!;
      const patrol = provider.requests.find((r) => !isOwn(r))!;
      expect(own.allowedTools).toEqual(patrol.allowedTools);
      expect(own.addDirs).toEqual(patrol.addDirs);
      expect(own.cwd).toBe(patrol.cwd);
      expect(own.maxTurns).toBe(patrol.maxTurns);
      expect(own.timeoutMs).toBe(patrol.timeoutMs);
      expect(own.allowedTools).toEqual(["read", "glob", "grep"]);
    });

    describe("the summary names the prompt file, where it was read and its role (AC7)", () => {
      test("read at a commit", async () => {
        const provider = byRole({ own: ownAnswer() });
        const input = branchInput({ ownPrompt: ownPrompt({ readFrom: { kind: "commit", sha: "abcdef1234567890" } }) });
        const result = await reviewChange(input, options(), coreDeps(provider).deps);
        expect(result.provider.ownPrompt).toEqual({ file: "docs/review-task.md", runs: "beside", from: "commit abcdef1", batches: 1 });
        expect(providerLine(result)).toContain("Own prompt: docs/review-task.md (commit abcdef1), ran beside patrol");
      });

      test("read from the working tree", async () => {
        const provider = byRole({ own: ownAnswer() });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(providerLine(result)).toContain("Own prompt: docs/review-task.md (working tree), ran beside patrol");
      });

      test("no own prompt: the line names none", async () => {
        const result = await reviewChange(branchInput(), options(), coreDeps(byRole({})).deps);
        expect(providerLine(result)).not.toContain("Own prompt");
      });

      test("the result still fits the /2 schema", async () => {
        const provider = byRole({ own: ownAnswer() });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(validate(resultSchema, result)).toEqual([]);
      });
    });

    describe("a beside call with no usable output (AC14)", () => {
      test.each([
        [
          "throws",
          () => {
            throw new Error("the own prompt's call crashed");
          },
        ],
        ["returns no output that fits the schema", () => ({ costUsd: 0.05, isError: true, structuredOutput: undefined })],
        ["answers with an object that is not the findings schema", () => ({ costUsd: 0.05, structuredOutput: {} })],
        [
          "answers with lists that are not lists",
          () => ({ costUsd: 0.05, structuredOutput: { ...out({}), files_skipped: null, contracts: null, findings: "none" } }),
        ],
        [
          "is cut at its cap",
          () => ({ costUsd: 0.1, terminalReason: "budget", isError: true, structuredOutput: out({ findings: [finding("cut off")] }) }),
        ],
      ] as const)("when it %s, patrol's findings are reported and the summary says nothing usable came back", async (_name, failing) => {
        const provider = byRole({ own: failing });
        const { deps, warnings } = coreDeps(provider);
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), deps);
        expect(result.findings.map((f) => f.title)).toEqual(["review found this"]);
        expect(result.batches[0].status).toBe("reviewed");
        expect(result.provider.ownPrompt?.unusable).toBe(1);
        expect(validate(resultSchema, result)).toEqual([]);
        expect(providerLine(result)).toContain("it returned nothing usable on 1 of 1 batch");
        expect(warnings.some((w) => w.includes("own prompt"))).toBe(true);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
      });

      test("its cost still counts", async () => {
        const provider = byRole({ own: () => ({ costUsd: 0.05, structuredOutput: undefined }) });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(result.execution.costUsdEstimate).toBeCloseTo(0.2 + 0.05, 5);
      });

      test("a clean run says nothing of the kind", async () => {
        const provider = byRole({ own: ownAnswer() });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(result.provider.ownPrompt?.unusable).toBeUndefined();
        expect(providerLine(result)).not.toContain("nothing usable");
      });
    });

    describe("findings of the own prompt outside its batch's files", () => {
      const raisedOn = (path: string, line: number) => () => ({
        costUsd: 0.1,
        structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [{ ...finding("own prompt found this", line), path }] }),
      });
      const withUntouched = () => {
        const input = inputOf(["src/a.ts"], { ownPrompt: ownPrompt() });
        mkdirSync(join(input.headDir, "lib"), { recursive: true });
        writeFileSync(join(input.headDir, "lib/helper.ts"), "one\ntwo\nthree\n");
        return input;
      };
      const titlesOf = async (own: () => Partial<ProviderResult>) => {
        const provider = byRole({ own, review: reviewsItsFiles });
        const result = await reviewChange(withUntouched(), options(), coreDeps(provider).deps);
        return result.findings.map((f) => [f.path, f.line, f.title]);
      };

      test("a valid finding on a file the change did not touch is kept", async () => {
        expect(await titlesOf(raisedOn("lib/helper.ts", 3))).toEqual([["lib/helper.ts", 3, "own prompt found this"]]);
      });

      test("the path is normalised: ./lib/../lib/helper.ts is lib/helper.ts", async () => {
        expect(await titlesOf(raisedOn("./lib/../lib/helper.ts", 1))).toEqual([["lib/helper.ts", 1, "own prompt found this"]]);
      });

      test.each([
        ["a line past the end of the file", "lib/helper.ts", 4],
        ["line zero", "lib/helper.ts", 0],
        ["a file that does not exist", "lib/ghost.ts", 1],
        ["a path that leaves the repository", "../outside.ts", 1],
        ["an absolute path outside the repository", "/etc/passwd", 1],
      ])("is dropped for %s", async (_name, path, line) => {
        expect(await titlesOf(raisedOn(path, line))).toEqual([]);
      });

      test("a finding on a file another batch changed is dropped, and one on its own file is kept", async () => {
        // Each batch's own call raises one finding on its own file and one on the other batch's file.
        const both = (r: ProviderRequest) => {
          const mine = requestPromptText(r).includes("### src/a.ts") ? "src/a.ts" : "src/b.ts";
          const other = mine === "src/a.ts" ? "src/b.ts" : "src/a.ts";
          return {
            costUsd: 0.1,
            structuredOutput: out({
              files_reviewed: [mine],
              findings: [
                { ...finding(`own on ${mine}`, 1), path: mine },
                { ...finding(`own on ${other} from ${mine}`, 1), path: other },
              ],
            }),
          };
        };
        const provider = byRole({ own: both, review: reviewsItsFiles });
        const result = await reviewChange(
          inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
          options({ batchBudgetUsd: 0.75, batchLines: 1000 }),
          coreDeps(provider).deps,
        );
        expect(result.batches).toHaveLength(2);
        expect(result.findings.map((f) => f.title).sort()).toEqual(["own on src/a.ts", "own on src/b.ts"]);
      });
    });

    describe("an own prompt scoped by `paths`", () => {
      const scoped = (paths: string[]) => ownPrompt({ paths });
      const twoBatches = (own: NonNullable<ReviewInput["ownPrompt"]>) => inputOf(["src/a.ts", "docs/guide.md"], { ownPrompt: own }, 600);
      const wide = () => options({ batchBudgetUsd: 0.75, batchLines: 1000 });

      test("runs only on the batches that hold a matching file, and the summary counts the batches it was out of scope for", async () => {
        const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
        const result = await reviewChange(twoBatches(scoped(["docs/**"])), wide(), coreDeps(provider).deps);
        expect(result.batches).toHaveLength(2);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
        expect(provider.requests).toHaveLength(3);
        expect(requestPromptText(provider.requests.find(isOwn)!)).toContain("docs/guide.md");
        expect(result.provider.ownPrompt).toEqual({
          file: "docs/review-task.md",
          runs: "beside",
          from: "working tree",
          batches: 2,
          paths: ["docs/**"],
          outOfScope: 1,
        });
        expect(providerLine(result)).toContain("limited to docs/**");
        expect(validate(resultSchema, result)).toEqual([]);
      });

      test("matches a renamed file by its previous name", async () => {
        const input = twoBatches(scoped(["old/**"]));
        input.files[0] = { ...input.files[0], filename: "src/a.ts", previous_filename: "old/a.ts" };
        const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
        await reviewChange(input, wide(), coreDeps(provider).deps);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
      });

      test("a scope that matches nothing makes no own-prompt call and says it ran on no batch", async () => {
        const provider = byRole({ review: reviewsItsFiles });
        const result = await reviewChange(twoBatches(scoped(["nothing/**"])), wide(), coreDeps(provider).deps);
        expect(provider.requests.filter(isOwn)).toHaveLength(0);
        expect(result.execution.calls).toBe(2);
        expect(providerLine(result)).toContain("did not run on any batch");
      });

      test("an `instead` prompt ignores `paths`: it is patrol's own call, on every batch", async () => {
        const provider = byRole({ own: reviewsItsFiles });
        await reviewChange(twoBatches({ ...ownPrompt(), runs: "instead", paths: ["nothing/**"] }), wide(), coreDeps(provider).deps);
        expect(provider.requests.filter(isOwn)).toHaveLength(2);
      });
    });

    describe("a batch with no room for its extra call (AC17)", () => {
      test("runs the patrol call alone, makes no own-prompt call, and the summary counts the batches it did not run on", async () => {
        const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
        const { deps, logs } = coreDeps(provider);
        const result = await reviewChange(
          inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
          options({ totalBudgetUsd: 0.6, batchBudgetUsd: 0.75, batchLines: 1000 }),
          deps,
        );
        expect(result.batches).toHaveLength(2);
        expect(provider.requests).toHaveLength(3);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
        expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "reviewed"]);
        expect(result.coverage.partial).toBe(false);
        expect(logs.filter((l) => l.includes("the own prompt is skipped"))).toEqual([
          "batch 2/2: room for the review call only; the own prompt is skipped.",
        ]);
        expect(result.provider.ownPrompt).toMatchObject({ batches: 2, skipped: 1 });
        expect(providerLine(result)).toContain("it did not run on 1 of 2 batches");
        expect(validate(resultSchema, result)).toEqual([]);
      });

      test("a skipped call is not counted as a dropped one", async () => {
        const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
        const result = await reviewChange(
          inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
          options({ totalBudgetUsd: 0.6, batchBudgetUsd: 0.75, batchLines: 1000 }),
          coreDeps(provider).deps,
        );
        expect(result.provider.ownPrompt?.unusable).toBeUndefined();
      });

      test("a batch that never starts counts as one the prompt did not run on", async () => {
        const provider = byRole({ review: reviewsItsFiles, own: () => ({ costUsd: 0.1, structuredOutput: out({}) }) });
        const result = await reviewChange(
          inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
          options({ totalBudgetUsd: 0.42, batchBudgetUsd: 0.75, batchLines: 1000 }),
          coreDeps(provider).deps,
        );
        expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "not run: budget spent"]);
        expect(provider.requests).toHaveLength(2);
        expect(result.provider.ownPrompt).toMatchObject({ batches: 2, skipped: 1 });
        expect(providerLine(result)).toContain("it did not run on 1 of 2 batches");
      });

      test("a batch with K9 units that skips its K9 units skips the own prompt too, with the one log line", async () => {
        const paid = () => ({ costUsd: 0.1, structuredOutput: out({}) });
        const provider = byRole({ review: reviewsItsFiles, k9: paid, own: paid });
        const { deps, logs } = coreDeps(provider);
        await reviewChange(
          inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
          options({ lenses: "all", totalBudgetUsd: 1.2, batchBudgetUsd: 0.75, batchLines: 1000 }),
          deps,
        );
        const skippedLines = logs.filter((l) => l.includes("room for the review call only"));
        expect(skippedLines).toEqual(["batch 2/2: room for the review call only; its K9 units and the own prompt are skipped."]);
        expect(provider.requests.filter((r) => isOwn(r) || isK9(r)).length).toBe(4);
      });
    });

    describe("a retry over files the review call left unaccounted for (AC17)", () => {
      test("makes the review call again alone: the own prompt is not called a second time", async () => {
        let reviews = 0;
        const provider = byRole({
          review: () => (++reviews === 1 ? { costUsd: 0.2, structuredOutput: out({ files_reviewed: [] }) } : reviewAnswer()),
          own: ownAnswer(),
        });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(result.batches[0].status).toBe("reviewed after a retry");
        expect(provider.requests).toHaveLength(3);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
      });
    });

    describe("a rate-limited review call (AC17)", () => {
      const limitedOnce = () => {
        let n = 0;
        return () =>
          ++n === 1
            ? { costUsd: 0.05, isError: true, terminalReason: "error", providerError: "rate_limit" as const, errorText: "429" }
            : reviewAnswer();
      };

      test("keeps the own prompt's result from the first attempt and does not make the call again", async () => {
        const provider = byRole({ review: limitedOnce(), own: ownAnswer() });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(provider.requests).toHaveLength(3);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
        const titles = result.findings.map((f) => f.title);
        expect(titles).toContain("review found this");
        expect(titles).toContain("own prompt found this");
        expect(result.execution.costUsdEstimate).toBeCloseTo(0.05 + 0.1 + 0.2, 5);
      });

      test("a beside call that failed in the first attempt stays dropped and is not retried", async () => {
        const provider = byRole({
          review: limitedOnce(),
          own: () => {
            throw new Error("the own prompt's call crashed");
          },
        });
        const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
        expect(provider.requests).toHaveLength(3);
        expect(provider.requests.filter(isOwn)).toHaveLength(1);
        expect(result.findings.map((f) => f.title)).toEqual(["review found this"]);
        expect(result.provider.ownPrompt?.unusable).toBe(1);
      });
    });
  });

  describe("the repository's own prompt, instead of patrol's task (own-prompt spec, layer 3)", () => {
    const MARK = "INSTEAD-TASK-MARKER";
    const ownPrompt = (): NonNullable<ReviewInput["ownPrompt"]> => ({
      file: "docs/review-task.md",
      text: `Look for ${MARK}: every public function needs a unit test.`,
      runs: "instead",
      readFrom: { kind: "commit", sha: "abcdef1234567890" },
    });
    const isInstead = (r: ProviderRequest) => requestPromptText(r).includes(MARK);
    const insteadProvider = (review: (r: ProviderRequest) => Partial<ProviderResult> = reviewAnswer, calls = 12) =>
      new FakeProvider(
        Array.from({ length: calls }, () => (r: ProviderRequest) => (isK9(r) ? { costUsd: 0.1, structuredOutput: out({}) } : review(r))),
      );
    const PATROL_TASK = [
      "Review every file of this part, including tests",
      "## Conventions the siblings share",
      "## Comments in the added lines",
      "When the diff changes logic in a source file and also changes what an existing assertion in the",
    ];
    const taskyInput = (over: Partial<ReviewInput> = {}) => {
      const input = branchInput({ commentsPointToDocs: true, siblingConventions: true, rewrittenAssertions: true, ...over });
      input.files = [{ ...input.files[0], patch: "@@ -1,1 +1,3 @@\n one\n+rmSync(dir);\n+three" }, ...input.files.slice(1)];
      return input;
    };

    test("the patrol call's task is the file's text and none of patrol's task, risk or flow paragraphs, inside the same framing, rules and schema (AC9a)", async () => {
      const off = insteadProvider();
      await reviewChange(taskyInput(), options(), coreDeps(off).deps);
      for (const text of PATROL_TASK) expect(off.requests[0].prompt).toContain(text);
      expect(off.requests[0].prompt).toContain("## Risks this part's added lines show");

      const on = insteadProvider();
      await reviewChange(taskyInput({ ownPrompt: ownPrompt() }), options(), coreDeps(on).deps);
      expect(on.requests).toHaveLength(1);
      const prompt = requestPromptText(on.requests[0]);
      expect(prompt).toContain("Look for INSTEAD-TASK-MARKER: every public function needs a unit test.");
      for (const text of PATROL_TASK) expect(prompt).not.toContain(text);
      // The risk paragraph, the flow questions and the data-path questions are patrol's task: the file owns it completely.
      for (const gone of [
        "## Risk facts and judgement",
        "## What the change does to the running product",
        "record the answer as one entry of\n`contracts`",
        "## Risks this part's added lines show",
      ])
        expect(prompt).not.toContain(gone);
      for (const kept of [
        "You are reviewing ",
        "This part holds exactly these files",
        "Each diff line starts with its line number",
        "goes in files_reviewed",
        "files_skipped is only for",
        "Every finding has a severity",
        "<diff>",
      ])
        expect(prompt).toContain(kept);
      expect(on.requests[0].outputSchema).toEqual(off.requests[0].outputSchema);
      expect(on.requests[0].allowedTools).toEqual(off.requests[0].allowedTools);
      expect(on.requests[0].addDirs).toHaveLength(off.requests[0].addDirs?.length ?? 0);
    });

    test("a comment finding of the instead call keeps its severity: the comment rule is not in its prompt, so it does not cap", async () => {
      const comment = () => ({
        costUsd: 0.2,
        structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("Comment (tautology): repeats the code", 1)] }),
      });
      const severityOf = async (input: ReviewInput) => {
        const result = await reviewChange(input, options(), coreDeps(insteadProvider(comment)).deps);
        return result.findings.map((f) => f.severity);
      };
      const off = await severityOf(branchInput({ commentsPointToDocs: true }));
      const instead = await severityOf(branchInput({ commentsPointToDocs: true, ownPrompt: ownPrompt() }));
      expect(instead).not.toEqual(off);
      expect(instead).toEqual(await severityOf(branchInput()));
    });

    test("the thread-reply section stays in the instead call", async () => {
      const thread: Thread = { comment_id: 11, path: "src/a.ts", line: 2, finding: "b is wrong", replies: [] };
      const provider = insteadProvider();
      await reviewChange(branchInput({ conversation: [thread], ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      expect(provider.requests[0].prompt).toContain("threads.json");
      expect(isInstead(provider.requests[0])).toBe(true);
    });

    test("a batch with no code gets the file's text as its task too", async () => {
      const provider = insteadProvider(reviewsItsFiles);
      await reviewChange(inputOf(["docs/guide.md"], { ownPrompt: ownPrompt() }), k9(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(1);
      expect(isInstead(provider.requests[0])).toBe(true);
    });

    test("K9 units run as before, with the same prompts (AC9b)", async () => {
      const dir = (rs: ProviderRequest[]) => rs.filter(isK9).map((r) => requestPromptText(r).replace(/\/\S*wachiman[^\s/]*/g, "<dir>"));
      const off = insteadProvider();
      await reviewChange(branchInput(), k9(), coreDeps(off).deps);
      const on = insteadProvider();
      await reviewChange(branchInput({ ownPrompt: ownPrompt() }), k9(), coreDeps(on).deps);
      expect(dir(on.requests)).toHaveLength(3);
      expect(dir(on.requests)).toEqual(dir(off.requests));
      expect(on.requests.filter(isK9).some(isInstead)).toBe(false);
    });

    test("every finding of that call carries the source prompt and none carries patrol (AC9c)", async () => {
      const provider = insteadProvider();
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      const found = result.findings.find((f) => f.title === "review found this");
      expect(found?.sources).toEqual([{ call: "prompt", provider: "fake", model: result.provider.model }]);
      expect(result.findings.flatMap((f) => f.sources ?? []).some((s) => s.call === "patrol")).toBe(false);
    });

    test("a rate-limit retry of the batch is the same call: its findings carry prompt and its prompt holds the file's text (AC9c)", async () => {
      let n = 0;
      const provider = insteadProvider(() =>
        ++n === 1
          ? { costUsd: 0.05, isError: true, terminalReason: "error", providerError: "rate_limit" as const, errorText: "429" }
          : reviewAnswer(),
      );
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      expect(provider.requests).toHaveLength(2);
      expect(provider.requests.every(isInstead)).toBe(true);
      expect(result.findings.flatMap((f) => f.sources ?? []).map((s) => s.call)).toEqual(["prompt"]);
    });

    test("the summary says the own prompt ran instead and that Wachiman's own patrol task did not run (AC9d)", async () => {
      const provider = insteadProvider();
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(provider).deps);
      expect(result.provider.ownPrompt).toEqual({ file: "docs/review-task.md", runs: "instead", from: "commit abcdef1", batches: 1 });
      expect(providerLine(result)).toContain(
        "Own prompt: docs/review-task.md (commit abcdef1), ran instead of patrol's task: Wachiman's own patrol task did not run",
      );
    });

    test("the result of an instead run still fits the /2 schema", async () => {
      const result = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(insteadProvider()).deps);
      expect(validate(resultSchema, result)).toEqual([]);
    });

    test("no extra call is made: the count equals the off state's (AC9e)", async () => {
      for (const [lenses, expected] of [
        [undefined, 1],
        ["all", 4],
      ] as const) {
        const extra = lenses === undefined ? {} : { lenses };
        const off = insteadProvider();
        const offResult = await reviewChange(branchInput(), options(extra), coreDeps(off).deps);
        const on = insteadProvider();
        const onResult = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(extra), coreDeps(on).deps);
        expect(off.requests).toHaveLength(expected);
        expect(on.requests).toHaveLength(expected);
        expect(onResult.execution.calls).toBe(offResult.execution.calls);
      }
    });

    test("a batch with room for the patrol call alone still runs it as the own prompt, and nothing is counted as skipped", async () => {
      const provider = insteadProvider(reviewsItsFiles);
      const { deps, logs } = coreDeps(provider);
      const result = await reviewChange(
        inputOf(["src/a.ts", "src/b.ts"], { ownPrompt: ownPrompt() }, 600),
        options({ lenses: "all", totalBudgetUsd: 1.2, batchBudgetUsd: 0.75, batchLines: 1000 }),
        deps,
      );
      expect(result.batches).toHaveLength(2);
      expect(provider.requests.filter((r) => !isK9(r)).every(isInstead)).toBe(true);
      expect(logs.filter((l) => l.includes("room for the review call only"))).toEqual([
        "batch 2/2: room for the review call only; its K9 units are skipped.",
      ]);
      expect(result.provider.ownPrompt).toEqual({ file: "docs/review-task.md", runs: "instead", from: "commit abcdef1", batches: 2 });
      expect(providerLine(result)).not.toContain("did not run on");
    });

    test("when it returns no output, the batch fails exactly as a failed patrol call does today (AC14)", async () => {
      const bad = () => ({ costUsd: 0.05, isError: true, structuredOutput: undefined });
      const off = insteadProvider(bad);
      const offResult = await reviewChange(branchInput(), options(), coreDeps(off).deps);
      const on = insteadProvider(bad);
      const onResult = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(on).deps);
      expect(offResult.batches.map((b) => b.status)).not.toEqual(["reviewed"]);
      expect(onResult.batches.map((b) => b.status)).toEqual(offResult.batches.map((b) => b.status));
      expect(onResult.findings).toEqual(offResult.findings);
      expect(onResult.coverage.partial).toBe(offResult.coverage.partial);
      expect(on.requests).toHaveLength(off.requests.length);
      expect(onResult.provider.ownPrompt?.unusable).toBeUndefined();
    });

    test.each([
      ["an object that is not the findings schema", () => ({ costUsd: 0.05, structuredOutput: {} })],
      ["lists that are not lists", () => ({ costUsd: 0.05, structuredOutput: { ...out({}), files_skipped: null, findings: "none" } })],
    ] as const)("an answer with %s fails the batch for both patrol and the own prompt (AC14)", async (_name, bad) => {
      const off = await reviewChange(branchInput(), options(), coreDeps(insteadProvider(bad)).deps);
      const on = await reviewChange(branchInput({ ownPrompt: ownPrompt() }), options(), coreDeps(insteadProvider(bad)).deps);
      expect(off.execution.stop).toBe("error");
      expect(off.coverage.partial).toBe(true);
      expect(off.coverage.reviewed).toEqual([]);
      expect(on.execution.stop).toBe(off.execution.stop);
      expect(on.coverage).toEqual(off.coverage);
    });
  });
});

describe("--allow-web-fetch: the patrol and K9 calls (spec 7B phase 2)", () => {
  const isK9 = (r: ProviderRequest) => requestPromptText(r).includes("## Your only task:");
  /** Four calls for a detective batch: the review and three K9 units. Each answer is chosen by what the call is. */
  const answer = (r: ProviderRequest): Partial<ProviderResult> =>
    isK9(r)
      ? { costUsd: 0.1, structuredOutput: out({ summary: "k9" }) }
      : { costUsd: 0.2, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(r)), summary: "ok" }) };
  const fourAnswers = () => Array.from({ length: 4 }, () => answer);
  /** A prompt with the run directory's random name and the fetch rule taken out: what the rule must leave alone. */
  const withoutRule = (r: ProviderRequest) =>
    requestPromptText(r)
      .replace(/wachiman-review-\w+/g, "wachiman-review-TMP")
      .replace(`\n\n${WEB_FETCH_PARAGRAPH}`, "");

  test("off: the review and K9 calls keep read-only tools and carry no fetch rule", async () => {
    const provider = new FakeProvider(fourAnswers());
    await reviewChange(branchInput(), options({ lenses: "all" }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(4);
    for (const r of provider.requests) {
      expect(r.allowedTools).toEqual(["read", "glob", "grep"]);
      expect(requestPromptText(r)).not.toContain(WEB_FETCH_PARAGRAPH);
    }
  });

  test("on: every review and K9 call gets WebFetch and the rule, and the prompts are otherwise the same", async () => {
    const off = new FakeProvider(fourAnswers());
    const on = new FakeProvider(fourAnswers());
    const offResult = await reviewChange(branchInput(), options({ lenses: "all" }), coreDeps(off).deps);
    const onResult = await reviewChange(branchInput(), options({ lenses: "all", allowWebFetch: true }), coreDeps(on).deps);
    expect(on.requests).toHaveLength(4);
    for (const r of on.requests) {
      expect(r.allowedTools).toEqual(["read", "glob", "grep", "webfetch"]);
      expect(requestPromptText(r).endsWith(WEB_FETCH_PARAGRAPH)).toBe(true);
    }
    expect(on.requests.map(withoutRule).sort()).toEqual(off.requests.map(withoutRule).sort());
    expect(onResult.findings).toEqual(offResult.findings);
    expect(WEB_FETCH_PARAGRAPH).toContain("at most 3 pages");
  });

  test("on, with the split prompt of local Claude Code: the rule ends the task, the shared prefix is untouched", async () => {
    const claude = (allow: boolean) => {
      const provider = new FakeProvider(fourAnswers());
      Object.defineProperty(provider, "name", { value: "claude-code" });
      return { provider, opts: options({ lenses: "all", staticSystemPrompt: true, ...(allow ? { allowWebFetch: true } : {}) }) };
    };
    const off = claude(false);
    const on = claude(true);
    await reviewChange(branchInput(), off.opts, coreDeps(off.provider).deps);
    await reviewChange(branchInput(), on.opts, coreDeps(on.provider).deps);
    const split = (r: ProviderRequest) => r as ProviderRequest & { sharedPrefix: string; taskSuffix: string };
    for (const r of on.provider.requests) {
      expect(split(r).taskSuffix.endsWith(WEB_FETCH_PARAGRAPH)).toBe(true);
      expect(r.allowedTools).toEqual(["read", "glob", "grep", "webfetch"]);
    }
    const prefixes = (p: FakeProvider) => p.requests.map((r) => split(r).sharedPrefix.replace(/wachiman-review-\w+/g, "TMP")).sort();
    expect(prefixes(on.provider)).toEqual(prefixes(off.provider));
  });

  test("the options a pull request run or a workflow gets never carry the grant", () => {
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "0" }), 5)).not.toHaveProperty("allowWebFetch");
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "0" }), 5, "ci", true)).not.toHaveProperty("allowWebFetch");
  });
});

describe("bounded local execution (`exec`)", () => {
  const isRepro = (r: ProviderRequest) => requestPromptText(r).includes("## Your only task: Reproduce a suspected defect by running it");
  const answer = () => ({ costUsd: 0.1, structuredOutput: out({ files_reviewed: ["src/a.ts"], summary: "ok" }) });
  const providerFor = (calls: number) => new FakeProvider(Array.from({ length: calls }, () => answer));
  test("off by default: one call, and no request of any kind carries a command rule", async () => {
    const provider = providerFor(4);
    await reviewChange(branchInput(), options(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests.some((r) => r.execTools !== undefined)).toBe(false);
  });

  test("the three built-in units without exec, none of them with a shell", async () => {
    const provider = providerFor(4);
    const result = await reviewChange(branchInput(), options({ lenses: "all" }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(4);
    expect(result.provider.k9Units).toEqual(["between", "outside", "twice"]);
    expect(provider.requests.some((r) => "execTools" in r)).toBe(false);
  });

  test("exec adds one repro call per batch with code, and that call alone carries the bounded rules", async () => {
    const provider = providerFor(4);
    const result = await reviewChange(branchInput(), options({ exec: true }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(2);
    const repro = provider.requests.filter(isRepro);
    expect(repro).toHaveLength(1);
    expect(repro[0].execTools).toEqual([...EXEC_ALLOWED_BASH_PATTERNS]);
    expect(repro[0].execTools).not.toContain("Bash");
    expect(repro[0].allowedTools).toEqual(["read", "glob", "grep"]);
    expect(provider.requests.filter((r) => !isRepro(r)).every((r) => r.execTools === undefined)).toBe(true);
    expect(result.provider.k9Units).toEqual(["repro"]);
  });

  test("exec on top of the three units runs the three units and repro, and only repro gets a shell", async () => {
    const provider = providerFor(5);
    const result = await reviewChange(branchInput(), options({ lenses: "all", exec: true }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(5);
    expect(result.provider.k9Units).toEqual(["between", "outside", "twice", "repro"]);
    expect(provider.requests.filter((r) => r.execTools !== undefined).every(isRepro)).toBe(true);
    expect(provider.requests.filter(isRepro)).toHaveLength(1);
  });

  test("a batch without code runs no repro call even with exec", async () => {
    const input = branchInput();
    input.files = [{ filename: "docs/guide.md", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n one\n+two" }];
    mkdirSync(join(input.headDir, "docs"), { recursive: true });
    writeFileSync(join(input.headDir, "docs/guide.md"), "one\ntwo\n");
    const provider = new FakeProvider([
      (r) => ({ costUsd: 0.1, structuredOutput: out({ files_reviewed: partFiles(requestPromptText(r)), summary: "ok" }) }),
    ]);
    await reviewChange(input, options({ exec: true }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests.some(isRepro)).toBe(false);
  });

  test("WACHIMAN_LENSES=all+repro without exec runs the repro prompt with no shell at all", async () => {
    const provider = providerFor(5);
    await reviewChange(branchInput(), options({ lenses: "all+repro" }), coreDeps(provider).deps);
    expect(provider.requests.filter(isRepro)).toHaveLength(1);
    expect(provider.requests.some((r) => r.execTools !== undefined)).toBe(false);
  });

  test("the repro prompt gives the unit's limits and its reproduction rule", async () => {
    const provider = providerFor(2);
    await reviewChange(branchInput(), options({ exec: true }), coreDeps(provider).deps);
    const text = requestPromptText(provider.requests.find(isRepro)!);
    expect(text).toContain("at most 5 commands");
    expect(text).toContain("30 seconds");
    expect(text).toContain("ten lines or fewer");
  });
});

describe("K9 units on another provider (WACHIMAN_K9_PROVIDERS)", () => {
  const finding = (title: string, line = 2) => ({
    path: "src/a.ts",
    line,
    severity: "fix" as const,
    topic: "bug" as const,
    confidence: "high" as const,
    title,
    body: "It breaks.",
  });
  const isK9 = (request: ProviderRequest) => requestPromptText(request).includes("## Your only task:");
  const UNIT_PHRASES = { between: "two things in sequence", outside: "takes from outside itself", twice: "enforces in two places" };
  const TOPICS = { between: "security", outside: "perf", twice: "cleanup" } as const;
  const unitOf = (request: ProviderRequest) =>
    (Object.keys(UNIT_PHRASES) as (keyof typeof UNIT_PHRASES)[]).find((id) => requestPromptText(request).includes(UNIT_PHRASES[id]));
  const k9Finding = (r: ProviderRequest) => ({ ...finding(`k9 ${unitOf(r)} found this`), topic: TOPICS[unitOf(r)!] });
  const reviewAnswer = () => ({
    costUsd: 0.2,
    structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [finding("review found this", 1)], summary: "ok" }),
  });
  const k9Answer = (r: ProviderRequest) => ({
    costUsd: 0.1,
    structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [k9Finding(r)] }),
  });
  const primary = (calls: number) =>
    new FakeProvider(Array.from({ length: calls }, () => (r: ProviderRequest) => (isK9(r) ? k9Answer(r) : reviewAnswer())));
  const codexLimits = { maxTurns: 10, callTimeoutS: 300, model: "gpt-6.1-sol", trigger: undefined };
  const codexAnswers = (...script: ((r: ProviderRequest) => Partial<ProviderResult>)[]) => new FakeProvider(script, "codex");
  const withK9 = (main: FakeProvider, k9Providers: NonNullable<CoreDeps["k9Providers"]>) => {
    const { deps, warnings, logs } = coreDeps(main);
    return { deps: { ...deps, k9Providers }, warnings, logs };
  };
  const detective = () => options({ lenses: "all" });

  test("a unit mapped to codex runs there alone; the others stay on the primary, and each finding names the call and provider that made it", async () => {
    const main = primary(3);
    const codex = codexAnswers((r) => ({
      costUsd: 0.3,
      structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [k9Finding(r)] }),
    }));
    const { deps } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    const result = await reviewChange(branchInput(), detective(), deps);

    expect(codex.requests).toHaveLength(1);
    expect(unitOf(codex.requests[0])).toBe("outside");
    expect(codex.requests[0].timeoutMs).toBe(300_000);
    expect(main.requests.filter(isK9).map(unitOf).sort()).toEqual(["between", "twice"]);
    expect(result.provider).toMatchObject({ k9Units: ["between", "outside", "twice"] });

    const sources = new Map(result.findings.map((f) => [f.title, f.sources]));
    expect(sources.get("k9 outside found this")).toEqual([{ call: "k9:outside", provider: "codex", model: "gpt-6.1-sol" }]);
    expect(sources.get("k9 between found this")).toEqual([{ call: "k9:between", provider: "fake", model: result.provider.model }]);
    expect(sources.get("review found this")).toEqual([{ call: "patrol", provider: "fake", model: result.provider.model }]);
  });

  test("a secondary call that reports a quota error reruns that unit once on the primary, logs it, and counts the failed call's cost", async () => {
    const main = primary(4);
    const codex = codexAnswers(() => ({
      costUsd: 0.05,
      terminalReason: "error",
      isError: true,
      errorText: "usage limit reached for this plan",
    }));
    const { deps, warnings } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    const result = await reviewChange(branchInput(), detective(), deps);

    expect(codex.requests).toHaveLength(1);
    expect(main.requests.filter((r) => isK9(r) && unitOf(r) === "outside")).toHaveLength(1);
    expect(
      warnings.some((w) => w.endsWith("K9 unit outside failed on codex (usage limit reached for this plan); falling back to fake.")),
    ).toBe(true);
    const outside = result.findings.find((f) => f.title === "k9 outside found this");
    expect(outside?.sources).toEqual([{ call: "k9:outside", provider: "fake", model: result.provider.model }]);
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.55, 5);
    expect(result.execution.calls).toBe(5);
  });

  test("a secondary call that throws falls back the same way, with the thrown error in the log", async () => {
    const main = primary(4);
    const codex = codexAnswers(() => {
      throw new Error("connection reset");
    });
    const { deps, warnings } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    const result = await reviewChange(branchInput(), detective(), deps);

    expect(warnings.some((w) => w.includes("K9 unit outside failed on codex") && w.includes("falling back to fake"))).toBe(true);
    expect(result.findings.map((f) => f.title)).toContain("k9 outside found this");
    expect(main.requests.filter((r) => isK9(r) && unitOf(r) === "outside")).toHaveLength(1);
  });

  test("an empty Codex answer, which the real adapter reports as an error result, falls back to the primary", async () => {
    const main = primary(4);
    const codex = codexAnswers(() => ({ costUsd: 0.05, terminalReason: "error", isError: true, structuredOutput: undefined }));
    const { deps, warnings } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    const result = await reviewChange(branchInput(), detective(), deps);

    expect(warnings.some((w) => w.includes("K9 unit outside failed on codex") && w.includes("falling back to fake"))).toBe(true);
    expect(main.requests.filter((r) => isK9(r) && unitOf(r) === "outside")).toHaveLength(1);
    expect(result.findings.map((f) => f.title)).toContain("k9 outside found this");
  });

  test("a secondary answer with no output and no error flag is dropped and does not fall back", async () => {
    const main = primary(3);
    const codex = codexAnswers(() => ({ costUsd: 0.05, structuredOutput: undefined }));
    const { deps, warnings } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    const result = await reviewChange(branchInput(), detective(), deps);

    expect(main.requests.some((r) => isK9(r) && unitOf(r) === "outside")).toBe(false);
    expect(warnings.some((w) => w.includes("K9 unit outside returned no usable output"))).toBe(true);
    expect(result.findings.map((f) => f.title)).not.toContain("k9 outside found this");
    expect(result.provider.k9Dropped).toBe(1);
  });

  test("with web fetch allowed, a unit on codex gets neither the fetch tool nor the rule, and the primary's calls keep both", async () => {
    const main = primary(3);
    const codex = codexAnswers((r) => ({
      costUsd: 0.3,
      structuredOutput: out({ files_reviewed: ["src/a.ts"], findings: [k9Finding(r)] }),
    }));
    const { deps } = withK9(main, new Map([["outside", { provider: codex, limits: codexLimits }]]));
    await reviewChange(branchInput(), options({ lenses: "all", allowWebFetch: true }), deps);

    expect(codex.requests).toHaveLength(1);
    expect(codex.requests[0].allowedTools).not.toContain("webfetch");
    expect(requestPromptText(codex.requests[0])).not.toContain(WEB_FETCH_PARAGRAPH);
    for (const r of main.requests) {
      expect(r.allowedTools).toContain("webfetch");
      expect(requestPromptText(r)).toContain(WEB_FETCH_PARAGRAPH);
    }
  });

  test("without a map, every unit runs on the primary and no finding names another provider", async () => {
    const main = primary(4);
    const result = await reviewChange(branchInput(), detective(), coreDeps(main).deps);
    expect(main.requests.filter(isK9)).toHaveLength(3);
    for (const f of result.findings) expect(f.sources?.every((s) => s.provider === "fake")).toBe(true);
  });
});
