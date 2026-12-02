/** The two commands that work on the whole log rather than one run: `wachiman usage import` (AC10) and the usage half of `wachiman history --forget` (AC11, spec "Forget"). Loaded by dynamic import from `src/usage-admin.ts`; nothing here runs on GitHub Actions. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";
import { historyRoot, listKeys, readRuns } from "../history/store.ts";
import type { HistoryRun } from "../history/types.ts";
import { applyLine, openDatabase } from "./database.ts";
import { countForgettable, deleteProjectRuns, deleteProjects, getRunState } from "./generated/store.generated.js";
import { describeMachine, ensureMachine, newId } from "./identity.ts";
import { claimNotice, NOTICE } from "./notice.ts";
import type { FileRow, FindingRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";
import { parseSpillLine, spillDir } from "./spill.ts";

const BUSY_TIMEOUT_MS = 2000;
const SPILL_FILE = /\.jsonl(\.[0-9a-f-]{36}\.importing)?$/;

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
  skipped: number;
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
    const result: ImportResult = { imported: 0, skipped: 0 };
    for (const key of listKeys(root)) {
      for (const run of readRuns(root, key, io.warn)) {
        const line = lineOfHistoryRun(run, machine);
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
  /** Spill files removed or rewritten, `rejected.jsonl` included. */
  spillFiles: number;
  /** Databases set aside as damaged: named so the user can delete them, never deleted here. */
  damaged: string[];
}

/** Spec, "Forget". Throws when the store cannot be opened or the delete does not commit. With no `repoKey`, deletes every usage row. Does not create `usage.sqlite`. */
export function forgetUsage(env: Record<string, string | undefined>, repoKey: string | undefined): ForgetResult {
  const home = wachimanHome(env);
  const path = join(home, "usage.sqlite");
  const damaged = existsSync(home)
    ? readdirSync(home)
        .filter((n) => n.startsWith("usage.sqlite.damaged-") && !/-(wal|shm)$/.test(n))
        .sort()
        .map((n) => join(home, n))
    : [];
  // Spill lines first: an open that imports them must not bring back what the database no longer holds.
  const spillFiles = forgetSpill(home, repoKey);
  const result: ForgetResult = { runs: 0, projects: 0, spillFiles, damaged };
  if (!existsSync(path)) return result;
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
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
  return result;
}

function forgetSpill(home: string, repoKey: string | undefined): number {
  const dir = spillDir(home);
  if (!existsSync(dir)) return 0;
  let touched = 0;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (name === "rejected.jsonl" || repoKey === undefined) {
      if (name === "rejected.jsonl" || SPILL_FILE.test(name)) {
        rmSync(file, { force: true });
        touched++;
      }
      continue;
    }
    if (!SPILL_FILE.test(name)) continue;
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "");
    const kept = lines.filter((l) => parseSpillLine(l)?.project.repo_key !== repoKey);
    if (kept.length === lines.length) continue;
    touched++;
    if (kept.length === 0) {
      rmSync(file, { force: true });
      continue;
    }
    const temp = join(dirname(file), `.${basename(file)}.forget`);
    writeFileSync(temp, `${kept.join("\n")}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
  return touched;
}
