/** The rows of the usage log, with the column names of the schema (usage log record, Schema). A spill line carries these rows as they stand. */
import type { Command, Credential, Operation, RunState, TargetKind } from "./constants.ts";

export interface MachineRow {
  id: string;
  created_at: string;
  os: string | null;
  arch: string | null;
  cpu: string | null;
  memory_gb: number | null;
}

export interface ProjectRow {
  id: string;
  repo_key: string;
  root: string;
  group_name: string | null;
  name: string;
  upload_id: string;
  created_at: string;
}

export interface RunRow {
  id: string;
  project_id: string;
  machine_id: string;
  command: Command;
  round: number | null;
  target_kind: TargetKind;
  pr_number: number | null;
  branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  commits: number | null;
  files_changed: number | null;
  lines_added: number | null;
  lines_removed: number | null;
  files_reviewed: number | null;
  files_skipped: number | null;
  wachiman_version: string;
  provider: string;
  provider_version: string | null;
  model: string | null;
  effort: string | null;
  profile: string | null;
  credential: Credential;
  state: RunState;
  pid: number | null;
  heartbeat_at: string | null;
  stop: string | null;
  risk_level: string | null;
  findings: number | null;
  cost_usd: number;
  unknown_cost_calls: number;
  started_at: string;
  ended_at: string | null;
  imported: number;
}

export interface CallRow {
  id: string;
  run_id: string;
  seq: number;
  operation: Operation;
  label: string | null;
  model: string | null;
  state: RunState;
  turns: number | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_known: number | null;
  terminal_reason: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface FileRow {
  path: string;
  lines_added: number | null;
  lines_removed: number | null;
  reviewed: number;
}

export interface FindingRow {
  severity: string;
  topic: string;
  count: number;
}

/** One line of a spill file: a whole row as it stands, with the rows it needs, so no line depends on another (usage log record, "When a write fails"). */
export interface SpillLine {
  machine: MachineRow;
  project: ProjectRow;
  run: RunRow;
  call?: CallRow;
  files?: FileRow[];
  findings?: FindingRow[];
}
