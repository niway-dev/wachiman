import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { UsageError, type ProviderName } from "../config";
import { localInstructions, localMemorySource, localRepoSettings } from "../connectors/local-git";
import { FOCUS_PATH, INSTRUCTION_PATHS, OLD_FOCUS_PATHS, instructionFileOf, type InstructionFile } from "../engine";
import { spawnGit, type GitRunner } from "../evidence";
import { repositoryKey } from "../history/store";
import { runLocal, type LocalArgs, type LocalDeps, type LocalEvalMode, type LocalResultInfo } from "../local";
import { ARCHIVE_FILE, type MemorySource } from "../memory/load";
import type { OwnPromptRole } from "../own-prompt";
import { parseRepoSettings, SETTINGS_PATH, type RepoSettings } from "../repo-settings";
import { getProvider as defaultGetProvider } from "../providers";
import { buildArmEnv, declaredArmFingerprint, resolveArmConfig } from "./arms";
import { compareRun } from "./compare";
import { buildZeroLeakFixture, resolveCaseCommits } from "./fixture";
import { judgeCaseFindings, parseJudgeSpec, resolveJudgeProvider, type JudgeSelection } from "./judge";
import { parseResultFindings } from "./score";
import {
  claimCell,
  completeCell,
  createEvalRun,
  addArmRun,
  findCompleteCell,
  openEvalDatabase,
  recordRunCell,
  updateEvalRun,
  evalDatabasePath,
  type CellKey,
  type CompleteCellInput,
} from "./store";
import { checkTemporalLeakage, loadEvalSuite } from "./suite";
import { EVAL_RUN_RESULT_FORMAT, type ArmSpec, type EvalCase } from "./types";
import { wachimanHome } from "../accounts/config";

const GIT_TIMEOUT_MS = 30_000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const noop = () => {};

export type EvalSplitFilter = "dev" | "holdout" | "all";

export interface EvalRunOptions {
  suitePath: string;
  arms: ArmSpec[];
  split: EvalSplitFilter;
  runs: number;
  budget: number;
  dryRun: boolean;
  noCache: boolean;
  noJudge: boolean;
  judge?: string;
  format: "terminal" | "json";
}

export interface EvalRunIo {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
}

export interface EvalRunDeps {
  runLocal?: typeof runLocal;
  buildFixture?: typeof buildZeroLeakFixture;
  localDeps?: LocalDeps;
  now?: () => Date;
  version?: string;
  databasePath?: string;
  git?: GitRunner;
  judgeProbe?: (provider: ProviderName, model: string) => boolean;
  judgeGetProvider?: typeof defaultGetProvider;
  judgeCase?: typeof judgeCaseFindings;
}

export interface EvalRunSummary {
  format: typeof EVAL_RUN_RESULT_FORMAT;
  runId?: string;
  status: string;
  dryRun: boolean;
  suitePath: string;
  split: string;
  arms: string[];
  cases: string[];
  runsPerCase: number;
  cells: number;
  cached: number;
  complete: number;
  notMeasured: number;
  failed: number;
  skipped: number;
  pending: number;
  budgetUsd: number;
  spentUsd: number;
}

function readPackageVersion(): string {
  try {
    const path = join(import.meta.dir, "..", "..", "package.json");
    if (!existsSync(path)) return "unknown";
    const pkg = JSON.parse(readFileSync(path, "utf8")) as { name?: string; version?: string };
    return pkg.name === "wachiman" ? String(pkg.version) : "unknown";
  } catch {
    return "unknown";
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      out[key] = canonical(entry);
    }
    return out;
  }
  return value;
}

const hashValue = (value: unknown) => sha256(JSON.stringify(canonical(value)) ?? "undefined");

const hashInstructions = (files: readonly InstructionFile[]) =>
  hashValue(
    [...files].map((f) => ({ path: f.path, content: f.content, truncated: f.truncated })).sort((a, b) => a.path.localeCompare(b.path)),
  );

const hashMemory = (files: Record<string, string>) =>
  hashValue(
    Object.keys(files)
      .sort()
      .map((name) => [name, files[name]]),
  );

const fsFailure = (what: string, error: unknown) =>
  new UsageError(`Could not read ${what}: ${error instanceof Error ? error.message : String(error)}`);

const isMissing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

function readWorkingTreeFile(repoDir: string, path: string): InstructionFile | null {
  const full = resolve(repoDir, path);
  try {
    if (!statSync(full).isFile()) return null;
    return instructionFileOf(path, readFileSync(full));
  } catch (error) {
    if (isMissing(error)) return null;
    throw fsFailure(path, error);
  }
}

function readWorkingTreeInstructions(repoDir: string): InstructionFile[] {
  return instructionsFromWorkingTree(repoDir).files;
}

function instructionsFromWorkingTree(repoDir: string): { baseSha: string; files: InstructionFile[] } {
  const files: InstructionFile[] = [];
  for (const path of INSTRUCTION_PATHS) {
    let found = readWorkingTreeFile(repoDir, path);
    if (!found && path === FOCUS_PATH) {
      for (const old of OLD_FOCUS_PATHS) {
        found = readWorkingTreeFile(repoDir, old);
        if (found) break;
      }
    }
    if (found) files.push(found);
  }
  return { baseSha: "", files };
}

function readWorkingTreeSettings(repoDir: string): RepoSettings | undefined {
  const path = join(repoDir, SETTINGS_PATH);
  try {
    if (!existsSync(path)) return undefined;
    return parseRepoSettings(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (isMissing(error)) return undefined;
    throw fsFailure(path, error);
  }
}

function workingTreeMemorySource(repoDir: string): MemorySource {
  const dir = join(repoDir, ".wachiman", "memory");
  return {
    list: () => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
          .map((entry) => entry.name)
          .sort();
      } catch (error) {
        if (isMissing(error)) return [];
        throw fsFailure(dir, error);
      }
    },
    read: (name) => {
      const full = join(dir, name);
      try {
        if (!statSync(full).isFile()) return null;
        return instructionFileOf(name, readFileSync(full)).content;
      } catch (error) {
        if (isMissing(error)) return null;
        throw fsFailure(full, error);
      }
    },
    settings: () => readWorkingTreeSettings(repoDir),
  };
}

function readMemoryFiles(source: MemorySource): Record<string, string> {
  const files: Record<string, string> = {};
  let names: string[];
  try {
    names = source.list();
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (isMissing(error)) return files;
    throw fsFailure("repository memory", error);
  }
  for (const name of names) {
    if (name === ARCHIVE_FILE) continue;
    try {
      const text = source.read(name);
      if (text !== null) files[name] = text;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      if (isMissing(error)) continue;
      throw fsFailure(`memory file ${name}`, error);
    }
  }
  return files;
}

function readBaseSettings(repoDir: string, baseSha: string | null, git: GitRunner): RepoSettings | undefined {
  if (baseSha === null) return undefined;
  try {
    return localRepoSettings(repoDir, baseSha, git);
  } catch (error) {
    if (error instanceof UsageError) return undefined;
    throw error;
  }
}

function readCommitFileText(repoDir: string, sha: string, path: string, git: GitRunner): string | null {
  const out = git(["show", `${sha}:${path}`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  return out.status === 0 && !out.error ? out.stdout : null;
}

interface Overlay {
  evalMode: LocalEvalMode;
  settings?: RepoSettings;
  settingsMode: string;
  settingsHash: string;
  instructionsMode: string;
  instructionsHash: string;
  memoryMode: string;
  memoryHash: string;
  promptHash: string;
  prompt?: { runs: OwnPromptRole; tempFile: string; content: string };
}

interface PreparedCell {
  overlay: Overlay;
  fingerprint: string;
}

function prepareOverlay(
  repoDir: string,
  caseInfo: { baseSha: string | null; headSha: string; id: string },
  arm: ArmSpec,
  armEnv: Record<string, string | undefined>,
  wachimanVersion: string,
  git: GitRunner,
): PreparedCell {
  let settingsOverride: LocalEvalMode["settingsOverride"] = "base";
  let settings: RepoSettings | undefined;
  let settingsMode = "base";
  let settingsHash: string;
  if (arm.settings === "working-tree") {
    settingsMode = "working-tree";
    const parsed = readWorkingTreeSettings(repoDir);
    settings = parsed;
    settingsOverride = { settings: parsed ?? {} };
    settingsHash = hashValue(parsed ?? {});
  } else if (arm.settings !== undefined && arm.settings !== "base") {
    settingsMode = "file";
    const path = resolve(repoDir, arm.settings.file);
    if (!existsSync(path)) throw new UsageError(`Arm ${arm.name}: settings file ${arm.settings.file} was not found.`);
    settings = parseRepoSettings(readFileSync(path, "utf8"));
    settingsOverride = { settings };
    settingsHash = hashValue(settings);
  } else {
    settings = readBaseSettings(repoDir, caseInfo.baseSha, git);
    settingsHash = hashValue(settings);
  }

  let instructionsOverride: LocalEvalMode["instructionsOverride"] = "base";
  let instructionsMode = "base";
  let instructionFiles: InstructionFile[];
  if (arm.instructions === "none") {
    instructionsMode = "none";
    instructionsOverride = "none";
    instructionFiles = [];
  } else if (arm.instructions === "working-tree") {
    instructionsMode = "working-tree";
    instructionFiles = readWorkingTreeInstructions(repoDir);
    instructionsOverride = { files: instructionFiles };
  } else if (arm.instructions !== undefined && arm.instructions !== "base") {
    instructionsMode = "file";
    const file = readWorkingTreeFile(repoDir, arm.instructions.file);
    if (!file) throw new UsageError(`Arm ${arm.name}: instructions file ${arm.instructions.file} was not found.`);
    instructionFiles = [file];
    instructionsOverride = { files: instructionFiles };
  } else if (caseInfo.baseSha !== null) {
    instructionFiles = localInstructions(repoDir, caseInfo.baseSha, noop, git).files;
  } else {
    instructionFiles = [];
  }
  const instructionsHash = hashInstructions(instructionFiles);

  let memoryOverride: LocalEvalMode["memoryOverride"] = "base";
  let memoryMode = "base";
  let memoryFiles: Record<string, string>;
  if (arm.memory === "off") {
    memoryMode = "off";
    memoryOverride = "off";
    memoryFiles = {};
  } else if (arm.memory === "working-tree") {
    memoryMode = "working-tree";
    const source = workingTreeMemorySource(repoDir);
    memoryOverride = source;
    memoryFiles = readMemoryFiles(source);
  } else if (caseInfo.baseSha !== null) {
    const source = localMemorySource(repoDir, caseInfo.baseSha, git, noop);
    memoryFiles = readMemoryFiles(source);
  } else {
    memoryFiles = {};
  }
  const memoryHash = hashMemory(memoryFiles);

  let prompt: Overlay["prompt"];
  let promptHash = "";
  if (arm.prompt !== undefined) {
    const path = resolve(repoDir, arm.prompt.file);
    if (!existsSync(path)) throw new UsageError(`Arm ${arm.name}: prompt file ${arm.prompt.file} was not found.`);
    const content = readFileSync(path, "utf8");
    promptHash = hashValue({ runs: arm.prompt.runs, content });
    prompt = {
      runs: arm.prompt.runs,
      tempFile: `.wachiman-eval-prompt-${sha256(content).slice(0, 12)}.md`,
      content,
    };
  } else if (settings?.prompt !== undefined) {
    const promptFile = settings.prompt.file;
    const content = caseInfo.baseSha !== null ? readCommitFileText(repoDir, caseInfo.baseSha, promptFile, git) : null;
    if (content !== null) promptHash = hashValue({ runs: settings.prompt.runs, content });
  }

  const evalMode: LocalEvalMode = { instructionsOverride, memoryOverride, settingsOverride };
  const fingerprint = declaredArmFingerprint({
    arm,
    armEnv,
    ...(settings !== undefined ? { settings } : {}),
    instructionsMode,
    instructionsHash,
    memoryMode,
    memoryHash,
    settingsMode,
    settingsHash,
    promptHash,
    wachimanVersion,
  });
  return {
    overlay: {
      evalMode,
      ...(settings !== undefined ? { settings } : {}),
      settingsMode,
      settingsHash,
      instructionsMode,
      instructionsHash,
      memoryMode,
      memoryHash,
      promptHash,
      ...(prompt !== undefined ? { prompt } : {}),
    },
    fingerprint,
  };
}

const cellKeyFor = (
  repoKey: string,
  c: EvalCase,
  baseSha: string | null,
  headSha: string,
  fingerprint: string,
  version: string,
  runIndex: number,
): CellKey => ({
  repoKey,
  caseId: c.id,
  baseSha: baseSha ?? "",
  headSha,
  armFingerprint: fingerprint,
  wachimanVersion: version,
  runIndex,
});

function emptySummary(opts: EvalRunOptions, suitePath: string, cases: EvalCase[]): EvalRunSummary {
  return {
    format: EVAL_RUN_RESULT_FORMAT,
    status: opts.dryRun ? "dry_run" : "running",
    dryRun: opts.dryRun,
    suitePath,
    split: opts.split,
    arms: opts.arms.map((arm) => arm.name),
    cases: cases.map((c) => c.id),
    runsPerCase: opts.runs,
    cells: cases.length * opts.arms.length * opts.runs,
    cached: 0,
    complete: 0,
    notMeasured: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    budgetUsd: opts.budget,
    spentUsd: 0,
  };
}

function printSummary(summary: EvalRunSummary, io: EvalRunIo, format: "terminal" | "json"): void {
  if (format === "json") {
    io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  const lines = [
    `eval ${summary.dryRun ? "plan" : "run"}${summary.runId !== undefined ? ` ${summary.runId}` : ""}: ${summary.status}`,
    `matrix: ${summary.cases.length} case(s) × ${summary.arms.length} arm(s) × ${summary.runsPerCase} run(s) = ${summary.cells} cell(s)`,
    `split: ${summary.split}`,
    `arms: ${summary.arms.join(", ")}`,
  ];
  if (summary.dryRun) {
    lines.push(`cached: ${summary.cached}`, `pending: ${summary.pending}`, `budget ceiling: $${summary.budgetUsd.toFixed(2)}`);
  } else {
    lines.push(
      `results: complete ${summary.complete}, not_measured ${summary.notMeasured}, failed ${summary.failed}, cached ${summary.cached}, skipped ${summary.skipped}`,
      `spent: $${summary.spentUsd.toFixed(4)} of $${summary.budgetUsd.toFixed(2)}`,
    );
  }
  io.stdout(`${lines.join("\n")}\n`);
}

interface ScheduledCell {
  runIndex: number;
  ci: number;
  ai: number;
  item: EvalCase;
  arm: ArmSpec;
  armEnv: Record<string, string | undefined>;
  commits: { baseSha: string | null; headSha: string };
  prep: PreparedCell;
  key: CellKey;
}

type CellAction = "handled" | "stop_budget" | "stop_interrupted";

interface LiveContext {
  repoDir: string;
  opts: EvalRunOptions;
  io: EvalRunIo;
  deps: EvalRunDeps;
  git: GitRunner;
  now: () => Date;
  version: string;
  db: ReturnType<typeof openEvalDatabase>;
  runId: string;
  summary: EvalRunSummary;
  fixtureMap: Map<string, ReturnType<typeof buildZeroLeakFixture>>;
  buildFixture: typeof buildZeroLeakFixture;
  run: typeof runLocal;
  spentUsd: number;
}

interface LocalOutcome {
  code: number;
  info: LocalResultInfo | undefined;
  thrown: unknown;
  finishTime: Date;
  elapsedMs: number;
}

function buildSchedule(
  repoKey: string,
  opts: EvalRunOptions,
  selected: EvalCase[],
  resolved: Map<string, { baseSha: string | null; headSha: string }>,
  armEnvs: Record<string, string | undefined>[],
  prepared: PreparedCell[][],
  version: string,
): ScheduledCell[] {
  const schedule: ScheduledCell[] = [];
  for (let runIndex = 1; runIndex <= opts.runs; runIndex++) {
    for (let ci = 0; ci < selected.length; ci++) {
      const item = selected[ci]!;
      const commits = resolved.get(item.id)!;
      for (let ai = 0; ai < opts.arms.length; ai++) {
        const arm = opts.arms[ai]!;
        const prep = prepared[ai]![ci]!;
        schedule.push({
          runIndex,
          ci,
          ai,
          item,
          arm,
          armEnv: armEnvs[ai]!,
          commits,
          prep,
          key: cellKeyFor(repoKey, item, commits.baseSha, commits.headSha, prep.fingerprint, version, runIndex),
        });
      }
    }
  }
  return schedule;
}

function armSettingsOverride(repoDir: string, arm: ArmSpec): RepoSettings | undefined {
  if (arm.settings === "working-tree") return readWorkingTreeSettings(repoDir);
  if (arm.settings !== undefined && arm.settings !== "base") {
    const path = resolve(repoDir, arm.settings.file);
    return parseRepoSettings(readFileSync(path, "utf8"));
  }
  return undefined;
}

function insertArmRuns(
  db: ReturnType<typeof openEvalDatabase>,
  repoDir: string,
  runId: string,
  opts: EvalRunOptions,
  armEnvs: Record<string, string | undefined>[],
  prepared: PreparedCell[][],
  version: string,
): string[] {
  return opts.arms.map((arm, ai) => {
    const first = prepared[ai]![0]!;
    const { config } = resolveArmConfig(armEnvs[ai]!, armSettingsOverride(repoDir, arm));
    const armFingerprint = declaredArmFingerprint({
      arm,
      armEnv: armEnvs[ai]!,
      instructionsMode: first.overlay.instructionsMode,
      instructionsHash: "",
      memoryMode: first.overlay.memoryMode,
      memoryHash: "",
      settingsMode: first.overlay.settingsMode,
      settingsHash: "",
      promptHash: "",
      wachimanVersion: version,
    });
    return addArmRun(db, {
      evalRunId: runId,
      armOrder: ai,
      armName: arm.name,
      armFingerprint,
      provider: config.provider,
      model: config.model,
      effort: config.effort,
      configJson: JSON.stringify(config),
    });
  });
}

const blockerFixCount = (result: LocalResultInfo["result"]) =>
  result.findings.filter((f) => f.severity === "blocker" || f.severity === "fix").length;

function recordCell(ctx: LiveContext, cell: ScheduledCell, armRunId: string, cacheId: number): void {
  recordRunCell(ctx.db, {
    evalRunId: ctx.runId,
    armRunId,
    caseId: cell.item.id,
    runIndex: cell.runIndex,
    cacheId,
  });
}

function ensureFixture(ctx: LiveContext, cell: ScheduledCell) {
  let fixture = ctx.fixtureMap.get(cell.item.id);
  if (fixture === undefined) {
    fixture = ctx.buildFixture(ctx.repoDir, cell.commits.baseSha, cell.commits.headSha, ctx.git);
    ctx.fixtureMap.set(cell.item.id, fixture);
  }
  return fixture;
}

async function executeLocal(
  ctx: LiveContext,
  cell: ScheduledCell,
  fixture: ReturnType<typeof buildZeroLeakFixture>,
  remaining: number,
): Promise<LocalOutcome> {
  const prompt = cell.prep.overlay.prompt;
  const promptPath = prompt !== undefined ? join(fixture.dir, prompt.tempFile) : undefined;
  const infos: LocalResultInfo[] = [];
  let code = 1;
  let thrown: unknown;
  const started = ctx.now().getTime();
  try {
    let promptArg: { file: string; runs: OwnPromptRole } | undefined;
    if (prompt !== undefined && promptPath !== undefined) {
      writeFileSync(promptPath, prompt.content);
      promptArg = { file: prompt.tempFile, runs: prompt.runs };
    }
    const localArgs: LocalArgs = {
      paths: [],
      format: "json",
      resultVersion: 2,
      agentPrompt: false,
      history: false,
      verify: cell.arm.verify,
      ...(fixture.baseSha !== null ? { base: fixture.baseSha } : { commit: fixture.headSha }),
      ...(promptArg !== undefined ? { prompt: promptArg } : {}),
    };
    const cellEnv: Record<string, string | undefined> = {
      ...cell.armEnv,
      WACHIMAN_BUDGET_USD: String(Math.max(0, Math.min(remaining, ctx.opts.budget))),
    };
    try {
      code = await ctx.run(
        localArgs,
        fixture.dir,
        cellEnv,
        {
          stdout: noop,
          stderr: (line) => ctx.io.stderr(`[${cell.arm.name} ${cell.item.id} #${cell.runIndex}] ${line}`),
          engineVersion: ctx.version,
        },
        {
          ...ctx.deps.localDeps,
          evalMode: cell.prep.overlay.evalMode,
          onResult: (info) => {
            infos.push(info);
            ctx.deps.localDeps?.onResult?.(info);
          },
        },
        { command: "eval", repoDir: ctx.repoDir },
      );
    } catch (error) {
      thrown = error;
    }
  } finally {
    if (promptPath !== undefined) rmSync(promptPath, { force: true });
  }
  const finishTime = ctx.now();
  return {
    code,
    info: infos[infos.length - 1],
    thrown,
    finishTime,
    elapsedMs: Math.max(0, finishTime.getTime() - started),
  };
}

function safeRecordCell(ctx: LiveContext, cell: ScheduledCell, armRunId: string, cacheId: number): boolean {
  try {
    recordCell(ctx, cell, armRunId, cacheId);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.io.stderr(`eval: could not record ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex}: ${message}`);
    return false;
  }
}

function commitCellResult(
  ctx: LiveContext,
  cell: ScheduledCell,
  armRunId: string,
  cacheId: number,
  claimStamp: string,
  input: CompleteCellInput,
): boolean {
  let stored: boolean;
  try {
    stored = completeCell(ctx.db, cacheId, { ...input, claimStamp });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.io.stderr(`eval: could not store ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex}: ${message}`);
    return false;
  }
  if (!stored) {
    ctx.io.stderr(`eval: ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex} was reclaimed or deleted; result not stored.`);
    return false;
  }
  safeRecordCell(ctx, cell, armRunId, cacheId);
  return true;
}

function storeInterruptedCell(
  ctx: LiveContext,
  cell: ScheduledCell,
  armRunId: string,
  cacheId: number,
  claimStamp: string,
  result: LocalResultInfo["result"] | undefined,
  outcome: LocalOutcome,
): void {
  const stored = commitCellResult(ctx, cell, armRunId, cacheId, claimStamp, {
    status: result !== undefined ? "not_measured" : "failed",
    stopReason: result?.execution.stop ?? "interrupted",
    fullCoverage: false,
    resultJson: result !== undefined ? JSON.stringify(result) : null,
    findingsCount: result?.findings.length ?? 0,
    blockerFixCount: result !== undefined ? blockerFixCount(result) : 0,
    costUsd: result?.execution.costUsdEstimate ?? 0,
    costKnown: result === undefined ? true : result.execution.calls === 0 || result.execution.costUsdEstimate > 0,
    durationMs: result?.execution.durationMs ?? outcome.elapsedMs,
    now: outcome.finishTime,
  });
  if (result !== undefined) ctx.spentUsd += result.execution.costUsdEstimate ?? 0;
  if (!stored) {
    ctx.summary.skipped++;
  } else if (result !== undefined) {
    ctx.summary.notMeasured++;
  } else {
    ctx.summary.failed++;
  }
}

function storeFailedCell(
  ctx: LiveContext,
  cell: ScheduledCell,
  armRunId: string,
  cacheId: number,
  claimStamp: string,
  outcome: LocalOutcome,
  message: string,
): void {
  const stored = commitCellResult(ctx, cell, armRunId, cacheId, claimStamp, {
    status: "failed",
    stopReason: "error",
    resultJson: outcome.info !== undefined ? JSON.stringify(outcome.info.result) : null,
    costUsd: outcome.info?.result.execution.costUsdEstimate ?? 0,
    durationMs: outcome.info?.result.execution.durationMs ?? outcome.elapsedMs,
    now: outcome.finishTime,
  });
  ctx.spentUsd += outcome.info?.result.execution.costUsdEstimate ?? 0;
  if (stored) ctx.summary.failed++;
  else ctx.summary.skipped++;
  ctx.io.stderr(`eval: ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex} ${message}`);
}

function storeCompleteOrPartialCell(
  ctx: LiveContext,
  cell: ScheduledCell,
  armRunId: string,
  cacheId: number,
  claimStamp: string,
  result: LocalResultInfo["result"],
  outcome: LocalOutcome,
): void {
  const reviewed = new Set(result.coverage.reviewed);
  const full =
    result.execution.stop === "complete" && !result.coverage.partial && result.coverage.expected.every((file) => reviewed.has(file));
  const cost = result.execution.costUsdEstimate ?? 0;
  const stored = commitCellResult(ctx, cell, armRunId, cacheId, claimStamp, {
    status: full ? "complete" : "not_measured",
    stopReason: result.execution.stop,
    fullCoverage: full,
    resultJson: JSON.stringify(result),
    findingsCount: result.findings.length,
    blockerFixCount: blockerFixCount(result),
    costUsd: cost,
    costKnown: result.execution.calls === 0 || cost > 0,
    durationMs: result.execution.durationMs ?? outcome.elapsedMs,
    now: outcome.finishTime,
  });
  ctx.spentUsd += cost;
  if (!stored) ctx.summary.skipped++;
  else if (full) ctx.summary.complete++;
  else ctx.summary.notMeasured++;
  const label = full ? "complete" : `not_measured (${result.execution.stop})`;
  ctx.io.stderr(
    `eval: ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex}: ${label} in ${result.execution.durationMs ?? outcome.elapsedMs} ms, $${cost.toFixed(4)}`,
  );
}

async function runClaimedCell(
  ctx: LiveContext,
  cell: ScheduledCell,
  armRunId: string,
  cacheId: number,
  claimStamp: string,
  remaining: number,
): Promise<CellAction> {
  let outcome: LocalOutcome;
  try {
    const fixture = ensureFixture(ctx, cell);
    outcome = await executeLocal(ctx, cell, fixture, remaining);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    storeFailedCell(
      ctx,
      cell,
      armRunId,
      cacheId,
      claimStamp,
      { code: 1, info: undefined, thrown: error, finishTime: ctx.now(), elapsedMs: 0 },
      `failed before the review ran: ${message}`,
    );
    return "handled";
  }
  if (outcome.thrown !== undefined) {
    const message = outcome.thrown instanceof Error ? outcome.thrown.message : String(outcome.thrown);
    storeFailedCell(ctx, cell, armRunId, cacheId, claimStamp, outcome, `failed: ${message}`);
    return "handled";
  }
  const result = outcome.info?.result;
  if (outcome.code === 130 || outcome.info?.exitCode === 130) {
    storeInterruptedCell(ctx, cell, armRunId, cacheId, claimStamp, result, outcome);
    return "stop_interrupted";
  }
  if (result === undefined) {
    storeFailedCell(ctx, cell, armRunId, cacheId, claimStamp, outcome, `returned no review result (exit ${outcome.code}).`);
    return "handled";
  }
  storeCompleteOrPartialCell(ctx, cell, armRunId, cacheId, claimStamp, result, outcome);
  return "handled";
}

async function processCell(ctx: LiveContext, cell: ScheduledCell, armRunIds: string[]): Promise<CellAction> {
  const armRunId = armRunIds[cell.ai]!;
  if (!ctx.opts.noCache) {
    const existing = findCompleteCell(ctx.db, cell.key);
    if (existing !== undefined) {
      safeRecordCell(ctx, cell, armRunId, existing.id);
      ctx.summary.cached++;
      ctx.summary.complete++;
      return "handled";
    }
  }
  const remaining = ctx.opts.budget - ctx.spentUsd;
  if (remaining <= 0) return "stop_budget";
  const claim = claimCell(ctx.db, cell.key, { now: ctx.now(), noCache: ctx.opts.noCache });
  if (claim.kind === "hit") {
    safeRecordCell(ctx, cell, armRunId, claim.cacheId);
    ctx.summary.cached++;
    ctx.summary.complete++;
    return "handled";
  }
  if (claim.kind === "busy") {
    ctx.io.stderr(`eval: ${cell.item.id} on ${cell.arm.name} run ${cell.runIndex} is already pending in another process; skipping.`);
    ctx.summary.skipped++;
    return "handled";
  }
  return runClaimedCell(ctx, cell, armRunId, claim.cacheId, claim.claimStamp, remaining);
}

interface JudgeCellRow {
  cache_id: number;
  case_id: string;
  run_index: number;
  status: string;
  result_json: string | null;
  base_sha: string;
  head_sha: string;
  arm_order: number;
  arm_name: string;
}

interface JudgePhaseParams {
  db: ReturnType<typeof openEvalDatabase>;
  runId: string;
  repoDir: string;
  env: Record<string, string | undefined>;
  opts: EvalRunOptions;
  selected: EvalCase[];
  resolved: Map<string, { baseSha: string | null; headSha: string }>;
  fixtureMap: Map<string, ReturnType<typeof buildZeroLeakFixture>>;
  buildFixture: typeof buildZeroLeakFixture;
  git: GitRunner;
  judgeSelections: Map<ProviderName, JudgeSelection>;
  io: EvalRunIo;
  ctx: LiveContext;
  now: () => Date;
  version: string;
  deps: EvalRunDeps;
}

async function judgeRunCells(p: JudgePhaseParams): Promise<boolean> {
  const { db, runId, opts, ctx, io } = p;
  const judgeRows = db
    .query(
      `SELECT c.id AS cache_id, rc.case_id AS case_id, rc.run_index AS run_index, c.status AS status,
              c.result_json AS result_json, c.base_sha AS base_sha, c.head_sha AS head_sha,
              ar.arm_order AS arm_order, ar.arm_name AS arm_name
       FROM eval_run_cells rc
       JOIN eval_arm_runs ar ON ar.id = rc.arm_run_id
       JOIN eval_case_cache c ON c.id = rc.cache_id
       WHERE rc.eval_run_id = ?
       ORDER BY ar.arm_order, rc.case_id, rc.run_index`,
    )
    .all(runId) as JudgeCellRow[];
  let budgetHit = false;
  let judgedCells = 0;
  let cachedJudgments = 0;
  let judgeCost = 0;
  for (const row of judgeRows) {
    if (row.status !== "complete") continue;
    const caseInfo = p.selected.find((item) => item.id === row.case_id);
    if (caseInfo === undefined || caseInfo.kind !== "bug" || !caseInfo.bugs?.length) continue;
    const arm = opts.arms[row.arm_order];
    if (arm === undefined) continue;
    const judge = p.judgeSelections.get(arm.provider);
    if (judge === undefined) continue;
    const remaining = opts.budget - ctx.spentUsd;
    if (remaining <= 0) {
      budgetHit = true;
      break;
    }
    const commits = p.resolved.get(caseInfo.id);
    const fixture =
      p.fixtureMap.get(caseInfo.id) ??
      (commits !== undefined ? p.buildFixture(p.repoDir, commits.baseSha, commits.headSha, p.git) : undefined);
    if (fixture === undefined) continue;
    p.fixtureMap.set(caseInfo.id, fixture);
    const judgeCase = p.deps.judgeCase ?? judgeCaseFindings;
    const outcome = await judgeCase({
      db,
      cacheId: row.cache_id,
      caseInfo,
      findings: parseResultFindings(row.result_json),
      headSnapshotDir: fixture.dir,
      repoDir: p.repoDir,
      judge,
      env: p.env,
      budgetRemainingUsd: remaining,
      warn: (line) => io.stderr(line),
      log: noop,
      ...(p.deps.judgeGetProvider !== undefined ? { getProvider: p.deps.judgeGetProvider } : {}),
      now: p.now,
      baseSha: row.base_sha,
      headSha: row.head_sha,
      wachimanVersion: p.version,
    });
    ctx.spentUsd += outcome.costUsd;
    judgeCost += outcome.costUsd;
    cachedJudgments += outcome.cached;
    if (outcome.error !== undefined) {
      io.stderr(`eval: judge ${caseInfo.id} on ${row.arm_name} run ${row.run_index}: ${outcome.error}`);
    }
    judgedCells++;
    if (outcome.budgetSkipped) {
      budgetHit = true;
      break;
    }
  }
  if (budgetHit) io.stderr("eval: budget cap reached during judging; remaining unjudged cases were skipped.");
  if (judgedCells > 0) io.stderr(`eval: judged ${judgedCells} cell(s), ${cachedJudgments} cached, $${judgeCost.toFixed(4)}`);
  return budgetHit;
}

export async function runEvalMatrix(
  opts: EvalRunOptions,
  repoDir: string,
  env: Record<string, string | undefined>,
  io: EvalRunIo,
  deps: EvalRunDeps = {},
): Promise<number> {
  const git = deps.git ?? spawnGit;
  const now = deps.now ?? (() => new Date());
  const version = deps.version ?? readPackageVersion();
  const suite = loadEvalSuite(opts.suitePath);
  const selected = opts.split === "all" ? suite.cases : suite.cases.filter((c) => c.split === opts.split);
  if (selected.length === 0) throw new UsageError(`Eval suite ${opts.suitePath} has no cases for split "${opts.split}".`);
  if (opts.arms.length === 0) throw new UsageError("No eval arms were given. Pass --arm <spec> or write .wachiman/eval/arms.json.");
  const armNames = new Set<string>();
  for (const arm of opts.arms) {
    if (armNames.has(arm.name)) throw new UsageError(`Arm name "${arm.name}" is duplicated.`);
    armNames.add(arm.name);
  }

  const resolved = new Map<string, { baseSha: string | null; headSha: string }>();
  for (const c of selected) resolved.set(c.id, resolveCaseCommits(repoDir, c.head, c.base, git));

  if (opts.arms.some((arm) => arm.memory === "working-tree")) {
    const leakage = checkTemporalLeakage(repoDir, { ...suite, cases: selected }, join(repoDir, ".wachiman", "memory"), git);
    if (leakage.leakedCaseIds.length > 0) {
      throw new UsageError(
        `Temporal leakage: working-tree memory cites future or fix commits for case(s): ${leakage.leakedCaseIds.join(", ")}. ${leakage.details.join("; ")}`,
      );
    }
  }

  const repoKey = repositoryKey(repoDir, git).key;
  const armEnvs = opts.arms.map((arm) => buildArmEnv(env, arm));
  const prepared: PreparedCell[][] = opts.arms.map((arm, ai) =>
    selected.map((c) => {
      const commits = resolved.get(c.id)!;
      return prepareOverlay(repoDir, { ...commits, id: c.id }, arm, armEnvs[ai]!, version, git);
    }),
  );
  const schedule = buildSchedule(repoKey, opts, selected, resolved, armEnvs, prepared, version);

  const dbPath = deps.databasePath ?? evalDatabasePath(wachimanHome(env));
  const readDb = opts.dryRun ? (existsSync(dbPath) ? openEvalDatabase(dbPath) : undefined) : openEvalDatabase(dbPath);
  const summary = emptySummary(opts, opts.suitePath, selected);
  const fixtureMap = new Map<string, ReturnType<typeof buildZeroLeakFixture>>();
  const buildFixture = deps.buildFixture ?? buildZeroLeakFixture;
  const run = deps.runLocal ?? runLocal;

  let exitCode = 0;
  let runId: string | undefined;
  let status = opts.dryRun ? "dry_run" : "complete";
  let spentUsd = 0;
  let liveCtx: LiveContext | undefined;

  if (opts.dryRun) {
    if (opts.judge !== undefined) parseJudgeSpec(opts.judge);
    try {
      let cached = 0;
      for (const cell of schedule) {
        if (!opts.noCache && readDb !== undefined && findCompleteCell(readDb, cell.key) !== undefined) cached++;
      }
      summary.cached = cached;
      summary.pending = summary.cells - cached;
      printSummary(summary, io, opts.format);
      return 0;
    } finally {
      readDb?.close();
    }
  }

  const judgeSelections = new Map<ProviderName, JudgeSelection>();
  let primaryJudge: JudgeSelection | undefined;
  if (!opts.noJudge) {
    if (opts.judge !== undefined) parseJudgeSpec(opts.judge);
    for (const arm of opts.arms) {
      if (judgeSelections.has(arm.provider)) continue;
      const selection = resolveJudgeProvider(arm.provider, opts.judge, env, deps.judgeProbe);
      judgeSelections.set(arm.provider, selection);
      primaryJudge ??= selection;
      if (selection.warning !== undefined) io.stderr(selection.warning);
    }
  }

  try {
    const db = readDb!;
    runId = createEvalRun(db, {
      repoKey,
      suitePath: opts.suitePath,
      split: opts.split,
      runsPerCase: opts.runs,
      wachimanVersion: version,
      status: "running",
      createdAt: now().toISOString(),
    });
    summary.runId = runId;
    const armRunIds = insertArmRuns(db, repoDir, runId, opts, armEnvs, prepared, version);
    const ctx: LiveContext = {
      repoDir,
      opts,
      io,
      deps,
      git,
      now,
      version,
      db,
      runId,
      summary,
      fixtureMap,
      buildFixture,
      run,
      spentUsd: 0,
    };
    liveCtx = ctx;
    const judgePhase: JudgePhaseParams = {
      db,
      runId,
      repoDir,
      env,
      opts,
      selected,
      resolved,
      fixtureMap,
      buildFixture,
      git,
      judgeSelections,
      io,
      ctx,
      now,
      version,
      deps,
    };
    let budgetStopped = false;
    for (const cell of schedule) {
      const action = await processCell(ctx, cell, armRunIds);
      if (action === "stop_budget") {
        budgetStopped = true;
        status = "budget_stopped";
        break;
      }
      if (action === "stop_interrupted") {
        status = "interrupted";
        exitCode = 130;
        break;
      }
    }
    if (budgetStopped) io.stderr(`eval: budget cap reached ($${opts.budget.toFixed(2)}); stopping before the next cell.`);
    if (!opts.noJudge && exitCode !== 130) {
      const judgeBudgetHit = await judgeRunCells(judgePhase);
      if (judgeBudgetHit) status = "budget_stopped";
    }
    spentUsd = ctx.spentUsd;
    summary.status = status;
    summary.spentUsd = spentUsd;
    updateEvalRun(db, runId, {
      status,
      totalCostUsd: spentUsd,
      finishedAt: now().toISOString(),
      ...(primaryJudge !== undefined ? { judgeProvider: primaryJudge.provider, judgeModel: primaryJudge.model } : {}),
    });
    printSummary(summary, io, opts.format);
    if (opts.format === "terminal" && exitCode !== 130) {
      try {
        const { output } = compareRun({ db, runId, suite, format: "terminal", now });
        io.stdout(`\n${output}`);
      } catch (error) {
        io.stderr(`eval: could not summarize comparison: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return exitCode;
  } catch (error) {
    const totalSpent = liveCtx?.spentUsd ?? spentUsd;
    if (runId !== undefined && readDb !== undefined) {
      try {
        updateEvalRun(readDb, runId, { status: "failed", totalCostUsd: totalSpent, finishedAt: now().toISOString() });
      } catch {
        // original error matters more
      }
    }
    throw error;
  } finally {
    for (const fixture of fixtureMap.values()) {
      try {
        fixture.release();
      } catch {
        // best effort cleanup
      }
    }
    readDb?.close();
  }
}
