/**
 * `~/.wachiman/update-check.json`: when the registry was last asked, what it answered, and when a notice was last
 * shown. Reads never throw and never warn; writes are atomic (a temp file, then a rename) and swallow every error,
 * so a read-only home or a corrupt file only means the check runs again. The file holds no identifier and nothing
 * about the user or the repository, and is written with mode 0600.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTag } from "../upgrade/pin";
import { parseReleaseMetadata, type ChannelSnapshot } from "./metadata";

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const FAILURE_BACKOFF_MS = 60 * 60 * 1000;
export const NOTIFY_THROTTLE_MS = 24 * 60 * 60 * 1000;

export interface UpdateCheckCache {
  version: 1;
  /** When a check last got an answer (ISO 8601), or null. */
  checkedAt: string | null;
  /** When a check last failed (ISO 8601), or null. */
  failedAt: string | null;
  latest: ChannelSnapshot | null;
  next: ChannelSnapshot | null;
  lastNotifiedVersion?: string;
  lastNotifiedAt?: string;
}

export const updateCachePath = (home: string): string => join(home, "update-check.json");

export const emptyCache = (): UpdateCheckCache => ({ version: 1, checkedAt: null, failedAt: null, latest: null, next: null });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A snapshot read back from disk. The file is the user's to edit, so the release is parsed again (and the
 * headline stripped again) as if it had just come from the registry; a snapshot that fails is dropped.
 */
function snapshotOf(value: unknown): ChannelSnapshot | null {
  if (!isRecord(value) || typeof value.version !== "string" || parseTag(value.version) === undefined) return null;
  return { version: value.version, release: value.release == null ? null : parseReleaseMetadata(value.version, value.release) };
}

const timestamp = (value: unknown): string | null => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null);

/** The cache at `home`, or undefined when it is missing, unreadable or not this schema. Never throws. */
export function readUpdateCache(home: string): UpdateCheckCache | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(updateCachePath(home), "utf8"));
    if (!isRecord(raw) || raw.version !== 1) return undefined;
    const lastNotifiedVersion = typeof raw.lastNotifiedVersion === "string" ? raw.lastNotifiedVersion : undefined;
    const lastNotifiedAt = timestamp(raw.lastNotifiedAt) ?? undefined;
    return {
      version: 1,
      checkedAt: timestamp(raw.checkedAt),
      failedAt: timestamp(raw.failedAt),
      latest: snapshotOf(raw.latest),
      next: snapshotOf(raw.next),
      ...(lastNotifiedVersion !== undefined ? { lastNotifiedVersion } : {}),
      ...(lastNotifiedAt !== undefined ? { lastNotifiedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Writes `cache` atomically with mode 0600. Swallows every error. */
export function writeUpdateCache(home: string, cache: UpdateCheckCache): void {
  const path = updateCachePath(home);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(temp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Nothing left to do: the next check simply runs again.
    }
  }
}

/**
 * After an upgrade: forget the last notice and force the next command to ask the registry again, so the new
 * version never hears about the release it just installed. Does nothing when there is no cache.
 */
export function clearNotifiedCache(home: string): void {
  try {
    const cache = readUpdateCache(home);
    if (cache === undefined) return;
    const { lastNotifiedVersion: _version, lastNotifiedAt: _at, ...rest } = cache;
    writeUpdateCache(home, { ...rest, checkedAt: null });
  } catch {
    // An upgrade never fails because of its cache.
  }
}

/** Milliseconds from `iso` to `nowMs`, or undefined when `iso` is missing, unreadable or in the future. */
function age(iso: string | null | undefined, nowMs: number): number | undefined {
  if (iso == null) return undefined;
  const then = Date.parse(iso);
  const elapsed = nowMs - then;
  return Number.isNaN(then) || elapsed < 0 ? undefined : elapsed;
}

/** An answer from the last 24 hours: no request is needed. */
export function isCacheFresh(cache: UpdateCheckCache, nowMs: number): boolean {
  const elapsed = age(cache.checkedAt, nowMs);
  return elapsed !== undefined && elapsed < CACHE_TTL_MS;
}

/** A failure within the last hour: do not try again yet. */
export function isInFailureBackoff(cache: UpdateCheckCache, nowMs: number): boolean {
  const elapsed = age(cache.failedAt, nowMs);
  return elapsed !== undefined && elapsed < FAILURE_BACKOFF_MS;
}

/** The notice for `targetVersion` was already shown in the last 24 hours. A newer target is never throttled. */
export function shouldThrottleNotice(cache: UpdateCheckCache, targetVersion: string, nowMs: number): boolean {
  if (cache.lastNotifiedVersion !== targetVersion) return false;
  const elapsed = age(cache.lastNotifiedAt, nowMs);
  return elapsed !== undefined && elapsed < NOTIFY_THROTTLE_MS;
}
