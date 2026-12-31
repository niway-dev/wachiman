/** The `WACHIMAN_*` settings, read once. */
import { DEFAULT_MODELS, PROVIDER_NAMES, type OpencodeAuth } from "./providers";
import { DEFAULT_OPENCODE_FREE_MODEL, OPENCODE_FREE_DEFAULT_TIMEOUT_S } from "./providers/opencode-free";
import { DEFAULT_MODE, K9_UNITS, REVIEW_MODES, parseMode, retiredModeNotice, type ReviewMode } from "./lenses";
import { EXP_PROMPT_VERSIONS, type ExpPromptVersion } from "./prompt-v2";
import { DEFAULT_CALL_TIMEOUT_S, DEFAULT_EFFORT, DEFAULT_MAX_TURNS, EFFORTS, type Effort } from "./providers/types";

export class UsageError extends Error {}

/**
 * Why a run started. `comment` is the operator's command; every other value (`opened`,
 * `ready_for_review`, `synchronize`, `thread`, …) is an automatic run and counts against
 * `autoBudgetUsd` (docs/features/spend-limits.md).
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
  /**
   * Total per review invocation, USD. An anti-runaway safety fuse (default 10), not the cost of a typical
   * review: Wachiman measures what each run spends, and the limit people steer by is `maxDailyRuns`.
   */
  budgetUsd: number;
  /**
   * `WACHIMAN_AUTO_BUDGET_USD`: the most all automatic runs on one pull request may spend
   * together (the first review, push reviews, thread runs), summed from the engine's own signed
   * footers. The operator's `comment` is not limited by it. Another safety fuse (default 20).
   */
  autoBudgetUsd: number;
  /**
   * `WACHIMAN_MAX_DAILY_RUNS`: the most automatic review runs of one repository per UTC day (default 20,
   * `0` is unlimited). Checked by the workflow job against the GitHub API with the job's own token; the
   * operator's `/wachiman review` and `--force` are not limited by it.
   */
  maxDailyRuns: number;
  /**
   * `WACHIMAN_LOCAL_DAILY_BUDGET_USD`: the usage log's spend per UTC day at which `wachiman local` refuses to start. The
   * sum covers every run the log holds on this machine (`local`, `loop` and `ask`, every repository), and only `local` checks it.
   * Unset means no cap.
   */
  localDailyBudgetUsd?: number;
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
  /** Set when `WACHIMAN_BATCH_BUDGET_USD` was set: an explicit limit wins over `ONE_READER_DEFAULTS`. */
  batchBudgetUsdExplicit?: true;
  answerBudgetUsd: number;
  batchLines: number;
  /** Set when `WACHIMAN_BATCH_LINES` was set: an explicit limit wins over `ONE_READER_DEFAULTS`. */
  batchLinesExplicit?: true;
  batchChars: number;
  /** Set when `WACHIMAN_BATCH_CHARS` was set: an explicit limit wins over `ONE_READER_DEFAULTS`. */
  batchCharsExplicit?: true;
  dryRun: boolean;
  /**
   * `WACHIMAN_FULL_REVIEW`: a dry run reviews the whole pull request, as if it had never been
   * reviewed, without reading the previous-review marker. Only together with `dryRun`.
   */
  fullReview: boolean;
  /** Why: docs/features/review-on-push.md. */
  expectedHead?: string;
  /**
   * `WACHIMAN_MODEL`, else `model` of the repository's `.wachiman.yml` (`applyRepoSettings`), else the
   * provider's default (`DEFAULT_MODELS`).
   */
  model: string;
  /** Where `model` came from. `loadConfig` sets `env` or `default`; `applyRepoSettings` may change `default` to `file`. */
  modelSource?: SettingSource;
  provider: string;
  /** `WACHIMAN_OPENCODE_AUTH`, local only: `api-key` opts into `OPENCODE_API_KEY` instead of the signed-in subscription. */
  opencodeAuth?: OpencodeAuth;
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
   * Set when the effort is `auto` (`WACHIMAN_EFFORT=auto`, `effort: auto` in `.wachiman.yml`, or no setting at all
   * with the Antigravity provider): `wachiman local` then picks `effort` and `verifierEffort` from the size and
   * risk of the diff (src/adaptive-effort.ts) once it has read it. Until then `effort` is `AUTO_PROVISIONAL_EFFORT`.
   */
  effortAuto?: true;
  /**
   * `WACHIMAN_MODE`, else `mode` of the repository's `.wachiman.yml` (`applyRepoSettings`), else
   * `patrol`. A command on one pull request (`/wachiman detective`) replaces it for that run.
   */
  mode: ReviewMode;
  /** `WACHIMAN_LENSES`: the undocumented research hook (docs/features/patrol.md) that runs K9 units beside patrol, to isolate what Patrol misses. Unset means none. */
  lenses?: string;
  /** Where `mode` came from, as for `modelSource`; `command` is set by the review that honours the command. */
  modeSource?: ModeSource;
  /**
   * `wachiman local --exec`: the `repro` K9 unit may run a bounded list of test commands (docs/exec.md).
   * Set only by `runLocal` after the consent check; `loadConfig` never sets it and no environment
   * variable or `.wachiman.yml` key can, so no CI path reaches it (repository-settings opt-in rule, SECURITY.md).
   */
  exec?: true;
  /**
   * `WACHIMAN_MAX_TURNS`: the most agent turns one provider call may take. Passed as
   * `--max-turns` (Claude Code); Codex has no equivalent and ignores it.
   */
  maxTurns: number;
  /** Set when `WACHIMAN_MAX_TURNS` was set: an explicit limit wins over `ONE_READER_DEFAULTS`. */
  maxTurnsExplicit?: true;
  /**
   * `WACHIMAN_CALL_TIMEOUT_S`: wall-clock limit on one provider call, in seconds. The call is
   * killed when it passes and ends as `timeout`.
   */
  callTimeoutS: number;
  /** Set when `WACHIMAN_CALL_TIMEOUT_S` was explicitly provided; cross-provider roles otherwise use their own provider default. */
  callTimeoutExplicit?: true;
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
   * `WACHIMAN_ASKERS`: who may ask a question (docs/features/ask.md, decision "The operator by default; write collaborators opt in"). `operator` (default): only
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
   * `info` before it is posted (docs/features/verify.md). On by default since v2; `0` or `false` turns it off.
   * A provider with no verifier model (`WACHIMAN_VERIFIER_MODEL`) runs without it unless it was asked for.
   */
  verify: boolean;
  /** Set when `WACHIMAN_VERIFY` named the switch; a configured verifier role may turn the default back on. */
  verifyExplicit?: true;
  /** `WACHIMAN_VERIFY_BUDGET_USD`: the verifier's reserve, taken out of `budgetUsd` (at most half of it). */
  verifyBudgetUsd: number;
  /**
   * `WACHIMAN_VERIFIER_MODEL`, else `verifier_model` of the repository's `.wachiman.yml` (`applyRepoSettings`), else
   * `DEFAULT_VERIFIER_MODEL`: the verifier's model; it runs at `verifierEffort`.
   */
  verifierModel: string;
  /** Where `verifierModel` came from, as for `modelSource`; `home` is `~/.wachiman/config.json` (`roles.verifier`), which `.wachiman.yml` never overrides. */
  verifierModelSource?: SettingSource | "home";
  /**
   * `WACHIMAN_VERIFY_MIN_SEVERITY`: the lowest severity the verifier is asked about. `consider` (the default) verifies every
   * finding above `info`; `fix` leaves the nits unverified, and `blocker` verifies only blockers. A finding below it is
   * posted as the reviewer wrote it, `unverified`.
   */
  verifyMinSeverity: VerifyMinSeverity;
  /**
   * `WACHIMAN_VERIFY_RISK_GATE`: when on (default), skip verifying high-confidence `consider` findings on changed
   * files when a PR has 4 or fewer findings (and `WACHIMAN_VERIFY_MIN_SEVERITY` is `consider`), saving Opus calls on routine nits.
   */
  verifyRiskGate: boolean;
  /** `WACHIMAN_VERIFIER_EFFORT`: reasoning effort for the verifier call (default `medium`, matching Opus high at ~22% lower cost). */
  verifierEffort: Effort;
  /** Set when `WACHIMAN_VERIFIER_EFFORT` named the verifier's effort: an `auto` effort then leaves it alone. */
  verifierEffortExplicit?: true;
  /**
   * `WACHIMAN_CONFIDENCE`: PR Confidence (docs/features/pr-confidence.md). A full review of a pull request lists the
   * claims in its title and body with one more small call, grades the change against them and
   * writes the grade into the description. Off by default; enabled only by `1` or `true`. Read by
   * the pull request review only: `wachiman local` ignores it, and grades a change only when
   * `--confidence <file>` gives it the pull request's title and body.
   */
  confidence: boolean;
  /**
   * `WACHIMAN_PRIORITY_TRIAL`: the A/B of the finding priority (docs/features/finding-priority.md). Each pull
   * request review gets the old Important/Nit word or the priority row, by a hash of the repository
   * and the pull request number, and the result records `arm`. On only with the exact value `1`;
   * off, every review shows the priority and records no arm. Local reviews never join the trial.
   */
  priorityTrial: boolean;
  /**
   * `WACHIMAN_MEMORY_PROPOSALS`: a thread reply may propose an entry for repository memory from the
   * operator's instruction (layer 5); the operator approves it with `/wachiman remember <id>`. On by
   * default since v2 (the version 2 defaults); `0` or `false` turns it off. Read by the thread-only run.
   */
  memoryProposals: boolean;
  /**
   * `WACHIMAN_RANKER` (`off` or `jev`): whether the optional finding ranker runs (docs/features/ranker.md, docs/features/ranker-service.md). Empty or unset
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
   * already on the PATH (docs/features/context-graph-lsp.md). `auto` is the default: a server starts only in the local review, on
   * the developer's own checkout, and never in CI. `on` starts one anywhere. It only matters when the graph is on.
   * Anything else is a usage error.
   */
  contextLsp: ContextLspSetting;
  /**
   * `WACHIMAN_CONTEXT_GRAPH` (`1`, `true`, `0`, `false`; unset means on): build the context graph once per review and
   * put it before every per-part block of the prompt (docs/features/context-graph.md, amended 2026-12-06). Precedence: `local --context-graph` /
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
   * packages the diff imports are resolved on disk and their paths are given to the model, read-only (repository-settings opt-in rule).
   * `0` or `false` turns it off. Outside `wachiman local` it has no effect; the CLI says so only when it is set on.
   */
  readDeps: boolean;
  /**
   * `WACHIMAN_ADAPTIVE_SQUAD` (`1`, `true`, `0`, `false`; unset means on, except off with the one-reader
   * default), with `WACHIMAN_EXP_LEAD` read as its older name when the first is unset: risk-aware adaptive escalation
   * for `patrol`, skipped when `WACHIMAN_LENSES` selects K9 units. After the review, a deterministic gate picks a tier
   * (light, standard or exhaustive) from the change's risk to the product; only a standard or exhaustive change gets
   * one lead call that may dispatch specialists, each asked one falsifiable question. Off, nothing runs and no prompt
   * changes.
   */
  adaptiveSquad: boolean;
  /** Set when `WACHIMAN_ADAPTIVE_SQUAD` or `WACHIMAN_EXP_LEAD` was set: that explicit value wins over `resolveModelDefaults`. */
  adaptiveSquadExplicit?: true;
  /** `WACHIMAN_LEAD_MAX_TASKS`: the most specialists one pull request may use, across all its batches (a positive integer, default 3, never more than 3). */
  leadMaxTasks: number;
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
   * `WACHIMAN_EXP_CONTRACT_HINTS` (`1`, `true`, `0`, `false`; unset means off): experimental. The batch evidence names
   * host-bridge calls and IPC channels with no match outside the batch, and a pure manifest check adds `<manifest-hints>`
   * (docs/features/context-graph.md, "Contract hints"). Off, extraction, selection and every prompt are what they were.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expContractHints: boolean;
  /**
   * `WACHIMAN_EXP_VERIFY_EVIDENCE` (`1`, `true`, `0`, `false`; unset means off): experimental. The verifier gets bounded head
   * snippets of the files and definitions a promoted question names as unchecked, and may refute it on a checked head line;
   * Patrol reads other parts before calling a claim unproven (docs/features/verify.md, "A promoted question's evidence").
   * Off, every prompt is what it was. Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expVerifyEvidence: boolean;
  /**
   * `WACHIMAN_EXP_QUESTIONS` (`1`, `true`, `0`, `false`; unset means off): experimental. Two more data-path questions
   * (`auth-trust-boundary`, `per-item-work`) are asked of batches whose added lines show their patterns
   * (docs/features/review-questions.md). Off, selection and every prompt are what they were.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expQuestions: boolean;
  /**
   * `WACHIMAN_EXP_CONTRACT_TRACE` (`1`, `true`, `0`, `false`; unset means off): experimental. The Patrol v2 prompt gains three bounded
   * rules: trace one value from its writer to its reader, read the real declaration behind a test's mock cast, and anchor on the code
   * line while listing sibling callers (docs/features/context-graph.md). Off, every prompt is what it was.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expContractTrace: boolean;
  /**
   * `WACHIMAN_EXP_ONE_READER` (`1`, `true`, `finder`, `code-first`, `0`, `false`; unset means off, except the finder default in
   * `resolveModelDefaults`): experimental. One call reads the whole change in four passes and reports its doubts with their confidence, in
   * place of 1,000-line batches with a hunk ledger. The squad and the verifier stay (docs/features/patrol.md). It also raises the defaults
   * in `ONE_READER_DEFAULTS`; an explicit value of any of them wins. Operator environment only; never read from `.wachiman.yml`. An
   * explicit `0` or `false` is the off switch, any other unknown value leaves it off, and so does `WACHIMAN_EXP_PROMPT=v1`.
   */
  expOneReader: boolean;
  /** Set when `WACHIMAN_EXP_ONE_READER` was non-empty: its explicit value (including `0` or an unknown one) wins over the model's default. */
  expOneReaderExplicit?: true;
  /**
   * `WACHIMAN_EXP_ONE_READER=finder` (today's five questions), or the default of the models in `asksFiveQuestionsByDefault`: the one
   * reader with `finderTask` (five questions, every doubt reported) in place of the four passes. It turns `expOneReader` on, with the same limits.
   */
  expFinder: boolean;
  /**
   * `WACHIMAN_EXP_ONE_READER=code-first`: experimental. The finder asks its five questions about the code files only; tests and prose are
   * supporting context with a short check of their own, and do not count towards a batch's size. It turns `expOneReader` and `expFinder` on.
   */
  expCodeFirst: boolean;
  /**
   * `WACHIMAN_EXP_ENCLOSING_CODE` (`1`, `true`, `0`, `false`; unset means off): experimental. Each review call's prompt also carries, for
   * every changed production file, the rest of the function around its changes (docs/features/patrol.md). Off, every prompt is what it was.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expEnclosingCode: boolean;
  /**
   * `WACHIMAN_EXP_SECOND_LOOK` (`1`, `true`, `0`, `false`; unset means off): experimental. Runs at most one targeted second-look call
   * after patrol when changed production code is large (>= 1,000 lines) or high-risk (>= 20 lines with a sensitive/concurrency signal),
   * and adds a compact whole-PR manifest to multi-batch prompts (docs/features/patrol.md). Off, every prompt and call count is unchanged.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expSecondLook: boolean;
  /**
   * `WACHIMAN_EXP_SECOND_LOOK_DEPS` (`1`, `true`, `0`, `false`; unset means off): experimental. Combines the targeted second look with
   * state-machine exit checks and conditional pinned dependency source verification (only when the PR adds, bumps, or starts importing a
   * dependency), deferring local read-only dependency directories out of the first pass into the second look (docs/features/patrol.md).
   * Off, every prompt and call count is unchanged. Operator environment only; never read from `.wachiman.yml`.
   */
  expSecondLookDeps: boolean;
  /**
   * `WACHIMAN_EXP_CALLEE_BODIES` (`1`, `true`, `0`, `false`; unset means off): experimental. Each review call's prompt also carries the
   * resolved bodies of functions called or replaced by the changed production lines, plus destructors/cleanup methods of handles used in
   * those changes, prioritising removed/replaced fragile calls first (docs/features/patrol.md). Off, every prompt is what it was.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expCalleeBodies: boolean;
  /**
   * `WACHIMAN_EXP_OBLIGATIONS` (`1`, `true`, `0`, `false`; unset means off): experimental. Four more data-path questions
   * (`effective-configuration`, `outcome-accounting`, `snapshot-freshness`, `error-channel-preservation`) that never escalate
   * the squad gate on their own, the `secret-redaction` question split into obligations with synthetic boundary witnesses,
   * an "Active obligations" list and two more claim rules in the Patrol v2 hunk ledger, and two more verifier rules
   * (docs/features/review-questions.md, "Obligations"). Off, selection and every prompt are what they were.
   * Operator environment only; never read from `.wachiman.yml`. Any other value leaves it off.
   */
  expObligations: boolean;
  /**
   * `WACHIMAN_EXP_PROMPT` (`v1` or `v2`; unset or empty means `v2`): Patrol v2 is the lean adversarial prompt plus the
   * checked hunk ledger. `v1` is the rollback to the pre-2.0 prompt without the ledger. Operator environment only; never
   * read from `.wachiman.yml`. Any other value is a usage error.
   */
  expPrompt?: ExpPromptVersion;
  /**
   * `WACHIMAN_K9_PROVIDERS`, read only by `wachiman local` (`loadConfig` with `local: true`): the K9
   * units that run on another provider, keyed by unit id. Absent: every unit runs on the
   * primary provider. Set in a CI run, it is refused.
   */
  k9Providers?: Record<string, K9ProviderSetting>;
  /** `WACHIMAN_VERIFIER_PROVIDER`, local only: the verifier's provider; absent means the primary provider. */
  verifierProvider?: ProviderName;
  /** `WACHIMAN_SQUAD_SPECIALIST_*`, local only: the adaptive squad's specialist provider, model and effort. */
  squadSpecialist?: RoleProviderSetting;
  /** Set when `WACHIMAN_SQUAD_SPECIALIST_MODEL` named the specialist's model: a same-provider specialist otherwise follows the primary. */
  squadSpecialistModelExplicit?: true;
  /** Set when `WACHIMAN_SQUAD_SPECIALIST_EFFORT` named the specialist's effort: an `auto` effort then leaves it alone. */
  squadSpecialistEffortExplicit?: true;
  /** `WACHIMAN_EXP_SQUAD_WITH_LENSES`: the adaptive squad runs beside `WACHIMAN_LENSES` K9 units when set. */
  expSquadWithLenses: boolean;
}

export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface RoleProviderSetting {
  provider: ProviderName;
  model: string;
  effort?: Effort;
}

export const MODEL_SLUG_PATTERN = /^[A-Za-z0-9._/#-]+$/;

/** Whether `model` is a shape-valid role slug for `provider`: `#variant` only for `opencode`. */
export function roleModelAllowed(provider: ProviderName, model: string): boolean {
  return MODEL_SLUG_PATTERN.test(model) && (provider === "opencode" || !model.includes("#"));
}

export interface K9ProviderSetting {
  provider: ProviderName;
  model: string;
  /** An explicit K9 unit effort from `config.json roles.k9`; absent for env units. */
  effort?: Effort;
}

export const K9_PROVIDERS_ENV = "WACHIMAN_K9_PROVIDERS";

export const DEFAULT_CONTEXT_GRAPH_BYTES = 24 * 1024;

/**
 * The money settings below are anti-runaway safety fuses, not the cost of a typical review (docs/features/spend-limits.md): Wachiman
 * measures every run, and the limit people steer by is the daily one.
 */
export const DEFAULT_BUDGET_USD = 10;
export const DEFAULT_AUTO_BUDGET_USD = 20;
export const DEFAULT_BATCH_BUDGET_USD = 1.5;
export const DEFAULT_BATCH_LINES = 1000;
export const DEFAULT_BATCH_CHARS = 140000;
/**
 * The defaults `WACHIMAN_EXP_ONE_READER` raises (and the one-reader default raises), so that one call can hold a large change and finish it.
 * Of the 168 pull requests of the Validation Bench, 158 fit whole in these limits and 134 in the ordinary ones. The timeout stays under the
 * job's 30 minutes.
 */
export const ONE_READER_DEFAULTS = { batchLines: 5000, batchChars: 400000, batchBudgetUsd: 5, maxTurns: 80, callTimeoutS: 1500 } as const;
/** Automatic review runs of one repository per UTC day; `0` is unlimited. */
export const DEFAULT_MAX_DAILY_RUNS = 20;

/** The most specialists one pull request may use when `WACHIMAN_LEAD_MAX_TASKS` is unset. */
export const DEFAULT_LEAD_MAX_TASKS = 3;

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
export const DEFAULT_VERIFIER_MODEL = "claude-sonnet-5-5";
/** The default verifier model for each provider that has one. */
export const DEFAULT_VERIFIER_MODELS: Partial<Record<(typeof PROVIDER_NAMES)[number], string>> = {
  "claude-code": DEFAULT_VERIFIER_MODEL,
  codex: "gpt-6.1-sol",
  antigravity: "gemini-4-neon",
  opencode: "opencode-go/deepseek-v4.1-flash",
  "opencode-free": DEFAULT_OPENCODE_FREE_MODEL,
};
/** What `effort` holds before an `auto` effort is resolved against the diff; never what a call runs on unless nothing resolved it. */
export const AUTO_PROVISIONAL_EFFORT: Effort = "medium";
/** `WACHIMAN_EFFORT` and `effort:` in `.wachiman.yml` take this besides the efforts: pick the effort from the diff (src/adaptive-effort.ts). */
export const EFFORT_AUTO = "auto";

const CLAUDE_OPUS_ID = /^(claude-)?opus(-|$)/i;
/** Whether `model` is a Claude Opus model id (`claude-opus-5-5`) or the bare `opus` alias the engine accepts. */
export const isClaudeOpusModel = (model: string) => CLAUDE_OPUS_ID.test(model.trim());

const CLAUDE_SONNET_5_6_ID = /^(claude-)?sonnet-5-6(?!\d)/i;
/**
 * The Claude models that review with the five questions unless the operator says otherwise. Sonnet is named by version: 5.5 failed the
 * trial 5.6 passed, and the bare `sonnet` alias is whichever Sonnet the installed Claude Code picks (docs/features/patrol.md, "Decisions").
 */
export const asksFiveQuestionsByDefault = (model: string) => isClaudeOpusModel(model) || CLAUDE_SONNET_5_6_ID.test(model.trim());

/**
 * Applies or removes the five-questions default (docs/features/patrol.md, "One reader"). Pure and idempotent; call it
 * wherever `config.model` becomes final.
 */
export function resolveModelDefaults(config: EngineConfig): EngineConfig {
  if (config.expOneReaderExplicit) return config;
  const fiveQuestions =
    config.provider === "claude-code" &&
    asksFiveQuestionsByDefault(config.model) &&
    config.expPrompt !== "v1" &&
    config.lenses === undefined;
  const providerTimeoutDefault = DEFAULT_CALL_TIMEOUTS_S[config.provider as keyof typeof DEFAULT_CALL_TIMEOUTS_S] ?? DEFAULT_CALL_TIMEOUT_S;
  return {
    ...config,
    expOneReader: fiveQuestions,
    expFinder: fiveQuestions,
    expCodeFirst: false,
    adaptiveSquad: config.adaptiveSquadExplicit ? config.adaptiveSquad : !fiveQuestions,
    batchLines: config.batchLinesExplicit ? config.batchLines : fiveQuestions ? ONE_READER_DEFAULTS.batchLines : DEFAULT_BATCH_LINES,
    batchChars: config.batchCharsExplicit ? config.batchChars : fiveQuestions ? ONE_READER_DEFAULTS.batchChars : DEFAULT_BATCH_CHARS,
    batchBudgetUsd: config.batchBudgetUsdExplicit
      ? config.batchBudgetUsd
      : fiveQuestions
        ? ONE_READER_DEFAULTS.batchBudgetUsd
        : DEFAULT_BATCH_BUDGET_USD,
    maxTurns: config.maxTurnsExplicit ? config.maxTurns : fiveQuestions ? ONE_READER_DEFAULTS.maxTurns : DEFAULT_MAX_TURNS,
    callTimeoutS: config.callTimeoutExplicit
      ? config.callTimeoutS
      : fiveQuestions
        ? Math.max(providerTimeoutDefault, ONE_READER_DEFAULTS.callTimeoutS)
        : providerTimeoutDefault,
  };
}
/** The providers whose effort is `auto` when nothing sets it. */
export const AUTO_EFFORT_PROVIDERS: readonly string[] = ["codex", "opencode", "opencode-free"];
/** Providers that need a longer default per-call wall-clock limit than `DEFAULT_CALL_TIMEOUT_S`. */
export const DEFAULT_CALL_TIMEOUTS_S: Partial<Record<(typeof PROVIDER_NAMES)[number], number>> = {
  opencode: 1800,
  "opencode-free": OPENCODE_FREE_DEFAULT_TIMEOUT_S,
};

/** The per-call timeout for a role running on `provider`: explicit `WACHIMAN_CALL_TIMEOUT_S` wins, else that provider's own default. */
export function callTimeoutForProvider(config: Pick<EngineConfig, "callTimeoutS" | "callTimeoutExplicit">, provider: string): number {
  if (config.callTimeoutExplicit) return config.callTimeoutS;
  return DEFAULT_CALL_TIMEOUTS_S[provider as keyof typeof DEFAULT_CALL_TIMEOUTS_S] ?? DEFAULT_CALL_TIMEOUT_S;
}
/** The verifier's reasoning effort when `WACHIMAN_VERIFIER_EFFORT` is unset. */
export const DEFAULT_VERIFIER_EFFORT: Effort = "medium";

type Env = Record<string, string | undefined>;

/** `WACHIMAN_<name>`. An empty value counts as unset. (The `CLAUDE_REVIEW_<name>` names of v1 are no longer read.) */
export function readSetting(env: Env, name: string) {
  const current = env[`WACHIMAN_${name}`];
  return current !== undefined && current !== "" ? current : undefined;
}

/**
 * `WACHIMAN_EFFORT`, else the default (`auto` for the providers in `AUTO_EFFORT_PROVIDERS`). An unknown value is a
 * configuration error: a silent fallback would run the review at an effort nobody chose. `auto` is resolved only by
 * `wachiman local`; any other command keeps `DEFAULT_EFFORT` and says so when `auto` was asked for.
 */
function readEffort(
  env: Env,
  provider: string,
  local: boolean,
  warn: (line: string) => void,
): { value: Effort; source: SettingSource; auto: boolean } {
  const raw = readSetting(env, "EFFORT");
  if (raw === undefined) {
    return AUTO_EFFORT_PROVIDERS.includes(provider) && local
      ? { value: AUTO_PROVISIONAL_EFFORT, source: "default", auto: true }
      : { value: DEFAULT_EFFORT, source: "default", auto: false };
  }
  if (raw === EFFORT_AUTO) {
    if (!local) {
      warn(`WACHIMAN_EFFORT=auto is resolved by wachiman local only; this run uses ${DEFAULT_EFFORT}.`);
      return { value: DEFAULT_EFFORT, source: "env", auto: false };
    }
    return { value: AUTO_PROVISIONAL_EFFORT, source: "env", auto: true };
  }
  if (!(EFFORTS as readonly string[]).includes(raw)) {
    throw new UsageError(`WACHIMAN_EFFORT must be one of ${EFFORTS.join(", ")} or ${EFFORT_AUTO}, got "${raw}".`);
  }
  return { value: raw as Effort, source: "env", auto: false };
}

/** `WACHIMAN_MODE`, else the default; an unknown value warns and runs as patrol, and a retired one (`detective`, `patrol-v2`) says so. */
function readMode(env: Env, warn: (line: string) => void): { value: ReviewMode; source: SettingSource } {
  const raw = readSetting(env, "MODE");
  if (raw === undefined) return { value: DEFAULT_MODE, source: "default" };
  const mode = parseMode(raw);
  if (mode === undefined) {
    warn(`WACHIMAN_MODE must be one of ${REVIEW_MODES.join(", ")}, got "${raw}"; reviewing as ${DEFAULT_MODE}.`);
    return { value: DEFAULT_MODE, source: "env" };
  }
  const retired = retiredModeNotice(raw);
  if (retired !== undefined) warn(`WACHIMAN_MODE: ${retired}.`);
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

/** The v1 settings that v2.0.0 stopped reading (docs/research/2026-12-11-distribution-record.md, version 2 as a beta): one line each, so a caller that still sets one learns it does nothing. */
export function removedSettingNotices(env: Env): string[] {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  const notices: string[] = [];
  if (set("WACHIMAN_SIZE_GATE_USD") || set("CLAUDE_REVIEW_SIZE_GATE_USD")) {
    notices.push("WACHIMAN_SIZE_GATE_USD was removed in v2.0.0 and is ignored: the room gate uses `budget_usd` and `auto_budget_usd`.");
  }
  if (set("WACHIMAN_REASONING_EFFORT"))
    notices.push("WACHIMAN_REASONING_EFFORT was removed in v2.0.0 and is ignored: use WACHIMAN_EFFORT.");
  const legacy = Object.keys(env).filter((k) => k.startsWith("CLAUDE_REVIEW_") && k !== "CLAUDE_REVIEW_SIZE_GATE_USD" && set(k));
  if (legacy.length > 0) {
    notices.push(
      `${legacy.join(", ")} ${legacy.length === 1 ? "was" : "were"} removed in v2.0.0 and ${legacy.length === 1 ? "is" : "are"} ignored: use the WACHIMAN_ name.`,
    );
  }
  return notices;
}

/** A role's provider must be one of the four local providers. */
function readRoleProvider(name: string, raw: string): ProviderName {
  if (!(PROVIDER_NAMES as readonly string[]).includes(raw)) {
    throw new UsageError(`${name} must be one of ${PROVIDER_NAMES.join(", ")}, got "${raw}".`);
  }
  return raw as ProviderName;
}

/** A role's model slug: `/`, `_`, `.`, `-` and `#` are accepted, with `#variant` only for OpenCode. */
export function checkRoleModel(name: string, provider: ProviderName, model: string): void {
  if (!MODEL_SLUG_PATTERN.test(model)) {
    throw new UsageError(`${name} must be a model slug such as opencode-go/deepseek-v4.1-flash, got "${model}".`);
  }
  if (provider !== "opencode" && model.includes("#")) {
    throw new UsageError(`${name}: "${model}" carries a #variant, which only opencode accepts.`);
  }
}

/**
 * `WACHIMAN_K9_PROVIDERS`: comma-separated `unit=provider:model` pairs, such as
 * `outside=codex:gpt-6.1-sol,twice=opencode:opencode-go/deepseek-v4.1-flash#high`. Every local provider is accepted
 * (docs/features/codex-provider.md); `#variant` is accepted only for `opencode`. Each unit may appear once; the unit ids
 * are the K9 units of `lenses.ts`.
 */
export function parseK9Providers(raw: string): Record<string, K9ProviderSetting> {
  const pairs = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (pairs.length === 0) throw new UsageError(`${K9_PROVIDERS_ENV} names no K9 unit; write unit=provider:model pairs.`);
  const unitIds = K9_UNITS.map((unit) => unit.id);
  const out: Record<string, K9ProviderSetting> = {};
  for (const pair of pairs) {
    const match = /^([a-z]+)\s*=\s*([a-z-]+)\s*:\s*([A-Za-z0-9._/#-]+)$/.exec(pair);
    if (!match)
      throw new UsageError(`${K9_PROVIDERS_ENV} takes unit=provider:model pairs, such as outside=codex:gpt-6.1-sol; got "${pair}".`);
    const [, unit, provider, model] = match;
    if (!unitIds.includes(unit))
      throw new UsageError(`${K9_PROVIDERS_ENV}: "${unit}" is not a K9 unit; the units are ${unitIds.join(", ")}.`);
    if (!(PROVIDER_NAMES as readonly string[]).includes(provider)) {
      throw new UsageError(`${K9_PROVIDERS_ENV}: "${provider}" is not one of ${PROVIDER_NAMES.join(", ")}.`);
    }
    const roleProvider = provider as ProviderName;
    checkRoleModel(K9_PROVIDERS_ENV, roleProvider, model);
    if (Object.hasOwn(out, unit)) throw new UsageError(`${K9_PROVIDERS_ENV} names the K9 unit "${unit}" twice.`);
    out[unit] = { provider: roleProvider, model };
  }
  return out;
}

/** `options.local` is true only from `openLocalSession`; any other caller refuses cross-provider role variables. */
export function loadConfig(
  env: Env,
  warn: (line: string) => void = console.error,
  options: { local?: boolean; verifierFromConfig?: boolean } = {},
): EngineConfig {
  for (const notice of removedSettingNotices(env)) warn(notice);
  const get = (name: string) => readSetting(env, name);
  const roleEnv = (name: string) => get(name)?.trim() || undefined;
  const k9ProvidersRaw = env[K9_PROVIDERS_ENV]?.trim() || undefined;
  const opencodeAuthRaw = get("OPENCODE_AUTH")?.trim() || undefined;
  if (opencodeAuthRaw !== undefined) {
    if (!options.local) {
      throw new UsageError(
        "WACHIMAN_OPENCODE_AUTH works only with `wachiman local` and `wachiman ask`: in CI use OPENCODE_AUTH_JSON or OPENCODE_API_KEY instead. Unset it for this run.",
      );
    }
    if (opencodeAuthRaw !== "subscription" && opencodeAuthRaw !== "api-key") {
      throw new UsageError(`WACHIMAN_OPENCODE_AUTH must be subscription or api-key, got "${opencodeAuthRaw}".`);
    }
  }
  const verifierProviderRaw = roleEnv("VERIFIER_PROVIDER");
  const squadProviderRaw = roleEnv("SQUAD_SPECIALIST_PROVIDER");
  const squadModelRaw = roleEnv("SQUAD_SPECIALIST_MODEL");
  const squadEffortRaw = roleEnv("SQUAD_SPECIALIST_EFFORT");
  if (!options.local) {
    for (const [name, raw] of [
      [K9_PROVIDERS_ENV, k9ProvidersRaw],
      ["WACHIMAN_VERIFIER_PROVIDER", verifierProviderRaw],
      ["WACHIMAN_SQUAD_SPECIALIST_PROVIDER", squadProviderRaw],
      ["WACHIMAN_SQUAD_SPECIALIST_MODEL", squadModelRaw],
      ["WACHIMAN_SQUAD_SPECIALIST_EFFORT", squadEffortRaw],
    ] as const) {
      if (raw !== undefined) {
        throw new UsageError(
          `${name} works only with \`wachiman local\`: a CI review stays on one provider and one key. Unset it for this run.`,
        );
      }
    }
  }
  const number = (name: string, fallback: number, integer = false) => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
      throw new UsageError(`WACHIMAN_${name} must be a positive ${integer ? "integer" : "number"}, got "${raw}".`);
    }
    return value;
  };
  const provider = get("PROVIDER") ?? "claude-code";
  const effort = readEffort(env, provider, options.local === true, warn);
  const modelFromEnv = get("MODEL");
  const primaryModel = modelFromEnv ?? DEFAULT_MODELS[provider as keyof typeof DEFAULT_MODELS] ?? DEFAULT_MODELS["claude-code"];
  const verifierProvider =
    verifierProviderRaw === undefined ? undefined : readRoleProvider("WACHIMAN_VERIFIER_PROVIDER", verifierProviderRaw);
  const effectiveVerifierProvider = verifierProvider ?? (provider as ProviderName);
  let squadSpecialist: RoleProviderSetting | undefined;
  let squadSpecialistModelExplicit: true | undefined;
  let squadSpecialistEffortExplicit: true | undefined;
  if (squadProviderRaw !== undefined || squadModelRaw !== undefined || squadEffortRaw !== undefined) {
    const specialistProvider =
      squadProviderRaw === undefined
        ? readRoleProvider("WACHIMAN_PROVIDER", provider)
        : readRoleProvider("WACHIMAN_SQUAD_SPECIALIST_PROVIDER", squadProviderRaw);
    if (squadModelRaw !== undefined) checkRoleModel("WACHIMAN_SQUAD_SPECIALIST_MODEL", specialistProvider, squadModelRaw);
    const inherited = squadModelRaw === undefined && specialistProvider === provider;
    const inheritedModel = inherited ? primaryModel : DEFAULT_MODELS[specialistProvider];
    // Inherited #variant stripping: see docs/features/adaptive-squad.md ("Role routing").
    const specialistModel =
      squadModelRaw ??
      (inherited && squadEffortRaw !== undefined && inheritedModel.includes("#") ? inheritedModel.split("#", 1)[0]! : inheritedModel);
    let specialistEffort = effort.value;
    if (squadEffortRaw !== undefined) {
      if (!(EFFORTS as readonly string[]).includes(squadEffortRaw)) {
        throw new UsageError(`WACHIMAN_SQUAD_SPECIALIST_EFFORT must be one of ${EFFORTS.join(", ")}, got "${squadEffortRaw}".`);
      }
      if (specialistModel.includes("#")) {
        throw new UsageError(
          `WACHIMAN_SQUAD_SPECIALIST_MODEL "${specialistModel}" carries a #variant, so WACHIMAN_SQUAD_SPECIALIST_EFFORT cannot also be set.`,
        );
      }
      specialistEffort = squadEffortRaw as Effort;
      squadSpecialistEffortExplicit = true;
    }
    if (squadModelRaw !== undefined) squadSpecialistModelExplicit = true;
    squadSpecialist = { provider: specialistProvider, model: specialistModel, effort: specialistEffort };
  }
  const mode = readMode(env, warn);
  const ranker = readRanker(env, warn);
  const onProviderUnavailable = get("ON_PROVIDER_UNAVAILABLE") ?? "warn";
  if (onProviderUnavailable !== "warn" && onProviderUnavailable !== "fail") {
    throw new UsageError(`WACHIMAN_ON_PROVIDER_UNAVAILABLE must be warn or fail, got "${onProviderUnavailable}".`);
  }
  const dryRun = get("DRY_RUN") === "1";
  const fullReview = get("FULL_REVIEW") === "1";
  if (fullReview && !dryRun) {
    throw new UsageError(
      "WACHIMAN_FULL_REVIEW=1 works only with WACHIMAN_DRY_RUN=1: a full review ignores the previous-review marker, so it is printed, never posted.",
    );
  }
  const verifyRaw = get("VERIFY");
  if (verifyRaw !== undefined && verifyRaw !== "0" && verifyRaw !== "1" && verifyRaw !== "true" && verifyRaw !== "false") {
    throw new UsageError(`WACHIMAN_VERIFY must be 1, true, 0 or false (unset means on), got "${verifyRaw}".`);
  }
  const verifyMinSeverityEnv = get("VERIFY_MIN_SEVERITY");
  const verifyMinSeverity = verifyMinSeverityEnv ?? DEFAULT_VERIFY_MIN_SEVERITY;
  if (!(VERIFY_MIN_SEVERITIES as readonly string[]).includes(verifyMinSeverity)) {
    throw new UsageError(`WACHIMAN_VERIFY_MIN_SEVERITY must be ${VERIFY_MIN_SEVERITIES.join(", ")}, got "${verifyMinSeverity}".`);
  }
  const verifyRiskGateRaw = get("VERIFY_RISK_GATE");
  if (verifyRiskGateRaw !== undefined && !["0", "1", "true", "false"].includes(verifyRiskGateRaw)) {
    throw new UsageError(`WACHIMAN_VERIFY_RISK_GATE must be 1, true, 0 or false, got "${verifyRiskGateRaw}".`);
  }
  const verifyRiskGate = verifyRiskGateRaw === undefined ? true : verifyRiskGateRaw === "1" || verifyRiskGateRaw === "true";
  const verifierEffortEnv = get("VERIFIER_EFFORT");
  const verifierEffortRaw = verifierEffortEnv ?? DEFAULT_VERIFIER_EFFORT;
  if (!(EFFORTS as readonly string[]).includes(verifierEffortRaw)) {
    throw new UsageError(`WACHIMAN_VERIFIER_EFFORT must be one of ${EFFORTS.join(", ")}, got "${verifierEffortRaw}".`);
  }
  const verifierEffortExplicit = verifierEffortEnv !== undefined;
  const verifierModelFromEnv = get("VERIFIER_MODEL")?.trim() || undefined;
  // The slug check is for the new cross-provider role routing; an existing same-provider verifier model keeps its old shape rules.
  if (options.local && verifierProvider !== undefined && verifierModelFromEnv !== undefined) {
    checkRoleModel("WACHIMAN_VERIFIER_MODEL", effectiveVerifierProvider as ProviderName, verifierModelFromEnv);
  }
  const verifierInheritsModel =
    verifierProvider === undefined && (effectiveVerifierProvider === "opencode" || effectiveVerifierProvider === "codex");
  const inheritedVerifierModel = verifierInheritsModel
    ? (modelFromEnv ?? DEFAULT_VERIFIER_MODELS[effectiveVerifierProvider])
    : (DEFAULT_VERIFIER_MODELS as Partial<Record<string, string>>)[effectiveVerifierProvider];
  const verifierModel =
    verifierModelFromEnv ??
    (verifierInheritsModel && verifierEffortExplicit && inheritedVerifierModel?.includes("#")
      ? inheritedVerifierModel.split("#", 1)[0]!
      : inheritedVerifierModel);
  const verifyAsked = verifyRaw === "1" || verifyRaw === "true";
  const verify = verifyRaw === undefined ? verifierModel !== undefined : verifyAsked;
  if (verifyRaw === undefined && verifierModel === undefined) {
    warn(
      `Verification stays off: the ${effectiveVerifierProvider} provider has no default verifier model. Set WACHIMAN_VERIFIER_MODEL to turn it on, or WACHIMAN_VERIFY=0 to silence this notice.`,
    );
  }
  if (verifyAsked && verifierModel === undefined && options.verifierFromConfig !== true) {
    throw new UsageError(
      `WACHIMAN_VERIFY needs WACHIMAN_VERIFIER_MODEL with the ${effectiveVerifierProvider} provider: the default verifier is a Claude model.`,
    );
  }
  const memoryProposalsRaw = get("MEMORY_PROPOSALS");
  if (memoryProposalsRaw !== undefined && !["0", "1", "true", "false"].includes(memoryProposalsRaw)) {
    throw new UsageError(`WACHIMAN_MEMORY_PROPOSALS must be 1, true, 0 or false (unset means on), got "${memoryProposalsRaw}".`);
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
  const expContractHintsRaw = env.WACHIMAN_EXP_CONTRACT_HINTS?.trim();
  const expVerifyEvidenceRaw = env.WACHIMAN_EXP_VERIFY_EVIDENCE?.trim();
  const expQuestionsRaw = env.WACHIMAN_EXP_QUESTIONS?.trim();
  const expContractTraceRaw = env.WACHIMAN_EXP_CONTRACT_TRACE?.trim();
  const expOneReaderRaw = env.WACHIMAN_EXP_ONE_READER?.trim();
  const expEnclosingCodeRaw = env.WACHIMAN_EXP_ENCLOSING_CODE?.trim();
  const expSecondLookRaw = env.WACHIMAN_EXP_SECOND_LOOK?.trim();
  const expSecondLookDepsRaw = env.WACHIMAN_EXP_SECOND_LOOK_DEPS?.trim();
  const expCalleeBodiesRaw = env.WACHIMAN_EXP_CALLEE_BODIES?.trim();
  const expObligationsRaw = env.WACHIMAN_EXP_OBLIGATIONS?.trim();
  const adaptiveSquadRaw = get("ADAPTIVE_SQUAD");
  if (adaptiveSquadRaw !== undefined && !["0", "1", "true", "false"].includes(adaptiveSquadRaw)) {
    throw new UsageError(`WACHIMAN_ADAPTIVE_SQUAD must be 1, true, 0 or false (unset means on), got "${adaptiveSquadRaw}".`);
  }
  const expSquadWithLensesRaw = get("EXP_SQUAD_WITH_LENSES");
  if (expSquadWithLensesRaw !== undefined && !["0", "1", "true", "false"].includes(expSquadWithLensesRaw)) {
    throw new UsageError(`WACHIMAN_EXP_SQUAD_WITH_LENSES must be 1, true, 0 or false (unset means off), got "${expSquadWithLensesRaw}".`);
  }
  // The experiment's first name, honoured when the new variable is unset.
  const expLeadRaw = get("EXP_LEAD");
  if (expLeadRaw !== undefined && !["0", "1", "true", "false"].includes(expLeadRaw)) {
    throw new UsageError(`WACHIMAN_EXP_LEAD must be 1, true, 0 or false (an alias of WACHIMAN_ADAPTIVE_SQUAD), got "${expLeadRaw}".`);
  }
  const squadRaw = adaptiveSquadRaw ?? expLeadRaw;
  // Experimental operator-only rollout (explicit exception to the opt-in rule's per-repository `.wachiman.yml`
  // rule while the prompt is measured, matching `WACHIMAN_CONTEXT_GRAPH`): applies to both local and review runs.
  const expPromptRaw = env.WACHIMAN_EXP_PROMPT?.trim();
  if (expPromptRaw && !(EXP_PROMPT_VERSIONS as readonly string[]).includes(expPromptRaw)) {
    throw new UsageError(`WACHIMAN_EXP_PROMPT must be v1 or v2 (unset means v2), got "${expPromptRaw}".`);
  }
  // The passes belong to the v2 prompt: with the rollback prompt there is nothing to switch, limits included.
  const expCodeFirst = expOneReaderRaw === "code-first" && expPromptRaw !== "v1";
  const expFinder = expCodeFirst || (expOneReaderRaw === "finder" && expPromptRaw !== "v1");
  const expOneReader = expFinder || ((expOneReaderRaw === "1" || expOneReaderRaw === "true") && expPromptRaw !== "v1");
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
  const maxDailyRunsRaw = get("MAX_DAILY_RUNS");
  const maxDailyRuns = maxDailyRunsRaw === undefined ? DEFAULT_MAX_DAILY_RUNS : Number(maxDailyRunsRaw);
  if (!Number.isInteger(maxDailyRuns) || maxDailyRuns < 0) {
    throw new UsageError(`WACHIMAN_MAX_DAILY_RUNS must be a whole number of runs, 0 or more (0 is unlimited), got "${maxDailyRunsRaw}".`);
  }
  return {
    budgetUsd: number("BUDGET_USD", DEFAULT_BUDGET_USD),
    autoBudgetUsd: number("AUTO_BUDGET_USD", DEFAULT_AUTO_BUDGET_USD),
    maxDailyRuns,
    localDailyBudgetUsd: get("LOCAL_DAILY_BUDGET_USD") === undefined ? undefined : number("LOCAL_DAILY_BUDGET_USD", 0),
    approveMaxUsd: number("APPROVE_MAX_USD", 20),
    threadsBudgetUsd: number("THREADS_BUDGET_USD", 0.25),
    trigger: trigger || undefined,
    batchBudgetUsd: number("BATCH_BUDGET_USD", expOneReader ? ONE_READER_DEFAULTS.batchBudgetUsd : DEFAULT_BATCH_BUDGET_USD),
    ...(get("BATCH_BUDGET_USD") !== undefined ? { batchBudgetUsdExplicit: true as const } : {}),
    answerBudgetUsd: number("ANSWER_BUDGET_USD", 1),
    batchLines: number("BATCH_LINES", expOneReader ? ONE_READER_DEFAULTS.batchLines : DEFAULT_BATCH_LINES, true),
    ...(get("BATCH_LINES") !== undefined ? { batchLinesExplicit: true as const } : {}),
    batchChars: number("BATCH_CHARS", expOneReader ? ONE_READER_DEFAULTS.batchChars : DEFAULT_BATCH_CHARS, true),
    ...(get("BATCH_CHARS") !== undefined ? { batchCharsExplicit: true as const } : {}),
    dryRun,
    fullReview,
    expectedHead: get("EXPECTED_HEAD"),
    model: primaryModel,
    modelSource: modelFromEnv === undefined ? "default" : "env",
    provider,
    pricePerMTok: get("PRICE_PER_MTOK"),
    effort: effort.value,
    effortSource: effort.source,
    ...(effort.auto ? { effortAuto: true as const } : {}),
    mode: mode.value,
    ...(get("LENSES") !== undefined ? { lenses: get("LENSES")! } : {}),
    modeSource: mode.source,
    maxTurns: number("MAX_TURNS", expOneReader ? ONE_READER_DEFAULTS.maxTurns : DEFAULT_MAX_TURNS, true),
    ...(get("MAX_TURNS") !== undefined ? { maxTurnsExplicit: true as const } : {}),
    callTimeoutS: number(
      "CALL_TIMEOUT_S",
      Math.max(
        DEFAULT_CALL_TIMEOUTS_S[provider as keyof typeof DEFAULT_CALL_TIMEOUTS_S] ?? DEFAULT_CALL_TIMEOUT_S,
        expOneReader ? ONE_READER_DEFAULTS.callTimeoutS : 0,
      ),
      true,
    ),
    ...(get("CALL_TIMEOUT_S") !== undefined ? { callTimeoutExplicit: true as const } : {}),
    onProviderUnavailable,
    mention: get("MENTION") ?? "/wachiman",
    operator: get("OPERATOR") ?? "",
    askers,
    askCeilingUsd: number("ASK_CEILING_USD", 3),
    exclude: (get("EXCLUDE") ?? "").split(",").filter(Boolean),
    verify,
    ...(verifyRaw !== undefined ? { verifyExplicit: true as const } : {}),
    verifyBudgetUsd: number("VERIFY_BUDGET_USD", 1),
    verifierModel: verifierModel ?? DEFAULT_VERIFIER_MODEL,
    verifierModelSource: verifierModelFromEnv === undefined ? "default" : "env",
    verifyMinSeverity: verifyMinSeverity as VerifyMinSeverity,
    verifyRiskGate,
    verifierEffort: verifierEffortRaw as Effort,
    ...(verifierEffortExplicit ? { verifierEffortExplicit: true as const } : {}),
    confidence: confidenceRaw === "1" || confidenceRaw === "true",
    priorityTrial: get("PRIORITY_TRIAL") === "1",
    memoryProposals: memoryProposalsRaw === undefined || memoryProposalsRaw === "1" || memoryProposalsRaw === "true",
    ranker: ranker.value,
    rankerSource: ranker.source,
    rankerUrl: env.WACHIMAN_RANKER_URL?.trim() || undefined,
    contextLsp: contextLspRaw,
    contextGraph: contextGraphRaw === undefined ? true : contextGraphRaw === "1" || contextGraphRaw === "true",
    contextGraphSource: contextGraphRaw === undefined ? "default" : "env",
    contextGraphBytes: number("CONTEXT_GRAPH_BYTES", DEFAULT_CONTEXT_GRAPH_BYTES, true),
    k9Coverage: k9CoverageRaw === "1" || k9CoverageRaw === "true",
    readDeps: readDepsRaw !== "0" && readDepsRaw !== "false",
    adaptiveSquad: squadRaw === undefined || squadRaw === "1" || squadRaw === "true",
    ...(squadRaw !== undefined ? { adaptiveSquadExplicit: true as const } : {}),
    expSquadWithLenses: expSquadWithLensesRaw === "1" || expSquadWithLensesRaw === "true",
    leadMaxTasks: Math.min(number("LEAD_MAX_TASKS", DEFAULT_LEAD_MAX_TASKS, true), DEFAULT_LEAD_MAX_TASKS),
    dumpPrompts: get("DUMP_PROMPTS")?.trim() || undefined,
    expStaticSystemPrompt: expStaticRaw === "1" || expStaticRaw === "true",
    expContractHints: expContractHintsRaw === "1" || expContractHintsRaw === "true",
    expVerifyEvidence: expVerifyEvidenceRaw === "1" || expVerifyEvidenceRaw === "true",
    expQuestions: expQuestionsRaw === "1" || expQuestionsRaw === "true",
    expContractTrace: expContractTraceRaw === "1" || expContractTraceRaw === "true",
    expOneReader,
    ...(expOneReaderRaw ? { expOneReaderExplicit: true as const } : {}),
    expFinder,
    expCodeFirst,
    expEnclosingCode: expEnclosingCodeRaw === "1" || expEnclosingCodeRaw === "true",
    expSecondLook: expSecondLookRaw === "1" || expSecondLookRaw === "true",
    expSecondLookDeps: expSecondLookDepsRaw === "1" || expSecondLookDepsRaw === "true",
    expCalleeBodies: expCalleeBodiesRaw === "1" || expCalleeBodiesRaw === "true",
    expObligations: expObligationsRaw === "1" || expObligationsRaw === "true",
    ...(expPromptRaw ? { expPrompt: expPromptRaw as ExpPromptVersion } : {}),
    ledgerUrl,
    dailyBudgetUsd: get("DAILY_BUDGET_USD") === undefined ? undefined : number("DAILY_BUDGET_USD", 0),
    weeklyBudgetUsd: get("WEEKLY_BUDGET_USD") === undefined ? undefined : number("WEEKLY_BUDGET_USD", 0),
    limitMode,
    limitBypass: bypass === "1" || bypass === "true",
    ledgerUnavailable,
    k9Providers: k9ProvidersRaw === undefined ? undefined : parseK9Providers(k9ProvidersRaw),
    ...(opencodeAuthRaw !== undefined ? { opencodeAuth: opencodeAuthRaw as OpencodeAuth } : {}),
    ...(verifierProvider !== undefined ? { verifierProvider } : {}),
    ...(squadSpecialist !== undefined ? { squadSpecialist } : {}),
    ...(squadSpecialistModelExplicit ? { squadSpecialistModelExplicit } : {}),
    ...(squadSpecialistEffortExplicit ? { squadSpecialistEffortExplicit } : {}),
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
