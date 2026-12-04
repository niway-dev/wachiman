/**
 * Reads a file for the state builder. A commit or range reads the git object at the reviewed commit, not the
 * working tree: the checkout is the pull request's, and a symlink there could point anywhere. A path that is
 * absolute or climbs out with `..` is refused, and the finding is then sent alone. A symlink committed in
 * the tree reads as a git blob (its target text); it is never followed on disk.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import type { ReviewChange } from "../formats";
import { gitFileAt, type CommandRunner } from "../pr-template/gh";
import type { ReadFileAtCommit } from "./state";

/** A repository-relative path with no way out of the repository. */
export function isSafeRepoPath(path: string): boolean {
  if (!path || path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return !path.split("/").some((seg) => seg === ".." || seg === "." || seg === "");
}

export function gitBlobReader(run: CommandRunner, cwd: string, sha: string): ReadFileAtCommit {
  return (path) => {
    if (!isSafeRepoPath(path)) return undefined;
    try {
      return gitFileAt(run, cwd, sha, path) ?? undefined;
    } catch {
      return undefined;
    }
  };
}

/** The index (stage 0) blob of a tracked file, or `undefined`. An unstaged edit is not here; HEAD is not read. */
export function gitIndexReader(run: CommandRunner, cwd: string): ReadFileAtCommit {
  return (path) => {
    if (!isSafeRepoPath(path)) return undefined;
    const spec = `:(top,literal)${path}`;
    const listing = run(["git", "ls-files", "-s", "-z", "--", spec], cwd);
    if (listing.code !== 0) return undefined;
    const entry = listing.stdout.split("\0").find((e) => e.endsWith(`\t${path}`));
    // Only a regular or symlink blob at stage 0; a gitlink (submodule) is not a file.
    if (!entry || !/^(100644|100755|120000) \S+ 0\t/.test(entry)) return undefined;
    const r = run(["git", "show", `:0:${path}`], cwd);
    return r.code === 0 ? r.stdout : undefined;
  };
}

/**
 * `--working-tree all`: unstaged edits have no git object, so the file is read from disk, and only when
 * it is a regular file (never a symlink) whose real path stays inside the repository root.
 */
export function diskReader(repoDir: string): ReadFileAtCommit {
  return (path) => {
    if (!isSafeRepoPath(path)) return undefined;
    try {
      const root = realpathSync(repoDir);
      const full = join(root, path);
      if (!lstatSync(full).isFile()) return undefined;
      const real = realpathSync(full);
      const rel = relative(root, real);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
      return readFileSync(real, "utf8");
    } catch {
      return undefined;
    }
  };
}

/**
 * Chooses where the state builder reads from, by how the review was made: a commit or range reads the git
 * object at the reviewed SHA, `--working-tree staged` the index, and `--working-tree all` the disk.
 */
export function readerForChange(
  change: Pick<ReviewChange, "kind"> & { workingTree?: { mode: "staged" | "all" }; head?: { sha: string } },
  ctx: { run: CommandRunner; repoDir: string },
): ReadFileAtCommit {
  if (change.kind === "working-tree")
    return change.workingTree?.mode === "all" ? diskReader(ctx.repoDir) : gitIndexReader(ctx.run, ctx.repoDir);
  return gitBlobReader(ctx.run, ctx.repoDir, change.head?.sha ?? "HEAD");
}
