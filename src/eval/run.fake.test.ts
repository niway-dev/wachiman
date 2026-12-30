import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineConfig } from "../config";
import { UsageError } from "../config";
import type { ReviewResult } from "../formats";
import { runLocal, type LocalArgs, type LocalDeps, type LocalResultInfo } from "../local";
import { entryId } from "../memory/entries";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { buildZeroLeakFixture } from "./fixture";
import { runEvalCommand } from "./command";
import { runEvalMatrix, type EvalRunDeps, type EvalRunOptions } from "./run";
import { evalDatabasePath, openEvalDatabase, type EvalCaseCacheRow, type EvalRunRow } from "./store";
import { EVAL_CASES_FORMAT, type ArmSpec } from "./types";

const temps: string[] = [];
const tempDir = (prefix = "wachiman-eval-run-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface EvalRepo {
  dir: string;
  base: string;
  head1: string;
  head2: string;
  suitePath: string;
}

function makeRepo(): EvalRepo {
  const dir = emptyRepo();
  const base = commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
  git(dir, "switch", "-q", "-c", "case-one");
  const head1 = commit(dir, { "src/a.ts": "export const a = 2;\n" }, "bug head");
  git(dir, "switch", "-q", "main");
  git(dir, "switch", "-q", "-c", "case-two");
  const head2 = commit(dir, { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" }, "healthy head");
  git(dir, "switch", "-q", "main");
  const evalDir = join(dir, ".wachiman", "eval");
  mkdirSync(evalDir, { recursive: true });
  const suitePath = join(evalDir, "cases.json");
  writeFileSync(
    suitePath,
    JSON.stringify(
      {
        format: EVAL_CASES_FORMAT,
        cases: [
          {
            id: "bug-1",
            kind: "bug",
            head: head1,
            base,
            fixCommit: head2,
            split: "dev",
            bugs: [{ id: "bug-a", description: "missing guard", files: ["src/a.ts"] }],
          },
          { id: "healthy-1", kind: "healthy", head: head2, base, split: "dev" },
          { id: "holdout-1", kind: "healthy", head: head2, base, split: "holdout" },
        ],
      },
      null,
      2,
    ),
  );
  return { dir, base, head1, head2, suitePath };
}

function testEnv(home: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmpdir(),
    WACHIMAN_HOME: join(home, ".wachiman"),
    OPENCODE_API_KEY: "test-key",
    WACHIMAN_HISTORY: "1",
    WACHIMAN_MODEL: "ambient-model",
    WACHIMAN_EXP_ONE_READER: "1",
  };
}

const armA: ArmSpec = { name: "arm-a", provider: "opencode-free", model: "free-model", effort: "low", verify: false };
const armB: ArmSpec = {
  name: "arm-b",
  provider: "opencode",
  model: "opencode-go/deepseek-v4.1-flash",
  effort: "high",
  verify: false,
};

function options(repo: EvalRepo, overrides: Partial<EvalRunOptions> = {}): EvalRunOptions {
  return {
    suitePath: repo.suitePath,
    arms: [armA, armB],
    split: "dev",
    runs: 1,
    budget: 10,
    dryRun: false,
    noCache: false,
    noJudge: true,
    format: "terminal",
    ...overrides,
  };
}

function makeResult(
  input: {
    stop?: "complete" | "quota" | "budget" | "error";
    partial?: boolean;
    cost?: number;
    calls?: number;
    durationMs?: number;
    findings?: { severity: string; title?: string }[];
    reviewed?: string[];
  } = {},
): ReviewResult {
  const reviewed = input.reviewed ?? ["src/a.ts"];
  return {
    format: "wachiman.review-result/2",
    change: { kind: "branch", describe: "r", repository: { name: "r" }, base: { sha: "b" }, head: { sha: "h" } },
    engine: { version: "0" },
    provider: { name: "opencode-free", model: "m" },
    coverage: { expected: reviewed, reviewed, skipped: [], excluded: 0, partial: input.partial ?? false },
    findings: input.findings ?? [],
    contracts: [],
    summary: "ok",
    batches: [],
    threadReplies: [],
    instructionChanges: { files: [], baseSha: "b" },
    execution: {
      costUsdEstimate: input.cost ?? 0.01,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      calls: input.calls ?? 1,
      callsWithOutput: 1,
      turns: 1,
      durationMs: input.durationMs ?? 5,
      stop: input.stop ?? "complete",
      notices: [],
    },
  } as unknown as ReviewResult;
}

function makeResultInfo(result: ReviewResult, exitCode = 0): LocalResultInfo {
  return {
    result,
    resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
    actualProviders: { primary: "opencode-free" },
    exitCode,
  };
}

interface Harness {
  io: { stdout: string; stderr: string };
  fixtureCalls: { baseSha: string | null; headSha: string }[];
  fixtureCase: Map<string, string>;
  buildFixture: NonNullable<EvalRunDeps["buildFixture"]>;
}

function makeHarness(repo: EvalRepo): Harness {
  const harness: Harness = {
    io: { stdout: "", stderr: "" },
    fixtureCalls: [],
    fixtureCase: new Map(),
    buildFixture: (repoDir, baseSha, headSha, git) => {
      harness.fixtureCalls.push({ baseSha, headSha });
      const built = buildZeroLeakFixture(repoDir, baseSha, headSha, git);
      harness.fixtureCase.set(built.dir, headSha === repo.head1 ? "bug-1" : "healthy-1");
      return built;
    },
  };
  return harness;
}

const ioOf = (harness: Harness) => ({
  stdout: (text: string) => {
    harness.io.stdout += text;
  },
  stderr: (line: string) => {
    harness.io.stderr += `${line}\n`;
  },
});

describe("runEvalMatrix --dry-run", () => {
  test("prints the matrix summary with zero provider calls, zero fixtures and no database write", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    let calls = 0;
    const fake: typeof runLocal = async () => {
      calls++;
      throw new Error("runLocal must not be called in --dry-run");
    };
    const code = await runEvalMatrix(options(repo, { dryRun: true }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
    });
    expect(code).toBe(0);
    expect(calls).toBe(0);
    expect(harness.fixtureCalls).toHaveLength(0);
    expect(existsSync(evalDatabasePath(join(home, ".wachiman")))).toBe(false);
    expect(harness.io.stdout).toContain("matrix: 2 case(s) × 2 arm(s) × 1 run(s) = 4 cell(s)");
    expect(harness.io.stdout).toContain("split: dev");
    expect(harness.io.stdout).toContain("cached: 0");
    expect(harness.io.stdout).toContain("pending: 4");
    expect(harness.io.stdout).toContain("budget ceiling: $10.00");
  });
});

describe("runEvalMatrix live with a fake runner", () => {
  test("interleaves runs, reuses one fixture per case, passes evalMode/context and stores full results", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const calls: string[] = [];
    const seenEnv: Record<string, string | undefined>[] = [];
    const seenDeps: (LocalDeps | undefined)[] = [];
    const seenArgs: LocalArgs[] = [];
    const seenContext: unknown[] = [];
    const fake: typeof runLocal = async (args, dir, cellEnv, _io, deps, context) => {
      const caseId = harness.fixtureCase.get(dir) ?? "unknown";
      calls.push(`${caseId}:${String(cellEnv.WACHIMAN_PROVIDER)}`);
      seenEnv.push(cellEnv);
      seenDeps.push(deps);
      seenArgs.push(args);
      seenContext.push(context);
      deps?.onResult?.({
        result: makeResult({
          cost: 0.01,
          findings: [
            { severity: "blocker", title: "b" },
            { severity: "consider", title: "c" },
          ],
        }),
        resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
        actualProviders: { primary: String(cellEnv.WACHIMAN_PROVIDER) },
        exitCode: 0,
      });
      return 0;
    };

    const code = await runEvalMatrix(options(repo, { runs: 2 }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(calls).toEqual([
      "bug-1:opencode-free",
      "bug-1:opencode",
      "healthy-1:opencode-free",
      "healthy-1:opencode",
      "bug-1:opencode-free",
      "bug-1:opencode",
      "healthy-1:opencode-free",
      "healthy-1:opencode",
    ]);
    expect(harness.fixtureCalls).toHaveLength(2);
    expect(harness.fixtureCalls.map((f) => f.headSha).sort()).toEqual([repo.head1, repo.head2].sort());
    for (const deps of seenDeps) expect(deps?.evalMode).toBeDefined();
    for (const context of seenContext) expect(context).toEqual({ command: "eval", repoDir: repo.dir });
    for (const cellEnv of seenEnv) {
      expect(Number(cellEnv.WACHIMAN_BUDGET_USD)).toBeLessThanOrEqual(10);
      expect(cellEnv.WACHIMAN_HISTORY).toBeUndefined();
      expect(cellEnv.WACHIMAN_EXP_ONE_READER).toBeUndefined();
    }
    expect(seenEnv[0]!.WACHIMAN_BUDGET_USD).toBe("10");
    expect(seenEnv[1]!.WACHIMAN_BUDGET_USD).toBe("9.99");
    expect(seenEnv[0]!.WACHIMAN_MODEL).toBe("free-model");
    expect(seenEnv[1]!.WACHIMAN_MODEL).toBe("opencode-go/deepseek-v4.1-flash");
    expect(seenEnv[1]!.WACHIMAN_EFFORT).toBe("high");
    expect(seenArgs[0]!.base).toBeDefined();

    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    expect(existsSync(dbPath)).toBe(true);
    const db = openEvalDatabase(dbPath);
    try {
      const runs = db.query("SELECT * FROM eval_runs").all() as EvalRunRow[];
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "complete", split: "dev", runs_per_case: 2, total_cost_usd: 0.08 });
      expect((db.query("SELECT count(*) as n FROM eval_arm_runs").get() as { n: number }).n).toBe(2);
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(8);
      const cache = db.query("SELECT * FROM eval_case_cache ORDER BY id").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(8);
      expect(cache.every((row) => row.status === "complete" && row.full_coverage === 1)).toBe(true);
      expect(cache[0]).toMatchObject({ findings_count: 2, blocker_fix_count: 1, cost_known: 1, wachiman_version: "2.0.0" });
      expect(JSON.parse(cache[0]!.result_json!)).toMatchObject({ format: "wachiman.review-result/2" });
    } finally {
      db.close();
    }
    expect(harness.io.stdout).toContain("complete 8");
    expect(harness.io.stdout).toContain("spent: $0.0800 of $10.00");
  });

  test("cache hits skip model calls and fixtures on the second run, and --no-cache reruns", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    let calls = 0;
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      calls++;
      deps?.onResult?.({
        result: makeResult({ cost: 0.02 }),
        resolvedConfig: { provider: "opencode-free" } as unknown as EngineConfig,
        actualProviders: { primary: "opencode-free" },
        exitCode: 0,
      });
      return 0;
    };
    const opts = options(repo, { arms: [armA], runs: 1 });
    const deps: EvalRunDeps = { runLocal: fake, buildFixture: harness.buildFixture, version: "2.0.0" };

    expect(await runEvalMatrix(opts, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(calls).toBe(2);
    expect(harness.fixtureCalls).toHaveLength(2);

    harness.io.stdout = "";
    expect(await runEvalMatrix(opts, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(calls).toBe(2);
    expect(harness.fixtureCalls).toHaveLength(2);
    expect(harness.io.stdout).toContain("complete 2, not_measured 0, failed 0, cached 2");
    expect(harness.io.stdout).toContain("spent: $0.0000 of $10.00");

    harness.io.stdout = "";
    expect(await runEvalMatrix({ ...opts, dryRun: true }, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(harness.io.stdout).toContain("cached: 2");
    expect(harness.io.stdout).toContain("pending: 0");

    harness.io.stdout = "";
    expect(await runEvalMatrix({ ...opts, noCache: true }, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(calls).toBe(4);
    expect(harness.io.stdout).toContain("cached 0");
    expect(harness.io.stdout).toContain("spent: $0.0400 of $10.00");
  });

  test("quota and partial-coverage runs are stored as not_measured and are never cache hits", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    let calls = 0;
    const fake: typeof runLocal = async (_args, dir, _env, _io, deps) => {
      calls++;
      const caseId = harness.fixtureCase.get(dir);
      const result =
        caseId === "bug-1" ? makeResult({ stop: "quota", cost: 0.03 }) : makeResult({ stop: "complete", partial: true, cost: 0.04 });
      deps?.onResult?.(makeResultInfo(result));
      return 0;
    };
    const opts = options(repo, { arms: [armA] });
    const deps: EvalRunDeps = { runLocal: fake, buildFixture: harness.buildFixture, version: "2.0.0" };

    expect(await runEvalMatrix(opts, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(calls).toBe(2);
    expect(harness.io.stdout).toContain("complete 0, not_measured 2");
    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    const db = openEvalDatabase(dbPath);
    try {
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache.map((r) => r.status).sort()).toEqual(["not_measured", "not_measured"]);
      expect(cache.find((r) => r.case_id === "bug-1")).toMatchObject({ stop_reason: "quota", full_coverage: 0 });
      expect(cache.find((r) => r.case_id === "healthy-1")).toMatchObject({ stop_reason: "complete", full_coverage: 0 });
    } finally {
      db.close();
    }

    expect(await runEvalMatrix(opts, repo.dir, env, ioOf(harness), deps)).toBe(0);
    expect(calls).toBe(4);
  });

  test("stops gracefully as budget_stopped before the next uncached cell and caps WACHIMAN_BUDGET_USD", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const budgets: (string | undefined)[] = [];
    const fake: typeof runLocal = async (_args, _dir, cellEnv, _io, deps) => {
      budgets.push(cellEnv.WACHIMAN_BUDGET_USD);
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.03 })));
      return 0;
    };
    const opts = options(repo, { arms: [armA, armB], budget: 0.02 });
    const code = await runEvalMatrix(opts, repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(budgets).toEqual(["0.02"]);
    expect(harness.io.stdout).toContain("budget_stopped");
    expect(harness.io.stderr).toContain("budget cap reached");
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const run = db.query("SELECT * FROM eval_runs").get() as EvalRunRow;
      expect(run.status).toBe("budget_stopped");
      expect(run.total_cost_usd).toBeCloseTo(0.03);
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(1);
      expect((db.query("SELECT count(*) as n FROM eval_case_cache").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("stops the whole matrix on exit code 130 and records interrupted", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    let calls = 0;
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      calls++;
      deps?.onResult?.(makeResultInfo(makeResult({ stop: "complete" }), 130));
      return 130;
    };
    const code = await runEvalMatrix(options(repo), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(130);
    expect(calls).toBe(1);
    expect(harness.io.stdout).toContain(": interrupted");
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const run = db.query("SELECT * FROM eval_runs").get() as EvalRunRow;
      expect(run.status).toBe("interrupted");
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(1);
      expect(cache[0]!.status).toBe("not_measured");
    } finally {
      db.close();
    }
  });

  test("refuses a working-tree memory arm when the memory leaks a fix commit or future commit", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const memoryDir = join(repo.dir, ".wachiman", "memory");
    mkdirSync(memoryDir, { recursive: true });
    const rule = "always guard";
    const id = entryId({ kind: "convention", scope: "src/**", rule, why: "because" });
    writeFileSync(
      join(memoryDir, "index.md"),
      `# Memory\n\n### ${id} ${rule}\n\n- kind: convention\n- scope: src/**\n- rule: ${rule}\n- why: because\n- evidence:\n  - fixed in ${repo.head2}\n- added: 2026-12-01\n`,
    );
    let calls = 0;
    const fake: typeof runLocal = async () => {
      calls++;
      return 0;
    };
    await expect(
      runEvalMatrix(options(repo, { arms: [{ ...armA, memory: "working-tree" }], dryRun: true }), repo.dir, env, ioOf(harness), {
        runLocal: fake,
        buildFixture: harness.buildFixture,
      }),
    ).rejects.toThrow(UsageError);
    expect(calls).toBe(0);
    expect(existsSync(evalDatabasePath(join(home, ".wachiman")))).toBe(false);
  });

  test("marks a claimed cell failed when the fixture cannot be built, leaving nothing pending", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    let calls = 0;
    const fake: typeof runLocal = async () => {
      calls++;
      return 0;
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: () => {
        throw new Error("fixture boom");
      },
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(calls).toBe(0);
    expect(harness.io.stdout).toContain("failed 2");
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(2);
      expect(cache.every((row) => row.status === "failed" && row.stop_reason === "error")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("prompt roles beside and instead get distinct cache fingerprints and the prompt file is present during the call", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    writeFileSync(join(repo.dir, "review-prompt.md"), "Review carefully.\n");
    const beside: ArmSpec = {
      name: "beside",
      provider: "opencode-free",
      model: "free-model",
      verify: false,
      prompt: { file: "review-prompt.md", runs: "beside" },
    };
    const instead: ArmSpec = { ...beside, name: "instead", prompt: { file: "review-prompt.md", runs: "instead" } };
    const seenRoles: string[] = [];
    const fake: typeof runLocal = async (args, dir, _env, _io, deps) => {
      expect(args.prompt).toBeDefined();
      expect(readFileSync(join(dir, args.prompt!.file), "utf8")).toBe("Review carefully.\n");
      seenRoles.push(args.prompt!.runs);
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.01 })));
      return 0;
    };
    const code = await runEvalMatrix(options(repo, { arms: [beside, instead] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(seenRoles).toEqual(["beside", "instead", "beside", "instead"]);
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(4);
      expect(new Set(cache.map((row) => row.arm_fingerprint)).size).toBe(2);
      expect(cache.every((row) => row.status === "complete")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("warns instead of aborting when the run is deleted mid-matrix", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    let deleted = false;
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      if (!deleted) {
        deleted = true;
        const outside = openEvalDatabase(dbPath);
        try {
          outside.query("DELETE FROM eval_runs").run();
        } finally {
          outside.close();
        }
      }
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.01 })));
      return 0;
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(harness.io.stderr).toContain("could not record");
    const db = openEvalDatabase(dbPath);
    try {
      expect((db.query("SELECT count(*) as n FROM eval_runs").get() as { n: number }).n).toBe(0);
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(2);
      expect(cache.every((row) => row.status === "complete")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("hashes a settings prompt from the case base commit rather than the working tree", async () => {
    const dir = emptyRepo();
    const base = commit(
      dir,
      {
        "src/a.ts": "export const a = 1;\n",
        ".wachiman.yml": "prompt:\n  file: review.md\n  runs: instead\n",
        "review.md": "Base prompt.\n",
      },
      "base",
    );
    git(dir, "switch", "-q", "-c", "case-one");
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" }, "head");
    git(dir, "switch", "-q", "main");
    writeFileSync(join(dir, ".wachiman.yml"), "prompt:\n  file: review.md\n  runs: instead\n");
    writeFileSync(join(dir, "review.md"), "Working tree prompt.\n");
    const evalDir = join(dir, ".wachiman", "eval");
    mkdirSync(evalDir, { recursive: true });
    const suitePath = join(evalDir, "cases.json");
    writeFileSync(
      suitePath,
      JSON.stringify({ format: EVAL_CASES_FORMAT, cases: [{ id: "case-one", kind: "healthy", head, base, split: "dev" }] }),
    );
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.01 })));
      return 0;
    };
    const arm: ArmSpec = { ...armA, settings: "working-tree" };
    const fingerprintFor = async (workingTreePrompt: string) => {
      writeFileSync(join(dir, "review.md"), workingTreePrompt);
      const home = tempDir();
      const harness: Harness = {
        io: { stdout: "", stderr: "" },
        fixtureCalls: [],
        fixtureCase: new Map(),
        buildFixture: (repoDir, baseSha, headSha, gitRunner) => buildZeroLeakFixture(repoDir, baseSha, headSha, gitRunner),
      };
      const code = await runEvalMatrix(
        options({ dir, base, head1: head, head2: head, suitePath }, { arms: [arm] }),
        dir,
        testEnv(home),
        ioOf(harness),
        {
          runLocal: fake,
          buildFixture: harness.buildFixture,
          version: "2.0.0",
        },
      );
      expect(code).toBe(0);
      const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
      try {
        const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
        expect(cache).toHaveLength(1);
        return cache[0]!.arm_fingerprint;
      } finally {
        db.close();
      }
    };
    expect(await fingerprintFor("Working tree prompt A.\n")).toBe(await fingerprintFor("Working tree prompt B.\n"));
  });

  test("skips a reclaimed cell without linking it to the run and still counts its cost", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    let mutated = false;
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      if (!mutated) {
        mutated = true;
        const outside = openEvalDatabase(dbPath);
        try {
          outside.query("UPDATE eval_case_cache SET updated_at = 'reclaimed' WHERE status = 'pending'").run();
        } finally {
          outside.close();
        }
      }
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.02 })));
      return 0;
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(harness.io.stderr).toContain("was reclaimed or deleted; result not stored");
    expect(harness.io.stdout).toContain("complete 1, not_measured 0, failed 0, cached 0, skipped 1");
    expect(harness.io.stdout).toContain("spent: $0.0400 of $10.00");
    const db = openEvalDatabase(dbPath);
    try {
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("counts the cost of a failed cell that produced a result toward the budget", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.05 })));
      throw new Error("runner boom");
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(harness.io.stdout).toContain("complete 0, not_measured 0, failed 2, cached 0, skipped 0");
    expect(harness.io.stdout).toContain("spent: $0.1000 of $10.00");
    const db = openEvalDatabase(evalDatabasePath(join(home, ".wachiman")));
    try {
      const run = db.query("SELECT * FROM eval_runs").get() as EvalRunRow;
      expect(run.total_cost_usd).toBeCloseTo(0.1);
      const cache = db.query("SELECT * FROM eval_case_cache").all() as EvalCaseCacheRow[];
      expect(cache).toHaveLength(2);
      expect(cache.every((row) => row.status === "failed" && row.cost_usd === 0.05)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("skips a failed cell whose claim was lost and still counts its cost", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    let mutated = false;
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      if (!mutated) {
        mutated = true;
        const outside = openEvalDatabase(dbPath);
        try {
          outside.query("UPDATE eval_case_cache SET updated_at = 'reclaimed' WHERE status = 'pending'").run();
        } finally {
          outside.close();
        }
      }
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.03 })));
      throw new Error("runner boom");
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(0);
    expect(harness.io.stdout).toContain("complete 0, not_measured 0, failed 1, cached 0, skipped 1");
    expect(harness.io.stdout).toContain("spent: $0.0600 of $10.00");
    const db = openEvalDatabase(dbPath);
    try {
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("skips an interrupted cell whose claim was lost and still counts its cost", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    const dbPath = evalDatabasePath(join(home, ".wachiman"));
    const fake: typeof runLocal = async (_args, _dir, _env, _io, deps) => {
      const outside = openEvalDatabase(dbPath);
      try {
        outside.query("UPDATE eval_case_cache SET updated_at = 'reclaimed' WHERE status = 'pending'").run();
      } finally {
        outside.close();
      }
      deps?.onResult?.(makeResultInfo(makeResult({ cost: 0.04 }), 130));
      return 130;
    };
    const code = await runEvalMatrix(options(repo, { arms: [armA] }), repo.dir, env, ioOf(harness), {
      runLocal: fake,
      buildFixture: harness.buildFixture,
      version: "2.0.0",
    });
    expect(code).toBe(130);
    expect(harness.io.stdout).toContain("complete 0, not_measured 0, failed 0, cached 0, skipped 1");
    expect(harness.io.stdout).toContain("spent: $0.0400 of $10.00");
    const db = openEvalDatabase(dbPath);
    try {
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });

  test("rejects --older-than above 36500 days", async () => {
    const repo = makeRepo();
    const home = tempDir();
    const env = testEnv(home);
    const harness = makeHarness(repo);
    await expect(runEvalCommand(["delete", "--older-than", "36501"], repo.dir, env, ioOf(harness))).rejects.toThrow(UsageError);
  });
});
