/** `wachiman usage import` (AC10) and the usage half of `history --forget` (AC11). Loaded only by `src/usage-admin.ts`. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";
import { historyRoot, listKeys, readRunEntries } from "../history/store.ts";
import type { HistoryRun } from "../history/types.ts";
import {
  applyLine,
  bumpForgetGeneration,
  clearForgetInProgress,
  ForgetHappened,
  forgetGeneration,
  forgetInProgress,
  markForgetInProgress,
  openDatabase,
} from "./database.ts";
import { countForgettable, deleteProjectRuns, deleteProjects, getRunState } from "./generated/store.generated.js";
import { describeMachine, ensureMachine, newId } from "./identity.ts";
import { claimNotice, NOTICE } from "./notice.ts";
import type { FileRow, FindingRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";
import type { ForgetResult, ImportResult } from "./types.ts";
import { drainSpill, spillDir, spillFileCount } from "./spill.ts";

const BUSY_TIMEOUT_MS = 2000;

const importedId = (run: HistoryRun) => {
  const h = createHash("sha256")
    .update(`wachiman-usage-import\0${JSON.stringify(run)}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

const targetKind = (kind: string | undefined): RunRow["target_kind"] =>
  kind === "pull-request" ? "pull-request" : kind === "working-tree" ? "working-tree" : "branch";

export function lineOfHistoryRun(run: HistoryRun, machine: MachineRow): SpillLine {
  const { result } = run;
  const id = importedId(run);
  const project: ProjectRow = {
    id: `p-${id}`,
    repo_key: run.repository.key,
    root: "",
    group_name: null,
    name: run.repository.name,
    upload_id: `u-${id}`,
    created_at: run.savedAt,
  };
  const reviewed = new Set(result.coverage?.reviewed ?? []);
  const counts = new Map<string, FindingRow>();
  for (const f of result.findings ?? []) {
    const key = `${f.severity}\0${f.topic}`;
    const row = counts.get(key) ?? { severity: f.severity, topic: f.topic, count: 0 };
    row.count++;
    counts.set(key, row);
  }
  const duration = result.execution?.durationMs;
  const started = typeof duration === "number" ? new Date(Date.parse(run.savedAt) - duration).toISOString() : run.savedAt;
  const row: RunRow = {
    id,
    project_id: project.id,
    machine_id: machine.id,
    command: "local",
    round: null,
    target_kind: targetKind(result.change?.kind),
    pr_number: null,
    branch: result.change?.head?.ref ?? null,
    base_sha: result.change?.base?.sha ?? null,
    head_sha: result.change?.head?.sha ?? null,
    commits: null,
    files_changed: null,
    lines_added: null,
    lines_removed: null,
    files_reviewed: result.coverage?.reviewed?.length ?? null,
    files_skipped: result.coverage?.skipped?.length ?? null,
    wachiman_version: run.engine?.version ?? "unknown",
    provider: result.provider?.label ?? "unknown",
    provider_version: null,
    model: result.provider?.model ?? null,
    effort: result.provider?.effort ?? null,
    profile: result.provider?.profile ?? null,
    credential: "unknown",
    state: "complete",
    pid: null,
    heartbeat_at: null,
    stop: result.execution?.stop ?? null,
    risk_level: null,
    findings: result.findings?.length ?? null,
    cost_usd: result.execution?.costUsdEstimate ?? 0,
    unknown_cost_calls: 0,
    started_at: started,
    ended_at: run.savedAt,
    imported: 1,
  };
  const files: FileRow[] = (result.coverage?.expected ?? []).map((path) => ({
    path,
    lines_added: null,
    lines_removed: null,
    reviewed: reviewed.has(path) ? 1 : 0,
  }));
  return { machine, project, run: row, files, findings: [...counts.values()] };
}

/** Thrown by `importHistory` when a forget is running, or was interrupted while its process is still alive. */
export class ForgetRunning extends Error {}

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export function importHistory(
  env: Record<string, string | undefined>,
  io: { warn: (line: string) => void; now?: () => Date; beforeApply?: () => void; isAlive?: (pid: number) => boolean },
): ImportResult {
  const isAlive = io.isAlive ?? processAlive;
  const home = wachimanHome(env);
  const now = io.now ?? (() => new Date());
  const path = join(home, "usage.sqlite");
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    if (forgetInProgress(db, isAlive)) throw new ForgetRunning("a forget is running");
    if (claimNotice(db, now())) io.warn(NOTICE);
    const machine = machineOf(db, now());
    const root = historyRoot(home);
    const result: ImportResult = { imported: 0, skipped: 0, invalid: 0, interrupted: false };
    const generation = forgetGeneration(db);
    for (const key of listKeys(root)) {
      for (const { path: file, run } of readRunEntries(root, key, io.warn)) {
        let line: SpillLine;
        try {
          line = lineOfHistoryRun(run, machine);
        } catch (error) {
          result.invalid++;
          io.warn(`usage import: ${file} skipped (${error instanceof Error ? error.message : String(error)})`);
          continue;
        }
        if (getRunState.runSync(db, { id: line.run.id })) {
          result.skipped++;
          continue;
        }
        io.beforeApply?.();
        if (!applied(db, line, generation, isAlive)) {
          result.interrupted = true;
          return result;
        }
        result.imported++;
      }
    }
    return result;
  } finally {
    db.close();
  }
}

// Spec, "Forget".
function applied(db: Database, line: SpillLine, generation: number, isAlive: (pid: number) => boolean): boolean {
  try {
    applyLine(db, line, generation, { generation, isAlive });
    return true;
  } catch (error) {
    if (error instanceof ForgetHappened) return false;
    throw error;
  }
}

const machineOf = (db: Database, now: Date): MachineRow =>
  ensureMachine(db, { id: newId(), created_at: now.toISOString(), ...describeMachine() });

/** Spec, "Forget". Without `repoKey` it deletes every project and run. */
export function forgetUsage(
  env: Record<string, string | undefined>,
  repoKey: string | undefined,
  hooks: { afterClaim?: (plain: string) => void; pid?: number; now?: () => Date } = {},
): ForgetResult {
  const home = wachimanHome(env);
  const path = join(home, "usage.sqlite");
  const damaged = existsSync(home)
    ? readdirSync(home)
        .filter((n) => n.startsWith("usage.sqlite.damaged-") && !/-(wal|shm)$/.test(n))
        .sort()
        .map((n) => join(home, n))
    : [];
  const result: ForgetResult = { runs: 0, projects: 0, spillFiles: 0, damaged };
  if (existsSync(path) || spillFileCount(home) > 0) {
    const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
    try {
      // Order matters: see the spec, "Forget".
      markForgetInProgress(db, hooks.pid ?? process.pid, (hooks.now ?? (() => new Date()))());
      bumpForgetGeneration(db);
      result.spillFiles = drainSpill(db, home, hooks);
      db.transaction(() => {
        const counts = countForgettable.runSync(db, { repo_key: repoKey ?? "" });
        result.runs = Number(counts?.runs ?? 0);
        result.projects = Number(counts?.projects ?? 0);
        deleteProjectRuns.runSync(db, { repo_key: repoKey ?? "" });
        deleteProjects.runSync(db, { repo_key: repoKey ?? "" });
      }).immediate();
    } finally {
      db.close();
    }
  }
  rmSync(join(spillDir(home), "rejected.jsonl"), { force: true });
  return result;
}

/** Spec, "Forget": called once the run files are deleted. Never creates the database. */
export function finishForget(env: Record<string, string | undefined>): void {
  const path = join(wachimanHome(env), "usage.sqlite");
  if (!existsSync(path)) return;
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    clearForgetInProgress(db);
  } finally {
    db.close();
  }
}
