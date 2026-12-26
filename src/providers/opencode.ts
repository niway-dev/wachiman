/**
 * The OpenCode CLI adapter (`opencode`), for local reviews on an OpenCode Go subscription and CI
 * reviews with `OPENCODE_AUTH_JSON` or `OPENCODE_API_KEY`. Everything specific to that CLI lives
 * here; its hardening, and what was verified about it, is documented in docs/providers/opencode.md.
 *
 * It runs on the developer's signed-in `opencode` (`auth: "subscription"`) or an explicit local
 * `auth: "api-key"` opt-in with isolated scratch data and state homes; in CI, `auth: "oauth-token"`
 * imports `OPENCODE_AUTH_JSON` per call into scratch storage and `auth: "api-key"` uses
 * `OPENCODE_API_KEY` with scratch data and state homes. It is named after the CLI rather than one
 * billing plan.
 *
 * The model reads through `opencode`'s own file tools, so the adapter leans on isolation and on a
 * deny list instead of a tool list:
 *   - Every call starts in an empty scratch directory, never in the pull request's head. `opencode`
 *     discovers project config, skills and `AGENTS.md` from its working directory and config home;
 *     started in the head, a planted file would be loaded when the session opened.
 *   - `XDG_CONFIG_HOME` points at an empty scratch directory (keeping `HOME`/`XDG_DATA_HOME` for the
 *     OAuth sign-in database in subscription mode; `api-key` and `oauth-token` modes use scratch
 *     data/state homes too), and the project, Claude Code and autoupdate loaders are disabled.
 *   - `OPENCODE_CONFIG_CONTENT` carries a session-only agent that denies everything by default,
 *     allows `read`/`glob`/`grep` and `external_directory` on the scratch folders and the head only,
 *     and denies `/proc/*`.
 *   - The child gets an environment built from an allowlist.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { TokenUsage } from "../cost";
import { containsSecretValue } from "../secrets";
import { InterruptedError } from "./claude-code";
import { classifyProviderError, type ProviderErrorClass } from "./errors";
import { CACHE_WRITE_MULTIPLIER, parsePrice, type Price } from "./codex";
import { locatePrompt as locate } from "./locate";
import { spawnCapture } from "./spawn";
import {
  DEFAULT_CALL_TIMEOUT_S,
  EFFORTS,
  isSplitPromptRequest,
  type Effort,
  type NeutralTool,
  type ProviderAdapter,
  type ProviderAuth,
  type ProviderRequest,
  type ProviderResult,
} from "./types";

export const BINARY = "opencode";
export const OPENCODE_API_KEY_VAR = "OPENCODE_API_KEY";
export const OPENCODE_AUTH_JSON_VAR = "OPENCODE_AUTH_JSON";
/** Bare model names belong to the OpenCode Go subscription unless another provider is named. */
export const DEFAULT_OPENCODE_PREFIX = "opencode-go/";
/** The session-only agent whose permissions `OPENCODE_CONFIG_CONTENT` defines. */
export const AGENT_NAME = "wachiman-reviewer";
/** The three neutral tools are all reads, and reading is all the session agent allows. */
const READ_TOOLS: readonly NeutralTool[] = ["read", "glob", "grep"];
/** How long `opencode --version` may take in `preflight`. */
const VERSION_PROBE_TIMEOUT_MS = 10_000;
/** How long `opencode auth list` may take in `preflight`. */
export const AUTH_PROBE_TIMEOUT_MS = 30_000;
/** How long `opencode models` may take in `preflight`: it asks the network which models the account has. */
const MODELS_PROBE_TIMEOUT_MS = 30_000;
/** Backoff before retrying a transient OpenCode CLI failure (SQLite lock, empty response, or disappeared session agent). */
const TRANSIENT_RETRY_DELAY_MS = 2_000;
const TRANSIENT_ERROR_PATTERN = /failed to execute statement|response remained empty after|agent not found:/i;
/** Tables copied read-only into each call's isolated SQLite database: schema migrations and sign-in credentials only, never session history or `env_secret`. */
const AUTH_DB_TABLES = ["migration", "credential", "account", "control_account", "account_state"] as const;

/**
 * USD per million tokens of the models this adapter has been set up for. Cached input is read at
 * `cachedInput`. A model not listed here needs `WACHIMAN_PRICE_PER_MTOK`: the engine's budgets are in
 * dollars, and `opencode` reports tokens. These are API-equivalent figures: on a subscription nothing is billed.
 */
export const PRICES: Record<string, Price> = {
  "opencode-go/deepseek-v4.1-flash": { input: 0.12, cachedInput: 0.0024, output: 0.48 },
  "opencode-go/deepseek-v4.1-flash-fast": { input: 0.6, cachedInput: 0.012, output: 2.4 },
  "opencode-go/deepseek-v4-pro": { input: 1.74, cachedInput: 0.174, output: 3.48 },
  "opencode-go/gemini-4-argon": { input: 4.0, cachedInput: 0.4, output: 20.0 },
  "opencode-go/glm-5.3": { input: 0.56, cachedInput: 0.056, output: 1.76 },
  "opencode-go/glm-5.3-fast": { input: 2.8, cachedInput: 0.28, output: 8.8 },
  "opencode-go/glm-5.3-flash": { input: 0.15, cachedInput: 0.015, output: 0.5 },
  "opencode-go/gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "opencode-go/gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "opencode-go/claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "opencode-go/grok-4.7": { input: 2.0, cachedInput: 0.2, output: 6.0 },
  "opencode-go/kimi-k3.1-pro": { input: 2.0, cachedInput: 0.2, output: 10.0 },
  "opencode-go/kimi-k3.1-pro-fast": { input: 4.0, cachedInput: 0.4, output: 20.0 },
  "opencode-go/qwen3.8-max": { input: 2.0, cachedInput: 0.2, output: 6.0 },
  "opencode-go/qwen3.8-flash": { input: 0.15, cachedInput: 0.015, output: 0.47 },
  "opencode-go/muse-ember-1.1": { input: 0.07, cachedInput: 0.007, output: 0.35 },
  "opencode-go/minimax-m3": { input: 0.3, cachedInput: 0.03, output: 1.2 },
  "opencode-go/minimax-m4": { input: 0.8, cachedInput: 0.05, output: 3.1 },
};

/**
 * The models whose `opencode` slugs carry the effort as a `#variant` suffix, and the efforts each
 * accepts. Anything else is passed to `opencode` without a suffix so an unsupported variant never
 * fails with `provider.no-route`.
 */
export const MODEL_VARIANTS: Readonly<Record<string, readonly Effort[]>> = {
  "opencode-go/deepseek-v4.1-flash": ["low", "high", "max"],
  "opencode-go/deepseek-v4.1-flash-fast": ["low", "high", "max"],
  "opencode-go/deepseek-v4-pro": ["high", "max"],
  "opencode-go/gemini-4-argon": ["low", "medium", "high"],
  "opencode-go/glm-5.3": ["low", "high", "max"],
  "opencode-go/glm-5.3-fast": ["low", "high", "max"],
  "opencode-go/glm-5.3-flash": ["low", "high", "max"],
  "opencode-go/grok-4.7": ["low", "medium", "high", "xhigh"],
  "opencode-go/kimi-k3.1-pro": ["low", "high", "max"],
  "opencode-go/kimi-k3.1-pro-fast": ["low", "high", "max"],
  "opencode-go/qwen3.8-max": ["low", "medium", "xhigh"],
  "opencode-go/qwen3.8-flash": ["low", "medium", "xhigh"],
  "opencode-go/muse-ember-1.1": ["low", "medium", "high", "xhigh", "max"],
  "opencode-go/claude-haiku-5-5": ["low", "medium", "high", "xhigh", "max"],
  "opencode-go/beam-contributor": ["low", "medium", "high", "xhigh", "max"],
  "opencode-go/minimax-m4": ["low", "medium", "high", "xhigh", "max"],
};

export type OpencodeAuth = ProviderAuth;

/** In CI, a non-empty OPENCODE_AUTH_JSON selects the subscription export and always wins over OPENCODE_API_KEY. */
export function resolveOpencodeAuth(env: Record<string, string | undefined>): "oauth-token" | "api-key" {
  return env[OPENCODE_AUTH_JSON_VAR] ? "oauth-token" : "api-key";
}

/** Every long string in an `opencode auth export` JSON document, for the outgoing secret guard (mirrors Codex signInSecrets). */
export function opencodeAuthJsonSecrets(raw: string | undefined): string[] {
  if (!raw) return [];
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (value.length >= 20) found.push(value);
    } else if (value !== null && typeof value === "object") {
      for (const nested of Object.values(value)) walk(nested);
    }
  };
  try {
    walk(JSON.parse(raw));
  } catch {
    return [];
  }
  return found;
}

/** Bare names are qualified with the OpenCode Go prefix in subscription and oauth-token modes; api-key mode keeps the slug as written. */
export function normalizeModel(model: string, auth: OpencodeAuth = "subscription"): string {
  const trimmed = model.trim();
  if (auth === "api-key") return trimmed;
  return trimmed.includes("/") ? trimmed : `${DEFAULT_OPENCODE_PREFIX}${trimmed}`;
}

/** The model without a `#variant` suffix, with bare names qualified in subscription mode. */
export function baseModel(model: string, auth: OpencodeAuth = "subscription"): string {
  return normalizeModel(model, auth).split("#", 1)[0];
}

/** The highest effort `supported` has that is not above `effort`; the lowest when every one is above it. */
function clampEffort(effort: Effort, supported: readonly Effort[]): Effort {
  const rank = (e: Effort) => EFFORTS.indexOf(e);
  const allowed = supported.filter((e) => rank(e) <= rank(effort));
  return allowed.length > 0 ? allowed[allowed.length - 1] : supported[0];
}

/**
 * The `-m` argument of one call. A known model (`deepseek-v4.1-flash`) becomes the slug that carries
 * the effort (`opencode-go/deepseek-v4.1-flash#high`), with the effort clamped to what it accepts
 * (`medium` is `low` on DeepSeek V4.1 Flash, `low` is `high` on DeepSeek V4 Pro). A slug that already
 * carries a `#variant` is passed untouched, and any model this adapter does not know is passed without
 * a suffix.
 */
export function opencodeModelArg(model: string, effort: Effort, auth: OpencodeAuth = "subscription"): string {
  const normalized = normalizeModel(model, auth);
  if (normalized.includes("#")) return normalized;
  if (Object.hasOwn(MODEL_VARIANTS, normalized)) {
    const clamped = clampEffort(effort, MODEL_VARIANTS[normalized]);
    return `${normalized}#${clamped}`;
  }
  return normalized;
}

/** Whether `opencode auth list --standalone --format json` reports a signed-in OpenCode connection. */
export function signedInAuthList(stdout: string, targetModel = "opencode-go/deepseek-v4.1-flash"): boolean {
  let entries: unknown;
  try {
    entries = JSON.parse(stdout);
  } catch {
    return false;
  }
  return Array.isArray(entries) && isSignedInForProvider(entries, targetModel);
}

/** "opencode-go/deepseek-v4.1-flash" becomes "Deepseek V4.1 Flash"; other names are capitalised the same way. */
export function prettyModel(model: string, auth: OpencodeAuth = "subscription"): string {
  return baseModel(model, auth)
    .replace(/^[^/]+\//, "")
    .split("-")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

/** `LC_ALL`, `LC_CTYPE`, … along with the exact names below. */
const LOCALE_PREFIX = "LC_";
/**
 * `HOME` and `XDG_DATA_HOME` are the developer's own: `opencode` keeps its OAuth sign-in database
 * there. `XDG_CONFIG_HOME` is not passed through — each call gets an empty scratch one. The
 * remaining `XDG_*` names and `DBUS_SESSION_BUS_ADDRESS` let `opencode` run its desktop and cache
 * paths on Linux, and `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` are harmless terminal context (never
 * `SSH_AUTH_SOCK`). Nothing that carries a credential, a proxy or a loader (`OPENCODE_API_KEY`
 * unless `api-key` mode adds it, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `GH_TOKEN`,
 * `HTTPS_PROXY`, `NODE_OPTIONS`) is passed.
 */
const PASSED_THROUGH = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TERM",
  "LANG",
  "CI",
  "GITHUB_ACTIONS",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
] as const;
/** What a process needs to start on Windows. */
const WINDOWS_BASICS = ["SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "COMSPEC", "PATHEXT"] as const;

export function buildChildEnv(
  env: Record<string, string | undefined>,
  opts: {
    xdgConfigHome: string;
    configContent?: string;
    auth?: OpencodeAuth;
    includeApiKey?: boolean;
    xdgDataHome?: string;
    xdgStateHome?: string;
    xdgCacheHome?: string;
  },
  platform: NodeJS.Platform = process.platform,
) {
  const child: Record<string, string> = {};
  const includeApiKey = opts.includeApiKey === true && opts.auth !== "oauth-token";
  const overridden = new Set(["XDG_CONFIG_HOME"]);
  if (includeApiKey) {
    overridden.add("XDG_DATA_HOME");
    overridden.add("XDG_STATE_HOME");
  }
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const key = platform === "win32" ? name.toUpperCase() : name;
    const passed =
      (PASSED_THROUGH as readonly string[]).includes(key) ||
      key.startsWith(LOCALE_PREFIX) ||
      (platform === "win32" && (WINDOWS_BASICS as readonly string[]).includes(key));
    if (passed && !overridden.has(key)) child[name] = value;
  }
  if (includeApiKey) {
    const xdgDataHome = opts.xdgDataHome?.trim();
    const xdgStateHome = opts.xdgStateHome?.trim();
    if (!xdgDataHome || !xdgStateHome) {
      throw new Error("buildChildEnv: api-key mode needs scratch XDG_DATA_HOME and XDG_STATE_HOME directories.");
    }
    const readEnv = (name: string): string | undefined => {
      if (platform !== "win32") return env[name];
      for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === name) return value;
      return undefined;
    };
    child.XDG_DATA_HOME = xdgDataHome;
    child.XDG_STATE_HOME = xdgStateHome;
    const apiKey = readEnv(OPENCODE_API_KEY_VAR);
    if (apiKey !== undefined) child[OPENCODE_API_KEY_VAR] = apiKey;
  }
  if (opts.auth === "oauth-token") {
    delete child[OPENCODE_API_KEY_VAR];
    delete child[OPENCODE_AUTH_JSON_VAR];
  }
  child.XDG_CONFIG_HOME = opts.xdgConfigHome;
  if (opts.xdgDataHome !== undefined) child.XDG_DATA_HOME = opts.xdgDataHome;
  if (opts.xdgStateHome !== undefined) child.XDG_STATE_HOME = opts.xdgStateHome;
  if (opts.xdgCacheHome !== undefined) child.XDG_CACHE_HOME = opts.xdgCacheHome;
  child.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  child.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  child.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  child.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "1";
  child.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "1";
  child.OPENCODE_DISABLE_AUTOUPDATE = "1";
  child.OPENCODE_DISABLE_FILEWATCHER = "1";
  if (opts.configContent !== undefined) child.OPENCODE_CONFIG_CONTENT = opts.configContent;
  return child;
}

type SqliteDatabase = {
  exec(sql: string): unknown;
  query(sql: string): { all(): unknown[]; get(...params: unknown[]): unknown };
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
};
type SqliteDatabaseCtor = new (path: string, opts?: { readonly?: boolean; create?: boolean }) => SqliteDatabase;

function collectCleanupError(cleanupErrors: string[], action: () => void): void {
  try {
    action();
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error.message : String(error));
  }
}

function closeSqlite(db: SqliteDatabase | undefined, cleanupErrors: string[]): void {
  if (db) collectCleanupError(cleanupErrors, () => db.close());
}

function rollbackSqlite(db: SqliteDatabase | undefined, cleanupErrors: string[]): void {
  if (db) collectCleanupError(cleanupErrors, () => db.exec("ROLLBACK"));
}

function removeSqliteFiles(dbPath: string, cleanupErrors: string[]): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    collectCleanupError(cleanupErrors, () => rmSync(`${dbPath}${suffix}`, { force: true }));
  }
}

/**
 * Seeds a tiny per-call SQLite database under `targetDataHome/opencode/opencode.db` containing the
 * schema and only the auth/migration tables read from the user's `opencode.db`. Isolating each call
 * prevents concurrent `--standalone` runs from colliding on `SQLITE_BUSY` (`Failed to execute
 * statement`), stops a running `opencode serve --service` from hijacking live standalone sessions
 * through the `doorbell` column (`Agent not found: "wachiman-reviewer"`), and keeps archived review
 * diffs out of the user's database. Loads `bun:sqlite` lazily so GitHub Actions review paths never
 * pull SQLite into their static module closure. Returns `false` when no source database exists or
 * seeding fails, calling `onError` once with the reason (and any cleanup failures) and whether the
 * caller fell back to the shared database (`true`) or seeded the isolated database despite a
 * cleanup failure (`false`) so callers can warn accurately.
 */
export function seedIsolatedOpencodeDb(
  env: Record<string, string | undefined>,
  targetDataHome: string,
  onError?: (detail: string, fellBack: boolean) => void,
): boolean {
  const dataRoot = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  const srcPath = join(dataRoot, "opencode", "opencode.db");
  if (!existsSync(srcPath)) {
    onError?.(`source opencode.db not found at ${srcPath}`, true);
    return false;
  }
  const dstDir = join(targetDataHome, "opencode");
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const dstPath = join(dstDir, "opencode.db");
  let src: SqliteDatabase | undefined;
  let dst: SqliteDatabase | undefined;
  let srcInTransaction = false;
  let dstInTransaction = false;
  let dstStarted = false;
  let seeded = false;
  let seedError: string | undefined;
  const cleanupErrors: string[] = [];
  try {
    const req = createRequire(import.meta.url);
    const { Database } = req("bun:sqlite") as { Database: SqliteDatabaseCtor };
    src = new Database(srcPath, { readonly: true });
    src.exec("PRAGMA busy_timeout = 5000");
    src.exec("BEGIN");
    srcInTransaction = true;
    const ddl = src
      .query(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END",
      )
      .all() as { sql: string }[];
    if (ddl.length === 0) throw new Error("source opencode.db has no schema tables");
    const tables: { table: string; columns: string[]; rows: Record<string, unknown>[] }[] = [];
    for (const table of AUTH_DB_TABLES) {
      const exists = src.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!exists) continue;
      const rows = src.query(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
      if (rows.length === 0) continue;
      tables.push({ table, columns: Object.keys(rows[0]!), rows });
    }
    src.exec("COMMIT");
    srcInTransaction = false;
    dstStarted = true;
    dst = new Database(dstPath, { create: true });
    chmodSync(dstPath, 0o600);
    dst.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;");
    dst.exec("BEGIN IMMEDIATE");
    dstInTransaction = true;
    for (const row of ddl) dst.exec(row.sql);
    for (const { table, columns, rows } of tables) {
      const placeholders = columns.map(() => "?").join(",");
      const insert = dst.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${placeholders})`);
      for (const row of rows) insert.run(...columns.map((c) => row[c] as never));
    }
    dst.exec("COMMIT");
    dstInTransaction = false;
    seeded = true;
  } catch (error) {
    seedError = error instanceof Error ? error.message : String(error);
  } finally {
    if (!seeded && dstInTransaction) rollbackSqlite(dst, cleanupErrors);
    if (dst) closeSqlite(dst, cleanupErrors);
    if (!seeded && dstStarted) removeSqliteFiles(dstPath, cleanupErrors);
    if (srcInTransaction) rollbackSqlite(src, cleanupErrors);
    closeSqlite(src, cleanupErrors);
  }
  reportSeedDiagnostics(seeded, seedError, cleanupErrors, onError);
  return seeded;
}

/**
 * Emits at most one seed diagnostic after cleanup finishes: a failed seed reports the seed error
 * plus every cleanup failure with `fellBack = true`; a successful seed with cleanup failures reports
 * only those failures with `fellBack = false`.
 */
export function reportSeedDiagnostics(
  seeded: boolean,
  seedError: string | undefined,
  cleanupErrors: readonly string[],
  onError?: (detail: string, fellBack: boolean) => void,
): void {
  if (!onError) return;
  if (!seeded) {
    const cleanup = cleanupErrors.length > 0 ? `cleanup failed: ${cleanupErrors.join("; ")}` : undefined;
    const detail = [seedError ?? "unknown seed error", cleanup].filter(Boolean).join("; ");
    onError(detail, true);
  } else if (cleanupErrors.length > 0) {
    onError(`cleanup failed: ${cleanupErrors.join("; ")}`, false);
  }
}

/** Only a failed seed may claim the shared-database fallback; cleanup-only failures keep the isolated DB. */
export function formatDbSeedWarning(detail: string, fellBack: boolean): string {
  return fellBack
    ? `opencode: could not seed isolated opencode.db (${detail}); falling back to the shared user database.`
    : `opencode: isolated opencode.db seeded, but cleanup failed (${detail}).`;
}

/**
 * Each readable directory plus its real path when the two differ (for example macOS `/tmp` ->
 * `/private/tmp`), because `opencode` checks `external_directory` against the resolved path.
 */
export function expandReadDirs(dirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(dir);
    try {
      const real = realpathSync(dir);
      if (real !== dir) out.push(real);
    } catch {
      // A missing directory has no real path to add.
    }
  }
  return out;
}

/**
 * Whether `target` is `root` itself or a descendant of it, using the platform's path separator so
 * `/head2` is not mistaken for a child of `/head`.
 */
function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root === "/" ? "/" : `${root}${sep}`);
}

/** The physical path a dangling symlink points at, resolved through its nearest existing ancestor. */
function resolveDanglingTarget(entryPath: string): string {
  const linkTarget = readlinkSync(entryPath);
  const lexical = resolve(dirname(entryPath), linkTarget);
  let ancestor = dirname(lexical);
  for (;;) {
    try {
      return resolve(realpathSync(ancestor), relative(ancestor, lexical));
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) return lexical;
      ancestor = parent;
    }
  }
}

/** The physical path a symlink points at, or undefined when its target cannot be resolved. */
function resolveSymlinkTarget(entryPath: string): string | undefined {
  try {
    return resolve(realpathSync(entryPath));
  } catch {
    try {
      return resolveDanglingTarget(entryPath);
    } catch {
      return undefined;
    }
  }
}

/**
 * Symlinks inside the readable directories that resolve outside every allowed root (each readable
 * directory and its real path). OpenCode authorizes the lexical path (`<head>/*`) and then follows
 * symlinks on disk, so a symlink planted in the head could read any file. Walks real directories
 * only and never follows a symlink into a subdirectory.
 */
export function findEscapingSymlinks(dirs: readonly string[]): string[] {
  const allowedRoots: string[] = [];
  for (const dir of dirs) {
    allowedRoots.push(resolve(dir));
    try {
      allowedRoots.push(resolve(realpathSync(dir)));
    } catch {
      // A missing directory has no real path to add.
    }
  }
  const isAllowed = (target: string) => allowedRoots.some((root) => isWithinRoot(target, root));
  const escaping: string[] = [];
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      escaping.push(current);
      return;
    }
    for (const entry of entries) {
      const entryPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = resolveSymlinkTarget(entryPath);
        if (target === undefined || !isAllowed(target)) escaping.push(entryPath);
      } else if (entry.isDirectory()) {
        walk(entryPath);
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return escaping.sort();
}

/**
 * The session-only config (`OPENCODE_CONFIG_CONTENT`). The default is deny-all, reads are allowed,
 * `/proc/*` is denied again after the read allow (the last match wins in OpenCode), and
 * `external_directory` is granted only for the head and the scratch folders with a trailing `/*`
 * so a similarly named sibling directory is not included.
 */
export function buildOpencodeConfig(opts: { readDirs: readonly string[]; maxTurns?: number; systemPrompt?: string }) {
  const dirs = [...new Set(opts.readDirs.map((dir) => dir.replace(/\/+$/, "") || "/"))];
  for (const dir of dirs) {
    if (/[*?]/.test(dir)) {
      throw new Error(
        `Refusing to run opencode: readable directory "${dir}" contains wildcard characters (* or ?), which OpenCode permission rules cannot match literally.`,
      );
    }
  }
  const permissions = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "read", resource: "/proc/*", effect: "deny" },
    { action: "glob", resource: "/proc/*", effect: "deny" },
    { action: "grep", resource: "/proc/*", effect: "deny" },
    ...dirs.map((dir) => ({ action: "external_directory", resource: dir === "/" ? "/*" : `${dir}/*`, effect: "allow" })),
  ];
  const steps = opts.maxTurns !== undefined && Number.isInteger(opts.maxTurns) && opts.maxTurns > 0 ? opts.maxTurns : undefined;
  return {
    update: "disable",
    share: "disabled",
    snapshots: false,
    permissions,
    agents: {
      [AGENT_NAME]: {
        mode: "primary",
        ...(opts.systemPrompt ? { system: opts.systemPrompt } : {}),
        ...(steps !== undefined ? { steps } : {}),
        permissions,
      },
    },
  };
}

/**
 * The `opencode run` arguments. The prompt goes through stdin (no positional argument), so a large
 * diff never exceeds argv. `--standalone` keeps opencode from talking to a background service that
 * would ignore the environment and config overrides.
 */
export function buildOpencodeArgs(opts: { model: string; effort: Effort; auth?: OpencodeAuth; session?: string }) {
  return [
    "run",
    "--standalone",
    "--archived",
    "--format",
    "json",
    "--agent",
    AGENT_NAME,
    "-m",
    opencodeModelArg(opts.model, opts.effort, opts.auth),
    ...(opts.session ? ["--session", opts.session] : []),
  ];
}

/** See `locatePrompt` in locate.ts; the model has no shell here, so it reads by absolute path. */
export const locatePrompt = (prompt: string, repoDir: string, addDirs: string[]) => locate(prompt, repoDir, addDirs, { shell: false });

/** Appends the JSON Schema contract to a prompt when structured output is asked for. */
export function schemaPrompt(prompt: string, outputSchema?: object): string {
  if (!outputSchema) return prompt;
  return `${prompt}\n\nReturn ONLY a single valid JSON object conforming to this JSON Schema. Omit optional fields rather than setting them to null, include no extra keys, and do not include markdown fences or commentary outside the JSON object:\n\n${JSON.stringify(outputSchema)}`;
}

interface OpencodeTokens {
  input?: unknown;
  output?: unknown;
  reasoning?: unknown;
  cache?: { read?: unknown; write?: unknown };
}

interface OpencodeEvent {
  type?: string;
  sessionID?: unknown;
  part?: {
    text?: unknown;
    reason?: string;
    tokens?: OpencodeTokens;
  };
  error?: { type?: unknown; message?: unknown; retryAfterMs?: unknown } | string;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Folds the NDJSON stream into the final step's text, the tool uses, the steps and the summed
 * token usage. `step_start` resets the per-step text so intermediate tool narration cannot break
 * structured output extraction; `tokens.output` excludes `tokens.reasoning`, which is billed as
 * output too.
 */
export function readEvents(stdout: string) {
  let currentStepTexts: string[] = [];
  const allTexts: string[] = [];
  let lastTextEvent: string | undefined;
  let lastStepText: string | undefined;
  let finalStepText: string | undefined;
  let toolUses = 0;
  let stepFinishes = 0;
  let stepCompleted = false;
  let lastStepFinishReason: string | undefined;
  let hasUsage = false;
  const usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const errors: string[] = [];
  const errorTypes: string[] = [];
  let sessionId: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: OpencodeEvent;
    try {
      event = JSON.parse(line) as OpencodeEvent;
    } catch {
      // A line cut by a kill: whatever came before it still counts.
      continue;
    }
    if (typeof event.sessionID === "string" && event.sessionID) sessionId = event.sessionID;
    if (event.type === "step_start") {
      currentStepTexts = [];
      finalStepText = undefined;
      lastTextEvent = undefined;
      stepCompleted = false;
    } else if (event.type === "text" && typeof event.part?.text === "string") {
      const text = event.part.text;
      currentStepTexts.push(text);
      allTexts.push(text);
      lastTextEvent = text;
      const joined = currentStepTexts.join("");
      lastStepText = joined;
      finalStepText = joined;
    } else if (event.type === "tool_use") {
      toolUses++;
    } else if (event.type === "step_finish") {
      stepFinishes++;
      stepCompleted = true;
      lastStepFinishReason = event.part?.reason;
      const tokens = event.part?.tokens;
      if (tokens && typeof tokens === "object") {
        const stepInput = num(tokens.input);
        const stepOutput = num(tokens.output) + num(tokens.reasoning);
        const stepCacheRead = num(tokens.cache?.read);
        const stepCacheWrite = num(tokens.cache?.write);
        if (stepInput + stepOutput + stepCacheRead + stepCacheWrite > 0) {
          hasUsage = true;
          usage.input += stepInput;
          usage.output += stepOutput;
          usage.cacheRead += stepCacheRead;
          usage.cacheWrite += stepCacheWrite;
        }
      }
    } else if (event.type === "error") {
      const err = event.error;
      if (err && typeof err === "object" && typeof err.type === "string") errorTypes.push(err.type);
      let detail = "";
      if (typeof err === "string") {
        detail = err;
      } else if (err && typeof err === "object") {
        const base = [err.type, err.message].filter((v): v is string => typeof v === "string" && v.length > 0).join(": ");
        const retryMs =
          typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0 ? err.retryAfterMs : undefined;
        const retryNote =
          retryMs !== undefined
            ? retryMs >= 60_000
              ? ` (retry after ${Math.ceil(retryMs / 60_000)}m)`
              : ` (retry after ${Math.ceil(retryMs / 1000)}s)`
            : "";
        detail = base ? `${base}${retryNote}` : "";
      }
      errors.push(detail || "opencode error");
    }
  }
  return {
    text: lastStepText || allTexts.join("") || undefined,
    lastStepText: lastStepText || undefined,
    finalStepText: finalStepText || undefined,
    lastTextEvent: lastTextEvent || undefined,
    allText: allTexts.join("") || undefined,
    usage,
    hasUsage,
    stepFinishes,
    stepCompleted,
    lastStepFinishReason,
    toolUses,
    errors,
    errorTypes,
    sessionId,
  };
}

/**
 * Extracts every candidate JSON value from `text`, ordered from highest to lowest confidence:
 * the whole trimmed text, line-anchored outermost fenced blocks (so code fences inside JSON strings
 * do not split the outer fence), standard fenced blocks from last to first, and every top-level
 * balanced `{ ... }` object from last to first (with quotes tracked only while inside `{ ... }`).
 */
export function extractJsonCandidates(text: string | undefined): unknown[] {
  if (!text) return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  const candidates: unknown[] = [];
  const seen = new Set<string>();
  const tryPush = (raw: string) => {
    const piece = raw.trim();
    if (!piece || seen.has(piece)) return;
    seen.add(piece);
    try {
      candidates.push(JSON.parse(piece));
    } catch {
      // Not valid JSON.
    }
  };
  tryPush(trimmed);
  // Outermost line-anchored fence (handles nested ``` inside string fields like code suggestions).
  const fencedExample = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```[ \t]*$/i);
  if (fencedExample?.[1] !== undefined) tryPush(fencedExample[1]);
  const ranked: { end: number; value: string }[] = [];
  const addRanked = (end: number, value: string) => ranked.push({ end, value });
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g)) {
    if (match[1] !== undefined) addRanked((match.index ?? 0) + match[0].length, match[1]);
  }
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          addRanked(i + 1, trimmed.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  ranked.sort((a, b) => b.end - a.end);
  for (const candidate of ranked) tryPush(candidate.value);
  return candidates;
}

/**
 * The answer as a JSON value when the model returned it as text. Tries the whole text, then the
 * last valid fenced block, then the last valid balanced `{ ... }` object after prose.
 */
export function parseJsonText(text: string | undefined): unknown {
  return extractJsonCandidates(text)[0];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = Object.keys(ao);
    if (keys.length !== Object.keys(bo).length) return false;
    return keys.every((key) => Object.hasOwn(bo, key) && deepEqual(ao[key], bo[key]));
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

/**
 * A local JSON Schema check for structured answers (no external dependency). Supports the subset
 * the review schemas use: `const`, `enum`, `allOf`, `anyOf`, `oneOf`, `type` (string or list),
 * object `required`/`properties`/`additionalProperties`, array `items`/`minItems`/`maxItems`,
 * string `minLength`/`maxLength` and number `minimum`/`maximum`.
 */
export function matchesSchema(value: unknown, schema: unknown): boolean {
  if (!isPlainObject(schema)) return true;
  if (Object.hasOwn(schema, "const") && !deepEqual(value, schema.const)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((sub) => matchesSchema(value, sub))) return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => matchesSchema(value, sub))) return false;
  if (Array.isArray(schema.oneOf)) {
    let matched = 0;
    for (const sub of schema.oneOf) if (matchesSchema(value, sub)) matched++;
    if (matched !== 1) return false;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeof type === "string" && matchesType(value, type))) return false;
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.hasOwn(value, key)) return false;
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (properties) {
      for (const [key, sub] of Object.entries(properties)) {
        if (Object.hasOwn(value, key) && !matchesSchema(value[key], sub)) return false;
      }
    }
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      const extraKeys = Object.keys(value).filter((key) => !properties || !Object.hasOwn(properties, key));
      if (schema.additionalProperties === false) {
        if (extraKeys.length > 0) return false;
      } else if (isPlainObject(schema.additionalProperties)) {
        if (extraKeys.some((key) => !matchesSchema(value[key], schema.additionalProperties))) return false;
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items !== undefined && !value.every((item) => matchesSchema(item, schema.items))) return false;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  return true;
}

function schemaAllowsNull(schema: unknown): boolean {
  if (!isPlainObject(schema)) return true;
  if (Object.hasOwn(schema, "const") && schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.includes("null")) return true;
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.some((sub) => schemaAllowsNull(sub))) return true;
  if (Array.isArray(schema.oneOf) && schema.oneOf.some((sub) => schemaAllowsNull(sub))) return true;
  return false;
}

type NormalizeValue = (value: unknown, schema: Record<string, unknown>) => unknown;

/**
 * Strips `null` values on optional object keys whose schema does not allow `null`. Prompt-driven
 * models without native constrained decoding often emit `"disproof": null` or `"severity": null`
 * instead of omitting optional keys; normalizing before validation prevents false rejections.
 */
export function stripOptionalNulls(value: unknown, schema: unknown, normalizeValue?: NormalizeValue): unknown {
  if (!isPlainObject(schema)) return value;
  if (normalizeValue) value = normalizeValue(value, schema);
  if (Array.isArray(value)) {
    if (schema.items === undefined) return value;
    return value.map((item) => stripOptionalNulls(item, schema.items, normalizeValue));
  }
  if (isPlainObject(value)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    const entries: [string, unknown][] = [];
    for (const [key, entry] of Object.entries(value)) {
      const propSchema = properties && Object.hasOwn(properties, key) ? properties[key] : undefined;
      const normalized = propSchema !== undefined ? stripOptionalNulls(entry, propSchema, normalizeValue) : entry;
      if (normalized === null && !required.has(key) && propSchema !== undefined && !schemaAllowsNull(propSchema)) {
        continue;
      }
      entries.push([key, normalized]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Drops the keys an object schema with `additionalProperties: false` does not name. A model that adds
 * one helpful key to one finding has still answered: the extra key is noise, not a failed review.
 */
export function stripUnknownKeys(value: unknown, schema: unknown): unknown {
  if (!isPlainObject(schema)) return value;
  if (Array.isArray(value)) return schema.items !== undefined ? value.map((item) => stripUnknownKeys(item, schema.items)) : value;
  if (!isPlainObject(value)) return value;
  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  if (!properties) return value;
  const closed = schema.additionalProperties === false;
  const entries: [string, unknown][] = [];
  for (const [key, entry] of Object.entries(value)) {
    const known = Object.hasOwn(properties, key);
    if (!known && closed) continue;
    entries.push([key, known ? stripUnknownKeys(entry, properties[key]) : entry]);
  }
  return Object.fromEntries(entries);
}

/**
 * Drops the array items that do not match their item schema, at any depth. One finding or contract
 * with a missing key costs that item, not the whole answer and everything the call read to write it.
 * `tally.dropped` counts a dropped item once, whatever it held, plus the drops inside items that stay.
 */
export function dropInvalidItems(value: unknown, schema: unknown, tally: { dropped: number } = { dropped: 0 }): unknown {
  if (!isPlainObject(schema)) return value;
  if (Array.isArray(value)) {
    if (schema.items === undefined) return value;
    const kept: unknown[] = [];
    for (const item of value) {
      const inner = { dropped: 0 };
      const repaired = dropInvalidItems(item, schema.items, inner);
      if (matchesSchema(repaired, schema.items)) {
        kept.push(repaired);
        tally.dropped += inner.dropped;
      } else {
        tally.dropped += 1;
      }
    }
    return kept;
  }
  if (!isPlainObject(value)) return value;
  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  if (!properties) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      Object.hasOwn(properties, key) ? dropInvalidItems(entry, properties[key], tally) : entry,
    ]),
  );
}

function describeObjectMismatch(value: Record<string, unknown>, schema: Record<string, unknown>, path: string): string | undefined {
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (typeof key === "string" && !Object.hasOwn(value, key)) return `${path}: missing required key "${key}"`;
    }
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  if (properties) {
    for (const [key, sub] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key)) continue;
      const reason = describeSchemaMismatch(value[key], sub, `${path}.${key}`);
      if (reason) return reason;
    }
  }
  if (schema.additionalProperties === false) {
    const extra = Object.keys(value).filter((key) => !properties || !Object.hasOwn(properties, key));
    if (extra.length > 0) return `${path}: unexpected key "${extra[0]}"`;
  }
  return undefined;
}

function describeArrayMismatch(value: unknown[], schema: Record<string, unknown>, path: string): string | undefined {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    return `${path}: length ${value.length} < minItems ${schema.minItems}`;
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    return `${path}: length ${value.length} > maxItems ${schema.maxItems}`;
  }
  if (schema.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      const reason = describeSchemaMismatch(value[i], schema.items, `${path}[${i}]`);
      if (reason) return reason;
    }
  }
  return undefined;
}

/** See docs/providers/antigravity.md#how-a-call-runs. */
export function resolveStructuredOutput(
  sources: readonly (string | { value: unknown })[],
  fallbackTail: string | undefined,
  schema: object,
  { diagnostics = "detailed", normalizeValue }: { diagnostics?: "detailed" | "safe"; normalizeValue?: NormalizeValue } = {},
): { value?: unknown; diagnostic?: string; dropped?: number } {
  let firstParsed: unknown;
  let sawCandidate = false;
  for (const source of sources) {
    for (const rawCandidate of typeof source === "string" ? extractJsonCandidates(source) : [source.value]) {
      sawCandidate = true;
      const normalized = stripOptionalNulls(rawCandidate, schema, normalizeValue);
      if (matchesSchema(normalized, schema)) return { value: normalized };
      const trimmed = stripUnknownKeys(normalized, schema);
      if (matchesSchema(trimmed, schema)) return { value: trimmed };
      const tally = { dropped: 0 };
      const kept = dropInvalidItems(trimmed, schema, tally);
      if (matchesSchema(kept, schema)) return { value: kept, dropped: tally.dropped };
      if (firstParsed === undefined) firstParsed = kept;
    }
  }
  if (sawCandidate) {
    const diagnostic = describeSchemaMismatch(firstParsed, schema);
    if (diagnostics === "safe" && diagnostic && /: (?:value |unexpected key )/.test(diagnostic)) {
      return { diagnostic: "answer does not match the schema" };
    }
    return { diagnostic };
  }
  const syntax = jsonSyntaxError(fallbackTail);
  if (diagnostics === "safe") {
    return { diagnostic: syntax ? "invalid JSON" : fallbackTail?.trim() ? "no JSON object found" : "final step emitted no text" };
  }
  if (syntax) return { diagnostic: `the reply is not valid JSON (${syntax}); check every bracket, brace, comma and quote` };
  const tail = (fallbackTail ?? "").replace(/\s+/g, " ").trim().slice(-120);
  return { diagnostic: tail ? `no JSON object found in final step (tail: "${tail}")` : "final step emitted no text" };
}

/** The parser's complaint about a reply that looks like a JSON object but does not parse, else `undefined`. */
function jsonSyntaxError(text: string | undefined): string | undefined {
  const body = (text ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  if (!body.startsWith("{")) return undefined;
  try {
    JSON.parse(body);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 160) : "syntax error";
  }
}

/** First concise schema violation path for diagnostics when `matchesSchema` returns `false`. */
export function describeSchemaMismatch(value: unknown, schema: unknown, path = "$"): string | undefined {
  if (!isPlainObject(schema)) return undefined;
  if (Object.hasOwn(schema, "const") && !deepEqual(value, schema.const)) return `${path}: expected ${JSON.stringify(schema.const)}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    return `${path}: value ${JSON.stringify(value)} not in enum`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeof type === "string" && matchesType(value, type))) {
      const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      return `${path}: expected ${types.join("|")}, got ${actual}`;
    }
  }
  if (isPlainObject(value)) {
    const reason = describeObjectMismatch(value, schema, path);
    if (reason) return reason;
  }
  if (Array.isArray(value)) {
    const reason = describeArrayMismatch(value, schema, path);
    if (reason) return reason;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      return `${path}: shorter than minLength ${schema.minLength}`;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      return `${path}: longer than maxLength ${schema.maxLength}`;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path}: ${value} < minimum ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path}: ${value} > maximum ${schema.maximum}`;
  }
  if (!matchesSchema(value, schema)) return `${path}: failed schema constraint`;
  return undefined;
}

export interface OpencodePreflightCache {
  auth: OpencodeAuth;
  binary: string;
  version: string | null;
  authEntries: unknown[];
  modelLines: string[];
}

export function costOf(usage: TokenUsage | undefined, price: Price): number {
  if (!usage) return 0;
  const writeRate = price.cacheWrite ?? price.input * CACHE_WRITE_MULTIPLIER;
  return (
    (usage.input * price.input + usage.cacheRead * price.cachedInput + usage.output * price.output + usage.cacheWrite * writeRate) /
    1_000_000
  );
}

export function leaksKey(texts: string[], secrets: readonly string[] = []) {
  return containsSecretValue(texts, secrets);
}

/** Validates a CI auth export without echoing it; the raw JSON only ever goes to stdin. */
function parseOpencodeAuthJson(raw: string | undefined): string {
  if (raw === undefined || raw === "") {
    throw new Error(
      `Neither ${OPENCODE_AUTH_JSON_VAR} nor ${OPENCODE_API_KEY_VAR} is set: export the subscription with \`opencode auth export --standalone opencode\`, or set ${OPENCODE_API_KEY_VAR}.`,
    );
  }
  if (!raw.trim()) {
    throw new Error(
      `${OPENCODE_AUTH_JSON_VAR} is empty: export the subscription with \`opencode auth export --standalone opencode\`, or unset ${OPENCODE_AUTH_JSON_VAR} to use ${OPENCODE_API_KEY_VAR}.`,
    );
  }
  try {
    JSON.parse(raw);
  } catch {
    throw new Error(`${OPENCODE_AUTH_JSON_VAR} is not valid JSON: export it again with \`opencode auth export --standalone opencode\`.`);
  }
  return raw;
}

/** Imports an `opencode auth export` document into the scratch data home through stdin (never argv or env). */
export function importOpencodeAuthJson(
  binary: string,
  authJson: string,
  opts: { env: Record<string, string>; cwd: string; timeoutMs?: number },
): void {
  const imported = spawnSync(binary, ["auth", "import", "--standalone"], {
    encoding: "utf8",
    env: opts.env,
    cwd: opts.cwd,
    timeout: Math.max(1, opts.timeoutMs ?? AUTH_PROBE_TIMEOUT_MS),
    input: authJson,
  });
  if (imported.error || imported.status !== 0) {
    const why = `${imported.error?.message ?? ""}${imported.stderr ?? ""}`.trim().slice(-500);
    throw new Error(`opencode auth import failed${why ? `: ${why}` : ""}`);
  }
}

function spawnSyncRetryTimeout(
  binary: string,
  args: string[],
  opts: { encoding: "utf8"; env: Record<string, string>; cwd: string; timeout: number; input?: string },
) {
  const first = spawnSync(binary, args, opts);
  const code = (first.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return spawnSync(binary, args, opts);
  return first;
}

/**
 * Whether a connection entry can be used: malformed entries and explicit `needs_auth` statuses are
 * rejected, while status-less legacy entries stay accepted.
 */
function isUsableConnection(conn: unknown): boolean {
  if (!conn || typeof conn !== "object" || Array.isArray(conn)) return false;
  if (!("status" in conn) || (conn as { status?: unknown }).status === undefined) return true;
  const status = (conn as { status?: unknown }).status;
  if (typeof status === "string") {
    const trimmed = status.trim();
    return trimmed.length > 0 && trimmed !== "needs_auth";
  }
  if (status !== null && typeof status === "object" && !Array.isArray(status)) {
    const inner = (status as { status?: unknown }).status;
    if (typeof inner !== "string") return false;
    const trimmed = inner.trim();
    return trimmed.length > 0 && trimmed !== "needs_auth";
  }
  return false;
}

function isSignedInForProvider(entries: unknown[], targetModel: string): boolean {
  const targetPrefix = targetModel.includes("/") ? targetModel.split("/", 1)[0] : "opencode-go";
  const accepted =
    targetPrefix === "opencode-go" || targetPrefix === "opencode"
      ? new Set(["opencode", "opencode-go"])
      : new Set([targetPrefix, "opencode", "opencode-go"]);
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { id, connections } = entry as { id?: unknown; connections?: unknown };
    if (typeof id !== "string" || !accepted.has(id) || !Array.isArray(connections) || connections.length === 0) return false;
    return connections.some((conn) => isUsableConnection(conn));
  });
}

const NATIVE_ERROR_CLASSES: Readonly<Record<string, ProviderErrorClass>> = {
  "provider.rate-limit": "rate_limit",
  "provider.quota": "billing",
  "provider.auth": "auth",
};

function nativeProviderError(types: readonly string[]): ProviderErrorClass | undefined {
  for (const type of types) {
    if (Object.hasOwn(NATIVE_ERROR_CLASSES, type)) return NATIVE_ERROR_CLASSES[type];
  }
  return undefined;
}

function isSchemaFailureResult(result: ProviderResult): boolean {
  const raw = result.raw;
  return typeof raw === "object" && raw !== null && (raw as { schemaFailure?: unknown }).schemaFailure === true;
}

/** The call already got its closing message: its session answered, so a restart from zero would repeat the reading. */
function wasClosed(result: ProviderResult): boolean {
  const raw = result.raw;
  return typeof raw === "object" && raw !== null && (raw as { closed?: unknown }).closed === true;
}

/**
 * Single walk across `[cwd, ...addDirs]`: filter out extra directories (e.g. `node_modules` from
 * WACHIMAN_READ_DEPS) whose internal symlinks escape or that contain unreadable directories, while
 * still hard-refusing any escaping or unreadable path inside the reviewed head. Re-walks only when
 * an extra directory is dropped.
 */
function resolveReadableDirs(
  cwd: string,
  addDirs: readonly string[],
  warn: (line: string) => void,
): { readDirs: string[]; safeAddDirs: string[] } {
  const initialUnsafe = findEscapingSymlinks([cwd, ...addDirs]);
  const resolvedUnsafe = initialUnsafe.map((p) => resolve(p));
  const droppedDirs = new Set<string>();
  const safeAddDirs: string[] = [];
  for (const dir of addDirs) {
    const resolvedDir = resolve(dir);
    if (resolvedUnsafe.some((p) => isWithinRoot(p, resolvedDir))) {
      droppedDirs.add(dir);
      warn(`opencode: skipping readable directory "${dir}" because it contains an escaping symlink or unreadable directory.`);
    } else {
      safeAddDirs.push(dir);
    }
  }
  const readDirs = [cwd, ...safeAddDirs];
  const unsafe = droppedDirs.size > 0 ? findEscapingSymlinks(readDirs) : initialUnsafe;
  if (unsafe.length > 0) {
    const preview = unsafe.length > 3 ? `${unsafe.slice(0, 3).join(", ")} (+${unsafe.length - 3} more)` : unsafe.join(", ");
    throw new Error(
      `Refusing to run opencode: readable directory contains symlink(s) pointing outside the allowed roots or unreadable directories (${preview}). OpenCode authorizes lexical paths before following symlinks.`,
    );
  }
  return { readDirs, safeAddDirs };
}

const SLEEP = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

const JSON_SYSTEM_PROMPT =
  "You have read-only tools (read, glob, grep). Batch independent file reads and greps in parallel turns when exploring. When finished, respond with ONLY a single valid JSON object matching the requested schema: omit optional keys instead of setting them to null, include no extra keys, and do not wrap JSON in markdown fences.";

/** Steps of the closing message: one to write the answer, and OpenCode's forced last step behind it. */
const CLOSING_STEPS = 2;
/** Below this much time left, a closing message would be killed before it answered. */
const CLOSING_MIN_MS = 20_000;
/** A call that took fewer steps than this did no reading worth keeping: it is retried or failed as before. */
const CLOSING_MIN_STEPS = 4;
/** Closing messages per call: the second one answers a first closing answer that was still not valid. */
const CLOSING_ATTEMPTS = 2;

/**
 * The message that asks a finished session for its answer, or `undefined` when the call already
 * answered or has nothing to save: a call refused by the provider (a quota, a sign-in), one that
 * barely started, or one whose last step was a valid JSON object.
 */
export function closingPrompt(events: ReturnType<typeof readEvents>, schema: object, maxTurns?: number): string | undefined {
  if (events.stepFinishes < Math.min(CLOSING_MIN_STEPS, maxTurns ?? CLOSING_MIN_STEPS)) return undefined;
  if (events.errors.some((e) => !/empty-response|response remained empty after/i.test(e))) return undefined;
  const answered = events.errors.length === 0 && events.stepCompleted && events.lastStepFinishReason !== "tool-calls";
  const resolved = answered
    ? resolveStructuredOutput(
        [events.finalStepText, events.lastTextEvent].filter((s): s is string => Boolean(s)),
        events.finalStepText,
        schema,
      )
    : undefined;
  if (resolved?.value !== undefined) return undefined;
  const why = resolved?.diagnostic ? ` Your last reply was not accepted: ${resolved.diagnostic}.` : "";
  return `Your reading time is over: do not call any tool.${why} Reply now with ONLY the single valid JSON object for the schema you were given, from what you have already read. Report only what you verified; where the schema lets you mark something as not checked, do that for whatever you did not reach instead of guessing. No prose, no markdown fences.`;
}

/**
 * Asks a session that ended without its answer for it, up to `CLOSING_ATTEMPTS` times: the second
 * message carries what was wrong with the first closing answer. Returns the merged events, the last
 * closing run that produced a step (`run`), and whether a closing run was killed by the time limit.
 * What a closing run spent is counted even when its answer is not used.
 */
export async function closeCall(opts: {
  events: ReturnType<typeof readEvents>;
  schema: object | undefined;
  maxTurns: number | undefined;
  remaining: () => number;
  minMs?: number;
  spawn: (session: string, input: string) => ReturnType<typeof spawnCapture>;
}): Promise<{ events: ReturnType<typeof readEvents>; run?: Awaited<ReturnType<typeof spawnCapture>>; timedOut: boolean }> {
  let events = opts.events;
  let run: Awaited<ReturnType<typeof spawnCapture>> | undefined;
  const session = events.sessionId;
  if (!opts.schema || !session) return { events, timedOut: false };
  for (let attempt = 0; attempt < CLOSING_ATTEMPTS; attempt += 1) {
    const prompt = closingPrompt(events, opts.schema, opts.maxTurns);
    if (!prompt || opts.remaining() <= (opts.minMs ?? CLOSING_MIN_MS)) break;
    const closeRun = await opts.spawn(session, prompt);
    traceCall(closeRun.stdout);
    if (closeRun.signal === "SIGINT" || closeRun.signal === "SIGTERM") {
      throw new InterruptedError(`opencode was stopped by ${closeRun.signal}`);
    }
    const closed = readEvents(closeRun.stdout ?? "");
    const timedOut = closeRun.error?.code === "ETIMEDOUT";
    const usage = {
      input: events.usage.input + closed.usage.input,
      output: events.usage.output + closed.usage.output,
      cacheRead: events.usage.cacheRead + closed.usage.cacheRead,
      cacheWrite: events.usage.cacheWrite + closed.usage.cacheWrite,
    };
    const hasUsage = events.hasUsage || closed.hasUsage;
    if (timedOut || closed.stepFinishes === 0) return { events: { ...events, usage, hasUsage }, run, timedOut };
    events = {
      ...closed,
      sessionId: session,
      usage,
      hasUsage,
      stepFinishes: events.stepFinishes + closed.stepFinishes,
      toolUses: events.toolUses + closed.toolUses,
    };
    run = closeRun;
  }
  return { events, run, timedOut: false };
}

let traceSeq = 0;
/** `WACHIMAN_OPENCODE_TRACE_DIR`: writes each call's raw event stream there, to see what spent the turns. */
function traceCall(stdout: string | undefined): void {
  const dir = process.env.WACHIMAN_OPENCODE_TRACE_DIR;
  if (!dir || !stdout) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${String(++traceSeq).padStart(3, "0")}-${process.pid}.ndjson`;
    writeFileSync(join(dir, name), stdout, { mode: 0o600 });
  } catch {
    // A trace is a diagnostic: it never fails a review.
  }
}

export class OpencodeProvider implements ProviderAdapter {
  readonly name = "opencode";
  /** Local `subscription` (default), local or CI `api-key`, or CI `oauth-token` (docs/providers/opencode.md). */
  readonly auth: OpencodeAuth;
  private version: string | null = null;
  private warnedDbFallback = false;
  private readonly binary: string;
  private readonly price: Price | undefined;
  private effort: Effort;

  constructor(
    private readonly opts: {
      model: string;
      effort: Effort;
      auth?: OpencodeAuth;
      /** `WACHIMAN_PRICE_PER_MTOK`, for a model not in `PRICES`. */
      priceOverride?: string;
      /** The most one call may run when the request names none. Default `DEFAULT_CALL_TIMEOUT_S`. */
      timeoutMs?: number;
      /** For tests: another executable. */
      binary?: string;
      warn?: (line: string) => void;
      /** For tests: the time that must be left to send a closing message. Default `CLOSING_MIN_MS`. */
      closingMinMs?: number;
      /** Shared probe cache between primary and verifier adapters so a session spawns preflight probes once. */
      preflightCache?: { value?: OpencodePreflightCache };
      /** Bounded retries for transient OpenCode CLI errors (SQLite lock, empty response, disappeared agent). Default 1. */
      transientRetries?: number;
      /** Built by the CI registry path rather than an explicit local mode: missing credentials name both CI secrets. */
      ci?: boolean;
    },
  ) {
    this.auth = opts.auth ?? "subscription";
    this.binary = opts.binary ?? BINARY;
    this.price = opts.priceOverride ? parsePrice(opts.priceOverride) : PRICES[baseModel(opts.model, this.auth)];
    this.effort = opts.effort;
  }

  private notSignedInMessage() {
    return this.auth === "oauth-token"
      ? `The imported ${OPENCODE_AUTH_JSON_VAR} has no signed-in opencode connection: export it again with \`opencode auth export --standalone opencode\`.`
      : "opencode is not signed in. Run `opencode auth login` first.";
  }

  private childEnvOpts(scratch: string, xdgConfigHome: string, configContent?: string) {
    const base = {
      xdgConfigHome,
      auth: this.auth,
      ...(configContent !== undefined ? { configContent } : {}),
    };
    const xdgDataHome = join(scratch, "xdg-data");
    const xdgStateHome = join(scratch, "xdg-state");
    const xdgCacheHome = join(scratch, "xdg-cache");
    mkdirSync(xdgStateHome, { recursive: true, mode: 0o700 });
    mkdirSync(xdgCacheHome, { recursive: true, mode: 0o700 });
    if (this.auth === "api-key") {
      mkdirSync(xdgDataHome, { recursive: true, mode: 0o700 });
      return { ...base, includeApiKey: true, xdgDataHome, xdgStateHome, xdgCacheHome };
    }
    if (this.auth === "oauth-token") {
      mkdirSync(xdgDataHome, { recursive: true, mode: 0o700 });
      chmodSync(xdgDataHome, 0o700);
      return { ...base, xdgDataHome, xdgStateHome, xdgCacheHome };
    }
    const isolated = seedIsolatedOpencodeDb(process.env, xdgDataHome, (detail, fellBack) => {
      if (fellBack) {
        if (this.warnedDbFallback) return;
        this.warnedDbFallback = true;
      }
      (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(formatDbSeedWarning(detail, fellBack));
    });
    return isolated ? { ...base, xdgDataHome, xdgStateHome, xdgCacheHome } : { ...base, xdgStateHome, xdgCacheHome };
  }

  /** Changes the effort of every later call: the adaptive effort of a local run is known only once the diff is read. */
  setEffort(effort: Effort) {
    this.effort = effort;
  }

  preflight() {
    if (!this.price) {
      const modeHint =
        this.auth === "api-key" && !normalizeModel(this.opts.model, this.auth).includes("/")
          ? " In api-key mode the model slug is kept as written; use the full <provider>/<model> id from `opencode models --standalone`."
          : "";
      throw new Error(
        `No price is known for model "${this.opts.model}".${modeHint} Set WACHIMAN_PRICE_PER_MTOK="input,cached_input,output" (USD per million tokens).`,
      );
    }
    const authJson = this.auth === "oauth-token" ? parseOpencodeAuthJson(process.env[OPENCODE_AUTH_JSON_VAR]) : undefined;
    if (this.auth === "api-key" && !(process.env[OPENCODE_API_KEY_VAR] ?? "").trim()) {
      throw new Error(
        this.opts.ci
          ? `Neither ${OPENCODE_AUTH_JSON_VAR} nor ${OPENCODE_API_KEY_VAR} is set: export a subscription with \`opencode auth export --standalone opencode\` into ${OPENCODE_AUTH_JSON_VAR}, or set ${OPENCODE_API_KEY_VAR} for Console billing.`
          : `${OPENCODE_API_KEY_VAR} is not set. Set it, or unset WACHIMAN_OPENCODE_AUTH to use the signed-in \`opencode\` subscription.`,
      );
    }
    const target = baseModel(this.opts.model, this.auth);
    const cachedEntry = this.opts.preflightCache?.value;
    let cached = cachedEntry && cachedEntry.auth === this.auth && cachedEntry.binary === this.binary ? cachedEntry : undefined;
    if (!cached) {
      const scratch = mkdtempSync(join(tmpdir(), "wachiman-preflight-opencode-"));
      chmodSync(scratch, 0o700);
      try {
        const xdgConfigHome = join(scratch, "xdg-config");
        mkdirSync(xdgConfigHome, { recursive: true, mode: 0o700 });
        const env = buildChildEnv(process.env, this.childEnvOpts(scratch, xdgConfigHome));
        const probe = spawnSync(this.binary, ["--version"], {
          encoding: "utf8",
          env,
          cwd: scratch,
          timeout: VERSION_PROBE_TIMEOUT_MS,
        });
        if (probe.error || probe.status !== 0) {
          throw new Error(`The OpenCode binary "${this.binary}" did not run (--version): ${probe.error ?? probe.stderr}`);
        }
        const version = probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
        if (this.auth === "oauth-token") {
          let importError: Error | undefined;
          try {
            importOpencodeAuthJson(this.binary, authJson!, { env, cwd: scratch });
          } catch (error) {
            const raw = error instanceof Error ? error.message : String(error);
            // Never keep the secret-bearing original as `cause` when the message was redacted.
            importError = this.leaksSecret([raw]) ? new Error("opencode auth import failed") : new Error(raw, { cause: error });
          }
          if (importError !== undefined) throw importError;
        }
        let authEntries: unknown[] = [];
        if (this.auth !== "api-key") {
          const auth = spawnSyncRetryTimeout(this.binary, ["auth", "list", "--standalone", "--format", "json"], {
            encoding: "utf8",
            env,
            cwd: scratch,
            timeout: AUTH_PROBE_TIMEOUT_MS,
          });
          if (auth.error || auth.status !== 0) {
            const why = `${auth.error?.message ?? ""}${auth.stdout ?? ""}${auth.stderr ?? ""}`.trim().slice(-500);
            const fix =
              this.auth === "oauth-token"
                ? `Export it again with \`opencode auth export --standalone opencode\`.`
                : "Run `opencode auth login` first.";
            throw new Error(`Cannot check opencode sign-in${why ? `: ${why}` : ""}. ${fix}`);
          }
          let entries: unknown = [];
          try {
            entries = JSON.parse(auth.stdout);
          } catch {
            entries = [];
          }
          authEntries = Array.isArray(entries) ? entries : [];
          if (!isSignedInForProvider(authEntries, target)) {
            throw new Error(this.notSignedInMessage());
          }
        }
        const models = spawnSyncRetryTimeout(this.binary, ["models", "--standalone"], {
          encoding: "utf8",
          env,
          cwd: scratch,
          timeout: MODELS_PROBE_TIMEOUT_MS,
        });
        if (models.error || models.status !== 0) {
          const why = `${models.error?.message ?? ""}${models.stdout ?? ""}${models.stderr ?? ""}`.trim().slice(-500);
          throw new Error(`opencode could not list its models${why ? `: ${why}` : ""}.`);
        }
        const modelLines = (models.stdout ?? "")
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        cached = { auth: this.auth, binary: this.binary, version, authEntries, modelLines };
        if (this.opts.preflightCache) this.opts.preflightCache.value = cached;
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    this.version = cached.version;
    if (this.auth !== "api-key" && !isSignedInForProvider(cached.authEntries, target)) {
      throw new Error(this.notSignedInMessage());
    }
    const listed = new Set(cached.modelLines);
    if (
      this.auth !== "api-key" &&
      target.startsWith("opencode-go/") &&
      !cached.modelLines.some((line) => line.startsWith("opencode-go/"))
    ) {
      throw new Error("The signed-in opencode account has no opencode-go models available; check your OpenCode Go subscription.");
    }
    if (!listed.has(target)) {
      (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
        `opencode: \`opencode models --standalone\` does not list "${target}"; the call will fail if opencode does not know it.`,
      );
    }
  }

  modelLabel() {
    return `${prettyModel(this.opts.model, this.auth)} via OpenCode${this.version ? ` ${this.version}` : ""}`;
  }

  leaksSecret(texts: string[]) {
    return leaksKey(texts, [process.env[OPENCODE_API_KEY_VAR] ?? "", ...opencodeAuthJsonSecrets(process.env[OPENCODE_AUTH_JSON_VAR])]);
  }

  async run(request: ProviderRequest): Promise<ProviderResult> {
    if (isSplitPromptRequest(request)) {
      throw new Error("The OpenCode adapter does not support split system/prefix requests.");
    }
    if (request.allowedTools.includes("webfetch")) {
      throw new Error("The OpenCode adapter has no web fetch; use the Claude Code provider for --allow-web-fetch.");
    }
    const unknown = request.allowedTools.filter((t) => !READ_TOOLS.includes(t));
    if (unknown.length > 0) throw new Error(`The OpenCode adapter only grants reads; asked for ${unknown.join(", ")}.`);
    const warn = this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
    const maxRetries = Math.max(0, this.opts.transientRetries ?? 1);
    const totalTimeoutMs = request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_S * 1000;
    const overallStarted = Date.now();
    let priorCostUsd = 0;
    let priorTurns = 0;
    let priorUsage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let priorCostKnown = true;
    for (let attempt = 0; ; attempt++) {
      let readDirs: string[];
      let safeAddDirs: string[];
      try {
        ({ readDirs, safeAddDirs } = resolveReadableDirs(request.cwd, request.addDirs, warn));
      } catch (error) {
        if (attempt === 0) throw error;
        const errorText = error instanceof Error ? error.message : String(error);
        return {
          structuredOutput: undefined,
          text: undefined,
          costUsd: priorCostUsd,
          costKnown: priorCostKnown,
          model: baseModel(this.opts.model, this.auth),
          usage: priorUsage,
          turns: priorTurns,
          durationMs: Date.now() - overallStarted,
          terminalReason: "error",
          isError: true,
          providerError: "other",
          errorText,
          raw: errorText,
        };
      }
      const result = await this.runOnce(
        request,
        request.prompt,
        readDirs,
        safeAddDirs,
        Math.max(1000, totalTimeoutMs - (Date.now() - overallStarted)),
      );
      const elapsed = Date.now() - overallStarted;
      const transient =
        result.isError &&
        result.terminalReason === "error" &&
        result.errorText !== undefined &&
        !isSchemaFailureResult(result) &&
        !wasClosed(result) &&
        TRANSIENT_ERROR_PATTERN.test(result.errorText);
      if (!transient || attempt >= maxRetries || elapsed + TRANSIENT_RETRY_DELAY_MS >= totalTimeoutMs * 0.75) {
        if (attempt === 0) return result;
        const usage = result.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        return {
          ...result,
          costUsd: priorCostUsd + result.costUsd,
          costKnown: priorCostKnown && result.costKnown !== false,
          turns: priorTurns + result.turns,
          durationMs: elapsed,
          usage: {
            input: priorUsage.input + usage.input,
            output: priorUsage.output + usage.output,
            cacheRead: priorUsage.cacheRead + usage.cacheRead,
            cacheWrite: priorUsage.cacheWrite + usage.cacheWrite,
          },
        };
      }
      priorCostUsd += result.costUsd;
      priorTurns += result.turns;
      if (result.usage) {
        priorUsage = {
          input: priorUsage.input + result.usage.input,
          output: priorUsage.output + result.usage.output,
          cacheRead: priorUsage.cacheRead + result.usage.cacheRead,
          cacheWrite: priorUsage.cacheWrite + result.usage.cacheWrite,
        };
      }
      if (result.costKnown === false && result.turns > 0) priorCostKnown = false;
      await SLEEP(TRANSIENT_RETRY_DELAY_MS);
    }
  }

  private async runOnce(
    request: ProviderRequest,
    prompt: string,
    readDirs: string[],
    safeAddDirs: string[],
    timeoutMs: number,
  ): Promise<ProviderResult> {
    const scratch = mkdtempSync(join(tmpdir(), "wachiman-review-opencode-"));
    chmodSync(scratch, 0o700);
    try {
      const workDir = join(scratch, "work");
      const xdgConfigHome = join(scratch, "xdg-config");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(xdgConfigHome, { recursive: true, mode: 0o700 });
      const configContent = JSON.stringify(
        buildOpencodeConfig({
          readDirs: expandReadDirs(readDirs),
          maxTurns: request.maxTurns,
          systemPrompt: request.outputSchema ? JSON_SYSTEM_PROMPT : undefined,
        }),
      );
      const env = buildChildEnv(process.env, this.childEnvOpts(scratch, xdgConfigHome, configContent));
      const started = Date.now();
      const remaining = () => Math.max(1, timeoutMs - (Date.now() - started));
      let closedCall = false;
      if (this.auth === "oauth-token") {
        let importError: string | undefined;
        let providerError: ProviderErrorClass = "other";
        let authJson: string | undefined;
        try {
          authJson = parseOpencodeAuthJson(process.env[OPENCODE_AUTH_JSON_VAR]);
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error);
          providerError = "auth";
          importError = this.leaksSecret([raw]) ? "opencode auth import failed" : raw;
        }
        if (authJson !== undefined) {
          try {
            importOpencodeAuthJson(this.binary, authJson, {
              env,
              cwd: workDir,
              timeoutMs: Math.min(AUTH_PROBE_TIMEOUT_MS, remaining()),
            });
          } catch (error) {
            const raw = error instanceof Error ? error.message : String(error);
            providerError = classifyProviderError(raw);
            importError = this.leaksSecret([raw]) ? "opencode auth import failed" : raw;
          }
        }
        if (importError !== undefined) {
          return {
            costUsd: 0,
            costKnown: true,
            model: baseModel(this.opts.model, this.auth),
            turns: 0,
            durationMs: Date.now() - started,
            terminalReason: "error",
            isError: true,
            errorText: importError,
            providerError,
            raw: { authImportFailed: true },
          };
        }
      }
      let run = await spawnCapture(this.binary, buildOpencodeArgs({ model: this.opts.model, effort: this.effort, auth: this.auth }), {
        cwd: workDir,
        input: schemaPrompt(locatePrompt(prompt, request.cwd, safeAddDirs), request.outputSchema),
        env,
        maxBuffer: 256 * 1024 * 1024,
        timeoutMs: remaining(),
        killSignal: "SIGKILL",
      });
      traceCall(run.stdout);
      let timedOut = run.error?.code === "ETIMEDOUT";
      if (!timedOut && (run.signal === "SIGINT" || run.signal === "SIGTERM")) {
        throw new InterruptedError(`opencode was stopped by ${run.signal}`);
      }
      if (!timedOut && run.error) {
        throw new Error(`opencode did not run (status ${run.status}): ${run.error}`);
      }
      if (!timedOut && !run.stdout && !run.stderr?.trim()) {
        throw new Error(`opencode did not run (status ${run.status}): no output`);
      }
      let events = readEvents(run.stdout ?? "");
      // The call read its fill and ended without the answer: OpenCode's own last-step message asks
      // for a prose status report, and a late empty response ends the same way. The session still
      // holds everything the call read, so one more message asks it for the JSON instead of
      // throwing the whole call away.
      const reachedCap = request.maxTurns !== undefined && events.stepFinishes >= request.maxTurns;
      const closeEnv = {
        ...env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(
          buildOpencodeConfig({ readDirs: expandReadDirs(readDirs), maxTurns: CLOSING_STEPS, systemPrompt: JSON_SYSTEM_PROMPT }),
        ),
      };
      const closedBy = await closeCall({
        events,
        schema: timedOut ? undefined : request.outputSchema,
        maxTurns: request.maxTurns,
        remaining,
        minMs: this.opts.closingMinMs,
        spawn: (session, input) =>
          spawnCapture(this.binary, buildOpencodeArgs({ model: this.opts.model, effort: this.effort, auth: this.auth, session }), {
            cwd: workDir,
            input,
            env: closeEnv,
            maxBuffer: 256 * 1024 * 1024,
            timeoutMs: remaining(),
            killSignal: "SIGKILL",
          }),
      });
      events = closedBy.events;
      timedOut ||= closedBy.timedOut;
      if (closedBy.run) {
        run = closedBy.run;
        closedCall = true;
      }
      const durationMs = Date.now() - started;
      const succeeded = !timedOut && run.status === 0 && events.errors.length === 0 && events.stepFinishes > 0;
      const finalStepAdmitted =
        events.stepCompleted && events.lastStepFinishReason !== "tool-calls" && events.lastStepFinishReason !== "error";
      const resolved =
        request.outputSchema && succeeded && finalStepAdmitted
          ? resolveStructuredOutput(
              [events.finalStepText, events.lastTextEvent].filter((s): s is string => Boolean(s)),
              events.finalStepText,
              request.outputSchema,
            )
          : undefined;
      const structuredOutput = resolved?.value;
      if (resolved?.dropped) {
        (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
          `opencode: ${resolved.dropped} item(s) of the answer did not match the schema and were dropped; the rest was kept.`,
        );
      }
      const schemaDiagnostic = resolved?.diagnostic;
      const schemaFailure = Boolean(succeeded && request.outputSchema && structuredOutput === undefined);
      const hitMaxTurns =
        !timedOut &&
        run.status === 0 &&
        events.errors.length === 0 &&
        request.maxTurns !== undefined &&
        reachedCap &&
        (request.outputSchema ? structuredOutput === undefined : events.lastStepFinishReason === "tool-calls");
      const isError = !succeeded || hitMaxTurns || (request.outputSchema !== undefined && structuredOutput === undefined);
      const terminalReason = timedOut ? "timeout" : hitMaxTurns ? "turns" : isError ? "error" : "success";
      const errorSource = isError && !timedOut && !hitMaxTurns;
      const cliErrorText = errorSource
        ? [
            ...events.errors,
            events.stepFinishes === 0 && events.errors.length === 0 && (run.status === 0 || !run.stderr?.trim())
              ? "opencode ended without a step_finish event"
              : undefined,
            run.stderr?.trim(),
            !succeeded && events.errors.length === 0 && !run.stderr?.trim()
              ? run.signal
                ? `opencode killed by ${run.signal}`
                : `opencode exited with status ${run.status}`
              : undefined,
          ]
            .filter((s): s is string => Boolean(s))
            .join("\n")
            .slice(-2000) || undefined
        : undefined;
      const schemaErrorText =
        errorSource && schemaFailure
          ? `opencode did not return valid JSON matching the requested schema${schemaDiagnostic ? ` (${schemaDiagnostic})` : ""}`
          : undefined;
      const turnsErrorText =
        hitMaxTurns && schemaDiagnostic ? `the turn limit was reached without a valid answer (${schemaDiagnostic})` : undefined;
      const errorText =
        [cliErrorText, schemaErrorText, turnsErrorText]
          .filter((s): s is string => Boolean(s))
          .join("\n")
          .slice(-2000) || undefined;
      const providerError =
        !hitMaxTurns && errorText
          ? schemaFailure
            ? "other"
            : (nativeProviderError(events.errorTypes) ?? classifyProviderError(cliErrorText ?? ""))
          : undefined;
      return {
        structuredOutput,
        text: events.text,
        costUsd: costOf(events.hasUsage ? events.usage : undefined, this.price ?? { input: 0, cachedInput: 0, output: 0 }),
        // A killed call, or a stream that never reached a step_finish with tokens, has no complete usage report.
        costKnown: !timedOut && events.hasUsage,
        model: baseModel(this.opts.model, this.auth),
        usage: events.usage,
        turns: events.stepFinishes > 0 ? events.stepFinishes : events.toolUses,
        durationMs,
        terminalReason,
        isError,
        ...(errorText ? { errorText } : {}),
        ...(providerError ? { providerError } : {}),
        raw: { status: run.status, timedOut, events, stderr: run.stderr?.slice(-2000), schemaFailure, closed: closedCall },
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
