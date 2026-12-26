/**
 * The Claude Code adapter (`claude -p`): everything specific to that CLI lives here. Its
 * hardening is documented in docs/providers/claude-code.md.
 */
import { spawnSync } from "node:child_process";
import { spawnCapture, type SpawnOutcome } from "./spawn";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { addUsage, NO_USAGE, type TokenUsage } from "../cost";
import { CLOSING_ATTEMPTS, CLOSING_MIN_MS, CLOSING_STEPS, closingMessage } from "./closing";
import { assembleSplitUserPrompt, locatePrompt } from "./locate";
import { classifyProviderError } from "./errors";
import { execChildEnv, execSettings } from "../exec/sandbox";
import { containsSecretValue } from "../secrets";
import {
  DEFAULT_CALL_TIMEOUT_S,
  DEFAULT_EFFORT,
  isSplitPromptRequest,
  type Effort,
  type NeutralTool,
  type ProviderAdapter,
  type ProviderAuth,
  type ProviderRequest,
  type ProviderResult,
} from "./types";

const BINARY = "claude";
const CLOSING_MIN_USD = 0.05;
const SETTINGS_FILE = "claude-code.settings.json";
const KEY_SHAPE = /sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}/;

const TOOL_NAMES: Record<NeutralTool, string> = { read: "Read", glob: "Glob", grep: "Grep", webfetch: "WebFetch" };

export function toolNames(tools: NeutralTool[]): string {
  return tools
    .map((t) => {
      const name = TOOL_NAMES[t];
      if (!name) throw new Error(`Unknown tool "${t}" for the Claude Code adapter.`);
      return name;
    })
    .join(",");
}

/** "claude-sonnet-5-5" becomes "Claude Sonnet 5.5"; a name of another shape is returned as is. */
export function prettyModel(model: string): string {
  const match = model.match(/^claude-([a-z]+)-(\d+(?:-\d+)*)(?:-\d{8})?$/);
  if (!match) return model;
  const family = match[1][0].toUpperCase() + match[1].slice(1);
  return `Claude ${family} ${match[2].replaceAll("-", ".")}`;
}

/**
 * True when a text holds a credential: any of `exact` (the key, the CI token) verbatim or in
 * obfuscated form (reversed, base64/base64url, hex, percent-encoded, or split), or anything shaped
 * like an Anthropic key. The shape is not loosened for the CI token: Anthropic's documentation does
 * not state the token's shape, so the exact value (and its obfuscated forms) is what the check
 * relies on.
 */
export function leaksKey(texts: string[], ...exact: string[]) {
  return containsSecretValue(texts, exact) || texts.some((t) => KEY_SHAPE.test(t));
}

/**
 * The only variables the agent CLI inherits. An allowlist, not "everything but two names": the
 * parent process holds `GH_TOKEN` and may carry anything a runner or a repository file added
 * (`ANTHROPIC_BASE_URL`, `HTTPS_PROXY`, `NODE_OPTIONS`, `BUN_*`), and any of those could send the
 * API key to another host or run code in the agent.
 */
export const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TERM",
  "LANG",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CI",
  "GITHUB_ACTIONS",
] as const;

/** The variable `claude setup-token` documents for CI; allowlisted only in the `oauth-token` mode. */
export const OAUTH_TOKEN_VAR = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * What a child process needs on Windows to start and find its own sign-in: the profile and
 * application-data directories, the system root, the temporary directories and the executable
 * extensions. Not secrets; allowlisted only when the parent is Windows.
 */
export const WINDOWS_CHILD_ENV_ALLOWLIST = [
  "USERPROFILE",
  "USERNAME",
  "SystemRoot",
  "SystemDrive",
  "ComSpec",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
] as const;

/** `LC_ALL`, `LC_CTYPE`, … along with the exact names above. */
const LOCALE_PREFIX = "LC_";

/**
 * `api-key`: the CI path, billed to `ANTHROPIC_API_KEY`. `oauth-token`: the CI path on a
 * subscription, with the token `claude setup-token` made, in `CLAUDE_CODE_OAUTH_TOKEN` (docs/features/providers.md);
 * the key is never forwarded. `subscription`: the local review, on the developer's own signed-in
 * `claude` (docs/features/local-review.md); the key is refused and never forwarded.
 */
export type ClaudeAuth = ProviderAuth;

/**
 * The CI credential by presence, the token first: with both set, `claude -p` would bill the key
 * (it outranks the token in Claude Code's precedence), so the token wins here and the key never
 * reaches the child. An empty value counts as absent: a workflow that does not pass a secret still
 * sets the variable, to the empty string.
 */
export function resolveClaudeAuth(env: Record<string, string | undefined>): "api-key" | "oauth-token" {
  return env[OAUTH_TOKEN_VAR] ? "oauth-token" : "api-key";
}

/** D10: set in every local call; what each one switches off is in docs/providers/claude-code.md. */
export const SUBSCRIPTION_ENV = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
} as const;

/**
 * The child's environment. In `oauth-token` mode the allowlist loses `ANTHROPIC_API_KEY` and gains
 * `CLAUDE_CODE_OAUTH_TOKEN`, and nothing else changes: the extras below are the local mode's. In
 * subscription mode the allowlist loses `ANTHROPIC_API_KEY` and gains
 * `USER` (without it, `claude` on macOS cannot find its own sign-in: spec D17) and the D10
 * switches; `configDir` (an isolated profile) replaces any `CLAUDE_CONFIG_DIR` of the parent. The
 * sign-in itself is never read here: the binary finds it through `HOME`, `USER` and
 * `CLAUDE_CONFIG_DIR`.
 */
export function buildChildEnv(
  env: Record<string, string | undefined>,
  opts: { auth?: ClaudeAuth; configDir?: string; platform?: string } = {},
) {
  const subscription = opts.auth === "subscription";
  const token = opts.auth === "oauth-token";
  // Windows names are case-insensitive and the search path is usually `Path`, so match them so.
  const windows = (opts.platform ?? process.platform) === "win32";
  const allowed = new Set<string>(
    [...CHILD_ENV_ALLOWLIST, ...(token ? [OAUTH_TOKEN_VAR] : []), ...(windows ? WINDOWS_CHILD_ENV_ALLOWLIST : [])].map((n) =>
      windows ? n.toUpperCase() : n,
    ),
  );
  const child: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const key = windows ? name.toUpperCase() : name;
    if ((subscription || token) && key === "ANTHROPIC_API_KEY") continue;
    if (allowed.has(key) || name.startsWith(LOCALE_PREFIX)) {
      child[name] = value;
    }
  }
  if (!subscription) return child;
  // On Windows a parent `claude_config_dir` would survive next to the names set below.
  const drop = (name: string) => {
    if (windows) for (const key of Object.keys(child)) if (key.toUpperCase() === name) delete child[key];
  };
  if (env.USER !== undefined) {
    child.USER = env.USER;
  }
  Object.assign(child, SUBSCRIPTION_ENV);
  if (opts.configDir) {
    drop("CLAUDE_CONFIG_DIR");
    child.CLAUDE_CONFIG_DIR = opts.configDir;
  }
  return child;
}

/** Subscription mode: the developer stopped `claude` (Ctrl-C reaches the whole process group). */
export class InterruptedError extends Error {}

/** The refusal of D4: a key in the environment would bill the key instead of the subscription. */
export const SUBSCRIPTION_KEY_REFUSAL =
  "ANTHROPIC_API_KEY is set. The local review runs on your signed-in `claude`; unset the variable, or run the GitHub mode.";

/** The adapter's own settings, next to this file. */
export function findEngineSettings(dir: string) {
  const path = join(dir, SETTINGS_FILE);
  // Never run without it: the deny rules and the hardening flags come together.
  if (existsSync(path)) return path;
  throw new Error(`${SETTINGS_FILE} not found in ${dir}`);
}

/** The settings file of a call that may run commands, written into the call's scratch directory (removed with it). */
function writeExecSettings(dir: string, execTools: readonly string[]) {
  const path = join(dir, "claude-code.exec.settings.json");
  writeFileSync(path, JSON.stringify(execSettings(execTools), null, 2));
  return path;
}

/**
 * The `claude` arguments; the prompt itself goes through stdin, never as an argument, unless the
 * request says otherwise. `--restricted` drops the code-running tools and ignores the head's user,
 * project and local settings (so its `.claude/` hooks do not load); `--strict-mcp-config` skips
 * MCP servers; `--tools` names the only tools that exist. The `/proc` deny rules are not verified
 * under `--restricted`: it confines file tools to the working directories, which may already
 * exclude `/proc`, but nothing here proves it.
 */
export function buildClaudeArgs(opts: {
  addDirs: string[];
  budgetUsd: number;
  /** `--max-turns`, omitted when undefined. Print mode only; exits with `error_max_turns` when reached. */
  maxTurns?: number;
  model: string;
  /** Always passed: Claude Code's own default effort has changed between releases (`--effort` since 2.1.72). */
  effort: Effort;
  settings: string;
  tools: NeutralTool[];
  schema?: object;
  /** Static system instructions (`--system-prompt`), passed only for split requests. */
  systemPrompt?: string;
  prompt?: string;
  /** False in subscription mode: `--no-session-persistence` keeps the transcript out of the profile's `projects/`. */
  sessionPersistence?: boolean;
  stream?: boolean;
  /**
   * `wachiman local --exec` only: the bounded `Bash(<command>:*)` rules the call may run. Unset (every
   * other call), the arguments are what they always were: `Bash` is denied. Set, `Bash` exists and only
   * these rules are allowed; `/proc` stays denied.
   */
  execTools?: readonly string[];
}) {
  const tools = toolNames(opts.tools);
  const exec = opts.execTools !== undefined && opts.execTools.length > 0;
  return [
    "-p",
    "--model",
    opts.model,
    "--effort",
    opts.effort,
    "--max-budget-usd",
    String(opts.budgetUsd),
    ...(opts.maxTurns === undefined ? [] : ["--max-turns", String(opts.maxTurns)]),
    "--restricted",
    "--strict-mcp-config",
    "--tools",
    exec ? `${tools},Bash` : tools,
    "--settings",
    opts.settings,
    ...opts.addDirs.flatMap((d) => ["--add-dir", d]),
    "--allowedTools",
    exec ? [tools, ...opts.execTools!].join(",") : tools,
    "--disallowedTools",
    exec ? "Read(//proc/**),Grep(//proc/**),Glob(//proc/**)" : "Bash,Read(//proc/**),Grep(//proc/**),Glob(//proc/**)",
    ...(opts.sessionPersistence === false ? ["--no-session-persistence"] : []),
    ...(opts.systemPrompt === undefined ? [] : ["--system-prompt", opts.systemPrompt]),
    ...(opts.stream ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] : ["--output-format", "json"]),
    ...(opts.schema ? ["--json-schema", JSON.stringify(opts.schema)] : []),
    ...(opts.prompt === undefined ? [] : [opts.prompt]),
  ];
}

interface ClaudeResult {
  is_error: boolean;
  subtype: string;
  /** Claude Code 2.1.316 also sends this (`max_turns` for the turn cap). */
  terminal_reason?: string;
  num_turns: number;
  total_cost_usd: number;
  duration_ms: number;
  result?: string;
  structured_output?: unknown;
  /** Token counts of the whole call; `input_tokens` excludes the cache fields. */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/** The `usage` object of a `claude -p --output-format json` result; any missing field is 0. */
export function usageOf(raw: Pick<ClaudeResult, "usage">): TokenUsage {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    input: n(raw.usage?.input_tokens),
    output: n(raw.usage?.output_tokens),
    cacheRead: n(raw.usage?.cache_read_input_tokens),
    cacheWrite: n(raw.usage?.cache_creation_input_tokens),
  };
}

/**
 * How a `claude -p` result ended. The spend cap and the turn cap are separate subtypes
 * (`error_max_budget_usd`, `error_max_turns`); Claude Code 2.1.316 also reports
 * `terminal_reason: "max_turns"` for the second, which is accepted as a fallback.
 */
export function terminalReasonOf(raw: Pick<ClaudeResult, "subtype" | "is_error"> & { terminal_reason?: string }) {
  const subtype = raw.subtype ?? "";
  if (/budget/i.test(subtype)) return "budget";
  if (/max_turns/i.test(subtype) || raw.terminal_reason === "max_turns") return "turns";
  return subtype === "success" && !raw.is_error ? "success" : "error";
}

function userMessage(content: string) {
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

function knownCost(value: number) {
  return Number.isFinite(value) && value >= 0;
}

// See docs/providers/claude-code.md#when-the-turn-cap-stops-a-call.
function claudeStream(schema: object, budgetUsd: number, deadline: number, matchesSchema: (value: unknown, schema: object) => boolean) {
  const results: ClaudeResult[] = [];
  const readingTurns = new Set<string | symbol>();
  let pending = false;
  let accepted = false;
  let known = true;

  function onLine(line: string, cancel: (code: string) => void): string | null | undefined {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event?.type === "assistant" && pending) {
      const message = event.message;
      if (
        Array.isArray(message?.content) &&
        message.content.some((part: { type?: string; name?: string }) => part?.type === "tool_use" && part.name !== "StructuredOutput")
      ) {
        readingTurns.add(typeof message.id === "string" ? message.id : Symbol());
        if (readingTurns.size >= CLOSING_STEPS) cancel("ECLOSINGLIMIT");
      }
      return;
    }
    if (event?.type !== "result") return;
    const raw = event as ClaudeResult;
    const previous = results.at(-1);
    results.push(raw);
    pending = false;
    known &&= knownCost(raw.total_cost_usd) && raw.total_cost_usd >= (previous?.total_cost_usd ?? 0);
    const reason = terminalReasonOf(raw);
    let diagnostic: string | undefined;
    if (reason !== "turns") {
      if (!previous || (reason !== "success" && raw.subtype !== "error_max_structured_output_retries")) return null;
      if (reason === "success" && raw.structured_output !== undefined && matchesSchema(raw.structured_output, schema)) {
        accepted = true;
        return null;
      }
      diagnostic = "the answer did not match the required schema";
    }
    if (
      results.length > CLOSING_ATTEMPTS ||
      deadline - Date.now() <= CLOSING_MIN_MS ||
      !known ||
      budgetUsd - raw.total_cost_usd < CLOSING_MIN_USD
    )
      return null;
    readingTurns.clear();
    pending = true;
    return userMessage(closingMessage(diagnostic));
  }

  function result(elapsedMs: number) {
    const first = results[0];
    if (!first) return undefined;
    const raw = accepted ? results.at(-1)! : first;
    if (!pending && results.length === 1) return { raw };
    return {
      raw,
      totals: {
        costKnown: known && !pending,
        costUsd: known ? results.at(-1)!.total_cost_usd : 0,
        usage: results.reduce((usage, item) => addUsage(usage, usageOf(item)), NO_USAGE),
        turns: results.reduce((turns, item) => turns + (item.num_turns ?? 0), 0) + (pending ? readingTurns.size : 0),
        durationMs: pending ? elapsedMs : results.reduce((ms, item) => ms + (item.duration_ms ?? 0), 0),
      },
    };
  }

  return { onLine, result };
}

export class ClaudeCodeProvider implements ProviderAdapter {
  readonly name = "claude-code";
  private version: string | null = null;
  private readonly binary: string;
  private readonly settingsDir: string;

  constructor(
    private readonly opts: {
      model: string;
      requireApiKey: boolean;
      effort?: Effort;
      /** Wall-clock limit per call when the request names none. Default `DEFAULT_CALL_TIMEOUT_S`. */
      timeoutMs?: number;
      /** Default `api-key`. */
      auth?: ClaudeAuth;
      /** Subscription mode only: the isolated profile's directory, forced as `CLAUDE_CONFIG_DIR`. */
      configDir?: string;
      /**
       * The executable to run instead of `claude` from PATH: the stored path of an external
       * profile (docs/features/accounts.md), or a stub in a test.
       */
      binary?: string;
      /** For tests: another folder for the settings file. */
      settingsDir?: string;
    },
  ) {
    this.binary = opts.binary ?? BINARY;
    this.settingsDir = opts.settingsDir ?? import.meta.dir;
  }

  private get subscription() {
    return this.opts.auth === "subscription";
  }

  /** Changes the effort of every later call (`effort: auto`, src/adaptive-effort.ts). */
  setEffort(effort: Effort) {
    this.opts.effort = effort;
  }

  /** What pays for the calls (`api-key` unless the constructor said otherwise). */
  get auth(): ProviderAuth {
    return this.opts.auth ?? "api-key";
  }

  private childEnv() {
    return buildChildEnv(process.env, { auth: this.opts.auth, configDir: this.opts.configDir });
  }

  /** The executable every call runs: a bare `claude` is found on PATH, anything else is a path. */
  get binaryPath() {
    return this.binary;
  }

  preflight() {
    // First, before anything runs: with a key present, `claude -p` would bill the key.
    if (this.subscription && process.env.ANTHROPIC_API_KEY) throw new UsageError(SUBSCRIPTION_KEY_REFUSAL);
    findEngineSettings(this.settingsDir);
    const probe = spawnSync(this.binary, ["--version"], {
      encoding: "utf8",
      env: this.childEnv(),
    });
    if (probe.error || probe.status !== 0) {
      throw new Error(`The Claude Code binary "${this.binary}" did not run (--version): ${probe.error ?? probe.stderr}`);
    }
    this.version = probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
    if (this.opts.requireApiKey) {
      if (this.auth === "oauth-token" && !process.env[OAUTH_TOKEN_VAR]) throw new Error(`${OAUTH_TOKEN_VAR} is not set`);
      if (this.auth === "api-key" && !process.env.ANTHROPIC_API_KEY) {
        throw new Error(
          `Neither ANTHROPIC_API_KEY nor ${OAUTH_TOKEN_VAR} is set: pass a Console API key, or a token from \`claude setup-token\` to review on a Claude subscription.`,
        );
      }
    }
  }

  modelLabel() {
    return `${prettyModel(this.opts.model)} via Claude Code${this.version ? ` ${this.version}` : ""}`;
  }

  leaksSecret(texts: string[]) {
    // The token is checked too in the CI modes: it is a credential in the engine's environment.
    return leaksKey(texts, process.env.ANTHROPIC_API_KEY ?? "", this.auth === "oauth-token" ? (process.env[OAUTH_TOKEN_VAR] ?? "") : "");
  }

  async run(request: ProviderRequest): Promise<ProviderResult> {
    // The agent never gets a GitHub token, a base URL or a proxy: see CHILD_ENV_ALLOWLIST.
    // The session starts in an empty scratch directory, never in the head: Claude Code discovers
    // `CLAUDE.md` (and `.claude/`) from its working directory and its parents, and a pull request
    // must not supply instructions. The head is only an `--add-dir`, which does not load them.
    const workDir = mkdtempSync(join(tmpdir(), "wachiman-review-claude-"));
    const exec = request.execTools !== undefined && request.execTools.length > 0;
    // Only a call that may run commands (`local --exec`) differs: offline switches, a scratch TMPDIR and the 30 s Bash limit.
    const childEnv = exec ? execChildEnv(this.childEnv(), workDir) : this.childEnv();
    const split = isSplitPromptRequest(request);
    const prompt = split
      ? assembleSplitUserPrompt(request, request.cwd, request.addDirs, { shell: false })
      : locatePrompt(request.prompt, request.cwd, request.addDirs, { shell: false });
    const timeoutMs = request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_S * 1000;
    const started = Date.now();
    const stream =
      request.outputSchema && request.maxTurns !== undefined
        ? claudeStream(request.outputSchema, request.maxBudgetUsd, started + timeoutMs, (await import("./opencode")).matchesSchema)
        : undefined;
    const args = buildClaudeArgs({
      addDirs: [request.cwd, ...request.addDirs],
      budgetUsd: request.maxBudgetUsd,
      maxTurns: request.maxTurns,
      model: this.opts.model,
      effort: this.opts.effort ?? DEFAULT_EFFORT,
      settings: exec ? writeExecSettings(workDir, request.execTools!) : findEngineSettings(this.settingsDir),
      tools: request.allowedTools,
      ...(exec ? { execTools: request.execTools } : {}),
      schema: request.outputSchema,
      ...(split ? { systemPrompt: request.systemPrompt } : {}),
      prompt: stream || request.promptViaStdin ? undefined : prompt,
      sessionPersistence: !this.subscription,
      stream: !!stream,
    });
    let run: SpawnOutcome;
    try {
      run = await spawnCapture(this.binary, args, {
        cwd: workDir,
        input: stream ? userMessage(prompt) : request.promptViaStdin ? prompt : undefined,
        onStdoutLine: stream?.onLine,
        env: childEnv,
        maxBuffer: 64 * 1024 * 1024,
        timeoutMs,
        killSignal: "SIGKILL",
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
    const durationMs = Date.now() - started;
    const streamed = stream?.result(durationMs);
    if (!streamed && run.error?.code === "ETIMEDOUT") {
      // Nothing was printed, so the spend is unknown: say so, and let the engine count the cap.
      return {
        costUsd: 0,
        costKnown: false,
        model: this.opts.model,
        turns: 0,
        durationMs,
        terminalReason: "timeout",
        isError: true,
        raw: { timedOut: true, timeoutMs, stderr: run.stderr?.slice(-2000) },
      };
    }
    // Only locally: a Ctrl-C there means "stop the review", not "this batch failed, try the next".
    if (this.subscription && (run.signal === "SIGINT" || run.signal === "SIGTERM")) {
      throw new InterruptedError(`claude was stopped by ${run.signal}`);
    }
    if (!streamed && (run.error || !run.stdout)) {
      throw new Error(`claude did not run (status ${run.status}): ${run.error ?? run.stderr}`);
    }
    const raw = streamed?.raw ?? (JSON.parse(run.stdout) as ClaudeResult);
    // Known only when the CLI printed a real dollar figure; an error result without one is not a free call.
    const reported = raw.total_cost_usd;
    const costKnown = knownCost(reported);
    const terminalReason = terminalReasonOf(raw);
    const isError = Boolean(raw.is_error);
    // Claude Code writes the API's error message in `result`; stderr may hold more.
    const errorText = isError
      ? [typeof raw.result === "string" ? raw.result : "", run.stderr?.slice(-2000) ?? ""]
          .map((s) => s.trim())
          .filter(Boolean)
          .join("\n")
      : undefined;
    return {
      structuredOutput: raw.structured_output,
      text: raw.result,
      costUsd: costKnown ? reported : 0,
      costKnown,
      model: this.opts.model,
      usage: usageOf(raw),
      turns: raw.num_turns ?? 0,
      durationMs: raw.duration_ms ?? 0,
      terminalReason,
      isError,
      ...(errorText !== undefined ? { errorText } : {}),
      ...(isError && terminalReason === "error" ? { providerError: classifyProviderError(errorText ?? "") } : {}),
      raw,
      ...streamed?.totals,
    };
  }
}
