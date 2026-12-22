/**
 * The usage.sqlite side of `wachiman ledger push`: reads finished local runs, marks confirmed
 * upload watermarks and toggles project send flags. Loaded only by the sync client (never by
 * Actions), and opens SQLite with a busy timeout because a review may be writing concurrently.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnGit } from "../evidence";
import { repositoryKey } from "../history/store";
import type { SyncConfig } from "./config";
import type { CallSource, FindingSource, ProjectSource, RunForIngest, RunSource } from "./payload";

const BUSY_TIMEOUT_MS = 2000;

export interface LoadedUsage {
  machineId?: string;
  runs: RunForIngest[];
}

export interface ConfirmedRun {
  id: string;
  callIds: readonly string[];
}

export const usagePath = (home: string) => join(home, "usage.sqlite");

export async function openUsage(path: string, readonly = false): Promise<Database> {
  const { Database } = await import("bun:sqlite");
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path);
  try {
    db.run(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (!readonly) db.run("pragma foreign_keys = on");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Resolve the current checkout's GitHub origin once, for projects whose key matches it.
 * Returns undefined for every other project (and when git fails or times out).
 */
export function currentCheckoutOrigin(): (repoKey: string) => string | undefined {
  let computed = false;
  let key: string | undefined;
  let origin: string | undefined;
  return (repoKey: string) => {
    if (!computed) {
      computed = true;
      try {
        const cwd = process.cwd();
        key = repositoryKey(cwd).key;
        const remote = spawnGit(["remote", "get-url", "origin"], { cwd, timeoutMs: 2000 });
        if (remote.status === 0) origin = remote.stdout.trim();
      } catch {
        key = undefined;
        origin = undefined;
      }
    }
    return key === repoKey ? origin : undefined;
  };
}

function projectMap(db: Database, all: boolean): Map<string, ProjectSource> {
  const rows = db.query("select id, repo_key, name, send from projects").all() as {
    id: string;
    repo_key: string;
    name: string;
    send: number;
  }[];
  const allowed = new Map<string, ProjectSource>();
  for (const row of rows) {
    if (all || row.send === 1) allowed.set(row.id, { id: row.id, repo_key: row.repo_key, name: row.name, send: row.send });
  }
  return allowed;
}

function callsOf(db: Database, runId: string): CallSource[] {
  return db
    .query(
      `select id, run_id, seq, operation, label, model, turns, duration_ms, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, cost_usd, cost_known, terminal_reason
       from calls where run_id = ? order by seq, id`,
    )
    .all(runId) as CallSource[];
}

function findingsOf(db: Database, runId: string): FindingSource[] {
  return db.query("select severity, topic, count from run_findings where run_id = ?").all(runId) as FindingSource[];
}

export async function readUsage(
  home: string,
  config: SyncConfig,
  all: boolean,
  originForProject: (repoKey: string) => string | undefined,
): Promise<LoadedUsage> {
  const path = usagePath(home);
  if (!existsSync(path)) return { runs: [] };
  const db = await openUsage(path, true);
  try {
    const machine = db.query("select id from machines where one = 1").get() as { id: string } | null;
    if (!machine) return { runs: [] };
    const allowed = projectMap(db, all || config.mode === "all");
    for (const project of allowed.values()) {
      const found = originForProject(project.repo_key);
      if (found !== undefined) project.origin = found;
    }
    const rows = db
      .query(
        `select id, project_id, command, target_kind, wachiman_version, effort, state, stop,
                started_at, ended_at, cost_usd, credential
         from runs where state in ('complete', 'failed') and uploaded_at is null
         order by started_at, id`,
      )
      .all() as RunSource[];
    const runs: RunForIngest[] = [];
    for (const run of rows) {
      const project = allowed.get(run.project_id);
      if (!project) continue;
      runs.push({ run, project, calls: callsOf(db, run.id), findings: findingsOf(db, run.id) });
    }
    return { machineId: machine.id, runs };
  } finally {
    db.close();
  }
}

export async function markUploaded(path: string, confirmed: readonly ConfirmedRun[], at: string): Promise<void> {
  if (confirmed.length === 0) return;
  const db = await openUsage(path);
  try {
    db.transaction(() => {
      const run = db.prepare("update runs set uploaded_at = ? where id = ? and uploaded_at is null");
      const call = db.prepare("update calls set uploaded_at = ? where id = ? and uploaded_at is null");
      for (const item of confirmed) {
        run.run(at, item.id);
        for (const callId of item.callIds) call.run(at, callId);
      }
    })();
  } finally {
    db.close();
  }
}

/** Toggle `projects.send` for every project row of `repoKey`; returns the rows changed. */
export async function setProjectSend(home: string, repoKey: string, send: boolean): Promise<number> {
  const path = usagePath(home);
  if (!existsSync(path)) return 0;
  const db = await openUsage(path);
  try {
    return db.query("update projects set send = ? where repo_key = ?").run(send ? 1 : 0, repoKey).changes;
  } finally {
    db.close();
  }
}
