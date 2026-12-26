/**
 * The Codex CLI adapter (`codex exec`), for reviews by an OpenAI model such as GPT Sol. Everything
 * specific to that CLI lives here. Its hardening, and what was verified about it, is documented in
 * docs/providers/codex.md.
 *
 * Codex has no read-only file tools: the model reads by running shell commands (`cat`, `rg`, `nl`)
 * inside Codex's own sandbox. The adapter therefore leans on the sandbox and on isolation instead
 * of a tool list:
 *   - `--sandbox read-only`: no writes, and no network for the commands the model runs.
 *   - The session starts in an empty scratch directory, never in the pull request's head, with
 *     `HOME` and `CODEX_HOME` pointed at fresh directories. Codex discovers project config
 *     (`.codex/`), skills (`.agents/skills/`) and `AGENTS.md` from its working directory and home;
 *     a skill planted in the head was loaded and obeyed when the session started inside it.
 *   - Every feature that opens a network path, starts other agents or runs hooks is disabled.
 *   - The model's shell inherits no environment. `inherit = "none"` alone was not enough: a
 *     variable still reached the shell until `shell_snapshot` and `unified_exec` were disabled.
 */
import { spawnSync } from "node:child_process";
import { InterruptedError } from "./claude-code";
import { CLOSING_ATTEMPTS, CLOSING_MIN_MS, closingMessage } from "./closing";
import { spawnCapture } from "./spawn";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenUsage } from "../cost";
import { classifyProviderError } from "./errors";
import { locatePrompt as locate } from "./locate";
import { containsSecretValue } from "../secrets";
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

export const BINARY = "codex";
/** Any OpenAI key shape: `sk-…`, `sk-proj-…`, `sk-svcacct-…`. Also matches other vendors' `sk-` keys, which is fine. */
const KEY_SHAPE = /sk-[A-Za-z0-9_-]*[A-Za-z0-9]{20,}/;

/** The three neutral tools are all reads, which the read-only sandbox allows; nothing else is. */
const READ_TOOLS: readonly NeutralTool[] = ["read", "glob", "grep"];

/**
 * Features Codex enables by default that this adapter turns off. Each is a path to the network, to
 * another agent, or to code the reviewed branch controls.
 */
export const DISABLED_FEATURES = [
  "apps",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "daemon_auto_start",
  "daemon_updates",
  "hooks",
  "image_generation",
  "in_app_browser",
  "mcp_connection_sharing",
  "multi_agent",
  "plugin_sharing",
  "plugins",
  "remote_plugin",
  "skill_mcp_dependency_install",
  // Without these two, `shell_environment_policy.inherit = "none"` did not stop a variable from
  // reaching the model's shell (verified with Codex 0.153.4).
  "shell_snapshot",
  "system_proxy_fallback",
  "unified_exec",
  "unified_exec_tty",
] as const;

/** USD per million tokens. Cached input is part of input; reasoning tokens are part of output. */
export interface Price {
  input: number;
  cachedInput: number;
  output: number;
  /**
   * USD per million tokens written to the prompt cache. OpenAI bills a write at its own rate, which
   * replaces the input rate. Omitted: `CACHE_WRITE_MULTIPLIER` times `input`.
   */
  cacheWrite?: number;
}

/**
 * The cache-write rate assumed for a price that names none, as a multiple of its input rate. OpenAI
 * lists a 12-hour write at 2.5x input (GPT-6.1 Sol: $2 input, $2.50 for a 30-minute write, $5 for a
 * 12-hour one). Nothing in the Codex event stream or this adapter's request says which lifetime Codex
 * uses, so the higher one is assumed: the cost is a budget ceiling, and counting too much is safer.
 */
export const CACHE_WRITE_MULTIPLIER = 2.5;

/**
 * List prices of the models with verified, published OpenAI list prices. A model not listed here
 * needs `WACHIMAN_PRICE_PER_MTOK` in API-key mode; the engine's budgets are in dollars, and Codex
 * reports tokens. In local subscription mode an unlisted model warns once and reports unknown
 * cost instead.
 */
export const PRICES: Record<string, Price> = {
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10, cacheWrite: 5 },
  "gpt-6-sol": { input: 2, cachedInput: 0.1, output: 10, cacheWrite: 5 },
};

/**
 * The efforts each model family accepts. Sol and Codex models reject `max`, so it clamps to
 * `xhigh`; Astra models accept `max`. A model outside these families is passed through unchanged.
 */
export const EFFORT_FAMILIES: Readonly<Record<string, readonly Effort[]>> = {
  sol: ["low", "medium", "high", "xhigh"],
  codex: ["low", "medium", "high", "xhigh"],
  astra: ["low", "medium", "high", "xhigh", "max"],
};

const EFFORT_FAMILY_SUFFIX = /-(sol|codex|astra)$/i;

function clampEffort(effort: Effort, supported: readonly Effort[]): Effort {
  const rank = (e: Effort) => EFFORTS.indexOf(e);
  const allowed = supported.filter((e) => rank(e) <= rank(effort));
  return allowed.length > 0 ? allowed[allowed.length - 1] : supported[0];
}

/** The effort passed to Codex for `model`, clamped to what its family accepts. */
export function codexEffort(model: string, effort: Effort): Effort {
  const family = EFFORT_FAMILY_SUFFIX.exec(model)?.[1]?.toLowerCase();
  return family && Object.hasOwn(EFFORT_FAMILIES, family) ? clampEffort(effort, EFFORT_FAMILIES[family]) : effort;
}

/** `"2,0.1,10"` or `"2,0.1,10,5"` (input, cached input, output[, cache write]) as a price, or a usage error. */
export function parsePrice(raw: string): Price {
  const parts = raw.split(",").map((p) => Number(p.trim()));
  if (parts.length < 3 || parts.length > 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error(`WACHIMAN_PRICE_PER_MTOK must be "input,cached_input,output[,cache_write]" in USD per million tokens, got "${raw}".`);
  }
  return { input: parts[0], cachedInput: parts[1], output: parts[2], ...(parts.length === 4 ? { cacheWrite: parts[3] } : {}) };
}

export interface Usage {
  input_tokens: number;
  cached_input_tokens?: number;
  /** Input tokens written to the prompt cache (`cache_write_input_tokens` in the SDK's `Usage`). */
  cache_write_input_tokens?: number;
  output_tokens: number;
}

/**
 * Cached input is part of Codex's `input_tokens`; split it out so the four counts do not overlap.
 * The SDK's `Usage` type describes `cache_write_input_tokens` as "input tokens written to the prompt
 * cache" and does not say whether `input_tokens` includes them; they are treated like cached input
 * (a subset of `input_tokens`), and the split is clamped so no count goes negative.
 */
export function tokenUsageOf(usage: Usage): TokenUsage {
  const cached = Math.min(usage.cached_input_tokens ?? 0, usage.input_tokens);
  const written = Math.min(usage.cache_write_input_tokens ?? 0, usage.input_tokens - cached);
  return {
    input: usage.input_tokens - cached - written,
    output: usage.output_tokens,
    cacheRead: cached,
    cacheWrite: written,
  };
}

export function costOf(usage: Usage, price: Price): number {
  // Same split as `tokenUsageOf`: reads and writes come out of input and are billed at their own rates.
  const split = tokenUsageOf(usage);
  const writeRate = price.cacheWrite ?? price.input * CACHE_WRITE_MULTIPLIER;
  return (
    (split.input * price.input + split.cacheRead * price.cachedInput + split.cacheWrite * writeRate + usage.output_tokens * price.output) /
    1_000_000
  );
}

/** "gpt-6.1-sol" becomes "GPT-6.1 Sol"; a name of another shape is returned as is. */
export function prettyModel(model: string): string {
  const match = model.match(/^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/);
  if (!match) return model;
  return `GPT-${match[1]} ${match[2][0].toUpperCase()}${match[2].slice(1)}`;
}

export function leaksKey(texts: string[], key: string, secrets: readonly string[] = []) {
  return containsSecretValue(texts, [key, ...secrets]) || texts.some((t) => KEY_SHAPE.test(t));
}

/** Every string of 20 characters or more in a Codex sign-in file, for the leak check (docs/features/local-codex.md). */
export function signInSecrets(text: string): string[] {
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.length >= 20) found.push(v);
    } else if (v !== null && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  try {
    walk(JSON.parse(text));
  } catch {
    return [];
  }
  return found;
}

/** `LC_ALL`, `LC_CTYPE`, … along with the exact names below. */
const LOCALE_PREFIX = "LC_";
const PASSED_THROUGH = ["PATH", "TMPDIR", "TERM", "LANG", "CI", "GITHUB_ACTIONS"] as const;

/**
 * The Codex process's environment, built from an allowlist. `HOME` and `CODEX_HOME` are the
 * adapter's own directories. The key is passed as `CODEX_API_KEY`, which `codex exec` reads; it
 * is never `OPENAI_BASE_URL`, a proxy or `NODE_OPTIONS`, any of which could send it elsewhere.
 */
export function buildChildEnv(
  env: Record<string, string | undefined>,
  dirs: { home: string; codexHome: string },
  opts: { auth?: ProviderAuth } = {},
) {
  const child: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if ((PASSED_THROUGH as readonly string[]).includes(name) || name.startsWith(LOCALE_PREFIX)) child[name] = value;
  }
  child.HOME = dirs.home;
  child.CODEX_HOME = dirs.codexHome;
  if (env.OPENAI_API_KEY && opts.auth !== "subscription") child.CODEX_API_KEY = env.OPENAI_API_KEY;
  return child;
}

export const SIGN_IN_FILE = "auth.json";

/** Local mode only: telemetry and history off (docs/features/local-codex.md). */
export const LOCAL_CONFIG = [
  "analytics.enabled=false",
  "feedback.enabled=false",
  'otel.exporter="none"',
  "otel.log_user_prompt=false",
  'history.persistence="none"',
  "check_for_update_on_startup=false",
] as const;

/** Lends only `auth.json` (docs/features/local-codex.md). */
export function lendSignIn(fromHome: string, toHome: string): string {
  const bytes = readFileSync(join(fromHome, SIGN_IN_FILE));
  writeFileSync(join(toHome, SIGN_IN_FILE), bytes, { mode: 0o600 });
  return bytes.toString("utf8");
}

// See docs/providers/codex.md#when-the-command-cap-stops-a-call.
const savedCalls = new Map<AbortController, string>();
const SAVED_CALL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function removeSavedCalls() {
  for (const scratch of savedCalls.values()) rmSync(scratch, { recursive: true, force: true });
}

function onSignal(signal: NodeJS.Signals) {
  for (const controller of savedCalls.keys()) controller.abort();
  if (process.listenerCount(signal) > 1) return;
  removeSavedCalls();
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
}

function watchSavedCall(controller: AbortController, scratch: string) {
  if (savedCalls.size === 0) {
    for (const signal of SAVED_CALL_SIGNALS) process.on(signal, onSignal);
    process.on("exit", removeSavedCalls);
  }
  savedCalls.set(controller, scratch);
}

function unwatchSavedCall(controller: AbortController) {
  if (!savedCalls.delete(controller) || savedCalls.size > 0) return;
  for (const signal of SAVED_CALL_SIGNALS) process.off(signal, onSignal);
  process.off("exit", removeSavedCalls);
}

const signInLocks = new Map<string, Promise<void>>();

/**
 * Serializes in-process lend/write-back work per canonical sign-in home. Parallel local calls
 * share one `auth.json`; the lock guards only the short copy operations, not the whole call.
 */
export async function withSignInLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = signInLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  signInLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (signInLocks.get(key) === tail) signInLocks.delete(key);
  }
}

/**
 * Writes a sign-in Codex refreshed during the call back to the developer's Codex home (docs/features/local-codex.md). A copy that is not JSON (a call killed mid-write) is never written back.
 */
export function returnSignIn(fromHome: string, toHome: string, lent: string): "unchanged" | "returned" | "kept" | "damaged" {
  let copy: string;
  try {
    copy = readFileSync(join(toHome, SIGN_IN_FILE), "utf8");
  } catch {
    return "unchanged";
  }
  if (copy === lent) return "unchanged";
  try {
    JSON.parse(copy);
  } catch {
    return "damaged";
  }
  const source = join(fromHome, SIGN_IN_FILE);
  let current: string;
  try {
    current = readFileSync(source, "utf8");
  } catch {
    return "kept";
  }
  if (current !== lent) return "kept";
  // The rename lands on the real file, so a symlinked auth.json stays a symlink.
  const target = realpathSync(source);
  const temp = `${target}.wachiman-${process.pid}`;
  try {
    writeFileSync(temp, copy, { mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return "returned";
}

/** The `codex exec` arguments. The prompt always goes through stdin (`-`). */
/**
 * The top-level properties the engine leaves optional in a batch's schema (docs/features/risk-map.md; the claim
 * assignments of PR Confidence (docs/features/pr-confidence.md) are asked for only when PR Confidence is on). Codex's
 * structured output is strict: every property must be `required`, so these are required in the
 * schema Codex receives. The model then answers an empty array when a batch has none, and a
 * missing one parses as empty (`risk.ts`). Other properties of other schemas are not touched.
 */
const RISK_ARRAYS = ["risk_facts", "judgement", "claim_assignments", "hunk_ledger"];

export function strictSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== "object") return schema;
  const { properties, required } = schema as { properties?: object; required?: unknown };
  if (properties === null || typeof properties !== "object") return schema;
  const names = Array.isArray(required) ? required : [];
  const missing = RISK_ARRAYS.filter((name) => name in properties && !names.includes(name));
  if (missing.length === 0) return schema;
  return { ...schema, required: [...names, ...missing] };
}

export function buildCodexArgs(opts: {
  model: string;
  workDir: string;
  schemaFile?: string;
  lastMessageFile: string;
  reasoningEffort?: Effort;
  local?: boolean;
  persist?: boolean;
  resume?: string;
}) {
  const effort = opts.reasoningEffort ? codexEffort(opts.model, opts.reasoningEffort) : undefined;
  return [
    "exec",
    "--json",
    "--model",
    opts.model,
    "--sandbox",
    "read-only",
    "-c",
    'approval_policy="never"',
    "-c",
    'web_search="disabled"',
    "-c",
    'shell_environment_policy.inherit="none"',
    "-c",
    "agents.enabled=false",
    ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
    ...(opts.local ? LOCAL_CONFIG.flatMap((c) => ["-c", c]) : []),
    "--ignore-user-config",
    "--ignore-rules",
    ...(opts.persist ? [] : ["--ephemeral"]),
    "--skip-git-repo-check",
    "--cd",
    opts.workDir,
    ...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
    ...(opts.schemaFile ? ["--output-schema", opts.schemaFile] : []),
    "--output-last-message",
    opts.lastMessageFile,
    ...(opts.resume ? ["--disable", "shell_tool", "resume", opts.resume] : []),
    "-",
  ];
}

/**
 * Codex models (e.g. GPT Sol) tend to record real failure modes inside closed `contracts` entries
 * while returning an empty `findings` list. Added to the framing header on calls that actually fill
 * `contracts` (not K9 or own-prompt calls, which return `contracts: []`).
 */
export const CODEX_CONTRACT_FINDING_NOTE =
  "When a `contracts` entry establishes an unhandled failure, race, uncancellable or unbounded wait, or lost state in `failure_mode` or `before_after`, report it in `findings` too; never leave an established defect only inside `contracts`.";

function asksForContracts(prompt: string, outputSchema: unknown): boolean {
  if (!outputSchema || typeof outputSchema !== "object") return false;
  const props = (outputSchema as { properties?: Record<string, unknown> }).properties;
  if (!props || !("contracts" in props)) return false;
  return !prompt.includes("Return `contracts` and `thread_replies` as empty lists");
}

/** See `locatePrompt` in locate.ts; Codex's model has a shell, so it may also `cd` into the head. */
export function locatePrompt(prompt: string, repoDir: string, addDirs: string[], opts?: { withContracts?: boolean }) {
  const located = locate(prompt, repoDir, addDirs, { shell: true });
  if (!opts?.withContracts) return located;
  const split = located.indexOf("\n\n");
  return split === -1
    ? `${CODEX_CONTRACT_FINDING_NOTE}\n\n${located}`
    : `${located.slice(0, split)} ${CODEX_CONTRACT_FINDING_NOTE}${located.slice(split)}`;
}

interface CodexEvent {
  thread_id?: string;
  type: string;
  usage?: Usage;
  message?: string;
  error?: { message?: string };
  item?: { id?: string; type?: string };
}

/**
 * Folds the JSONL event stream into the totals the engine needs. A malformed JSON record throws,
 * as `JSON.parse` did before the streaming cap; only an unnewline-terminated final line on a
 * stream cut off by a kill/timeout may be ignored, when `allowTruncatedTail` is set.
 */
export function readEvents(stdout: string, opts: { allowTruncatedTail?: boolean } = {}) {
  const usage: Usage = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 };
  let threadId: string | undefined;
  let completed = false;
  let commands = 0;
  let completedTurns = 0;
  let failure: string | null = null;
  const lines = stdout.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim().startsWith("{")) continue;
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch (error) {
      const truncatedTail = opts.allowTruncatedTail === true && index === lines.length - 1 && !stdout.endsWith("\n");
      if (truncatedTail) continue;
      throw error;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(event.thread_id))
      threadId = event.thread_id;
    if (event.type === "turn.started") completed = false;
    if (event.type === "turn.completed") {
      failure = null;
      completed = true;
    }
    if (event.type === "turn.completed" && event.usage) {
      completedTurns++;
      usage.cache_write_input_tokens = (usage.cache_write_input_tokens ?? 0) + (event.usage.cache_write_input_tokens ?? 0);
      usage.input_tokens += event.usage.input_tokens ?? 0;
      usage.cached_input_tokens = (usage.cached_input_tokens ?? 0) + (event.usage.cached_input_tokens ?? 0);
      usage.output_tokens += event.usage.output_tokens ?? 0;
    }
    if (event.type === "item.completed" && event.item?.type === "command_execution") commands++;
    if (event.type === "turn.failed") failure = event.error?.message ?? "turn failed";
    if (event.type === "error") failure = event.message ?? "error";
  }
  return { usage, commands, failure, completedTurns, threadId, completed };
}

export interface CommandCounter {
  /** Unique command_execution items seen so far. */
  readonly count: number;
  /** Feeds a stdout chunk and returns the updated count. */
  push(chunk: string): number;
  /** Processes a final line without a trailing newline; returns the final count. */
  flush(): number;
}

/**
 * Incrementally counts unique `command_execution` items in `codex exec --json` stdout across
 * arbitrary chunk boundaries. `item.started` and `item.completed` of one command share an
 * `item.id`; commands without an id count on `item.completed` only.
 */
export function createCommandCounter(stopOnStart = false): CommandCounter {
  let buffer = "";
  let count = 0;
  const seen = new Set<string>();
  const handleLine = (line: string) => {
    if (!line.trim().startsWith("{")) return;
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      return;
    }
    if (event.item?.type !== "command_execution") return;
    if (event.type !== "item.started" && event.type !== "item.completed") return;
    const id = typeof event.item.id === "string" && event.item.id !== "" ? event.item.id : undefined;
    if (id !== undefined) {
      if (seen.has(id)) return;
      seen.add(id);
      count++;
    } else if (stopOnStart || event.type === "item.completed") {
      count++;
    }
  };
  return {
    get count() {
      return count;
    },
    push(chunk: string) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
      return count;
    },
    flush() {
      if (buffer !== "") {
        handleLine(buffer);
        buffer = "";
      }
      return count;
    },
  };
}

/**
 * Cancels the child once unique observed commands pass `limit`, i.e. on command `limit + 1`.
 * `flush()` counts a final line without a trailing newline once stdout has ended, and returns
 * whether the command cap was reached (already or by that final line).
 */
function commandCapWatcher(limit: number) {
  const counter = createCommandCounter(limit === 0);
  let capped = false;
  return {
    onStdoutChunk(chunk: string, cancel: (code?: string) => void) {
      if (capped) return;
      if (counter.push(chunk) > limit) {
        capped = true;
        cancel("ECOMMANDLIMIT");
      }
    },
    flush() {
      if (capped) return true;
      if (counter.flush() > limit) {
        capped = true;
        return true;
      }
      return false;
    },
  };
}

export class CodexProvider implements ProviderAdapter {
  readonly name = "codex";
  private version: string | null = null;
  private readonly binary: string;
  private readonly price: Price | undefined;
  private priceWarned = false;

  constructor(
    private readonly opts: {
      model: string;
      requireApiKey: boolean;
      /** `WACHIMAN_PRICE_PER_MTOK`, for a model not in `PRICES`. */
      priceOverride?: string;
      reasoningEffort?: Effort;
      /**
       * The most one call may run when the request names none. Codex has no spend cap or turn
       * flag; observed commands are capped by `request.maxTurns`, while time is the hard wall-clock
       * bound. Default `DEFAULT_CALL_TIMEOUT_S`.
       */
      timeoutMs?: number;
      /** For tests: another executable. */
      binary?: string;
      /** For tests and a local dry run: the machine's own Codex login instead of a fresh home. */
      codexHome?: string;
      /**
       * Local mode (`wachiman local` with `WACHIMAN_PROVIDER=codex`): the developer's Codex home.
       * Only its `auth.json` is copied into each call's fresh Codex home; no key is read from the
       * environment, and `LOCAL_CONFIG` is added. See docs/providers/codex.md.
       */
      signInHome?: string;
      warn?: (line: string) => void;
    },
  ) {
    this.binary = opts.binary ?? BINARY;
    this.price = opts.priceOverride ? parsePrice(opts.priceOverride) : Object.hasOwn(PRICES, opts.model) ? PRICES[opts.model] : undefined;
    if (opts.signInHome !== undefined) this.auth = "subscription";
  }

  readonly auth?: ProviderAuth;

  /** Changes the effort of every later call (`effort: auto`, src/adaptive-effort.ts). */
  setEffort(effort: Effort) {
    this.opts.reasoningEffort = effort;
  }

  preflight() {
    if (!this.price) {
      if (this.opts.signInHome === undefined) {
        throw new Error(
          `No price is known for model "${this.opts.model}". Set WACHIMAN_PRICE_PER_MTOK="input,cached_input,output[,cache_write]" (USD per million tokens).`,
        );
      }
      if (!this.priceWarned) {
        this.priceWarned = true;
        this.warn(
          `codex: no price is known for model "${this.opts.model}"; reporting costUsd 0 and costKnown false (the engine counts each unknown-cost call at its per-call cap). Set WACHIMAN_PRICE_PER_MTOK="input,cached_input,output[,cache_write]" to price it.`,
        );
      }
    }
    const probe = spawnSync(this.binary, ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    if (probe.error || probe.status !== 0) {
      throw new Error(`The Codex binary "${this.binary}" did not run (--version): ${probe.error ?? probe.stderr}`);
    }
    this.version = probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
    if (this.opts.signInHome !== undefined) {
      if (!existsSync(join(this.opts.signInHome, SIGN_IN_FILE))) {
        throw new Error(`codex is not signed in: no ${SIGN_IN_FILE} in ${this.opts.signInHome}. Run \`codex login\` first.`);
      }
      return;
    }
    if (this.opts.requireApiKey && !process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
  }

  modelLabel() {
    return `${prettyModel(this.opts.model)} via Codex${this.version ? ` ${this.version}` : ""}`;
  }

  /** The leak check covers the sign-in (docs/features/local-codex.md). */
  private readonly lentSecrets = new Set<string>();

  private rememberSecrets(text: string) {
    for (const secret of signInSecrets(text)) this.lentSecrets.add(secret);
  }

  private warn(line: string) {
    (this.opts.warn ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
  }

  /** Registers refreshed tokens from the call's copy even if another call wins the write-back. */
  private rememberCopySecrets(codexHome: string) {
    let copy: string;
    try {
      copy = readFileSync(join(codexHome, SIGN_IN_FILE), "utf8");
    } catch {
      return;
    }
    this.rememberSecrets(copy);
  }

  private async returnSignInLocked(
    signInHome: string,
    codexHome: string,
    signInKey: string,
    lent: string,
  ): Promise<ReturnType<typeof returnSignIn> | "failed"> {
    try {
      return await withSignInLock(signInKey, () => {
        this.rememberCopySecrets(codexHome);
        return returnSignIn(signInHome, codexHome, lent);
      });
    } catch {
      return "failed";
    }
  }

  leaksSecret(texts: string[]) {
    if (this.opts.signInHome === undefined) return leaksKey(texts, process.env.OPENAI_API_KEY ?? "");
    try {
      this.rememberSecrets(readFileSync(join(this.opts.signInHome, SIGN_IN_FILE), "utf8"));
    } catch {
      // The leak check covers the sign-in (docs/features/local-codex.md).
    }
    return leaksKey(texts, "", [...this.lentSecrets]);
  }

  async run(request: ProviderRequest): Promise<ProviderResult> {
    if (isSplitPromptRequest(request)) {
      throw new Error("The Codex adapter does not support split system/prefix requests.");
    }
    if (request.allowedTools.includes("webfetch"))
      throw new Error("The Codex adapter has no web fetch; use the Claude Code provider for --allow-web-fetch.");
    const unknown = request.allowedTools.filter((t) => !READ_TOOLS.includes(t));
    if (unknown.length > 0) throw new Error(`The Codex adapter only grants reads; asked for ${unknown.join(", ")}.`);
    const controller = new AbortController();
    const signInHome = this.opts.signInHome;
    const signInKey = signInHome !== undefined ? realpathSync(signInHome) : undefined;
    let lent: string | undefined;
    const scratch = mkdtempSync(join(tmpdir(), "wachiman-review-codex-"));
    const codexHome = this.opts.codexHome ?? join(scratch, "codex-home");
    try {
      const workDir = join(scratch, "work");
      const home = join(scratch, "home");
      for (const dir of [workDir, home, codexHome]) mkdirSync(dir, { recursive: true });
      if (signInHome !== undefined && signInKey !== undefined) {
        lent = await withSignInLock(signInKey, () => lendSignIn(signInHome, codexHome));
      }
      if (lent !== undefined) this.rememberSecrets(lent);
      const timeoutMs = request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_S * 1000;
      const commandLimit = request.maxTurns !== undefined && request.maxTurns > 0 ? request.maxTurns : undefined;
      const persist =
        this.opts.codexHome === undefined && !!request.outputSchema && commandLimit !== undefined && timeoutMs > CLOSING_MIN_MS;
      if (persist) watchSavedCall(controller, scratch);
      let schemaFile: string | undefined;
      if (request.outputSchema) {
        schemaFile = join(scratch, "schema.json");
        writeFileSync(schemaFile, JSON.stringify(strictSchema(request.outputSchema)));
      }
      const args = {
        model: this.opts.model,
        workDir,
        schemaFile,
        reasoningEffort: this.opts.reasoningEffort,
        local: signInHome !== undefined,
        persist,
      };
      const options = {
        cwd: workDir,
        env: buildChildEnv(process.env, { home, codexHome }, { auth: this.auth }),
        maxBuffer: 256 * 1024 * 1024,
        signal: controller.signal,
      };
      const started = Date.now();
      const deadline = started + timeoutMs;
      const lastMessageFile = join(persist ? codexHome : scratch, "last-message.txt");
      const capWatcher = commandLimit !== undefined ? commandCapWatcher(commandLimit) : undefined;
      const run = await spawnCapture(this.binary, buildCodexArgs({ ...args, lastMessageFile }), {
        ...options,
        timeoutMs,
        onStdoutChunk: capWatcher?.onStdoutChunk,
        input: locatePrompt(request.prompt, request.cwd, request.addDirs, {
          withContracts: asksForContracts(request.prompt, request.outputSchema),
        }),
      });
      if (controller.signal.aborted) throw new InterruptedError("codex was interrupted");
      const durationMs = Date.now() - started;
      const timedOut = run.error?.code === "ETIMEDOUT";
      const killed = run.signal !== null;
      const stoppedByCommandLimit =
        !timedOut && (run.error?.code === "ECOMMANDLIMIT" || (run.error === undefined && capWatcher?.flush() === true));
      if (!timedOut && !stoppedByCommandLimit && (run.error || !run.stdout)) {
        throw new Error(`codex did not run (status ${run.status}): ${run.error ?? run.stderr}`);
      }
      const { usage, commands, failure, completedTurns, threadId } = readEvents(run.stdout ?? "", {
        allowTruncatedTail: killed || timedOut || stoppedByCommandLimit,
      });
      let text: string | undefined;
      try {
        text = readFileSync(lastMessageFile, "utf8");
      } catch {
        text = undefined;
      }
      let structuredOutput: unknown;
      if (request.outputSchema && text) {
        try {
          structuredOutput = JSON.parse(text);
        } catch {
          structuredOutput = undefined;
        }
      }
      const isError =
        timedOut ||
        stoppedByCommandLimit ||
        killed ||
        run.status !== 0 ||
        failure !== null ||
        (request.outputSchema !== undefined && !structuredOutput);
      const errorText = stoppedByCommandLimit
        ? `command limit reached (${commandLimit})`
        : isError && !timedOut
          ? [failure, run.stderr?.trim()]
              .filter((s): s is string => Boolean(s))
              .join("\n")
              .slice(-2000) || undefined
          : undefined;
      const terminalReason = timedOut ? "timeout" : stoppedByCommandLimit ? "turns" : isError ? "error" : "success";
      const providerError = terminalReason === "error" && errorText ? classifyProviderError(errorText) : undefined;
      const costUsd = this.price ? costOf(usage, this.price) : 0;
      const result: ProviderResult = {
        structuredOutput,
        text,
        costUsd,
        // A killed call (timeout, command cap or external signal), a call that never completed a
        // turn, or an unpriced subscription model has no complete usage report.
        costKnown: this.price !== undefined && !timedOut && !stoppedByCommandLimit && !killed && completedTurns > 0,
        model: this.opts.model,
        usage: tokenUsageOf(usage),
        turns: commands + 1,
        durationMs,
        // Codex has no spend or turn flag; `WACHIMAN_MAX_TURNS` is enforced as an observed
        // command_execution cap, and the independent wall-clock limit ends a stalled call.
        terminalReason,
        isError,
        ...(errorText ? { errorText } : {}),
        ...(providerError ? { providerError } : {}),
        raw: { status: run.status, timedOut, failure, usage, stderr: run.stderr?.slice(-2000) },
      };

      if (!persist || !stoppedByCommandLimit || !threadId || !request.outputSchema) return result;
      return await this.close(result, threadId, request.outputSchema, started, deadline, codexHome, args, options);
    } finally {
      try {
        if (signInHome !== undefined && signInKey !== undefined && lent !== undefined) {
          // See docs/features/local-codex.md.
          const outcome = await this.returnSignInLocked(signInHome, codexHome, signInKey, lent);
          if (outcome === "damaged" || outcome === "failed") {
            this.warn(
              `codex: the call refreshed its sign-in but it could not be written back to ${join(signInHome, SIGN_IN_FILE)} (${outcome}). If \`codex\` says you are signed out, run \`codex login\`.`,
            );
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
        unwatchSavedCall(controller);
      }
    }
  }

  private async close(
    result: ProviderResult,
    threadId: string,
    schema: object,
    started: number,
    deadline: number,
    codexHome: string,
    args: Omit<Parameters<typeof buildCodexArgs>[0], "lastMessageFile">,
    options: Omit<Parameters<typeof spawnCapture>[2], "timeoutMs">,
  ): Promise<ProviderResult> {
    const { matchesSchema } = await import("./opencode");
    for (let attempt = 0; attempt < CLOSING_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= CLOSING_MIN_MS) break;
      const output = join(codexHome, `closing-${attempt}.txt`);
      const watcher = commandCapWatcher(0);
      const close = await spawnCapture(this.binary, buildCodexArgs({ ...args, lastMessageFile: output, resume: threadId }), {
        ...options,
        timeoutMs: remaining,
        onStdoutChunk: watcher.onStdoutChunk,
        input: closingMessage(attempt ? "the answer did not match the required schema" : undefined),
      }).catch(() => undefined);
      if (options.signal?.aborted || close?.signal === "SIGINT" || close?.signal === "SIGTERM")
        throw new InterruptedError("codex was interrupted");
      result.durationMs = Date.now() - started;
      result.turns++;
      if (!close || close.error || close.signal || close.status !== 0 || watcher.flush() || Date.now() > deadline) break;
      let events;
      try {
        events = readEvents(close.stdout);
      } catch {
        break;
      }
      if (events.failure !== null || !events.completed || (events.threadId && events.threadId !== threadId)) break;
      // See docs/providers/codex.md#when-the-command-cap-stops-a-call.
      if (events.completedTurns) {
        result.usage = tokenUsageOf(events.usage);
        result.costUsd = this.price ? costOf(events.usage, this.price) : 0;
      }
      let answer, value;
      try {
        answer = readFileSync(output, "utf8");
        value = JSON.parse(answer);
      } catch {
        continue;
      }
      if (!matchesSchema(value, strictSchema(schema))) continue;
      return {
        ...result,
        structuredOutput: value,
        text: answer,
        terminalReason: "success",
        isError: false,
        errorText: undefined,
        raw: { status: close.status, timedOut: false, failure: null, usage: events.usage, stderr: close.stderr.slice(-2000) },
      };
    }
    return result;
  }
}
