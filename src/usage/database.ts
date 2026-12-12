/** Everything that touches the database file: the open sequence, the forward-only upsert, stale runs and pruning (usage log record, docs/research/2026-12-12-usage-log-record.md, "How a run is recorded", "Pruning", "Runs that never finished"). */
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { RUN_STATES, stateRank } from "./constants.ts";
import {
  deleteRunFiles,
  deleteRunFindings,
  deleteRunsBefore,
  failPendingCalls,
  failRun,
  getCallState,
  deleteMeta,
  getMeta,
  getRunState,
  insertRunFile,
  insertRunFinding,
  listFailedRunsWithPendingCalls,
  listPendingRuns,
  migrate,
  recomputeRunTotals,
  setMeta,
  upsertCall,
  upsertRun,
} from "./generated/store.generated.js";
import { ensureMachine, ensureProject, newId } from "./identity.ts";
import type { SpillLine } from "./rows.ts";
import type { ForgetPending } from "./types.ts";

const DAY_MS = 86_400_000;
const STALE_HEARTBEAT_MS = 6 * 3_600_000;
const [PENDING, FAILED] = RUN_STATES;
const MIGRATION_ATTEMPTS = 3;

function chain(error: unknown): { code: string; message: string }[] {
  const out: { code: string; message: string }[] = [];
  for (
    let e = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined, i = 0;
    e && i < 5;
    e = e.cause as typeof e, i++
  ) {
    out.push({ code: String(e.code ?? ""), message: String(e.message ?? "") });
  }
  return out;
}

export const isBusy = (error: unknown) =>
  chain(error).some((e) => /^SQLITE_(BUSY|LOCKED)/.test(e.code) || /database is locked|database table is locked/i.test(e.message));

export const isDamaged = (error: unknown) =>
  chain(error).some((e) => /^SQLITE_(NOTADB|CORRUPT)/.test(e.code) || /file is not a database|malformed|corrupt/i.test(e.message));

/** Usage log record, "When a write fails". */
export const isBadRow = (error: unknown) =>
  !isBusy(error) && chain(error).every((e) => !/^SQLITE_/.test(e.code) || /^SQLITE_(CONSTRAINT|MISMATCH)/.test(e.code));

export function spendBudget(db: Database, deadline: number): void {
  setBusyTimeout(db, Math.max(1, deadline - Date.now()));
}

export function setBusyTimeout(db: Database, ms: number): void {
  db.run(`pragma busy_timeout = ${Math.trunc(ms)}`);
}

export interface OpenOptions {
  busyTimeoutMs: number;
  /** Usage log record, "A lock that does not clear". */
  deadline?: number;
}

/** Usage log record, "How a run is recorded", step 1. */
export function openDatabase(path: string, { busyTimeoutMs, deadline = Date.now() + busyTimeoutMs }: OpenOptions): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new Database(path);
  try {
    prepare(db, deadline);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function prepare(db: Database, deadline: number): void {
  for (let failures = 1; ;) {
    try {
      spendBudget(db, deadline);
      const journal = db.query("pragma journal_mode = wal").get() as { journal_mode?: string } | null;
      // Usage log record, "How a run is recorded", step 1.
      if (journal?.journal_mode === "wal") db.run("pragma synchronous = normal");
      db.run("pragma foreign_keys = on");
      migrate(db);
      return;
    } catch (error) {
      if (isDamaged(error) || (isBusy(error) ? Date.now() >= deadline : failures++ >= MIGRATION_ATTEMPTS)) throw error;
      if (isBusy(error)) Bun.sleepSync(5 + Math.random() * 20);
    }
  }
}

/** Usage log record, "A damaged database". */
export function openOrReplaceDamaged(path: string, open: () => Database, now: () => Date, onRenamed: (renamed: string) => void): Database {
  const seen = fileId(path);
  try {
    return open();
  } catch (error) {
    if (!isDamaged(error)) throw error;
    const current = fileId(path);
    if (seen !== undefined && current === seen) onRenamed(renameDamaged(path, now()));
    return open();
  }
}

const fileId = (path: string) => {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
};

export function renameDamaged(path: string, now: Date): string {
  const base = `${path}.damaged-${now.toISOString().slice(0, 10)}`;
  let target = base;
  for (let n = 2; existsSync(target); n++) target = `${base}-${n}`;
  renameSync(path, target);
  for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) renameSync(path + suffix, target + suffix);
  return target;
}

/** Thrown inside a line's transaction when `forget` ran since the importer began its file (usage log record, "Forget"). */
export class ForgetHappened extends Error {}

const generationOf = (db: Database) => Number(getMeta.runSync(db, { key: "forget_generation" })?.value ?? 0);

/** What an importer reads once per call, to pass to `applyLine`. */
export const forgetGeneration = generationOf;

const MARKER = "forget_in_progress";

const isRepo = (r: unknown): r is { key: string; path: string } =>
  typeof r === "object" &&
  r !== null &&
  typeof (r as { key?: unknown }).key === "string" &&
  typeof (r as { path?: unknown }).path === "string";

const parseMarker = (value: string): { all?: unknown; repos?: unknown } => {
  try {
    return (JSON.parse(value) ?? {}) as { all?: unknown; repos?: unknown };
  } catch {
    return {};
  }
};

// Usage log record, "Forget".
const readPending = (db: Database): ForgetPending | undefined => {
  const value = getMeta.runSync(db, { key: MARKER })?.value;
  if (!value) return undefined;
  const { all, repos } = parseMarker(value);
  const valid = Array.isArray(repos) && repos.every(isRepo);
  return valid && (all === true || repos.length > 0) ? { all: all === true, repos } : { all: true, repos: [] };
};

const savePending = (db: Database, pending: ForgetPending) => {
  if (pending.all || pending.repos.length > 0) setMeta.runSync(db, { key: MARKER, value: JSON.stringify(pending) });
  else deleteMeta.runSync(db, { key: MARKER });
};

// Usage log record, "Forget". `repo` undefined is `--all`.
export function beginForget(db: Database, repo: { key: string; path: string } | undefined): void {
  db.transaction(() => {
    const pending = readPending(db) ?? { all: false, repos: [] };
    if (!repo) pending.all = true;
    else if (!pending.repos.some((r) => r.key === repo.key)) pending.repos.push(repo);
    savePending(db, pending);
    setMeta.runSync(db, { key: "forget_generation", value: String(generationOf(db) + 1) });
  }).immediate();
}

// Usage log record, "Forget".
export function clearForgetInProgress(db: Database, repoKey: string | undefined): void {
  db.transaction(() => {
    const pending = readPending(db);
    if (!pending) return;
    savePending(
      db,
      repoKey === undefined ? { all: false, repos: [] } : { all: pending.all, repos: pending.repos.filter((r) => r.key !== repoKey) },
    );
  }).immediate();
}

// Usage log record, "Forget".
export function forgetInProgress(db: Database): ForgetPending | undefined {
  return readPending(db);
}

export function applyLine(db: Database, spill: SpillLine, generation?: number, checkForget = false): void {
  db.transaction(() => {
    if (generation !== undefined && generationOf(db) !== generation) throw new ForgetHappened("forget ran during the import");
    if (checkForget && forgetInProgress(db)) throw new ForgetHappened("a forget is running");
    const machine = ensureMachine(db, spill.machine);
    const project = ensureProject(db, { ...spill.project, upload_id: newId() });
    const run = { ...spill.run, machine_id: machine.id, project_id: project.id };
    if (forward(getRunState.runSync(db, { id: run.id })?.state, run.state)) {
      upsertRun.runSync(db, run);
      if (spill.files) {
        deleteRunFiles.runSync(db, { run_id: run.id });
        for (const file of spill.files) insertRunFile.runSync(db, { run_id: run.id, ...file });
      }
      if (spill.findings) {
        deleteRunFindings.runSync(db, { run_id: run.id });
        for (const finding of spill.findings) insertRunFinding.runSync(db, { run_id: run.id, ...finding });
      }
    }
    if (spill.call) {
      if (forward(getCallState.runSync(db, { id: spill.call.id })?.state, spill.call.state)) upsertCall.runSync(db, spill.call);
      recomputeRunTotals.runSync(db, { run_id: run.id });
    }
  }).immediate();
}

const forward = (stored: string | undefined, incoming: (typeof RUN_STATES)[number]) =>
  stored === undefined || stateRank(incoming) >= RUN_STATES.indexOf(stored as (typeof RUN_STATES)[number]);

export function markStale(db: Database, now: Date, isAlive: (pid: number) => boolean): void {
  const stale = () =>
    listPendingRuns.runSync(db, { pending: PENDING }).filter((pending) => {
      const beat = Date.parse(pending.heartbeat_at ?? pending.started_at);
      const gone = pending.pid !== null && !isAlive(pending.pid);
      return gone || now.getTime() - beat > STALE_HEARTBEAT_MS;
    });
  const orphaned = () => listFailedRunsWithPendingCalls.runSync(db, { failed: FAILED, pending: PENDING });
  if (stale().length === 0 && orphaned().length === 0) return;
  db.transaction(() => {
    for (const run of stale()) {
      failRun.runSync(db, { id: run.id ?? "", pending: PENDING, failed: FAILED });
      failPendingCalls.runSync(db, { run_id: run.id ?? "", pending: PENDING, failed: FAILED });
      recomputeRunTotals.runSync(db, { run_id: run.id ?? "" });
    }
    for (const failed of orphaned()) {
      failPendingCalls.runSync(db, { run_id: failed.id ?? "", pending: PENDING, failed: FAILED });
      recomputeRunTotals.runSync(db, { run_id: failed.id ?? "" });
    }
  }).immediate();
}

export function pruneOld(db: Database, now: Date, days: number): void {
  if (days === 0) return;
  db.transaction(() => {
    const last = getMeta.runSync(db, { key: "last_prune_at" });
    if (last && now.getTime() - Date.parse(last.value) < DAY_MS) return;
    deleteRunsBefore.runSync(db, { cutoff: new Date(now.getTime() - days * DAY_MS).toISOString() });
    setMeta.runSync(db, { key: "last_prune_at", value: now.toISOString() });
  }).immediate();
}
