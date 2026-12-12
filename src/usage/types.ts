/** The shape the entry points use to record a run. Kept apart from `store.ts` so the engine's type check never follows the store's `.sql` imports (docs/features/usage-store-build.md). */
import type { CallCost } from "../cost.ts";
import type { Command, Credential, Operation, RunState, TargetKind } from "./constants.ts";
import type { FileRow, FindingRow } from "./rows.ts";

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
  /** Usage log record, "How a run is recorded", step 3. */
  endCall(callId: string, cost: CallCost, state?: Extract<RunState, "complete" | "failed">): void;
  endRun(runId: string, end: RunEnd): void;
  close(): void;
}

/** What `usage import` reports: `skipped` runs were already in the log, `invalid` records could not be mapped. */
export interface ImportResult {
  imported: number;
  skipped: number;
  invalid: number;
  interrupted: boolean;
}

/** What `usage repair` reports: the imported runs it removed because a live row already holds them, and the spend those rows had added. */
export interface RepairResult {
  removed: number;
  spendUsd: number;
}

/** What `usage repair` reports: the imported runs it deleted because a live row already holds them, and the spend those rows had added. */
export interface RepairResult {
  removed: number;
  spendUsd: number;
}

// Usage log record, "Forget".
export interface ForgetPending {
  all: boolean;
  repos: { key: string; path: string }[];
}

export interface ForgetResult {
  runs: number;
  projects: number;
  spillFiles: number;
  damaged: string[];
  markerSet: boolean;
}
