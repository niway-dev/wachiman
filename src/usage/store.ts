/** The usage log store: what the entry points call to record a run (spec, "How a run is recorded" and "When a write fails"). Every function here catches and never throws; nothing it prints goes to standard output. */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";
import type { CallCost } from "../cost.ts";
import { parseKeepDays } from "../history/store.ts";
import type { Command, Credential, Operation, RunState, TargetKind } from "./constants.ts";
import { applyLine, isBusy, markStale, openDatabase, openOrReplaceDamaged, pruneOld, setBusyTimeout, spendBudget } from "./database.ts";
import { describeMachine, ensureMachine, ensureProject, newId, projectIdentity, type ProjectIdentity } from "./identity.ts";
import type { CallRow, FileRow, FindingRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";
import { appendSpill, importSpill, newProcessState, spillFile, type ProcessState } from "./spill.ts";

const DEFAULT_USAGE_DAYS = 365;
const BUSY_TIMEOUT_MS = 2000;

/** What the entry point knows when a review starts. `configDir` is the folder of the `.wachiman.yml`. */
export interface RunStart {
  repoDir: string;
  configDir: string;
  command: Command;
  round?: number;
  targetKind: TargetKind;
  prNumber?: number;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  commits?: number;
  filesChanged?: number;
  linesAdded?: number;
  linesRemoved?: number;
  wachimanVersion: string;
  provider: string;
  providerVersion?: string;
  model?: string;
  effort?: string;
  profile?: string;
  credential: Credential;
}

/** What is known when a review ends. */
export interface RunEnd {
  state?: Extract<RunState, "complete" | "failed">;
  stop?: string;
  riskLevel?: string;
  findings?: number;
  filesReviewed?: number;
  filesSkipped?: number;
  files?: FileRow[];
  findingCounts?: FindingRow[];
}

export interface CallStart {
  operation: Operation;
  label?: string;
  model?: string;
}

export interface UsageStore {
  /** Inserts the run as `pending` and returns its id. */
  beginRun(start: RunStart): string;
  /** Inserts a `pending` call of the run and returns its id. */
  beginCall(runId: string, start: CallStart): string;
  /** Completes the call from the `CallCost` the cost line uses. A call that threw is `failed`: its cost is unknown. */
  endCall(callId: string, cost: CallCost, state?: Extract<RunState, "complete" | "failed">): void;
  endRun(runId: string, end: RunEnd): void;
  close(): void;
}

export interface StoreOptions {
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
  warn?: (text: string) => void;
  busyTimeoutMs?: number;
  /** What this process keeps across stores; a test passes its own. */
  state?: ProcessState;
}

const processState = newProcessState();

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Opens the store: the open sequence of the spec, with any failure turned into the spill path and one warning. */
export function openUsageStore(env: Record<string, string | undefined>, options: StoreOptions = {}): UsageStore {
  const now = options.now ?? (() => new Date());
  const state = options.state ?? processState;
  const isAlive = options.isAlive ?? processAlive;
  const warnLine =
    options.warn ??
    ((text: string) => {
      process.stderr.write(`${text}\n`);
    });
  const warnOnce = (key: string, text: string) => {
    if (state.warned.has(key)) return;
    state.warned.add(key);
    try {
      warnLine(text);
    } catch {
      return;
    }
  };

  let home: string | undefined;
  let db: Database | undefined;
  let openError: unknown;
  try {
    home = wachimanHome(env);
  } catch (error) {
    openError = error;
  }

  const giveUpOnLock = (error: unknown) => {
    if (isBusy(error)) state.spillOnly = true;
  };

  const busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  const deadline = Date.now() + busyTimeoutMs;
  if (home !== undefined && !state.spillOnly) {
    const path = join(home, "usage.sqlite");
    try {
      db = openOrReplaceDamaged(
        path,
        () => openDatabase(path, { busyTimeoutMs, deadline }),
        now,
        (renamed) =>
          warnOnce(
            "damaged",
            `wachiman: the usage log database was damaged. It was renamed to ${renamed} and a new one was created; nothing was deleted.`,
          ),
      );
    } catch (error) {
      openError = error;
      giveUpOnLock(error);
    }
  }
  if (db && home !== undefined) {
    const opened = db;
    try {
      const steps = [
        () => importSpill(opened, home, state, { now: now(), isAlive, deadline }),
        () => markStale(opened, now(), isAlive),
        () =>
          pruneOld(
            opened,
            now(),
            retentionDays(env, (text) => warnOnce("retention", text)),
          ),
      ];
      for (const step of steps) {
        if (Date.now() >= deadline) break;
        spendBudget(opened, deadline);
        step();
      }
      setBusyTimeout(opened, busyTimeoutMs);
    } catch (error) {
      openError = error;
      giveUpOnLock(error);
      if (isBusy(error)) {
        db.close();
        db = undefined;
      } else setBusyTimeout(db, busyTimeoutMs);
    }
  }

  /** The row goes to the database, or to this process's spill file, or nowhere; one warning says which. */
  function persist(spill: SpillLine) {
    let reason: unknown = openError ?? (state.spillOnly ? "the database stayed locked" : undefined);
    if (db && !state.spillOnly) {
      try {
        applyLine(db, spill);
        return;
      } catch (error) {
        reason = error;
        giveUpOnLock(error);
      }
    }
    let kept = false;
    if (home !== undefined) {
      try {
        appendSpill(home, state, spill);
        kept = true;
      } catch (error) {
        reason = reason ?? error;
      }
    }
    warnOnce(
      "write",
      kept
        ? `wachiman: could not write the usage log (${message(reason)}). The record is kept in ${spillFile(home as string, state)} and imported on the next run.`
        : `wachiman: could not write the usage log (${message(reason)}), and could not keep the record. The review is not affected.`,
    );
  }

  let machine: MachineRow | undefined;
  const projects = new Map<string, ProjectRow>();
  const runs = new Map<string, RunRow>();
  const calls = new Map<string, CallRow>();
  const files = new Map<string, FileRow[]>();
  const findingCounts = new Map<string, FindingRow[]>();

  const identities = new Map<string, ProjectIdentity>();
  const owners = (start: RunStart) => {
    const folder = `${start.repoDir}\0${start.configDir}`;
    let identity = identities.get(folder);
    if (!identity) {
      identity = projectIdentity(start.repoDir, start.configDir);
      identities.set(folder, identity);
    }
    const key = `${identity.repoKey}\0${identity.root}`;
    const at = now().toISOString();
    let project = projects.get(key);
    if (!machine || !project) {
      const machineRow: MachineRow = machine ?? { id: newId(), created_at: at, ...describeMachine() };
      const projectRow: ProjectRow = project ?? {
        id: newId(),
        repo_key: identity.repoKey,
        root: identity.root,
        group_name: null,
        name: identity.name,
        upload_id: newId(),
        created_at: at,
      };
      machine = machineRow;
      project = projectRow;
      if (db && !state.spillOnly) {
        try {
          machine = ensureMachine(db, machineRow);
          project = ensureProject(db, projectRow);
        } catch (error) {
          giveUpOnLock(error);
        }
      }
      projects.set(key, project);
    }
    return { machine, project };
  };

  const callsOf = (runId: string) => [...calls.values()].filter((c) => c.run_id === runId);
  const retotal = (run: RunRow) => {
    const own = callsOf(run.id);
    run.cost_usd = own.filter((c) => c.cost_known === 1).reduce((sum, c) => sum + (c.cost_usd ?? 0), 0);
    run.unknown_cost_calls = own.filter((c) => c.cost_known === 0).length;
  };
  const lineFor = (run: RunRow, extra: Partial<SpillLine> = {}): SpillLine => {
    const project = [...projects.values()].find((p) => p.id === run.project_id) as ProjectRow;
    return { machine: machine as MachineRow, project, run: { ...run }, ...extra };
  };

  return {
    beginRun(start) {
      const id = newId();
      try {
        const own = owners(start);
        const at = now().toISOString();
        const run: RunRow = {
          id,
          project_id: own.project.id,
          machine_id: own.machine.id,
          command: start.command,
          round: start.round ?? null,
          target_kind: start.targetKind,
          pr_number: start.prNumber ?? null,
          branch: start.branch ?? null,
          base_sha: start.baseSha ?? null,
          head_sha: start.headSha ?? null,
          commits: start.commits ?? null,
          files_changed: start.filesChanged ?? null,
          lines_added: start.linesAdded ?? null,
          lines_removed: start.linesRemoved ?? null,
          files_reviewed: null,
          files_skipped: null,
          wachiman_version: start.wachimanVersion,
          provider: start.provider,
          provider_version: start.providerVersion ?? null,
          model: start.model ?? null,
          effort: start.effort ?? null,
          profile: start.profile ?? null,
          credential: start.credential,
          state: "pending",
          pid: state.pid,
          heartbeat_at: at,
          stop: null,
          risk_level: null,
          findings: null,
          cost_usd: 0,
          unknown_cost_calls: 0,
          started_at: at,
          ended_at: null,
          imported: 0,
        };
        runs.set(id, run);
        persist(lineFor(run));
      } catch (error) {
        warnOnce("write", `wachiman: could not write the usage log (${message(error)}). The review is not affected.`);
      }
      return id;
    },

    beginCall(runId, start) {
      const id = newId();
      try {
        const run = runs.get(runId);
        if (!run) return id;
        const at = now().toISOString();
        const call: CallRow = {
          id,
          run_id: runId,
          seq: callsOf(runId).length + 1,
          operation: start.operation,
          label: start.label ?? null,
          model: start.model ?? null,
          state: "pending",
          turns: null,
          duration_ms: null,
          input_tokens: null,
          output_tokens: null,
          cache_read_tokens: null,
          cache_write_tokens: null,
          cost_usd: null,
          cost_known: null,
          terminal_reason: null,
          started_at: at,
          ended_at: null,
        };
        calls.set(id, call);
        run.heartbeat_at = at;
        persist(lineFor(run, { call: { ...call } }));
      } catch (error) {
        warnOnce("write", `wachiman: could not write the usage log (${message(error)}). The review is not affected.`);
      }
      return id;
    },

    endCall(callId, cost, callState = "complete") {
      try {
        const call = calls.get(callId);
        const run = call && runs.get(call.run_id);
        if (!call || !run) return;
        const at = now().toISOString();
        const known = callState === "complete" && cost.costKnown !== false;
        Object.assign(call, {
          state: callState,
          label: cost.label ?? call.label,
          model: cost.model || call.model,
          turns: cost.turns,
          duration_ms: cost.durationMs,
          input_tokens: cost.usage.input,
          output_tokens: cost.usage.output,
          cache_read_tokens: cost.usage.cacheRead,
          cache_write_tokens: cost.usage.cacheWrite,
          cost_usd: known ? cost.costUsd : null,
          cost_known: known ? 1 : 0,
          terminal_reason: cost.terminalReason,
          ended_at: at,
        } satisfies Partial<CallRow>);
        run.heartbeat_at = at;
        retotal(run);
        persist(lineFor(run, { call: { ...call } }));
      } catch (error) {
        warnOnce("write", `wachiman: could not write the usage log (${message(error)}). The review is not affected.`);
      }
    },

    endRun(runId, end) {
      try {
        const run = runs.get(runId);
        if (!run) return;
        const at = now().toISOString();
        Object.assign(run, {
          state: end.state ?? "complete",
          stop: end.stop ?? run.stop,
          risk_level: end.riskLevel ?? run.risk_level,
          findings: end.findings ?? run.findings,
          files_reviewed: end.filesReviewed ?? run.files_reviewed,
          files_skipped: end.filesSkipped ?? run.files_skipped,
          heartbeat_at: at,
          ended_at: at,
        } satisfies Partial<RunRow>);
        retotal(run);
        if (end.files) files.set(runId, end.files);
        if (end.findingCounts) findingCounts.set(runId, end.findingCounts);
        persist(
          lineFor(run, {
            ...(files.has(runId) ? { files: files.get(runId) } : {}),
            ...(findingCounts.has(runId) ? { findings: findingCounts.get(runId) } : {}),
          }),
        );
      } catch (error) {
        warnOnce("write", `wachiman: could not write the usage log (${message(error)}). The review is not affected.`);
      }
    },

    close() {
      const open = db;
      db = undefined;
      try {
        open?.close();
      } catch {
        return;
      }
    },
  };
}

/** `WACHIMAN_USAGE_DAYS` read like `WACHIMAN_HISTORY_DAYS`; an invalid value warns and keeps 365 (spec, "Retention setting"). */
function retentionDays(env: Record<string, string | undefined>, warn: (text: string) => void): number {
  const raw = env.WACHIMAN_USAGE_DAYS;
  if (raw === undefined || raw === "") return DEFAULT_USAGE_DAYS;
  try {
    return parseKeepDays("WACHIMAN_USAGE_DAYS", raw);
  } catch (error) {
    warn(`wachiman: ${message(error)} Keeping ${DEFAULT_USAGE_DAYS} days.`);
    return DEFAULT_USAGE_DAYS;
  }
}
