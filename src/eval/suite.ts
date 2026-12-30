import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../config";
import { spawnGit, type GitRunner } from "../evidence";
import { ARCHIVE_FILE } from "../memory/load";
import { parseMemoryFile } from "../memory/entries";
import { EVAL_CASES_FORMAT, type EvalBug, type EvalCase, type EvalSplit, type EvalSuite } from "./types";

const SPLITS: readonly EvalSplit[] = ["dev", "holdout"];
const GIT_TIMEOUT_MS = 30_000;

export const defaultEvalSuitePath = (repoDir: string) => join(repoDir, ".wachiman", "eval", "cases.json");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function validPr(value: unknown): value is string | number {
  if (typeof value === "number") return Number.isInteger(value) && value > 0;
  if (typeof value !== "string" || !/^#?\d+$/.test(value)) return false;
  return Number(value.replace(/^#/, "")) > 0;
}

function parseBug(raw: unknown, where: string, seen: Set<string>): EvalBug {
  if (!isRecord(raw)) throw new UsageError(`${where} must be an object.`);
  if (!nonEmptyString(raw.id)) throw new UsageError(`${where}.id must be a non-empty string.`);
  const id = raw.id.trim();
  if (seen.has(id)) throw new UsageError(`${where}.id "${id}" is duplicated in this case.`);
  seen.add(id);
  if (!nonEmptyString(raw.description)) throw new UsageError(`${where}.description must be a non-empty string.`);
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || !raw.files.every(nonEmptyString))
      throw new UsageError(`${where}.files must be a list of non-empty paths.`);
  }
  if (raw.minSeverity !== undefined && raw.minSeverity !== "fix" && raw.minSeverity !== "blocker")
    throw new UsageError(`${where}.minSeverity must be "fix" or "blocker".`);
  return {
    id,
    description: raw.description.trim(),
    ...(raw.files !== undefined ? { files: (raw.files as string[]).map((f) => f.trim()) } : {}),
    ...(raw.minSeverity !== undefined ? { minSeverity: raw.minSeverity as EvalBug["minSeverity"] } : {}),
  };
}

function parseCase(raw: unknown, index: number, seen: Set<string>): EvalCase {
  const where = `cases[${index}]`;
  if (!isRecord(raw)) throw new UsageError(`${where} must be an object.`);
  if (!nonEmptyString(raw.id)) throw new UsageError(`${where}.id must be a non-empty string.`);
  const id = raw.id.trim();
  if (seen.has(id)) throw new UsageError(`Case id "${id}" is duplicated.`);
  seen.add(id);
  if (!nonEmptyString(raw.head)) throw new UsageError(`${where} (${id}): head must be a non-empty commit ref.`);
  if (raw.kind !== "bug" && raw.kind !== "healthy") throw new UsageError(`${where} (${id}): kind must be "bug" or "healthy".`);
  const kind = raw.kind;
  if (raw.split !== undefined && (typeof raw.split !== "string" || !(SPLITS as readonly string[]).includes(raw.split)))
    throw new UsageError(`${where} (${id}): split must be "dev" or "holdout".`);
  const split: EvalSplit = (raw.split as EvalSplit | undefined) ?? "dev";
  if (raw.base !== undefined && !nonEmptyString(raw.base)) throw new UsageError(`${where} (${id}): base must be a non-empty commit ref.`);
  if (raw.fixCommit !== undefined && !nonEmptyString(raw.fixCommit))
    throw new UsageError(`${where} (${id}): fixCommit must be a non-empty commit ref.`);
  if (raw.pr !== undefined && !validPr(raw.pr))
    throw new UsageError(`${where} (${id}): pr must be a positive integer or a string like "42" or "#42".`);
  if (raw.note !== undefined && typeof raw.note !== "string") throw new UsageError(`${where} (${id}): note must be a string.`);
  let bugs: EvalBug[] | undefined;
  if (kind === "bug") {
    if (!Array.isArray(raw.bugs) || raw.bugs.length === 0)
      throw new UsageError(`${where} (${id}): a bug case needs a non-empty bugs list.`);
    const bugIds = new Set<string>();
    bugs = raw.bugs.map((bug, i) => parseBug(bug, `${where}.bugs[${i}]`, bugIds));
  } else if (raw.bugs !== undefined) {
    throw new UsageError(`${where} (${id}): a healthy case must not declare bugs.`);
  }
  return {
    id,
    kind,
    head: raw.head.trim(),
    ...(raw.base !== undefined ? { base: (raw.base as string).trim() } : {}),
    ...(raw.fixCommit !== undefined ? { fixCommit: (raw.fixCommit as string).trim() } : {}),
    ...(raw.pr !== undefined ? { pr: raw.pr as string | number } : {}),
    split,
    ...(bugs !== undefined ? { bugs } : {}),
    ...(raw.note !== undefined ? { note: raw.note as string } : {}),
  };
}

export function loadEvalSuite(path: string): EvalSuite {
  if (!existsSync(path)) {
    throw new UsageError(`Eval suite not found at ${path}. Write .wachiman/eval/cases.json (format ${EVAL_CASES_FORMAT}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`Eval suite ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new UsageError(`Eval suite ${path} must be a JSON object.`);
  if (parsed.format !== EVAL_CASES_FORMAT)
    throw new UsageError(`Eval suite ${path}: format must be "${EVAL_CASES_FORMAT}", got ${JSON.stringify(parsed.format)}.`);
  if (!Array.isArray(parsed.cases)) throw new UsageError(`Eval suite ${path}: cases must be a list.`);
  const ids = new Set<string>();
  const cases = parsed.cases.map((raw, i) => parseCase(raw, i, ids));
  return { format: EVAL_CASES_FORMAT, cases };
}

export interface TemporalLeakage {
  leakedCaseIds: string[];
  details: string[];
}

function gitResolve(git: GitRunner, repoDir: string, rev: string): string | undefined {
  const out = git(["rev-parse", "--verify", "-q", `${rev}^{commit}`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  if (out.status !== 0 || out.error) return undefined;
  const sha = out.stdout.trim();
  return sha === "" ? undefined : sha;
}

function isAncestor(git: GitRunner, repoDir: string, ancestor: string, descendant: string): boolean {
  const out = git(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  return out.status === 0 && !out.error;
}

const HEX_REF = /\b[0-9a-f]{7,40}\b/gi;
const PR_REF = /\b(?:pull\s+request|pr)\s*#?\s*(\d+)\b|\/pull\/(\d+)\b|\bpr[-:\s]+#?\s*(\d+)\b|#(\d+)\b/gi;

function entryText(entry: { title: string; rule: string; why: string; holdsWhile?: string; evidence: string[] }): string {
  return [entry.title, entry.rule, entry.why, entry.holdsWhile ?? "", ...entry.evidence].join("\n");
}

function entryLeaks(
  resolve: (rev: string) => string | undefined,
  ancestor: (a: string, b: string) => boolean,
  entry: { file: string; id: string; text: string },
  headSha: string,
  fixLower: string | undefined,
  casePr: string | undefined,
): string[] {
  const out: string[] = [];
  for (const match of entry.text.matchAll(HEX_REF)) {
    const token = match[0].toLowerCase();
    if (fixLower !== undefined && fixLower.length >= 7 && token.length >= 7 && (fixLower.startsWith(token) || token.startsWith(fixLower))) {
      out.push(`memory entry ${entry.file}#${entry.id} cites fix commit ${token}`);
      continue;
    }
    const resolved = resolve(token);
    if (resolved !== undefined && resolved !== headSha && ancestor(headSha, resolved)) {
      out.push(`memory entry ${entry.file}#${entry.id} cites commit ${token} after head ${headSha.slice(0, 7)}`);
    }
  }
  if (casePr !== undefined) {
    for (const match of entry.text.matchAll(PR_REF)) {
      const number = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (number === casePr) {
        out.push(`memory entry ${entry.file}#${entry.id} cites pull request ${number}`);
        break;
      }
    }
  }
  return out;
}

export function checkTemporalLeakage(repoDir: string, suite: EvalSuite, memoryDir: string, git: GitRunner = spawnGit): TemporalLeakage {
  const entries: { file: string; id: string; text: string }[] = [];
  if (existsSync(memoryDir)) {
    for (const name of readdirSync(memoryDir).sort()) {
      if (name === ARCHIVE_FILE || !name.endsWith(".md")) continue;
      const parsed = parseMemoryFile(name, readFileSync(join(memoryDir, name), "utf8"));
      for (const entry of parsed.entries) entries.push({ file: name, id: entry.id, text: entryText(entry) });
    }
  }
  const details: string[] = [];
  const leaked = new Set<string>();
  const leak = (caseId: string, detail: string) => {
    leaked.add(caseId);
    details.push(`case ${caseId}: ${detail}`);
  };

  const resolvedCache = new Map<string, string | undefined>();
  const resolve = (rev: string) => {
    if (!resolvedCache.has(rev)) resolvedCache.set(rev, gitResolve(git, repoDir, rev));
    return resolvedCache.get(rev);
  };
  const ancestorCache = new Map<string, boolean>();
  const ancestor = (a: string, b: string) => {
    const key = `${a}\0${b}`;
    if (!ancestorCache.has(key)) ancestorCache.set(key, isAncestor(git, repoDir, a, b));
    return ancestorCache.get(key)!;
  };
  for (const c of suite.cases) {
    const headSha = resolve(c.head) ?? c.head;
    const fixSha = c.fixCommit !== undefined ? (resolve(c.fixCommit) ?? c.fixCommit) : undefined;
    const fixLower = fixSha?.toLowerCase();
    const casePr = c.pr !== undefined ? String(c.pr).replace(/^#/, "") : undefined;
    for (const entry of entries) {
      for (const detail of entryLeaks(resolve, ancestor, entry, headSha, fixLower, casePr)) leak(c.id, detail);
    }
  }
  const leakedCaseIds = suite.cases.map((c) => c.id).filter((id) => leaked.has(id));
  return { leakedCaseIds, details };
}
