import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addArmRun,
  claimCell,
  completeCell,
  createEvalRun,
  deleteAllRuns,
  deleteAllVerdicts,
  deleteRun,
  evalDatabasePath,
  findCompleteCell,
  getCellByKey,
  listRuns,
  openEvalDatabase,
  pruneCache,
  recordRunCell,
  updateEvalRun,
  type CellKey,
} from "./store";

const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-store-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const key = (overrides: Partial<CellKey> = {}): CellKey => ({
  repoKey: "repo-key",
  caseId: "case-1",
  baseSha: "base",
  headSha: "head",
  armFingerprint: "fp",
  wachimanVersion: "2.0.0",
  runIndex: 1,
  ...overrides,
});

describe("openEvalDatabase", () => {
  test("creates the database under the home with 0600, WAL, foreign keys and schema version 1", () => {
    const home = join(temp(), ".wachiman");
    const path = evalDatabasePath(home);
    const db = openEvalDatabase(path);
    try {
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
      expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
      expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
      const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
        (r) => r.name,
      );
      expect(tables.filter((name) => !name.startsWith("sqlite_"))).toEqual([
        "eval_arm_runs",
        "eval_case_cache",
        "eval_judgments",
        "eval_reveals",
        "eval_run_cells",
        "eval_runs",
        "eval_verdicts",
      ]);
    } finally {
      db.close();
    }
    const reopened = openEvalDatabase(path);
    try {
      expect((reopened.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    } finally {
      reopened.close();
    }
  });

  test("has the documented columns on the eval tables", () => {
    const path = evalDatabasePath(join(temp(), ".wachiman"));
    const db = openEvalDatabase(path);
    try {
      const cols = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
      expect(cols("eval_runs")).toEqual([
        "id",
        "repo_key",
        "suite_path",
        "split",
        "runs_per_case",
        "wachiman_version",
        "judge_provider",
        "judge_model",
        "status",
        "total_cost_usd",
        "created_at",
        "finished_at",
      ]);
      expect(cols("eval_arm_runs")).toEqual([
        "id",
        "eval_run_id",
        "arm_order",
        "arm_name",
        "arm_fingerprint",
        "provider",
        "model",
        "effort",
        "config_json",
      ]);
      expect(cols("eval_case_cache")).toEqual([
        "id",
        "repo_key",
        "case_id",
        "base_sha",
        "head_sha",
        "arm_fingerprint",
        "wachiman_version",
        "run_index",
        "status",
        "stop_reason",
        "full_coverage",
        "result_json",
        "findings_count",
        "blocker_fix_count",
        "cost_usd",
        "cost_known",
        "duration_ms",
        "created_at",
        "updated_at",
      ]);
      expect(cols("eval_judgments")).toContain("judge_fingerprint");
      expect(cols("eval_verdicts")).toContain("target_key");
      expect(cols("eval_reveals")).toContain("reason");
    } finally {
      db.close();
    }
  });
});

describe("claimCell and completeCell", () => {
  function open() {
    return openEvalDatabase(evalDatabasePath(join(temp(), ".wachiman")));
  }

  test("claims a pending cell, reports a fresh pending row busy, and returns complete rows as hits", () => {
    const db = open();
    try {
      const now = new Date("2026-12-29T12:00:00.000Z");
      const first = claimCell(db, key(), { now });
      expect(first.kind).toBe("claimed");
      if (first.kind !== "claimed") throw new Error("expected claimed");
      expect(first.claimStamp).toBe(now.toISOString());
      const busy = claimCell(db, key(), { now: new Date(now.getTime() + 1000) });
      expect(busy.kind).toBe("busy");

      const stale = completeCell(db, first.cacheId, {
        status: "failed",
        claimStamp: "wrong-stamp",
        now,
      });
      expect(stale).toBe(false);
      expect(getCellByKey(db, key())?.status).toBe("pending");
      const stored = completeCell(db, first.cacheId, {
        status: "complete",
        claimStamp: first.claimStamp,
        stopReason: "complete",
        fullCoverage: true,
        resultJson: "{}",
        findingsCount: 2,
        blockerFixCount: 1,
        costUsd: 0.03,
        costKnown: true,
        durationMs: 120,
        now,
      });
      expect(stored).toBe(true);
      expect(completeCell(db, first.cacheId, { status: "failed", claimStamp: first.claimStamp })).toBe(false);
      const hit = claimCell(db, key(), { now: new Date(now.getTime() + 2000) });
      expect(hit.kind).toBe("hit");
      if (hit.kind !== "hit") throw new Error("expected hit");
      expect(hit.row).toMatchObject({
        status: "complete",
        stop_reason: "complete",
        full_coverage: 1,
        findings_count: 2,
        blocker_fix_count: 1,
        cost_usd: 0.03,
        cost_known: 1,
        duration_ms: 120,
      });
      expect(findCompleteCell(db, key())?.id).toBe(first.cacheId);

      const forced = claimCell(db, key(), { noCache: true, now: new Date(now.getTime() + 3000) });
      expect(forced.kind).toBe("claimed");
      if (forced.kind !== "claimed") throw new Error("expected claimed");
      expect(forced.recovered).toBe(true);
      expect(getCellByKey(db, key())?.status).toBe("pending");
      expect(findCompleteCell(db, key())).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("recovers stale pending and non-complete rows", () => {
    const db = open();
    try {
      const t0 = new Date("2026-12-29T10:00:00.000Z");
      const first = claimCell(db, key(), { now: t0 });
      if (first.kind !== "claimed") throw new Error("expected claimed");
      const fresh = claimCell(db, key(), { now: new Date(t0.getTime() + 60 * 60 * 1000) });
      expect(fresh.kind).toBe("busy");
      const stale = claimCell(db, key(), { now: new Date(t0.getTime() + 3 * 60 * 60 * 1000) });
      expect(stale.kind).toBe("claimed");
      if (stale.kind !== "claimed") throw new Error("expected claimed");
      expect(stale.recovered).toBe(true);

      completeCell(db, stale.cacheId, { status: "not_measured", stopReason: "quota", costKnown: false, now: t0 });
      expect(getCellByKey(db, key())).toMatchObject({ status: "not_measured", stop_reason: "quota", cost_known: 0 });
      expect(findCompleteCell(db, key())).toBeUndefined();
      const retried = claimCell(db, key(), { now: new Date(t0.getTime() + 4 * 60 * 60 * 1000) });
      expect(retried.kind).toBe("claimed");
    } finally {
      db.close();
    }
  });
});

describe("runs, cells, deletion and pruning", () => {
  test("records runs, arm runs and cells; deleteRun cascades arms, cells and reveals; pruneCache clears cache", () => {
    const db = openEvalDatabase(evalDatabasePath(join(temp(), ".wachiman")));
    try {
      const runId = createEvalRun(db, {
        repoKey: "repo-key",
        suitePath: "/repo/.wachiman/eval/cases.json",
        split: "dev",
        runsPerCase: 1,
        wachimanVersion: "2.0.0",
        judgeProvider: "antigravity",
        judgeModel: "gemini-4-neon",
      });
      const armId = addArmRun(db, {
        evalRunId: runId,
        armOrder: 0,
        armName: "arm-a",
        armFingerprint: "fp",
        provider: "opencode",
        model: "m",
        effort: "high",
        configJson: "{}",
      });
      const claimed = claimCell(db, key());
      if (claimed.kind !== "claimed") throw new Error("expected claimed");
      completeCell(db, claimed.cacheId, { status: "complete", fullCoverage: true, costUsd: 0.01 });
      recordRunCell(db, { evalRunId: runId, armRunId: armId, caseId: "case-1", runIndex: 1, cacheId: claimed.cacheId });
      db.query("INSERT INTO eval_reveals (eval_run_id, revealed_at, reason) VALUES (?, ?, ?)").run(runId, "now", "audit");
      db.query(
        "INSERT INTO eval_judgments (cache_id, bug_id, judge_fingerprint, caught, rationale, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(claimed.cacheId, "bug", "jfp", 1, "ok", "now");

      updateEvalRun(db, runId, { status: "complete", totalCostUsd: 0.01, finishedAt: "2026-12-29T12:00:00.000Z" });
      const runs = listRuns(db, "repo-key");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        id: runId,
        status: "complete",
        total_cost_usd: 0.01,
        judge_provider: "antigravity",
        judge_model: "gemini-4-neon",
      });
      expect(listRuns(db, "other-repo")).toEqual([]);

      expect(deleteRun(db, runId)).toBe(true);
      expect(deleteRun(db, runId)).toBe(false);
      expect((db.query("SELECT count(*) as n FROM eval_arm_runs").get() as { n: number }).n).toBe(0);
      expect((db.query("SELECT count(*) as n FROM eval_run_cells").get() as { n: number }).n).toBe(0);
      expect((db.query("SELECT count(*) as n FROM eval_reveals").get() as { n: number }).n).toBe(0);
      expect((db.query("SELECT count(*) as n FROM eval_case_cache").get() as { n: number }).n).toBe(1);
      expect((db.query("SELECT count(*) as n FROM eval_judgments").get() as { n: number }).n).toBe(1);

      const second = createEvalRun(db, {
        repoKey: "other-repo",
        suitePath: "s",
        split: "all",
        runsPerCase: 1,
        wachimanVersion: "2",
      });
      db.query(
        "INSERT INTO eval_verdicts (repo_key, case_id, target_kind, target_key, verdict, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("repo-key", "case-1", "bug", "bug-a", "caught", "human", "now");
      expect(deleteAllVerdicts(db)).toBe(1);
      expect(deleteAllVerdicts(db)).toBe(0);
      expect(deleteAllRuns(db)).toBe(1);
      expect(listRuns(db)).toEqual([]);
      expect(second).toBeString();

      expect(pruneCache(db, { repoKey: "nope" })).toBe(0);
      expect(pruneCache(db, { repoKey: "repo-key" })).toBe(1);
      expect((db.query("SELECT count(*) as n FROM eval_judgments").get() as { n: number }).n).toBe(0);

      const k2 = key({ caseId: "case-2", runIndex: 2 });
      const claimed2 = claimCell(db, k2, { now: new Date("2026-01-01T00:00:00.000Z") });
      if (claimed2.kind !== "claimed") throw new Error("expected claimed");
      completeCell(db, claimed2.cacheId, { status: "complete", now: new Date("2026-01-01T00:00:00.000Z") });
      const k3 = key({ caseId: "case-3", runIndex: 3 });
      const claimed3 = claimCell(db, k3, { now: new Date("2026-12-29T00:00:00.000Z") });
      if (claimed3.kind !== "claimed") throw new Error("expected claimed");
      completeCell(db, claimed3.cacheId, { status: "complete", now: new Date("2026-12-29T00:00:00.000Z") });
      const now = new Date("2026-12-29T12:00:00.000Z");
      expect(pruneCache(db, { olderThanDays: 30, now })).toBe(1);
      expect(pruneCache(db, { all: true })).toBe(1);
      expect((db.query("SELECT count(*) as n FROM eval_case_cache").get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("pruneCache referenced rows", () => {
  test("keeps an old cache row referenced by any remaining run cell", () => {
    const db = openEvalDatabase(evalDatabasePath(join(temp(), ".wachiman")));
    try {
      const old = new Date("2026-01-01T00:00:00.000Z");
      const claimed = claimCell(db, key(), { now: old });
      if (claimed.kind !== "claimed") throw new Error("expected claimed");
      completeCell(db, claimed.cacheId, { status: "complete", claimStamp: claimed.claimStamp, now: old });
      const runId = createEvalRun(db, {
        repoKey: "repo-key",
        suitePath: "s",
        split: "dev",
        runsPerCase: 1,
        wachimanVersion: "2.0.0",
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      const armId = addArmRun(db, {
        evalRunId: runId,
        armOrder: 0,
        armName: "a",
        armFingerprint: "fp",
        provider: "opencode",
        model: "m",
        effort: "high",
        configJson: "{}",
      });
      recordRunCell(db, { evalRunId: runId, armRunId: armId, caseId: "case-1", runIndex: 1, cacheId: claimed.cacheId });
      const now = new Date("2026-12-29T00:00:00.000Z");
      expect(pruneCache(db, { olderThanDays: 30, now })).toBe(0);
      expect(getCellByKey(db, key())?.id).toBe(claimed.cacheId);
      expect(deleteRun(db, runId)).toBe(true);
      expect(pruneCache(db, { olderThanDays: 30, now })).toBe(1);
      expect(getCellByKey(db, key())).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
