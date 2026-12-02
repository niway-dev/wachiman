/** The two commands that work on the whole log rather than one run: `wachiman usage import` (AC10) and the usage half of `wachiman history --forget` (AC11, spec "Forget"). Loaded by dynamic import from `src/usage-admin.ts`; nothing here runs on GitHub Actions. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";
import { historyRoot, listKeys, readRunEntries } from "../history/store.ts";
import type { HistoryRun } from "../history/types.ts";
import { applyLine, bumpForgetGeneration, openDatabase } from "./database.ts";
import { countForgettable, deleteProjectRuns, deleteProjects, getRunState } from "./generated/store.generated.js";
import { describeMachine, ensureMachine, newId } from "./identity.ts";
import { claimNotice, NOTICE } from "./notice.ts";
import type { FileRow, FindingRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";
import { drainSpill, spillDir, spillFileCount } from "./spill.ts";

const BUSY_TIMEOUT_MS = 2000;

/** A UUID-shaped id from what the run file says, so the same file is the same run on every import. */
const importedId = (run: HistoryRun) => {
  const h = createHash("sha256")
    .update(`wachiman-usage-import\0${JSON.stringify(run)}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

const targetKind = (kind: string | undefined): RunRow["target_kind"] =>
  kind === "pull-request" ? "pull-request" : kind === "working-tree" ? "working-tree" : "branch";

/** Maps one run file to the rows of the log. What the file lacks stays null; the file never names the credential, so it is `unknown`. */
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

export interface ImportResult {
  imported: number;
  /** Already in the log. */
  skipped: number;
  /** Records that could not be mapped; each is named on the warning channel. */
  invalid: number;
}

/** Spec, AC10. Reads every run file under `history/`, inserts each run that is not there yet, and never touches a run already stored. */
export function importHistory(
  env: Record<string, string | undefined>,
  io: { warn: (line: string) => void; now?: () => Date },
): ImportResult {
  const home = wachimanHome(env);
  const now = io.now ?? (() => new Date());
  const path = join(home, "usage.sqlite");
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    if (claimNotice(db, now())) io.warn(NOTICE);
    const machine = machineOf(db, now());
    const root = historyRoot(home);
    const result: ImportResult = { imported: 0, skipped: 0, invalid: 0 };
    for (const key of listKeys(root)) {
      for (const { path: file, run } of readRunEntries(root, key, io.warn)) {
        let line: SpillLine;
        try {
          line = lineOfHistoryRun(run, machine);
        } catch (error) {
          // One record that cannot be mapped must not block the ones after it, now or on a later import.
          result.invalid++;
          io.warn(`usage import: ${file} skipped (${error instanceof Error ? error.message : String(error)})`);
          continue;
        }
        if (getRunState.runSync(db, { id: line.run.id })) {
          result.skipped++;
          continue;
        }
        applyLine(db, line);
        result.imported++;
      }
    }
    return result;
  } finally {
    db.close();
  }
}

const machineOf = (db: Database, now: Date): MachineRow =>
  ensureMachine(db, { id: newId(), created_at: now.toISOString(), ...describeMachine() });

export interface ForgetResult {
  runs: number;
  projects: number;
  /** Spill files applied and removed (`rejected.jsonl` is removed too and not counted). */
  spillFiles: number;
  /** Databases set aside as damaged: named so the user can delete them, never deleted here. */
  damaged: string[];
}

/**
 * Spec, "Forget". Throws when the store cannot be opened or the delete does not commit. With no `repoKey`,
 * deletes every usage row. Creates `usage.sqlite` only when spill files wait for it, because their lines must
 * be applied before anything is deleted.
 */
export function forgetUsage(env: Record<string, string | undefined>, repoKey: string | undefined): ForgetResult {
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
      // 1. An importer that already read a file stops before its next line. 2. Every spill file is applied and
      // removed, so none can bring rows back and none is rewritten under a live writer. 3. One transaction deletes.
      bumpForgetGeneration(db);
      result.spillFiles = drainSpill(db, home);
      db.transaction(() => {
        const counts = countForgettable.runSync(db, { repo_key: repoKey ?? "" });
        result.runs = Number(counts?.runs ?? 0);
        result.projects = Number(counts?.projects ?? 0);
        // Calls, run files and finding counts go with their run (ON DELETE CASCADE); the projects go after their runs.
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
