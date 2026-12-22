/** How `local`, `loop` and `ask` record a run in the usage log (usage log record, docs/research/2026-12-12-usage-log-record.md, "How a run is recorded"). The only module that loads `src/usage/` (by dynamic import), so GitHub Actions never does (AC9; docs/features/usage-log.md, contract "Actions never loads it"). */
import type { LocalRefs } from "./connectors/local-git";
import type { CallRecorder, ReviewInput, ReviewResult } from "./engine";
import type { ProviderAdapter } from "./providers/types";
import { GIT_BASE_ARGS, gitEnv, spawnGit, type GitResult, type GitRunner } from "./evidence.ts";
import type { RunEnd, RunStart, UsageStore } from "./usage/types.ts";

export interface UsageContext {
  command: "loop";
  round: number;
}

// Usage log record, "How a run is recorded", step 1.
const STORE = "./usage/store.ts";
const TODAY = "./usage/today.ts";
type StoreModule = {
  openUsageStore(
    env: Record<string, string | undefined>,
    options?: { warn?: (text: string) => void; git?: GitRunner; deferTidy?: boolean },
  ): UsageStore;
};

/**
 * What the usage log says this machine spent today (UTC), or undefined when it cannot be read; never throws.
 * Read for `WACHIMAN_LOCAL_DAILY_BUDGET_USD` (docs/features/spend-limits.md). Loads the module only when a daily budget is set.
 */
export async function spentTodayUsd(
  env: Record<string, string | undefined>,
  now: Date = new Date(),
  load: () => Promise<{ todaySpendUsd(env: Record<string, string | undefined>, now?: Date): number | undefined }> = () => import(TODAY),
): Promise<number | undefined> {
  try {
    return (await load()).todaySpendUsd(env, now);
  } catch {
    return undefined;
  }
}

// Usage log record, "How a run is recorded", step 1, "Off the start-up path".
export const IDENTITY_CALLS = [
  ["rev-parse", "--git-common-dir", "--show-toplevel"],
  ["remote", "get-url", "origin"],
];
export const IDENTITY_CAP_MS = 2000;

async function runGitAsync(args: string[], cwd: string): Promise<GitResult> {
  try {
    const child = Bun.spawn(["git", ...GIT_BASE_ARGS, ...args], {
      cwd,
      env: gitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: IDENTITY_CAP_MS,
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return child.signalCode
      ? { status: null, stdout, stderr, timedOut: true, error: `stopped by ${child.signalCode}` }
      : { status, stdout, stderr };
  } catch (error) {
    return { status: null, stdout: "", error: error instanceof Error ? error.message : String(error) };
  }
}

export function prefetchedGit(repoDir: string): Promise<GitRunner> {
  const started = IDENTITY_CALLS.map((args) => runGitAsync(args, repoDir));
  return Promise.all(started).then((results) => (args, opts) => {
    const at = opts.cwd === repoDir ? IDENTITY_CALLS.findIndex((call) => call.join(" ") === args.join(" ")) : -1;
    return at >= 0 && (results[at]!.status !== null || results[at]!.timedOut) ? results[at]! : spawnGit(args, opts);
  });
}

const TERMINAL_REASONS = ["success", "budget", "turns", "timeout", "error", "no result"];
const knownReason = (reason: string) => (TERMINAL_REASONS.includes(reason) ? reason : "error");

export interface UsageRun {
  begin(start: RunStart): CallRecorder | undefined;
  /** The id `begin` recorded the run under, for the run file to carry; undefined before `begin` or when nothing was recorded. */
  runId(): string | undefined;
  /** Completes the run once; later calls do nothing. */
  end(end: RunEnd): void;
  /** Closes the run as failed when it was begun and not ended, then the store. */
  close(): void;
}

/** A run that records nothing. */
export const NOTHING: UsageRun = { begin: () => undefined, runId: () => undefined, end: () => {}, close: () => {} };

export async function openUsageRun(
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
  load: () => Promise<StoreModule> = () => import(STORE),
  repoDir?: string,
): Promise<UsageRun> {
  let store: UsageStore;
  try {
    const git = repoDir === undefined ? undefined : prefetchedGit(repoDir);
    const loaded = await load();
    store = loaded.openUsageStore(env, { warn, git: await git, deferTidy: true });
  } catch (error) {
    warn(
      `wachiman: the usage log could not be loaded (${error instanceof Error ? error.message : String(error)}). The review is not affected.`,
    );
    return NOTHING;
  }
  let warned = false;
  // Usage log record, "When a write fails": a store that throws costs one warning and never reaches the review (docs/features/usage-log.md, contract "Nothing reaches the review").
  const isolated = <T>(fallback: T, step: () => T): T => {
    try {
      return step();
    } catch (error) {
      if (!warned) {
        warned = true;
        try {
          warn(
            `wachiman: could not write the usage log (${error instanceof Error ? error.message : String(error)}). The review is not affected.`,
          );
        } catch {
          return fallback;
        }
      }
      return fallback;
    }
  };
  let runId: string | undefined;
  let ended = false;
  const finish = (end: RunEnd) => {
    if (runId === undefined || ended) return;
    ended = true;
    const id = runId;
    isolated(undefined, () => store.endRun(id, end));
  };
  return {
    begin(start) {
      const id = isolated<string | undefined>(undefined, () => store.beginRun(start));
      if (id === undefined) return undefined;
      runId = id;
      return {
        beginCall: (call) => isolated("", () => store.beginCall(id, call)),
        endCall: (callId, cost, state) =>
          isolated(undefined, () => store.endCall(callId, { ...cost, terminalReason: knownReason(cost.terminalReason) }, state)),
      };
    },
    runId: () => runId,
    end: finish,
    close() {
      try {
        finish({ state: "failed", stop: "error" });
      } finally {
        isolated(undefined, () => store.close());
      }
    },
  };
}

export function runStartOf(p: {
  command: RunStart["command"];
  round?: number;
  repoDir: string;
  input: ReviewInput;
  refs?: LocalRefs;
  config: { model: string; effort?: string };
  provider: Pick<ProviderAdapter, "auth" | "name">;
  engineVersion: string;
}): RunStart {
  const { input, refs } = p;
  const targetKind =
    input.change.kind === "working-tree"
      ? "working-tree"
      : refs?.mode?.kind === "commit"
        ? "commit"
        : refs?.mode?.kind === "from"
          ? "range"
          : "branch";
  return {
    repoDir: p.repoDir,
    configDir: p.repoDir,
    command: p.command,
    ...(p.round !== undefined ? { round: p.round } : {}),
    targetKind,
    branch: input.change.head.ref,
    baseSha: input.change.base.sha,
    headSha: input.change.head.sha,
    ...(refs ? { commits: refs.depth } : {}),
    filesChanged: input.files.length,
    linesAdded: input.files.reduce((n, f) => n + f.additions, 0),
    linesRemoved: input.files.reduce((n, f) => n + f.deletions, 0),
    wachimanVersion: p.engineVersion,
    provider: p.provider.name,
    model: p.config.model,
    ...(p.config.effort ? { effort: p.config.effort } : {}),
    credential: p.provider.auth ?? "unknown",
  };
}

/** The run `wachiman memory seed` records for its one model call: a commit, not a change under review. */
export function seedRunStart(p: {
  repoDir: string;
  sha: string;
  config: { model: string; effort?: string };
  provider: Pick<ProviderAdapter, "auth" | "name">;
  engineVersion: string;
}): RunStart {
  return {
    repoDir: p.repoDir,
    configDir: p.repoDir,
    command: "seed",
    targetKind: "commit",
    baseSha: p.sha,
    headSha: p.sha,
    wachimanVersion: p.engineVersion,
    provider: p.provider.name,
    model: p.config.model,
    ...(p.config.effort ? { effort: p.config.effort } : {}),
    credential: p.provider.auth ?? "unknown",
  };
}

/** Usage log record, "How a run is recorded", step 4. */
export function runEndOf(result: ReviewResult, input: ReviewInput, exitCode: number): RunEnd {
  const sizes = new Map(input.files.map((f) => [f.filename, f]));
  const reviewed = new Set(result.coverage.reviewed);
  const counts = new Map<string, { severity: string; topic: string; count: number }>();
  for (const f of result.findings) {
    const key = `${f.severity}\0${f.topic}`;
    const row = counts.get(key) ?? { severity: f.severity, topic: f.topic, count: 0 };
    row.count++;
    counts.set(key, row);
  }
  return {
    state: exitCode === 0 ? "complete" : "failed",
    stop: result.execution.stop,
    findings: result.findings.length,
    filesReviewed: result.coverage.reviewed.length,
    filesSkipped: result.coverage.skipped.length,
    files: result.coverage.expected.map((path) => ({
      path,
      lines_added: sizes.get(path)?.additions ?? null,
      lines_removed: sizes.get(path)?.deletions ?? null,
      reviewed: reviewed.has(path) ? 1 : 0,
    })),
    findingCounts: [...counts.values()],
  };
}

/** Opt-in post-run sync; loaded dynamically after the usage run closes so Actions never imports the sync client. */
export async function triggerAutoSync(env: Record<string, string | undefined>, warn: (line: string) => void): Promise<void> {
  try {
    const mod = await import("./ledger-sync/auto.ts");
    await mod.triggerAfterRunSync(env, warn);
  } catch (error) {
    try {
      warn(`wachiman: ledger auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // A warning that itself fails still never changes the run.
    }
  }
}
