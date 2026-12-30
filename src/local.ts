/**
 * `wachiman local`: the committed change of a branch, reviewed on the developer's own signed-in
 * `claude` (docs/features/local-review.md, spec D4–D14). Nothing is posted and no GitHub call is made: this module never
 * builds a `gh` function, and the core it calls has none. The review is printed (terminal), or
 * written as Markdown or JSON.
 *
 * Exit codes (plan decision 8): 0 when a report was produced (complete, partial, or stopped by a
 * usage limit); 1 when no call produced a review (sign-in refused, an unclassified error, every
 * batch failed); 2 for a usage error; 130 after Ctrl-C.
 *
 * The parts `wachiman ask` shares (`parseFlags`, `openLocalSession`, `localScopeInput`) live here, so
 * both commands read the same flags, pick the same account and provider, and read the same change.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkRoleModel,
  DEFAULT_VERIFIER_MODELS,
  loadConfig,
  parseRanker,
  resolveModelDefaults,
  UsageError,
  VERIFY_MIN_SEVERITIES,
  callTimeoutForProvider,
  type EngineConfig,
  type K9ProviderSetting,
  type ProviderName,
  type RankerSetting,
  type VerifyMinSeverity,
} from "./config";
import { cargoHomeOf, goModCacheOf } from "./deps/resolve-local";
import {
  DEFAULT_OWN_PROMPT_ROLE,
  loadOwnPrompt,
  OWN_PROMPT_ROLES,
  workingTreeReader,
  type OwnPromptRole,
  type OwnPromptSetting,
} from "./own-prompt";
import { isFreeModelSlug } from "./providers/opencode-free";
import {
  buildLocalInput,
  DEFAULT_MAX_DEPTH,
  EMPTY_TREE_LABEL,
  localMemory,
  localRepoSettings,
  localSettingsCommit,
  type LocalRefs,
  removeSnapshot,
  type ResolvedRefs,
  type SettingsScope,
  snapshotHead,
  warnSnapshotDifferences,
} from "./connectors/local-git";
import { planExceptions } from "./memory/mute";
import { renderBlock } from "./fidelity/block";
import { CLAIMS_BUDGET_USD } from "./fidelity/claims-call";
import { stripBlock } from "./fidelity/digest";
import { k9UnitsFor, parseMode, retiredModeNotice, REVIEW_MODES, type ReviewMode } from "./lenses";
import {
  DEFAULT_EXCLUDE,
  batchRoom,
  touchedPathsOf,
  estimateFor,
  estimateTerms,
  filterFiles,
  planReview,
  reviewChange,
  reviewOptionsOf,
  splitUnreviewable,
  type CallLimits,
  type InstructionFile,
  type ReviewFile,
  type ReviewInput,
  type ReviewResult,
} from "./engine";
import { resolveAdaptiveEffort } from "./adaptive-effort";
import type { ReviewEstimate } from "./estimate";
import { linguistExcluded } from "./linguist";
import { spawnGit } from "./evidence";
import { checkExecConsent, EXEC_ALLOWED_BASH_PATTERNS } from "./exec/sandbox";
import { personalSourceFor } from "./memory/personal";
import type { MemorySource } from "./memory/load";
import { assertReviewInputFormat, NO_V1_DISTRIBUTED, REVIEW_INPUT_V2 } from "./formats";
import {
  applyRepoSettings,
  fileSettingsNote,
  ignoredSettingsNote,
  isKnownClaudeModel,
  isKnownCodexModel,
  isIncompatibleCodexModel,
  normalizeAdrDir,
  parsePathRules,
  skippedFileModel,
  wantsRepoSettings,
  type PathRule,
  type RepoSettings,
} from "./repo-settings";
import { workingTreeInput, snapshotWorkingTree } from "./connectors/working-tree";
import { historyRoot, historySettings, saveRun } from "./history";
import { openUsageRun, runEndOf, runStartOf, spentTodayUsd, type UsageContext } from "./local-usage";
import { codexSignInHome, DEFAULT_MODELS, getProvider as defaultGetProvider, type OpencodeAuth, type ProviderAdapter } from "./providers";
import type { Effort } from "./providers/types";
import { readConfig, wachimanHome, type StoredFallback } from "./accounts/config";
import { envRoleOverrides, resolveLocalRoles, verifierRoleInEnv, type ResolvedLocalRoles } from "./accounts/roles";
import { plainText, withoutControl, type DistributedContext, type ResolvedSibling } from "./distributed";
import { decideDistributed, homeRelative, prepareDistributed } from "./workspace/run";
import { confirmProfile, type SpawnFn } from "./accounts/confirm";
import { failureText, profileLine, resolveProfile, type ResolvedProfile } from "./accounts/resolve";
import { repositoryKey } from "./history/store";
import { entriesUsed, recordMemoryUse } from "./memory/hygiene";
import { inspectIsolatedProfile, parseProfile, populatedProfileError, profileDir } from "./profiles";
import { InterruptedError, SUBSCRIPTION_KEY_REFUSAL } from "./providers/claude-code";
import { baseModel as opencodeBaseModel, PRICES as OPENCODE_PRICES, type OpencodePreflightCache } from "./providers/opencode";
import { PRICES as CODEX_PRICES } from "./providers/codex";
import { sinceLastRunText, thisRunText, type HistoryAnnotation } from "./sinks/common";
import { renderJson } from "./sinks/json";
import { renderMarkdown } from "./sinks/markdown";
import { renderTerminal } from "./sinks/terminal";
import { reportRun, runOfReview } from "./telemetry/report";
import type { TelemetryRun } from "./telemetry/summary";

export const FORMATS = ["terminal", "markdown", "json"] as const;
export type LocalFormat = (typeof FORMATS)[number];

export interface LocalArgs {
  workingTree?: "staged" | "all";
  base?: string;
  commit?: string;
  from?: string;
  maxDepth?: number;
  paths: string[];
  format: LocalFormat;
  output?: string;
  /** The `--profile` value as typed; `resolveProfile` decides what it names. Absent: the lower rungs decide. */
  profile?: string;
  agentPrompt: boolean;
  history: boolean;
  /** `--verify` forces the verifier on, `--no-verify` off; unset follows `WACHIMAN_VERIFY`, which is on by default when the provider has a verifier model (see `verify` in src/config.ts). */
  verify: boolean | undefined;
  /** `--context-graph` forces the context graph on, `--no-context-graph` off; unset follows `WACHIMAN_CONTEXT_GRAPH`, then `.wachiman.yml`, then on (docs/features/context-graph.md). */
  contextGraph?: boolean;
  /** `--no-memory`: review as a repository without a `.wachiman/memory/` folder (the control arm of the memory replay). */
  noMemory?: boolean;
  /** `--result-version`: with `--format json`, which result version to write (default 2 since v2.0.0; `1` is still accepted for a committed change). */
  resultVersion?: 1 | 2;
  /**
   * `--distributed-repo` (true) or `--no-distributed-repo` (false) for this run; unset leaves it to the
   * per-user default (`workspaces.json`, off unless the user turned it on). Distributed-repo design, decision 1.
   */
  distributedRepo?: boolean;
  /** `--sibling <dir>`, repeatable: members of the workspace manifest to read in full, by `dir`. */
  siblings?: string[];
  input?: string;
  /** `--mode patrol`: the review mode for this run. The CLI hands it to the engine as `WACHIMAN_MODE`, so it wins over the environment and `.wachiman.yml`. */
  mode?: ReviewMode;
  /** Set when `--mode` named a retired mode (`detective`, `patrol-v2`), which reads as `patrol`: the run says so once. */
  modeNotice?: string;
  /**
   * `--exec`: the `repro` K9 unit may run a bounded list of test commands against a snapshot of the head (docs/exec.md).
   * Off unless typed; there is no environment variable, no `.wachiman.yml` key and no other entry point for it.
   */
  exec?: boolean;
  /** `--trust-head`, with `--exec`: skip the consent rule's author check and run on commits that are not yours. */
  trustHead?: boolean;
  prompt?: OwnPromptSetting;
  /** `--verifier-model <model>`: the verifier's model for this run. The CLI hands it to the engine as `WACHIMAN_VERIFIER_MODEL`, so it wins over the environment and `.wachiman.yml`. */
  verifierModel?: string;
  /** `--verify-min-severity consider|fix|blocker`: the lowest severity the verifier is asked about. The CLI hands it to the engine as `WACHIMAN_VERIFY_MIN_SEVERITY`. */
  verifyMinSeverity?: VerifyMinSeverity;
  /** `--ranker jev` turns the finding ranker on for this run, `--ranker off` turns it off. It and `WACHIMAN_RANKER` are the only local switches: `.wachiman.yml` is ignored (docs/features/ranker-service.md). */
  ranker?: RankerSetting;
  /** `--allow-web-fetch`: the review calls may fetch documentation pages, read-only. Local only; off by default (SECURITY.md). */
  allowWebFetch?: boolean;
  /** `--confidence <file>`: the title and body of the pull request this committed change is graded as (see `readConfidenceFile`). */
  confidence?: string;
}

export const localUsage = `wachiman local [paths…] [--base <ref> | --from <commit> | --commit <commit>] [--max-depth <n>] [--repo-dir <dir>]
               [--input <file>] [--format terminal|markdown|json] [--output <file>]
               [--profile <name>] [--agent-prompt] [--history] [--verify | --no-verify] [--context-graph | --no-context-graph]
               [--no-memory]
               [--verifier-model <model>] [--verify-min-severity consider|fix|blocker]
               [--result-version 1|2] [--working-tree staged|all] [--mode patrol] [--ranker jev|off]
               [--prompt <file> [--prompt-runs beside|instead]] [--distributed-repo | --no-distributed-repo] [--sibling <dir>]…
               [--allow-web-fetch] [--exec [--trust-head]] [--confidence <file>]`;

/** Every flag `local` takes. `ask` takes the subset it names in `ask-command`. */
export const LOCAL_FLAGS = [
  "--agent-prompt",
  "--history",
  "--verify",
  "--no-verify",
  "--context-graph",
  "--no-context-graph",
  "--verifier-model",
  "--verify-min-severity",
  "--no-memory",
  "--distributed-repo",
  "--no-distributed-repo",
  "--sibling",
  "--result-version",
  "--working-tree",
  "--base",
  "--commit",
  "--from",
  "--max-depth",
  "--output",
  "--profile",
  "--format",
  "--input",
  "--mode",
  "--prompt",
  "--prompt-runs",
  "--ranker",
  "--allow-web-fetch",
  "--exec",
  "--trust-head",
  "--confidence",
] as const;

/** `config` with the `--ranker` flag applied over `WACHIMAN_RANKER`; no flag leaves it as the environment set it. */
export const withRankerFlag = (config: EngineConfig, flag: RankerSetting | undefined): EngineConfig =>
  flag === undefined ? config : { ...config, ranker: flag, rankerSource: "env" };

/** `config` with `--context-graph` / `--no-context-graph` applied over `WACHIMAN_CONTEXT_GRAPH`; it counts as explicit, so `.wachiman.yml` cannot change it. */
export const withContextGraphFlag = (config: EngineConfig, flag: boolean | undefined): EngineConfig =>
  flag === undefined ? config : { ...config, contextGraph: flag, contextGraphSource: "env" };

/**
 * Why `--allow-web-fetch` cannot run here, or undefined when it can. The grant is for a developer's
 * laptop and a provider that has the WebFetch tool: a CI run (`CI` or `GITHUB_ACTIONS` set) and the
 * Codex adapter refuse it before any call is paid for. Without the flag there is nothing to refuse.
 */
export function webFetchRefusal(
  args: Pick<LocalArgs, "allowWebFetch">,
  providerName: string,
  env: Record<string, string | undefined>,
): string | undefined {
  if (!args.allowWebFetch) return undefined;
  if (env.GITHUB_ACTIONS || env.CI) return "--allow-web-fetch is local only: it is refused in CI.";
  if (providerName !== "claude-code")
    return `--allow-web-fetch needs the Claude Code provider; the ${providerName} adapter has no web fetch.`;
  return undefined;
}

/** The arguments after `local` (`--repo-dir` is already taken out). Both `--x v` and `--x=v`. */
export function parseLocalArgs(argv: string[]): LocalArgs {
  return parseFlags(argv, "local", LOCAL_FLAGS);
}

/**
 * The flags `local` and `ask` share, read by this one parser so both mean the same by each. A flag
 * not in `accepted` is a usage error for `command`. Every argument that is not a flag goes to
 * `paths`: the paths of `local`, the words of an `ask` question.
 */
export function parseFlags(argv: string[], command: string, accepted: readonly string[]): LocalArgs {
  const args: LocalArgs = {
    paths: [],
    format: "terminal",
    profile: undefined,
    agentPrompt: false,
    history: false,
    verify: undefined,
    input: undefined,
  };
  let base: string | undefined;
  let sawVerify = false;
  let sawNoVerify = false;
  let sawContextGraph = false;
  let sawNoContextGraph = false;
  let sawDistributed = false;
  let sawNoDistributed = false;
  const picked: string[] = [];
  let promptFile: string | undefined;
  let promptRuns: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      args.paths.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!accepted.includes(name)) throw new UsageError(`Unknown option ${name} for ${command}.`);
    const value = () => {
      const v = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (v === undefined || v === "" || (eq === -1 && v.startsWith("--"))) throw new UsageError(`${name} needs a value.`);
      return v;
    };
    if (name === "--agent-prompt" && eq === -1) args.agentPrompt = true;
    else if (name === "--history" && eq === -1) args.history = true;
    else if (name === "--no-memory" && eq === -1) args.noMemory = true;
    else if (name === "--allow-web-fetch" && eq === -1) args.allowWebFetch = true;
    else if (name === "--exec" && eq === -1) args.exec = true;
    else if (name === "--trust-head" && eq === -1) args.trustHead = true;
    else if (name === "--distributed-repo" && eq === -1) {
      args.distributedRepo = true;
      sawDistributed = true;
    } else if (name === "--no-distributed-repo" && eq === -1) {
      args.distributedRepo = false;
      sawNoDistributed = true;
    } else if (name === "--sibling") {
      const v = value();
      if (args.siblings?.includes(v)) throw new UsageError(`--sibling ${v} was given twice.`);
      args.siblings = [...(args.siblings ?? []), v];
    } else if (name === "--verify" && eq === -1) {
      args.verify = true;
      sawVerify = true;
    } else if (name === "--no-verify" && eq === -1) {
      args.verify = false;
      sawNoVerify = true;
    } else if (name === "--context-graph" && eq === -1) {
      args.contextGraph = true;
      sawContextGraph = true;
    } else if (name === "--no-context-graph" && eq === -1) {
      args.contextGraph = false;
      sawNoContextGraph = true;
    } else if (name === "--verifier-model") args.verifierModel = value();
    else if (name === "--verify-min-severity") {
      const v = value();
      if (!(VERIFY_MIN_SEVERITIES as readonly string[]).includes(v))
        throw new UsageError(`--verify-min-severity must be ${VERIFY_MIN_SEVERITIES.join(", ")}, got "${v}".`);
      args.verifyMinSeverity = v as VerifyMinSeverity;
    } else if (name === "--result-version") {
      const v = value();
      if (v !== "1" && v !== "2") throw new UsageError(`--result-version must be 1 or 2, got "${v}".`);
      args.resultVersion = v === "1" ? 1 : 2;
    } else if (name === "--working-tree") {
      const v = value();
      if (v !== "staged" && v !== "all") throw new UsageError("--working-tree must be staged or all.");
      args.workingTree = v;
      picked.push(name);
    } else if (name === "--base") {
      base = value();
      picked.push(name);
    } else if (name === "--commit" || name === "--from") {
      args[name === "--commit" ? "commit" : "from"] = value();
      picked.push(name);
    } else if (name === "--max-depth") {
      const v = value();
      if (!/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v)))
        throw new UsageError(`--max-depth must be a positive integer, got "${v}".`);
      args.maxDepth = Number(v);
    } else if (name === "--output") args.output = value();
    else if (name === "--profile") args.profile = parseProfile(value());
    else if (name === "--format") {
      const v = value();
      if (!(FORMATS as readonly string[]).includes(v)) throw new UsageError(`--format must be one of ${FORMATS.join(", ")}, got "${v}".`);
      args.format = v as LocalFormat;
    } else if (name === "--mode") {
      const v = value();
      const mode = parseMode(v);
      if (!mode) throw new UsageError(`--mode must be one of ${REVIEW_MODES.join(", ")}, got "${v}".`);
      args.mode = mode;
      const notice = retiredModeNotice(v);
      if (notice !== undefined) args.modeNotice = notice;
    } else if (name === "--prompt") {
      if (promptFile !== undefined) throw new UsageError("--prompt was given twice.");
      promptFile = value();
    } else if (name === "--prompt-runs") {
      const v = value();
      if (!(OWN_PROMPT_ROLES as readonly string[]).includes(v))
        throw new UsageError(`--prompt-runs must be ${OWN_PROMPT_ROLES.join(" or ")}, got "${v}".`);
      promptRuns = v;
    } else if (name === "--ranker") {
      const v = parseRanker(value());
      if (v === undefined) throw new UsageError("--ranker must be off or jev.");
      args.ranker = v;
    } else if (name === "--input") {
      const v = value();
      if (!existsSync(v)) throw new UsageError(`--input ${v} does not exist.`);
      args.input = v;
    } else if (name === "--confidence") {
      const v = value();
      if (!existsSync(v)) throw new UsageError(`--confidence ${v} does not exist.`);
      args.confidence = v;
    } else throw new UsageError(`Unknown option ${name} for ${command}.`);
  }
  if (args.trustHead && !args.exec) throw new UsageError("--trust-head only means something with --exec.");
  if (promptRuns !== undefined && promptFile === undefined) throw new UsageError("--prompt-runs needs --prompt.");
  if (promptFile !== undefined) args.prompt = { file: promptFile, runs: (promptRuns ?? DEFAULT_OWN_PROMPT_ROLE) as OwnPromptRole };
  if (sawVerify && sawNoVerify) throw new UsageError("--verify and --no-verify cannot be used together.");
  if (sawContextGraph && sawNoContextGraph) throw new UsageError("--context-graph and --no-context-graph cannot be used together.");
  if (sawDistributed && sawNoDistributed) throw new UsageError("--distributed-repo and --no-distributed-repo cannot be used together.");
  if (sawNoDistributed && args.siblings)
    throw new UsageError("--sibling needs distributed-repo mode: it cannot be used with --no-distributed-repo.");
  if (args.resultVersion !== undefined && args.format !== "json") throw new UsageError("--result-version applies only with --format json.");
  if (new Set(picked).size < picked.length) throw new UsageError(`${picked.find((n, i) => picked.indexOf(n) !== i)} was given twice.`);
  if (picked.length > 1) throw new UsageError(`${picked[0]} and ${picked[1]} cannot be used together.`);
  if (base !== undefined) args.base = base;
  if (args.input !== undefined && (picked.length > 0 || args.paths.length > 0)) {
    throw new UsageError("--input reviews the file's change as it is: it takes no --base, --from or --commit, and no paths.");
  }
  if (args.confidence !== undefined) {
    if (args.workingTree) throw new UsageError("--confidence grades a committed change: it cannot be used with --working-tree.");
    if (args.input !== undefined)
      throw new UsageError("--confidence grades the change --base, --from or --commit selects: it cannot be used with --input.");
    if (args.paths.length > 0) throw new UsageError("--confidence grades the whole change: it takes no paths.");
    if (args.resultVersion === 1) throw new UsageError("--confidence needs result /2: the grade is not part of result /1.");
  }
  if (args.workingTree && args.resultVersion === 1) throw new UsageError("Working-tree reviews require --result-version 2.");
  return args;
}

const HEX_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isString = (v: unknown): v is string => typeof v === "string";

/**
 * A `ReviewInput` file, checked for what the core reads (plan decision 11): the format, the
 * change's sentence, repository and commits, the files, the instructions and the scope. The full
 * schema is checked by the tests; `headDir` is never taken from a file.
 */
export function readInputFile(path: string): Omit<ReviewInput, "headDir"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`--input ${path} is not JSON: ${error instanceof Error ? error.message : error}`);
  }
  if (!parsed || typeof parsed !== "object") throw new UsageError(`--input ${path} is not a review input object.`);
  const input = parsed as Record<string, any>;
  assertReviewInputFormat({ format: input.format });
  const problems: string[] = [];
  const change = input.change;
  if (!change || typeof change !== "object") problems.push("change");
  else {
    if (!["pull-request", "branch", "working-tree"].includes(change.kind)) problems.push("change.kind");
    if (change.kind === "working-tree") {
      const w = change.workingTree;
      if (
        input.format !== REVIEW_INPUT_V2 ||
        !w ||
        !["staged", "all"].includes(w.mode) ||
        w.tree !== change.head?.sha ||
        w.baseCommit !== change.base?.sha
      )
        problems.push("change.workingTree");
    } else if (change.workingTree !== undefined) problems.push("change.workingTree");
    if (!isString(change.describe)) problems.push("change.describe");
    if (!isString(change.repository?.name)) problems.push("change.repository.name");
    if (!isString(change.head?.sha) || !HEX_SHA.test(change.head.sha)) problems.push("change.head.sha");
    if (!isString(change.base?.sha) || !HEX_SHA.test(change.base.sha)) problems.push("change.base.sha");
  }
  const files = input.files;
  if (
    !Array.isArray(files) ||
    files.some((f) => !f || !isString(f.filename) || typeof f.additions !== "number" || typeof f.deletions !== "number")
  )
    problems.push("files");
  const instr = input.instructions;
  if (!instr || !isString(instr.baseSha) || !Array.isArray(instr.files)) problems.push("instructions");
  if (!Array.isArray(input.scope) || input.scope.some((s: unknown) => !isString(s))) problems.push("scope");
  if (problems.length > 0) throw new UsageError(`--input ${path} is missing or mistypes: ${problems.join(", ")}.`);
  // Optional, and checked as `.wachiman.yml` is: an entry that names no severity is not guessed at.
  if (input.pathRules !== undefined) input.pathRules = parsePathRules(input.pathRules, `--input ${path}`);
  if (input.pathPolicyChanged !== undefined && input.pathPolicyChanged !== true)
    throw new UsageError(`--input ${path}: pathPolicyChanged must be true when present.`);
  if (input.commentsPointToDocs !== undefined && input.commentsPointToDocs !== true)
    throw new UsageError(`--input ${path}: commentsPointToDocs must be true when present.`);
  if (input.siblingConventions !== undefined && input.siblingConventions !== true)
    throw new UsageError(`--input ${path}: siblingConventions must be true when present.`);
  if (input.rewrittenAssertions !== undefined && input.rewrittenAssertions !== true)
    throw new UsageError(`--input ${path}: rewrittenAssertions must be true when present.`);
  if (input.lockfileCheck !== undefined && input.lockfileCheck !== true)
    throw new UsageError(`--input ${path}: lockfileCheck must be true when present.`);
  if (input.linguistExclude !== undefined && input.linguistExclude !== true)
    throw new UsageError(`--input ${path}: linguistExclude must be true when present.`);
  if (input.adrDirs !== undefined) {
    const dirs: unknown = input.adrDirs;
    if (!Array.isArray(dirs) || dirs.length === 0 || dirs.some((d) => normalizeAdrDir(d) !== d))
      throw new UsageError(`--input ${path}: adrDirs must be a non-empty list of repository-relative directories with no trailing slash.`);
  }
  // In memory only (docs/formats): the head the agent reads is always the engine's own snapshot.
  if ("headDir" in input) throw new UsageError(`--input ${path} carries headDir, which a review input file never holds.`);
  if ("ownPrompt" in input) throw new UsageError(`--input ${path} carries ownPrompt, which a review input file never holds: use --prompt.`);
  return input as Omit<ReviewInput, "headDir">;
}

/** A pull request's address: `https://<host>/<owner>/<repo>/pull/<n>`, maybe with a path, query or fragment after it. */
const PULL_URL = /^https:\/\/[^\s<>]+\/pull\/\d+(?:[/?#][^\s<>]*)?$/;

/** What `--confidence <file>` reads: the title and description of the pull request being graded. */
export interface ConfidenceText {
  title: string;
  body: string;
  number?: number;
  url?: string;
}

/**
 * The `--confidence` file: `{ "title": string, "body": string, "number"?: number, "url"?: string }`,
 * the shape `gh pr view <n> --json title,body,number,url` prints (`url` is the pull request's
 * `https://…/pull/<n>` address). The body loses Wachiman's own block, as the pull request review's does.
 */
export function readConfidenceFile(path: string): ConfidenceText {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`--confidence ${path} is not JSON: ${error instanceof Error ? error.message : error}`);
  }
  const problems: string[] = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) problems.push("the file is not an object");
  else {
    const f = parsed as Record<string, unknown>;
    if (!isString(f.title)) problems.push("title");
    if (!isString(f.body)) problems.push("body");
    if (f.number !== undefined && !(typeof f.number === "number" && Number.isSafeInteger(f.number) && f.number > 0))
      problems.push("number");
    if (f.url !== undefined && !(isString(f.url) && PULL_URL.test(f.url))) problems.push("url");
  }
  if (problems.length > 0) throw new UsageError(`--confidence ${path} is missing or mistypes: ${problems.join(", ")}.`);
  const f = parsed as { title: string; body: string; number?: number; url?: string };
  return {
    title: f.title,
    body: stripBlock(f.body),
    ...(f.number !== undefined ? { number: f.number } : {}),
    ...(f.url !== undefined ? { url: f.url } : {}),
  };
}

/**
 * The committed change, given the pull request's text so the review can grade it. It stays a
 * `branch`: the stored run of `--history` must match the change `wachiman ask` rebuilds from git,
 * and only the title, body, number and repository address are what grading and its links read.
 */
export function withPullRequestText(input: ReviewInput, text: ConfidenceText): ReviewInput {
  const change = input.change;
  if (change.kind === "working-tree") throw new UsageError("--confidence grades a committed change, not a working tree.");
  const repoUrl = text.url?.replace(/\/pull\/\d+.*$/, "");
  return {
    ...input,
    change: {
      ...change,
      repository: { ...change.repository, ...(repoUrl ? { url: repoUrl } : {}) },
      title: text.title,
      description: text.body,
      ...(text.number !== undefined ? { identifier: `#${text.number}` } : {}),
    },
  };
}

/**
 * The PR Confidence block under a terminal or Markdown report; nothing when the run has no grade.
 * Its claims and reasons are model text, so every control character but the line break goes: a
 * terminal escape in a claim must not reach the developer's terminal.
 */
export function confidenceBlockOf(result: ReviewResult, today: string): string {
  if (!result.fidelity) return "";
  const url = result.change.repository.url;
  const block = renderBlock(result.fidelity, {
    reviewedCommit: result.change.head.sha,
    date: today,
    ...(url ? { permalinkBase: url } : {}),
  });
  return `\n${block.split("\n").map(withoutControl).join("\n")}\n`;
}

/** Exit code for a finished review (decision 8). */
export function exitCodeOf(result: ReviewResult) {
  const { stop, callsWithOutput } = result.execution;
  return stop === "complete" || stop === "quota" || callsWithOutput > 0 ? 0 : 1;
}

/**
 * The provider, with Ctrl-C turned into "stop the review": after an interrupted call every later
 * call fails at once, without starting `claude`, so the core winds down in milliseconds.
 */
export function interruptible(provider: ProviderAdapter, state: { interrupted: boolean }): ProviderAdapter {
  return {
    name: provider.name,
    auth: provider.auth,
    preflight: () => provider.preflight(),
    modelLabel: () => provider.modelLabel(),
    leaksSecret: (texts) => provider.leaksSecret(texts),
    ...(provider.setEffort ? { setEffort: (effort: Effort) => provider.setEffort!(effort) } : {}),
    run: async (request) => {
      if (state.interrupted) throw new InterruptedError("the review was interrupted");
      try {
        return await provider.run(request);
      } catch (error) {
        if (error instanceof InterruptedError) state.interrupted = true;
        throw error;
      }
    },
  };
}

const short = (sha: string) => sha.slice(0, 7);
/** The start line of the `commit` and `from` modes: "the empty tree (a root commit)" or the short sha. */
const startText = (refs: LocalRefs) => (refs.baseRef === EMPTY_TREE_LABEL ? `${EMPTY_TREE_LABEL} (a root commit)` : short(refs.mergeBase));

export interface LocalEvalMode {
  instructionsOverride?: "none" | "base" | { files: InstructionFile[] };
  memoryOverride?: "off" | "base" | MemorySource;
  settingsOverride?: "base" | { settings: RepoSettings };
}

export interface LocalResultInfo {
  result: ReviewResult;
  resolvedConfig: EngineConfig;
  actualProviders: { primary: string; verifier?: string; squadSpecialist?: string; k9?: Record<string, string> };
  exitCode: number;
}

/** Seams for tests: the `claude` probes of the confirmation, and the provider factory. */
export interface LocalDeps {
  spawn?: SpawnFn;
  getProvider?: typeof defaultGetProvider;
  /** What the usage log says was spent today (UTC), for `WACHIMAN_LOCAL_DAILY_BUDGET_USD`; undefined when unreadable. Tests pass their own. */
  spentToday?: (env: Record<string, string | undefined>) => Promise<number | undefined>;
  evalMode?: LocalEvalMode;
  onResult?: (info: LocalResultInfo) => void;
}

/** What a local command settles before any call: the settings, the account and the providers. */
export interface LocalSession {
  config: ReturnType<typeof loadConfig>;
  profile: ResolvedProfile["profile"];
  profileNote?: string;
  provider: ProviderAdapter;
  verifier?: ProviderAdapter;
  /** Configured run-level quota fallback, absent on a fallback rerun or when not configured. */
  fallback?: StoredFallback;
  squadSpecialist?: { provider: ProviderAdapter; model: string; callTimeoutS?: number };
  k9Providers?: ReadonlyMap<string, { provider: ProviderAdapter; limits: CallLimits; effortExplicit?: true }>;
  /** Set by Ctrl-C: every later call then fails at once. */
  state: { interrupted: boolean };
}

/**
 * `config` with the model and the effort the repository's `.wachiman.yml` sets where nothing explicit
 * did. The file is read at the commit the instruction files are read at (`localSettingsCommit`),
 * never from the working tree or the head, for the same reason as in Actions: the change under
 * review cannot choose what it is reviewed under. One stderr line says when the file decided. A
 * broken file at that commit is ignored with a warning and the run continues on the environment and
 * the defaults, so the change that fixes it can be reviewed.
 */
export function withLocalSettings(
  config: EngineConfig,
  repoDir: string,
  scope: SettingsScope,
  stderr: (line: string) => void,
  resolved?: ResolvedRefs,
  settingsOverride?: RepoSettings,
): EngineConfig {
  if (!wantsRepoSettings(config)) return resolveModelDefaults(config);
  if (settingsOverride !== undefined) {
    const where = "the eval settings override";
    const next = applyRepoSettings(config, settingsOverride, { where, warn: stderr, local: true });
    const note = fileSettingsNote(next, where);
    if (note) stderr(`settings: ${note}`);
    return next;
  }
  const sha = localSettingsCommit(repoDir, scope, undefined, resolved);
  if (sha === undefined) return resolveModelDefaults(config);
  const where = `${scope.inputBase !== undefined ? "the input's base" : scope.workingTree ? "HEAD" : "the merge-base"} ${short(sha)}`;
  let settings: RepoSettings | undefined;
  try {
    settings = localRepoSettings(repoDir, sha);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr(ignoredSettingsNote(error.message, where));
    return resolveModelDefaults(config);
  }
  if (!settings) return resolveModelDefaults(config);
  const next = applyRepoSettings(config, settings, { where, warn: stderr, local: true });
  const note = fileSettingsNote(next, where);
  if (note) stderr(`settings: ${note}`);
  return next;
}

/** How one adapter is built for the primary role or an auxiliary one. */
export interface LocalAdapterSpec {
  provider: ProviderName;
  model: string;
  effort: Effort;
  claude?: { configDir?: string; binary?: string };
  signInHome?: string;
  opencodeAuth?: OpencodeAuth;
}

/** Strictly typed construction of any local provider adapter; notes and model-family checks stay in the session opener. */
export function buildLocalProviderAdapter(
  spec: LocalAdapterSpec,
  config: EngineConfig,
  deps: LocalDeps,
  state: { interrupted: boolean },
  opencodePreflightCache?: { value?: OpencodePreflightCache },
): ProviderAdapter {
  const make = deps.getProvider ?? defaultGetProvider;
  const auth: OpencodeAuth = spec.provider === "opencode" ? (spec.opencodeAuth ?? "subscription") : "subscription";
  const opencodeModel = spec.provider === "opencode" ? opencodeBaseModel(spec.model, auth) : undefined;
  const needsPriceOverride =
    spec.provider === config.provider &&
    (opencodeModel !== undefined
      ? opencodeModel === opencodeBaseModel(config.model, auth) || !Object.hasOwn(OPENCODE_PRICES, opencodeModel)
      : spec.provider === "codex"
        ? spec.model === config.model || !Object.hasOwn(CODEX_PRICES, spec.model)
        : true);
  const common = {
    ...config,
    model: spec.model,
    effort: spec.effort,
    pricePerMTok: needsPriceOverride ? config.pricePerMTok : undefined,
    dryRun: false,
    auth,
    ...(spec.provider === "opencode" && opencodePreflightCache ? { opencodePreflightCache } : {}),
  };
  const adapter =
    spec.provider === "claude-code"
      ? make("claude-code", {
          ...common,
          ...(spec.claude?.configDir !== undefined ? { configDir: spec.claude.configDir } : {}),
          ...(spec.claude?.binary !== undefined ? { binary: spec.claude.binary } : {}),
        })
      : spec.provider === "codex"
        ? make("codex", { ...common, ...(spec.signInHome !== undefined ? { signInHome: spec.signInHome } : {}) })
        : make(spec.provider, common);
  return interruptible(adapter, state);
}

function adapterSpec(
  provider: ProviderName,
  model: string,
  effort: Effort,
  env: Record<string, string | undefined>,
  claude: LocalClaudeAccount | undefined,
  opencodeAuth: OpencodeAuth | undefined,
): LocalAdapterSpec {
  return {
    provider,
    model,
    effort,
    ...(provider === "claude-code" && claude
      ? {
          claude: {
            ...(claude.configDir !== undefined ? { configDir: claude.configDir } : {}),
            ...(claude.binary !== undefined ? { binary: claude.binary } : {}),
          },
        }
      : {}),
    ...(provider === "codex" ? { signInHome: codexSignInHome(env) } : {}),
    ...(provider === "opencode" && opencodeAuth !== undefined ? { opencodeAuth } : {}),
  };
}

/** A fresh primary provider for runLocal's one quota rerun: `fallback` is already resolved to concrete values. */
export interface LocalFallbackRun {
  provider: ProviderName;
  model: string;
  effort: Effort;
  /** The failed primary provider: a stored role pinned to it stays registered for this rerun. */
  previousProvider: ProviderName;
}

export interface LocalClaudeAccount {
  profile: ResolvedProfile["profile"];
  profileNote?: string;
  configDir?: string;
  binary?: string;
}

/** The credential of a local run: the single active provider auth, `mixed` when active roles differ, or undefined when none records one. */
export function runCredentialOf(parts: {
  provider: { auth?: string };
  verifier?: { auth?: string };
  squadSpecialist?: { provider: { auth?: string } };
  k9Providers?: ReadonlyMap<string, { provider: { auth?: string } }>;
}): string | undefined {
  const auths = new Set<string>();
  for (const auth of [parts.provider.auth, parts.verifier?.auth, parts.squadSpecialist?.provider.auth]) {
    if (auth !== undefined) auths.add(auth);
  }
  for (const entry of parts.k9Providers?.values() ?? []) {
    if (entry.provider.auth !== undefined) auths.add(entry.provider.auth);
  }
  if (auths.size === 0) return undefined;
  return auths.size === 1 ? [...auths][0] : "mixed";
}

/** The Claude Code account checks: nothing in the reviewed repository takes part; a refusal or bad profile is exit 2. */
export function resolveLocalClaudeAccount(
  p: { profile?: string; stderr: (line: string) => void },
  env: Record<string, string | undefined>,
  repoDir: string,
  deps: LocalDeps,
): LocalClaudeAccount {
  if (env.ANTHROPIC_API_KEY) throw new UsageError(SUBSCRIPTION_KEY_REFUSAL);
  const home = wachimanHome(env);
  const stored = readConfig(home);
  if (stored.kind === "corrupt") throw new UsageError(`${stored.path} is corrupt (${stored.problem}); fix or remove it.`);
  const accounts = stored.kind === "ok" ? stored.config : undefined;
  const bindingKey = accounts && Object.keys(accounts.projects).length > 0 ? repositoryKey(repoDir).key : undefined;
  const resolution = resolveProfile({
    flag: p.profile,
    binding: bindingKey !== undefined && Object.hasOwn(accounts!.projects, bindingKey) ? accounts!.projects[bindingKey] : undefined,
    env: { WACHIMAN_PROFILE: env.WACHIMAN_PROFILE },
    config: accounts,
    managedDirExists: (name) => existsSync(profileDir(name, home)),
    home,
  });
  if (!resolution.ok) throw new UsageError(failureText(resolution.failure));
  const { resolved } = resolution;
  p.stderr(profileLine(resolved));
  const { profile } = resolved;
  let configDir: string | undefined;
  let profileNote: string | undefined;
  if (profile.kind === "managed") {
    configDir = profile.configDir;
    const found = inspectIsolatedProfile(configDir);
    if (found.length > 0) throw populatedProfileError(configDir, found);
    profileNote = `${configDir}, a Claude Code profile that holds only a sign-in`;
  } else if (profile.kind === "external") {
    configDir = profile.configDir;
    profileNote = `${profile.name}, an external Claude Code profile (${configDir}); its plugins are untested and could reach the review`;
  }
  const confirmation = confirmProfile(resolved, env, deps.spawn);
  if (!confirmation.ok) throw new UsageError(`${confirmation.problem} Fix: ${confirmation.fix}.`);
  return {
    profile,
    ...(profileNote !== undefined ? { profileNote } : {}),
    ...(configDir !== undefined ? { configDir } : {}),
    ...(profile.kind === "external" && profile.binary !== undefined ? { binary: profile.binary } : {}),
  };
}

function providerKeyNote(
  provider: ProviderName,
  env: Record<string, string | undefined>,
  stderr: (line: string) => void,
  opencodeAuth: OpencodeAuth | undefined,
): void {
  if (provider === "codex" && (env.OPENAI_API_KEY || env.CODEX_API_KEY)) {
    stderr("note: OPENAI_API_KEY or CODEX_API_KEY is set and is not used: the local review runs on your signed-in `codex`.");
  } else if (provider === "antigravity" && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)) {
    stderr("note: GEMINI_API_KEY or GOOGLE_API_KEY is set and is not used: the local review runs on your signed-in `agy`.");
  } else if (provider === "opencode" && env.OPENCODE_API_KEY && opencodeAuth !== "api-key") {
    stderr("note: OPENCODE_API_KEY is set and is not used: the local review runs on your signed-in `opencode`.");
  } else if (provider === "opencode-free" && env.OPENCODE_API_KEY) {
    stderr("note: OPENCODE_API_KEY is set and is not used: opencode-free runs zero-login on OpenCode's free tier.");
  }
}

function providerLine(
  provider: ProviderName,
  env: Record<string, string | undefined>,
  stderr: (line: string) => void,
  opencodeAuth: OpencodeAuth | undefined,
): void {
  if (provider === "codex") stderr(`provider: codex, signed in through ${codexSignInHome(env)}/auth.json`);
  else if (provider === "antigravity") stderr("provider: antigravity, on your signed-in `agy`");
  else if (provider === "opencode") {
    stderr(
      opencodeAuth === "api-key"
        ? "provider: opencode, on OPENCODE_API_KEY (WACHIMAN_OPENCODE_AUTH=api-key)"
        : "provider: opencode, on your signed-in `opencode`",
    );
  } else if (provider === "opencode-free") {
    stderr("provider: opencode-free, on OpenCode's free tier (no login required, isolated per call)");
  }
}

function assertVerifierModel(provider: ProviderName, config: EngineConfig): void {
  if (!config.verify) return;
  const model = config.verifierModel;
  const label = config.verifierModelSource === "home" ? "config.json roles.verifier.model" : "WACHIMAN_VERIFIER_MODEL";
  const crossProvider = config.verifierProvider !== undefined;
  if (crossProvider) checkRoleModel(label, provider, model);
  // A default verifier follows the primary model (accepted as written) or the provider default; an explicit verifier model must not be another provider's model.
  if (provider === "codex" && config.verifierModelSource !== "default" && !isKnownCodexModel(model) && isIncompatibleCodexModel(model)) {
    throw new UsageError(`--verify on Codex needs ${label} set to a Codex model, such as gpt-6.1-sol: the verifier model is ${model}.`);
  }
  if (provider === "antigravity" && (isKnownClaudeModel(model) || /^(gpt|o[1-9])(-|$)/i.test(model))) {
    throw new UsageError(
      `--verify on Antigravity needs ${label} set to a Gemini model, such as gemini-4-neon: the verifier model is ${model}.`,
    );
  }
  if (provider === "opencode" && !model.includes("/") && (isKnownClaudeModel(model) || /^(gpt|o[1-9])(-|$)/i.test(model))) {
    throw new UsageError(
      `--verify on OpenCode needs ${label} set to an OpenCode model, such as opencode-go/deepseek-v4.1-flash: the verifier model is ${model}.`,
    );
  }
  if (provider === "opencode-free" && !isFreeModelSlug(model)) {
    throw new UsageError(
      `--verify on OpenCode Free needs ${label} set to an OpenCode free model, such as opencode/deepseek-v4.1-flash-free: the verifier model is ${model}.`,
    );
  }
  if (crossProvider) assertModelUsable(label, provider, model, config.opencodeAuth);
}

/** Explicit role models fit their provider; the Claude Code exception is documented in docs/configuration.md (`verifier_model`). */
function assertModelUsable(role: string, provider: ProviderName, model: string, opencodeAuth?: OpencodeAuth): void {
  if (provider === "claude-code") return;
  if (provider === "codex") {
    if (!isKnownCodexModel(model) && isIncompatibleCodexModel(model)) {
      const skipped = skippedFileModel(provider, model, opencodeAuth);
      throw new UsageError(`${role} "${model}" is not usable with ${provider}: ${skipped}.`);
    }
    return;
  }
  const skipped = skippedFileModel(provider, model, opencodeAuth);
  if (skipped !== undefined) throw new UsageError(`${role} "${model}" is not usable with ${provider}: ${skipped}.`);
}

function assertRoleModel(role: string, provider: ProviderName, model: string, opencodeAuth?: OpencodeAuth): void {
  checkRoleModel(role, provider, model);
  assertModelUsable(role, provider, model, opencodeAuth);
}

function reportAuxiliaryUnavailable(
  role: string,
  provider: ProviderName,
  error: unknown,
  config: EngineConfig,
  degradeText: string,
  stderr: (line: string) => void,
): void {
  if (error instanceof UsageError) throw error;
  const detail = error instanceof Error ? error.message : String(error);
  if (config.onProviderUnavailable === "fail") {
    throw new UsageError(`${role} on ${provider} is unavailable: ${detail}.`);
  }
  stderr(`warning: ${role} on ${provider} is unavailable (${detail}); ${degradeText}.`);
}

function k9Limits(config: EngineConfig, setting: K9ProviderSetting): CallLimits {
  const base = callTimeoutForProvider(config, setting.provider);
  return {
    maxTurns: config.maxTurns,
    callTimeoutS: setting.provider === "codex" ? Math.min(base, K9_CODEX_CALL_TIMEOUT_S) : base,
    model: setting.model,
    trigger: config.trigger,
  };
}

function squadRuns(config: EngineConfig): boolean {
  return config.adaptiveSquad && (k9UnitsFor(config.lenses).length === 0 || config.expSquadWithLenses);
}

function roleProvidersOf(config: EngineConfig, reviewRoles: boolean): ProviderName[] {
  if (!reviewRoles) return [];
  const providers: ProviderName[] = [];
  if (config.verify) providers.push((config.verifierProvider ?? config.provider) as ProviderName);
  if (squadRuns(config) && config.squadSpecialist) providers.push(config.squadSpecialist.provider);
  for (const setting of Object.values(config.k9Providers ?? {})) providers.push(setting.provider);
  return providers;
}

/**
 * The settings, the account (docs/features/accounts.md), the subscription-mode provider and, with `--verify`, the
 * verifier, all checked before any call. Nothing in the reviewed repository takes part: a corrupt
 * store, a value that resolves to nothing, or a profile that does not confirm is a usage error.
 */
export function openLocalSession(p: {
  profile?: string;
  verify: boolean | undefined;
  /** `--context-graph` / `--no-context-graph`: over `WACHIMAN_CONTEXT_GRAPH` and `.wachiman.yml`. */
  contextGraph?: boolean;
  /** `--ranker`: over `WACHIMAN_RANKER`; never from `.wachiman.yml`. */
  ranker?: RankerSetting;
  repoDir: string;
  env: Record<string, string | undefined>;
  stderr: (line: string) => void;
  deps: LocalDeps;
  /** The scope flags: they decide the commit whose `.wachiman.yml` is read (the one the instruction files are read at). */
  scope?: SettingsScope;
  /** Receives the refs the settings commit was resolved from; pass the same box to `localScopeInput` as `refs`. */
  resolved?: ResolvedRefs;
  /** Only `wachiman local` runs auxiliary review roles, so only it opens cross-provider verifier, squad and K9 roles. */
  reviewRoles?: boolean;
  /** Set only by runLocal's one quota rerun: this session's primary is the configured fallback, never falling back again. */
  fallbackRun?: LocalFallbackRun;
}): LocalSession {
  const { env, repoDir, deps } = p;
  const reviewRoles = p.reviewRoles === true;
  const evalMode = deps.evalMode !== undefined;
  // Non-review sessions tolerate a bad config home; see docs/features/accounts.md ("Gotchas").
  const storedConfig = (() => {
    try {
      // Structural only: role routing reads shape, not Claude profile references, which `resolveLocalClaudeAccount` checks when needed.
      const stored = readConfig(wachimanHome(env), undefined, { structural: true });
      if (reviewRoles && stored.kind === "corrupt")
        throw new UsageError(`${stored.path} is corrupt (${stored.problem}); fix or remove it.`);
      return stored.kind === "ok" ? stored.config : undefined;
    } catch (error) {
      if (reviewRoles || !(error instanceof UsageError)) throw error;
      return undefined;
    }
  })();
  const storedRolesPresent = storedConfig?.roles !== undefined && Object.keys(storedConfig.roles).length > 0;
  const roleEnvNames = [
    "WACHIMAN_VERIFIER_PROVIDER",
    "WACHIMAN_SQUAD_SPECIALIST_PROVIDER",
    "WACHIMAN_SQUAD_SPECIALIST_MODEL",
    "WACHIMAN_SQUAD_SPECIALIST_EFFORT",
    "WACHIMAN_K9_PROVIDERS",
  ] as const;
  if (!reviewRoles && (roleEnvNames.some((name) => (env[name] ?? "").trim() !== "") || storedRolesPresent)) {
    p.stderr("note: cross-provider review roles are not used here: they run only in wachiman local.");
  }
  const configEnv = reviewRoles
    ? env
    : Object.fromEntries(Object.entries(env).filter(([name]) => !(roleEnvNames as readonly string[]).includes(name)));
  const fallbackRun = p.fallbackRun;
  const primaryScopedRoleModel = (name: string) =>
    (name === "WACHIMAN_VERIFIER_MODEL" && (configEnv.WACHIMAN_VERIFIER_PROVIDER ?? "").trim() === "") ||
    (name === "WACHIMAN_SQUAD_SPECIALIST_MODEL" && (configEnv.WACHIMAN_SQUAD_SPECIALIST_PROVIDER ?? "").trim() === "");
  const fallbackEnv =
    fallbackRun === undefined
      ? configEnv
      : Object.fromEntries(
          Object.entries(configEnv).filter(([name]) => name !== "WACHIMAN_PRICE_PER_MTOK" && !primaryScopedRoleModel(name)),
        );
  const loadEnv =
    fallbackRun === undefined
      ? fallbackEnv
      : { ...fallbackEnv, WACHIMAN_PROVIDER: fallbackRun.provider, WACHIMAN_MODEL: fallbackRun.model, WACHIMAN_EFFORT: fallbackRun.effort };
  const warnings: string[] = [];
  const verifierFromConfig = !evalMode && reviewRoles && !verifierRoleInEnv(loadEnv) && storedConfig?.roles?.verifier !== undefined;
  const fromEnv = loadConfig(loadEnv, (line) => warnings.push(line), {
    local: true,
    ...(verifierFromConfig ? { verifierFromConfig: true } : {}),
  });
  const rolesStoredConfig = evalMode
    ? undefined
    : fallbackRun !== undefined && fallbackRun.previousProvider !== fallbackRun.provider && storedConfig !== undefined
      ? { ...storedConfig, providers: [...new Set([...(storedConfig.providers ?? []), fallbackRun.previousProvider])] }
      : storedConfig;
  const resolvedRoles: ResolvedLocalRoles = reviewRoles
    ? resolveLocalRoles({ envConfig: fromEnv, storedConfig: rolesStoredConfig })
    : { config: fromEnv };
  for (const line of warnings) {
    if (resolvedRoles.config.verify && line.startsWith("Verification stays off:")) continue;
    p.stderr(line);
  }
  const fallback = evalMode || fallbackRun !== undefined ? undefined : resolvedRoles.fallback;
  // `--verify` / `--no-verify` before the file is read: the file's `verifier_model` is read only for a run that verifies.
  const resolvedBase: EngineConfig = p.verify === undefined ? resolvedRoles.config : { ...resolvedRoles.config, verify: p.verify };
  const baseConfig: EngineConfig = evalMode ? { ...resolvedBase, onProviderUnavailable: "fail" } : resolvedBase;
  const settingsOverride =
    deps.evalMode?.settingsOverride !== undefined && deps.evalMode.settingsOverride !== "base"
      ? deps.evalMode.settingsOverride.settings
      : undefined;
  const roleProviders = roleProvidersOf(baseConfig, reviewRoles);
  const profileFlag =
    fallbackRun !== undefined && fallbackRun.provider !== "claude-code" && !roleProviders.includes("claude-code") ? undefined : p.profile;
  const kind = localProviderAllowed(baseConfig.provider, env, { ...p, profile: profileFlag, roleProviders });
  const loaded = withRankerFlag(
    withLocalSettings(withContextGraphFlag(baseConfig, p.contextGraph), repoDir, p.scope ?? {}, p.stderr, p.resolved, settingsOverride),
    p.ranker,
  );
  // A person ran it: no automatic ceiling (decision 14).
  let config: EngineConfig = {
    ...loaded,
    trigger: undefined,
    verify: p.verify ?? loaded.verify,
  };
  // The model is final here (docs/features/patrol.md, "One reader").
  config = resolveModelDefaults(config);
  if (evalMode) config = { ...config, onProviderUnavailable: "fail" };
  const primaryProvider = config.provider as ProviderName;
  const verifierRoleProvider: ProviderName | undefined = config.verify
    ? ((config.verifierProvider ?? config.provider) as ProviderName)
    : undefined;
  const squadRole = squadRuns(config) ? config.squadSpecialist : undefined;
  const k9Role = config.k9Providers;
  const envOverrides = envRoleOverrides(fromEnv);
  if (verifierRoleProvider) assertVerifierModel(verifierRoleProvider, config);
  if (squadRole) {
    const label = envOverrides.squadSpecialist
      ? "WACHIMAN_SQUAD_SPECIALIST_MODEL"
      : storedConfig?.roles?.squadSpecialist
        ? "config.json roles.squadSpecialist.model"
        : "WACHIMAN_SQUAD_SPECIALIST_MODEL";
    assertRoleModel(label, squadRole.provider, squadRole.model, config.opencodeAuth);
  }
  for (const [unit, setting] of Object.entries(k9Role ?? {})) {
    const label =
      !envOverrides.k9 && storedConfig?.roles?.k9 && Object.hasOwn(storedConfig.roles.k9, unit)
        ? `config.json roles.k9.${unit}.model`
        : `WACHIMAN_K9_PROVIDERS unit "${unit}"`;
    assertRoleModel(label, setting.provider, setting.model, config.opencodeAuth);
  }
  const claudeNeeded =
    primaryProvider === "claude-code" ||
    verifierRoleProvider === "claude-code" ||
    squadRole?.provider === "claude-code" ||
    Object.values(k9Role ?? {}).some((setting) => setting.provider === "claude-code");
  const claude = claudeNeeded ? resolveLocalClaudeAccount(p, env, repoDir, deps) : undefined;
  const state = { interrupted: false };
  const usedProviders = new Set<ProviderName>([primaryProvider]);
  if (verifierRoleProvider) usedProviders.add(verifierRoleProvider);
  if (squadRole) usedProviders.add(squadRole.provider);
  for (const setting of Object.values(k9Role ?? {})) usedProviders.add(setting.provider);
  for (const providerName of usedProviders) providerKeyNote(providerName, env, p.stderr, config.opencodeAuth);
  providerLine(primaryProvider, env, p.stderr, config.opencodeAuth);
  const profile = claude?.profile ?? { kind: "default" as const };
  const profileNote =
    kind === "claude-code"
      ? claude?.profileNote
      : kind === "codex"
        ? "your signed-in `codex` (its sign-in only, lent to a fresh Codex home for each call)"
        : kind === "antigravity"
          ? "your signed-in `agy` (its sign-in only: no API key is read from the environment)"
          : kind === "opencode-free"
            ? "OpenCode free tier via `opencode` (zero-login, isolated scratch home per call, no API key or subscription read)"
            : config.opencodeAuth === "api-key"
              ? "your OPENCODE_API_KEY (api-key mode; isolated scratch data and state directories)"
              : "your signed-in `opencode` (its sign-in only: no API key is read from the environment)";

  const opencodePreflightCache: { value?: OpencodePreflightCache } = {};
  const provider = buildLocalProviderAdapter(
    adapterSpec(primaryProvider, config.model, config.effort, env, claude, config.opencodeAuth),
    config,
    deps,
    state,
    opencodePreflightCache,
  );
  provider.preflight();

  // The verifier is its own adapter on its own model and effort (default medium; override with WACHIMAN_VERIFIER_EFFORT).
  let verifier: ProviderAdapter | undefined;
  let actualVerifierProvider = verifierRoleProvider;
  if (verifierRoleProvider) {
    const spec = adapterSpec(verifierRoleProvider, config.verifierModel, config.verifierEffort, env, claude, config.opencodeAuth);
    if (verifierRoleProvider === primaryProvider) {
      const built = buildLocalProviderAdapter(spec, config, deps, state, opencodePreflightCache);
      built.preflight();
      verifier = built;
    } else {
      try {
        const built = buildLocalProviderAdapter(spec, config, deps, state, opencodePreflightCache);
        built.preflight();
        verifier = built;
      } catch (error) {
        reportAuxiliaryUnavailable("verifier", verifierRoleProvider, error, config, `running the verifier on ${primaryProvider}`, p.stderr);
        const fallbackModel = DEFAULT_VERIFIER_MODELS[primaryProvider] ?? config.model;
        const rebuilt = buildLocalProviderAdapter(
          adapterSpec(primaryProvider, fallbackModel, config.verifierEffort, env, claude, config.opencodeAuth),
          config,
          deps,
          state,
          opencodePreflightCache,
        );
        rebuilt.preflight();
        verifier = rebuilt;
        actualVerifierProvider = primaryProvider;
        config = { ...config, verifierProvider: undefined, verifierModel: fallbackModel, verifierModelSource: "default" };
      }
    }
  }

  let squadSpecialist: LocalSession["squadSpecialist"];
  if (squadRole) {
    try {
      const built = buildLocalProviderAdapter(
        adapterSpec(squadRole.provider, squadRole.model, squadRole.effort ?? config.effort, env, claude, config.opencodeAuth),
        config,
        deps,
        state,
        opencodePreflightCache,
      );
      built.preflight();
      squadSpecialist = { provider: built, model: squadRole.model, callTimeoutS: callTimeoutForProvider(config, squadRole.provider) };
    } catch (error) {
      reportAuxiliaryUnavailable("squad specialist", squadRole.provider, error, config, `specialists run on ${primaryProvider}`, p.stderr);
      config = { ...config, squadSpecialist: undefined, squadSpecialistEffortExplicit: undefined };
    }
  }

  let k9Providers: LocalSession["k9Providers"];
  if (k9Role) {
    const map = new Map<string, { provider: ProviderAdapter; limits: CallLimits; effortExplicit?: true }>();
    for (const [unit, setting] of Object.entries(k9Role)) {
      try {
        const built = buildLocalProviderAdapter(
          adapterSpec(setting.provider, setting.model, setting.effort ?? config.effort, env, claude, config.opencodeAuth),
          config,
          deps,
          state,
          opencodePreflightCache,
        );
        built.preflight();
        const entry: { provider: ProviderAdapter; limits: CallLimits; effortExplicit?: true } = {
          provider: built,
          limits: k9Limits(config, setting),
        };
        if (setting.effort !== undefined) entry.effortExplicit = true;
        map.set(unit, entry);
      } catch (error) {
        reportAuxiliaryUnavailable(`k9 unit ${unit}`, setting.provider, error, config, `it runs on ${primaryProvider}`, p.stderr);
      }
    }
    k9Providers = map;
    if (map.size > 0) {
      const summary = [...map.entries()].map(([unit, entry]) => `${unit} on ${entry.provider.name} (${entry.limits.model})`).join(", ");
      p.stderr(`k9 providers: ${summary}${config.lenses === undefined ? "; they run only when WACHIMAN_LENSES selects K9 units" : ""}`);
    }
  }

  const roleNotes: string[] = [];
  if (verifier && actualVerifierProvider && actualVerifierProvider !== primaryProvider) {
    roleNotes.push(`verifier on ${actualVerifierProvider} (${config.verifierModel})`);
  }
  if (squadSpecialist && squadRole && squadRole.provider !== primaryProvider) {
    roleNotes.push(`squad specialist on ${squadRole.provider} (${squadSpecialist.model})`);
  }
  for (const [unit, setting] of Object.entries(k9Role ?? {})) {
    if (k9Providers?.has(unit) && setting.provider !== primaryProvider) {
      roleNotes.push(`k9 ${unit} on ${setting.provider} (${setting.model})`);
    }
  }
  if (roleNotes.length > 0) p.stderr(`roles: ${roleNotes.join(", ")}`);

  return {
    config,
    profile,
    profileNote,
    provider,
    verifier,
    ...(fallback !== undefined ? { fallback } : {}),
    squadSpecialist,
    k9Providers,
    state,
  };
}

/** The most seconds one K9 call on Codex may take (docs/features/codex-provider.md). A lower `WACHIMAN_CALL_TIMEOUT_S` still wins. */
export const K9_CODEX_CALL_TIMEOUT_S = 300;

/**
 * The switch that opened `local` on the signed-in `codex` while it was experimental (docs/features/local-codex.md). Since v2.0.0
 * `WACHIMAN_PROVIDER=codex` needs no switch; a script that still sets this keeps working and nothing reads it.
 */
export const LOCAL_CODEX_SWITCH = "WACHIMAN_EXP_LOCAL_CODEX";

/**
 * Which adapter this local run uses; a refused provider, or a `--profile` on an adapter that has none, throws
 * (docs/features/local-codex.md, docs/providers/antigravity.md).
 */
export function localProviderAllowed(
  provider: string,
  _env: Record<string, string | undefined>,
  p: { profile?: string; roleProviders?: readonly string[] },
): "claude-code" | "codex" | "antigravity" | "opencode" | "opencode-free" {
  if (provider === "claude-code") return "claude-code";
  if (provider !== "codex" && provider !== "antigravity" && provider !== "opencode" && provider !== "opencode-free") {
    throw new UsageError(
      `WACHIMAN_PROVIDER=${provider}: the local review runs on Claude Code, your signed-in \`claude\`, or on Codex, your signed-in \`codex\`, or on Antigravity, your signed-in \`agy\`, or on OpenCode, your signed-in \`opencode\`, or on OpenCode Free (\`opencode-free\`).`,
    );
  }
  if (p.profile !== undefined && !p.roleProviders?.includes("claude-code")) {
    if (provider === "opencode-free") {
      throw new UsageError(
        "--profile names a Claude Code account; the local review on OpenCode Free runs zero-login on `opencode` and takes no profile.",
      );
    }
    const [signedIn, cli] =
      provider === "codex" ? ["Codex", "codex"] : provider === "antigravity" ? ["Antigravity", "agy"] : ["OpenCode", "opencode"];
    const modeNote =
      provider === "opencode"
        ? "; WACHIMAN_OPENCODE_AUTH=api-key uses OPENCODE_API_KEY instead of a sign-in and also takes no profile"
        : "";
    throw new UsageError(
      `--profile names a Claude Code account; the local review on ${signedIn} runs on your signed-in \`${cli}\` and takes no profile${modeNote}.`,
    );
  }
  return provider;
}

/** True when this local run uses Codex; a refused provider throws (docs/features/local-codex.md). */
export function localCodexAllowed(provider: string, env: Record<string, string | undefined>, p: { profile?: string }): boolean {
  return localProviderAllowed(provider, env, p) === "codex";
}

/**
 * `effort: auto` (src/adaptive-effort.ts): picks the effort of the review and of the verifier from the files the
 * review reads, tells the adapters already built, and logs the choice. A config that is not `auto` is returned as it was.
 * The verifier keeps an effort `WACHIMAN_VERIFIER_EFFORT` named.
 */
export function applyAdaptiveEffort(
  config: EngineConfig,
  files: readonly ReviewFile[],
  pathRules: readonly PathRule[] | undefined,
  adapters: {
    provider: ProviderAdapter;
    verifier?: ProviderAdapter;
    squadSpecialist?: LocalSession["squadSpecialist"];
    k9Providers?: LocalSession["k9Providers"];
  },
  stderr: (line: string) => void,
): EngineConfig {
  if (!config.effortAuto) return config;
  const decision = resolveAdaptiveEffort(files, pathRules);
  const { effortAuto: _resolved, ...rest } = config;
  const specialistEffortExplicit = config.squadSpecialistEffortExplicit === true;
  const squadSpecialist =
    config.squadSpecialist && !specialistEffortExplicit ? { ...config.squadSpecialist, effort: decision.effort } : config.squadSpecialist;
  const next: EngineConfig = {
    ...rest,
    effort: decision.effort,
    verifierEffort: config.verifierEffortExplicit ? config.verifierEffort : decision.verifierEffort,
    ...(squadSpecialist !== undefined ? { squadSpecialist } : {}),
  };
  adapters.provider.setEffort?.(next.effort);
  adapters.verifier?.setEffort?.(next.verifierEffort);
  if (!specialistEffortExplicit) adapters.squadSpecialist?.provider.setEffort?.(next.effort);
  for (const { provider, effortExplicit } of adapters.k9Providers?.values() ?? []) {
    if (!effortExplicit) provider.setEffort?.(next.effort);
  }
  stderr(`effort: ${next.effort} (auto: ${decision.reason})${config.verify ? `; verifier effort: ${next.verifierEffort}` : ""}`);
  return next;
}

/**
 * The change the scope flags select (docs/features/local-review.md): the tracked working tree with
 * `--working-tree`, else the committed range. The input reads from a snapshot of the head; `release`
 * removes it, and the caller runs it once the change is no longer read.
 */
export function localScopeInput(p: {
  repoDir: string;
  workingTree?: "staged" | "all";
  base?: string;
  commit?: string;
  from?: string;
  maxDepth?: number;
  paths: string[];
  log: (line: string) => void;
  warn: (line: string) => void;
  /** The refs `openLocalSession` already resolved for these same flags (its `resolved.refs`), so they are not resolved twice. */
  refs?: LocalRefs;
  /** True for `wachiman ask`: it is not a review, so a missing `.wachiman.yml` gets no notice. */
  quietMissingSettings?: boolean;
  prompt?: OwnPromptSetting;
  instructionsOverride?: "none" | { files: InstructionFile[] };
  settingsOverride?: RepoSettings;
}): { input: ReviewInput; release: () => void; refs?: LocalRefs } {
  if (p.workingTree) {
    const built = workingTreeInput({
      repoDir: p.repoDir,
      mode: p.workingTree,
      paths: p.paths,
      log: p.log,
      warn: p.warn,
      quietMissingSettings: p.quietMissingSettings,
      prompt: p.prompt,
    });
    p.log(`mode: working tree (${p.workingTree})`);
    p.log(`base: HEAD (${short(built.input.change.base.sha)})`);
    p.log(`tree: ${short(built.input.change.head.sha)}`);
    return { input: built.input, release: built.release };
  }
  const maxDepth = p.maxDepth ?? DEFAULT_MAX_DEPTH;
  const built = buildLocalInput({
    repoDir: p.repoDir,
    base: p.base,
    commit: p.commit,
    from: p.from,
    maxDepth,
    paths: p.paths,
    log: p.log,
    warn: p.warn,
    refs: p.refs,
    quietMissingSettings: p.quietMissingSettings,
    prompt: p.prompt,
    ...(p.instructionsOverride !== undefined ? { instructionsOverride: p.instructionsOverride } : {}),
    ...(p.settingsOverride !== undefined ? { settingsOverride: p.settingsOverride } : {}),
  });
  const { refs } = built;
  const commits = `${refs.depth} commit${refs.depth === 1 ? "" : "s"}`;
  const max = `(max ${maxDepth})`;
  if (refs.mode?.kind === "commit") {
    p.log(`mode: one commit (${short(refs.mode.rev)})${refs.mode.merge ? ", a merge commit: first parent" : ""}`);
    p.log(`start: ${startText(refs)}`);
    p.log(`depth: ${commits}`);
    p.log(`head: ${short(refs.headSha)}`);
  } else if (refs.mode?.kind === "from") {
    p.log(`mode: from ${short(refs.mode.rev)} to HEAD`);
    p.log(`start: ${startText(refs)}`);
    p.log(`depth: ${commits} ${max}`);
    p.log(`head: ${refs.headRef} (${short(refs.headSha)})`);
  } else {
    p.log(`base: ${refs.baseRef} (${short(refs.baseSha)})`);
    p.log(`merge-base: ${short(refs.mergeBase)}`);
    p.log(`depth: ${commits} ${max}`);
    p.log(`head: ${refs.headRef} (${short(refs.headSha)})`);
  }
  return { input: built.input, release: () => removeSnapshot(built.snapshotDir), refs };
}

/**
 * The one warning a local run prints when its estimate is above `budget_usd` (docs/features/room-gate.md, How it works step 7;
 * `size_gate_usd` has no effect), or null. Local runs are never refused: the run continues and
 * stops at its budget.
 */
export function sizeWarning(estimate: ReviewEstimate, budgetUsd: number, model: string, roomUsd = budgetUsd): string | null {
  if (estimate.usd <= roomUsd) return null;
  const above =
    roomUsd < budgetUsd
      ? `above the $${roomUsd.toFixed(2)} the batches get out of this run's budget, $${budgetUsd.toFixed(2)} (WACHIMAN_BUDGET_USD), once the verifier and memory reserves are taken`
      : `above this run's budget, $${budgetUsd.toFixed(2)} (WACHIMAN_BUDGET_USD)`;
  const terms =
    estimate.callsPerBatch === undefined && estimate.ownPromptCalls === undefined
      ? `${estimate.batches} batches × $${estimate.perBatchUsd.toFixed(2)}`
      : estimateTerms(estimate);
  return `warning: reviewing all of this would cost about $${estimate.usd.toFixed(2)} at API prices (${terms} for ${model}), ${above}. Local runs are never refused; this one continues and stops at that budget, so the review may be partial. Raise WACHIMAN_BUDGET_USD to cover the estimate, or review less.`;
}

interface LocalAttemptOutcome {
  stop?: ReviewResult["execution"]["stop"];
  fallback?: StoredFallback;
  primaryProvider?: ProviderName;
  effort?: Effort;
  /** Set once the attempt wrote its report (stdout or --output). */
  reportWritten?: true;
  resultInfo?: LocalResultInfo;
}

async function runLocalAttempt(
  args: LocalArgs,
  repoDir: string,
  env: Record<string, string | undefined>,
  io: {
    stdout: (text: string) => void;
    stderr: (line: string) => void;
    engineVersion: string;
  },
  deps: LocalDeps,
  context: UsageContext | undefined,
  fallbackRun: LocalFallbackRun | undefined,
  outcome: LocalAttemptOutcome,
): Promise<number> {
  if (args.modeNotice !== undefined) io.stderr(`warning: --mode: ${args.modeNotice}.`);
  const fileInput = args.input === undefined ? undefined : readInputFile(args.input);
  // Read before any session is opened, so a malformed file stops the run before anything is paid for.
  const confidenceText = args.confidence === undefined ? undefined : readConfidenceFile(args.confidence);
  if ((args.workingTree || fileInput?.change.kind === "working-tree") && args.resultVersion === 1) {
    throw new UsageError("Working-tree reviews require --result-version 2; a tree is not a commit.");
  }
  // Off unless asked for (docs/features/history.md): without this, nothing below touches ~/.wachiman/history.
  // A bad WACHIMAN_HISTORY_DAYS stops here, before any call is paid for.
  const evalMode = deps.evalMode !== undefined;
  const history = evalMode ? { ...historySettings({}, false), enabled: false } : historySettings(env, args.history);
  const home = wachimanHome(env);
  // The mode is decided before anything is built or paid for, so its exit-2 rules (a --sibling with no mode, a flag
  // with no workspace, a --sibling that is not a member) stop the run here. Without the flag and without a per-user
  // default of `on` this reads at most the per-user file: no manifest and no sibling.
  const distributed = decideDistributed({
    flag: evalMode && args.distributedRepo !== true ? false : args.distributedRepo,
    siblings: args.siblings ?? [],
    repoDir,
    home,
    git: spawnGit,
    warn: (line) => io.stderr(withoutControl(line)),
  });
  if (distributed.on) {
    io.stderr(
      distributed.reason === "default"
        ? `distributed-repo: on (default from ${homeRelative(distributed.defaultFile!)})`
        : "distributed-repo: on (--distributed-repo)",
    );
  }
  const resolved: ResolvedRefs = {};
  const {
    config: loadedConfig,
    profile,
    profileNote,
    provider,
    verifier,
    fallback,
    squadSpecialist,
    k9Providers,
    state,
  } = openLocalSession({
    profile: args.profile,
    verify: args.verify,
    contextGraph: args.contextGraph,
    ranker: args.ranker,
    repoDir,
    env,
    stderr: io.stderr,
    deps,
    resolved,
    reviewRoles: true,
    ...(fallbackRun !== undefined ? { fallbackRun } : {}),
    scope: {
      workingTree: args.workingTree,
      base: args.base,
      commit: args.commit,
      from: args.from,
      maxDepth: args.maxDepth,
      inputBase: fileInput?.change.base.sha,
    },
  });
  const credential = runCredentialOf({ provider, verifier, squadSpecialist, k9Providers });

  const refusal = webFetchRefusal(args, provider.name, env);
  if (refusal !== undefined) throw new UsageError(refusal);
  if (args.allowWebFetch) io.stderr("web fetch: enabled (--allow-web-fetch; read-only spec lookups, local only)");
  // `--exec` is the only way to set `config.exec`; the CI entry point never parses the flag.
  let config = args.exec ? { ...loadedConfig, exec: true as const } : loadedConfig;
  if (args.exec && config.provider !== "claude-code") {
    throw new UsageError(`--exec needs the claude-code provider: ${config.provider} cannot limit the commands it runs.`);
  }
  if (config.localDailyBudgetUsd !== undefined) {
    const spent = await (deps.spentToday ?? spentTodayUsd)(env);
    if (spent === undefined) {
      io.stderr(
        "warning: WACHIMAN_LOCAL_DAILY_BUDGET_USD is set but the usage log could not be read, so today's spend is unknown; reviewing anyway.",
      );
    } else if (spent >= config.localDailyBudgetUsd) {
      io.stderr(
        `wachiman: the daily budget is spent: about $${spent.toFixed(2)} today (UTC) against WACHIMAN_LOCAL_DAILY_BUDGET_USD=$${config.localDailyBudgetUsd}. Nothing was run. Raise it, unset it, or try again after 00:00 UTC.`,
      );
      return 3;
    } else {
      io.stderr(`daily budget: about $${spent.toFixed(2)} of $${config.localDailyBudgetUsd} spent today (UTC)`);
    }
  }

  // Spec, "How a run is recorded", step 1, "Off the start-up path".
  const usageRepoDir = context?.command === "eval" && context.repoDir ? context.repoDir : repoDir;
  const usageOpening = openUsageRun(env, io.stderr, undefined, usageRepoDir);
  let release: (() => void) | undefined;
  // The sibling snapshots of a distributed-repo run; removed with the head snapshot, on every way out.
  let releaseSiblings: (() => void) | undefined;
  const onSigint = () => {
    state.interrupted = true;
  };
  process.on("SIGINT", onSigint);
  // Set once the report is written; sent in `finally`, after the SIGINT handler is gone so Ctrl-C works during the send.
  let report: (() => TelemetryRun) | undefined;
  try {
    let input: ReviewInput;
    if (args.input === undefined) {
      const instructionsOverride =
        deps.evalMode?.instructionsOverride !== undefined && deps.evalMode.instructionsOverride !== "base"
          ? deps.evalMode.instructionsOverride
          : undefined;
      const settingsOverride =
        deps.evalMode?.settingsOverride !== undefined && deps.evalMode.settingsOverride !== "base"
          ? deps.evalMode.settingsOverride.settings
          : undefined;
      const scope = localScopeInput({
        repoDir,
        workingTree: args.workingTree,
        base: args.base,
        commit: args.commit,
        from: args.from,
        maxDepth: args.maxDepth,
        paths: args.paths,
        log: io.stderr,
        warn: io.stderr,
        refs: resolved.refs,
        prompt: args.prompt,
        ...(instructionsOverride !== undefined ? { instructionsOverride } : {}),
        ...(settingsOverride !== undefined ? { settingsOverride } : {}),
      });
      input = scope.input;
      release = scope.release;
      if (scope.refs !== undefined) resolved.refs = scope.refs;
    } else {
      const fromFile = fileInput!;
      const head = fromFile.change.head.sha;
      if (
        fromFile.change.kind !== "working-tree" &&
        spawnGit(["cat-file", "-e", `${head}^{commit}`], {
          cwd: repoDir,
          timeoutMs: 60_000,
        }).status !== 0
      ) {
        throw new UsageError(`The input's head ${short(head)} is not a commit in ${repoDir}; pass the clone that has it with --repo-dir.`);
      }
      const snapshot =
        fromFile.change.kind === "working-tree"
          ? { ...snapshotWorkingTree(repoDir, head), missing: [], extra: [] }
          : snapshotHead(repoDir, head);
      release = () => removeSnapshot(snapshot.dir);
      warnSnapshotDifferences(snapshot, io.stderr);
      input = {
        ...fromFile,
        headDir: snapshot.dir,
        ...(args.prompt
          ? { ownPrompt: loadOwnPrompt(args.prompt, { kind: "working-tree" }, workingTreeReader(repoDir, args.prompt.file)) }
          : {}),
      };
      io.stderr(`head: ${short(head)}`);
    }
    if (confidenceText) {
      input = withPullRequestText(input, confidenceText);
      io.stderr(
        `confidence: on (graded against ${confidenceText.number !== undefined ? `pull request #${confidenceText.number}` : "the pull request"} in ${args.confidence})`,
      );
    }
    if (args.exec) {
      // The consent rule (docs/features/local-review.md), before any model call: the commands run code from these commits.
      checkExecConsent(repoDir, input.change.base.sha, input.change.head.sha, args.trustHead === true, spawnGit);
      io.stderr(
        `exec: on (the repro unit may run ${EXEC_ALLOWED_BASH_PATTERNS.length} kinds of test command on a copy of the head; ${args.trustHead ? "--trust-head: commit authors not checked" : "every commit is yours"})`,
      );
    }
    const filtered = filterFiles(input.files, [...DEFAULT_EXCLUDE, ...config.exclude], input.scope);
    // `review.linguist_exclude`: the marks come from the base of the range, never from the head's `.gitattributes`;
    // a local run never fetches.
    const marked = input.linguistExclude
      ? linguistExcluded(
          filtered.kept.map((f) => f.filename),
          { repoDir, baseSha: input.change.base.sha, log: io.stderr },
        )
      : new Set<string>();
    const kept = filtered.kept.filter((f) => !marked.has(f.filename));
    const dropped = [...filtered.dropped, ...filtered.kept.filter((f) => marked.has(f.filename))];
    const batches = planReview(
      kept,
      {
        maxLines: config.batchLines,
        maxChars: config.batchChars,
      },
      config.expCodeFirst && input.ownPrompt?.runs !== "instead",
      input.pathRules,
    );
    io.stderr(`files: ${kept.length} (${dropped.length} excluded)`);
    io.stderr(`batches: ${batches.length}`);
    // Strip binaries before sizing the change and before selecting memory, as the Actions path does (docs/features/repository-memory.md).
    const reviewable = splitUnreviewable(kept, input.headDir).reviewable;
    config = applyAdaptiveEffort(
      config,
      reviewable,
      input.pathRules,
      { provider, verifier, ...(squadSpecialist ? { squadSpecialist } : {}), k9Providers },
      io.stderr,
    );
    outcome.primaryProvider = config.provider as ProviderName;
    outcome.effort = config.effort;
    outcome.fallback = fallback;
    io.stderr(
      config.verify
        ? `verify: on (${config.verifierModel}, reserve $${Math.min(config.verifyBudgetUsd, config.budgetUsd / 2).toFixed(2)})`
        : "verify: off",
    );

    // The workspace: which contracts this change applies and which sibling snapshots to read for them. Never fetches.
    let siblingContext: DistributedContext | undefined;
    if (distributed.on) {
      const prepared = prepareDistributed(distributed, {
        files: kept,
        headSha: input.change.head.sha,
        siblings: args.siblings ?? [],
        warn: (line) => io.stderr(withoutControl(line)),
      });
      releaseSiblings = prepared.release;
      siblingContext = prepared.context;
      // A result that carries siblings or applied contracts has no /1 (the label and the siblings have no place there). Known here, before any call.
      if (args.resultVersion === 1 && (siblingContext.siblings.length > 0 || siblingContext.contracts.length > 0))
        throw new UsageError(NO_V1_DISTRIBUTED);
      for (const line of distributedLines(prepared.context)) io.stderr(line);
    }

    const memoryOverride = deps.evalMode?.memoryOverride;
    if (args.noMemory) io.stderr("memory: off (--no-memory)");
    else if (memoryOverride === "off") io.stderr("memory: off (eval)");
    // The developer's personal memory for this repository (keyed by `origin`) is loaded after it, on the laptop only.
    const memory =
      args.noMemory || memoryOverride === "off"
        ? undefined
        : localMemory(
            repoDir,
            input.change.base.sha,
            reviewable.map((f) => f.filename),
            io.stderr,
            spawnGit,
            evalMode ? undefined : personalSourceFor(home, repoDir, spawnGit, io.stderr),
            typeof memoryOverride === "object" ? memoryOverride : undefined,
          );
    // The room is what `reviewChange` gives the batches: the budget less the verifier and memory-match reserves.
    const room = batchRoom(
      config.budgetUsd,
      config.verify ? { budgetUsd: config.verifyBudgetUsd } : undefined,
      planExceptions(
        memory,
        touchedPathsOf(input.files),
        reviewable.map((f) => f.filename),
      ),
    );
    const warning = sizeWarning(estimateFor(kept, config, input.pathRules, input.ownPrompt), config.budgetUsd, config.model, room);
    if (warning) io.stderr(warning);
    const usage = await usageOpening;
    const round = context?.command === "loop" ? context.round : undefined;
    const recorder = usage.begin(
      runStartOf({
        command: deps.evalMode ? "eval" : (context?.command ?? "local"),
        ...(round !== undefined ? { round } : {}),
        repoDir: usageRepoDir,
        input,
        refs: resolved.refs,
        config,
        provider,
        engineVersion: io.engineVersion,
      }),
    );
    const result = await reviewChange(
      input,
      {
        ...reviewOptionsOf(
          config,
          config.budgetUsd,
          config.provider === "claude-code" && profile.kind === "managed" ? "isolated" : "default",
          true,
        ),
        ...(config.readDeps
          ? {
              readDeps: {
                localRepoDir: repoDir,
                goModCache: goModCacheOf(env),
                cargoHome: cargoHomeOf(env),
                ...(env.VIRTUAL_ENV ? { virtualEnv: env.VIRTUAL_ENV } : {}),
              },
            }
          : {}),
        ...(marked.size > 0 ? { excludePaths: marked } : {}),
        ...(memory ? { memory } : {}),
        ...(siblingContext ? { distributed: siblingContext } : {}),
        ...(args.allowWebFetch ? { allowWebFetch: true } : {}),
        // PR Confidence: only with `--confidence`, and with the claims budget the pull request review uses. Nothing is posted.
        ...(confidenceText ? { confidence: { budgetUsd: CLAIMS_BUDGET_USD } } : {}),
      },
      {
        provider,
        ...(verifier ? { verifier } : {}),
        ...(squadSpecialist ? { squadSpecialist } : {}),
        ...(k9Providers ? { k9Providers } : {}),
        // The verifier reads the code before the change too; made once, only when there is something to check.
        ...(verifier
          ? {
              baseSnapshot: () => {
                const base =
                  input.change.kind === "working-tree"
                    ? snapshotWorkingTree(repoDir, `${input.change.base.sha}^{tree}`)
                    : snapshotHead(repoDir, input.change.base.sha);
                return {
                  dir: base.dir,
                  release: () => removeSnapshot(base.dir),
                };
              },
            }
          : {}),
        log: io.stderr,
        warn: io.stderr,
        engineVersion: io.engineVersion,
        ...(recorder ? { usage: recorder } : {}),
        ...(config.ranker === "jev" ? { ranker: { key: env.TYPESAFE_API_KEY || undefined, url: config.rankerUrl, repoDir } } : {}),
      },
    );
    if (!state.interrupted) outcome.stop = result.execution.stop;
    const actualProviders: LocalResultInfo["actualProviders"] = {
      primary: provider.name,
      ...(verifier ? { verifier: verifier.name } : {}),
      ...(squadSpecialist ? { squadSpecialist: squadSpecialist.provider.name } : {}),
      ...(k9Providers && k9Providers.size > 0
        ? { k9: Object.fromEntries([...k9Providers].map(([unit, entry]) => [unit, entry.provider.name])) }
        : {}),
    };
    outcome.resultInfo = {
      result,
      resolvedConfig: config,
      actualProviders,
      exitCode: state.interrupted ? 130 : exitCodeOf(result),
    };
    usage.end(state.interrupted ? { state: "failed", stop: "interrupted" } : runEndOf(result, input, exitCodeOf(result)));
    if (state.interrupted) {
      io.stderr("Interrupted: the review stopped and its snapshot was removed.");
      return 130;
    }
    // The laptop's record of which memory entries a review used (`memory check` suggests archiving the unused). It lives in the history store, so it is written only when history is on (docs/features/history.md); it never leaves the laptop and never fails a review.
    if (memory && history.enabled) {
      try {
        recordMemoryUse(
          home,
          repositoryKey(repoDir).key,
          entriesUsed(
            memory,
            reviewable.map((f) => f.filename),
            result.muted ?? [],
          ),
          new Date().toISOString().slice(0, 10),
        );
      } catch (error) {
        io.stderr(`memory: this run's use of memory was not recorded (${error instanceof Error ? error.message : error})`);
      }
    }
    // After the review and before the snapshot goes: the cited lines are read from it.
    let annotation: HistoryAnnotation | undefined;
    if (history.enabled) {
      try {
        annotation = saveRun({
          root: historyRoot(home),
          repoDir,
          input,
          result,
          engineVersion: io.engineVersion,
          days: history.days,
          ...(usage.runId() !== undefined ? { usageRunId: usage.runId() } : {}),
          credential,
          warn: io.stderr,
        });
      } catch (error) {
        io.stderr(`history: this run was not saved (${error instanceof Error ? error.message : error})`);
      }
    }
    if (annotation && args.format === "json") {
      io.stderr(thisRunText(result, annotation));
      io.stderr(sinceLastRunText(annotation));
    }
    const settingsFrom = {
      model: config.modelSource === "file",
      effort: config.effortSource === "file",
      mode: config.modeSource === "file",
    };
    const text =
      args.format === "json"
        ? renderJson(
            result,
            args.resultVersion ?? 2,
            // docs/features/review-loop.md: with history on, a `/2` finding names itself by the id `history --verdict` takes.
            annotation ? result.findings.map((_, i) => annotation!.byIndex.get(i)?.id) : undefined,
          )
        : args.format === "markdown"
          ? renderMarkdown(result, { profileNote, history: annotation, settingsFrom, auth: credential })
          : renderTerminal(result, {
              profileNote,
              settingsFrom,
              agentPrompt: args.agentPrompt,
              history: annotation,
              auth: credential,
            });
    // JSON carries the grade as `fidelity`; the other formats show the block the pull request would get.
    const shown = args.format === "json" ? text : text + confidenceBlockOf(result, new Date().toISOString().slice(0, 10));
    if (args.output !== undefined) {
      const path = resolve(args.output);
      writeFileSync(path, shown);
      io.stderr(`report: ${path}`);
    } else io.stdout(shown);
    outcome.reportWritten = true;
    // Only with a stored yes (src/telemetry/), never for an interrupted run; sent in `finally`, after the report is
    // written, so it can neither change it nor the exit code.
    if (!state.interrupted && !evalMode) report = () => runOfReview(result, kept);
    return exitCodeOf(result);
  } finally {
    process.off("SIGINT", onSigint);
    releaseSiblings?.();
    release?.();
    (await usageOpening).close();
    if (report !== undefined) await reportRun(report, { env, home: () => wachimanHome(env), version: io.engineVersion });
  }
}

/**
 * `wachiman local` with at most one run-level quota failover: when the primary stops at its usage
 * limit and `~/.wachiman/config.json` names a different `fallback`, the primary attempt's stdout
 * report is withheld (its usage and history stay recorded) and the review reruns once on a fresh
 * session for the fallback provider with its default model when unnamed and the primary's effort
 * unless `fallback.effort` sets one. If the fallback rerun cannot run or exits without a report
 * (other than an interrupt), the buffered primary report is printed instead with a warning naming
 * the cause.
 */
export async function runLocal(
  args: LocalArgs,
  repoDir: string,
  env: Record<string, string | undefined>,
  io: { stdout: (text: string) => void; stderr: (line: string) => void; engineVersion: string },
  deps: LocalDeps = {},
  context?: UsageContext,
): Promise<number> {
  const outcome: LocalAttemptOutcome = {};
  const buffered: string[] = [];
  const code = await runLocalAttempt(
    args,
    repoDir,
    env,
    { ...io, stdout: (text) => buffered.push(text) },
    deps,
    context,
    undefined,
    outcome,
  );
  const fallback = outcome.fallback;
  const primary = outcome.primaryProvider;
  const effort = fallback?.effort ?? outcome.effort;
  const fireResult = (info: LocalResultInfo | undefined) => {
    if (info !== undefined) deps.onResult?.(info);
  };
  if (
    deps.evalMode === undefined &&
    outcome.stop === "quota" &&
    fallback !== undefined &&
    primary !== undefined &&
    fallback.provider !== primary &&
    effort !== undefined
  ) {
    const model = fallback.model ?? DEFAULT_MODELS[fallback.provider];
    io.stderr(
      `warning: ${primary} stopped at its usage limit (quota); rerunning this review once on the configured fallback ${fallback.provider} (${model}, effort ${effort}) from ~/.wachiman/config.json.`,
    );
    const rerunOutcome: LocalAttemptOutcome = {};
    try {
      const rerunCode = await runLocalAttempt(
        args,
        repoDir,
        env,
        io,
        deps,
        context,
        { provider: fallback.provider, model, effort, previousProvider: primary },
        rerunOutcome,
      );
      if (!rerunOutcome.reportWritten && rerunCode !== 130) {
        io.stderr(
          `warning: the fallback ${fallback.provider} produced no report (exit ${rerunCode}); printing the partial ${primary} review.`,
        );
        for (const text of buffered) io.stdout(text);
      }
      fireResult(rerunOutcome.resultInfo ?? outcome.resultInfo);
      return rerunCode;
    } catch (error) {
      io.stderr(
        `warning: the fallback ${fallback.provider} could not run (${error instanceof Error ? error.message : String(error)}); returning the partial ${primary} review instead.`,
      );
      for (const text of buffered) io.stdout(text);
      fireResult(outcome.resultInfo);
      return code;
    }
  }
  for (const text of buffered) io.stdout(text);
  fireResult(outcome.resultInfo);
  return code;
}

const shortSha = (sha: string) => sha.slice(0, 7);

/** One stderr line per fact about the workspace of a distributed-repo run: the manifest, the contracts, each sibling. */
export function distributedLines(context: DistributedContext): string[] {
  const lines = [`workspace: ${plainText(context.manifestPath)} (this repository is ${plainText(context.reviewed)})`];
  if (context.contracts.length === 0) lines.push("distributed-repo: no workspace contract applied to this change");
  else lines.push(`contracts: ${context.contracts.map((c) => plainText(c.name)).join(", ")}`);
  for (const sibling of context.siblings) lines.push(siblingLine(sibling));
  return lines;
}

function siblingLine(s: ResolvedSibling): string {
  const member = plainText(s.member);
  const why =
    s.byHand && s.contracts.length === 0
      ? "added by hand"
      : `${s.byHand ? "added by hand, " : ""}for ${s.contracts.map(plainText).join(", ")}`;
  const rule = `${s.rule} (${s.ruleSource})`;
  if (s.status === "not-cloned" || s.status === "not-watched") return `sibling: ${member}, ${s.status}, rule ${rule}, ${why}`;
  if (s.status === "unreadable")
    return `sibling: ${member}, unreadable (${plainText(s.unreadable ?? "unknown reason")}), rule ${rule}, ${why}`;
  const read = s.readAs === s.rule ? `rule ${rule}` : `rule ${rule}, read as ${s.readAs}`;
  const age = s.fetchedAt ? `, last fetched ${plainText(s.fetchedAt)}` : "";
  const dirty = s.status === "uncommitted-not-read" ? ", uncommitted changes not read" : "";
  const fallback = s.fallback ? `, ${plainText(s.fallback)}` : "";
  return `sibling: ${member}, commit ${shortSha(s.sha!)}, ${s.paths.length} file${s.paths.length === 1 ? "" : "s"}, ${read}${age}${dirty}${fallback}, ${why}`;
}
