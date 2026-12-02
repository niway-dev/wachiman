/** How `local`, `loop` and `ask` record a run in the usage log (spec, "How a run is recorded"). The only module that loads `src/usage/` (by dynamic import), so GitHub Actions never does (AC9, ADR 0066 decision 6). */
import type { LocalRefs } from "./connectors/local-git";
import type { CallRecorder, ReviewInput, ReviewResult } from "./engine";
import type { ProviderAdapter } from "./providers/types";
import type { RunEnd, RunStart, UsageStore } from "./usage/types.ts";

/** What `runLoop` tells `runLocal` about the review it asks for. */
export interface UsageContext {
  command: "loop";
  round: number;
}

// Held in a constant so the root type check does not follow it: spec, "How a run is recorded", step 1.
const STORE = "./usage/store.ts";
type StoreModule = { openUsageStore(env: Record<string, string | undefined>, options?: { warn?: (text: string) => void }): UsageStore };

const TERMINAL_REASONS = ["success", "budget", "turns", "timeout", "error", "no result"];
const knownReason = (reason: string) => (TERMINAL_REASONS.includes(reason) ? reason : "error");

export interface UsageRun {
  /** Starts the run and returns the recorder `runProvider` takes; undefined when nothing is recorded. */
  begin(start: RunStart): CallRecorder | undefined;
  /** Completes the run once; later calls do nothing. */
  end(end: RunEnd): void;
  /** Closes the run as failed when it was begun and not ended, then the store. */
  close(): void;
}

const NOTHING: UsageRun = { begin: () => undefined, end: () => {}, close: () => {} };

/** Opens the store. A failure to load it prints one warning and returns a run that records nothing. */
export async function openUsageRun(
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
  load: () => Promise<StoreModule> = () => import(STORE),
): Promise<UsageRun> {
  let store: UsageStore;
  try {
    store = (await load()).openUsageStore(env, { warn });
  } catch (error) {
    warn(
      `wachiman: the usage log could not be loaded (${error instanceof Error ? error.message : String(error)}). The review is not affected.`,
    );
    return NOTHING;
  }
  let warned = false;
  // Spec, "When a write fails": a store that throws costs one warning and never reaches the review (ADR 0066 decision 4).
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

/** Spec, "How a run is recorded", step 4. */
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
