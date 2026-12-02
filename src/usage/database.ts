/** Everything that touches the database file: the open sequence, the forward-only upsert, stale runs and pruning (spec, "How a run is recorded", "Pruning", "Runs that never finished"). */
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync } from "node:fs";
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

/** The error and every cause under it. */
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

/** SQLite gave up waiting for a lock. */
export const isBusy = (error: unknown) =>
  chain(error).some((e) => /^SQLITE_(BUSY|LOCKED)/.test(e.code) || /database is locked|database table is locked/i.test(e.message));

/** SQLite says the file is not a database or is corrupt. */
export const isDamaged = (error: unknown) =>
  chain(error).some((e) => /^SQLITE_(NOTADB|CORRUPT)/.test(e.code) || /file is not a database|malformed|corrupt/i.test(e.message));

export interface OpenOptions {
  busyTimeoutMs: number;
}

/** Opens the file in the order of the spec: busy timeout, WAL, foreign keys, migrations. Throws on any failure; the caller decides between spill and rename. */
export function openDatabase(path: string, { busyTimeoutMs }: OpenOptions): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new Database(path);
  const deadline = Date.now() + busyTimeoutMs;
  try {
    db.run(`pragma busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    for (;;) {
      try {
        db.run("pragma journal_mode = wal");
        db.run("pragma foreign_keys = on");
        migrateWithRetry(db);
        return db;
      } catch (error) {
        // a busy open is retried until the busy timeout has passed (spec, "How a run is recorded", step 1)
        if (!isBusy(error) || Date.now() >= deadline) throw error;
        Bun.sleepSync(5 + Math.random() * 20);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Runs the migrations, trying again after a failure (spec, "How a run is recorded", step 1). */
function migrateWithRetry(db: Database) {
  for (let attempt = 1; ; attempt++) {
    try {
      migrate(db);
      return;
    } catch (error) {
      if (attempt >= MIGRATION_ATTEMPTS || isDamaged(error)) throw error;
    }
  }
}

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
