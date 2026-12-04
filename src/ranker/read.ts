/** Where the state builder reads the cited file from: see "The state sent to Jev" in docs/specs/2026-12-04-jev-finding-ranker-design.md. */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";
import type { ReviewChange } from "../formats";
import { gitFileAt, type CommandRunner } from "../pr-template/gh";
import { GitReadError, type ReadFileAtCommit } from "./state";

export function isSafeRepoPath(path: string): boolean {
  if (!path || path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return !path.split("/").some((seg) => seg === ".." || seg === "." || seg === "");
}

/** The repository's top level, resolved once per reader, so a reader run from a subdirectory behaves the same. */
function topLevelOf(run: CommandRunner, cwd: string): () => string {
  let top: string | undefined;
  return () => {
    if (top === undefined) {
      const r = run(["git", "rev-parse", "--show-toplevel"], cwd);
      if (r.code !== 0 || r.stdout.trim() === "") throw new GitReadError("git rev-parse --show-toplevel failed");
      top = r.stdout.trim();
    }
    return top;
  };
}

export function gitBlobReader(run: CommandRunner, cwd: string, sha: string): ReadFileAtCommit {
  const top = topLevelOf(run, cwd);
  return (path) => {
    if (!isSafeRepoPath(path)) return undefined;
    try {
      return gitFileAt(run, top(), sha, path) ?? undefined;
    } catch (e) {
      throw new GitReadError(e instanceof Error ? e.message : String(e));
    }
  };
}

/** Whether the index holds the path at stage 0 as a regular file or a symlink (not a gitlink). Throws `GitReadError` when git fails. */
function isTracked(run: CommandRunner, cwd: string, path: string): boolean {
  const listing = run(["git", "ls-files", "-s", "-z", "--full-name", "--", `:(top,literal)${path}`], cwd);
  if (listing.code !== 0) throw new GitReadError("git ls-files failed");
  const entry = listing.stdout.split("\0").find((e) => e.endsWith(`\t${path}`));
  return entry !== undefined && /^(100644|100755|120000) \S+ 0\t/.test(entry);
}

/** The index (stage 0) blob of a tracked file, or `undefined`. An unstaged edit is not here; HEAD is not read. */
export function gitIndexReader(run: CommandRunner, cwd: string): ReadFileAtCommit {
  const top = topLevelOf(run, cwd);
  return (path) => {
    if (!isSafeRepoPath(path) || !isTracked(run, top(), path)) return undefined;
    const r = run(["git", "show", `:0:${path}`], top());
    if (r.code !== 0) throw new GitReadError("git show failed");
    return r.stdout;
  };
}

/**
 * `--working-tree all`: unstaged edits have no git object, so the file is read from disk, and only when
 * git tracks it and it is a regular file (never a symlink) whose real path stays inside the repository root.
 * An untracked or ignored file, such as a local secrets file the model cited, is never read.
 */
export function diskReader(run: CommandRunner, repoDir: string): ReadFileAtCommit {
  const top = topLevelOf(run, repoDir);
  return (path) => {
    if (!isSafeRepoPath(path) || !isTracked(run, top(), path)) return undefined;
    try {
      const root = realpathSync(top());
      const full = join(root, path);
      if (!lstatSync(full).isFile()) return undefined;
      const real = realpathSync(full);
      const rel = relative(root, real);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
      return readFileSync(real, "utf8");
    } catch {
      return undefined;
    }
  };
}

/**
 * Chooses where the state builder reads from, by how the review was made: a `pull-request` or `branch` review
 * reads the git object at the reviewed SHA, `--working-tree staged` the index, and `--working-tree all` the disk.
 */
export function readerForChange(
  change: Pick<ReviewChange, "kind"> & { workingTree?: { mode: "staged" | "all" }; head?: { sha: string } },
  ctx: { run: CommandRunner; repoDir: string },
): ReadFileAtCommit {
  if (change.kind === "working-tree")
    return change.workingTree?.mode === "all" ? diskReader(ctx.run, ctx.repoDir) : gitIndexReader(ctx.run, ctx.repoDir);
  return gitBlobReader(ctx.run, ctx.repoDir, change.head?.sha ?? "HEAD");
}
