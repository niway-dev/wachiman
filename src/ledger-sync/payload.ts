/**
 * Pure, strict allowlist mapping from usage-log rows to the `POST /v1/ingest` wire body
 * (docs/ledger-api.md). No file, database or network access; every field is rebuilt from closed
 * values or short safe text, so paths, branches, SHAs, finding text and credentials never ride along.
 */
import { UsageError } from "../config";
import { closedTerminalReason } from "../cost";
import { PROVIDER_AUTHS } from "../providers/types";

export const INGEST_SCHEMA = 1;
export const MAX_RUNS_PER_BATCH = 50;
export const MAX_CALLS_PER_RUN = 200;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_USD = 1000;

export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MACHINE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const EFFORT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/;
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const FINDING_LEVELS = ["blocker", "fix", "consider", "info", "muted"] as const;
export type FindingLevel = (typeof FINDING_LEVELS)[number];

export type IngestStop = "success" | "budget" | "turns" | "timeout" | "error" | "no result" | null;
const STOPS: Record<string, Exclude<IngestStop, null>> = {
  complete: "success",
  success: "success",
  budget: "budget",
  turns: "turns",
  timeout: "timeout",
  error: "error",
  quota: "error",
  interrupted: "error",
  "no result": "no result",
};

export interface MachineSource {
  id: string;
}
export interface ProjectSource {
  id: string;
  repo_key: string;
  name: string;
  /** docs/ledger-api.md#local-run-sync-post-v1ingest */
  origin?: string;
}
export interface RunSource {
  id: string;
  project_id: string;
  command: string;
  target_kind: string;
  wachiman_version: string;
  effort?: string | null;
  state: string;
  stop?: string | null;
  started_at: string;
  ended_at?: string | null;
  cost_usd?: number | null;
  credential?: string | null;
}
export interface CallSource {
  id?: string;
  run_id: string;
  seq?: number | null;
  operation: string;
  label?: string | null;
  model?: string | null;
  turns?: number | null;
  duration_ms?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cost_usd?: number | null;
  cost_known?: number | null;
  terminal_reason?: string | null;
}
export interface FindingSource {
  severity: string;
  topic?: string | null;
  count: number;
}
export interface RunForIngest {
  run: RunSource;
  project: ProjectSource;
  calls: readonly CallSource[];
  findings: readonly FindingSource[];
}

export interface IngestCall {
  operation: string;
  label: string;
  model: string;
  turns: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  costKnown: boolean;
  terminal_reason: string | null;
  auth: string;
}
export interface IngestProject {
  key: string;
  name: string;
  repository: string;
}
export interface IngestFindings {
  blocker: number;
  fix: number;
  consider: number;
  info: number;
  muted: number;
}
export interface IngestRun {
  id: string;
  project: IngestProject;
  command: string;
  targetKind: string;
  pr: null;
  state: "complete" | "failed";
  stop: IngestStop;
  engineVersion: string;
  effort: string | null;
  startedAt: string;
  endedAt: string | null;
  spentUsd: number;
  findings: IngestFindings;
  calls: IngestCall[];
}
export interface IngestRequest {
  schema: typeof INGEST_SCHEMA;
  machine: { id: string; label?: string };
  runs: IngestRun[];
}

const COMMANDS = ["local", "loop", "ask", "seed"] as const;
const TARGET_KINDS = ["branch", "commit", "range", "working-tree", "pull-request"] as const;

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const amount = (value: unknown): number => {
  const n = finite(value) ?? 0;
  return Number(Math.min(MAX_USD, Math.max(0, n)).toFixed(6));
};
const count = (value: unknown): number => {
  const n = finite(value);
  return n === undefined ? 0 : Math.max(0, Math.round(n));
};
export const clampFindingCount = (value: unknown): number => Math.min(100_000, count(value));

const stripControl = (value: string): string => {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? " " : ch;
  }
  return out;
};
const cleanText = (value: unknown, max: number): string => (typeof value === "string" ? stripControl(value).trim().slice(0, max) : "");

const displayName = (value: unknown): string => {
  const cleaned = cleanText(value, 200)
    .replace(/[^A-Za-z0-9._ -]+/g, "-")
    .replace(/^[.-]+/, "");
  return cleaned || "project";
};

const isoUtc = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

const safeSegment = (value: string, pattern: RegExp): string | undefined => {
  const clean = value.replace(/\.git$/i, "");
  if (clean === "" || clean === "." || clean === ".." || !pattern.test(clean)) return undefined;
  return clean;
};

/** `owner/repo` from a GitHub `origin` URL (https, ssh or scp-like); undefined for any other remote. Credentials are never kept. */
export function extractGithubRepository(origin: string): string | undefined {
  const raw = origin.trim();
  if (raw === "") return undefined;
  const scp = raw.match(/^(?:[^@\s/:]+@)?github\.com:([^?#]+)$/i);
  if (scp) {
    const parts = scp[1]!.replace(/\/+$/, "").split("/");
    return parts.length === 2 ? githubSlug(parts[0]!, parts[1]!) : undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.hostname.toLowerCase() !== "github.com" || !["https:", "ssh:", "git:"].includes(url.protocol)) return undefined;
  const parts = url.pathname.replace(/\/+$/, "").replace(/^\/+/, "").split("/");
  return parts.length === 2 ? githubSlug(parts[0]!, parts[1]!) : undefined;
}

export function requireGithubRepository(origin: string | undefined): string {
  const repository = typeof origin === "string" ? extractGithubRepository(origin) : undefined;
  if (repository === undefined) {
    throw new UsageError(
      "This repository has no GitHub origin remote (owner/repo): only GitHub repositories linked on your ledger account can be synced.",
    );
  }
  return repository;
}

function githubSlug(owner: string, repo: string): string | undefined {
  const a = safeSegment(owner, GITHUB_OWNER);
  const b = safeSegment(repo, GITHUB_REPO);
  return a && b ? `${a}/${b}` : undefined;
}

function ingestCall(run: RunSource, raw: CallSource): IngestCall {
  const cost = finite(raw.cost_usd);
  const costKnown = raw.cost_known === 1 && cost !== undefined;
  // The ranker (Jev) is always billed to its API key, whatever paid for the rest of the run.
  const auth = raw.operation === "rank" ? "api-key" : (PROVIDER_AUTHS.find((a) => a === run.credential) ?? "unknown");
  return {
    operation: cleanText(raw.operation, 200),
    label: cleanText(raw.label, 200),
    model: cleanText(raw.model, 200),
    turns: count(raw.turns),
    duration_ms: count(raw.duration_ms),
    input_tokens: count(raw.input_tokens),
    output_tokens: count(raw.output_tokens),
    cache_read_tokens: count(raw.cache_read_tokens),
    cache_write_tokens: count(raw.cache_write_tokens),
    cost_usd: costKnown ? amount(cost) : null,
    costKnown,
    terminal_reason: closedTerminalReason(raw.terminal_reason),
    auth,
  };
}

function ingestCalls(run: RunSource, calls: readonly CallSource[]): IngestCall[] {
  return [...calls]
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")))
    .slice(0, MAX_CALLS_PER_RUN)
    .map((call) => ingestCall(run, call));
}

function ingestFindings(findings: readonly FindingSource[]): IngestFindings {
  const out: IngestFindings = { blocker: 0, fix: 0, consider: 0, info: 0, muted: 0 };
  for (const row of findings) {
    const level = FINDING_LEVELS.find((k) => k === String(row.severity).toLowerCase());
    if (level) out[level] = Math.min(100_000, out[level] + clampFindingCount(row.count));
  }
  return out;
}

function ingestProject(project: ProjectSource): IngestProject | undefined {
  if (!PROJECT_KEY_PATTERN.test(project.repo_key)) return undefined;
  const repository = requireGithubRepository(project.origin);
  return {
    key: project.repo_key,
    name: displayName(project.name ?? project.repo_key),
    repository,
  };
}

function ingestStop(stop: unknown): IngestStop {
  return typeof stop === "string" && Object.hasOwn(STOPS, stop) ? STOPS[stop]! : null;
}

function ingestVersion(value: unknown): string {
  return typeof value === "string" && VERSION_PATTERN.test(value) ? value : "unknown";
}

/** Map one usage-log run with its calls and findings, or undefined when it lacks required safe values. */
export function toIngestRun(input: RunForIngest): IngestRun | undefined {
  const { run } = input;
  if (!RUN_ID_PATTERN.test(run.id)) return undefined;
  const project = ingestProject(input.project);
  if (!project) return undefined;
  const command = COMMANDS.find((c) => c === run.command);
  const targetKind = TARGET_KINDS.find((k) => k === run.target_kind);
  const state = run.state === "complete" || run.state === "failed" ? run.state : undefined;
  const startedAt = isoUtc(run.started_at);
  if (!command || !targetKind || !state || !startedAt) return undefined;
  const effort = typeof run.effort === "string" && EFFORT_PATTERN.test(run.effort) ? run.effort : null;
  return {
    id: run.id,
    project,
    command,
    targetKind,
    pr: null,
    state,
    stop: ingestStop(run.stop),
    engineVersion: ingestVersion(run.wachiman_version),
    effort,
    startedAt,
    endedAt: isoUtc(run.ended_at) ?? null,
    spentUsd: amount(run.cost_usd),
    findings: ingestFindings(input.findings),
    calls: ingestCalls(run, input.calls),
  };
}

const encoder = new TextEncoder();
const bodyBytes = (request: IngestRequest): number => encoder.encode(JSON.stringify(request)).length;
const requestOf = (machine: { id: string; label?: string }, runs: IngestRun[]): IngestRequest => ({
  schema: INGEST_SCHEMA,
  machine,
  runs,
});

/** Split valid runs into `POST /v1/ingest` batches of at most 50 runs and at most 512 KiB of JSON. */
export function buildIngestBatches(input: { machine: MachineSource; label?: string; runs: readonly RunForIngest[] }): {
  requests: IngestRequest[];
  skipped: number;
  runs: number;
  calls: number;
} {
  const id = input.machine.id;
  if (!RUN_ID_PATTERN.test(id)) throw new Error("the usage log machine id is not a valid ingest id.");
  const label = input.label !== undefined && MACHINE_LABEL_PATTERN.test(input.label) ? input.label : undefined;
  const machine = { id, ...(label === undefined ? {} : { label }) };
  const mapped = input.runs.map(toIngestRun).filter((run): run is IngestRun => run !== undefined);
  const requests: IngestRequest[] = [];
  let current: IngestRun[] = [];
  const flush = () => {
    if (current.length === 0) return;
    requests.push(requestOf(machine, current));
    current = [];
  };
  for (const run of mapped) {
    if (current.length >= MAX_RUNS_PER_BATCH) flush();
    const candidate = [...current, run];
    if (bodyBytes(requestOf(machine, candidate)) <= MAX_BODY_BYTES) {
      current = candidate;
      continue;
    }
    if (current.length === 0) throw new Error(`run ${run.id} exceeds the ${MAX_BODY_BYTES}-byte ingest body limit.`);
    flush();
    if (bodyBytes(requestOf(machine, [run])) > MAX_BODY_BYTES)
      throw new Error(`run ${run.id} exceeds the ${MAX_BODY_BYTES}-byte ingest body limit.`);
    current = [run];
  }
  flush();
  return {
    requests,
    skipped: input.runs.length - mapped.length,
    runs: mapped.length,
    calls: mapped.reduce((n, r) => n + r.calls.length, 0),
  };
}
