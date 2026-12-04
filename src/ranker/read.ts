/**
 * Reads a file for the state builder from the git object at the reviewed commit, never from the working
 * tree: the checkout is the pull request's, and a symlink there could point anywhere. A path that is
 * absolute or climbs out with `..` is refused, and the finding is then sent alone. A symlink committed in
 * the tree reads as a git blob (its target text); it is never followed on disk.
 */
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
