/**
 * Zero-leak git fixtures for eval arms: a small, isolated repository holding only two commits
 * (`baseSha -> headSha`) built from the original clone's trees by `git archive`. It has no
 * alternates pointing back to the clone, no remotes, no tags and no branch name; every eval arm
 * sees the same deterministic commit bytes. `.wachiman/eval/` is stripped before committing.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { tarCommand } from "../connectors/local-git";
import { GIT_BASE_ARGS, gitEnv, spawnGit, type GitRunner } from "../evidence";

const GIT_TIMEOUT_MS = 120_000;
const IDENTITY_NAME = "Wachiman Eval";
const IDENTITY_EMAIL = "eval@wachiman.invalid";
/** Fixed author and committer dates, so identical trees produce identical fixture commits. */
const FIXED_DATE = "946684800 +0000";
const EVAL_DIR = ".wachiman/eval";

function gitProof(git: GitRunner, cwd: string, args: string[], what: string): string {
  const out = git(args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (out.status !== 0 || out.error || out.outputCut) {
    const why = out.outputCut ? "output too large" : (out.error ?? out.stderr?.trim() ?? `status ${out.status}`);
    throw new Error(`${what}: \`git ${args.join(" ")}\` failed in ${cwd}: ${why}`);
  }
  return out.stdout;
}

function commitOf(git: GitRunner, repoDir: string, rev: string, label: string): string {
  if (rev === "" || rev.startsWith("-")) throw new UsageError(`${label} ${rev} is not a commit in this clone.`);
  const probe = git(["rev-parse", "--verify", "-q", `${rev}^{commit}`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  const sha = probe.status === 0 && !probe.error ? probe.stdout.trim() : "";
  if (sha === "") throw new UsageError(`${label} ${rev} is not a commit in this clone.`);
  return sha;
}

/**
 * Resolve the pair of commits a case reviews. `head` must be a commit; `base`, when given, must
 * be a commit and an ancestor of `head`. Without `base`, the head's parent is used, or null for
 * a root commit.
 */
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

function commitFixture(dir: string, git: GitRunner, message: string): string {
  gitProof(git, dir, ["add", "-A", "-f"], "eval fixture stage");
  const out = spawnSync("git", [...GIT_BASE_ARGS, "commit", "-q", "--allow-empty", "-m", message], {
    cwd: dir,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    env: {
      ...gitEnv(),
      GIT_AUTHOR_NAME: IDENTITY_NAME,
      GIT_AUTHOR_EMAIL: IDENTITY_EMAIL,
      GIT_COMMITTER_NAME: IDENTITY_NAME,
      GIT_COMMITTER_EMAIL: IDENTITY_EMAIL,
      GIT_AUTHOR_DATE: FIXED_DATE,
      GIT_COMMITTER_DATE: FIXED_DATE,
    },
  });
  if (out.status !== 0) throw new Error(`eval fixture commit failed in ${dir}: ${out.stderr || out.error}`);
  return gitProof(git, dir, ["rev-parse", "HEAD"], "eval fixture rev-parse").trim();
}

function clearWorkingTree(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

function extractTree(repoDir: string, sha: string, dir: string, tar: string, git: GitRunner): void {
  rmSync(tar, { force: true });
  gitProof(
    git,
    repoDir,
    ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", `--output=${tar}`, sha],
    "eval fixture archive",
  );
  const untar = spawnSync(tarCommand(), ["-xf", tar], { cwd: dir, timeout: GIT_TIMEOUT_MS });
  if (untar.status !== 0) throw new Error(`eval fixture extraction failed in ${dir}: ${untar.stderr?.toString() || untar.error}`);
  rmSync(tar, { force: true });
  rmSync(join(dir, EVAL_DIR), { recursive: true, force: true });
}

/**
 * Build an isolated 2-commit repository (`fixtureBase -> fixtureHead`) from `repoDir`'s trees.
 * No alternates, no remotes; fixed identities and dates make the commits deterministic. `release`
 * removes the temporary directory.
 */
export function buildZeroLeakFixture(
  repoDir: string,
  baseSha: string | null,
  headSha: string,
  git: GitRunner = spawnGit,
): { dir: string; baseSha: string | null; headSha: string; release: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-fixture-"));
  const tar = `${dir}.tar`;
  const release = () => {
    rmSync(tar, { force: true });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    gitProof(git, dir, ["init", "-q", "--template="], "eval fixture init");
    gitProof(git, dir, ["config", "user.name", IDENTITY_NAME], "eval fixture user.name");
    gitProof(git, dir, ["config", "user.email", IDENTITY_EMAIL], "eval fixture user.email");
    gitProof(git, dir, ["config", "commit.gpgsign", "false"], "eval fixture gpgsign");
    let fixtureBase: string | null = null;
    if (baseSha !== null) {
      extractTree(repoDir, baseSha, dir, tar, git);
      fixtureBase = commitFixture(dir, git, "fixture base");
      clearWorkingTree(dir);
    }
    extractTree(repoDir, headSha, dir, tar, git);
    const fixtureHead = commitFixture(dir, git, "fixture head");
    gitProof(git, dir, ["checkout", "-q", "--detach", fixtureHead], "eval fixture detach");
    return { dir, baseSha: fixtureBase, headSha: fixtureHead, release };
  } catch (error) {
    release();
    throw error;
  }
}
