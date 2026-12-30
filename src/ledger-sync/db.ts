/**
 * SQLite reader/watermark helper for `wachiman ledger push` (docs/features/spend-report.md).
 * Loaded dynamically only by the sync client so Actions never imports `bun:sqlite`.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnGit, type GitRunner } from "../evidence";
import { repositoryKey } from "../history/store";
import type { CallSource, FindingSource, ProjectSource, RunForIngest, RunSource } from "./payload";

const BUSY_TIMEOUT_MS = 2000;
const GIT_TIMEOUT_MS = 2000;

export interface CurrentCheckout {
  repoKey: string;
  origin?: string;
}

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

export function resolveCurrentCheckout(cwd: string = process.cwd(), git: GitRunner = spawnGit): CurrentCheckout {
  const repo = repositoryKey(cwd, git);
  // Read the raw `origin` URL instead of `repo.remote`: `normaliseRemote` strips SCP userinfo
  // aggressively and can turn a non-GitHub remote containing `@github.com:` into `ssh://github.com/...`.
  const remote = git(["remote", "get-url", "origin"], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  const raw = remote.status === 0 ? remote.stdout.trim() : "";
  return { repoKey: repo.key, ...(raw === "" ? {} : { origin: raw }) };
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

export async function readUsage(home: string, checkout: { repoKey: string; origin: string }): Promise<LoadedUsage> {
  const path = usagePath(home);
  if (!existsSync(path)) return { runs: [] };
  const db = await openUsage(path, true);
  try {
    const machine = db.query("select id from machines where one = 1").get() as { id: string } | null;
    if (!machine) return { runs: [] };
    const projectRows = db.query("select id, repo_key, name from projects where repo_key = ?").all(checkout.repoKey) as {
      id: string;
      repo_key: string;
      name: string;
    }[];
    if (projectRows.length === 0) return { machineId: machine.id, runs: [] };
    const allowed = new Map<string, ProjectSource>(
      projectRows.map((row) => [row.id, { id: row.id, repo_key: row.repo_key, name: row.name, origin: checkout.origin }]),
    );
    const placeholders = projectRows.map(() => "?").join(", ");
    const rows = db
      .query(
        `select id, project_id, command, target_kind, wachiman_version, effort, state, stop,
                started_at, ended_at, cost_usd, credential
         from runs where project_id in (${placeholders}) and command != 'eval' and state in ('complete', 'failed') and uploaded_at is null
         order by started_at, id`,
      )
      .all(...projectRows.map((project) => project.id)) as RunSource[];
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
