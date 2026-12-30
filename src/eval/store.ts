import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CellStatus } from "./types";

export const EVAL_SCHEMA_VERSION = 1;
export const EVAL_DB_FILENAME = "eval.sqlite";
export const STALE_PENDING_MS = 2 * 3_600_000;

export const evalDatabasePath = (home: string) => join(home, EVAL_DB_FILENAME);

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE eval_runs (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    suite_path TEXT NOT NULL,
    split TEXT NOT NULL,
    runs_per_case INTEGER NOT NULL,
    wachiman_version TEXT NOT NULL,
    judge_provider TEXT,
    judge_model TEXT,
    status TEXT NOT NULL,
    total_cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE eval_arm_runs (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
    arm_order INTEGER NOT NULL,
    arm_name TEXT NOT NULL,
    arm_fingerprint TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    config_json TEXT NOT NULL
  );
  CREATE TABLE eval_case_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_key TEXT NOT NULL,
    case_id TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    arm_fingerprint TEXT NOT NULL,
    wachiman_version TEXT NOT NULL,
    run_index INTEGER NOT NULL,
    status TEXT NOT NULL,
    stop_reason TEXT,
    full_coverage INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    findings_count INTEGER NOT NULL DEFAULT 0,
    blocker_fix_count INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    cost_known INTEGER NOT NULL DEFAULT 1,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(repo_key, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index)
  );
  CREATE TABLE eval_run_cells (
    eval_run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
    arm_run_id TEXT NOT NULL REFERENCES eval_arm_runs(id) ON DELETE CASCADE,
    case_id TEXT NOT NULL,
    run_index INTEGER NOT NULL,
    cache_id INTEGER NOT NULL REFERENCES eval_case_cache(id) ON DELETE CASCADE,
    PRIMARY KEY (eval_run_id, arm_run_id, case_id, run_index)
  );
  CREATE TABLE eval_judgments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cache_id INTEGER NOT NULL REFERENCES eval_case_cache(id) ON DELETE CASCADE,
    bug_id TEXT NOT NULL,
    judge_fingerprint TEXT NOT NULL,
    same_family INTEGER NOT NULL DEFAULT 0,
    caught INTEGER NOT NULL,
    matched_finding_index INTEGER,
    matched_severity TEXT,
    rationale TEXT NOT NULL,
    judge_cost_usd REAL NOT NULL DEFAULT 0,
    judge_cost_known INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE(cache_id, bug_id, judge_fingerprint)
  );
  CREATE TABLE eval_verdicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_key TEXT NOT NULL,
    case_id TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_key TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(repo_key, case_id, target_kind, target_key)
  );
  CREATE TABLE eval_reveals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    eval_run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
    revealed_at TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_eval_arm_runs_run ON eval_arm_runs(eval_run_id);
  CREATE INDEX idx_eval_run_cells_run ON eval_run_cells(eval_run_id);
  CREATE INDEX idx_eval_case_cache_lookup ON eval_case_cache(repo_key, case_id, updated_at);
  CREATE INDEX idx_eval_judgments_cache ON eval_judgments(cache_id);
  CREATE INDEX idx_eval_verdicts_case ON eval_verdicts(repo_key, case_id);
  CREATE INDEX idx_eval_runs_created ON eval_runs(created_at);
  `,
];

const iso = (now: Date | undefined) => (now ?? new Date()).toISOString();

export function openEvalDatabase(path: string): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new Database(path);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = wal");
    db.run("PRAGMA synchronous = normal");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function userVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
  return Number(row?.user_version ?? 0);
}

function migrate(db: Database): void {
  let current = userVersion(db);
  if (current > EVAL_SCHEMA_VERSION) {
    throw new Error(`eval.sqlite schema version ${current} is newer than this Wachiman supports (${EVAL_SCHEMA_VERSION}).`);
  }
  while (current < EVAL_SCHEMA_VERSION) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const latest = userVersion(db);
      if (latest > EVAL_SCHEMA_VERSION) {
        throw new Error(`eval.sqlite schema version ${latest} is newer than this Wachiman supports (${EVAL_SCHEMA_VERSION}).`);
      }
      if (latest === current) {
        db.exec(MIGRATIONS[current]!);
        db.exec(`PRAGMA user_version = ${current + 1}`);
        current += 1;
      } else {
        current = latest;
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export interface EvalRunRow {
  id: string;
  repo_key: string;
  suite_path: string;
  split: string;
  runs_per_case: number;
  wachiman_version: string;
  judge_provider: string | null;
  judge_model: string | null;
  status: string;
  total_cost_usd: number;
  created_at: string;
  finished_at: string | null;
}

export interface EvalArmRunRow {
  id: string;
  eval_run_id: string;
  arm_order: number;
  arm_name: string;
  arm_fingerprint: string;
  provider: string;
  model: string;
  effort: string;
  config_json: string;
}

export interface EvalCaseCacheRow {
  id: number;
  repo_key: string;
  case_id: string;
  base_sha: string;
  head_sha: string;
  arm_fingerprint: string;
  wachiman_version: string;
  run_index: number;
  status: CellStatus;
  stop_reason: string | null;
  full_coverage: number;
  result_json: string | null;
  findings_count: number;
  blocker_fix_count: number;
  cost_usd: number;
  cost_known: number;
  duration_ms: number;
  created_at: string;
  updated_at: string;
}

export interface EvalRunCellRow {
  eval_run_id: string;
  arm_run_id: string;
  case_id: string;
  run_index: number;
  cache_id: number;
}

export interface EvalJudgmentRow {
  id: number;
  cache_id: number;
  bug_id: string;
  judge_fingerprint: string;
  same_family: number;
  caught: number;
  matched_finding_index: number | null;
  matched_severity: string | null;
  rationale: string;
  judge_cost_usd: number;
  judge_cost_known: number;
  created_at: string;
}

export interface EvalVerdictRow {
  id: number;
  repo_key: string;
  case_id: string;
  target_kind: string;
  target_key: string;
  verdict: string;
  reason: string;
  created_at: string;
}

export interface SaveJudgmentInput {
  cacheId: number;
  bugId: string;
  judgeFingerprint: string;
  sameFamily: boolean;
  caught: boolean;
  matchedFindingIndex: number | null;
  matchedSeverity: string | null;
  rationale: string;
  judgeCostUsd: number;
  judgeCostKnown: boolean;
  createdAt?: string;
}

export function listCellJudgments(db: Database, cacheId: number, judgeFingerprint: string): EvalJudgmentRow[] {
  return db
    .query("SELECT * FROM eval_judgments WHERE cache_id = ? AND judge_fingerprint = ? ORDER BY bug_id")
    .all(cacheId, judgeFingerprint) as EvalJudgmentRow[];
}

export function saveJudgment(db: Database, input: SaveJudgmentInput): void {
  db.query(
    `INSERT INTO eval_judgments
       (cache_id, bug_id, judge_fingerprint, same_family, caught, matched_finding_index, matched_severity,
        rationale, judge_cost_usd, judge_cost_known, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cache_id, bug_id, judge_fingerprint) DO UPDATE SET
       same_family = excluded.same_family,
       caught = excluded.caught,
       matched_finding_index = excluded.matched_finding_index,
       matched_severity = excluded.matched_severity,
       rationale = excluded.rationale,
       judge_cost_usd = excluded.judge_cost_usd,
       judge_cost_known = excluded.judge_cost_known,
       created_at = excluded.created_at`,
  ).run(
    input.cacheId,
    input.bugId,
    input.judgeFingerprint,
    input.sameFamily ? 1 : 0,
    input.caught ? 1 : 0,
    input.matchedFindingIndex,
    input.matchedSeverity,
    input.rationale,
    input.judgeCostUsd,
    input.judgeCostKnown ? 1 : 0,
    input.createdAt ?? new Date().toISOString(),
  );
}

export interface UpsertVerdictInput {
  repoKey: string;
  caseId: string;
  targetKind: string;
  targetKey: string;
  verdict: string;
  reason?: string;
  createdAt?: string;
}

export function upsertVerdict(db: Database, input: UpsertVerdictInput): void {
  db.query(
    `INSERT INTO eval_verdicts (repo_key, case_id, target_kind, target_key, verdict, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_key, case_id, target_kind, target_key) DO UPDATE SET
       verdict = excluded.verdict,
       reason = excluded.reason,
       created_at = excluded.created_at`,
  ).run(
    input.repoKey,
    input.caseId,
    input.targetKind,
    input.targetKey,
    input.verdict,
    input.reason ?? "",
    input.createdAt ?? new Date().toISOString(),
  );
}

export function listVerdicts(db: Database, repoKey: string): EvalVerdictRow[] {
  return db.query("SELECT * FROM eval_verdicts WHERE repo_key = ? ORDER BY id").all(repoKey) as EvalVerdictRow[];
}

export function recordReveal(db: Database, input: { evalRunId: string; reason?: string; revealedAt?: string }): void {
  db.query("INSERT INTO eval_reveals (eval_run_id, revealed_at, reason) VALUES (?, ?, ?)").run(
    input.evalRunId,
    input.revealedAt ?? new Date().toISOString(),
    input.reason ?? "",
  );
}

export interface CellKey {
  repoKey: string;
  caseId: string;
  baseSha: string;
  headSha: string;
  armFingerprint: string;
  wachimanVersion: string;
  runIndex: number;
}

export type ClaimCellResult =
  | { kind: "hit"; cacheId: number; row: EvalCaseCacheRow }
  | { kind: "claimed"; cacheId: number; recovered: boolean; claimStamp: string }
  | { kind: "busy"; cacheId: number; row: EvalCaseCacheRow };

const SELECT_CELL = `SELECT * FROM eval_case_cache
  WHERE repo_key = ? AND base_sha = ? AND head_sha = ? AND arm_fingerprint = ? AND wachiman_version = ? AND run_index = ?`;

function selectCell(db: Database, key: CellKey): EvalCaseCacheRow | null {
  return db
    .query(SELECT_CELL)
    .get(key.repoKey, key.baseSha, key.headSha, key.armFingerprint, key.wachimanVersion, key.runIndex) as EvalCaseCacheRow | null;
}

export function findCompleteCell(db: Database, key: CellKey): EvalCaseCacheRow | undefined {
  const row = selectCell(db, key);
  return row?.status === "complete" ? row : undefined;
}

export function getCellByKey(db: Database, key: CellKey): EvalCaseCacheRow | undefined {
  return selectCell(db, key) ?? undefined;
}

export function claimCell(db: Database, key: CellKey, opts: { now?: Date; staleMs?: number; noCache?: boolean } = {}): ClaimCellResult {
  const nowIso = iso(opts.now);
  const staleMs = opts.staleMs ?? STALE_PENDING_MS;
  const nowMs = (opts.now ?? new Date()).getTime();
  const tx = db.transaction((): ClaimCellResult => {
    const existing = selectCell(db, key);
    if (existing === null) {
      const result = db
        .query(
          `INSERT INTO eval_case_cache
            (repo_key, case_id, base_sha, head_sha, arm_fingerprint, wachiman_version, run_index, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(key.repoKey, key.caseId, key.baseSha, key.headSha, key.armFingerprint, key.wachimanVersion, key.runIndex, nowIso, nowIso);
      return { kind: "claimed", cacheId: Number(result.lastInsertRowid), recovered: false, claimStamp: nowIso };
    }
    if (existing.status === "complete" && opts.noCache !== true) {
      return { kind: "hit", cacheId: existing.id, row: existing };
    }
    if (existing.status === "pending" && opts.noCache !== true) {
      const updatedMs = Date.parse(existing.updated_at);
      const fresh = Number.isFinite(updatedMs) && nowMs - updatedMs <= staleMs;
      if (fresh) return { kind: "busy", cacheId: existing.id, row: existing };
    }
    db.run(
      `UPDATE eval_case_cache
       SET status = 'pending', stop_reason = NULL, full_coverage = 0, result_json = NULL,
           findings_count = 0, blocker_fix_count = 0, cost_usd = 0, cost_known = 1,
           duration_ms = 0, updated_at = ?
       WHERE id = ?`,
      [nowIso, existing.id],
    );
    return { kind: "claimed", cacheId: existing.id, recovered: true, claimStamp: nowIso };
  });
  return tx.immediate();
}

export interface CompleteCellInput {
  status: Exclude<CellStatus, "pending">;
  /** The `updated_at` value written by the claim; guards against another process reclaiming the cell. */
  claimStamp?: string;
  stopReason?: string | null;
  fullCoverage?: boolean;
  resultJson?: string | null;
  findingsCount?: number;
  blockerFixCount?: number;
  costUsd?: number;
  costKnown?: boolean;
  durationMs?: number;
  now?: Date;
}

export function completeCell(db: Database, cacheId: number, input: CompleteCellInput): boolean {
  const stampClause = input.claimStamp === undefined ? "" : " AND updated_at = ?";
  const params: (string | number | null)[] = [
    input.status,
    input.stopReason ?? null,
    input.fullCoverage === true ? 1 : 0,
    input.resultJson ?? null,
    input.findingsCount ?? 0,
    input.blockerFixCount ?? 0,
    input.costUsd ?? 0,
    input.costKnown === false ? 0 : 1,
    input.durationMs ?? 0,
    iso(input.now),
    cacheId,
  ];
  if (input.claimStamp !== undefined) params.push(input.claimStamp);
  const result = db
    .query(
      `UPDATE eval_case_cache
       SET status = ?, stop_reason = ?, full_coverage = ?, result_json = ?,
           findings_count = ?, blocker_fix_count = ?, cost_usd = ?, cost_known = ?,
           duration_ms = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'${stampClause}`,
    )
    .run(...params);
  return Number(result.changes) > 0;
}

export interface CreateEvalRunInput {
  id?: string;
  repoKey: string;
  suitePath: string;
  split: string;
  runsPerCase: number;
  wachimanVersion: string;
  judgeProvider?: string | null;
  judgeModel?: string | null;
  status?: string;
  totalCostUsd?: number;
  createdAt?: string;
  finishedAt?: string | null;
}

export function createEvalRun(db: Database, input: CreateEvalRunInput): string {
  const id = input.id ?? `run_${randomUUID()}`;
  db.query(
    `INSERT INTO eval_runs
      (id, repo_key, suite_path, split, runs_per_case, wachiman_version, judge_provider, judge_model, status, total_cost_usd, created_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.repoKey,
    input.suitePath,
    input.split,
    input.runsPerCase,
    input.wachimanVersion,
    input.judgeProvider ?? null,
    input.judgeModel ?? null,
    input.status ?? "running",
    input.totalCostUsd ?? 0,
    input.createdAt ?? new Date().toISOString(),
    input.finishedAt ?? null,
  );
  return id;
}

export function updateEvalRun(
  db: Database,
  runId: string,
  patch: {
    status?: string;
    totalCostUsd?: number;
    finishedAt?: string | null;
    judgeProvider?: string | null;
    judgeModel?: string | null;
  },
): void {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    values.push(patch.status);
  }
  if (patch.totalCostUsd !== undefined) {
    sets.push("total_cost_usd = ?");
    values.push(patch.totalCostUsd);
  }
  if (patch.finishedAt !== undefined) {
    sets.push("finished_at = ?");
    values.push(patch.finishedAt);
  }
  if (patch.judgeProvider !== undefined) {
    sets.push("judge_provider = ?");
    values.push(patch.judgeProvider);
  }
  if (patch.judgeModel !== undefined) {
    sets.push("judge_model = ?");
    values.push(patch.judgeModel);
  }
  if (sets.length === 0) return;
  db.query(`UPDATE eval_runs SET ${sets.join(", ")} WHERE id = ?`).run(...values, runId);
}

export interface AddArmRunInput {
  id?: string;
  evalRunId: string;
  armOrder: number;
  armName: string;
  armFingerprint: string;
  provider: string;
  model: string;
  effort: string;
  configJson: string;
}

export function addArmRun(db: Database, input: AddArmRunInput): string {
  const id = input.id ?? `arm_${randomUUID()}`;
  db.query(
    `INSERT INTO eval_arm_runs
      (id, eval_run_id, arm_order, arm_name, arm_fingerprint, provider, model, effort, config_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.evalRunId,
    input.armOrder,
    input.armName,
    input.armFingerprint,
    input.provider,
    input.model,
    input.effort,
    input.configJson,
  );
  return id;
}

export function recordRunCell(
  db: Database,
  input: { evalRunId: string; armRunId: string; caseId: string; runIndex: number; cacheId: number },
): void {
  db.query(
    `INSERT OR REPLACE INTO eval_run_cells (eval_run_id, arm_run_id, case_id, run_index, cache_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.evalRunId, input.armRunId, input.caseId, input.runIndex, input.cacheId);
}

export function listRuns(db: Database, repoKey?: string, limit = 100): EvalRunRow[] {
  if (repoKey !== undefined) {
    return db
      .query("SELECT * FROM eval_runs WHERE repo_key = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(repoKey, limit) as EvalRunRow[];
  }
  return db.query("SELECT * FROM eval_runs ORDER BY created_at DESC, id DESC LIMIT ?").all(limit) as EvalRunRow[];
}

export function deleteRun(db: Database, runId: string): boolean {
  const result = db.query("DELETE FROM eval_runs WHERE id = ?").run(runId);
  return Number(result.changes) > 0;
}

export function deleteAllRuns(db: Database): number {
  const result = db.query("DELETE FROM eval_runs").run();
  return Number(result.changes);
}

export function deleteAllVerdicts(db: Database): number {
  const result = db.query("DELETE FROM eval_verdicts").run();
  return Number(result.changes);
}

export function pruneCache(db: Database, opts: { repoKey?: string; olderThanDays?: number; all?: boolean; now?: Date } = {}): number {
  if (opts.all === true) return Number(db.query("DELETE FROM eval_case_cache").run().changes);
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  if (opts.repoKey !== undefined) {
    clauses.push("repo_key = ?");
    values.push(opts.repoKey);
  }
  if (opts.olderThanDays !== undefined) {
    const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.olderThanDays * 86_400_000).toISOString();
    clauses.push("updated_at < ?");
    values.push(cutoff);
    clauses.push("id NOT IN (SELECT cache_id FROM eval_run_cells)");
  }
  if (clauses.length === 0) return 0;
  const result = db.query(`DELETE FROM eval_case_cache WHERE ${clauses.join(" AND ")}`).run(...values);
  return Number(result.changes);
}
