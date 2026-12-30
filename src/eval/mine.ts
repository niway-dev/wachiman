import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UsageError } from "../config";
import { spawnGit, type GitRunner } from "../evidence";
import { FIX_PATTERNS, isProductionPath, MAX_FIX_FILES, MAX_FIX_LINES } from "../memory/seed-invariants";
import { EVAL_CASES_FORMAT, type EvalBug, type EvalCase, type EvalSplit, type EvalSuite } from "./types";

const GIT_TIMEOUT_MS = 60_000;
const DEFAULT_LIMIT = 20;
const DEFAULT_SCAN_LIMIT = 200;
export const MIN_HOLDOUT_BUGS = 15;
const MAX_INTRODUCER_FILES = 50;
const MAX_INTRODUCER_LINES = 3000;
const MAX_HEALTHY_LINES = 800;
const OMISSION_REASON = "pure addition (omission fix; blame unreliable)";
const LARGE_INTRODUCER_REASON = "introducing commit too large";
const HEALTHY_NOTE = "No known bug. Healthy control commit; findings are noise, an upper bound.";

export interface EvalMineOptions {
  since?: string;
  limit?: number;
  maxHealthy?: number;
  scanLimit?: number;
  minHoldoutBugs?: number;
}

export interface EvalMineSkipped {
  sha: string;
  subject: string;
  reason: string;
}

export interface EvalMineStats {
  scannedFixes: number;
  focusedFixes: number;
  minedBugCases: number;
  minedHealthyCases: number;
  skippedOmissionFixes: number;
  skippedLargeIntroducers: number;
  holdoutBugCases: number;
}

export interface EvalMineResult {
  suite: EvalSuite;
  stats: EvalMineStats;
  skipped: EvalMineSkipped[];
  notice?: string;
}

interface NumstatFile {
  path: string;
  added: number;
  deleted: number;
}

interface LoggedCommit {
  sha: string;
  date: string;
  subject: string;
  files: NumstatFile[];
}

const runGit = (git: GitRunner, repoDir: string, args: string[], maxBytes = 32 * 1024 * 1024) =>
  git(args, { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS, maxBytes });

const SHA256 = (text: string) => createHash("sha256").update(text).digest("hex");

function parseLog(git: GitRunner, repoDir: string, args: string[]): LoggedCommit[] {
  const out = runGit(git, repoDir, args);
  if (out.status !== 0) {
    const detail = out.stderr?.trim() || out.error || (out.timedOut ? "timed out" : "unknown error");
    throw new Error(`git ${args[0] ?? "log"} failed: ${detail}`);
  }
  const commits: LoggedCommit[] = [];
  for (const record of out.stdout.split("\x1e")) {
    if (record.trim() === "") continue;
    const [head, ...rest] = record.split("\n");
    if (head === undefined) continue;
    const [sha, date, ...subject] = head.split("\x1f");
    if (!/^[0-9a-f]{40}$/.test(sha ?? "")) continue;
    const files: NumstatFile[] = [];
    for (const line of rest) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!match) continue;
      files.push({
        path: match[3]!,
        added: match[1] === "-" ? Number.POSITIVE_INFINITY : Number(match[1]),
        deleted: match[2] === "-" ? 0 : Number(match[2]),
      });
    }
    commits.push({ sha: sha!, date: date ?? "", subject: subject.join("\x1f").trim(), files });
  }
  return commits;
}

function looksLikeDate(value: string): boolean {
  const trimmed = value.trim();
  if (/^(?:yesterday|today)$/i.test(trimmed)) return true;
  if (/^\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago$/i.test(trimmed)) return true;
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) return true;
  if (
    /^(?:[A-Za-z]{3,9},?\s+)?\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?(?:\s+(?:[A-Za-z]{2,5}|[+-]\d{4}))?$/.test(
      trimmed,
    )
  )
    return true;
  return /^[A-Za-z]{3,9}\s+[A-Za-z]{3,9}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4}(?:\s+[+-]\d{4})?$/.test(trimmed);
}

function sinceArgs(git: GitRunner, repoDir: string, since: string | undefined): { rev?: string; date?: string } {
  if (since === undefined) return {};
  if (since.startsWith("-")) throw new UsageError("--since must be a git ref or date, not an option.");
  const probe = runGit(git, repoDir, ["rev-parse", "--verify", "-q", `${since}^{commit}`]);
  if (probe.status === 0 && !probe.error && probe.stdout.trim() !== "") return { rev: `${probe.stdout.trim()}..HEAD` };
  if (!looksLikeDate(since)) throw new UsageError(`--since "${since}" is not a git commit ref or a recognized date.`);
  return { date: since };
}

function productionFiles(commit: LoggedCommit): NumstatFile[] {
  return commit.files.filter((file) => isProductionPath(file.path));
}

function isFocusedFix(commit: LoggedCommit): boolean {
  const prod = productionFiles(commit);
  if (prod.length < 1 || prod.length > MAX_FIX_FILES) return false;
  const lines = prod.reduce((total, file) => total + file.added + file.deleted, 0);
  return lines <= MAX_FIX_LINES;
}

function hasParent(git: GitRunner, repoDir: string, sha: string): boolean {
  const out = runGit(git, repoDir, ["rev-parse", "--verify", "-q", `${sha}^`]);
  return out.status === 0 && !out.error;
}

function parentOf(git: GitRunner, repoDir: string, sha: string): string | undefined {
  const out = runGit(git, repoDir, ["rev-parse", "--verify", "-q", `${sha}^`]);
  if (out.status !== 0 || out.error) return undefined;
  const parent = out.stdout.trim();
  return /^[0-9a-f]{40}$/.test(parent) ? parent : undefined;
}

function deletedRanges(git: GitRunner, repoDir: string, fixSha: string, file: string): number[][] | null {
  const out = runGit(git, repoDir, ["diff", "-U0", "--no-renames", `${fixSha}^`, fixSha, "--", `:(top,literal)${file}`]);
  if (out.status !== 0 || out.error) return null;
  const ranges: number[][] = [];
  for (const line of out.stdout.split("\n")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) ranges.push([start, start + count - 1]);
  }
  return ranges;
}

function blameCounts(
  git: GitRunner,
  repoDir: string,
  rev: string,
  file: string,
  ranges: number[][],
): { counts: Map<string, number>; incomplete: boolean } {
  const counts = new Map<string, number>();
  let incomplete = false;
  for (const [start, end] of ranges) {
    const out = runGit(git, repoDir, ["blame", "-M", "-C", "--porcelain", "-L", `${start},${end}`, rev, "--", file]);
    if (out.status !== 0 || out.error || out.timedOut || out.outputCut) {
      incomplete = true;
      continue;
    }
    for (const line of out.stdout.split("\n")) {
      const match = /^\^?([0-9a-f]{40}) \d+ \d+(?: \d+)?$/.exec(line);
      if (!match) continue;
      const sha = match[1]!;
      counts.set(sha, (counts.get(sha) ?? 0) + 1);
    }
  }
  return { counts, incomplete };
}

function isAncestor(git: GitRunner, repoDir: string, ancestor: string, descendant: string): boolean {
  const out = runGit(git, repoDir, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return out.status === 0 && !out.error;
}

function commitNumstat(git: GitRunner, repoDir: string, sha: string): NumstatFile[] | null {
  const out = runGit(git, repoDir, ["show", "--numstat", "--format=", "--no-renames", sha]);
  if (out.status !== 0 || out.error || out.timedOut || out.outputCut) return null;
  const files: NumstatFile[] = [];
  for (const line of out.stdout.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    files.push({
      path: match[3]!,
      added: match[1] === "-" ? 0 : Number(match[1]),
      deleted: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return files;
}

function commitSize(files: readonly NumstatFile[]): { files: number; lines: number; productionLines: number } {
  const prod = files.filter((file) => isProductionPath(file.path));
  return {
    files: files.length,
    lines: files.reduce((total, file) => total + file.added + file.deleted, 0),
    productionLines: prod.reduce((total, file) => total + file.added + file.deleted, 0),
  };
}

function healthyBuckets(bugSizes: readonly number[]): { cuts: number[]; assign: (size: number) => number } {
  const sorted = [...bugSizes].sort((a, b) => a - b);
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  if (sorted.every((size) => size === min)) {
    return { cuts: [max], assign: () => 0 };
  }
  const first = sorted[Math.floor(sorted.length / 3)]!;
  const second = sorted[Math.floor((2 * sorted.length) / 3)]!;
  const cuts = first === second ? [first] : [first, second];
  const assign = (size: number) => {
    for (let i = 0; i < cuts.length; i++) if (size <= cuts[i]!) return i;
    return cuts.length;
  };
  return { cuts, assign };
}

function selectHealthy(
  candidates: readonly { sha: string; size: number }[],
  bugSizes: readonly number[],
  maxHealthy: number,
): { sha: string; size: number }[] {
  const { cuts, assign } = healthyBuckets(bugSizes);
  const buckets: { sha: string; size: number }[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const candidate of candidates) buckets[assign(candidate.size)]!.push(candidate);
  const closest = (candidate: { sha: string; size: number }) => Math.min(...bugSizes.map((size) => Math.abs(size - candidate.size)));
  for (const bucket of buckets) bucket.sort((a, b) => closest(a) - closest(b) || a.sha.localeCompare(b.sha));
  const selected: { sha: string; size: number }[] = [];
  let added = true;
  while (selected.length < maxHealthy && added) {
    added = false;
    for (const bucket of buckets) {
      if (selected.length >= maxHealthy) break;
      const next = bucket.shift();
      if (next !== undefined) {
        selected.push(next);
        added = true;
      }
    }
  }
  return selected;
}

function assignSplits(cases: EvalCase[], minHoldoutBugs: number): { holdoutBugCases: number; notice?: string } {
  const bugCases = cases.filter((item) => item.kind === "bug");
  if (bugCases.length < minHoldoutBugs) {
    for (const item of cases) item.split = "dev";
    return {
      holdoutBugCases: 0,
      notice: `Only ${bugCases.length} bug case(s); a holdout split needs at least ${minHoldoutBugs}. All cases stay in dev; aim for at least 15-20 bugs before splitting a holdout set.`,
    };
  }
  for (const kind of ["bug", "healthy"] as const) {
    const group = cases.filter((item) => item.kind === kind);
    const holdout = Math.floor(group.length / 3);
    const ordered = [...group].sort((a, b) => SHA256(a.head).localeCompare(SHA256(b.head)));
    ordered.forEach((item, i) => {
      item.split = (i < holdout ? "holdout" : "dev") satisfies EvalSplit;
    });
  }
  return { holdoutBugCases: bugCases.filter((item) => item.split === "holdout").length };
}

export function mineEvalCandidates(repoDir: string, opts: EvalMineOptions = {}, git: GitRunner = spawnGit): EvalMineResult {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const scanLimit = opts.scanLimit ?? DEFAULT_SCAN_LIMIT;
  const minHoldoutBugs = opts.minHoldoutBugs ?? MIN_HOLDOUT_BUGS;
  const since = sinceArgs(git, repoDir, opts.since);
  const revArgs = since.rev === undefined ? ["HEAD"] : [since.rev];
  const sinceOption = since.date === undefined ? [] : [`--since=${since.date}`];

  const fixLog = parseLog(git, repoDir, [
    "log",
    ...revArgs,
    ...sinceOption,
    "--no-merges",
    "--no-renames",
    "-i",
    "-E",
    ...FIX_PATTERNS.map((pattern) => `--grep=${pattern}`),
    "-n",
    String(scanLimit),
    "--format=%x1e%H%x1f%cI%x1f%s",
    "--numstat",
  ]);
  const focused = fixLog.filter(isFocusedFix);
  const fixShas = new Set(fixLog.map((commit) => commit.sha));

  const skipped: EvalMineSkipped[] = [];
  const excludedIntroducers = new Set<string>();
  let skippedOmissionFixes = 0;
  let skippedLargeIntroducers = 0;

  interface BugGroup {
    head: string;
    base?: string;
    fixCommit: string;
    fixShas: string[];
    bugs: EvalBug[];
    confidence: "high" | "medium";
  }
  const groups = new Map<string, BugGroup>();
  const sizeCache = new Map<string, { files: number; lines: number; productionLines: number } | null>();
  const cacheSize = (sha: string) => {
    if (sizeCache.has(sha)) return sizeCache.get(sha) ?? null;
    const files = commitNumstat(git, repoDir, sha);
    const size = files === null ? null : commitSize(files);
    sizeCache.set(sha, size);
    return size;
  };

  for (const fix of focused) {
    if (groups.size >= limit) break;
    if (!hasParent(git, repoDir, fix.sha)) continue;
    const prodFiles = productionFiles(fix).map((file) => file.path);
    if (prodFiles.length === 0) continue;
    const rangesByFile: { file: string; ranges: number[][] }[] = [];
    let failedDiff = false;
    let hasDeleted = false;
    for (const file of prodFiles) {
      const ranges = deletedRanges(git, repoDir, fix.sha, file);
      if (ranges === null) {
        failedDiff = true;
        break;
      }
      if (ranges.length > 0) hasDeleted = true;
      rangesByFile.push({ file, ranges });
    }
    if (failedDiff) {
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: "could not read fix diff" });
      continue;
    }
    if (!hasDeleted) {
      skippedOmissionFixes += 1;
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: OMISSION_REASON });
      continue;
    }
    const counts = new Map<string, number>();
    let incompleteBlame = false;
    for (const { file, ranges } of rangesByFile) {
      const blame = blameCounts(git, repoDir, `${fix.sha}^`, file, ranges);
      if (blame.incomplete) incompleteBlame = true;
      for (const [sha, count] of blame.counts) counts.set(sha, (counts.get(sha) ?? 0) + count);
    }
    if (incompleteBlame) {
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: "blame incomplete" });
      continue;
    }
    if (counts.size === 0) {
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: "blame returned no commits" });
      continue;
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const totalBlamed = ranked.reduce((total, [, count]) => total + count, 0);
    let sawLarge = false;
    let sizeFailed = false;
    const valid: [string, number][] = [];
    for (const entry of ranked) {
      const size = cacheSize(entry[0]);
      if (size === null) {
        sizeFailed = true;
        break;
      }
      if (size.files > MAX_INTRODUCER_FILES || size.lines > MAX_INTRODUCER_LINES) {
        sawLarge = true;
        excludedIntroducers.add(entry[0]);
        continue;
      }
      valid.push(entry);
    }
    if (sizeFailed) {
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: "could not read introducer size" });
      continue;
    }
    if (valid.length === 0) {
      if (sawLarge) {
        skippedLargeIntroducers += 1;
        skipped.push({ sha: fix.sha, subject: fix.subject, reason: LARGE_INTRODUCER_REASON });
      }
      continue;
    }
    const [introducingSha, topCount] = valid[0]!;
    excludedIntroducers.add(introducingSha);
    if (!isAncestor(git, repoDir, introducingSha, `${fix.sha}^`)) {
      skipped.push({ sha: fix.sha, subject: fix.subject, reason: "introducing commit is not an ancestor of the fix" });
      continue;
    }
    const confidence: "high" | "medium" = topCount / totalBlamed >= 0.75 ? "high" : "medium";
    const bug: EvalBug = {
      id: `fix-${fix.sha.slice(0, 12)}`,
      description: `${fix.subject || "fix"} (fix ${fix.sha.slice(0, 7)}, confidence ${confidence})`,
      files: prodFiles,
    };
    const existing = groups.get(introducingSha);
    if (existing !== undefined) {
      existing.bugs.push(bug);
      existing.fixShas.push(fix.sha);
      if (confidence === "high") existing.confidence = "high";
      continue;
    }
    const base = parentOf(git, repoDir, introducingSha);
    groups.set(introducingSha, {
      head: introducingSha,
      ...(base !== undefined ? { base } : {}),
      fixCommit: fix.sha,
      fixShas: [fix.sha],
      bugs: [bug],
      confidence,
    });
  }

  const bugCases: EvalCase[] = [...groups.values()]
    .map((group): EvalCase => ({
      id: `bug-${group.head.slice(0, 12)}`,
      kind: "bug",
      head: group.head,
      ...(group.base !== undefined ? { base: group.base } : {}),
      fixCommit: group.fixCommit,
      split: "dev",
      bugs: group.bugs,
      note: `SZZ mined from fix ${group.fixShas.map((sha) => sha.slice(0, 7)).join(", ")}, confidence ${group.confidence}.`,
    }))
    .sort((a, b) => a.head.localeCompare(b.head));

  const bugSizes = [...groups.keys()].map((sha) => Math.max(1, cacheSize(sha)?.productionLines ?? 1));

  const healthyCases: EvalCase[] = [];
  const healthyLimit = opts.maxHealthy ?? bugCases.length;
  if (healthyLimit > 0 && bugSizes.length > 0) {
    const low = Math.min(...bugSizes) / 2;
    const high = Math.min(Math.max(...bugSizes) * 2, MAX_HEALTHY_LINES);
    const excluded = new Set([...fixShas, ...excludedIntroducers]);
    const healthyLog = parseLog(git, repoDir, [
      "log",
      ...revArgs,
      ...sinceOption,
      "--no-merges",
      "--no-renames",
      "-i",
      "-E",
      "--invert-grep",
      ...FIX_PATTERNS.map((pattern) => `--grep=${pattern}`),
      "-n",
      String(Math.max(scanLimit * 2, 500)),
      "--format=%x1e%H%x1f%cI%x1f%s",
      "--numstat",
    ]);
    const candidates: { sha: string; size: number }[] = [];
    for (const commit of healthyLog) {
      if (excluded.has(commit.sha)) continue;
      const prod = productionFiles(commit);
      if (prod.length === 0) continue;
      const size = prod.reduce((total, file) => total + file.added + file.deleted, 0);
      if (!Number.isFinite(size) || size <= 0) continue;
      if (size < low || size > high || size > MAX_HEALTHY_LINES) continue;
      candidates.push({ sha: commit.sha, size });
    }
    for (const chosen of selectHealthy(candidates, bugSizes, healthyLimit)) {
      const base = parentOf(git, repoDir, chosen.sha);
      healthyCases.push({
        id: `healthy-${chosen.sha.slice(0, 12)}`,
        kind: "healthy",
        head: chosen.sha,
        ...(base !== undefined ? { base } : {}),
        split: "dev",
        note: HEALTHY_NOTE,
      });
    }
  }

  const allCases = [...bugCases, ...healthyCases];
  const { holdoutBugCases, notice } = assignSplits(allCases, minHoldoutBugs);
  const result: EvalMineResult = {
    suite: { format: EVAL_CASES_FORMAT, cases: allCases },
    stats: {
      scannedFixes: fixLog.length,
      focusedFixes: focused.length,
      minedBugCases: bugCases.length,
      minedHealthyCases: healthyCases.length,
      skippedOmissionFixes,
      skippedLargeIntroducers,
      holdoutBugCases,
    },
    skipped,
    ...(notice !== undefined ? { notice } : {}),
  };
  return result;
}

export function ensureEvalSuiteWritable(path: string, force: boolean): void {
  if (existsSync(path) && !force) {
    throw new UsageError(`Eval suite already exists at ${path}. Pass --force to overwrite it.`);
  }
}

export function writeEvalSuiteFile(path: string, suite: EvalSuite, force = false): void {
  ensureEvalSuiteWritable(path, force);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(suite, null, 2)}\n`);
}

export function formatMineTerminal(result: EvalMineResult, writtenTo?: string, writeNote?: string): string {
  const { stats, skipped, suite } = result;
  const lines: string[] = [];
  lines.push(
    `Mined ${stats.minedBugCases} bug case(s) and ${stats.minedHealthyCases} healthy control(s) from ${stats.scannedFixes} fix commit(s) scanned (${stats.focusedFixes} focused).`,
  );
  lines.push(
    `Skipped: ${stats.skippedOmissionFixes} omission fix(es) (pure addition), ${stats.skippedLargeIntroducers} large introducer(s).`,
  );
  const bugCases = suite.cases.filter((item) => item.kind === "bug");
  if (bugCases.length > 0) {
    lines.push("", "Bug cases (SZZ):");
    for (const item of bugCases) {
      const fixes = item.bugs?.map((bug) => bug.id.replace(/^fix-/, "")).join(", ") ?? "";
      lines.push(`  ${item.id}  head=${item.head.slice(0, 7)}  split=${item.split}  bugs=${item.bugs?.length ?? 0}  fixes=${fixes}`);
      for (const bug of item.bugs ?? [])
        lines.push(`    - ${bug.id}: ${bug.description}${bug.files?.length ? ` [${bug.files.join(", ")}]` : ""}`);
    }
  }
  const healthy = suite.cases.filter((item) => item.kind === "healthy");
  if (healthy.length > 0) {
    lines.push("", "Healthy controls (no known bug; noise is an upper bound):");
    for (const item of healthy) lines.push(`  ${item.id}  head=${item.head.slice(0, 7)}  split=${item.split}`);
  }
  if (skipped.length > 0) {
    lines.push("", "Skipped fixes:");
    for (const item of skipped) lines.push(`  ${item.sha.slice(0, 7)}  ${item.reason}  ${item.subject}`);
  }
  if (result.notice !== undefined) lines.push("", `Notice: ${result.notice}`);
  if (writtenTo !== undefined) lines.push("", `Wrote ${writtenTo}`);
  else if (writeNote !== undefined) lines.push("", writeNote);
  else lines.push("", "Draft only: pass --write to create .wachiman/eval/cases.json.");
  return `${lines.join("\n")}\n`;
}
