/**
 * What git says happened to a cited line between two reviewed heads (docs/features/finding-tracking.md).
 * Every read goes by commit, never the checkout, so a run in one worktree sees what another saved.
 */
import { spawnGit, type GitRunner } from "../evidence";
import { enumerateHunks } from "../hunk-ledger";

const GIT_TIMEOUT_MS = 30_000;

/** Every option of `git diff` a developer's configuration could change, pinned as the local connector pins it. */
const PINNED_DIFF = [
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--diff-algorithm=default",
  "--indent-heuristic",
];

/** Paths renamed from `fromHead` to `toHead`, old to new; undefined when git cannot compare them. */
export function renamesBetween(
  repoDir: string,
  fromHead: string,
  toHead: string,
  git: GitRunner = spawnGit,
): Map<string, string> | undefined {
  const renames = new Map<string, string>();
  if (fromHead === toHead) return renames;
  const out = git(
    ["diff", "--name-status", "-M", "-z", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", fromHead, toHead],
    { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS },
  );
  if (out.status !== 0 || out.error || out.outputCut) return undefined;
  const fields = out.stdout.split("\0");
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i++];
    const path = fields[i++];
    // A rename or a copy names two paths; only a rename moves the cited code.
    if (status.startsWith("R")) renames.set(path, fields[i++]);
    else if (status.startsWith("C")) i++;
  }
  return renames;
}

/** Whether `headSha` holds `path`; undefined when git cannot say, so that a failure never reads as a deletion. */
export function pathExistsInCommit(repoDir: string, headSha: string, path: string, git: GitRunner = spawnGit): boolean | undefined {
  const opts = { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS };
  const found = git(["cat-file", "-e", `${headSha}:${path}`], opts);
  if (found.status === 0) return true;
  if (found.status === null || found.error) return undefined;
  return git(["cat-file", "-e", `${headSha}^{commit}`], opts).status === 0 ? false : undefined;
}

export type DiffLineResult = { kind: "edited" } | { kind: "unchanged"; mappedLine: number } | { kind: "error" };

/**
 * Follows `oldLine` of `oldPath` at `fromHead` into `newPath` at `toHead`. Whitespace is ignored, so
 * re-indenting is not an edit. The two blobs are named directly, so no path is read as a pattern.
 */
export function diffBlobLine(
  repoDir: string,
  fromHead: string,
  oldPath: string,
  toHead: string,
  newPath: string,
  oldLine: number,
  git: GitRunner = spawnGit,
): DiffLineResult {
  if (!Number.isInteger(oldLine) || oldLine < 1) return { kind: "error" };
  if (fromHead === toHead && oldPath === newPath) return { kind: "unchanged", mappedLine: oldLine };
  // `--text`: a `-diff` attribute would report no hunks. The inter-hunk context would merge two hunks
  // and put the untouched lines between them inside one.
  const out = git([...PINNED_DIFF, "--text", "--inter-hunk-context=0", "-w", "-U0", `${fromHead}:${oldPath}`, `${toHead}:${newPath}`], {
    cwd: repoDir,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (out.status !== 0 || out.error || out.outputCut) return { kind: "error" };
  let delta = 0;
  for (const h of enumerateHunks([{ filename: newPath, patch: out.stdout }])) {
    if (h.oldLines > 0 && oldLine >= h.oldStart && oldLine < h.oldStart + h.oldLines) return { kind: "edited" };
    // A hunk without old lines inserts after `oldStart`.
    const before = h.oldLines > 0 ? h.oldStart + h.oldLines <= oldLine : h.oldStart < oldLine;
    if (before) delta += h.newLines - h.oldLines;
  }
  return { kind: "unchanged", mappedLine: oldLine + delta };
}

/** Whether `line` of the new file is inside a hunk of `patch`. */
export function isLineInPatchHunks(patch: string | undefined, line: number): boolean {
  if (!patch || line < 1) return false;
  return enumerateHunks([{ filename: "_", patch }]).some((h) => h.newLines > 0 && line >= h.newStart && line < h.newStart + h.newLines);
}
