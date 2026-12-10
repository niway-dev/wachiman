/**
 * What `wachiman memory seed` reads (spec https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md, "The seed (layer 2)"
 * steps 2 and 3, docs/features/repository-memory.md): files at one commit through git, the merged pull requests before that
 * commit's date and their review threads through `gh`. Every git and `gh` call goes through a seam.
 */
import { UsageError } from "../config";
import { fetchThreadPages, GhTimeoutError, type GhFn } from "../engine";
import type { GitRunner } from "../evidence";
import type { PullFacts, SeedInputs } from "./seed";

export const DEFAULT_LIMIT_PRS = 100;
export const SEED_FILE_CAP = 16 * 1024;
export const SEED_TOTAL_CAP = 160 * 1024;
export const SEED_COMMENT_CAP = 1500;
const GIT_MS = 60_000;
/** All the `gh` reads of one run together; `ghWithin` kills the call that runs past it. */
export const SEED_GH_BUDGET_MS = 10 * 60_000;

export interface SeedFile {
  path: string;
  content: string;
  truncated: boolean;
}

export interface SeedThreadComment {
  author: string;
  /** A bot account, or an author GitHub no longer has: neither counts as a person's reply. */
  bot: boolean;
  association: string;
  body: string;
}

export interface SeedThread {
  pr: number;
  path: string;
  /** The lines the thread cites changed in a later commit of the pull request: the finding was fixed. */
  outdated: boolean;
  resolved: boolean;
  comments: SeedThreadComment[];
}

/** AC10: a thread of bot comments only is dropped; a bot-rooted thread is kept only when a non-bot account replied. */
export const keepSeedThread = (t: SeedThread): boolean => t.comments.some((c) => !c.bot);

/** What each pull request's kept threads show, for the evidence-kind checks. Only pull requests with a kept thread appear. */
export function pullFactsOf(threads: readonly SeedThread[], operator: string | undefined): Map<number, PullFacts> {
  const facts = new Map<number, PullFacts>();
  for (const t of threads) {
    if (!keepSeedThread(t)) continue;
    const f = facts.get(t.pr) ?? { fixed: false, operator: false };
    if (t.outdated) f.fixed = true;
    if (operator !== undefined && t.comments.some((c) => !c.bot && c.author.toLowerCase() === operator.toLowerCase())) f.operator = true;
    facts.set(t.pr, f);
  }
  return facts;
}

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isConfig = (path: string) => {
  const name = base(path);
  return (
    name.startsWith("biome.json") ||
    name.startsWith(".eslintrc") ||
    name.startsWith("eslint.config.") ||
    name.startsWith(".prettierrc") ||
    /^tsconfig.*\.json$/.test(name)
  );
};

/** The paths of the commit the seed reads, in the order they are read: guidance first, then configs, then ADRs; the shallowest first. */
export function seedFilePaths(paths: readonly string[]): string[] {
  const group = (path: string): number | undefined => {
    if (path.includes("node_modules/")) return undefined;
    if (path === "CONTRIBUTING.md" || path === "CODEOWNERS" || path === ".github/CODEOWNERS") return 0;
    if (isConfig(path)) return 1;
    if (path.startsWith("docs/adr/")) return 2;
    return undefined;
  };
  const depth = (p: string) => p.split("/").length;
  return paths
    .filter((p) => group(p) !== undefined)
    .sort((a, b) => group(a)! - group(b)! || depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

export interface SeedCollectSeams {
  git: GitRunner;
  gh: GhFn;
  /** The login `gh` is signed in as; undefined when it cannot be read. */
  operator: () => string | undefined;
}

export interface SeedCollected extends SeedInputs {
  files: SeedFile[];
  /** The kept threads (AC10) of the window's pull requests. */
  threads: SeedThread[];
  pullFacts: ReadonlyMap<number, PullFacts>;
  /** Plain sentences about what was cut or could not be read. */
  notes: string[];
}

/** The base commit: `--at`, else the default branch as `wachiman local` finds its base (`origin/HEAD`, else `main`). Its committer date is UTC. */
export function resolveSeedCommit(repoDir: string, at: string | undefined, git: GitRunner): { sha: string; date: string } {
  const run = (args: string[]) => git(args, { cwd: repoDir, timeoutMs: GIT_MS });
  let ref = at;
  if (ref !== undefined && (ref === "" || ref.startsWith("-"))) throw new UsageError(`--at "${ref}" is not a commit.`);
  if (ref === undefined) {
    const upstream = run(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
    if (upstream.status === 0 && upstream.stdout.trim() !== "") ref = upstream.stdout.trim();
    else if (run(["rev-parse", "--verify", "-q", "main^{commit}"]).status === 0) ref = "main";
    else throw new UsageError("No default branch found (origin/HEAD or main); pass --at <commit>.");
  }
  const probe = run(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  if (probe.status !== 0) throw new UsageError(`--at ${ref} is not a commit in this clone.`);
  const sha = probe.stdout.trim();
  const when = run(["show", "-s", "--format=%cI", sha]);
  const time = new Date(when.stdout.trim());
  if (when.status !== 0 || Number.isNaN(time.getTime())) throw new UsageError(`The date of commit ${sha.slice(0, 7)} could not be read.`);
  return { sha, date: time.toISOString().replace(/\.\d{3}Z$/, "Z") };
}

interface PullRow {
  number: number;
  mergedAt: string;
}

const isPullRow = (v: unknown): v is PullRow =>
  typeof v === "object" && v !== null && Number.isSafeInteger((v as PullRow).number) && typeof (v as PullRow).mergedAt === "string";

export interface SeedCollectInput {
  repoDir: string;
  sha: string;
  /** The commit's committer date, `YYYY-MM-DDTHH:MM:SSZ`: only pull requests merged before it are read. */
  commitDate: string;
  /** `owner/name`. */
  repo: string;
  limitPrs: number;
}

/** The kept threads (AC10) of one pull request; what could not be read goes to `notes`. `timedOut`: the GitHub read budget ran out. */
export function readKeptThreads(gh: GhFn, repo: string, pr: number, notes: string[]): { threads: SeedThread[]; timedOut: boolean } {
  const read = fetchThreadPages(gh, repo, pr);
  const timedOut = !read.complete && read.error instanceof GhTimeoutError;
  if (!read.complete)
    notes.push(
      timedOut
        ? `Reading the review threads of pull request #${pr} ran out of the ${SEED_GH_BUDGET_MS / 60_000}-minute time budget for GitHub reads; it and the older pull requests are left without threads.`
        : `The review threads of pull request #${pr} could not be read in full; the ones read are used.`,
    );
  const threads: SeedThread[] = [];
  for (const raw of read.threads) {
    const t: SeedThread = {
      pr,
      path: raw.path,
      outdated: raw.isOutdated === true,
      resolved: raw.isResolved,
      comments: raw.comments.nodes.map((c) => ({
        author: c.author?.login ?? "",
        bot: c.author === null || c.author.__typename === "Bot" || c.author.login.endsWith("[bot]"),
        association: c.authorAssociation,
        body: c.body,
      })),
    };
    if (keepSeedThread(t)) threads.push(t);
  }
  return { threads, timedOut };
}

/** Files at `sha` from git's object store (never the working tree), the pull requests merged before `commitDate` and their kept threads. */
export function collectSeed(input: SeedCollectInput, seams: SeedCollectSeams): SeedCollected {
  const notes: string[] = [];
  const tree = seams.git(["ls-tree", "-r", "-z", input.sha], { cwd: input.repoDir, timeoutMs: GIT_MS, maxBytes: 256 * 1024 * 1024 });
  if (tree.status !== 0) throw new Error(`git ls-tree ${input.sha.slice(0, 7)} failed: ${tree.stderr ?? tree.error ?? tree.status}`);
  const oids = new Map<string, string>();
  for (const line of tree.stdout.split("\0")) {
    const m = /^(100644|100755) blob ([0-9a-f]+)\t(.*)$/s.exec(line);
    if (m) oids.set(m[3], m[2]);
  }

  const files: SeedFile[] = [];
  let total = 0;
  let left = 0;
  for (const path of seedFilePaths([...oids.keys()])) {
    if (total >= SEED_TOTAL_CAP) {
      left++;
      continue;
    }
    const blob = seams.git(["cat-file", "blob", oids.get(path)!], { cwd: input.repoDir, timeoutMs: GIT_MS, maxBytes: SEED_FILE_CAP * 2 });
    if (blob.status !== 0 && !blob.outputCut) {
      notes.push(`${path} could not be read at ${input.sha.slice(0, 7)}; it is left out.`);
      continue;
    }
    const truncated = blob.outputCut === true || blob.stdout.length > SEED_FILE_CAP;
    const content = blob.stdout.slice(0, Math.min(SEED_FILE_CAP, SEED_TOTAL_CAP - total));
    files.push({ path, content, truncated: truncated || content.length < blob.stdout.length });
    total += content.length;
  }
  if (left > 0)
    notes.push(`${left} further file${left === 1 ? "" : "s"} left out by the ${SEED_TOTAL_CAP / 1024} KB cap on the files together.`);
  if (files.some((f) => f.truncated))
    notes.push(`Files are cut at ${SEED_FILE_CAP / 1024} KB each (the cap); ${files.filter((f) => f.truncated).length} cut.`);

  let listed: unknown;
  try {
    listed = JSON.parse(
      seams.gh([
        "pr",
        "list",
        "--repo",
        input.repo,
        "--state",
        "merged",
        "--search",
        `merged:<${input.commitDate}`,
        "--limit",
        String(input.limitPrs),
        "--json",
        "number,mergedAt",
      ]),
    ) as unknown;
  } catch (error) {
    throw new Error(`listing the merged pull requests of ${input.repo} failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const before = Date.parse(input.commitDate);
  const window = (Array.isArray(listed) ? listed : [])
    .filter(isPullRow)
    .filter((p) => Date.parse(p.mergedAt) < before)
    .sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : 0))
    .slice(0, input.limitPrs);

  const threads: SeedThread[] = [];
  for (const { number: pr } of window) {
    const read = readKeptThreads(seams.gh, input.repo, pr, notes);
    threads.push(...read.threads);
    if (read.timedOut) break;
  }
  return {
    basePaths: new Set(oids.keys()),
    windowPulls: new Set(window.map((p) => p.number)),
    files,
    threads,
    pullFacts: pullFactsOf(threads, seams.operator()),
    notes,
  };
}
