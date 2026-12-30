import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { entryId } from "../memory/entries";
import { commit, emptyRepo, removeTempRepos } from "../../test/support/temp-repo";
import { checkTemporalLeakage, loadEvalSuite } from "./suite";
import { EVAL_CASES_FORMAT, type EvalSuite } from "./types";

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-suite-"));
  return dir;
};
const temps: string[] = [];
const scratch = () => {
  const dir = temp();
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSuite(content: unknown): string {
  const dir = scratch();
  const path = join(dir, "cases.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}

const validSuite = {
  format: EVAL_CASES_FORMAT,
  cases: [
    {
      id: "bug-1",
      kind: "bug",
      head: "abc1234",
      base: "0000000",
      fixCommit: "def5678",
      pr: 42,
      bugs: [{ id: "b1", description: "missing null check", files: ["src/a.ts"], minSeverity: "fix" }],
      note: "from history",
    },
    { id: "healthy-1", kind: "healthy", head: "abc1234" },
  ],
};

describe("loadEvalSuite", () => {
  test("loads a valid suite, defaults split to dev and keeps declared fields", () => {
    const suite = loadEvalSuite(writeSuite(validSuite));
    expect(suite.format).toBe(EVAL_CASES_FORMAT);
    expect(suite.cases).toHaveLength(2);
    expect(suite.cases[0]).toMatchObject({
      id: "bug-1",
      kind: "bug",
      head: "abc1234",
      base: "0000000",
      fixCommit: "def5678",
      pr: 42,
      split: "dev",
      bugs: [{ id: "b1", description: "missing null check", files: ["src/a.ts"], minSeverity: "fix" }],
      note: "from history",
    });
    expect(suite.cases[1]!.split).toBe("dev");
    expect(suite.cases[1]!.bugs).toBeUndefined();
  });

  test("accepts positive integer and numeric string pull request references", () => {
    for (const pr of [42, "42", "#42"]) {
      const suite = loadEvalSuite(writeSuite({ format: EVAL_CASES_FORMAT, cases: [{ id: "h", kind: "healthy", head: "a", pr }] }));
      expect(suite.cases[0]!.pr).toBe(pr);
    }
  });

  test("rejects pull request references with leading zeros", () => {
    for (const pr of ["0", "#0", "00", "042", "#042"]) {
      const content = { format: EVAL_CASES_FORMAT, cases: [{ id: "h", kind: "healthy", head: "a", pr }] };
      expect(() => loadEvalSuite(writeSuite(content))).toThrow(UsageError);
    }
  });

  test("keeps holdout split and rejects bad structure with UsageError", () => {
    const path = writeSuite({
      ...validSuite,
      cases: [{ id: "h", kind: "healthy", head: "abc", split: "holdout" }],
    });
    expect(loadEvalSuite(path).cases[0]!.split).toBe("holdout");

    const bad = [
      { format: "other", cases: [] },
      { format: EVAL_CASES_FORMAT, cases: "nope" },
      {
        format: EVAL_CASES_FORMAT,
        cases: [
          { id: "x", kind: "healthy", head: "a" },
          { id: "x", kind: "healthy", head: "b" },
        ],
      },
      { format: EVAL_CASES_FORMAT, cases: [{ id: "x", kind: "bug", head: "a" }] },
      { format: EVAL_CASES_FORMAT, cases: [{ id: "x", kind: "bug", head: "a", bugs: [] }] },
      { format: EVAL_CASES_FORMAT, cases: [{ id: "x", kind: "healthy", head: "a", bugs: [{ id: "b", description: "d" }] }] },
      { format: EVAL_CASES_FORMAT, cases: [{ id: "x", kind: "bug", head: "", bugs: [{ id: "b", description: "d" }] }] },
      { format: EVAL_CASES_FORMAT, cases: [{ id: "x", kind: "bug", head: "a", split: "train", bugs: [{ id: "b", description: "d" }] }] },
      {
        format: EVAL_CASES_FORMAT,
        cases: [
          {
            id: "x",
            kind: "bug",
            head: "a",
            bugs: [
              { id: "b", description: "d" },
              { id: "b", description: "e" },
            ],
          },
        ],
      },
      {
        format: EVAL_CASES_FORMAT,
        cases: [{ id: "x", kind: "bug", head: "a", bugs: [{ id: "b", description: "d", minSeverity: "low" }] }],
      },
    ];
    for (const content of bad) expect(() => loadEvalSuite(writeSuite(content))).toThrow(UsageError);
    expect(() => loadEvalSuite(join(scratch(), "missing.json"))).toThrow(UsageError);
  });
});

describe("checkTemporalLeakage", () => {
  function repoWithHistory() {
    const dir = emptyRepo();
    const base = commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" }, "introduce bug");
    const fixCommit = commit(dir, { "src/a.ts": "export const a = 3;\n" }, "fix bug");
    return { dir, base, head, fixCommit };
  }

  function memoryEntry(rule: string, evidence: string, id: string): string {
    return `# Memory\n\n### ${id} ${rule}\n\n- kind: convention\n- scope: src/**\n- rule: ${rule}\n- why: because\n- evidence:\n  - ${evidence}\n- added: 2026-12-01\n`;
  }

  test("refuses a case when working-tree memory cites its fix commit, a later commit, or its pull request", () => {
    const { dir, base, head, fixCommit } = repoWithHistory();
    const memoryDir = scratch();
    const id = entryId({ kind: "convention", scope: "src/**", rule: "r", why: "because" });
    writeFileSync(join(memoryDir, "index.md"), memoryEntry("r", `fixed in ${fixCommit.slice(0, 10)}, pull request 42`, id));
    const suite: EvalSuite = {
      format: EVAL_CASES_FORMAT,
      cases: [{ id: "c1", kind: "healthy", head, base, fixCommit, pr: 42, split: "dev" }],
    };
    const result = checkTemporalLeakage(dir, suite, memoryDir);
    expect(result.leakedCaseIds).toEqual(["c1"]);
    expect(result.details.length).toBeGreaterThan(0);
    expect(result.details.join("\n")).toContain("fix commit");
    expect(result.details.join("\n")).toContain("pull request 42");
  });

  test("allows ancestor commits and ignores archive.md entries", () => {
    const { dir, base, head, fixCommit } = repoWithHistory();
    const memoryDir = scratch();
    const id = entryId({ kind: "convention", scope: "src/**", rule: "old rule", why: "because" });
    writeFileSync(join(memoryDir, "index.md"), memoryEntry("old rule", `introduced in ${base}`, id));
    const archiveId = entryId({ kind: "convention", scope: "src/**", rule: "archive", why: "because" });
    writeFileSync(join(memoryDir, "archive.md"), memoryEntry("archive", `fixed in ${fixCommit}`, archiveId));
    const suite: EvalSuite = {
      format: EVAL_CASES_FORMAT,
      cases: [{ id: "c1", kind: "healthy", head, base, fixCommit, split: "dev" }],
    };
    expect(checkTemporalLeakage(dir, suite, memoryDir).leakedCaseIds).toEqual([]);
  });

  test("refuses a commit strictly after head even when it is not the declared fixCommit", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "a.txt": "base\n" }, "base");
    const head = commit(dir, { "a.txt": "head\n" }, "head");
    const later = commit(dir, { "a.txt": "later\n" }, "later");
    const memoryDir = scratch();
    const id = entryId({ kind: "convention", scope: "src/**", rule: "r", why: "because" });
    writeFileSync(join(memoryDir, "index.md"), memoryEntry("r", `see ${later}`, id));
    const suite: EvalSuite = {
      format: EVAL_CASES_FORMAT,
      cases: [{ id: "c1", kind: "healthy", head, base, split: "dev" }],
    };
    const result = checkTemporalLeakage(dir, suite, memoryDir);
    expect(result.leakedCaseIds).toEqual(["c1"]);
    expect(result.details.join("\n")).toContain("after head");
  });

  test("matches pull/N, pr-N and pr: N references", () => {
    const { dir, base, head } = repoWithHistory();
    const id = entryId({ kind: "convention", scope: "src/**", rule: "r", why: "because" });
    for (const evidence of ["see /pull/42", "fixed in pr-42", "fixed in pr: 42"]) {
      const memoryDir = scratch();
      writeFileSync(join(memoryDir, "index.md"), memoryEntry("r", evidence, id));
      const suite: EvalSuite = {
        format: EVAL_CASES_FORMAT,
        cases: [{ id: "c1", kind: "healthy", head, base, pr: 42, split: "dev" }],
      };
      expect(checkTemporalLeakage(dir, suite, memoryDir).leakedCaseIds).toEqual(["c1"]);
    }
  });

  test("matches zero-padded pull request references after normalizing", () => {
    const { dir, base, head } = repoWithHistory();
    const memoryDir = scratch();
    const id = entryId({ kind: "convention", scope: "src/**", rule: "r", why: "because" });
    writeFileSync(join(memoryDir, "index.md"), memoryEntry("r", "fixed in pull request 42", id));
    const suite: EvalSuite = {
      format: EVAL_CASES_FORMAT,
      cases: [{ id: "c1", kind: "healthy", head, base, pr: "042", split: "dev" }],
    };
    expect(checkTemporalLeakage(dir, suite, memoryDir).leakedCaseIds).toEqual(["c1"]);
  });

  test("returns no leaks when the memory directory is absent", () => {
    const { dir, base, head } = repoWithHistory();
    const suite: EvalSuite = { format: EVAL_CASES_FORMAT, cases: [{ id: "c1", kind: "healthy", head, base, split: "dev" }] };
    expect(checkTemporalLeakage(dir, suite, join(scratch(), "missing"))).toEqual({ leakedCaseIds: [], details: [] });
  });
});
