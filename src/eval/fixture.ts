import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { tarCommand } from "../connectors/local-git";
import { GIT_BASE_ARGS, gitEnv, spawnGit, type GitRunner } from "../evidence";

const GIT_TIMEOUT_MS = 120_000;
const IDENTITY_NAME = "Wachiman Eval";
const IDENTITY_EMAIL = "eval@wachiman.invalid";
const FIXED_DATE = "946684800 +0000";
const EVAL_DIR = ".wachiman/eval";
const FIXTURE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.eol=lf",
];

function runFixtureGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const out = spawnSync("git", [...GIT_BASE_ARGS, ...FIXTURE_GIT_FLAGS, ...args], {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    env: {
      ...gitEnv(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      ...env,
    },
  });
  if (out.status !== 0) {
    const why = out.stderr?.toString().trim() || out.error?.message || `status ${out.status}`;
    throw new Error(`eval fixture git ${args.join(" ")} failed in ${cwd}: ${why}`);
  }
  return out.stdout ?? "";
}

function commitOf(git: GitRunner, repoDir: string, rev: string, label: string): string {
  if (rev === "" || rev.startsWith("-")) throw new UsageError(`${label} ${rev} is not a commit in this clone.`);
  const probe = git(["rev-parse", "--verify", "-q", `${rev}^{commit}`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  const sha = probe.status === 0 && !probe.error ? probe.stdout.trim() : "";
  if (sha === "") throw new UsageError(`${label} ${rev} is not a commit in this clone.`);
  return sha;
}

export function resolveCaseCommits(
  repoDir: string,
  head: string,
  base?: string,
  git: GitRunner = spawnGit,
): { baseSha: string | null; headSha: string } {
  const headSha = commitOf(git, repoDir, head, "head");
  if (base !== undefined) {
    const baseSha = commitOf(git, repoDir, base, "base");
    const ancestor = git(["merge-base", "--is-ancestor", baseSha, headSha], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
    if (ancestor.status !== 0 || ancestor.error) {
      throw new UsageError(`base ${base} (${baseSha.slice(0, 7)}) is not an ancestor of head ${head} (${headSha.slice(0, 7)}).`);
    }
    return { baseSha, headSha };
  }
  const parent = git(["rev-parse", "--verify", "-q", `${headSha}^`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  const baseSha = parent.status === 0 && !parent.error ? parent.stdout.trim() || null : null;
  return { baseSha, headSha };
}

function commitFixture(dir: string, message: string): string {
  runFixtureGit(dir, ["add", "-A", "-f"]);
  runFixtureGit(dir, ["commit", "-q", "--allow-empty", "-m", message], {
    GIT_AUTHOR_NAME: IDENTITY_NAME,
    GIT_AUTHOR_EMAIL: IDENTITY_EMAIL,
    GIT_COMMITTER_NAME: IDENTITY_NAME,
    GIT_COMMITTER_EMAIL: IDENTITY_EMAIL,
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
  });
  return runFixtureGit(dir, ["rev-parse", "HEAD"]).trim();
}

/**
 * Empties the working tree and the index. The index must go too: `git archive` stamps files with the
 * commit time, so against a kept index a same-size change can look unmodified and `git add` skips it.
 * Why: docs/features/eval-builder.md, "Gotchas".
 */
function clearWorkingTree(dir: string): void {
  runFixtureGit(dir, ["read-tree", "--empty"]);
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

function extractTree(repoDir: string, sha: string, dir: string, tar: string): void {
  rmSync(tar, { force: true });
  runFixtureGit(repoDir, ["archive", "--format=tar", `--output=${tar}`, sha]);
  const untar = spawnSync(tarCommand(), ["-xf", tar], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  if (untar.status !== 0) throw new Error(`eval fixture extraction failed in ${dir}: ${untar.stderr?.toString() || untar.error}`);
  rmSync(tar, { force: true });
  rmSync(join(dir, EVAL_DIR), { recursive: true, force: true });
}

export function buildZeroLeakFixture(
  repoDir: string,
  baseSha: string | null,
  headSha: string,
  _git: GitRunner = spawnGit,
): { dir: string; baseSha: string | null; headSha: string; release: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wachiman-eval-fixture-")));
  const tar = `${dir}.tar`;
  const release = () => {
    rmSync(tar, { force: true });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    runFixtureGit(dir, ["init", "-q", "--template="]);
    runFixtureGit(dir, ["config", "user.name", IDENTITY_NAME]);
    runFixtureGit(dir, ["config", "user.email", IDENTITY_EMAIL]);
    runFixtureGit(dir, ["config", "commit.gpgsign", "false"]);
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "attributes"), "* -filter\n");
    let fixtureBase: string | null = null;
    if (baseSha !== null) {
      extractTree(repoDir, baseSha, dir, tar);
      fixtureBase = commitFixture(dir, "fixture base");
      clearWorkingTree(dir);
    }
    extractTree(repoDir, headSha, dir, tar);
    const fixtureHead = commitFixture(dir, "fixture head");
    runFixtureGit(dir, ["checkout", "-q", "--detach", fixtureHead]);
    return { dir, baseSha: fixtureBase, headSha: fixtureHead, release };
  } catch (error) {
    release();
    throw error;
  }
}
