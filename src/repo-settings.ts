/**
 * The repository settings file `.wachiman.yml` as the engine reads it (docs/features/repository-settings.md).
 *
 * `init` writes it with plain string handling (`src/init/settings.ts`); everything that reads it
 * goes through `parseRepoSettings`, so what counts as valid is decided in one place. The keys are
 * `kind` (metadata), `model`, `verifier_model`, `effort`, `mode` (patrol), `context_graph` (docs/features/context-graph.md), `paths` (the maintainer's path rules, docs/features/repository-settings.md), `memory`,
 * `review` (review behavior switches, the repository-settings opt-in rule and its version 2 exceptions) `prompt` (the repository's own review prompt) and `publish_loop_summary` (docs/features/review-loop.md). Unknown keys are ignored.
 *
 * Where the file is read from is a spend decision, not a convenience: in Actions it comes from the
 * pull request's base commit and locally from the merge-base, never from the head, so a change
 * cannot raise the model or the effort it is reviewed under (`readBaseSettings` in engine.ts,
 * `localRepoSettings` in connectors/local-git.ts). The values lose to an explicit
 * `WACHIMAN_MODEL` / `WACHIMAN_VERIFIER_MODEL` / `WACHIMAN_EFFORT` / `WACHIMAN_MODE` / `WACHIMAN_CONTEXT_GRAPH` (a workflow input or the environment) and win over the
 * built-in defaults. `paths` and `review` are read whatever those say: they are review policy, not
 * a spend choice.
 */
import { posix } from "node:path";
import {
  AUTO_EFFORT_PROVIDERS,
  AUTO_PROVISIONAL_EFFORT,
  EFFORT_AUTO,
  parseRanker,
  RANKER_SETTINGS,
  UsageError,
  type EngineConfig,
  type RankerSetting,
  type SettingSource,
} from "./config";
import { PER_BATCH_USD } from "./estimate";
import { DEFAULT_MODELS } from "./providers";
import { baseModel as antigravityBaseModel, PRICES as ANTIGRAVITY_PRICES } from "./providers/antigravity";
import { PRICES as CODEX_PRICES } from "./providers/codex";
import { baseModel as opencodeBaseModel, PRICES as OPENCODE_PRICES, type OpencodeAuth } from "./providers/opencode";
import { isFreeModelSlug } from "./providers/opencode-free";
import { DEFAULT_MODE, REVIEW_MODES, parseMode, retiredModeNotice, type ReviewMode } from "./lenses";
import { DEFAULT_EFFORT, EFFORTS, type Effort } from "./providers/types";
import { DEFAULT_OWN_PROMPT_ROLE, OWN_PROMPT_ROLES, type OwnPromptSetting } from "./own-prompt";

/** The file's place: the repository root, in every mode. */
export const SETTINGS_PATH = ".wachiman.yml";

/** The older place of a development build; never read, only reported by `wachiman doctor`. */
export const OLD_SETTINGS_PATH = ".github/wachiman.yml";

/** How dangerous a path is. A set of its own, separate from finding severities (docs/features/repository-settings.md). */
export const PATH_SEVERITIES = ["critical", "high", "medium"] as const;
export type PathSeverity = (typeof PATH_SEVERITIES)[number];

/** One entry of `paths`: a glob, how dangerous the files it matches are, and the maintainer's reason. */
export interface PathRule {
  match: string;
  severity: PathSeverity;
  reason: string;
}

/** The `memory` settings after defaults (docs/features/repository-memory.md). */
export interface MemorySettings {
  /** Pieces of evidence a tool-found candidate needs. Used by capture, not by the reader. */
  minEvidence: number;
  maxIndexLines: number;
  maxLoadedLines: number;
  archiveAfterDays: number;
}

export const MEMORY_DEFAULTS: MemorySettings = { minEvidence: 2, maxIndexLines: 150, maxLoadedLines: 400, archiveAfterDays: 90 };

/** The engine's ceiling for `max_loaded_lines`: it sets prompt size, so a merged change cannot raise the bill without limit. */
export const MAX_LOADED_LINES_CEILING = 1000;

const MEMORY_KEYS = {
  min_evidence: "minEvidence",
  max_index_lines: "maxIndexLines",
  max_loaded_lines: "maxLoadedLines",
  archive_after_days: "archiveAfterDays",
} as const;

/**
 * The `review` settings. Since v2.0.0 `commentsPointToDocs` is off unless the file says `true`
 * (repository-settings opt-in rule); the other three checks are on unless the file says `false`. A new key here needs a test for
 * the state it has when the file does not mention it.
 */
export interface ReviewSettings {
  /** Report comments added in the diff that are not a pointer to a document or a tool directive. */
  commentsPointToDocs?: boolean;
  /** Compare a new member of a group with its siblings and report a convention it lacks. */
  siblingConventions?: boolean;
  /** Ask about a test whose expected value changed together with the source it covers. */
  rewrittenAssertions?: boolean;
  /** Check a changed `bun.lock` or `package-lock.json` for undeclared packages and install-script allowances, with no model call. */
  lockfileCheck?: boolean;
  /** The directories that hold the repository's decision records, repository-relative with no trailing slash; absent means `docs/adr`. */
  adrDirs?: string[];
}

const REVIEW_KEYS = {
  comments_point_to_docs: "commentsPointToDocs",
  rewritten_assertions: "rewrittenAssertions",
  lockfile_check: "lockfileCheck",
  sibling_conventions: "siblingConventions",
} as const;

export interface RepoSettings {
  /** `monorepo` or `single` when `init` wrote it; any text a person typed otherwise. Metadata only. */
  kind?: string;
  model?: string;
  /** The verifier's model, `WACHIMAN_VERIFIER_MODEL`'s file counterpart; it has no effect unless verification is on. */
  verifierModel?: string;
  /** `auto`: `wachiman local` picks the effort from the diff (src/adaptive-effort.ts). */
  effort?: Effort | typeof EFFORT_AUTO;
  /** `patrol`; absent when the file sets none or sets one that is not a mode. A retired `detective` or `patrol-v2` reads as `patrol`, with a notice. */
  mode?: ReviewMode;
  /** Why `mode` was ignored, said once by `applyRepoSettings` when the file's mode would have counted. */
  modeNotice?: string;
  /** `off` or `jev`; absent when the file sets none or sets another value. Only a CI run reads it, from the base commit (docs/features/ranker-service.md). */
  ranker?: RankerSetting;
  /** Why `ranker` was ignored, said once by `applyRepoSettings` when the file's ranker would have counted. */
  rankerNotice?: string;
  /** `context_graph: true | false` (docs/features/context-graph.md); absent when the file sets none or sets something that is not a boolean. */
  contextGraph?: boolean;
  /** Why `contextGraph` was ignored, said once by `applyRepoSettings` when the file's value would have counted. */
  contextGraphNotice?: string;
  /** The `memory` values that were valid; the rest keep their defaults (`resolveMemorySettings`). */
  memory?: Partial<MemorySettings>;
  /** Why a `memory` value was ignored, one line each. Set only when something was. */
  memoryNotices?: string[];
  /** The maintainer's path rules; absent when the file has none. */
  paths?: PathRule[];
  /** The `review` values that were valid; absent when the file sets none. */
  review?: ReviewSettings;
  prompt?: OwnPromptSetting;
  /** Why a `review` or `prompt` value was ignored, one line each. Set only when something was. */
  reviewNotices?: string[];
  /** `publish_loop_summary: true`: `wachiman loop` posts or updates its summary on the branch's open pull request after every call. */
  publishLoopSummary?: boolean;
  /**
   * Why `publishLoopSummary` was ignored (not true or false). It is not a review input, so a bad value
   * costs nothing beside it: `wachiman loop` does not publish and says why.
   */
  publishLoopSummaryNotice?: string;
}

/**
 * The entries of a `paths` list, validated. `where` prefixes the usage error (`.wachiman.yml`, or
 * the input file's name) and each error names the entry by index. Unknown keys inside an entry are
 * ignored. A reason is kept on one line (it is quoted in a prompt's file list). An empty list is the
 * same as none.
 */
export function parsePathRules(value: unknown, where: string = SETTINGS_PATH): PathRule[] {
  if (!Array.isArray(value)) {
    throw new UsageError(`${where}: paths must be a list of { match, severity, reason } entries.`);
  }
  return value.map((entry, i) => {
    const at = `${where}: paths[${i}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new UsageError(`${at} must be a mapping with match, severity and reason.`);
    }
    const { match, severity, reason } = entry as Record<string, unknown>;
    if (typeof match !== "string" || match.trim() === "") {
      throw new UsageError(`${at}.match must be a glob such as "src/billing/**", got ${JSON.stringify(match)}.`);
    }
    if (typeof severity !== "string" || !(PATH_SEVERITIES as readonly string[]).includes(severity)) {
      throw new UsageError(`${at}.severity must be one of ${PATH_SEVERITIES.join(", ")}, got ${JSON.stringify(severity)}.`);
    }
    if (typeof reason !== "string" || reason.trim() === "") {
      throw new UsageError(`${at}.reason must be a non-empty text saying why the path matters, got ${JSON.stringify(reason)}.`);
    }
    return { match: match.trim(), severity: severity as PathSeverity, reason: reason.replace(/\s+/g, " ").trim() };
  });
}

const SEVERITY_RANK: Record<PathSeverity, number> = { critical: 3, high: 2, medium: 1 };

/** Compiled once per rule list: a review matches every changed file against the same list many times. */
const compiled = new WeakMap<readonly PathRule[], { rule: PathRule; glob: Bun.Glob }[]>();

/**
 * The rule that applies to `path`: the most severe match, the first in the file on a tie
 * (`paths` decision 3). Undefined when no rule matches or there are no rules. A renamed file
 * passes its old path as `previous`: both names are matched, the more severe rule wins and the
 * new name's on a tie, so a rename cannot take a file out of its rule. No old path is `undefined`,
 * `null` (what GitHub sends) or empty.
 */
export function matchPathRule(path: string, rules: readonly PathRule[] | undefined, previous?: string | null): PathRule | undefined {
  const current = matchOne(path, rules);
  // GitHub sends `previous_filename: null` for a file that was not renamed.
  if (!previous || previous === path) return current;
  const earlier = matchOne(previous, rules);
  return earlier && (!current || SEVERITY_RANK[earlier.severity] > SEVERITY_RANK[current.severity]) ? earlier : current;
}

function matchOne(path: string, rules: readonly PathRule[] | undefined): PathRule | undefined {
  if (!rules || rules.length === 0) return undefined;
  let globs = compiled.get(rules);
  if (!globs) {
    globs = rules.map((rule) => ({ rule, glob: new Bun.Glob(rule.match) }));
    compiled.set(rules, globs);
  }
  let best: PathRule | undefined;
  for (const { rule, glob } of globs) {
    if (glob.match(path) && (!best || SEVERITY_RANK[rule.severity] > SEVERITY_RANK[best.severity])) best = rule;
  }
  return best;
}

/**
 * The rule a pull request that edits the path rules is reviewed under, added to the base's rules
 * for that review only and never written anywhere: the file that sets the review's policy is read
 * first and a person decides on it (docs/features/repository-settings.md, "A policy edit is flagged").
 */
export const POLICY_EDIT_RULE: PathRule = { match: SETTINGS_PATH, severity: "critical", reason: "edits the review's path rules" };

/** `rules` and `POLICY_EDIT_RULE`; the base's rules still decide every other file. */
export const withPolicyEditRule = (rules: readonly PathRule[] | undefined): PathRule[] => [...(rules ?? []), POLICY_EDIT_RULE];

/** Whether a change touches `.wachiman.yml`: edits, adds, deletes or renames it away. */
export const touchesSettingsFile = (files: readonly { filename: string; previous_filename?: string | null }[]) =>
  files.some((f) => f.filename === SETTINGS_PATH || f.previous_filename === SETTINGS_PATH);

/**
 * Whether the head's `.wachiman.yml` sets different path rules than the base's. `headContent` is
 * null when the head has no such file. A head copy that cannot be parsed counts as a change: what
 * it would set is unknown. An edit of only `model`, `effort`, `mode` or `kind` is not a change.
 */
export function pathsEdited(baseRules: readonly PathRule[] | undefined, headContent: string | null): boolean {
  let headRules: PathRule[] | undefined;
  if (headContent !== null) {
    try {
      headRules = parseRepoSettings(headContent).paths;
    } catch (error) {
      if (error instanceof UsageError) return true;
      throw error;
    }
  }
  // Rules are normalised by `parsePathRules`, so equal lists serialise alike.
  return JSON.stringify(headRules ?? []) !== JSON.stringify(baseRules ?? []);
}

/**
 * The settings in a `.wachiman.yml`. An empty file, or one with only comments, holds nothing. A
 * key set to nothing (`model:`) counts as not set. Unparseable YAML, a file that is not a
 * mapping, a `model` that is not text and an unknown `effort` are usage errors that name the file:
 * a silent fallback would run the review under a model or effort nobody chose.
 */
export function parseRepoSettings(content: string): RepoSettings {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(content);
  } catch (error) {
    throw new UsageError(
      `${SETTINGS_PATH} is not valid YAML (${oneLine(error instanceof Error ? error.message : String(error))}). Fix it, or remove the file to use the defaults.`,
    );
  }
  if (doc === null || doc === undefined) return {};
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new UsageError(
      `${SETTINGS_PATH} must be a mapping of settings (kind, model, verifier_model, effort, mode, ranker, context_graph, paths, memory, review, prompt, publish_loop_summary), like \`effort: high\`.`,
    );
  }
  const map = doc as Record<string, unknown>;
  const settings: RepoSettings = {};
  if (typeof map.kind === "string" && map.kind.trim() !== "") settings.kind = map.kind.trim();
  const model = map.model;
  if (model !== undefined && model !== null) {
    if (typeof model !== "string" || model.trim() === "") {
      throw new UsageError(`${SETTINGS_PATH}: model must be a model name such as claude-sonnet-5-5, got ${JSON.stringify(model)}.`);
    }
    settings.model = model.trim();
  }
  const verifierModel = map.verifier_model;
  if (verifierModel !== undefined && verifierModel !== null) {
    if (typeof verifierModel !== "string" || verifierModel.trim() === "") {
      throw new UsageError(
        `${SETTINGS_PATH}: verifier_model must be a model name such as claude-sonnet-5-5, got ${JSON.stringify(verifierModel)}.`,
      );
    }
    settings.verifierModel = verifierModel.trim();
  }
  const effort = map.effort;
  if (effort !== undefined && effort !== null) {
    if (typeof effort !== "string" || (effort !== EFFORT_AUTO && !(EFFORTS as readonly string[]).includes(effort))) {
      throw new UsageError(`${SETTINGS_PATH}: effort must be one of ${EFFORTS.join(", ")}, ${EFFORT_AUTO}, got "${String(effort)}".`);
    }
    settings.effort = effort as Effort | typeof EFFORT_AUTO;
  }
  const mode = map.mode;
  if (mode !== undefined && mode !== null) {
    const parsed = typeof mode === "string" ? parseMode(mode) : undefined;
    const retired = typeof mode === "string" ? retiredModeNotice(mode) : undefined;
    if (parsed) {
      settings.mode = parsed;
      if (retired !== undefined) settings.modeNotice = `${SETTINGS_PATH}: mode: ${retired}`;
    } else
      settings.modeNotice = `${SETTINGS_PATH}: mode must be one of ${REVIEW_MODES.join(", ")}, got ${JSON.stringify(mode)}; reviewing as ${DEFAULT_MODE}`;
  }
  const ranker = map.ranker;
  if (ranker !== undefined && ranker !== null) {
    const parsed = typeof ranker === "string" ? parseRanker(ranker) : undefined;
    if (parsed) settings.ranker = parsed;
    else
      settings.rankerNotice = `${SETTINGS_PATH}: ranker must be ${RANKER_SETTINGS.join(" or ")}, got ${JSON.stringify(ranker)}; the ranker is off`;
  }
  const contextGraph = map.context_graph;
  if (contextGraph !== undefined && contextGraph !== null) {
    if (typeof contextGraph === "boolean") settings.contextGraph = contextGraph;
    else
      settings.contextGraphNotice = `${SETTINGS_PATH}: context_graph must be true or false, got ${JSON.stringify(contextGraph)}; the context graph is on`;
  }
  if (map.paths !== undefined && map.paths !== null) {
    const paths = parsePathRules(map.paths);
    if (paths.length > 0) settings.paths = paths;
  }
  const memory = parseMemorySettings(map.memory);
  if (memory.values) settings.memory = memory.values;
  if (memory.notices.length > 0) settings.memoryNotices = memory.notices;
  const prompt = parsePromptSetting(map.prompt);
  if (prompt.value) settings.prompt = prompt.value;
  const review = parseReviewSettings(map.review);
  if (review.values) settings.review = review.values;
  const notices = [...prompt.notices, ...review.notices];
  if (notices.length > 0) settings.reviewNotices = notices;
  const publish = map.publish_loop_summary;
  if (publish !== undefined && publish !== null) {
    if (typeof publish === "boolean") settings.publishLoopSummary = publish;
    else
      settings.publishLoopSummaryNotice = `${SETTINGS_PATH}: publish_loop_summary must be true or false, got ${JSON.stringify(publish)}; the loop summary is not published`;
  }
  return settings;
}

/** The `prompt` map; see docs/configuration.md, "The `prompt` key". */
function parsePromptSetting(raw: unknown): { value?: OwnPromptSetting; notices: string[] } {
  if (raw === undefined || raw === null) return { notices: [] };
  const at = `${SETTINGS_PATH}: prompt`;
  const ignored = (reason: string) => ({ notices: [`${at}${reason}; ignored`] });
  if (typeof raw !== "object" || Array.isArray(raw)) return ignored(" must be a mapping with file and runs");
  const { file, runs, paths } = raw as Record<string, unknown>;
  if (typeof file !== "string" || file.trim() === "")
    return ignored(`.file must be the path of the prompt file, relative to the repository root, got ${JSON.stringify(file)}`);
  const path = posix.normalize(file.trim());
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.split(/[\\/]/).includes(".."))
    return ignored(`.file must stay inside the repository, relative to its root, got ${JSON.stringify(file)}`);
  if (runs !== undefined && runs !== null && !(typeof runs === "string" && (OWN_PROMPT_ROLES as readonly string[]).includes(runs.trim())))
    return ignored(`.runs must be ${OWN_PROMPT_ROLES.join(" or ")}, got ${JSON.stringify(runs)}`);
  const role = typeof runs === "string" ? (runs.trim() as OwnPromptSetting["runs"]) : DEFAULT_OWN_PROMPT_ROLE;
  if (paths === undefined || paths === null) return { value: { file: path, runs: role }, notices: [] };
  const globs = typeof paths === "string" ? [paths] : paths;
  if (!Array.isArray(globs) || globs.length === 0 || globs.some((g) => typeof g !== "string" || g.trim() === ""))
    return ignored(`.paths must be a glob or a non-empty list of globs, got ${JSON.stringify(paths)}`);
  // See the own-prompt spec, AC18.
  if (role === "instead")
    return {
      value: { file: path, runs: role },
      notices: [`${at}.paths applies only to runs: beside, so it is ignored when the prompt runs instead`],
    };
  return { value: { file: path, runs: role, paths: (globs as string[]).map((g) => g.trim()) }, notices: [] };
}

/**
 * The `review` map: a value that is not `true` or `false` is ignored with a notice, never an
 * error, and the behavior stays off. An opt-in that cannot be read is the safe direction to fail
 * in, and an error would discard the file's `model` and `effort` with it.
 */
function parseReviewSettings(raw: unknown): { values?: ReviewSettings; notices: string[] } {
  if (raw === undefined || raw === null) return { notices: [] };
  if (typeof raw !== "object" || Array.isArray(raw))
    return { notices: [`${SETTINGS_PATH}: review must be a mapping of settings; ignored`] };
  const values: ReviewSettings = {};
  const notices: string[] = [];
  for (const [key, name] of Object.entries(REVIEW_KEYS)) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "boolean") values[name] = value;
    else
      notices.push(
        `${SETTINGS_PATH}: review.${key} must be true or false, got ${JSON.stringify(value)}; using ${name === "commentsPointToDocs" ? "false" : "true"}`,
      );
  }
  const adr = parseAdrDirs((raw as Record<string, unknown>).adr_dir);
  if (adr.dirs) values.adrDirs = adr.dirs;
  if (adr.notice) notices.push(adr.notice);
  return { ...(Object.keys(values).length > 0 ? { values } : {}), notices };
}

/** The decision-record directory the engine assumes when the file names none (docs/features/repository-settings.md). */
export const DEFAULT_ADR_DIR = "docs/adr";

/**
 * One directory of `review.adr_dir`, or undefined when it is not a directory of the repository:
 * trimmed, `./` and trailing slashes removed, no absolute path, no `..`, and not the root itself.
 */
export function normalizeAdrDir(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const slashed = value.trim().replace(/\\/g, "/");
  if (slashed.split("/").includes("..")) return undefined;
  const dir = posix
    .normalize(slashed)
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  if (dir === "" || dir === "." || dir.startsWith("/") || /^[A-Za-z]:/.test(dir) || dir.split("/").includes("..")) return undefined;
  return dir;
}

/** `review.adr_dir`: a directory or a non-empty list of them. Anything else is ignored with a notice and the default applies. */
function parseAdrDirs(raw: unknown): { dirs?: string[]; notice?: string } {
  if (raw === undefined || raw === null) return {};
  const list = Array.isArray(raw) ? raw : [raw];
  const dirs = list.map(normalizeAdrDir);
  if (list.length === 0 || dirs.some((d) => d === undefined))
    return {
      notice: `${SETTINGS_PATH}: review.adr_dir must be a directory of the repository, such as docs/decisions, or a list of them, got ${JSON.stringify(raw)}; using ${DEFAULT_ADR_DIR}`,
    };
  const unique = [...new Set(dirs as string[])];
  // The default spelled out is the default: the prompts stay as they were.
  return unique.length === 1 && unique[0] === DEFAULT_ADR_DIR ? {} : { dirs: unique };
}

/** The review policy of a settings file, as the connectors hand it to the core: `paths` and the review behaviors that are on. */
export interface ReviewPolicy {
  pathRules?: PathRule[];
  /** True only when the file says so; absent means off. */
  commentsPointToDocs?: true;
  /** On unless the file says `false` (a v2.0.0 default); a repository with no settings file has it on. */
  siblingConventions?: true;
  /** On unless the file says `false` (a v2.0.0 default). */
  rewrittenAssertions?: true;
  /** On unless the file says `false` (a v2.0.0 default). */
  lockfileCheck?: true;
  /** The decision-record directories when the file names others than `docs/adr`; absent otherwise. */
  adrDirs?: string[];
  ownPrompt?: OwnPromptSetting;
}

/** `settings` as a `ReviewPolicy`; `warn` gets the notices for ignored `review` values. Undefined settings are an empty policy. */
export function reviewPolicyOf(settings: RepoSettings | undefined, warn: (line: string) => void): ReviewPolicy {
  for (const notice of settings?.reviewNotices ?? []) warn(notice);
  return {
    ...(settings?.paths ? { pathRules: settings.paths } : {}),
    ...(settings?.review?.commentsPointToDocs === true ? { commentsPointToDocs: true as const } : {}),
    ...(settings?.review?.siblingConventions !== false ? { siblingConventions: true as const } : {}),
    ...(settings?.review?.rewrittenAssertions !== false ? { rewrittenAssertions: true as const } : {}),
    ...(settings?.review?.lockfileCheck !== false ? { lockfileCheck: true as const } : {}),
    ...(settings?.review?.adrDirs ? { adrDirs: settings.review.adrDirs } : {}),
    ...(settings?.prompt ? { ownPrompt: settings.prompt } : {}),
  };
}

/** The `memory` map: a value that is not a positive whole number is ignored with a notice, never an error. */
function parseMemorySettings(raw: unknown): { values?: Partial<MemorySettings>; notices: string[] } {
  if (raw === undefined || raw === null) return { notices: [] };
  if (typeof raw !== "object" || Array.isArray(raw))
    return { notices: [`${SETTINGS_PATH}: memory must be a mapping of settings; ignored`] };
  const values: Partial<MemorySettings> = {};
  const notices: string[] = [];
  for (const [key, name] of Object.entries(MEMORY_KEYS)) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) values[name] = value;
    else
      notices.push(
        `${SETTINGS_PATH}: memory.${key} must be a positive whole number, got ${JSON.stringify(value)}; using ${MEMORY_DEFAULTS[name]}`,
      );
  }
  return { ...(Object.keys(values).length > 0 ? { values } : {}), notices };
}

/** The memory settings a run uses: the file's valid values over the defaults, `max_loaded_lines` clamped. */
export function resolveMemorySettings(settings: RepoSettings | undefined): { settings: MemorySettings; notices: string[] } {
  const notices = [...(settings?.memoryNotices ?? [])];
  const merged = { ...MEMORY_DEFAULTS, ...settings?.memory };
  if (merged.maxLoadedLines > MAX_LOADED_LINES_CEILING) {
    notices.push(
      `${SETTINGS_PATH}: memory.max_loaded_lines ${merged.maxLoadedLines} is above the limit; using ${MAX_LOADED_LINES_CEILING}`,
    );
    merged.maxLoadedLines = MAX_LOADED_LINES_CEILING;
  }
  return { settings: merged, notices };
}

/**
 * The one-line notice for a repository with no `.wachiman.yml` where the run read it (`where`: the base commit, the merge-base or HEAD). It goes to the job
 * summary, the job log and the local command's stderr, never to the review comment, which a consumer's tooling parses.
 */
export const missingSettingsNotice = (where: string) =>
  `No ${SETTINGS_PATH} at ${where}: path rules are off and the review rules use their defaults. See https://github.com/niway-dev/wachiman/blob/main/docs/configuration.md#the-settings-file-wachimanyml`;

/** The warning for a broken file that a run ignores (it never blocks a review): what was wrong, and that defaults apply. */
export const ignoredSettingsNote = (reason: string, where: string) =>
  `ignored ${SETTINGS_PATH} at ${where}: ${reason.trim().replace(/\.$/, "")}; using defaults`;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

const FAMILIES = Object.keys(PER_BATCH_USD);
const CLAUDE_ID = new RegExp(`^(claude-)?(${FAMILIES.join("|")})(-|$)`);

/**
 * Whether Wachiman knows `model` as a Claude one: its id has the shape of Claude's own
 * (`claude-sonnet-5-5`) or is a bare family alias (`sonnet`), for a family in the measured cost
 * table (`PER_BATCH_USD`). A substring would let `my-sonnet-proxy` through.
 */
export const isKnownClaudeModel = (model: string) => CLAUDE_ID.test(model.toLowerCase());

/** Whether `model` is clearly not an OpenAI Codex model: another provider's family, an OpenCode route or a `#variant`. A custom proxy id is left to Codex. */
export const isIncompatibleCodexModel = (model: string): boolean => {
  const lower = model.trim().toLowerCase();
  return (
    model.includes("#") ||
    isKnownClaudeModel(lower) ||
    isKnownAntigravityModel(lower) ||
    lower.startsWith("opencode-go/") ||
    lower.startsWith("opencode/")
  );
};

/** Whether `model` is an OpenAI model accepted by the Codex adapter: a priced id, or a gpt-/o<n>/codex- id without a `#variant`. */
export const isKnownCodexModel = (model: string): boolean => {
  if (model.includes("#")) return false;
  const lower = model.trim().toLowerCase();
  return Object.hasOwn(CODEX_PRICES, lower) || /^(gpt-|o[1-9](-|$)|codex-)/i.test(lower);
};

/** Whether `model` is a Gemini model accepted by the Antigravity adapter. */
export const isKnownAntigravityModel = (model: string) => {
  const lower = model.toLowerCase();
  return Object.hasOwn(ANTIGRAVITY_PRICES, antigravityBaseModel(lower)) || lower.startsWith("gemini-");
};

/** Whether `model` is an OpenCode model accepted by the OpenCode adapter in `auth` mode. Bare Claude/OpenAI ids require an explicit OpenCode prefix so another provider's `.wachiman.yml` is skipped cleanly. */
export const isKnownOpencodeModel = (model: string, auth: OpencodeAuth = "subscription") => {
  const lower = model.trim().toLowerCase();
  if (auth === "api-key" && !lower.includes("/")) return false;
  if (lower.startsWith("opencode-go/") || lower.startsWith("opencode/")) return true;
  if (isKnownClaudeModel(lower) || /^(gpt|o[1-9])(-|$)/i.test(lower)) return false;
  return Object.hasOwn(OPENCODE_PRICES, opencodeBaseModel(lower, auth));
};

/** Whether `model` is an OpenCode free-tier model accepted by the `opencode-free` adapter. */
export const isKnownOpencodeFreeModel = (model: string) => isFreeModelSlug(model);

/** Why a file model is skipped on this provider, or undefined when it applies. Shared by runs and `wachiman doctor`. */
export function skippedFileModel(provider: string, model: string, auth?: OpencodeAuth): string | undefined {
  if (provider === "claude-code") {
    return isKnownClaudeModel(model) ? undefined : `not a Claude model Wachiman knows (its id is not claude-<${FAMILIES.join("|")}>-...)`;
  }
  if (provider === "antigravity") {
    return isKnownAntigravityModel(model) ? undefined : "not a Gemini model for Antigravity (its id does not start with gemini-)";
  }
  if (provider === "codex") {
    return isKnownCodexModel(model) ? undefined : "not an OpenAI Codex model Wachiman knows (its id is not gpt-, o<n> or codex-...)";
  }
  if (provider === "opencode") {
    const mode = auth ?? "subscription";
    if (mode === "api-key" && !model.includes("/")) {
      return "not a full OpenCode model id for api-key mode (use the <provider>/<model> id from `opencode models --standalone`)";
    }
    return isKnownOpencodeModel(model, mode)
      ? undefined
      : "not an OpenCode model Wachiman knows (use opencode-go/<model> or a known OpenCode Go model)";
  }
  if (provider === "opencode-free") {
    return isKnownOpencodeFreeModel(model)
      ? undefined
      : "not an OpenCode free model (use opencode/<model>-free, such as opencode/deepseek-v4.1-flash-free)";
  }
  return undefined;
}

/**
 * The workflow's own config after the file's model or effort was refused: the model, effort and mode fall back to
 * `routed`'s, and the ranker the file set stays, because the refused values have nothing to do with it.
 */
export function withoutFileModelAndEffort(routed: EngineConfig, applied: EngineConfig): EngineConfig {
  return {
    ...routed,
    ranker: applied.ranker,
    rankerSource: applied.rankerSource,
    // The verifier's own model is checked and kept or dropped separately from the main provider's.
    verifierModel: applied.verifierModel,
    verifierModelSource: applied.verifierModelSource,
  };
}

/**
 * `config` with the file's `model` and `effort` where nothing explicit set them: a value that came
 * from the environment is never replaced, and a default always is. On Claude Code a file model
 * that is not a known Claude model is skipped with a warning naming `where` (Claude Code's
 * preflight never checks the model, so it would fail every batch, including the pull request that
 * fixes the file); Codex checks its own price table in preflight.
 */
export function applyRepoSettings(
  config: EngineConfig,
  settings: RepoSettings,
  /**
   * `ranker: true` only for a read of the pull request's base commit (`withBaseSettings`): the file's `ranker` sends
   * code to a third party, so a local read never applies it (docs/features/ranker-service.md).
   */
  opts: { where: string; warn: (line: string) => void; ranker?: boolean; local?: boolean },
): EngineConfig {
  const next = { ...config };
  const alignsDefaultVerifier = (config.provider === "opencode" || config.provider === "codex") && config.verifierProvider === undefined;
  if (config.modelSource === "default" && settings.model !== undefined) {
    const skipped = skippedFileModel(config.provider, settings.model, config.opencodeAuth);
    if (skipped !== undefined) {
      opts.warn(`ignored model "${settings.model}" from ${SETTINGS_PATH} at ${opts.where}: ${skipped}; using ${config.model}`);
    } else {
      next.model = settings.model;
      next.modelSource = "file";
    }
  }
  let verifierFromFile = false;
  let ignoredVerifier: { value: string; reason: string } | undefined;
  if (config.verifierModelSource === "default" && settings.verifierModel !== undefined) {
    const skipped = skippedFileModel(config.verifierProvider ?? config.provider, settings.verifierModel, config.opencodeAuth);
    if (skipped !== undefined) {
      ignoredVerifier = { value: settings.verifierModel, reason: skipped };
    } else {
      next.verifierModel = settings.verifierModel;
      next.verifierModelSource = "file";
      verifierFromFile = true;
    }
  }
  if (!verifierFromFile && config.verifierModelSource === "default" && alignsDefaultVerifier) {
    // On same-provider OpenCode or Codex runs, keep the default verifier aligned with the effective
    // primary model unless `verifier_model` or `WACHIMAN_VERIFIER_MODEL` named one.
    const inherited = next.model;
    next.verifierModel =
      config.provider === "opencode" && config.verifierEffortExplicit && inherited.includes("#") ? inherited.split("#", 1)[0]! : inherited;
  }
  if (ignoredVerifier !== undefined) {
    opts.warn(
      `ignored verifier_model "${ignoredVerifier.value}" from ${SETTINGS_PATH} at ${opts.where}: ${ignoredVerifier.reason}; using ${next.verifierModel}`,
    );
  }
  if (config.effortSource === "default" && settings.effort === EFFORT_AUTO) {
    // Only a local run reads the diff before it calls a model; anywhere else the setting changes nothing.
    if (opts.local) {
      next.effort = AUTO_PROVISIONAL_EFFORT;
      next.effortAuto = true;
      next.effortSource = "file";
    } else {
      opts.warn(
        `ignored effort "auto" from ${SETTINGS_PATH} at ${opts.where}: it is resolved by wachiman local only; using ${config.effort}`,
      );
    }
  } else if (config.effortSource === "default" && settings.effort !== undefined && settings.effort !== EFFORT_AUTO) {
    next.effort = settings.effort;
    delete next.effortAuto;
    next.effortSource = "file";
  }
  if (next.squadSpecialist) {
    // Specialist inheritance across primary and roles: see docs/features/adaptive-squad.md ("Role routing").
    const modelExplicit = next.squadSpecialistModelExplicit === true;
    const effortExplicit = next.squadSpecialistEffortExplicit === true;
    let model = next.squadSpecialist.model;
    if (next.squadSpecialist.provider === next.provider && !modelExplicit) {
      model = next.model;
      if (effortExplicit && next.squadSpecialist.provider === "opencode" && model.includes("#")) {
        model = model.split("#", 1)[0]!;
      }
    }
    next.squadSpecialist = {
      ...next.squadSpecialist,
      model,
      effort: effortExplicit ? next.squadSpecialist.effort : next.effort,
    };
  }
  if (config.modeSource === "default") {
    if (settings.mode !== undefined) {
      next.mode = settings.mode;
      next.modeSource = "file";
      if (settings.modeNotice !== undefined) opts.warn(`${settings.modeNotice} (read at ${opts.where})`);
    } else if (settings.modeNotice !== undefined) {
      opts.warn(`${settings.modeNotice} (read at ${opts.where})`);
    }
  }
  if (config.contextGraphSource === "default") {
    if (settings.contextGraph !== undefined) {
      next.contextGraph = settings.contextGraph;
      next.contextGraphSource = "file";
    } else if (settings.contextGraphNotice !== undefined) {
      opts.warn(`${settings.contextGraphNotice} (read at ${opts.where})`);
    }
  }
  if (opts.ranker && config.rankerSource === "default") {
    if (settings.ranker !== undefined) {
      next.ranker = settings.ranker;
      next.rankerSource = "file";
    } else if (settings.rankerNotice !== undefined) {
      opts.warn(`${settings.rankerNotice} (read at ${opts.where})`);
    }
  }
  return next;
}

/** Whether the file may change anything: only a default is ever replaced, so an explicit pair needs no read. */
export const wantsRepoSettings = (
  config: Pick<EngineConfig, "modelSource" | "effortSource" | "modeSource"> &
    Partial<Pick<EngineConfig, "rankerSource" | "contextGraphSource" | "verify" | "verifierModelSource">>,
  /** `ranker: true` for the pull request path, which reads `ranker` from the base commit; a local read leaves it out. */
  opts: { ranker?: boolean } = {},
) =>
  config.modelSource === "default" ||
  config.effortSource === "default" ||
  config.modeSource === "default" ||
  config.contextGraphSource === "default" ||
  (config.verify === true && config.verifierModelSource === "default") ||
  (opts.ranker === true && config.rankerSource === "default");

/** `model`, `verifier_model`, `effort` and `mode` that came from the file, for a log line; undefined when none did. */
export function fileSettingsNote(
  config: Pick<EngineConfig, "model" | "modelSource" | "effort" | "effortSource" | "mode" | "modeSource"> &
    Partial<Pick<EngineConfig, "effortAuto">> &
    Partial<
      Pick<EngineConfig, "ranker" | "rankerSource" | "contextGraph" | "contextGraphSource" | "verifierModel" | "verifierModelSource">
    >,
  where: string,
): string | undefined {
  const parts = [
    ...(config.modelSource === "file" ? [`model ${config.model}`] : []),
    ...(config.verifierModelSource === "file" ? [`verifier_model ${config.verifierModel}`] : []),
    ...(config.effortSource === "file" ? [`effort ${config.effortAuto ? EFFORT_AUTO : config.effort}`] : []),
    ...(config.modeSource === "file" ? [`mode ${config.mode}`] : []),
    ...(config.rankerSource === "file" ? [`ranker ${config.ranker}`] : []),
    ...(config.contextGraphSource === "file" ? [`context_graph ${config.contextGraph}`] : []),
  ];
  return parts.length === 0 ? undefined : `${parts.join(", ")} from ${SETTINGS_PATH} at ${where}`;
}

export interface EffectiveSetting {
  value: string;
  source: SettingSource;
  /** Set when the file's model was skipped (a run would ignore it); `value` is then the default. */
  skipped?: string;
}

/**
 * What a run in this environment would use for the model and the effort, and why. Read-only and
 * forgiving, for `wachiman doctor`: an unusable environment value is reported as it is, never thrown.
 */
export function effectiveSettings(
  env: Record<string, string | undefined>,
  settings: RepoSettings | undefined,
): { model: EffectiveSetting; effort: EffectiveSetting } {
  const first = (...names: string[]) => names.map((n) => env[n]).find((v) => v !== undefined && v !== "");
  const provider = first("WACHIMAN_PROVIDER") ?? "claude-code";
  const model = first("WACHIMAN_MODEL");
  const effort = first("WACHIMAN_EFFORT");
  const defaultModel = DEFAULT_MODELS[provider as keyof typeof DEFAULT_MODELS] ?? DEFAULT_MODELS["claude-code"];
  const opencodeAuth: OpencodeAuth = env.WACHIMAN_OPENCODE_AUTH?.trim() === "api-key" ? "api-key" : "subscription";
  const skipped = settings?.model !== undefined ? skippedFileModel(provider, settings.model, opencodeAuth) : undefined;
  return {
    model:
      model !== undefined
        ? { value: model, source: "env" }
        : settings?.model !== undefined && skipped === undefined
          ? { value: settings.model, source: "file" }
          : { value: defaultModel, source: "default", ...(skipped !== undefined ? { skipped } : {}) },
    effort:
      effort !== undefined
        ? { value: effort, source: "env" }
        : settings?.effort !== undefined
          ? { value: settings.effort, source: "file" }
          : AUTO_EFFORT_PROVIDERS.includes(provider)
            ? { value: EFFORT_AUTO, source: "default" }
            : { value: DEFAULT_EFFORT, source: "default" },
  };
}
