import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../config";
import { spawnGit } from "../evidence";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { runEvalCommand } from "./command";
import { mineEvalCandidates } from "./mine";
import { defaultEvalSuitePath, loadEvalSuite } from "./suite";

afterAll(() => {
  removeTempRepos();
});

function simpleBugRepo(): { dir: string; intro: string; fix: string } {
  const dir = emptyRepo();
  commit(dir, { "src/calc.ts": "export function one() {\n  return 1;\n}\n" }, "base");
  const intro = commit(
    dir,
    { "src/calc.ts": "export function one() {\n  return 1;\n}\nexport function divide(value: number) {\n  return value / 0;\n}\n" },
    "feat: add divide",
  );
  const fix = commit(
    dir,
    { "src/calc.ts": "export function one() {\n  return 1;\n}\nexport function divide(value: number) {\n  return value;\n}\n" },
    "fix: divide by zero",
  );
  return { dir, intro, fix };
}

function ios() {
  let stdout = "";
  let stderr = "";
  return {
    io: { stdout: (text: string) => (stdout += text), stderr: (line: string) => (stderr += line) },
    read: () => ({ stdout, stderr }),
  };
}

describe("mineEvalCandidates", () => {
  test("blames a fix back to the introducing commit", () => {
    const { dir, intro, fix } = simpleBugRepo();
    const result = mineEvalCandidates(dir, { limit: 5, maxHealthy: 0 }, spawnGit);
    expect(result.suite.format).toBe("wachiman.eval-cases/1");
    expect(result.suite.cases).toHaveLength(1);
    const bugCase = result.suite.cases[0]!;
    expect(bugCase.kind).toBe("bug");
    expect(bugCase.head).toBe(intro);
    expect(bugCase.fixCommit).toBe(fix);
    expect(bugCase.bugs).toHaveLength(1);
    expect(bugCase.bugs![0]!.files).toEqual(["src/calc.ts"]);
    expect(result.stats.scannedFixes).toBe(1);
    expect(result.stats.focusedFixes).toBe(1);
    expect(result.stats.minedBugCases).toBe(1);
    expect(result.stats.skippedOmissionFixes).toBe(0);
  });

  test("skips pure-addition omission fixes instead of misblaming them", () => {
    const dir = emptyRepo();
    commit(dir, { "src/guard.ts": "export function read(x: unknown) {\n  return x;\n}\n" }, "base");
    const fix = commit(
      dir,
      { "src/guard.ts": "export function read(x: unknown) {\n  if (x === null) return undefined;\n  return x;\n}\n" },
      "fix: add missing null guard",
    );
    const result = mineEvalCandidates(dir, { limit: 5, maxHealthy: 0 }, spawnGit);
    expect(result.stats.minedBugCases).toBe(0);
    expect(result.stats.skippedOmissionFixes).toBe(1);
    expect(result.skipped).toEqual([
      { sha: fix, subject: "fix: add missing null guard", reason: "pure addition (omission fix; blame unreliable)" },
    ]);
    expect(result.suite.cases).toEqual([]);
  });

  test("traces blame through a file rename with -M", () => {
    const dir = emptyRepo();
    commit(dir, { "README.md": "# demo\n" }, "base");
    const intro = commit(dir, { "src/old.ts": "export function value() {\n  return 1;\n}\n" }, "feat: add value");
    git(dir, "mv", "src/old.ts", "src/new.ts");
    commit(dir, {}, "refactor: rename value module");
    const fix = commit(dir, { "src/new.ts": "export function value() {\n  return 2;\n}\n" }, "fix: correct value result");
    const result = mineEvalCandidates(dir, { limit: 5, maxHealthy: 0 }, spawnGit);
    expect(result.suite.cases).toHaveLength(1);
    const bugCase = result.suite.cases[0]!;
    expect(bugCase.head).toBe(intro);
    expect(bugCase.fixCommit).toBe(fix);
    expect(bugCase.bugs).toHaveLength(1);
  });

  test("merges two fixes blaming the same introducing commit into one case with two bugs", () => {
    const dir = emptyRepo();
    commit(dir, { "src/ops.ts": "export const base = 0;\n" }, "base");
    const intro = commit(
      dir,
      {
        "src/ops.ts": "export const base = 0;\nexport function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 2;\n}\n",
      },
      "feat: add alpha and beta",
    );
    const fix1 = commit(
      dir,
      {
        "src/ops.ts": "export const base = 0;\nexport function alpha() {\n  return 10;\n}\nexport function beta() {\n  return 2;\n}\n",
      },
      "fix: correct alpha",
    );
    const fix2 = commit(
      dir,
      {
        "src/ops.ts": "export const base = 0;\nexport function alpha() {\n  return 10;\n}\nexport function beta() {\n  return 20;\n}\n",
      },
      "fix: correct beta",
    );
    const result = mineEvalCandidates(dir, { limit: 5, maxHealthy: 0 }, spawnGit);
    expect(result.stats.minedBugCases).toBe(1);
    expect(result.suite.cases).toHaveLength(1);
    const bugCase = result.suite.cases[0]!;
    expect(bugCase.head).toBe(intro);
    expect(bugCase.bugs).toHaveLength(2);
    const descriptions = bugCase.bugs!.map((bug) => bug.description).join("\n");
    expect(descriptions).toContain(fix1.slice(0, 7));
    expect(descriptions).toContain(fix2.slice(0, 7));
  });

  test("selects size-matched healthy controls and excludes fix and introducing commits", () => {
    const dir = emptyRepo();
    const baseLines = Array.from({ length: 20 }, (_, i) => `export const base${i} = ${i};`).join("\n") + "\n";
    const base = commit(dir, { "src/base.ts": baseLines }, "base import");
    const intro = commit(dir, { "src/bug.ts": "export function buggy() {\n  return 0;\n}\n" }, "feat: add helper");
    const fix = commit(dir, { "src/bug.ts": "export function buggy() {\n  return 1;\n}\n" }, "fix: correct buggy helper");
    const healthy = commit(dir, { "src/small.ts": "export const small = 1;\nexport const small2 = 2;\n" }, "chore: add small module");
    const bigLines = Array.from({ length: 10 }, (_, i) => `export const big${i} = ${i};`).join("\n") + "\n";
    const big = commit(dir, { "src/big.ts": bigLines }, "chore: add big module");
    commit(dir, { "README.md": "# docs\n" }, "docs: add readme");
    const result = mineEvalCandidates(dir, { limit: 5, maxHealthy: 5 }, spawnGit);
    expect(result.stats.minedBugCases).toBe(1);
    expect(result.stats.minedHealthyCases).toBe(1);
    const healthyCases = result.suite.cases.filter((item) => item.kind === "healthy");
    expect(healthyCases).toHaveLength(1);
    expect(healthyCases[0]!.head).toBe(healthy);
    expect(healthyCases[0]!.note?.toLowerCase()).toContain("no known bug");
    expect(healthyCases[0]!.note?.toLowerCase()).toContain("upper bound");
    const healthyHeads = healthyCases.map((item) => item.head);
    expect(healthyHeads).not.toContain(fix);
    expect(healthyHeads).not.toContain(intro);
    expect(healthyHeads).not.toContain(big);
    expect(healthyHeads).not.toContain(base);
  });
});

describe("mine command", () => {
  test("--write creates cases.json, refuses overwrite without --force, and the file passes loadEvalSuite", async () => {
    const { dir } = simpleBugRepo();
    const env = { PATH: process.env.PATH ?? "", HOME: dir };
    const firstIo = ios();
    expect(await runEvalCommand(["mine", "--limit", "5", "--max-healthy", "0", "--write"], dir, env, firstIo.io)).toBe(0);
    const suitePath = defaultEvalSuitePath(dir);
    expect(existsSync(suitePath)).toBe(true);
    const raw = readFileSync(suitePath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw).toContain("\n  ");
    const suite = loadEvalSuite(suitePath);
    expect(suite.cases.some((item) => item.kind === "bug")).toBe(true);

    await expect(runEvalCommand(["mine", "--limit", "5", "--max-healthy", "0", "--write"], dir, env, ios().io)).rejects.toThrow(UsageError);
    expect(await runEvalCommand(["mine", "--limit", "5", "--max-healthy", "0", "--write", "--force"], dir, env, ios().io)).toBe(0);

    const alt = join(dir, "custom-suite.json");
    expect(await runEvalCommand(["mine", "--limit", "5", "--max-healthy", "0", "--write", "--out", alt], dir, env, ios().io)).toBe(0);
    expect(loadEvalSuite(alt).cases.length).toBeGreaterThan(0);

    const jsonIo = ios();
    expect(await runEvalCommand(["mine", "--limit", "5", "--max-healthy", "0", "--format", "json"], dir, env, jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.read().stdout) as { stats: { minedBugCases: number }; suite: { cases: unknown[] } };
    expect(parsed.stats.minedBugCases).toBe(1);
    expect(parsed.suite.cases.length).toBeGreaterThan(0);
  });

  test("excludes older fix commits from healthy controls even beyond scanLimit", () => {
    const dir = emptyRepo();
    commit(dir, { "src/base.ts": Array.from({ length: 10 }, (_, i) => `export const b${i} = ${i};`).join("\n") + "\n" }, "base import");
    const oldFix = commit(dir, { "src/old.ts": "export const oldA = 1;\nexport const oldB = 2;\n" }, "fix: old bug");
    commit(dir, { "src/bug.ts": "export function buggy() {\n  return 0;\n}\n" }, "feat: add helper");
    commit(dir, { "src/bug.ts": "export function buggy() {\n  return 1;\n}\n" }, "fix: new bug");
    const result = mineEvalCandidates(dir, { limit: 5, scanLimit: 1, maxHealthy: 5 }, spawnGit);
    expect(result.stats.minedBugCases).toBe(1);
    const healthyHeads = result.suite.cases.filter((item) => item.kind === "healthy").map((item) => item.head);
    expect(healthyHeads).not.toContain(oldFix);
  });

  test("rejects an invalid --since ref instead of mining an empty window", async () => {
    const { dir } = simpleBugRepo();
    const env = { PATH: process.env.PATH ?? "", HOME: dir };
    await expect(runEvalCommand(["mine", "--since", "origin/mian"], dir, env, ios().io)).rejects.toThrow(UsageError);
  });

  test("--write does not create an empty suite when nothing was mined", async () => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
    const env = { PATH: process.env.PATH ?? "", HOME: dir };
    const captured = ios();
    expect(await runEvalCommand(["mine", "--write"], dir, env, captured.io)).toBe(0);
    expect(existsSync(defaultEvalSuitePath(dir))).toBe(false);
    expect(captured.read().stdout).toContain("not written");
  });

  test("holdout split triggers at 15 bug cases and stays dev-only below 15", () => {
    const small = emptyRepo();
    commit(small, { "src/base.ts": Array.from({ length: 10 }, (_, i) => `export const b${i} = ${i};`).join("\n") + "\n" }, "base");
    for (let i = 0; i < 5; i++) {
      commit(small, { [`src/m${i}.ts`]: `export const m${i} = compute();\n` }, `feat: add m${i}`);
      commit(small, { [`src/m${i}.ts`]: `export const m${i} = 0;\n` }, `fix: correct m${i}`);
    }
    const below = mineEvalCandidates(small, { limit: 20, maxHealthy: 0 }, spawnGit);
    expect(below.stats.minedBugCases).toBe(5);
    expect(below.stats.holdoutBugCases).toBe(0);
    expect(below.suite.cases.every((item) => item.split === "dev")).toBe(true);
    expect(below.notice).toContain("15");
    expect(below.notice).toContain("holdout");

    const big = emptyRepo();
    const baseFiles: Record<string, string> = {
      "src/base.ts": Array.from({ length: 10 }, (_, i) => `export const b${i} = ${i};`).join("\n") + "\n",
      "src/h.ts": "export const h = 0;\n",
    };
    commit(big, baseFiles, "base");
    for (let i = 0; i < 15; i++) {
      commit(big, { [`src/m${i}.ts`]: `export const m${i} = compute();\n` }, `feat: add m${i}`);
      commit(big, { [`src/m${i}.ts`]: `export const m${i} = 0;\n` }, `fix: correct m${i}`);
    }
    for (let i = 1; i <= 6; i++) {
      commit(big, { "src/h.ts": `export const h = ${i};\n` }, `chore: tune h ${i}`);
    }
    const result = mineEvalCandidates(big, { limit: 20 }, spawnGit);
    expect(result.stats.minedBugCases).toBe(15);
    expect(result.stats.holdoutBugCases).toBe(5);
    const bugCases = result.suite.cases.filter((item) => item.kind === "bug");
    expect(bugCases.filter((item) => item.split === "holdout")).toHaveLength(5);
    expect(bugCases.filter((item) => item.split === "dev")).toHaveLength(10);
    const healthy = result.suite.cases.filter((item) => item.kind === "healthy");
    expect(healthy).toHaveLength(6);
    expect(healthy.filter((item) => item.split === "holdout")).toHaveLength(2);
    expect(result.notice).toBeUndefined();
  }, 30_000);
});
