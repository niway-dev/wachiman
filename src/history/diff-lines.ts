/**
 * What git says happened to a cited line between two reviewed heads (docs/features/finding-tracking.md).
 * Every read goes by commit, never the checkout, so a run in one worktree sees what another saved.
 */
import { spawnGit, type GitRunner } from "../evidence";
import { enumerateHunks, type HunkRef } from "../hunk-ledger";
import { MIN_LINE_CHARS, stripWhitespace } from "./fingerprint";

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

/** The lines of `path` at `headSha` without whitespace; undefined when git cannot read them. */
function strippedLines(repoDir: string, headSha: string, path: string, git: GitRunner): string[] | undefined {
  const blob = git(["cat-file", "blob", `${headSha}:${path}`], { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });
  if (blob.status !== 0 || blob.error || blob.outputCut) return undefined;
  return blob.stdout.replace(/\n$/, "").split("\n").map(stripWhitespace);
}

export interface RemovalCache {
  renames?: Map<string, string> | null;
  hasAddedFiles?: boolean | null;
  addedLines?: Set<string> | null;
}

/**
 * Whether the removal of a finding's file is evidence that the cited code is gone and did not move: git
 * compared the two heads and no line it added holds the cited one, `lineText` or else `line` of the old
 * file. With neither (line 0, or a blank or missing line), no file may have been added and no added
 * line may hold a line of the old file that is long enough to identify it (any line, when none is).
 * Anything else cannot be told. It does not depend on git pairing a rename.
 */
export function removedWithoutMove(
  repoDir: string,
  fromHead: string,
  fromPath: string,
  toHead: string,
  lineText: string | undefined,
  line: number,
  git: GitRunner = spawnGit,
  cache?: Map<string, RemovalCache>,
): boolean {
  const pair = `${fromHead}\0${toHead}`;
  let entry = cache?.get(pair);
  if (!entry) {
    entry = {};
    cache?.set(pair, entry);
  }
  if (entry.renames === undefined) entry.renames = renamesBetween(repoDir, fromHead, toHead, git) ?? null;
  if (!entry.renames || entry.renames.has(fromPath)) return false;
  const opts = { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS };
  let cited = lineText;
  let sought: Set<string>;
  if (cited === undefined) {
    const old = strippedLines(repoDir, fromHead, fromPath, git);
    if (!old) return false;
    cited = old[line - 1];
    const long = old.filter((l) => l.length >= MIN_LINE_CHARS);
    sought = new Set(cited ? [cited] : long.length > 0 ? long : old.filter(Boolean));
  } else sought = new Set([cited]);
  if (!cited) {
    if (entry.hasAddedFiles === undefined) {
      const added = git(["diff", "--name-only", "--diff-filter=A", "--no-renames", "--no-relative", fromHead, toHead], opts);
      entry.hasAddedFiles = added.status !== 0 || added.error || added.outputCut ? null : added.stdout !== "";
    }
    if (entry.hasAddedFiles !== false) return false;
  }
  if (entry.addedLines === undefined) {
    const out = git([...PINNED_DIFF, "--no-renames", "--text", "-U0", fromHead, toHead], opts);
    if (out.status !== 0 || out.error || out.outputCut) {
      entry.addedLines = null;
    } else {
      const set = new Set<string>();
      for (const l of out.stdout.split("\n")) if (l.startsWith("+")) set.add(stripWhitespace(l.slice(1)));
      entry.addedLines = set;
    }
  }
  if (!entry.addedLines) return false;
  for (const s of sought) if (entry.addedLines.has(s)) return false;
  return true;
}

/**
 * Whether the diff's removals could as well have been taken elsewhere, through `line`, so that which
 * copy of it survived is not a fact: it is in a run of identical lines removed only in part, or a
 * removed block can slide over it. `old` are the old lines without whitespace.
 */
function isAmbiguousRemoval(old: string[], hunks: HunkRef[], line: number): boolean {
  const i = line - 1;
  let first = i;
  let last = i;
  while (first > 0 && old[first - 1] === old[i]) first--;
  while (last + 1 < old.length && old[last + 1] === old[i]) last++;
  const gone = hunks.reduce(
    (n, h) => n + Math.max(0, Math.min(last + 1, h.oldStart - 1 + h.oldLines) - Math.max(first, h.oldStart - 1)),
    0,
  );
  if (gone > 0 && gone <= last - first) return true;
  // A replacement too: the same removal slid, with the new lines inserted apart, costs the diff the same.
  return hunks.some((h) => {
    if (h.oldLines === 0) return false;
    let lo = h.oldStart - 1;
    let hi = lo;
    while (lo > 0 && old[lo - 1] === old[lo + h.oldLines - 1]) lo--;
    while (hi + h.oldLines < old.length && old[hi] === old[hi + h.oldLines]) hi++;
    // The block can start anywhere from `lo` to `hi`: the line is removed by some of those, not all.
    return i >= lo && i < hi + h.oldLines && !(i >= hi && i < lo + h.oldLines);
  });
}

/** `unknown`: git failed, or which copy of the line the diff removed is ambiguous. */
export type DiffLineResult = { kind: "edited" } | { kind: "unchanged"; mappedLine: number } | { kind: "unknown" };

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
  if (!Number.isInteger(oldLine) || oldLine < 1) return { kind: "unknown" };
  if (fromHead === toHead && oldPath === newPath) return { kind: "unchanged", mappedLine: oldLine };
  // `--text`: a `-diff` attribute would report no hunks. The inter-hunk context would merge two hunks
  // and put the untouched lines between them inside one.
  const out = git([...PINNED_DIFF, "--text", "--inter-hunk-context=0", "-w", "-U0", `${fromHead}:${oldPath}`, `${toHead}:${newPath}`], {
    cwd: repoDir,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (out.status !== 0 || out.error || out.outputCut) return { kind: "unknown" };
  const hunks = enumerateHunks([{ filename: newPath, patch: out.stdout }]);
  if (hunks.some((h) => h.oldLines > 0)) {
    const old = strippedLines(repoDir, fromHead, oldPath, git);
    if (!old || isAmbiguousRemoval(old, hunks, oldLine)) return { kind: "unknown" };
  }
  let delta = 0;
  for (const h of hunks) {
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
