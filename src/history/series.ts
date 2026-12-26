/**
 * The series of a run (docs/features/finding-tracking.md): which earlier runs it may be compared
 * with. A series is one branch, so a stacked layer or a parallel worktree does not settle another's
 * findings. The base is not part of it: a restack or a retargeted pull request keeps its history.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { spawnGit, type GitRunner } from "../evidence";
import type { ReviewChange } from "../formats";
import type { HistoryRun } from "./types";

/** The series of a saved run that names no branch, pull request or head. */
export const LEGACY_REPO_SERIES = "legacy:repo";

const GIT_TIMEOUT_MS = 30_000;

/**
 * The series a change alone tells, for replaying saved runs that carry none. A working tree's head
 * ref is a label, not a branch, so it is read first; its branch is only known where it was saved.
 */
export function seriesFromChange(change: Partial<ReviewChange> | undefined): string {
  if (change?.kind === "working-tree") return `working-tree:${change.workingTree?.mode ?? "all"}:${change.base?.sha ?? ""}`;
  if (change?.head?.ref) return `branch:${change.head.ref}`;
  if (change?.kind !== "pull-request") return LEGACY_REPO_SERIES;
  if (change.identifier) return `pr:${change.repository?.name ?? ""}:${change.identifier}`;
  return change.head?.sha ? `head:${change.head.sha}` : LEGACY_REPO_SERIES;
}

export function seriesOf(run: Pick<HistoryRun, "result"> & { series?: string }): string {
  return run.series ?? seriesFromChange(run.result?.change);
}

/**
 * The series to save a run under. A working tree belongs to the branch checked out in it; a detached
 * one to its own git directory, which each worktree has for itself.
 */
export function resolveSeries(change: ReviewChange, repoDir: string, git: GitRunner = spawnGit): string {
  if (change.kind !== "working-tree") return seriesFromChange(change);
  const opts = { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS };
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], opts);
  if (branch.status === 0 && branch.stdout.trim() !== "") return `branch:${branch.stdout.trim()}`;
  const gitDir = git(["rev-parse", "--git-dir"], opts);
  if (gitDir.status !== 0) return seriesFromChange(change);
  const real = realpathSync(resolve(repoDir, gitDir.stdout.trim()));
  return `detached:${createHash("sha256").update(real).digest("hex").slice(0, 12)}`;
}
