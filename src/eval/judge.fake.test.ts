import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineConfig } from "../config";
import { UsageError } from "../config";
import type { ReviewResult } from "../formats";
import type { LocalResultInfo } from "../local";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "../providers/types";
import { commit, emptyRepo, removeTempRepos } from "../../test/support/temp-repo";
import { buildZeroLeakFixture } from "./fixture";
import {
  buildJudgePrompt,
  JUDGE_SCHEMA,
  judgeCaseFindings,
  judgeFingerprint,
  parseJudgeOutput,
  resolveJudgeProvider,
  SAME_FAMILY_WARNING,
  type JudgeSelection,
} from "./judge";
import { runEvalMatrix, type EvalRunDeps, type EvalRunOptions } from "./run";
import { evalDatabasePath, openEvalDatabase, type EvalCaseCacheRow } from "./store";
import { EVAL_CASES_FORMAT, type ArmSpec, type EvalSuite } from "./types";

const temps: string[] = [];
const temp = (prefix = "wachiman-eval-judge-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeJudge implements ProviderAdapter {
  readonly name = "fake-judge";
  readonly auth = "subscription" as const;
  requests: ProviderRequest[] = [];
  constructor(private reply: (request: ProviderRequest) => ProviderResult | Promise<ProviderResult>) {}
  preflight() {}
  modelLabel() {
    return "Fake Judge";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    return this.reply(request);
  }
}

const fakeGetProvider = (adapter: ProviderAdapter): typeof import("../providers").getProvider =>
  (() => adapter) as unknown as typeof import("../providers").getProvider;

function okResult(output: unknown, over: Partial<ProviderResult> = {}): ProviderResult {
  return {
    structuredOutput: output,
    costUsd: 0.05,
    costKnown: true,
    model: "judge-model",
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    turns: 1,
    durationMs: 20,
    terminalReason: "success",
    isError: false,
    raw: {},
    ...over,
  };
}

const bugCase = {
  id: "bug-1",
  kind: "bug" as const,
  head: "head",
  split: "dev" as const,
  bugs: [
    { id: "b1", description: "missing guard", files: ["src/a.ts"] },
    { id: "b2", description: "crash path", minSeverity: "blocker" as const },
  ],
};

const findings = [
  { path: "src/a.ts", line: 4, severity: "blocker", topic: "bug", title: "Guard missing", body: "it crashes" },
  { path: "src/a.ts", line: 9, severity: "fix", topic: "bug", title: "Crash path", body: "handle null" },
];

function judgeEnv(home: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmpdir(),
    WACHIMAN_HOME: join(home, ".wachiman"),
  };
}

function realRepo(): string {
  const dir = emptyRepo();
  commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
  return dir;
}

describe("resolveJudgeProvider", () => {
  test("prefers cross-family antigravity or claude-code and never auto-picks codex", () => {
    expect(resolveJudgeProvider("claude-code", undefined, {}, () => true)).toEqual({
      provider: "antigravity",
      model: "gemini-4-neon",
      sameFamily: false,
    });
    expect(resolveJudgeProvider("antigravity", undefined, {}, (provider) => provider === "claude-code")).toEqual({
      provider: "claude-code",
      model: "claude-sonnet-5-5",
      sameFamily: false,
    });
    const opencodeFirst = resolveJudgeProvider("opencode", undefined, {}, (provider) => provider === "antigravity");
    expect(opencodeFirst.provider).toBe("antigravity");
    const opencodeSecond = resolveJudgeProvider("opencode", undefined, {}, (provider) => provider === "claude-code");
    expect(opencodeSecond).toMatchObject({ provider: "claude-code", model: "claude-sonnet-5-5", sameFamily: false });
    const neverCodex = resolveJudgeProvider("opencode", undefined, {}, (provider) => provider === "codex");
    expect(neverCodex).toMatchObject({ provider: "opencode", sameFamily: true, warning: SAME_FAMILY_WARNING });
    expect(neverCodex.provider).not.toBe("codex");
    const neverCodexForClaude = resolveJudgeProvider("claude-code", undefined, {}, (provider) => provider === "codex");
    expect(neverCodexForClaude).toMatchObject({ provider: "claude-code", sameFamily: true, warning: SAME_FAMILY_WARNING });
  });

  test("falls back to the arm provider with the same-family warning when nothing passes preflight", () => {
    const selection = resolveJudgeProvider("antigravity", undefined, {}, () => false);
    expect(selection).toMatchObject({
      provider: "antigravity",
      model: "gemini-4-neon",
      sameFamily: true,
      warning: "warning: judging on the same provider family as the arm",
    });
  });

  test("accepts an explicit judge, validates it against PROVIDER_NAMES and does not probe", () => {
    let probed = false;
    const explicit = resolveJudgeProvider("opencode", "codex:gpt-6.1-sol", {}, () => {
      probed = true;
      return true;
    });
    expect(explicit).toMatchObject({ provider: "codex", model: "gpt-6.1-sol", sameFamily: false });
    expect(probed).toBe(false);
    expect(resolveJudgeProvider("antigravity", "claude-code", {}, () => true).model).toBe("claude-sonnet-5-5");
    const same = resolveJudgeProvider("opencode", "opencode-free", {}, () => true);
    expect(same).toMatchObject({ provider: "opencode-free", sameFamily: true, warning: SAME_FAMILY_WARNING });
    for (const bad of ["", "missing", "opencode:", "nope:model"]) {
      expect(() => resolveJudgeProvider("opencode", bad, {}, () => true)).toThrow(UsageError);
    }
  });
});

describe("judge prompt and strict JSON validation", () => {
  test("prompt is blinded and names no arm, provider or model", () => {
    const prompt = buildJudgePrompt({
      bugs: bugCase.bugs,
      findings,
      headSnapshotDir: "/tmp/snapshot-code",
    });
    expect(prompt).toContain("verify");
    expect(prompt).toContain("/tmp/snapshot-code");
    for (const forbidden of [
      "opencode",
      "opencode-free",
      "claude-code",
      "codex",
      "antigravity",
      "gemini-4-neon",
      "claude-sonnet-5-5",
      "gpt-6.1-sol",
      "deepseek",
      "free-model",
      "arm-secret",
      "provider",
      "model name",
    ]) {
      expect(prompt.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  test("parseJudgeOutput accepts a valid object and enforces bounds, shape and minSeverity", () => {
    const valid = parseJudgeOutput(
      {
        bug_matches: [
          { bug_id: "b1", caught: true, matched_finding_index: 0, rationale: "same bug" },
          { bug_id: "b2", caught: true, matched_finding_index: 1, rationale: "less severe" },
        ],
      },
      bugCase.bugs,
      findings,
    );
    expect(valid).toEqual([
      { bugId: "b1", caught: true, matchedFindingIndex: 0, matchedSeverity: "blocker", rationale: "same bug" },
      { bugId: "b2", caught: false, matchedFindingIndex: 1, matchedSeverity: "fix", rationale: "less severe" },
    ]);
    expect(
      parseJudgeOutput(
        {
          bug_matches: [
            { bug_id: "b2", caught: true, matched_finding_index: 0, rationale: "blocker" },
            { bug_id: "b1", caught: false, matched_finding_index: null, rationale: "no" },
          ],
        },
        bugCase.bugs,
        findings,
      )[1]!.caught,
    ).toBe(true);

    const bad = [
      null,
      {},
      { bug_matches: [{ bug_id: "b1", caught: true, matched_finding_index: 0, rationale: "x" }] },
      {
        bug_matches: [
          { bug_id: "unknown", caught: false, matched_finding_index: null, rationale: "x" },
          { bug_id: "b1", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
      {
        bug_matches: [
          { bug_id: "b1", caught: true, matched_finding_index: 9, rationale: "x" },
          { bug_id: "b2", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
      {
        bug_matches: [
          { bug_id: "b1", caught: true, matched_finding_index: 0, rationale: "x" },
          { bug_id: "b1", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
      {
        bug_matches: [
          { bug_id: "b1", caught: "yes", matched_finding_index: 0, rationale: "x" },
          { bug_id: "b2", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
      {
        bug_matches: [
          { bug_id: "b1", caught: true, matched_finding_index: 0 },
          { bug_id: "b2", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
      {
        bug_matches: [
          { bug_id: "b1", caught: true, matched_finding_index: null, rationale: "x" },
          { bug_id: "b2", caught: false, matched_finding_index: null, rationale: "x" },
        ],
      },
    ];
    for (const raw of bad) expect(() => parseJudgeOutput(raw, bugCase.bugs, findings)).toThrow();
  });
});

describe("judgeCaseFindings with a fake provider", () => {
  test("runs read-only with strict schema, records usage, caches judgments and enforces budget", async () => {
    const repoDir = realRepo();
    const home = temp();
    const env = judgeEnv(home);
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    const snapshot = temp("wachiman-eval-snapshot-");
    writeFileSync(join(snapshot, "a.ts"), "export const a = 1;\n");
    const selection: JudgeSelection = { provider: "antigravity", model: "gemini-4-neon", sameFamily: false };
    const fake = new FakeJudge(() =>
      okResult(
        {
          bug_matches: [
            { bug_id: "b1", caught: true, matched_finding_index: 0, rationale: "matches finding 0" },
            { bug_id: "b2", caught: true, matched_finding_index: 1, rationale: "too weak" },
          ],
        },
        { costUsd: 0.25, model: "gemini-4-neon", usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 } },
      ),
    );
    const insert = db
      .query(
        `INSERT INTO eval_case_cache
           (repo_key, case_id, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("repo", "bug-1", "base", "head", "fp", "2.0.0", 1, "complete", "now", "now");
    const id = Number(insert.lastInsertRowid);

    const first = await judgeCaseFindings({
      db,
      cacheId: id,
      caseInfo: bugCase,
      findings,
      headSnapshotDir: snapshot,
      repoDir,
      judge: selection,
      env,
      budgetRemainingUsd: 1.5,
      getProvider: fakeGetProvider(fake),
      warn: () => {},
      headSha: "head",
      baseSha: "base",
      wachimanVersion: "2.0.0",
    });
    expect(first.error).toBeUndefined();
    expect(first.called).toBe(true);
    expect(first.cached).toBe(0);
    expect(first.costUsd).toBe(0.25);
    expect(first.judgments).toHaveLength(2);
    expect(first.judgments.map((row) => [row.bug_id, row.caught, row.matched_severity])).toEqual([
      ["b1", 1, "blocker"],
      ["b2", 0, "fix"],
    ]);
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.allowedTools).toEqual(["read", "glob", "grep"]);
    expect(request.cwd).not.toBe(snapshot);
    expect(request.addDirs).toContain(snapshot);
    expect(request.addDirs).toContain(request.cwd);
    expect(request.outputSchema).toEqual(JUDGE_SCHEMA);
    expect(request.maxBudgetUsd).toBe(1.5);
    expect(request.promptViaStdin).toBe(true);
    const prompt = typeof request.prompt === "string" ? request.prompt : "";
    expect(prompt).toContain('"minSeverity": "blocker"');
    expect(prompt).not.toContain("antigravity");
    expect(prompt).not.toContain("gemini-4-neon");
    expect(prompt).not.toContain("opencode");

    const second = await judgeCaseFindings({
      db,
      cacheId: id,
      caseInfo: bugCase,
      findings,
      headSnapshotDir: snapshot,
      repoDir,
      judge: selection,
      env,
      budgetRemainingUsd: 1.5,
      getProvider: fakeGetProvider(fake),
    });
    expect(second.called).toBe(false);
    expect(second.cached).toBe(2);
    expect(second.costUsd).toBe(0);
    expect(fake.requests).toHaveLength(1);

    const differentJudge = { ...selection, model: "gemini-other" };
    expect(judgeFingerprint(differentJudge)).not.toBe(judgeFingerprint(selection));
    await judgeCaseFindings({
      db,
      cacheId: id,
      caseInfo: bugCase,
      findings,
      headSnapshotDir: snapshot,
      repoDir,
      judge: differentJudge,
      env,
      budgetRemainingUsd: 1.5,
      getProvider: fakeGetProvider(fake),
    });
    expect(fake.requests).toHaveLength(2);

    const noBudgetFake = new FakeJudge(() => okResult({ bug_matches: [] }));
    const insert2 = db
      .query(
        `INSERT INTO eval_case_cache
           (repo_key, case_id, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("repo", "bug-1", "base", "head", "fp2", "2.0.0", 1, "complete", "now", "now");
    const secondId = Number(insert2.lastInsertRowid);
    const skipped = await judgeCaseFindings({
      db,
      cacheId: secondId,
      caseInfo: bugCase,
      findings,
      headSnapshotDir: snapshot,
      repoDir,
      judge: selection,
      env,
      budgetRemainingUsd: 0,
      getProvider: fakeGetProvider(noBudgetFake),
    });
    expect(skipped.budgetSkipped).toBe(true);
    expect(skipped.called).toBe(false);
    expect(noBudgetFake.requests).toHaveLength(0);

    const cappedFake = new FakeJudge(() =>
      okResult(
        {
          bug_matches: [
            { bug_id: "b1", caught: true, matched_finding_index: 0, rationale: "ok" },
            { bug_id: "b2", caught: false, matched_finding_index: null, rationale: "no" },
          ],
        },
        { costUsd: 0.2, costKnown: false },
      ),
    );
    const capped = await judgeCaseFindings({
      db,
      cacheId: secondId,
      caseInfo: bugCase,
      findings,
      headSnapshotDir: snapshot,
      repoDir,
      judge: selection,
      env,
      budgetRemainingUsd: 0.4,
      getProvider: fakeGetProvider(cappedFake),
    });
    expect(cappedFake.requests[0]!.maxBudgetUsd).toBe(0.4);
    expect(capped.costKnown).toBe(false);
    expect(capped.costUsd).toBe(0.4);
    expect(capped.judgments[0]).toMatchObject({ judge_cost_known: 0 });

    const usagePath = join(home, ".wachiman", "usage.sqlite");
    expect(existsSync(usagePath)).toBe(true);
    const usageDb = new Database(usagePath, { readonly: true });
    try {
      const runs = usageDb.query("SELECT id, command, provider, model, credential FROM runs").all() as {
        command: string;
        provider: string;
        model: string;
        credential: string;
      }[];
      expect(runs.some((row) => row.command === "eval" && row.provider === "antigravity" && row.model === "gemini-4-neon")).toBe(true);
      expect(runs.some((row) => row.command === "eval")).toBe(true);
      const calls = usageDb.query("SELECT operation, label, model, cost_usd, cost_known FROM calls").all() as {
        operation: string;
        label: string;
        model: string;
        cost_usd: number | null;
        cost_known: number | null;
      }[];
      const judged = calls.filter((row) => row.operation === "judge");
      expect(judged.length).toBeGreaterThan(0);
      expect(judged.some((row) => row.label === "eval judge bug-1" && row.model === "gemini-4-neon")).toBe(true);
      expect(judged.some((row) => row.cost_usd === 0.25 && row.cost_known === 1)).toBe(true);
      expect(judged.some((row) => row.cost_known === 0)).toBe(true);
    } finally {
      usageDb.close();
    }
    db.close();
  });
});

interface RunRepo {
  dir: string;
  base: string;
  headBug: string;
  headHealthy: string;
  headHoldoutBug: string;
  headHoldoutHealthy: string;
  suitePath: string;
}

function runRepo(): RunRepo {
  const dir = emptyRepo();
  const base = commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
  const headBug = commit(dir, { "src/a.ts": "export const a = 2;\n" }, "bug head");
  const headHealthy = commit(dir, { "src/b.ts": "export const b = 2;\n" }, "healthy head");
  const headHoldoutBug = commit(dir, { "src/c.ts": "export const c = 2;\n" }, "holdout bug head");
  const headHoldoutHealthy = commit(dir, { "src/d.ts": "export const d = 2;\n" }, "holdout healthy head");
  const evalDir = join(dir, ".wachiman", "eval");
  mkdirSync(evalDir, { recursive: true });
  const suitePath = join(evalDir, "cases.json");
  const suite: EvalSuite = {
    format: EVAL_CASES_FORMAT,
    cases: [
      { id: "bug-1", kind: "bug", head: headBug, base, split: "dev", bugs: [{ id: "b1", description: "missing guard" }] },
      { id: "healthy-1", kind: "healthy", head: headHealthy, base, split: "dev" },
      { id: "holdout-bug", kind: "bug", head: headHoldoutBug, base, split: "holdout", bugs: [{ id: "hb1", description: "held bug" }] },
      { id: "holdout-healthy", kind: "healthy", head: headHoldoutHealthy, base, split: "holdout" },
    ],
  };
  writeFileSync(suitePath, JSON.stringify(suite, null, 2));
  return { dir, base, headBug, headHealthy, headHoldoutBug, headHoldoutHealthy, suitePath };
}

function makeResult(findings: { severity: string; title: string }[], cost: number, durationMs: number): ReviewResult {
  return {
    format: "wachiman.review-result/2",
    change: { kind: "branch", describe: "r", repository: { name: "r" }, base: { sha: "b" }, head: { sha: "h" } },
    engine: { version: "0" },
    provider: { label: "fake", model: "m", effort: "low", profile: "default" },
    coverage: { expected: ["src/a.ts"], reviewed: ["src/a.ts"], skipped: [], excluded: 0, partial: false },
    findings,
    contracts: [],
    summary: "ok",
    batches: [],
    threadReplies: [],
    instructionChanges: { files: [], baseSha: "b" },
    execution: {
      costUsdEstimate: cost,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      calls: 1,
      callsWithOutput: 1,
      turns: 1,
      durationMs,
      stop: "complete",
      notices: [],
    },
  } as unknown as ReviewResult;
}

const runArms: ArmSpec[] = [
  { name: "arm-secret-base", provider: "opencode-free", model: "free-model", effort: "low", verify: false },
  { name: "arm-secret-cand", provider: "opencode", model: "deepseek", effort: "low", verify: false },
];

function runOptions(repo: RunRepo, overrides: Partial<EvalRunOptions> = {}): EvalRunOptions {
  return {
    suitePath: repo.suitePath,
    arms: runArms,
    split: "all",
    runs: 2,
    budget: 10,
    dryRun: false,
    noCache: false,
    noJudge: false,
    format: "terminal",
    ...overrides,
  };
}

describe("runEvalMatrix automatic judging and compare summary", () => {
  test("judges cached and new cells, keeps prompts blinded, and prints the comparison table", async () => {
    const repo = runRepo();
    const home = temp();
    const env = {
      ...judgeEnv(home),
      OPENCODE_API_KEY: "test-key",
    };
    const fixtureCase = new Map<string, string>();
    const buildFixture: NonNullable<EvalRunDeps["buildFixture"]> = (repoDir, baseSha, headSha, git) => {
      const built = buildZeroLeakFixture(repoDir, baseSha, headSha, git);
      fixtureCase.set(built.dir, headSha === repo.headBug || headSha === repo.headHoldoutBug ? "bug" : "healthy");
      return built;
    };
    const baselineCalls: string[] = [];
    const fakeRunLocal: EvalRunDeps["runLocal"] = async (_args, dir, cellEnv, _io, deps) => {
      const kind = fixtureCase.get(dir) ?? "missing";
      const isBase = cellEnv.WACHIMAN_PROVIDER === "opencode-free";
      baselineCalls.push(`${kind}:${String(cellEnv.WACHIMAN_PROVIDER)}`);
      const findings =
        isBase && kind === "bug"
          ? [{ severity: "blocker", title: "guard missing" }]
          : isBase && kind === "healthy"
            ? [
                { severity: "blocker", title: "noise one" },
                { severity: "consider", title: "noise two" },
              ]
            : [];
      const info: LocalResultInfo = {
        result: makeResult(findings, isBase ? 0.02 : 0.01, isBase ? 10 : 30),
        resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
        actualProviders: { primary: String(cellEnv.WACHIMAN_PROVIDER) },
        exitCode: 0,
      };
      deps?.onResult?.(info);
      return 0;
    };
    const fakeJudge = new FakeJudge((request) => {
      const prompt = typeof request.prompt === "string" ? request.prompt : "";
      const findingsJson = prompt.split("Review findings (zero-based index):\n")[1]?.split("\n\n")[0] ?? "[]";
      const parsedFindings = JSON.parse(findingsJson) as { index: number; severity: string }[];
      const bugsJson = prompt.split("Known bugs:\n")[1]?.split("\n\n")[0] ?? "[]";
      const parsedBugs = JSON.parse(bugsJson) as { id: string }[];
      const match = parsedFindings.find((finding) => finding.severity === "blocker");
      return okResult(
        {
          bug_matches: parsedBugs.map((bug) => ({
            bug_id: bug.id,
            caught: match !== undefined,
            matched_finding_index: match?.index ?? null,
            rationale: match !== undefined ? "finding matches" : "no finding",
          })),
        },
        { costUsd: 0.01, model: "gemini-4-neon" },
      );
    });
    const out = { stdout: "", stderr: "" };
    const code = await runEvalMatrix(
      runOptions(repo),
      repo.dir,
      env,
      {
        stdout: (text) => {
          out.stdout += text;
        },
        stderr: (line) => {
          out.stderr += `${line}\n`;
        },
      },
      {
        runLocal: fakeRunLocal,
        buildFixture,
        version: "2.0.0",
        judgeProbe: (provider) => provider === "antigravity",
        judgeGetProvider: fakeGetProvider(fakeJudge),
      },
    );
    expect(code).toBe(0);
    expect(baselineCalls.length).toBe(16);
    expect(fakeJudge.requests.length).toBeGreaterThan(0);
    for (const request of fakeJudge.requests) {
      expect(request.allowedTools).toEqual(["read", "glob", "grep"]);
      const prompt = typeof request.prompt === "string" ? request.prompt : "";
      expect(prompt).not.toContain("arm-secret");
      expect(prompt).not.toContain("free-model");
      expect(prompt).not.toContain("deepseek");
      expect(prompt).not.toContain("opencode");
      expect(prompt).not.toContain("gemini-4-neon");
    }
    expect(out.stdout).toContain("DEV");
    expect(out.stdout).toContain("HOLDOUT (blinded: totals only)");
    expect(out.stdout).toContain("Recall");
    expect(out.stdout).toContain("Noise");
    expect(out.stdout).toContain("Guardrail");
    expect(out.stdout).toContain("Spread");
    expect(out.stdout).toContain("Cost/PR");
    expect(out.stdout).toContain("above spread");
    expect(out.stdout).toContain("lost bug-1/b1");
    expect(out.stdout).not.toContain("holdout-bug");
    expect(out.stdout).toContain("holdout per-case details are hidden");
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const run = db.query("SELECT * FROM eval_runs").get() as { judge_provider: string; judge_model: string; status: string };
      expect(run).toMatchObject({ judge_provider: "antigravity", judge_model: "gemini-4-neon", status: "complete" });
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache.every((row) => row.status === "complete")).toBe(true);
      expect((db.query("SELECT count(*) AS n FROM eval_judgments").get() as { n: number }).n).toBeGreaterThan(0);
      expect((db.query("SELECT count(*) AS n FROM eval_judgments WHERE same_family = 1").get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
    expect(out.stderr).toContain("eval: judged");
    const firstRequests = fakeJudge.requests.length;
    const secondOut = { stdout: "", stderr: "" };
    const secondCode = await runEvalMatrix(
      runOptions(repo),
      repo.dir,
      env,
      {
        stdout: (text) => {
          secondOut.stdout += text;
        },
        stderr: (line) => {
          secondOut.stderr += `${line}\n`;
        },
      },
      {
        runLocal: fakeRunLocal,
        buildFixture,
        version: "2.0.0",
        judgeProbe: (provider) => provider === "antigravity",
        judgeGetProvider: fakeGetProvider(fakeJudge),
      },
    );
    expect(secondCode).toBe(0);
    expect(baselineCalls.length).toBe(16);
    expect(fakeJudge.requests.length).toBe(firstRequests);
    expect(secondOut.stdout).toContain("cached 16");
    expect(secondOut.stdout).toContain("EVAL COMPARE");
  });

  test("judge budget stops the run and crashed judge calls count against the budget", async () => {
    const repo = runRepo();
    const home = temp();
    const env = judgeEnv(home);
    const fakeJudge = new FakeJudge((request) => {
      const prompt = typeof request.prompt === "string" ? request.prompt : "";
      const bugsJson = prompt.split("Known bugs:\n")[1]?.split("\n\n")[0] ?? "[]";
      const parsedBugs = JSON.parse(bugsJson) as { id: string }[];
      return okResult(
        {
          bug_matches: parsedBugs.map((bug) => ({
            bug_id: bug.id,
            caught: false,
            matched_finding_index: null,
            rationale: "no",
          })),
        },
        { costUsd: 0.05, model: "gemini-4-neon" },
      );
    });
    const code = await runEvalMatrix(
      runOptions(repo, { runs: 1, budget: 0.13 }),
      repo.dir,
      env,
      { stdout: () => {}, stderr: () => {} },
      {
        runLocal: async (_args, _dir, _env, _io, deps) => {
          deps?.onResult?.({
            result: makeResult([], 0.01, 10),
            resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
            actualProviders: { primary: "opencode-free" },
            exitCode: 0,
          });
          return 0;
        },
        buildFixture: (repoDir, baseSha, headSha, git) => buildZeroLeakFixture(repoDir, baseSha, headSha, git),
        version: "2.0.0",
        judgeProbe: (provider) => provider === "antigravity",
        judgeGetProvider: fakeGetProvider(fakeJudge),
      },
    );
    expect(code).toBe(0);
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const runs = db.query("SELECT * FROM eval_runs").all() as { status: string }[];
      expect(runs[0]!.status).toBe("budget_stopped");
    } finally {
      db.close();
    }

    const crashRepo = realRepo();
    const crashHome = temp();
    const crashDb = openEvalDatabase(evalDatabasePath(join(crashHome, ".wachiman")));
    try {
      const insert = crashDb
        .query(
          `INSERT INTO eval_case_cache
             (repo_key, case_id, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("repo", "bug-1", "base", "head", "fp", "2.0.0", 1, "complete", "now", "now");
      const crashing = new FakeJudge(() => {
        throw new Error("provider crashed");
      });
      const outcome = await judgeCaseFindings({
        db: crashDb,
        cacheId: Number(insert.lastInsertRowid),
        caseInfo: bugCase,
        findings,
        headSnapshotDir: temp("wachiman-eval-snapshot-"),
        repoDir: crashRepo,
        judge: { provider: "antigravity", model: "gemini-4-neon", sameFamily: false },
        env: judgeEnv(crashHome),
        budgetRemainingUsd: 0.3,
        getProvider: fakeGetProvider(crashing),
      });
      expect(outcome.error).toContain("provider crashed");
      expect(outcome.costUsd).toBe(0.3);
      expect(outcome.costKnown).toBe(false);
    } finally {
      crashDb.close();
    }
  });

  test("--no-judge skips judging and still prints the summary", async () => {
    const repo = runRepo();
    const home = temp();
    const env = judgeEnv(home);
    let judgeCalls = 0;
    const code = await runEvalMatrix(
      runOptions(repo, { noJudge: true, runs: 1 }),
      repo.dir,
      env,
      { stdout: () => {}, stderr: () => {} },
      {
        runLocal: async (_args, _dir, _env, _io, deps) => {
          deps?.onResult?.({
            result: makeResult([], 0.01, 10),
            resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
            actualProviders: { primary: "opencode-free" },
            exitCode: 0,
          });
          return 0;
        },
        buildFixture: (repoDir, baseSha, headSha, git) => buildZeroLeakFixture(repoDir, baseSha, headSha, git),
        version: "2.0.0",
        judgeGetProvider: (() => {
          judgeCalls++;
          throw new Error("judge provider must not be loaded with --no-judge");
        }) as unknown as typeof import("../providers").getProvider,
      },
    );
    expect(code).toBe(0);
    expect(judgeCalls).toBe(0);
  });
});
