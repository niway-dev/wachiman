/** Everything that touches the database file: the open sequence, the forward-only upsert, stale runs and pruning (spec, "How a run is recorded", "Pruning", "Runs that never finished"). */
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
  getMeta,
  getRunState,
  insertRunFile,
  insertRunFinding,
  listPendingRuns,
  migrate,
  recomputeRunTotals,
  setMeta,
  upsertCall,
  upsertRun,
} from "./generated/store.generated.js";
import { ensureMachine, ensureProject, newId } from "./identity.ts";
import type { SpillLine } from "./rows.ts";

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

/** A write failed because of the row itself (a missing or mistyped value, a constraint), not because of the disk or a lock (spec, "When a write fails"). */
export const isBadRow = (error: unknown) =>
  chain(error).every((e) => !/^SQLITE_/.test(e.code) || /^SQLITE_(CONSTRAINT|MISMATCH)/.test(e.code));

/** Gives the connection what is left of `deadline` as its busy timeout, at least one millisecond. */
export function spendBudget(db: Database, deadline: number): void {
  setBusyTimeout(db, Math.max(1, deadline - Date.now()));
}

export function setBusyTimeout(db: Database, ms: number): void {
  db.run(`pragma busy_timeout = ${Math.trunc(ms)}`);
}

export interface OpenOptions {
  busyTimeoutMs: number;
  /** When the whole open sequence must be over (spec, "When a write fails", "A lock that does not clear"); defaults to the busy timeout from now. */
  deadline?: number;
}

/** Opens the file in the order of the spec: busy timeout, WAL, foreign keys, migrations. Throws on any failure; the caller decides between spill and rename. The connection comes back with what is left of the deadline as its busy timeout. */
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

/** Busy timeout, WAL, foreign keys, migrations, trying again after a busy answer until the deadline and after any other failure up to `MIGRATION_ATTEMPTS` times. */
function prepare(db: Database, deadline: number): void {
  for (let failures = 1; ;) {
    try {
      spendBudget(db, deadline);
      db.run("pragma journal_mode = wal");
      db.run("pragma foreign_keys = on");
      migrate(db);
      return;
    } catch (error) {
      if (isDamaged(error) || (isBusy(error) ? Date.now() >= deadline : failures++ >= MIGRATION_ATTEMPTS)) throw error;
      if (isBusy(error)) Bun.sleepSync(5 + Math.random() * 20);
    }
  }
}

/** Runs `open`; a failure that says the file is damaged moves that file aside and runs `open` once more. A file that is no longer the one first seen is left where it is (spec, "A damaged database"). */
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

/** Moves a damaged database, and the files SQLite keeps beside it, to `<path>-damaged-<date>`; returns the new name. Nothing is deleted. */
export function renameDamaged(path: string, now: Date): string {
  const base = `${path}.damaged-${now.toISOString().slice(0, 10)}`;
  let target = base;
  for (let n = 2; existsSync(target); n++) target = `${base}-${n}`;
  renameSync(path, target);
  for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) renameSync(path + suffix, target + suffix);
  return target;
}

/** Writes one line in one write transaction: machine and project first, then the run, then the call, replacing a stored row only from a state at least as far along. */
export function applyLine(db: Database, spill: SpillLine): void {
  db.transaction(() => {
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

/** True when there is no stored state, or the incoming one is at least as far along. */
const forward = (stored: string | undefined, incoming: (typeof RUN_STATES)[number]) =>
  stored === undefined || stateRank(incoming) >= RUN_STATES.indexOf(stored as (typeof RUN_STATES)[number]);

/** Fails the pending runs whose process is gone or whose heartbeat is over six hours old, with their pending calls. */
export function markStale(db: Database, now: Date, isAlive: (pid: number) => boolean): void {
  db.transaction(() => {
    for (const pending of listPendingRuns.runSync(db, { pending: PENDING })) {
      const beat = Date.parse(pending.heartbeat_at ?? pending.started_at);
      const gone = pending.pid !== null && !isAlive(pending.pid);
      if (!gone && !(now.getTime() - beat > STALE_HEARTBEAT_MS)) continue;
      failRun.runSync(db, { id: pending.id ?? "", pending: PENDING, failed: FAILED });
      failPendingCalls.runSync(db, { run_id: pending.id ?? "", pending: PENDING, failed: FAILED });
      recomputeRunTotals.runSync(db, { run_id: pending.id ?? "" });
    }
  }).immediate();
}

/** Deletes runs older than `days`, at most once a day; `0` keeps every run. Calls, files and finding counts go with their run. */
export function pruneOld(db: Database, now: Date, days: number): void {
  if (days === 0) return;
  db.transaction(() => {
    const last = getMeta.runSync(db, { key: "last_prune_at" });
    if (last && now.getTime() - Date.parse(last.value) < DAY_MS) return;
    deleteRunsBefore.runSync(db, { cutoff: new Date(now.getTime() - days * DAY_MS).toISOString() });
    setMeta.runSync(db, { key: "last_prune_at", value: now.toISOString() });
  }).immediate();
}
