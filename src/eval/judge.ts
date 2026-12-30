import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError, type ProviderName } from "../config";
import { runProvider, type CallLimits, type CallRecorder } from "../engine";
import { openUsageRun } from "../local-usage";
import { codexSignInHome, DEFAULT_MODELS, getProvider as defaultGetProvider, PROVIDER_NAMES } from "../providers";
import { DEFAULT_VERIFIER_MODEL } from "../config";
import type { Effort } from "../providers/types";
import { listCellJudgments, saveJudgment, type EvalJudgmentRow } from "./store";
import type { EvalBug, EvalCase, EvalFinding } from "./types";

const [CLAUDE_CODE, CODEX, ANTIGRAVITY, OPENCODE, OPENCODE_FREE] = PROVIDER_NAMES;

export const SAME_FAMILY_WARNING = "warning: judging on the same provider family as the arm";
export const JUDGE_PROMPT_VERSION = "judge-v1";
const JUDGE_EFFORT: Effort = "high";
const JUDGE_MAX_TURNS = 16;
const JUDGE_TIMEOUT_S = 300;

export interface JudgeSelection {
  provider: ProviderName;
  model: string;
  sameFamily: boolean;
  warning?: string;
}

export type JudgeProbe = (provider: ProviderName, model: string) => boolean;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function providerFamily(provider: ProviderName): string {
  return provider === OPENCODE || provider === OPENCODE_FREE ? "opencode" : provider;
}

export function parseJudgeSpec(spec: string): { provider: ProviderName; model: string } {
  const trimmed = spec.trim();
  if (trimmed === "") throw new UsageError("--judge cannot be empty.");
  const colon = trimmed.indexOf(":");
  const rawProvider = colon === -1 ? trimmed : trimmed.slice(0, colon);
  if (!(PROVIDER_NAMES as readonly string[]).includes(rawProvider)) {
    throw new UsageError(`--judge provider must be one of ${PROVIDER_NAMES.join(", ")}, got "${rawProvider}".`);
  }
  const provider = rawProvider as ProviderName;
  const rawModel = colon === -1 ? undefined : trimmed.slice(colon + 1).trim();
  if (rawModel === "") throw new UsageError('--judge model after ":" cannot be empty.');
  return { provider, model: rawModel ?? selectModel(provider) };
}

function usesSubscription(provider: ProviderName, env: Record<string, string | undefined>): boolean {
  switch (provider) {
    case CLAUDE_CODE:
      return !env.ANTHROPIC_API_KEY?.trim() && !env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
    case CODEX:
      return !env.OPENAI_API_KEY?.trim();
    case OPENCODE:
      return !env.OPENCODE_API_KEY?.trim() && !env.OPENCODE_AUTH_JSON?.trim();
    case ANTIGRAVITY:
    case OPENCODE_FREE:
      return true;
  }
}

function makeJudgeAdapter(
  selection: Pick<JudgeSelection, "provider" | "model">,
  env: Record<string, string | undefined>,
  getProvider = defaultGetProvider,
) {
  const subscription = usesSubscription(selection.provider, env);
  return getProvider(selection.provider, {
    model: selection.model,
    dryRun: false,
    effort: JUDGE_EFFORT,
    ...(subscription ? { auth: "subscription" as const } : {}),
    ...(selection.provider === CODEX ? { signInHome: codexSignInHome(env) } : {}),
  });
}

/** The judge is a secondary role, like the verifier: on Claude Code it does not follow the review's default model. */
function selectModel(provider: ProviderName): string {
  return provider === CLAUDE_CODE ? DEFAULT_VERIFIER_MODEL : DEFAULT_MODELS[provider];
}

export function resolveJudgeProvider(
  armProvider: ProviderName,
  explicitJudge: string | undefined,
  env: Record<string, string | undefined>,
  probe?: JudgeProbe,
): JudgeSelection {
  if (explicitJudge !== undefined) {
    const parsed = parseJudgeSpec(explicitJudge);
    const sameFamily = providerFamily(parsed.provider) === providerFamily(armProvider);
    return {
      ...parsed,
      sameFamily,
      ...(sameFamily ? { warning: SAME_FAMILY_WARNING } : {}),
    };
  }
  const runProbe: JudgeProbe =
    probe ??
    ((provider, model) => {
      try {
        makeJudgeAdapter({ provider, model }, env).preflight();
        return true;
      } catch {
        return false;
      }
    });
  const candidates: { provider: ProviderName; model: string }[] = [
    { provider: ANTIGRAVITY, model: selectModel(ANTIGRAVITY) },
    { provider: CLAUDE_CODE, model: selectModel(CLAUDE_CODE) },
  ].filter((candidate) => providerFamily(candidate.provider) !== providerFamily(armProvider));
  for (const candidate of candidates) {
    if (runProbe(candidate.provider, candidate.model)) return { ...candidate, sameFamily: false };
  }
  return {
    provider: armProvider,
    model: selectModel(armProvider),
    sameFamily: true,
    warning: SAME_FAMILY_WARNING,
  };
}

export const JUDGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["bug_matches"],
  properties: {
    bug_matches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["bug_id", "caught", "matched_finding_index", "rationale"],
        properties: {
          bug_id: { type: "string" },
          caught: { type: "boolean" },
          matched_finding_index: { type: ["integer", "null"] },
          rationale: { type: "string" },
        },
      },
    },
  },
} as const;

export interface JudgeMatch {
  bugId: string;
  caught: boolean;
  matchedFindingIndex: number | null;
  matchedSeverity: string | null;
  rationale: string;
}

export function severityMeets(severity: string | null | undefined, minSeverity: EvalBug["minSeverity"]): boolean {
  const value = (severity ?? "").toLowerCase();
  if (minSeverity === "blocker") return value === "blocker";
  return value === "blocker" || value === "fix";
}

export function parseJudgeOutput(raw: unknown, bugs: readonly EvalBug[], findings: readonly EvalFinding[]): JudgeMatch[] {
  if (!isRecord(raw) || !Array.isArray(raw.bug_matches)) throw new Error("judge output must have a bug_matches array");
  const bugById = new Map(bugs.map((bug) => [bug.id, bug]));
  const seen = new Set<string>();
  const byBug = new Map<string, JudgeMatch>();
  for (const item of raw.bug_matches) {
    if (!isRecord(item)) throw new Error("judge output bug_matches entries must be objects");
    const bugId = item.bug_id;
    if (typeof bugId !== "string" || !bugById.has(bugId)) throw new Error(`judge output names an unknown bug: ${JSON.stringify(bugId)}`);
    if (seen.has(bugId)) throw new Error(`judge output names bug "${bugId}" twice`);
    seen.add(bugId);
    if (typeof item.caught !== "boolean") throw new Error(`judge output bug "${bugId}" caught must be a boolean`);
    if (typeof item.rationale !== "string") throw new Error(`judge output bug "${bugId}" rationale must be a string`);
    let matchedFindingIndex: number | null = null;
    if (item.matched_finding_index !== null && item.matched_finding_index !== undefined) {
      const index = item.matched_finding_index;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= findings.length) {
        throw new Error(`judge output bug "${bugId}" matched_finding_index is out of bounds`);
      }
      matchedFindingIndex = index;
    }
    const matchedSeverity = matchedFindingIndex === null ? null : findings[matchedFindingIndex]!.severity;
    let caught = item.caught;
    if (caught) {
      if (matchedFindingIndex === null) throw new Error(`judge output bug "${bugId}" is caught without matched_finding_index`);
      if (!severityMeets(matchedSeverity, bugById.get(bugId)!.minSeverity)) caught = false;
    }
    byBug.set(bugId, { bugId, caught, matchedFindingIndex, matchedSeverity, rationale: item.rationale });
  }
  for (const bug of bugs) if (!seen.has(bug.id)) throw new Error(`judge output is missing bug "${bug.id}"`);
  return bugs.map((bug) => byBug.get(bug.id)!);
}

export function buildJudgePrompt(params: { bugs: readonly EvalBug[]; findings: readonly EvalFinding[]; headSnapshotDir: string }): string {
  const bugs = params.bugs.map((bug) => ({
    id: bug.id,
    description: bug.description,
    ...(bug.files !== undefined ? { files: bug.files } : {}),
    minSeverity: bug.minSeverity ?? "fix",
  }));
  const findings = params.findings.map((finding, index) => ({
    index,
    file: finding.path,
    line: finding.line,
    severity: finding.severity,
    topic: finding.topic,
    title: finding.title,
    body: finding.body,
  }));
  return [
    "You are an independent judge checking whether a code review's findings identify known bugs in a change.",
    `The full code at the head commit is read-only in ${params.headSnapshotDir}. Use read, glob and grep only. Before declaring a match, open the cited file and line in that directory and verify the bug and the cited code; never trust a finding's prose alone.`,
    `Known bugs:\n${JSON.stringify(bugs, null, 2)}`,
    `Review findings (zero-based index):\n${JSON.stringify(findings, null, 2)}`,
    'For every known bug decide whether a finding identifies that bug. When matched, set caught true, matched_finding_index to that finding\'s index, and the finding must be at least the bug\'s minSeverity ("fix" means blocker or fix; "blocker" means blocker only). If no finding identifies it, set caught false and matched_finding_index to null.',
    "Return only the JSON object matching the schema, one entry per known bug id.",
  ].join("\n\n");
}

export function judgeFingerprint(selection: Pick<JudgeSelection, "provider" | "model">): string {
  return createHash("sha256").update(`${JUDGE_PROMPT_VERSION}\n${selection.provider}\n${selection.model}`).digest("hex");
}

export interface JudgeCaseParams {
  db: Database;
  cacheId: number;
  caseInfo: EvalCase;
  findings: readonly EvalFinding[];
  headSnapshotDir: string;
  repoDir: string;
  judge: JudgeSelection;
  env: Record<string, string | undefined>;
  budgetRemainingUsd: number;
  warn?: (line: string) => void;
  log?: (line: string) => void;
  getProvider?: typeof defaultGetProvider;
  now?: () => Date;
  baseSha?: string | null;
  headSha?: string;
  wachimanVersion?: string;
}

export interface JudgeCaseOutcome {
  judgments: EvalJudgmentRow[];
  cached: number;
  called: boolean;
  costUsd: number;
  costKnown: boolean;
  sameFamily: boolean;
  budgetSkipped: boolean;
  missingBugs: string[];
  error?: string;
}

function orderedJudgments(bugs: readonly EvalBug[], rows: readonly EvalJudgmentRow[]): EvalJudgmentRow[] {
  const byBug = new Map(rows.map((row) => [row.bug_id, row]));
  return bugs.flatMap((bug) => {
    const row = byBug.get(bug.id);
    return row === undefined ? [] : [row];
  });
}

export async function judgeCaseFindings(params: JudgeCaseParams): Promise<JudgeCaseOutcome> {
  const bugs = params.caseInfo.bugs ?? [];
  if (params.caseInfo.kind !== "bug" || bugs.length === 0) {
    throw new UsageError(`Case ${params.caseInfo.id} is not a bug case.`);
  }
  const fingerprint = judgeFingerprint(params.judge);
  const existing = orderedJudgments(bugs, listCellJudgments(params.db, params.cacheId, fingerprint));
  const seen = new Set(existing.map((row) => row.bug_id));
  const missing = bugs.filter((bug) => !seen.has(bug.id));
  const base = {
    cached: existing.length,
    called: false,
    costUsd: 0,
    costKnown: true,
    sameFamily: params.judge.sameFamily,
    budgetSkipped: false,
    missingBugs: missing.map((bug) => bug.id),
  };
  if (missing.length === 0) return { ...base, judgments: existing };

  const warn = params.warn ?? (() => {});
  const log = params.log ?? (() => {});
  let adapter: ReturnType<typeof makeJudgeAdapter>;
  try {
    adapter = makeJudgeAdapter(params.judge, params.env, params.getProvider ?? defaultGetProvider);
    adapter.preflight();
  } catch (error) {
    return {
      ...base,
      judgments: existing,
      error: `judge preflight failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (params.budgetRemainingUsd <= 0) {
    return { ...base, judgments: existing, budgetSkipped: true };
  }

  const scratch = mkdtempSync(join(tmpdir(), "wachiman-eval-judge-"));
  const usage = await openUsageRun(params.env, warn, undefined, params.repoDir);
  let result: Awaited<ReturnType<typeof runProvider>> | undefined;
  try {
    const recorder: CallRecorder | undefined = usage.begin({
      repoDir: params.repoDir,
      configDir: params.repoDir,
      command: "eval",
      targetKind: "commit",
      ...(params.baseSha !== undefined && params.baseSha !== null ? { baseSha: params.baseSha } : {}),
      ...(params.headSha !== undefined ? { headSha: params.headSha } : {}),
      wachimanVersion: params.wachimanVersion ?? "unknown",
      provider: params.judge.provider,
      model: params.judge.model,
      effort: JUDGE_EFFORT,
      credential: adapter.auth ?? "api-key",
    });
    const limits: CallLimits = {
      model: params.judge.model,
      maxTurns: JUDGE_MAX_TURNS,
      callTimeoutS: JUDGE_TIMEOUT_S,
    };
    const prompt = buildJudgePrompt({
      bugs: missing,
      findings: params.findings,
      headSnapshotDir: params.headSnapshotDir,
    });
    result = await runProvider(
      {
        provider: adapter,
        log,
        warn,
        ...(recorder ? { usage: recorder } : {}),
      },
      limits,
      scratch,
      { operation: "judge", label: `eval judge ${params.caseInfo.id}` },
      prompt,
      scratch,
      params.budgetRemainingUsd,
      JUDGE_SCHEMA,
      [params.headSnapshotDir],
    );
    const costUsd = result.costUsd;
    const costKnown = result.costKnown !== false;
    usage.end({ state: result.isError ? "failed" : "complete", stop: result.terminalReason });
    if (result.isError) {
      return {
        ...base,
        called: true,
        costUsd,
        costKnown,
        judgments: existing,
        error: `the call failed (${result.terminalReason || "error"})${result.errorText ? `: ${result.errorText.slice(0, 200)}` : ""}`,
      };
    }
    let matches: JudgeMatch[];
    try {
      matches = parseJudgeOutput(result.structuredOutput, missing, params.findings);
    } catch (error) {
      return {
        ...base,
        called: true,
        costUsd,
        costKnown,
        judgments: existing,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const createdAt = (params.now?.() ?? new Date()).toISOString();
    matches.forEach((match, index) => {
      saveJudgment(params.db, {
        cacheId: params.cacheId,
        bugId: match.bugId,
        judgeFingerprint: fingerprint,
        sameFamily: params.judge.sameFamily,
        caught: match.caught,
        matchedFindingIndex: match.matchedFindingIndex,
        matchedSeverity: match.matchedSeverity,
        rationale: match.rationale,
        judgeCostUsd: index === 0 ? costUsd : 0,
        judgeCostKnown: index === 0 ? costKnown : true,
        createdAt,
      });
    });
    const all = orderedJudgments(bugs, listCellJudgments(params.db, params.cacheId, fingerprint));
    return {
      ...base,
      judgments: all,
      cached: existing.length,
      called: true,
      costUsd,
      costKnown,
      missingBugs: [],
    };
  } catch (error) {
    usage.end({ state: "failed", stop: "error" });
    const costUsd = result?.costUsd ?? Math.max(0, params.budgetRemainingUsd);
    const costKnown = result === undefined ? false : result.costKnown !== false;
    return {
      ...base,
      judgments: existing,
      called: true,
      costUsd,
      costKnown,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    usage.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
