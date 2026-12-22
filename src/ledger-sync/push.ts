/**
 * `wachiman ledger push`: uploads finished local runs from `<home>/usage.sqlite` in idempotent
 * `POST /v1/ingest` batches. The HTTP client refuses redirects, keeps the token out of errors,
 * honors `Retry-After` on 429/503, and marks uploaded_at only for run ids the ledger confirmed.
 * SQLite and the usage modules are loaded dynamically so Actions never imports them.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { spawnGit } from "../evidence";
import { repositoryKey } from "../history/store";
import { resolveCredentials } from "../ledger-read/credentials";
import { readSyncConfig, validateMachineLabel, type SyncConfig } from "./config";
import {
  buildIngestBatches,
  type CallSource,
  type FindingSource,
  type IngestRequest,
  type ProjectSource,
  type RunForIngest,
  type RunSource,
} from "./payload";

export const INGEST_PATH = "/v1/ingest";
export const INGEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 300_000;
const REDIRECT_MESSAGE = (url: string) =>
  `the ledger URL ${url} redirected; the token is not sent to another address. Connect again with the final URL.`;
const CI_NAMES = ["CI", "GITHUB_ACTIONS"] as const;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PushDeps {
  fetch: FetchFn;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** A GitHub `origin` URL for `repoKey` when one is available (the current checkout only). */
  originForProject?: (repoKey: string) => string | undefined;
}

export const realPushDeps: PushDeps = {
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface PushOptions {
  /** Send every project, ignoring both sync mode and per-project `send`. */
  all?: boolean;
  /** Count and summarize without credentials or network, and without marking rows. */
  dryRun?: boolean;
  /** Overrides the stored machine label for this run. */
  machine?: string;
}

export interface PushResult {
  dryRun: boolean;
  account?: string;
  batches: number;
  projects: number;
  runs: number;
  calls: number;
  skipped: number;
  accepted: number;
  updated: number;
  duplicate: number;
  confirmed: number;
}

interface IngestResponse {
  account: string;
  accepted: string[];
  updated: string[];
  duplicate: string[];
}

interface LoadedUsage {
  machineId?: string;
  runs: RunForIngest[];
}

const usagePath = (home: string) => join(home, "usage.sqlite");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function defaultOriginForProject(repoKey: string): string | undefined {
  try {
    const cwd = process.cwd();
    if (repositoryKey(cwd).key !== repoKey) return undefined;
    const remote = spawnGit(["remote", "get-url", "origin"], { cwd, timeoutMs: 2000 });
    return remote.status === 0 ? remote.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

function projectMap(db: Database, all: boolean): Map<string, ProjectSource> {
  const rows = db.query("select id, repo_key, name, send from projects").all() as {
    id: string;
    repo_key: string;
    name: string;
    send: number;
  }[];
  const allowed = new Map<string, ProjectSource>();
  for (const row of rows) {
    if (all || row.send === 1) allowed.set(row.id, { id: row.id, repo_key: row.repo_key, name: row.name, send: row.send });
  }
  return allowed;
}

function callsOf(db: Database, runId: string): CallSource[] {
  return db
    .query(
      `select id, run_id, seq, operation, label, model, turns, duration_ms, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, cost_usd, cost_known, terminal_reason
       from calls where run_id = ? order by seq, id`,
    )
    .all(runId) as CallSource[];
}

function findingsOf(db: Database, runId: string): FindingSource[] {
  return db.query("select severity, topic, count from run_findings where run_id = ?").all(runId) as FindingSource[];
}

async function readUsage(home: string, config: SyncConfig, options: PushOptions, deps: PushDeps): Promise<LoadedUsage> {
  const path = usagePath(home);
  if (!existsSync(path)) return { runs: [] };
  const { Database } = await import("bun:sqlite");
  const db = new Database(path, { readonly: true });
  try {
    const machine = db.query("select id from machines where one = 1").get() as { id: string } | null;
    if (!machine) return { runs: [] };
    const selectAll = options.all === true || config.mode === "all";
    const allowed = projectMap(db, selectAll);
    const origin = deps.originForProject ?? defaultOriginForProject;
    for (const project of allowed.values()) {
      const found = origin(project.repo_key);
      if (found !== undefined) project.origin = found;
    }
    const rows = db
      .query(
        `select id, project_id, command, target_kind, wachiman_version, effort, state, stop,
                started_at, ended_at, cost_usd, credential
         from runs where state in ('complete', 'failed') and uploaded_at is null
         order by started_at, id`,
      )
      .all() as RunSource[];
    const runs: RunForIngest[] = [];
    for (const run of rows) {
      const project = allowed.get(run.project_id);
      if (!project) continue;
      runs.push({ run, project, calls: callsOf(db, run.id), findings: findingsOf(db, run.id) });
    }
    return { machineId: machine.id, runs };
  } finally {
    db.close();
  }
}

function parseIngestResponse(body: unknown): IngestResponse {
  if (!isObject(body) || typeof body.account !== "string" || body.account === "") {
    throw new Error("the ledger answered with an invalid ingest response.");
  }
  const list = (key: string): string[] => {
    const value = body[key];
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
      throw new Error(`the ledger ingest response has no valid ${key} list.`);
    return value as string[];
  };
  return { account: body.account, accepted: list("accepted"), updated: list("updated"), duplicate: list("duplicate") };
}

function retryAfterMs(value: string | null, now: Date): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, MAX_RETRY_WAIT_MS);
  const time = Date.parse(trimmed);
  if (Number.isNaN(time)) return undefined;
  return Math.max(0, Math.min(time - now.getTime(), MAX_RETRY_WAIT_MS));
}

async function postBatch(credentials: { url: string; token: string }, request: IngestRequest, deps: PushDeps): Promise<IngestResponse> {
  const body = JSON.stringify(request);
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await deps.fetch(`${credentials.url}${INGEST_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credentials.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && /redirect/i.test(error.message)) throw new Error(REDIRECT_MESSAGE(credentials.url), { cause: error });
      throw new Error(`could not reach the ledger at ${credentials.url}: ${error instanceof Error ? error.name : "network error"}`, {
        cause: error,
      });
    }
    if (response.status === 200) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new Error("the ledger answer is not JSON.");
      }
      return parseIngestResponse(parsed);
    }
    if (response.status === 401)
      throw new Error("the ledger rejected the sync token (401); run `wachiman ledger connect <url>` with a valid sync token.");
    if (response.status === 403)
      throw new Error("the ledger refused the upload (403): a read-only token cannot push; connect a sync-scoped token.");
    if (response.status >= 300 && response.status < 400) throw new Error(REDIRECT_MESSAGE(credentials.url));
    const wait =
      response.status === 429 || response.status === 503 ? retryAfterMs(response.headers.get("retry-after"), deps.now()) : undefined;
    if (wait !== undefined && attempt < MAX_RETRIES) {
      await deps.sleep(wait);
      continue;
    }
    if (response.status === 429 || response.status === 503)
      throw new Error(`the ledger is busy (HTTP ${response.status}); run \`wachiman ledger push\` again later.`);
    throw new Error(`the ledger answered HTTP ${response.status} on POST ${INGEST_PATH}.`);
  }
}

async function markUploaded(path: string, ids: readonly string[], at: string): Promise<void> {
  if (ids.length === 0) return;
  const { Database } = await import("bun:sqlite");
  const db = new Database(path);
  try {
    db.transaction(() => {
      const run = db.prepare("update runs set uploaded_at = ? where id = ? and uploaded_at is null");
      const call = db.prepare("update calls set uploaded_at = ? where run_id = ? and uploaded_at is null");
      for (const id of ids) {
        run.run(at, id);
        call.run(at, id);
      }
    })();
  } finally {
    db.close();
  }
}

/** Toggle `projects.send` for every project row of `repoKey`; returns the rows changed. */
export async function setProjectSend(home: string, repoKey: string, send: boolean): Promise<number> {
  const path = usagePath(home);
  if (!existsSync(path)) return 0;
  const { Database } = await import("bun:sqlite");
  const db = new Database(path);
  try {
    return db.query("update projects set send = ? where repo_key = ?").run(send ? 1 : 0, repoKey).changes;
  } finally {
    db.close();
  }
}

/** Toggle `projects.send` for every project row; returns the rows changed. */
export async function setAllProjectsSend(home: string, send: boolean): Promise<number> {
  const path = usagePath(home);
  if (!existsSync(path)) return 0;
  const { Database } = await import("bun:sqlite");
  const db = new Database(path);
  try {
    return db.query("update projects set send = ?").run(send ? 1 : 0).changes;
  } finally {
    db.close();
  }
}

function confirmedIds(response: IngestResponse, request: IngestRequest): string[] {
  const sent = new Set(request.runs.map((run) => run.id));
  const ids = new Set([...response.accepted, ...response.updated, ...response.duplicate]);
  return [...ids].filter((id) => sent.has(id));
}

export async function pushUsage(
  home: string,
  env: Record<string, string | undefined>,
  options: PushOptions = {},
  deps: PushDeps = realPushDeps,
): Promise<PushResult> {
  if (options.machine !== undefined) validateMachineLabel(options.machine);
  const config = readSyncConfig(home);
  const loaded = await readUsage(home, config, options, deps);
  const label = options.machine ?? config.machineLabel;
  const plan = loaded.machineId
    ? buildIngestBatches({ machine: { id: loaded.machineId }, ...(label === undefined ? {} : { label }), runs: loaded.runs })
    : { requests: [], skipped: 0, runs: 0, calls: 0 };
  const projects = new Set(loaded.runs.map((item) => item.project.id)).size;
  const result: PushResult = {
    dryRun: options.dryRun === true,
    batches: plan.requests.length,
    projects,
    runs: plan.runs,
    calls: plan.calls,
    skipped: plan.skipped,
    accepted: 0,
    updated: 0,
    duplicate: 0,
    confirmed: 0,
  };
  if (options.dryRun === true) return result;
  const credentials = resolveCredentials(home, env);
  if (!credentials) throw new UsageError("No ledger is connected: run `wachiman ledger connect <url>` first.");
  if (plan.requests.length === 0) return result;
  const path = usagePath(home);
  const confirmed = new Set<string>();
  for (const request of plan.requests) {
    const response = await postBatch(credentials, request, deps);
    result.account = response.account;
    result.accepted += response.accepted.length;
    result.updated += response.updated.length;
    result.duplicate += response.duplicate.length;
    const ids = confirmedIds(response, request);
    await markUploaded(path, ids, deps.now().toISOString());
    for (const id of ids) confirmed.add(id);
  }
  result.confirmed = confirmed.size;
  return result;
}

/** Best-effort auto sync after a laptop run: only outside CI, only when opted in, and every failure is swallowed. */
export async function autoSyncAfterRun(
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
  deps: PushDeps = realPushDeps,
): Promise<void> {
  try {
    if (CI_NAMES.some((name) => (env[name] ?? "").trim() !== "")) return;
    const home = wachimanHome(env);
    const config = readSyncConfig(home);
    if (!config.auto) return;
    if (!resolveCredentials(home, env)) return;
    await pushUsage(home, env, {}, deps);
  } catch (error) {
    try {
      warn(`wachiman: ledger auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // A warning that itself fails still never changes the run.
    }
  }
}
