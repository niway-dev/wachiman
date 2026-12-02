/** Rows for the usage log tests. */
import type { CallRow, MachineRow, ProjectRow, RunRow, SpillLine } from "./rows.ts";

export const NOW = "2026-12-02T10:00:00.000Z";

export const machine = (over: Partial<MachineRow> = {}): MachineRow => ({
  id: "m-1",
  created_at: NOW,
  os: "linux",
  arch: "x64",
  cpu: "cpu",
  memory_gb: 16,
  ...over,
});

export const project = (over: Partial<ProjectRow> = {}): ProjectRow => ({
  id: "p-1",
  repo_key: "shop-12345678",
  root: "",
  group_name: null,
  name: "shop",
  upload_id: "u-1",
  created_at: NOW,
  ...over,
});

export const run = (over: Partial<RunRow> = {}): RunRow => ({
  id: "r-1",
  project_id: "p-1",
  machine_id: "m-1",
  command: "local",
  round: null,
  target_kind: "branch",
  pr_number: null,
  branch: "main",
  base_sha: null,
  head_sha: "abc",
  commits: 1,
  files_changed: 2,
  lines_added: 3,
  lines_removed: 4,
  files_reviewed: null,
  files_skipped: null,
  wachiman_version: "1.0.0",
  provider: "claude-code",
  provider_version: null,
  model: "m",
  effort: null,
  profile: null,
  credential: "subscription",
  state: "pending",
  pid: process.pid,
  heartbeat_at: NOW,
  stop: null,
  risk_level: null,
  findings: null,
  cost_usd: 0,
  unknown_cost_calls: 0,
  started_at: NOW,
  ended_at: null,
  imported: 0,
  ...over,
});

export const call = (over: Partial<CallRow> = {}): CallRow => ({
  id: "c-1",
  run_id: "r-1",
  seq: 1,
  operation: "review",
  label: "batch 1/1",
  model: "m",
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
  started_at: NOW,
  ended_at: null,
  ...over,
});

/** A line for one call of one run. */
export const line = (
  over: { run?: Partial<RunRow>; call?: Partial<CallRow> | null; machine?: Partial<MachineRow>; project?: Partial<ProjectRow> } = {},
): SpillLine => ({
  machine: machine(over.machine),
  project: project(over.project),
  run: run(over.run),
  ...(over.call === null ? {} : { call: call(over.call) }),
});
