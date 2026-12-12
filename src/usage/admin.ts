/** `wachiman usage import` (AC10), `wachiman usage repair` and the usage half of `history --forget` (AC11). Loaded only by `src/usage-admin.ts`. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";
import { historyRoot, listKeys, readRunEntries } from "../history/store.ts";
import type { HistoryRun } from "../history/types.ts";
import {
  applyLine,
  beginForget,
  clearForgetInProgress,
  ForgetHappened,
  forgetGeneration,
  forgetInProgress,
  openDatabase,
} from "./database.ts";
import { countForgettable, deleteProjectRuns, deleteProjects, getRunState } from "./generated/store.generated.js";
import { describeMachine, ensureMachine, newId } from "./identity.ts";
import { claimNotice, NOTICE } from "./notice.ts";
import type { FileRow, FindingRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";
import type { ForgetPending, ForgetResult, ImportResult, RepairResult } from "./types.ts";
import { pairTwins, storedRuns, type TwinKey } from "./twins.ts";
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

// Usage log record, "Forget".
export class ForgetRunning extends Error {
  constructor(readonly pending: ForgetPending) {
    super("a forget did not finish");
  }
}

export function importHistory(
  env: Record<string, string | undefined>,
  io: { warn: (line: string) => void; now?: () => Date; beforeApply?: () => void },
): ImportResult {
  const home = wachimanHome(env);
  const now = io.now ?? (() => new Date());
  const path = join(home, "usage.sqlite");
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    const pending = forgetInProgress(db);
    if (pending) throw new ForgetRunning(pending);
    if (claimNotice(db, now())) io.warn(NOTICE);
    // A live row that only reached a spill file would otherwise be imported and then arrive as its own twin.
    try {
      drainSpill(db, home);
    } catch (error) {
      io.warn(`usage import: a spill file could not be applied first (${error instanceof Error ? error.message : String(error)})`);
    }
    const machine = machineOf(db, now());
    const root = historyRoot(home);
    const result: ImportResult = { imported: 0, skipped: 0, invalid: 0, interrupted: false };
    const generation = forgetGeneration(db);
    const entries: { line: SpillLine; usageRunId: string | undefined }[] = [];
    for (const key of listKeys(root)) {
      for (const { path: file, run } of readRunEntries(root, key, io.warn)) {
        try {
          entries.push({
            line: lineOfHistoryRun(run, machine),
            usageRunId: typeof run.usageRunId === "string" ? run.usageRunId : undefined,
          });
        } catch (error) {
          result.invalid++;
          io.warn(`usage import: ${file} skipped (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    }
    // A file that names its live run is matched exactly. One that does not (saved before it existed) is matched by content, once per live row.
    const hasRow = (id: string) => Boolean(getRunState.runSync(db, { id }));
    const named = entries.map((e) => e.usageRunId !== undefined && hasRow(e.usageRunId));
    const unnamed = entries.map((_, i) => i).filter((i) => entries[i]!.usageRunId === undefined && !hasRow(entries[i]!.line.run.id));
    const live = storedRuns(db, 0);
    const twins = pairTwins(
      unnamed.map((i) => keyOf(entries[i]!.line)),
      live,
    );
    const twinned = new Set([...twins.keys()].map((n) => unnamed[n]!));
    for (const [i, { line }] of entries.entries()) {
      if (named[i] || twinned.has(i) || hasRow(line.run.id)) {
        result.skipped++;
        continue;
      }
      io.beforeApply?.();
      if (!applied(db, line, generation)) {
        result.interrupted = true;
        return result;
      }
      result.imported++;
    }
    return result;
  } finally {
    db.close();
  }
}

const keyOf = (line: SpillLine): TwinKey => ({
  repoKey: line.project.repo_key,
  headSha: line.run.head_sha,
  findings: line.run.findings,
  costUsd: line.run.cost_usd,
  startedAt: line.run.started_at,
});

/**
 * `wachiman usage repair`: deletes each imported run that has a live twin (the rule in `./twins.ts`), with its calls, files and
 * finding counts. Live rows and run files are never touched. Running it again removes nothing.
 */
export function repairUsage(
  env: Record<string, string | undefined>,
  io: { warn: (line: string) => void; now?: () => Date } = { warn: () => {} },
): RepairResult {
  const home = wachimanHome(env);
  const path = join(home, "usage.sqlite");
  const result: RepairResult = { removed: 0, spendUsd: 0 };
  if (!existsSync(path)) return result;
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    const pending = forgetInProgress(db);
    if (pending) throw new ForgetRunning(pending);
    try {
      drainSpill(db, home);
    } catch (error) {
      io.warn(`usage repair: a spill file could not be applied first (${error instanceof Error ? error.message : String(error)})`);
    }
    db.transaction(() => {
      const imported = storedRuns(db, 1);
      const twins = pairTwins(imported, storedRuns(db, 0));
      const remove = db.query("delete from runs where id = ? and imported = 1");
      for (const i of twins.keys()) {
        remove.run(imported[i]!.id);
        result.removed++;
        result.spendUsd += imported[i]!.costUsd;
      }
    }).immediate();
    return result;
  } finally {
    db.close();
  }
}

// Usage log record, "Forget".
function applied(db: Database, line: SpillLine, generation: number): boolean {
  try {
    applyLine(db, line, generation, true);
    return true;
  } catch (error) {
    if (error instanceof ForgetHappened) return false;
    throw error;
  }
}

const machineOf = (db: Database, now: Date): MachineRow =>
  ensureMachine(db, { id: newId(), created_at: now.toISOString(), ...describeMachine() });

/** Usage log record, "Forget". Without `repoKey` it deletes every project and run. */
export function forgetUsage(
  env: Record<string, string | undefined>,
  repoKey: string | undefined,
  hooks: { afterClaim?: (plain: string) => void; repoPath?: string } = {},
): ForgetResult {
  const home = wachimanHome(env);
  const path = join(home, "usage.sqlite");
  const damaged = existsSync(home)
    ? readdirSync(home)
        .filter((n) => n.startsWith("usage.sqlite.damaged-") && !/-(wal|shm)$/.test(n))
        .sort()
        .map((n) => join(home, n))
    : [];
  const result: ForgetResult = { runs: 0, projects: 0, spillFiles: 0, damaged, markerSet: false };
  if (existsSync(path) || spillFileCount(home) > 0) {
    const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
    try {
      // Order matters: see the usage log record, "Forget".
      beginForget(db, repoKey === undefined ? undefined : { key: repoKey, path: hooks.repoPath ?? "" });
      result.markerSet = true;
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

// Usage log record, "Forget".
export function finishForget(env: Record<string, string | undefined>, repoKey: string | undefined): void {
  const path = join(wachimanHome(env), "usage.sqlite");
  if (!existsSync(path)) return;
  const db = openDatabase(path, { busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    clearForgetInProgress(db, repoKey);
  } finally {
    db.close();
  }
}
