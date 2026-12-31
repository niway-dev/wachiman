/** The `WACHIMAN_*` settings, read once, with the old `CLAUDE_REVIEW_*` names as a fallback. */
import { DEFAULT_MODELS } from "./providers";
import { DEFAULT_MODE, REVIEW_MODES, parseMode, type ReviewMode } from "./lenses";
import { EXP_PROMPT_VERSIONS, type ExpPromptVersion } from "./prompt-v2";
import { DEFAULT_CALL_TIMEOUT_S, DEFAULT_EFFORT, DEFAULT_MAX_TURNS, EFFORTS, type Effort } from "./providers/types";

export class UsageError extends Error {}

/**
 * Why a run started. `comment` is the operator's command; every other value (`opened`,
 * `ready_for_review`, `synchronize`, `thread`, …) is an automatic run and counts against
 * `autoBudgetUsd` (ADR 0012).
 */
export type Trigger = string;

/** Whether a run started by `trigger` spends from the pull request's automatic ceiling. */
export const isAutomatic = (trigger: Trigger | undefined) => trigger !== undefined && trigger !== "comment";

/** Where a setting's value came from: the environment (a workflow input or `WACHIMAN_*`), the repository's `.wachiman.yml`, or the built-in default. */
export type SettingSource = "env" | "file" | "default";

/** Where the review mode came from: a setting source, or the command on one pull request. */
export type ModeSource = SettingSource | "command";

export type LimitMode = "fail" | "notice";
export type LedgerUnavailableMode = "run" | "stop";

export interface EngineConfig {
  /** Total per review invocation, USD. */
  budgetUsd: number;
  /**
   * `WACHIMAN_AUTO_BUDGET_USD`: the most all automatic runs on one pull request may spend
   * together (the first review, push reviews, thread runs), summed from the engine's own signed
   * footers. The operator's `comment` is not limited by it.
   */
  autoBudgetUsd: number;
  /**
   * `WACHIMAN_SIZE_GATE_USD`: deprecated (ADR 0062). The gate is the room the run may spend
   * (`batchRoom` in engine.ts), so this value gates nothing. It is still read and validated so a
   * caller that sets it does not fail; one deprecation line is logged when it is set, none when it
   * is not. Removed in the next major version.
   */
  sizeGateUsd?: number;
  /**
   * `WACHIMAN_APPROVE_MAX_USD`: the most an operator's `/wachiman review --budget N --head SHA`
   * may approve for one run (default 20). Above it the command is refused and the skip comment
   * offers no command.
   */
  approveMaxUsd: number;
  /**
   * `WACHIMAN_LEDGER_URL`: the spend ledger service, trimmed, without a trailing slash. Unset
   * means no ledger call of any kind. It is also the OIDC audience, as configured.
   */
  ledgerUrl?: string;
  /** `WACHIMAN_DAILY_BUDGET_USD`: a stricter daily number for this repository; it never raises the account's limit. */
  dailyBudgetUsd?: number;
  /** `WACHIMAN_WEEKLY_BUDGET_USD`: the same, per week. */
  weeklyBudgetUsd?: number;
  /** `WACHIMAN_LIMIT_MODE`: when a limit refuses a run, `fail` exits 3 (red job); `notice` posts the comment and passes. */
  limitMode: LimitMode;
  /** `WACHIMAN_LIMIT_BYPASS`: `1` or `true` skips the ledger for this run. */
  limitBypass: boolean;
  /** `WACHIMAN_LEDGER_UNAVAILABLE`: with an unreachable ledger, `run` reviews anyway (and says so); `stop` exits 3 before any model call. */
  ledgerUnavailable: LedgerUnavailableMode;
  /** `WACHIMAN_THREADS_BUDGET_USD`: the one provider call of a thread-only run. */
  threadsBudgetUsd: number;
  /**
   * `WACHIMAN_TRIGGER`: why this run started (see `Trigger`). Unset means a person ran the
   * CLI by hand: not automatic, so the ceiling does not apply. `comment` mode ignores it.
   */
  trigger?: Trigger;
  batchBudgetUsd: number;
  answerBudgetUsd: number;
  batchLines: number;
  batchChars: number;
  dryRun: boolean;
  /**
   * `WACHIMAN_FULL_REVIEW`: a dry run reviews the whole pull request, as if it had never been
   * reviewed, without reading the previous-review marker. Only together with `dryRun`.
   */
  fullReview: boolean;
  /** Why: docs/adr/0011-review-every-push-incrementally.md, amendment 2026-12-02. */
  expectedHead?: string;
  /**
   * `WACHIMAN_MODEL`, else `model` of the repository's `.wachiman.yml` (`applyRepoSettings`), else the
   * provider's default (`DEFAULT_MODELS`).
   */
  model: string;
  /** Where `model` came from. `loadConfig` sets `env` or `default`; `applyRepoSettings` may change `default` to `file`. */
  modelSource?: SettingSource;
  provider: string;
  /** `WACHIMAN_PRICE_PER_MTOK`: "input,cached_input,output" USD per million tokens, for a Codex model without a built-in price. */
  pricePerMTok?: string;
  /**
   * `WACHIMAN_EFFORT`: the reasoning effort, always explicit so a CLI default change cannot
   * alter reviews. Passed as `--effort` (Claude Code) or `model_reasoning_effort` (Codex).
   */
  effort: Effort;
  /** Where `effort` came from, as for `modelSource`. */
  effortSource?: SettingSource;
  /**
   * `WACHIMAN_MODE`, else `mode` of the repository's `.wachiman.yml` (`applyRepoSettings`), else
   * `patrol`. A command on one pull request (`/wachiman detective`) replaces it for that run.
   */
  mode: ReviewMode;
  /** Where `mode` came from, as for `modelSource`; `command` is set by the review that honours the command. */
  modeSource?: ModeSource;
  /**
   * `wachiman local --exec`: the `repro` K9 unit may run a bounded list of test commands (docs/exec.md).
   * Set only by `runLocal` after the consent check; `loadConfig` never sets it and no environment
   * variable or `.wachiman.yml` key can, so no CI path reaches it (ADR 0064, SECURITY.md).
   */
  exec?: true;
  /**
   * `WACHIMAN_MAX_TURNS`: the most agent turns one provider call may take. Passed as
   * `--max-turns` (Claude Code); Codex has no equivalent and ignores it.
   */
  maxTurns: number;
  /**
   * `WACHIMAN_CALL_TIMEOUT_S`: wall-clock limit on one provider call, in seconds. The call is
   * killed when it passes and ends as `timeout`.
   */
  callTimeoutS: number;
  /**
   * `WACHIMAN_ON_PROVIDER_UNAVAILABLE`: what a run does when the provider rejects every call
   * because the reviewer's own account cannot pay or authenticate (or stays rate-limited). `warn`
   * posts a notice and finishes green; `fail` posts it and fails the job.
   */
  onProviderUnavailable: "warn" | "fail";
  mention: string;
  /** Login allowed to command the tool. `comment` refuses to run when it is empty or a placeholder. */
  operator: string;
  /**
   * `WACHIMAN_ASKERS`: who may ask a question (ADR 0032 decision 5). `operator` (default): only
   * the operator. `write`: also a collaborator whose permission on the repository is admin,
   * maintain or write, checked by the engine on each question. Reviews stay operator-only.
   */
  askers: "operator" | "write";
  /**
   * `WACHIMAN_ASK_CEILING_USD`: the most the questions of everyone but the operator may spend
   * on one pull request, summed from the engine's own footers. The operator's questions are not limited.
   */
  askCeilingUsd: number;
  /** Extra exclude globs on top of the built-in ones. */
  exclude: string[];
  /**
   * `WACHIMAN_VERIFY`: after the batches, one more call tries to refute every finding above
   * `info` before it is posted (ADR 0027). Off by default; enabled only by `1` or `true`.
   */
  verify: boolean;
  /** `WACHIMAN_VERIFY_BUDGET_USD`: the verifier's reserve, taken out of `budgetUsd` (at most half of it). */
  verifyBudgetUsd: number;
  /**
   * `WACHIMAN_VERIFIER_MODEL`, else `verifier_model` of the repository's `.wachiman.yml` (`applyRepoSettings`), else
   * `DEFAULT_VERIFIER_MODEL`: the verifier's model; it always runs at effort `high`.
   */
  verifierModel: string;
  /** Where `verifierModel` came from, as for `modelSource`. */
  verifierModelSource?: SettingSource;
  /**
   * `WACHIMAN_VERIFY_MIN_SEVERITY`: the lowest severity the verifier is asked about. `consider` (the default) verifies every
   * finding above `info`; `fix` leaves the nits unverified, and `blocker` verifies only blockers. A finding below it is
   * posted as the reviewer wrote it, `unverified`.
   */
  verifyMinSeverity: VerifyMinSeverity;
  /**
   * `WACHIMAN_CONFIDENCE`: PR Confidence (ADR 0033). A full review of a pull request lists the
   * claims in its title and body with one more small call, grades the change against them and
   * writes the grade into the description. Off by default; enabled only by `1` or `true`. Read by
   * the pull request review only: `wachiman local` never grades.
   */
  confidence: boolean;
  /**
   * `WACHIMAN_PRIORITY_TRIAL`: the A/B of the finding priority (ADR 0059 decision 10). Each pull
   * request review gets the old Important/Nit word or the priority row, by a hash of the repository
   * and the pull request number, and the result records `arm`. On only with the exact value `1`;
   * off, every review shows the priority and records no arm. Local reviews never join the trial.
   */
  priorityTrial: boolean;
  /**
   * `WACHIMAN_MEMORY_PROPOSALS`: a thread reply may propose an entry for repository memory from the
   * operator's instruction (layer 5); the operator approves it with `/wachiman remember <id>`. Off by
   * default; enabled only by `1` or `true`. Read by the thread-only run.
   */
  memoryProposals: boolean;
  /**
   * `WACHIMAN_RANKER` (`off` or `jev`): whether the optional finding ranker runs (ADR 0071, 0072). Empty or unset
   * is the default, which lets `.wachiman.yml` at the base commit decide in CI (`applyRepoSettings`); a local
   * review ignores the file. Only an explicit `off` or `jev` is an environment value.
   */
  ranker: RankerSetting;
  /** Where `ranker` came from, as for `modelSource`. */
  rankerSource: SettingSource;
  /** `WACHIMAN_RANKER_URL`: the ranker's endpoint, from the environment only, trimmed. The client enforces the URL rule. */
  rankerUrl?: string;
  /**
   * `WACHIMAN_CONTEXT_LSP` (`auto`, `on` or `off`): whether the context graph asks a language server that is
   * already on the PATH (ADR 0074 decision 3). `auto` is the default: a server starts only in the local review, on
   * the developer's own checkout, and never in CI. `on` starts one anywhere. It only matters when the graph is on.
   * Anything else is a usage error.
   */
  contextLsp: ContextLspSetting;
  /**
   * `WACHIMAN_CONTEXT_GRAPH` (`1`, `true`, `0`, `false`; unset means on): build the context graph once per review and
   * put it before every per-part block of the prompt (ADR 0074, amended 2026-12-06). Precedence: `local --context-graph` /
   * `--no-context-graph`, then the variable, then `context_graph` in `.wachiman.yml` (`applyRepoSettings`), then on.
   */
  contextGraph: boolean;
  /** Where `contextGraph` came from, as for `modelSource`; `local --context-graph` and `--no-context-graph` set `env`. */
  contextGraphSource: SettingSource;
  /** `WACHIMAN_CONTEXT_GRAPH_BYTES`: the byte budget of the rendered graph block. A positive integer, default 24576. */
  contextGraphBytes: number;
  /**
   * `WACHIMAN_K9_COVERAGE` (`1`, `true`, `0`, `false`; unset means off): every K9 call must return `checked_sites`, one row per
   * changed function, and its prompt asks for them. Off, the K9 calls are the calls they were before the switch. Read by the
   * pull request review and the local review alike; the rows are never posted.
   */
  k9Coverage: boolean;
  /**
   * `WACHIMAN_READ_DEPS` (`1`, `true`, `0`, `false`; unset means on): `wachiman local` only. The installed external
   * packages the diff imports are resolved on disk and their paths are given to the model, read-only (ADR 0064).
   * `0` or `false` turns it off. Outside `wachiman local` it has no effect; the CLI says so only when it is set on.
   */
  readDeps: boolean;
  /**
   * `WACHIMAN_DUMP_PROMPTS`: a directory. When set, every prompt sent to a provider is also written there, so a
   * reader can tell which block produced a catch. Unset means nothing is written.
   */
  dumpPrompts?: string;
  /**
   * `WACHIMAN_EXP_STATIC_SYSTEM_PROMPT` (`1`, `true`, `0`, `false`; unset means off): experimental
   * static `--system-prompt` and shared per-batch user prefix for `wachiman local` on Claude Code.
   * Operator environment only; never read from `.wachiman.yml`.
   */
  expStaticSystemPrompt: boolean;
  /**
   * `WACHIMAN_EXP_PROMPT` (`v2`; unset or empty means the released prompt): experimental lean adversarial
   * Patrol prompt (Arm D). Operator environment only; never read from `.wachiman.yml`. Any other value is a usage error.
   */
  expPrompt?: ExpPromptVersion;
}

export const DEFAULT_CONTEXT_GRAPH_BYTES = 24 * 1024;

export const CONTEXT_LSP_SETTINGS = ["auto", "on", "off"] as const;
export type ContextLspSetting = (typeof CONTEXT_LSP_SETTINGS)[number];

export const RANKER_SETTINGS = ["off", "jev"] as const;
export type RankerSetting = (typeof RANKER_SETTINGS)[number];
export const parseRanker = (value: string): RankerSetting | undefined => {
  const v = value.trim().toLowerCase();
  return (RANKER_SETTINGS as readonly string[]).includes(v) ? (v as RankerSetting) : undefined;
};

/** The severities `WACHIMAN_VERIFY_MIN_SEVERITY` takes, lowest first; `info` is never verified. */
export const VERIFY_MIN_SEVERITIES = ["consider", "fix", "blocker"] as const;
export type VerifyMinSeverity = (typeof VERIFY_MIN_SEVERITIES)[number];
/** What `WACHIMAN_VERIFY_MIN_SEVERITY` means when unset: everything above `info` is verified, as before the setting existed. */
export const DEFAULT_VERIFY_MIN_SEVERITY: VerifyMinSeverity = "consider";

/** The verifier's model when `WACHIMAN_VERIFIER_MODEL` is unset (Claude Code only). */
export const DEFAULT_VERIFIER_MODEL = "claude-opus-5-5";

type Env = Record<string, string | undefined>;

/**
 * `WACHIMAN_<name>`, else the deprecated `CLAUDE_REVIEW_<name>` (with a one-line notice on
 * stderr), else undefined. An empty value counts as unset.
 */
export function readSetting(env: Env, name: string, warn: (line: string) => void) {
  const current = env[`WACHIMAN_${name}`];
  if (current !== undefined && current !== "") return current;
  const old = env[`CLAUDE_REVIEW_${name}`];
  if (old !== undefined && old !== "") {
    warn(`CLAUDE_REVIEW_${name} is deprecated; use WACHIMAN_${name}.`);
    return old;
  }
  return undefined;
}

/**
 * `WACHIMAN_EFFORT`, else the deprecated `WACHIMAN_REASONING_EFFORT` (Codex only before),
 * else the default. An unknown value is a configuration error: a silent fallback would run the
 * review at an effort nobody chose.
 */
function readEffort(env: Env, warn: (line: string) => void): { value: Effort; source: SettingSource } {
  const current = readSetting(env, "EFFORT", warn);
  const old = readSetting(env, "REASONING_EFFORT", () => {});
  let name = "WACHIMAN_EFFORT";
  let raw = current;
  if (old !== undefined) {
    warn("WACHIMAN_REASONING_EFFORT is deprecated; use WACHIMAN_EFFORT.");
    if (raw === undefined) {
      raw = old;
      name = "WACHIMAN_REASONING_EFFORT";
    }
  }
  if (raw === undefined) return { value: DEFAULT_EFFORT, source: "default" };
  if (!(EFFORTS as readonly string[]).includes(raw)) {
    throw new UsageError(`${name} must be one of ${EFFORTS.join(", ")}, got "${raw}".`);
  }
  return { value: raw as Effort, source: "env" };
}

/** `WACHIMAN_MODE`, else the default; an unknown value warns and runs as patrol. */
function readMode(env: Env, warn: (line: string) => void): { value: ReviewMode; source: SettingSource } {
  const raw = readSetting(env, "MODE", warn);
  if (raw === undefined) return { value: DEFAULT_MODE, source: "default" };
  const mode = parseMode(raw);
  if (mode === undefined) {
    warn(`WACHIMAN_MODE must be one of ${REVIEW_MODES.join(", ")}, got "${raw}"; reviewing as ${DEFAULT_MODE}.`);
    return { value: DEFAULT_MODE, source: "env" };
  }
  return { value: mode, source: "env" };
}

/** `WACHIMAN_RANKER`: empty is unset. An unknown value warns and means off, and stays explicit so the file cannot turn the ranker on instead. */
function readRanker(env: Env, warn: (line: string) => void): { value: RankerSetting; source: SettingSource } {
  const raw = env.WACHIMAN_RANKER;
  if (raw === undefined || raw.trim() === "") return { value: "off", source: "default" };
  const value = parseRanker(raw);
  if (value === undefined) {
    warn(`WACHIMAN_RANKER must be ${RANKER_SETTINGS.join(" or ")}, got "${raw}"; the ranker is off.`);
    return { value: "off", source: "env" };
  }
  return { value, source: "env" };
}

export function loadConfig(env: Env, warn: (line: string) => void = console.error): EngineConfig {
  const get = (name: string) => readSetting(env, name, warn);
  const number = (name: string, fallback: number, integer = false) => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
      throw new UsageError(`WACHIMAN_${name} must be a positive ${integer ? "integer" : "number"}, got "${raw}".`);
    }
    return value;
  };
  const effort = readEffort(env, warn);
  const mode = readMode(env, warn);
  const ranker = readRanker(env, warn);
  const onProviderUnavailable = get("ON_PROVIDER_UNAVAILABLE") ?? "warn";
  if (onProviderUnavailable !== "warn" && onProviderUnavailable !== "fail") {
    throw new UsageError(`WACHIMAN_ON_PROVIDER_UNAVAILABLE must be warn or fail, got "${onProviderUnavailable}".`);
  }
  const provider = get("PROVIDER") ?? "claude-code";
  const modelFromEnv = get("MODEL");
  const dryRun = get("DRY_RUN") === "1";
  const fullReview = get("FULL_REVIEW") === "1";
  if (fullReview && !dryRun) {
    throw new UsageError(
      "WACHIMAN_FULL_REVIEW=1 works only with WACHIMAN_DRY_RUN=1: a full review ignores the previous-review marker, so it is printed, never posted.",
    );
  }
  const verifyRaw = get("VERIFY");
  if (verifyRaw !== undefined && verifyRaw !== "0" && verifyRaw !== "1" && verifyRaw !== "true" && verifyRaw !== "false") {
    throw new UsageError(`WACHIMAN_VERIFY must be 1, true, 0 or false (unset means off), got "${verifyRaw}".`);
  }
  const verifyMinSeverity = get("VERIFY_MIN_SEVERITY") ?? DEFAULT_VERIFY_MIN_SEVERITY;
  if (!(VERIFY_MIN_SEVERITIES as readonly string[]).includes(verifyMinSeverity)) {
    throw new UsageError(`WACHIMAN_VERIFY_MIN_SEVERITY must be ${VERIFY_MIN_SEVERITIES.join(", ")}, got "${verifyMinSeverity}".`);
  }
  const verifierModelFromEnv = get("VERIFIER_MODEL");
  const verifierModel = verifierModelFromEnv ?? (provider === "claude-code" ? DEFAULT_VERIFIER_MODEL : undefined);
  // Verification is opt-in, including when a verifier model is configured.
  const verify = verifyRaw === "1" || verifyRaw === "true";
  if (verify && verifierModel === undefined) {
    throw new UsageError(
      `WACHIMAN_VERIFY needs WACHIMAN_VERIFIER_MODEL with the ${provider} provider: the default verifier is a Claude model.`,
    );
  }
  const memoryProposalsRaw = get("MEMORY_PROPOSALS");
  if (memoryProposalsRaw !== undefined && !["0", "1", "true", "false"].includes(memoryProposalsRaw)) {
    throw new UsageError(`WACHIMAN_MEMORY_PROPOSALS must be 1, true, 0 or false (unset means off), got "${memoryProposalsRaw}".`);
  }
  const contextLspRaw = get("CONTEXT_LSP") ?? "auto";
  if (contextLspRaw !== "auto" && contextLspRaw !== "on" && contextLspRaw !== "off") {
    throw new UsageError(`WACHIMAN_CONTEXT_LSP must be auto, on or off, got "${contextLspRaw}".`);
  }
  const contextGraphRaw = get("CONTEXT_GRAPH");
  if (contextGraphRaw !== undefined && !["0", "1", "true", "false"].includes(contextGraphRaw)) {
    throw new UsageError(`WACHIMAN_CONTEXT_GRAPH must be 1, true, 0 or false (unset means on), got "${contextGraphRaw}".`);
  }
  const k9CoverageRaw = get("K9_COVERAGE");
  if (k9CoverageRaw !== undefined && !["0", "1", "true", "false"].includes(k9CoverageRaw)) {
    throw new UsageError(`WACHIMAN_K9_COVERAGE must be 1, true, 0 or false (unset means off), got "${k9CoverageRaw}".`);
  }
  const readDepsRaw = get("READ_DEPS");
  if (readDepsRaw !== undefined && !["0", "1", "true", "false"].includes(readDepsRaw)) {
    throw new UsageError(`WACHIMAN_READ_DEPS must be 1, true, 0 or false (unset means on), got "${readDepsRaw}".`);
  }
  const expStaticRaw = env.WACHIMAN_EXP_STATIC_SYSTEM_PROMPT;
  // Experimental operator-only rollout (explicit exception to ADR 0064's per-repository `.wachiman.yml`
  // rule while the prompt is measured, matching `WACHIMAN_CONTEXT_GRAPH`): applies to both local and review runs.
  const expPromptRaw = env.WACHIMAN_EXP_PROMPT?.trim();
  if (expPromptRaw && !(EXP_PROMPT_VERSIONS as readonly string[]).includes(expPromptRaw)) {
    throw new UsageError(`WACHIMAN_EXP_PROMPT must be v2 (unset means the released prompt), got "${expPromptRaw}".`);
  }
  const confidenceRaw = get("CONFIDENCE");
  if (confidenceRaw !== undefined && !["0", "1", "true", "false"].includes(confidenceRaw)) {
    throw new UsageError(`WACHIMAN_CONFIDENCE must be 1, true, 0 or false (unset means off), got "${confidenceRaw}".`);
  }
  const askers = get("ASKERS") ?? "operator";
  if (askers !== "operator" && askers !== "write") {
    throw new UsageError(`WACHIMAN_ASKERS must be operator or write, got "${askers}".`);
  }
  const trigger = get("TRIGGER")?.trim();
  if (trigger !== undefined && !/^[a-z_]+$/.test(trigger)) {
    throw new UsageError(`WACHIMAN_TRIGGER must be a lowercase event action such as synchronize, got "${trigger}".`);
  }
  const limitMode = get("LIMIT_MODE") ?? "fail";
  if (limitMode !== "fail" && limitMode !== "notice") {
    throw new UsageError(`WACHIMAN_LIMIT_MODE must be fail or notice, got "${limitMode}".`);
  }
  const ledgerUnavailable = get("LEDGER_UNAVAILABLE") ?? "run";
  if (ledgerUnavailable !== "run" && ledgerUnavailable !== "stop") {
    throw new UsageError(`WACHIMAN_LEDGER_UNAVAILABLE must be run or stop, got "${ledgerUnavailable}".`);
  }
  const bypass = get("LIMIT_BYPASS")?.trim();
  const ledgerUrl = get("LEDGER_URL")?.trim().replace(/\/+$/, "") || undefined;
  // The job's OIDC token is sent to this address: never over cleartext, except to the local machine for tests.
  if (ledgerUrl !== undefined && !/^https:\/\/\S/i.test(ledgerUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/i.test(ledgerUrl)) {
    throw new UsageError(
      `WACHIMAN_LEDGER_URL must start with https:// (http://localhost and http://127.0.0.1 are allowed for tests), got "${ledgerUrl}".`,
    );
  }
  // With a ledger, `wachiman-platform.yml` grants `id-token: write`, so the request token is in the
  // engine's environment; a Codex sandbox could read it from /proc and mint tokens as this job.
  // Without `ledger_url` nothing uses the token and the guard does not apply.
  if (ledgerUrl !== undefined && provider !== "claude-code" && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN !== undefined) {
    throw new UsageError(
      `WACHIMAN_PROVIDER ${provider} cannot run in a job that holds an OIDC request token: its sandbox can read it from the engine's environment. Use claude-code, or call review.yml instead of wachiman-platform.yml.`,
    );
  }
  // Deprecated and without effect (ADR 0062): validated like before, and said once when it is set.
  // Read once, so a legacy CLAUDE_REVIEW_ name is reported once: NaN is the fallback of an unset value,
  // and a set one is finite and above 0.
  const sizeGate = number("SIZE_GATE_USD", Number.NaN);
  const sizeGateUsd = Number.isNaN(sizeGate) ? undefined : sizeGate;
  if (sizeGateUsd !== undefined) {
    warn(
      "WACHIMAN_SIZE_GATE_USD (size_gate_usd) is deprecated and no longer gates a review: the gate is the room the run may spend. Remove it; it will be removed in the next major version.",
    );
  }
  return {
    budgetUsd: number("BUDGET_USD", 3),
    autoBudgetUsd: number("AUTO_BUDGET_USD", 6),
    sizeGateUsd,
    approveMaxUsd: number("APPROVE_MAX_USD", 20),
    threadsBudgetUsd: number("THREADS_BUDGET_USD", 0.25),
    trigger: trigger || undefined,
    batchBudgetUsd: number("BATCH_BUDGET_USD", 0.75),
    answerBudgetUsd: number("ANSWER_BUDGET_USD", 1),
    batchLines: number("BATCH_LINES", 1000, true),
    batchChars: number("BATCH_CHARS", 140000, true),
    dryRun,
    fullReview,
    expectedHead: get("EXPECTED_HEAD"),
    model: modelFromEnv ?? DEFAULT_MODELS[provider as keyof typeof DEFAULT_MODELS] ?? DEFAULT_MODELS["claude-code"],
    modelSource: modelFromEnv === undefined ? "default" : "env",
    provider,
    pricePerMTok: get("PRICE_PER_MTOK"),
    effort: effort.value,
    effortSource: effort.source,
    mode: mode.value,
    modeSource: mode.source,
    maxTurns: number("MAX_TURNS", DEFAULT_MAX_TURNS, true),
    callTimeoutS: number("CALL_TIMEOUT_S", DEFAULT_CALL_TIMEOUT_S, true),
    onProviderUnavailable,
    mention: get("MENTION") ?? "/wachiman",
    operator: get("OPERATOR") ?? "",
    askers,
    askCeilingUsd: number("ASK_CEILING_USD", 3),
    exclude: (get("EXCLUDE") ?? "").split(",").filter(Boolean),
    verify,
    verifyBudgetUsd: number("VERIFY_BUDGET_USD", 1),
    verifierModel: verifierModel ?? DEFAULT_VERIFIER_MODEL,
    verifierModelSource: verifierModelFromEnv === undefined ? "default" : "env",
    verifyMinSeverity: verifyMinSeverity as VerifyMinSeverity,
    confidence: confidenceRaw === "1" || confidenceRaw === "true",
    priorityTrial: get("PRIORITY_TRIAL") === "1",
    memoryProposals: memoryProposalsRaw === "1" || memoryProposalsRaw === "true",
    ranker: ranker.value,
    rankerSource: ranker.source,
    rankerUrl: env.WACHIMAN_RANKER_URL?.trim() || undefined,
    contextLsp: contextLspRaw,
    contextGraph: contextGraphRaw === undefined ? true : contextGraphRaw === "1" || contextGraphRaw === "true",
    contextGraphSource: contextGraphRaw === undefined ? "default" : "env",
    contextGraphBytes: number("CONTEXT_GRAPH_BYTES", DEFAULT_CONTEXT_GRAPH_BYTES, true),
    k9Coverage: k9CoverageRaw === "1" || k9CoverageRaw === "true",
    readDeps: readDepsRaw !== "0" && readDepsRaw !== "false",
    dumpPrompts: get("DUMP_PROMPTS")?.trim() || undefined,
    expStaticSystemPrompt: expStaticRaw === "1" || expStaticRaw === "true",
    ...(expPromptRaw ? { expPrompt: expPromptRaw as ExpPromptVersion } : {}),
    ledgerUrl,
    dailyBudgetUsd: get("DAILY_BUDGET_USD") === undefined ? undefined : number("DAILY_BUDGET_USD", 0),
    weeklyBudgetUsd: get("WEEKLY_BUDGET_USD") === undefined ? undefined : number("WEEKLY_BUDGET_USD", 0),
    limitMode,
    limitBypass: bypass === "1" || bypass === "true",
    ledgerUnavailable,
  };
}

/** Template values that look like a login but belong to nobody the consumer chose. */
const PLACEHOLDER_OPERATORS = ["your-github-login"];
/** Characters a GitHub login (or an Enterprise Managed User login) may contain in `operator`. */
const OPERATOR_LOGIN = /^[A-Za-z0-9_-]+$/;

const isPlaceholderOperator = (login: string) => {
  const lower = login.toLowerCase();
  return lower.startsWith("edit") || PLACEHOLDER_OPERATORS.includes(lower);
};

/**
 * The GitHub logins in the comma-separated `operator` list, trimmed and deduplicated without regard
 * to case (the first spelling wins). Empty or malformed input yields `[]`. Placeholder checks live
 * in `operatorProblem` so real signed-in logins (for example `edith` in local memory seed) are not
 * silently dropped here.
 */
export function parseOperators(operator: string | undefined): string[] {
  if (operator === undefined) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of operator.split(",")) {
    const login = part.trim();
    if (login === "" || !OPERATOR_LOGIN.test(login)) return [];
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(login);
  }
  return out;
}

/** Whether `login` is one of the exact, case-insensitive logins in `operator`; never a substring match. */
export function isOperator(login: string | undefined, operator: string | undefined): boolean {
  const candidate = (login ?? "").trim();
  if (candidate === "") return false;
  const lower = candidate.toLowerCase();
  return parseOperators(operator).some((entry) => entry.toLowerCase() === lower);
}

/**
 * Why `operator` cannot be trusted as the operator's login list, or undefined when it can. The
 * templates ship placeholders that are valid, possibly registrable logins: whoever registered one
 * would become an operator of every repository that forgot to edit it.
 */
export function operatorProblem(operator: string | undefined): string | undefined {
  const raw = operator ?? "";
  if (raw.trim() === "") return "The operator login is empty. Set `operator` (WACHIMAN_OPERATOR) to your GitHub login.";
  if (/\s/.test(raw)) {
    return `The operator login must not contain whitespace (spaces, tabs or newlines); use GitHub logins separated by commas with no spaces, got "${raw}". Set \`operator\` (WACHIMAN_OPERATOR) to your GitHub login or comma-separated logins.`;
  }
  for (const login of raw.split(",")) {
    if (login === "") {
      return `The operator login has an empty entry between commas in "${raw}". Set \`operator\` (WACHIMAN_OPERATOR) to one or more comma-separated GitHub logins.`;
    }
    if (isPlaceholderOperator(login)) {
      return `The operator login is still the template placeholder "${login}". Set \`operator\` (WACHIMAN_OPERATOR) to your GitHub login.`;
    }
    if (!OPERATOR_LOGIN.test(login)) {
      return `The operator login "${login}" is not a GitHub login: use letters, digits, underscores or hyphens, separated by commas with no spaces.`;
    }
  }
  return undefined;
}
