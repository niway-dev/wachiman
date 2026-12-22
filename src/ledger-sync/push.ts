/**
 * `wachiman ledger push`: uploads finished local runs from `<home>/usage.sqlite` in idempotent
 * `POST /v1/ingest` batches. The HTTP client refuses redirects, keeps the token out of errors,
 * honors `Retry-After` on 429/503, and marks uploaded_at only for run ids the ledger confirmed.
 * SQLite and the usage modules are loaded dynamically so Actions never imports them.
 */
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { resolveCredentials } from "../ledger-read/credentials";
import { usageDataAllowed } from "../tracking";
import { readSyncConfig, validateMachineLabel } from "./config";
import { currentCheckoutOrigin, markUploaded, readUsage, setProjectSend, usagePath } from "./db";
import { buildIngestBatches, MAX_CALLS_PER_RUN, type CallSource, type IngestRequest } from "./payload";

export { setProjectSend };

export const INGEST_PATH = "/v1/ingest";
export const INGEST_TIMEOUT_MS = 30_000;
export const AUTO_SYNC_BUDGET_MS = 10_000;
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
  /** Whole-push time budget in milliseconds; auto sync uses it so a run is never held open for minutes. */
  deadlineMs?: number;
}

export interface PushResult {
  dryRun: boolean;
  account?: string;
  batches: number;
  projects: number;
  runs: number;
  calls: number;
  skipped: number;
  droppedCalls: number;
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

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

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

async function postBatch(
  credentials: { url: string; token: string },
  request: IngestRequest,
  deps: PushDeps,
  deadlineAt?: number,
): Promise<IngestResponse> {
  const body = JSON.stringify(request);
  for (let attempt = 0; ; attempt++) {
    const left = deadlineAt === undefined ? undefined : deadlineAt - deps.now().getTime();
    if (left !== undefined && left <= 0) throw new Error("the auto-sync time budget ran out before the batch was sent.");
    const timeout = Math.max(1, Math.min(INGEST_TIMEOUT_MS, left ?? INGEST_TIMEOUT_MS));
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
        signal: AbortSignal.timeout(timeout),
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
      if (deadlineAt !== undefined && wait >= deadlineAt - deps.now().getTime())
        throw new Error("the ledger asked to retry after the auto-sync time budget.");
      await deps.sleep(wait);
      continue;
    }
    if (response.status === 429 || response.status === 503)
      throw new Error(`the ledger is busy (HTTP ${response.status}); run \`wachiman ledger push\` again later.`);
    throw new Error(`the ledger answered HTTP ${response.status} on POST ${INGEST_PATH}.`);
  }
}

function confirmedIds(response: IngestResponse, request: IngestRequest): string[] {
  const sent = new Set(request.runs.map((run) => run.id));
  const ids = new Set([...response.accepted, ...response.updated, ...response.duplicate]);
  return [...ids].filter((id) => sent.has(id));
}

function sentCalls(calls: readonly CallSource[]): { ids: string[]; dropped: number } {
  const ordered = [...calls].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")));
  const sent = ordered.slice(0, MAX_CALLS_PER_RUN);
  return {
    ids: sent.map((call) => call.id).filter((id): id is string => typeof id === "string"),
    dropped: Math.max(0, ordered.length - sent.length),
  };
}

export async function pushUsage(
  home: string,
  env: Record<string, string | undefined>,
  options: PushOptions = {},
  deps: PushDeps = realPushDeps,
): Promise<PushResult> {
  if (options.machine !== undefined) validateMachineLabel(options.machine);
  const deadlineAt = options.deadlineMs === undefined ? undefined : deps.now().getTime() + options.deadlineMs;
  const config = readSyncConfig(home);
  // Auto sync skips the current-checkout git lookup so its 10 s budget includes no synchronous spawns;
  // an explicit push resolves the current origin once and reuses it for every project key.
  const origin = deps.originForProject ?? (deadlineAt === undefined ? currentCheckoutOrigin() : () => undefined);
  const loaded = await readUsage(home, config, options.all === true, origin);
  const label = options.machine ?? config.machineLabel;
  const plan = loaded.machineId
    ? buildIngestBatches({ machine: { id: loaded.machineId }, ...(label === undefined ? {} : { label }), runs: loaded.runs })
    : { requests: [], skipped: 0, runs: 0, calls: 0 };
  const planned = new Set(plan.requests.flatMap((request) => request.runs.map((run) => run.id)));
  const callIds = new Map<string, string[]>();
  let droppedCalls = 0;
  for (const item of loaded.runs) {
    if (!planned.has(item.run.id)) continue;
    const sent = sentCalls(item.calls);
    callIds.set(item.run.id, sent.ids);
    droppedCalls += sent.dropped;
  }
  const projects = new Set(loaded.runs.map((item) => item.project.id)).size;
  const result: PushResult = {
    dryRun: options.dryRun === true,
    batches: plan.requests.length,
    projects,
    runs: plan.runs,
    calls: plan.calls,
    skipped: plan.skipped,
    droppedCalls,
    accepted: 0,
    updated: 0,
    duplicate: 0,
    confirmed: 0,
  };
  if (options.dryRun === true) return result;
  if (!usageDataAllowed(env)) throw new UsageError("DO_NOT_TRACK is set: no local run data is sent. Unset DO_NOT_TRACK to push.");
  const credentials = resolveCredentials(home, env);
  if (!credentials) throw new UsageError("No ledger is connected: run `wachiman ledger connect <url>` first.");
  if (plan.requests.length === 0) return result;
  const path = usagePath(home);
  const confirmed = new Set<string>();
  for (const request of plan.requests) {
    const response = await postBatch(credentials, request, deps, deadlineAt);
    result.account = response.account;
    result.accepted += response.accepted.length;
    result.updated += response.updated.length;
    result.duplicate += response.duplicate.length;
    const ids = confirmedIds(response, request);
    await markUploaded(
      path,
      ids.map((id) => ({ id, callIds: callIds.get(id) ?? [] })),
      deps.now().toISOString(),
    );
    for (const id of ids) confirmed.add(id);
  }
  result.confirmed = confirmed.size;
  return result;
}

/** Best-effort auto sync after a laptop run: only outside CI, only when opted in, bounded, and every failure is swallowed. */
export async function autoSyncAfterRun(
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
  deps: PushDeps = realPushDeps,
): Promise<void> {
  try {
    if (CI_NAMES.some((name) => (env[name] ?? "").trim() !== "")) return;
    if (!usageDataAllowed(env)) return;
    const home = wachimanHome(env);
    const config = readSyncConfig(home);
    if (!config.auto) return;
    if (!resolveCredentials(home, env)) return;
    const result = await pushUsage(home, env, { deadlineMs: AUTO_SYNC_BUDGET_MS }, deps);
    if (result.droppedCalls > 0)
      warn(`wachiman: ledger auto-sync skipped ${result.droppedCalls} call(s) past the ${MAX_CALLS_PER_RUN}-call per-run ingest limit.`);
  } catch (error) {
    try {
      warn(`wachiman: ledger auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch (warnError) {
      void warnError;
    }
  }
}
