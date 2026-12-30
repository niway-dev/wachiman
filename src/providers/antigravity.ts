/**
 * The Antigravity CLI adapter (`agy`), for local reviews by a Gemini model such as Gemini 4 Neon.
 * Everything specific to that CLI lives here; its hardening, and what was verified about it, is
 * documented in docs/providers/antigravity.md.
 *
 * It is a local-only adapter: it runs on the developer's signed-in `agy` (`auth: "subscription"`)
 * and never passes a Gemini or Google API key. A direct Gemini Developer API provider for CI is a
 * separate, later adapter, which is why this one is named after the CLI and not after the model.
 *
 * The model reads through `agy`'s own file tools, so the adapter leans on isolation and on a deny
 * list instead of a tool list:
 *   - The session starts in an empty scratch directory, never in the pull request's head. `agy`
 *     discovers hooks, MCP servers, plugins and `AGENTS.md` from its working directory; started in
 *     the head, a planted `.agents/hooks.json` would run when the session opened.
 *   - A session-only `--settings` file denies the shell, writes, MCP servers and the network, and
 *     allows reading the head and the scratch folders only.
 *   - The child gets an environment built from an allowlist.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addUsage, NO_USAGE, type TokenUsage } from "../cost";
import { containsSecretValue } from "../secrets";
import { classifyProviderError } from "./errors";
import { parsePrice, type Price } from "./codex";
import { locatePrompt as locate } from "./locate";
import { resolveStructuredOutput } from "./opencode";
import { InterruptedError } from "./claude-code";
import { closingMessage, CLOSING_ATTEMPTS, CLOSING_MIN_MS, CLOSING_STEPS } from "./closing";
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

export const BINARY = "agy";
/** A Google API key (`AIza…`, 39 characters). */
const KEY_SHAPE = /AIza[0-9A-Za-z_-]{35}/;
/** The three neutral tools are all reads, and reading is all the settings file allows. */
const READ_TOOLS: readonly NeutralTool[] = ["read", "glob", "grep"];
/** How long `agy --version` may take in `preflight`. */
const VERSION_PROBE_TIMEOUT_MS = 10_000;
/** How long `agy models` may take in `preflight`: it asks the network which models the account has. */
const MODELS_PROBE_TIMEOUT_MS = 30_000;
/** `agy` stops itself this many seconds after the adapter's own kill would, so the kill is the one that decides. */
const PRINT_TIMEOUT_MARGIN_S = 5;

/**
 * USD per million tokens of the models this adapter has been set up for. Cached input is read at
 * `cachedInput`. A model not listed here needs `WACHIMAN_PRICE_PER_MTOK`: the engine's budgets are in
 * dollars, and `agy` reports tokens. These are API-equivalent figures: on a subscription nothing is billed.
 */
export const PRICES: Record<string, Price> = {
  "gemini-4-neon": { input: 3.0, cachedInput: 0.15, output: 15.0 },
  "gemini-4-carbon": { input: 4.0, cachedInput: 0.2, output: 20.0 },
  "gemini-4-hydrogen": { input: 1.5, cachedInput: 0.075, output: 7.5 },
  "gemini-3.5-flash-lite": { input: 0.3, cachedInput: 0.03, output: 2.5 },
  "gemini-3.1-flash-lite": { input: 0.25, cachedInput: 0.025, output: 1.5 },
};

/**
 * The Gemini 4 families whose `agy` slugs carry the effort (`gemini-4-neon-high`), and the efforts each
 * accepts. Anything else is passed to `agy` as the name it was given.
 */
export const EFFORT_FAMILIES: Readonly<Record<string, readonly Effort[]>> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
};

const SLUG_SUFFIX = /^(.+)-(low|medium|high|xhigh)$/;

/** The model without an effort suffix: `gemini-4-neon-high` is `gemini-4-neon`; other names are unchanged. */
export function baseModel(model: string): string {
  const match = SLUG_SUFFIX.exec(model);
  return match && Object.hasOwn(EFFORT_FAMILIES, match[1]) ? match[1] : model;
}

/** The highest effort `supported` has that is not above `effort`; the lowest when every one is above it. */
function clampEffort(effort: Effort, supported: readonly Effort[]): Effort {
  const rank = (e: Effort) => EFFORTS.indexOf(e);
  const allowed = supported.filter((e) => rank(e) <= rank(effort));
  return allowed.length > 0 ? allowed[allowed.length - 1] : supported[0];
}

/**
 * The `--model` and `--effort` of one call. A family name (`gemini-4-neon`) becomes the slug that carries
 * the effort (`gemini-4-neon-high`), with the effort clamped to what the family accepts (`max` is `xhigh`
 * on Neon, `high` on Carbon). A slug that already carries one, and any name `agy` may know that this
 * adapter does not, is passed untouched together with `--effort`.
 */
export function agyModelAndEffort(model: string, effort: Effort): { model: string; effort: Effort } {
  const suffixed = SLUG_SUFFIX.exec(model);
  if (suffixed && Object.hasOwn(EFFORT_FAMILIES, suffixed[1])) {
    return { model, effort: clampEffort(effort, EFFORT_FAMILIES[suffixed[1]]) };
  }
  if (Object.hasOwn(EFFORT_FAMILIES, model)) {
    const clamped = clampEffort(effort, EFFORT_FAMILIES[model]);
    return { model: `${model}-${clamped}`, effort: clamped };
  }
  return { model, effort };
}

/** "gemini-4-neon" becomes "Gemini 4 Neon"; a name of another shape is capitalised the same way. */
export function prettyModel(model: string): string {
  return baseModel(model)
    .split("-")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * What `agy` reports for one call. `input_tokens` is the uncached input (cache reads are not in it),
 * and `output_tokens` already includes `thinking_tokens`: `input_tokens + output_tokens === total_tokens`.
 */
export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export function tokenUsageOf(usage: AgyUsage | undefined): TokenUsage {
  return { input: usage?.input_tokens ?? 0, output: usage?.output_tokens ?? 0, cacheRead: usage?.cache_read_tokens ?? 0, cacheWrite: 0 };
}

export function costOf(usage: AgyUsage | undefined, price: Price): number {
  const split = tokenUsageOf(usage);
  return (split.input * price.input + split.cacheRead * price.cachedInput + split.output * price.output) / 1_000_000;
}

export function leaksKey(texts: string[], secrets: readonly string[] = []) {
  return containsSecretValue(texts, secrets) || texts.some((t) => KEY_SHAPE.test(t));
}

/** `LC_ALL`, `LC_CTYPE`, … along with the exact names below. */
const LOCALE_PREFIX = "LC_";
/**
 * `HOME` is the developer's own: `agy` keeps its sign-in there. The `XDG_*` names and
 * `DBUS_SESSION_BUS_ADDRESS` let `agy` reach its config and desktop keyring on Linux, and
 * `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` preserve its SSH file-based token lookup (never
 * `SSH_AUTH_SOCK`). Nothing that carries a credential, a proxy or a loader (`GEMINI_API_KEY`,
 * `GOOGLE_API_KEY`, `HTTPS_PROXY`, `NODE_OPTIONS`) is passed.
 */
const PASSED_THROUGH = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TERM",
  "LANG",
  "CI",
  "GITHUB_ACTIONS",
  "XDG_CONFIG_HOME",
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

export function buildChildEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform) {
  const child: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const key = platform === "win32" ? name.toUpperCase() : name;
    const passed =
      (PASSED_THROUGH as readonly string[]).includes(key) ||
      key.startsWith(LOCALE_PREFIX) ||
      (platform === "win32" && (WINDOWS_BASICS as readonly string[]).includes(key));
    if (passed) child[name] = value;
  }
  return child;
}

/**
 * The session-only settings (`--settings`, https://antigravity.google/schemas/v1/settings.json). The shell,
 * writes, MCP servers and the network are denied; reading the head and the scratch folders is allowed.
 * `webfetch` is refused before this is built, so the network entries are always denied.
 */
export function buildSettings(readDirs: readonly string[]) {
  return {
    agentMode: "",
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    artifactReviewPolicy: "always-proceed",
    sharedServer: "off",
    permissions: {
      deny: ["command(*)", "write_file(*)", "mcp(*)", "execute_url(*)", "read_url(*)", "unsandboxed(*)"],
      allow: readDirs.flatMap((dir) => [`read_file(${dir})`, `read_file(${dir}/**)`]),
    },
  };
}

const isRelaxedEnum = (choices: unknown): choices is unknown[] => Array.isArray(choices) && choices.includes("");

function restoreGeminiEnum(value: unknown, schema: Record<string, unknown>) {
  return isRelaxedEnum(schema.enum) && !schema.enum.includes(value) ? "" : value;
}

/** See docs/providers/antigravity.md#how-a-call-runs. */
export function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const obj = schema as Record<string, unknown>;
  const hasEmptyEnum = isRelaxedEnum(obj.enum);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (hasEmptyEnum && key === "description") continue;
    if (hasEmptyEnum && key === "enum") {
      const choices = (value as unknown[]).filter((v): v is string => typeof v === "string" && v !== "");
      if (out.type === undefined && obj.type === undefined) out.type = "string";
      const hint =
        choices.length > 0
          ? `Allowed values: ${choices.map((c) => JSON.stringify(c)).join(", ")}, or "" when not applicable.`
          : 'Use "" when not applicable.';
      const existing = typeof obj.description === "string" ? obj.description : "";
      out.description = existing ? `${existing} ${hint}` : hint;
      continue;
    }
    out[key] = geminiSchema(value);
  }
  return out;
}

/**
 * The `agy` arguments. The prompt goes through stdin as one stream-json message (`-p` is invalid with
 * `--input-format stream-json`, and a large diff would exceed argv). `--mode plan` is never used: it
 * prepends `/plan` to the prompt and breaks structured output.
 */
export function buildAgyArgs(opts: {
  model: string;
  effort: Effort;
  settingsFile: string;
  addDirs: readonly string[];
  schemaFile?: string;
  printTimeoutS?: number;
}) {
  const { model, effort } = agyModelAndEffort(opts.model, opts.effort);
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    model,
    "--effort",
    effort,
    "--sandbox",
    "--disable-slash-commands",
    "--settings",
    opts.settingsFile,
    ...opts.addDirs.flatMap((dir) => ["--add-dir", dir]),
    ...(opts.schemaFile ? ["--json-schema", opts.schemaFile] : []),
    ...(opts.printTimeoutS !== undefined ? ["--print-timeout", `${opts.printTimeoutS}s`] : []),
  ];
}

/** The one stdin message of a call: stream-json takes one NDJSON line per user turn. */
export const userMessage = (prompt: string) => `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;

/** See `locatePrompt` in locate.ts; the model has no shell here, so it reads by absolute path. */
export const locatePrompt = (prompt: string, repoDir: string, addDirs: string[]) => locate(prompt, repoDir, addDirs, { shell: false });

export const AGY_STATUSES = ["SUCCESS", "ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"] as const;

export interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
  structured_output?: unknown;
  usage?: AgyUsage;
}

function tokenCostUsd(usage: TokenUsage, price: Price): number {
  return (usage.input * price.input + usage.cacheRead * price.cachedInput + usage.output * price.output) / 1_000_000;
}

// See docs/providers/antigravity.md#reading-turns.
function agyStream(price?: Price) {
  let result: AgyResult | undefined;
  let id: string | undefined;
  const tools = new Set<unknown>();
  const responses = new Set<unknown>();
  const started = new Set<unknown>();
  const stepUsages = new Map<unknown, TokenUsage>();
  let reading = false;
  let turns = 0;
  let partial = "";

  function liveUsage(): TokenUsage {
    let total = NO_USAGE;
    for (const u of stepUsages.values()) total = addUsage(total, u);
    return total;
  }

  function line(text: string) {
    if (!text.trimStart().startsWith("{")) return;
    let event: {
      event?: string;
      result?: AgyResult;
      conversation_id?: unknown;
      init?: { conversation_id?: unknown };
      step_type?: string;
      state?: string;
      step_index?: unknown;
      usage?: AgyUsage;
      step_update?: Record<string, unknown>;
      step?: Record<string, unknown>;
    };
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (event.event === "result" && event.result && typeof event.result === "object") result = event.result;
    if (event.event === "init") {
      const value = event.init?.conversation_id ?? event.conversation_id;
      if (typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value)) id ??= value;
    }
    if (event.event !== "step_update") return;
    const step = { ...event, ...(event.step ?? {}), ...(event.step_update ?? {}) };
    const index = step.step_index ?? Symbol();
    if (step.usage && typeof step.usage === "object") {
      stepUsages.set(index, tokenUsageOf(step.usage as AgyUsage));
    }
    if (step.step_type === "tool") {
      if (step.state === "DONE") tools.add(index);
      if (started.has(index)) return;
      started.add(index);
      if (!reading) turns++;
      reading = true;
    } else if ((step.step_type === "agent_response" || step.step_type === "model") && step.state === "DONE" && !responses.has(index)) {
      responses.add(index);
      reading = false;
    }
  }

  function push(chunk: string) {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      line(partial + chunk.slice(start, end));
      partial = "";
      start = end + 1;
    }
    partial += chunk.slice(start);
  }

  return {
    push,
    capped: (limit: number) => !result && turns > limit,
    overBudget: (maxBudgetUsd: number) =>
      !result &&
      reading &&
      maxBudgetUsd > 0 &&
      price !== undefined &&
      stepUsages.size > 0 &&
      tokenCostUsd(liveUsage(), price) >= maxBudgetUsd,
    finish() {
      line(partial);
      const stepUsage = liveUsage();
      return {
        result,
        toolSteps: tools.size,
        id,
        stepUsage,
        hasStepUsage: stepUsages.size > 0,
        stepCostUsd: price ? tokenCostUsd(stepUsage, price) : 0,
      };
    },
  };
}

/** Folds the NDJSON stream into the terminal `result` event (absent when the stream was cut) and the tool steps seen. */
export function readEvents(stdout: string) {
  const stream = agyStream();
  stream.push(stdout);
  const { result, toolSteps } = stream.finish();
  return { result, toolSteps };
}

function resolveAnswer(result: AgyResult, schema: object) {
  const text = typeof result.response === "string" ? result.response : "";
  const sources = result.structured_output == null ? [text] : [{ value: result.structured_output }, text];
  return resolveStructuredOutput(sources, text, schema, { diagnostics: "safe", normalizeValue: restoreGeminiEnum });
}

export class AntigravityProvider implements ProviderAdapter {
  readonly name = "antigravity";
  /** Always the developer's own sign-in: no key is read from the environment (docs/providers/antigravity.md). */
  readonly auth: ProviderAuth = "subscription";
  private version: string | null = null;
  private readonly binary: string;
  private readonly price: Price | undefined;
  private effort: Effort;

  constructor(
    private readonly opts: {
      model: string;
      effort: Effort;
      /** `WACHIMAN_PRICE_PER_MTOK`, for a model not in `PRICES`. */
      priceOverride?: string;
      /** The most one call may run when the request names none. Default `DEFAULT_CALL_TIMEOUT_S`. */
      timeoutMs?: number;
      /** For tests: another executable. */
      binary?: string;
      warn?: (line: string) => void;
    },
  ) {
    this.binary = opts.binary ?? BINARY;
    this.price = opts.priceOverride ? parsePrice(opts.priceOverride) : PRICES[baseModel(opts.model)];
    this.effort = opts.effort;
  }

  /** Changes the effort of every later call: the adaptive effort of a local run is known only once the diff is read. */
  setEffort(effort: Effort) {
    this.effort = effort;
  }

  preflight() {
    if (!this.price) {
      throw new Error(
        `No price is known for model "${this.opts.model}". Set WACHIMAN_PRICE_PER_MTOK="input,cached_input,output" (USD per million tokens).`,
      );
    }
    const env = buildChildEnv(process.env);
    const scratch = mkdtempSync(join(tmpdir(), "wachiman-preflight-agy-"));
    try {
      const probe = spawnSync(this.binary, ["--version"], {
        encoding: "utf8",
        env,
        cwd: scratch,
        timeout: VERSION_PROBE_TIMEOUT_MS,
      });
      if (probe.error || probe.status !== 0) {
        throw new Error(`The Antigravity binary "${this.binary}" did not run (--version): ${probe.error ?? probe.stderr}`);
      }
      this.version = probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
      // docs/providers/antigravity.md: `agy models` is also the sign-in check.
      const models = spawnSync(this.binary, ["models"], {
        encoding: "utf8",
        env,
        cwd: scratch,
        timeout: MODELS_PROBE_TIMEOUT_MS,
      });
      if (models.error || models.status !== 0) {
        const why = `${models.error?.message ?? ""}${models.stdout ?? ""}${models.stderr ?? ""}`.trim().slice(-500);
        throw new Error(`agy is not signed in or cannot list its models${why ? `: ${why}` : ""}. Run \`agy\` and sign in first.`);
      }
      const { model } = agyModelAndEffort(this.opts.model, this.effort);
      if (!models.stdout.includes(model)) {
        (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
          `antigravity: \`agy models\` does not list "${model}"; the call will fail if agy does not know it.`,
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  modelLabel() {
    return `${prettyModel(this.opts.model)} via Antigravity${this.version ? ` ${this.version}` : ""}`;
  }

  leaksSecret(texts: string[]) {
    return leaksKey(texts, [process.env.GEMINI_API_KEY ?? "", process.env.GOOGLE_API_KEY ?? ""]);
  }

  private warnDropped(count?: number) {
    if (count)
      (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
        `antigravity: dropped ${count} item(s) that did not match the schema and kept the rest of the answer.`,
      );
  }

  async run(request: ProviderRequest): Promise<ProviderResult> {
    if (isSplitPromptRequest(request)) {
      throw new Error("The Antigravity adapter does not support split system/prefix requests.");
    }
    if (request.allowedTools.includes("webfetch")) {
      throw new Error("The Antigravity adapter has no web fetch; use the Claude Code provider for --allow-web-fetch.");
    }
    const unknown = request.allowedTools.filter((t) => !READ_TOOLS.includes(t));
    if (unknown.length > 0) throw new Error(`The Antigravity adapter only grants reads; asked for ${unknown.join(", ")}.`);
    const scratch = mkdtempSync(join(tmpdir(), "wachiman-review-agy-"));
    try {
      const workDir = join(scratch, "work");
      mkdirSync(workDir, { recursive: true });
      const settingsFile = join(scratch, "settings.json");
      writeFileSync(settingsFile, JSON.stringify(buildSettings([request.cwd, ...request.addDirs])));
      let schemaFile: string | undefined;
      if (request.outputSchema) {
        schemaFile = join(scratch, "schema.json");
        writeFileSync(schemaFile, JSON.stringify(geminiSchema(request.outputSchema)));
      }
      const timeoutMs = request.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_S * 1000;
      const started = Date.now();
      const deadline = started + timeoutMs;
      const args = buildAgyArgs({
        model: this.opts.model,
        effort: this.effort,
        settingsFile,
        addDirs: [request.cwd, ...request.addDirs],
        schemaFile,
        printTimeoutS: Math.ceil(timeoutMs / 1000) + PRINT_TIMEOUT_MARGIN_S,
      });
      const invoke = async (prompt: string, limit?: number, conversation?: string, budgetUsd?: number) => {
        const stream = agyStream(this.price);
        const run = await spawnCapture(this.binary, conversation ? [...args, "--conversation", conversation] : args, {
          cwd: workDir,
          input: userMessage(prompt),
          env: buildChildEnv(process.env),
          maxBuffer: 256 * 1024 * 1024,
          timeoutMs: Math.max(1, deadline - Date.now()),
          killSignal: "SIGKILL",
          onStdoutChunk(chunk, cancel) {
            stream.push(chunk);
            if (limit !== undefined && stream.capped(limit)) cancel("ETURNLIMIT");
            else if (budgetUsd !== undefined && stream.overBudget(budgetUsd)) cancel("EBUDGETLIMIT");
          },
        });
        return { run, ...stream.finish() };
      };
      const first = await invoke(
        locatePrompt(request.prompt, request.cwd, request.addDirs),
        request.maxTurns,
        undefined,
        request.maxBudgetUsd,
      );
      const { run, result, toolSteps, id } = first;
      if (run.signal === "SIGINT" || run.signal === "SIGTERM") throw new InterruptedError(`agy was stopped by ${run.signal}`);
      if (run.error?.code === "ETURNLIMIT" || run.error?.code === "EBUDGETLIMIT") {
        const terminalReason = run.error.code === "EBUDGETLIMIT" ? "budget" : "turns";
        const capped: ProviderResult = {
          costKnown: false,
          costUsd: first.hasStepUsage ? first.stepCostUsd : 0,
          model: this.opts.model,
          usage: first.hasStepUsage ? first.stepUsage : tokenUsageOf(undefined),
          turns: toolSteps,
          durationMs: Date.now() - started,
          terminalReason,
          isError: true,
          raw: { status: run.status, timedOut: false, result, stderr: run.stderr?.slice(-2000) },
        };
        if (!id || !request.outputSchema || deadline - Date.now() <= CLOSING_MIN_MS) return capped;
        const settings = buildSettings([]);
        settings.permissions.deny.push("read_file(*)");
        try {
          writeFileSync(settingsFile, JSON.stringify(settings));
        } catch {
          return capped;
        }
        let diagnostic: string | undefined;
        for (let attempt = 0; attempt < CLOSING_ATTEMPTS && deadline - Date.now() > CLOSING_MIN_MS; attempt++) {
          const close = await invoke(closingMessage(diagnostic), CLOSING_STEPS - 1, id);
          const { signal } = close.run;
          if (signal === "SIGINT" || signal === "SIGTERM") throw new InterruptedError(`agy was stopped by ${signal}`);
          capped.durationMs = Date.now() - started;
          capped.turns += close.toolSteps || (close.result?.num_turns ?? (close.result ? 1 : 0));
          if (
            Date.now() >= deadline ||
            close.run.error ||
            close.run.status !== 0 ||
            close.result?.status !== "SUCCESS" ||
            (close.id && close.id !== id) ||
            (close.result.conversation_id && close.result.conversation_id !== id)
          )
            break;
          // Verified live on agy 1.6.4: result.usage on --conversation resume is cumulative across the conversation.
          if (close.result.usage) {
            capped.usage = tokenUsageOf(close.result.usage);
            capped.costUsd = this.price ? costOf(close.result.usage, this.price) : capped.costUsd;
            capped.costKnown = this.price !== undefined;
          }
          const answer = resolveAnswer(close.result, request.outputSchema);
          if (answer.value !== undefined) {
            this.warnDropped(answer.dropped);
            return {
              ...capped,
              terminalReason: "success",
              isError: false,
              structuredOutput: answer.value,
              text: close.result.response,
              raw: { status: close.run.status, timedOut: false, result: close.result, stderr: close.run.stderr?.slice(-2000) },
            };
          }
          diagnostic = answer.diagnostic ?? "the answer did not match the required schema";
        }
        return capped;
      }
      const durationMs = Date.now() - started;
      const timedOut = run.error?.code === "ETIMEDOUT";
      if (!timedOut && (run.error || !run.stdout)) {
        throw new Error(`agy did not run (status ${run.status}): ${run.error ?? run.stderr}`);
      }
      const text = result?.response;
      const succeeded = !timedOut && run.status === 0 && result?.status === "SUCCESS";
      const resolved = succeeded && request.outputSchema ? resolveAnswer(result, request.outputSchema) : undefined;
      const structuredOutput = resolved?.value;
      this.warnDropped(resolved?.dropped);
      const isError = !succeeded || (request.outputSchema !== undefined && structuredOutput === undefined);
      let errorText: string | undefined;
      if (timedOut) errorText = `agy timed out after ${timeoutMs} ms`;
      else if (!succeeded) {
        const status = !result ? "agy ended without a result event" : result.status !== "SUCCESS" ? `status ${result.status}` : undefined;
        errorText =
          [result?.error, status, run.stderr?.trim()].filter(Boolean).join("\n").trim().slice(-2000) ||
          (run.signal ? `agy killed by ${run.signal}` : `agy exited with status ${run.status}`);
      } else if (isError) {
        errorText = `agy did not return the requested schema: ${resolved?.diagnostic ?? "invalid answer"}`;
      }
      const providerError = errorText && !timedOut ? (succeeded ? "other" : classifyProviderError(errorText)) : undefined;
      return {
        structuredOutput,
        text,
        costUsd: costOf(result?.usage, this.price ?? { input: 0, cachedInput: 0, output: 0 }),
        // A killed call, or a stream that never reached its result event, has no complete usage report.
        costKnown: !timedOut && result?.usage !== undefined,
        model: this.opts.model,
        usage: tokenUsageOf(result?.usage),
        turns: toolSteps > 0 ? toolSteps : (result?.num_turns ?? 1),
        durationMs,
        terminalReason: timedOut ? "timeout" : isError ? "error" : "success",
        isError,
        ...(errorText ? { errorText } : {}),
        ...(providerError ? { providerError } : {}),
        raw: { status: run.status, timedOut, result, stderr: run.stderr?.slice(-2000) },
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
