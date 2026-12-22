/**
 * `wachiman ledger push` (alias `wachiman sync`): uploads finished local runs for the current
 * linked GitHub repository from `<home>/usage.sqlite` in idempotent `POST /v1/ingest` batches.
 * Strictly on-demand: never called automatically after a review or ask. Refuses non-GitHub
 * repositories locally before any network request, refuses redirects, keeps the token out of
 * errors, honors `Retry-After` on 429/503, and marks `uploaded_at` only for confirmed run ids.
 * SQLite and the usage modules are loaded dynamically so Actions never imports them.
 */
import { UsageError } from "../config";
import { resolveCredentials } from "../ledger-read/credentials";
import { usageDataAllowed } from "../tracking";
import { readSyncConfig, validateMachineLabel } from "./config";
import { markUploaded, readUsage, resolveCurrentCheckout, usagePath, type CurrentCheckout } from "./db";
import { buildIngestBatches, extractGithubRepository, MAX_CALLS_PER_RUN, type CallSource, type IngestRequest } from "./payload";

export const INGEST_PATH = "/v1/ingest";
export const INGEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 300_000;
const REDIRECT_MESSAGE = (url: string) =>
  `the ledger URL ${url} redirected; the token is not sent to another address. Connect again with the final URL.`;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PushDeps {
  fetch: FetchFn;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Resolve the current git repository and its `origin` remote; defaults to `process.cwd()`. */
  currentCheckout?: () => CurrentCheckout;
}

export const realPushDeps: PushDeps = {
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface PushOptions {
  /** Count and summarize without credentials or network, and without marking rows. */
  dryRun?: boolean;
  /** Overrides the stored machine label for this run. */
  machine?: string;
}

export interface PushResult {
  dryRun: boolean;
  repository: string;
  account?: string;
  batches: number;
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

async function readErrorReason(response: Response): Promise<string | undefined> {
  try {
    const parsed = await response.json();
    if (isObject(parsed) && typeof parsed.reason === "string" && parsed.reason.trim() !== "") return parsed.reason.trim();
  } catch {
    return undefined;
  }
  return undefined;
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
    if (response.status === 403) {
      const reason = await readErrorReason(response);
      if (reason === "not_linked") {
        const repo = request.runs[0]?.project.repository;
        const subject = repo ? `Repository ${repo}` : "This repository";
        throw new Error(
          `the ledger refused the upload (403 not_linked): ${subject} is not linked and approved on your ledger account. Link and approve it on your ledger account before syncing.`,
        );
      }
      if (reason === "forbidden") {
        throw new Error("the ledger refused the upload (403 forbidden): a read-only token cannot push; connect a sync-scoped token.");
      }
      throw new Error(
        `the ledger refused the upload (403${reason ? ` ${reason}` : ""}): check that your sync token is valid and this repository is linked and approved on your ledger account.`,
      );
    }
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
  const checkout = (deps.currentCheckout ?? resolveCurrentCheckout)();
  const repository = checkout.origin ? extractGithubRepository(checkout.origin) : undefined;
  if (!repository) {
    throw new UsageError(
      "This repository has no GitHub origin remote (owner/repo): only GitHub repositories linked on your ledger account can be synced.",
    );
  }
  const config = readSyncConfig(home);
  const loaded = await readUsage(home, { repoKey: checkout.repoKey, origin: checkout.origin! });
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
  const result: PushResult = {
    dryRun: options.dryRun === true,
    repository,
    batches: plan.requests.length,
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
    const response = await postBatch(credentials, request, deps);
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
