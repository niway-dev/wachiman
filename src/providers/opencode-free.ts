/**
 * Specialized local OpenCode Free adapter (`WACHIMAN_PROVIDER=opencode-free`), built for zero-login
 * `$0` free models on OpenCode (default `opencode/deepseek-v4.1-flash-free`).
 *
 * Compared to the OpenCode Go subscription adapter (`src/providers/opencode.ts`), this adapter:
 *   - Requires no sign-in (`opencode auth login` is never checked or needed).
 *   - Isolates `HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME`
 *     into fresh per-call scratch directories, eliminating SQLite lock contention on `opencode.db`
 *     under parallel calls and guaranteeing a user's paid OpenCode Go session is never touched.
 *   - Refuses non-free model slugs (`opencode-go/*` or paid `opencode/*`) so it cannot silently
 *     bill a paid plan.
 *   - Prices accepted free models at `$0` by default (still honoring `WACHIMAN_PRICE_PER_MTOK` if
 *     an API-equivalent dollar estimate is desired), clamps `#variant` effort suffixes for known
 *     free models, retries preflight `ETIMEDOUT` once, and classifies `maxTurns` exhaustion as
 *     `terminalReason: "turns"` instead of a schema error.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InterruptedError } from "./claude-code";
import { parsePrice, type Price } from "./codex";
import { classifyProviderError } from "./errors";
import {
  AGENT_NAME,
  BINARY,
  buildChildEnv,
  buildOpencodeConfig,
  closeCall,
  costOf,
  expandReadDirs,
  findEscapingSymlinks,
  leaksKey,
  locatePrompt,
  readEvents,
  resolveStructuredOutput,
  schemaPrompt,
} from "./opencode";
import { spawnCapture } from "./spawn";
import {
  EFFORTS,
  isSplitPromptRequest,
  type Effort,
  type NeutralTool,
  type ProviderAdapter,
  type ProviderAuth,
  type ProviderRequest,
  type ProviderResult,
} from "./types";

/** Bare model names on `opencode-free` belong to the OpenCode free catalog (`opencode/`). */
export const DEFAULT_OPENCODE_FREE_PREFIX = "opencode/";
export const DEFAULT_OPENCODE_FREE_MODEL = "opencode/deepseek-v4.1-flash-free";
/** Free DeepSeek Flash runs slower (~84 tok/s) and emits 3-4x reasoning tokens; 30 min avoids cutting Heavy PRs. */
export const OPENCODE_FREE_DEFAULT_TIMEOUT_S = 1800;

const READ_TOOLS: readonly NeutralTool[] = ["read", "glob", "grep"];
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const MODELS_PROBE_TIMEOUT_MS = 30_000;

export const FREE_PRICE: Price = { input: 0, cachedInput: 0, output: 0 };

/** Known `#variant` reasoning efforts accepted by OpenCode free models (verified against opencode v2.6.6). */
export const FREE_MODEL_VARIANTS: Readonly<Record<string, readonly Effort[]>> = {
  "opencode/deepseek-v4.1-flash-free": ["low", "high", "max"],
};

/** Bare names qualify with `opencode/`; an explicit `<provider>/<model>` is kept as written. */
export function normalizeFreeModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.includes("/") ? trimmed : `${DEFAULT_OPENCODE_FREE_PREFIX}${trimmed}`;
}

/** Normalized free model slug without any `#variant` suffix. */
export function freeBaseModel(model: string): string {
  return normalizeFreeModel(model).split("#", 1)[0];
}

/** True only for slugs in OpenCode's zero-cost free catalog (`opencode/*-free`). */
export function isFreeModelSlug(model: string): boolean {
  const base = freeBaseModel(model).toLowerCase();
  return base.startsWith(DEFAULT_OPENCODE_FREE_PREFIX) && base.endsWith("-free") && base.length > DEFAULT_OPENCODE_FREE_PREFIX.length + 5;
}

function clampEffort(effort: Effort, supported: readonly Effort[]): Effort {
  const rank = (e: Effort) => EFFORTS.indexOf(e);
  const allowed = supported.filter((e) => rank(e) <= rank(effort));
  return allowed.length > 0 ? allowed[allowed.length - 1] : supported[0];
}

/** `-m` argument for one free call: clamps known models to a supported `#variant`, leaves others bare. */
export function opencodeFreeModelArg(model: string, effort: Effort): string {
  const normalized = normalizeFreeModel(model);
  if (normalized.includes("#")) return normalized;
  if (Object.hasOwn(FREE_MODEL_VARIANTS, normalized)) {
    return `${normalized}#${clampEffort(effort, FREE_MODEL_VARIANTS[normalized])}`;
  }
  return normalized;
}

/** `"opencode/deepseek-v4.1-flash-free"` -> `"Deepseek V4.1 Flash Free"`. */
export function prettyFreeModel(model: string): string {
  return freeBaseModel(model)
    .replace(/^[^/]+\//, "")
    .split("-")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Isolated child environment for a free call. Unlike the OpenCode Go adapter, this replaces
 * `HOME` and all `XDG_*` state/data/cache/config paths with per-call scratch directories so
 * `opencode` runs zero-login, never contends on a shared `opencode.db`, and cannot touch any
 * signed-in paid account.
 */
export function buildFreeChildEnv(
  env: Record<string, string | undefined>,
  opts: {
    home: string;
    xdgConfigHome: string;
    xdgDataHome: string;
    xdgStateHome: string;
    xdgCacheHome: string;
    configContent?: string;
  },
  platform: NodeJS.Platform = process.platform,
) {
  const child = buildChildEnv(env, { xdgConfigHome: opts.xdgConfigHome, configContent: opts.configContent }, platform);
  child.HOME = opts.home;
  child.XDG_DATA_HOME = opts.xdgDataHome;
  child.XDG_STATE_HOME = opts.xdgStateHome;
  child.XDG_CACHE_HOME = opts.xdgCacheHome;
  if (platform === "win32") {
    child.USERPROFILE = opts.home;
    child.APPDATA = opts.xdgConfigHome;
    child.LOCALAPPDATA = opts.xdgDataHome;
  }
  return child;
}

export function buildOpencodeFreeArgs(opts: { model: string; effort: Effort; session?: string }) {
  return [
    "run",
    "--standalone",
    "--archived",
    "--format",
    "json",
    "--agent",
    AGENT_NAME,
    "-m",
    opencodeFreeModelArg(opts.model, opts.effort),
    ...(opts.session ? ["--session", opts.session] : []),
  ];
}

function makeScratchPaths(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workDir = join(root, "work");
  const home = join(root, "home");
  const xdgConfigHome = join(root, "xdg-config");
  const xdgDataHome = join(root, "xdg-data");
  const xdgStateHome = join(root, "xdg-state");
  const xdgCacheHome = join(root, "xdg-cache");
  for (const dir of [workDir, home, xdgConfigHome, xdgDataHome, xdgStateHome, xdgCacheHome]) {
    mkdirSync(dir, { recursive: true });
  }
  return { root, workDir, home, xdgConfigHome, xdgDataHome, xdgStateHome, xdgCacheHome };
}

export class OpencodeFreeProvider implements ProviderAdapter {
  readonly name = "opencode-free";
  /** Local-only non-API-key mode; requires no login and uses isolated per-call scratch state. */
  readonly auth: ProviderAuth = "subscription";
  private version: string | null = null;
  private readonly binary: string;
  private readonly price: Price;
  private effort: Effort;

  constructor(
    private readonly opts: {
      model: string;
      effort: Effort;
      /** Optional `WACHIMAN_PRICE_PER_MTOK` if the caller wants API-equivalent dollar estimates. */
      priceOverride?: string;
      /** Per-call wall timeout when the request names none. Default `OPENCODE_FREE_DEFAULT_TIMEOUT_S`. */
      timeoutMs?: number;
      /** For tests: another executable. */
      binary?: string;
      warn?: (line: string) => void;
      /** For tests: the time that must be left to send a closing message. Default `CLOSING_MIN_MS`. */
      closingMinMs?: number;
    },
  ) {
    this.binary = opts.binary ?? BINARY;
    this.price = opts.priceOverride ? parsePrice(opts.priceOverride) : FREE_PRICE;
    this.effort = opts.effort;
  }

  /** Changes the effort of every later call once `effort: auto` resolves against the diff. */
  setEffort(effort: Effort) {
    this.effort = effort;
  }

  preflight() {
    if (!isFreeModelSlug(this.opts.model)) {
      throw new Error(
        `WACHIMAN_PROVIDER=opencode-free accepts only OpenCode free models (opencode/*-free, e.g. ${DEFAULT_OPENCODE_FREE_MODEL}), got "${this.opts.model}". Use WACHIMAN_PROVIDER=opencode for OpenCode Go models.`,
      );
    }
    const paths = makeScratchPaths("wachiman-preflight-opencode-free-");
    try {
      const env = buildFreeChildEnv(process.env, paths);
      const probe = spawnSync(this.binary, ["--version"], {
        encoding: "utf8",
        env,
        cwd: paths.workDir,
        timeout: VERSION_PROBE_TIMEOUT_MS,
      });
      if (probe.error || probe.status !== 0) {
        throw new Error(`The OpenCode binary "${this.binary}" did not run (--version): ${probe.error ?? probe.stderr}`);
      }
      this.version = probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;

      // Retry once on transient ETIMEDOUT when booting the standalone server under busy disk I/O.
      let models = spawnSync(this.binary, ["models", "--standalone"], {
        encoding: "utf8",
        env,
        cwd: paths.workDir,
        timeout: MODELS_PROBE_TIMEOUT_MS,
      });
      if ((models.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        models = spawnSync(this.binary, ["models", "--standalone"], {
          encoding: "utf8",
          env,
          cwd: paths.workDir,
          timeout: MODELS_PROBE_TIMEOUT_MS,
        });
      }
      if (models.error || models.status !== 0) {
        const why = `${models.error?.message ?? ""}${models.stdout ?? ""}${models.stderr ?? ""}`.trim().slice(-500);
        throw new Error(`opencode could not list free models${why ? `: ${why}` : ""}.`);
      }
      const lines = (models.stdout ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const freeModels = lines.filter((line) => isFreeModelSlug(line));
      if (freeModels.length === 0) {
        throw new Error("opencode listed no free models (opencode/*-free); check network connectivity or OpenCode's current free catalog.");
      }
      const target = freeBaseModel(this.opts.model);
      if (!new Set(lines).has(target)) {
        (this.opts.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
          `opencode-free: \`opencode models --standalone\` does not list "${target}"; the call will fail if opencode does not know it.`,
        );
      }
    } finally {
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  modelLabel() {
    return `${prettyFreeModel(this.opts.model)} via OpenCode Free${this.version ? ` ${this.version}` : ""}`;
  }

  leaksSecret(texts: string[]) {
    return leaksKey(texts, [process.env.OPENCODE_API_KEY ?? ""]);
  }

  async run(request: ProviderRequest): Promise<ProviderResult> {
    if (isSplitPromptRequest(request)) {
      throw new Error("The OpenCode Free adapter does not support split system/prefix requests.");
    }
    if (request.allowedTools.includes("webfetch")) {
      throw new Error("The OpenCode Free adapter has no web fetch; use the Claude Code provider for --allow-web-fetch.");
    }
    const unknown = request.allowedTools.filter((t) => !READ_TOOLS.includes(t));
    if (unknown.length > 0) throw new Error(`The OpenCode Free adapter only grants reads; asked for ${unknown.join(", ")}.`);
    const readDirs = [request.cwd, ...request.addDirs];
    const escaping = findEscapingSymlinks(readDirs);
    if (escaping.length > 0) {
      const preview = escaping.length > 3 ? `${escaping.slice(0, 3).join(", ")} (+${escaping.length - 3} more)` : escaping.join(", ");
      throw new Error(
        `Refusing to run opencode: readable directory contains symlink(s) pointing outside the allowed roots (${preview}). OpenCode authorizes lexical paths before following symlinks.`,
      );
    }
    const paths = makeScratchPaths("wachiman-review-opencode-free-");
    try {
      const configContent = JSON.stringify(
        buildOpencodeConfig({
          readDirs: expandReadDirs(readDirs),
          maxTurns: request.maxTurns,
          systemPrompt: request.outputSchema ? "Respond with only a single valid JSON object matching the requested schema." : undefined,
        }),
      );
      const timeoutMs = request.timeoutMs ?? this.opts.timeoutMs ?? OPENCODE_FREE_DEFAULT_TIMEOUT_S * 1000;
      const started = Date.now();
      let run = await spawnCapture(this.binary, buildOpencodeFreeArgs({ model: this.opts.model, effort: this.effort }), {
        cwd: paths.workDir,
        input: schemaPrompt(locatePrompt(request.prompt, request.cwd, request.addDirs), request.outputSchema),
        env: buildFreeChildEnv(process.env, { ...paths, configContent }),
        maxBuffer: 256 * 1024 * 1024,
        timeoutMs,
        killSignal: "SIGKILL",
      });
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
      const first = readEvents(run.stdout ?? "");
      const reachedCap = request.maxTurns !== undefined && first.stepFinishes >= request.maxTurns;
      const remaining = () => Math.max(1, timeoutMs - (Date.now() - started));
      const closeConfig = JSON.stringify(
        buildOpencodeConfig({
          readDirs: expandReadDirs(readDirs),
          maxTurns: 2,
          systemPrompt: "Respond with only a single valid JSON object matching the requested schema.",
        }),
      );
      // The same closing message as the OpenCode Go adapter: docs/providers/opencode.md, "How a call runs".
      const closedBy = await closeCall({
        events: first,
        schema: timedOut ? undefined : request.outputSchema,
        maxTurns: request.maxTurns,
        remaining,
        minMs: this.opts.closingMinMs,
        spawn: (session, input) =>
          spawnCapture(this.binary, buildOpencodeFreeArgs({ model: this.opts.model, effort: this.effort, session }), {
            cwd: paths.workDir,
            input,
            env: buildFreeChildEnv(process.env, { ...paths, configContent: closeConfig }),
            maxBuffer: 256 * 1024 * 1024,
            timeoutMs: remaining(),
            killSignal: "SIGKILL",
          }),
      });
      const events = closedBy.events;
      if (closedBy.run) run = closedBy.run;
      timedOut ||= closedBy.timedOut;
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
          `opencode-free: ${resolved.dropped} item(s) of the answer did not match the schema and were dropped; the rest was kept.`,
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
      const turnLimitText = hitMaxTurns
        ? request.outputSchema
          ? `opencode-free reached the ${request.maxTurns}-turn limit before returning valid JSON matching the requested schema${schemaDiagnostic ? ` (${schemaDiagnostic})` : ""}`
          : `opencode-free reached the ${request.maxTurns}-turn limit before finishing its answer`
        : undefined;
      const schemaErrorText =
        errorSource && schemaFailure
          ? `opencode did not return valid JSON matching the requested schema${schemaDiagnostic ? ` (${schemaDiagnostic})` : ""}`
          : undefined;
      const errorText =
        [cliErrorText, turnLimitText, schemaErrorText]
          .filter((s): s is string => Boolean(s))
          .join("\n")
          .slice(-2000) || undefined;
      // Classify only CLI-side errors; never run classifyProviderError over model output quoted in schemaDiagnostic.
      const providerError = !hitMaxTurns && errorText ? (schemaFailure ? "other" : classifyProviderError(cliErrorText ?? "")) : undefined;
      return {
        structuredOutput,
        text: events.text,
        costUsd: costOf(events.hasUsage ? events.usage : undefined, this.price),
        costKnown: !timedOut && events.hasUsage,
        model: freeBaseModel(this.opts.model),
        usage: events.usage,
        turns: events.stepFinishes > 0 ? events.stepFinishes : Math.max(1, events.toolUses),
        durationMs,
        terminalReason,
        isError,
        ...(errorText ? { errorText } : {}),
        ...(providerError ? { providerError } : {}),
        raw: { status: run.status, timedOut, events, stderr: run.stderr?.slice(-2000), schemaFailure },
      };
    } finally {
      rmSync(paths.root, { recursive: true, force: true });
    }
  }
}
