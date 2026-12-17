/**
 * The passive update check: after an interactive `local`, `doctor` or `status`, one line-rail notice on stderr when
 * a `notable` or `major` release is out. It never installs anything, never starts a process of its own, and never
 * changes the command's output or exit code: every failure is swallowed.
 *
 * The registry request runs in this process, concurrently with the command, and is cut off at `FETCH_TIMEOUT_MS`.
 * A fast command waits at most `FAST_EXIT_WAIT_MS` for it at exit. At most one request a day: the answer is cached
 * (src/update-check/cache.ts), and a failure is not retried for an hour.
 * Why: docs/specs/2026-12-16-cli-update-notice-and-v2-upgrade-design.md, decisions 2 and 6.
 */
import type { InstallKind } from "../install-kind";
import { doNotTrack } from "../tracking";
import { isPrerelease, parseTag } from "../upgrade/pin";
import type { Paint } from "../wizard/tone";
import {
  emptyCache,
  isCacheFresh,
  isInFailureBackoff,
  readUpdateCache,
  shouldThrottleNotice,
  writeUpdateCache,
  type UpdateCheckCache,
} from "./cache";
import { fetchTagSnapshot } from "./fetch";
import { isNotableUpdate, pickUpdate } from "./metadata";
import { formatUpdateNotice } from "./render";

export const FETCH_TIMEOUT_MS = 1500;
export const FAST_EXIT_WAIT_MS = 300;

type Env = Record<string, string | undefined>;
type Tty = { isTTY?: boolean };

/** The same convention as `DO_NOT_TRACK`: anything but empty, `0` or `false` turns the check off. */
export function isEnvDisabled(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v !== undefined && v !== "" && v !== "0" && v !== "false";
}

export interface CheckEligibility {
  command: string;
  /** The command's arguments, without `--no-update-check`. */
  argv: readonly string[];
  env: Env;
  streams: { stdout: Tty; stderr: Tty };
  version: string;
  install: InstallKind;
  noUpdateCheck: boolean;
}

const COMMANDS = new Set(["local", "doctor", "status"]);

/** Machine-readable output (`--json`, `--format json`, `--format=json`) or help (`--help`, `-h`), before `--`. */
function suppressesOutput(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  const args = end === -1 ? argv : argv.slice(0, end);
  return args.some(
    (arg, i) =>
      arg === "--help" || arg === "-h" || arg === "--json" || arg === "--format=json" || (arg === "--format" && args[i + 1] === "json"),
  );
}

/** Whether this run may ask the registry and print a notice: an interactive terminal on a released, installed CLI. */
export function shouldCheckUpdates(opts: CheckEligibility): boolean {
  const { env } = opts;
  if (!COMMANDS.has(opts.command)) return false;
  if (opts.noUpdateCheck || isEnvDisabled(env.WACHIMAN_NO_UPDATE_CHECK) || doNotTrack(env)) return false;
  if ((env.CI ?? "") !== "" || (env.GITHUB_ACTIONS ?? "") !== "") return false;
  if (opts.streams.stderr.isTTY !== true || opts.streams.stdout.isTTY !== true) return false;
  if (suppressesOutput(opts.argv)) return false;
  // A clone or a `-dev-` build has no release to compare with; `parseTag` also rejects a version that is not one.
  if (opts.install.kind === "source" || opts.version === "unknown" || /-dev-/.test(opts.version) || parseTag(opts.version) === undefined) {
    return false;
  }
  return true;
}

export type UpdateCheckHandle =
  | { active: false }
  | {
      active: true;
      home: string;
      version: string;
      install: InstallKind;
      /** What the cache held at the start (the answer itself when no request was needed). */
      cache: UpdateCheckCache | undefined;
      /** The request in flight; undefined on a cache hit or inside the failure backoff. */
      pending: Promise<UpdateCheckCache | undefined> | undefined;
      /** Ends the request. With `record`, the abort counts as a failed check (a slow registry is not retried for an hour). */
      stop: (record: boolean) => void;
    };

export interface StartOptions extends CheckEligibility {
  home: string;
  now?: () => number;
  fetch?: typeof fetch;
}

export function startUpdateCheck(opts: StartOptions): UpdateCheckHandle {
  if (!shouldCheckUpdates(opts)) return { active: false };
  const now = opts.now ?? Date.now;
  const cache = readUpdateCache(opts.home);
  const base = { active: true as const, home: opts.home, version: opts.version, install: opts.install, cache };
  if (cache !== undefined && (isCacheFresh(cache, now()) || isInFailureBackoff(cache, now()))) {
    return { ...base, pending: undefined, stop: () => undefined };
  }

  const controller = new AbortController();
  let stopped = false;
  const record = () => {
    const previous = readUpdateCache(opts.home) ?? cache ?? emptyCache();
    const failed = { ...previous, failedAt: new Date(now()).toISOString() };
    writeUpdateCache(opts.home, failed);
    return failed;
  };
  const request = async (): Promise<UpdateCheckCache | undefined> => {
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const wantNext = isPrerelease(parseTag(opts.version)!);
      const ask = (tag: "latest" | "next") =>
        fetchTagSnapshot(tag, { env: opts.env, signal: controller.signal, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
      const [latest, next] = await Promise.all([ask("latest"), wantNext ? ask("next") : Promise.resolve(null)]);
      if (stopped) return undefined;
      // Another process may have written since this one started; keep its notice record.
      const previous = readUpdateCache(opts.home) ?? cache ?? emptyCache();
      const answered = latest !== null || next !== null;
      const merged: UpdateCheckCache = {
        ...previous,
        checkedAt: answered ? new Date(now()).toISOString() : previous.checkedAt,
        failedAt: answered ? null : new Date(now()).toISOString(),
        latest: latest ?? previous.latest,
        next: next ?? previous.next,
      };
      writeUpdateCache(opts.home, merged);
      return merged;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const pending = request();
  return {
    ...base,
    pending,
    stop: (recordFailure) => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      if (recordFailure) record();
    },
  };
}

/** Ends a request whose command did not return: no notice, and not a failed check. */
export function cancelUpdateCheck(handle: UpdateCheckHandle): void {
  if (handle.active) handle.stop(false);
}

export interface FinishOptions {
  exitCode: number;
  /** A command that returns in milliseconds (`doctor`, `status`): it waits at most `FAST_EXIT_WAIT_MS` for the registry. */
  fastCommand: boolean;
  paint: Paint;
  env: Env;
  writeStderr: (text: string) => void;
  upgradeCommand?: string;
  now?: () => number;
}

/** The command that moves this install to the new release, or what to do when `wachiman upgrade` cannot. */
const upgradeCommandFor = (install: InstallKind): string => (install.kind === "exe" ? "download the newer executable" : "wachiman upgrade");

/**
 * Prints the notice when a notable release is out and has not been shown in the last 24 hours. Call it after the
 * command finished. Never throws and never waits past the budget.
 */
export async function finishUpdateCheck(handle: UpdateCheckHandle, opts: FinishOptions): Promise<void> {
  if (!handle.active) return;
  try {
    // A usage error or a cancelled run has no use for a notice, and a cancelled one is not a failed check.
    if (opts.exitCode === 2 || opts.exitCode === 130) return handle.stop(false);
    const now = opts.now ?? Date.now;
    let cache = handle.cache;
    if (handle.pending !== undefined) {
      const budget = opts.fastCommand ? FAST_EXIT_WAIT_MS : FETCH_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), budget)));
      const answer = await Promise.race([handle.pending, late]).finally(() => clearTimeout(timer));
      if (answer === "late") return handle.stop(true);
      cache = answer ?? cache;
    }
    if (cache === undefined) return;
    const candidate = pickUpdate(handle.version, { latest: cache.latest, next: cache.next });
    if (candidate === undefined || !isNotableUpdate(candidate) || shouldThrottleNotice(cache, candidate.to, now())) return;
    opts.writeStderr(
      formatUpdateNotice(candidate, {
        paint: opts.paint,
        env: opts.env,
        upgradeCommand: opts.upgradeCommand ?? upgradeCommandFor(handle.install),
      }),
    );
    // Re-read: the request may have written since this handle started.
    const latest = readUpdateCache(handle.home) ?? cache;
    writeUpdateCache(handle.home, { ...latest, lastNotifiedVersion: candidate.to, lastNotifiedAt: new Date(now()).toISOString() });
  } catch {
    // A notice is never worth a failed command.
    handle.stop(false);
  }
}
