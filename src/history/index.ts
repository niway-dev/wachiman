/**
 * What `local` and the `history` command use of the history (docs/features/history.md). `review()` and the engine
 * never import this module: GitHub mode has no path to the store.
 */
import { spawnGit, type GitRunner } from "../evidence";
import type { ReviewInput, ReviewResult } from "../engine";
import type { HistoryAnnotation } from "../sinks/common";
import { diffBlobLine, isLineInPatchHunks, pathExistsInCommit, removedWithoutMove, renamesBetween, type RemovalCache } from "./diff-lines";
import { lineHashOf, readHeadFileLines, stripWhitespace, titleKey } from "./fingerprint";
import { reconcile, replay, type TrackedFinding } from "./match";
import { LEGACY_REPO_SERIES, resolveSeries, seriesOf } from "./series";
import { HISTORY_RUN_FORMAT, prune, readRuns, readVerdicts, repositoryKey, writeRun } from "./store";

export { historyRoot, historySettings } from "./store";

export interface SaveRunParams {
  root: string;
  repoDir: string;
  input: ReviewInput;
  result: ReviewResult;
  engineVersion: string;
  days: number;
  /** The usage log's id for this run (`UsageRun.runId()`), written into the run file; absent when the run was not recorded there. */
  usageRunId?: string;
  /** Provider credential (`api-key`, `subscription`, ...) for spend labelling in status and the store report. */
  credential?: string;
  warn: (line: string) => void;
  now?: () => Date;
  git?: GitRunner;
}

/**
 * Compares the finished run with the earlier runs of its series, saves it, prunes old ones and
 * returns what the report should say. Reads the snapshot (`input.headDir`), which must still exist.
 */
export function saveRun(p: SaveRunParams): HistoryAnnotation {
  const now = p.now ?? (() => new Date());
  const git = p.git ?? spawnGit;
  const repository = repositoryKey(p.repoDir, git);
  const runs = readRuns(p.root, repository.key, p.warn);
  const verdicts = readVerdicts(p.root, repository.key);
  const series = resolveSeries(p.result.change, p.repoDir, git);
  const seriesRuns = runs.filter((r) => seriesOf(r) === series);
  const fileByPath = new Map(p.input.files.map((f) => [f.filename, f]));
  const inputRenames = new Map(p.input.files.filter((f) => f.previous_filename).map((f) => [f.previous_filename!, f.filename]));

  const head = p.result.change.head.sha;
  const base = p.result.change.base?.sha;
  // A working tree's head is a tree that is never written to the repository: git cannot be asked about it.
  const treeHeads = new Set(seriesRuns.filter((r) => r.result.change.kind === "working-tree").map((r) => r.result.change.head.sha));
  const ephemeral = (sha: string) => p.result.change.kind === "working-tree" || treeHeads.has(sha);

  const ancestry = new Map<string, boolean | undefined>();
  // Exit 0 = ancestor (or the same commit), 1 = not; anything else (an unknown commit, a timeout) is no answer.
  const isAncestor = (a: string, b: string) => {
    const pair = `${a} ${b}`;
    if (!ancestry.has(pair)) {
      const { status } = git(["merge-base", "--is-ancestor", a, b], { cwd: p.repoDir, timeoutMs: 30_000 });
      ancestry.set(pair, status === 0 ? true : status === 1 ? false : undefined);
    }
    return ancestry.get(pair);
  };
  // A branch is amended and rebased, so only a head ahead of this one is out of order there. A run that
  // names no branch may come from any line of history, so it has to be behind this one. With no answer
  // from git, neither is proven.
  const inOrder = (lastHead: string) =>
    series === LEGACY_REPO_SERIES ? isAncestor(lastHead, head) === true : lastHead === head || isAncestor(head, lastHead) === false;

  const renames = new Map<string, Map<string, string>>();
  const resolvePath = (t: TrackedFinding) => {
    let since = renames.get(t.lastHead);
    if (!since) {
      since = (ephemeral(t.lastHead) ? undefined : renamesBetween(p.repoDir, t.lastHead, head, git)) ?? inputRenames;
      renames.set(t.lastHead, since);
    }
    return since.get(t.path) ?? t.path;
  };

  const removalCache = new Map<string, RemovalCache>();
  const settleFinding = (path: string, t: TrackedFinding, reviewed: boolean) => {
    if (ephemeral(t.lastHead) || !inOrder(t.lastHead)) return "unknown";
    // Before the coverage check: a deleted file is in no batch. Deleted since it was last seen, not merely
    // absent: a finding can be about a removed file.
    if (pathExistsInCommit(p.repoDir, head, path, git) === false && pathExistsInCommit(p.repoDir, t.lastHead, t.path, git) === true)
      return removedWithoutMove(p.repoDir, t.lastHead, t.path, head, t.lineText, t.line, git, removalCache) ? "probably-fixed" : "unknown";
    if (!reviewed) return "unknown";

    // Where the cited code is now.
    let now: number[];
    if (t.lineText !== undefined) {
      const lines = readHeadFileLines(p.input.headDir, path);
      if (!lines) return "unknown";
      now = lines.flatMap((l, i) => (stripWhitespace(l) === t.lineText ? [i + 1] : []));
      if (now.length === 0) return "probably-fixed";
    } else if (t.line === 0) {
      const blob = fileByPath.get(path)?.sha;
      if (blob === undefined || t.blobSha === undefined) return "unknown";
      return blob !== t.blobSha ? "probably-fixed" : "not-repeated";
    } else {
      // A short or repeated line has no text to search for: follow its number through the diff.
      const line = diffBlobLine(p.repoDir, t.lastHead, t.path, head, path, t.line, git);
      if (line.kind === "unknown") return "unknown";
      if (line.kind === "edited") return "probably-fixed";
      now = [line.mappedLine];
    }

    // The reviewer only had the chance to repeat it if it read that line: the same range again, or a line of
    // this diff. With several copies of the line, which one is the cited code is unknown, so all of them.
    if (base !== undefined && t.lastBaseSha === base && t.lastHead === head) return "not-repeated";
    const patch = fileByPath.get(path)?.patch;
    return now.every((line) => isLineInPatchHunks(patch, line)) ? "not-repeated" : "unknown";
  };

  const out = reconcile({
    open: replay(seriesRuns, verdicts).findings,
    result: p.result,
    files: p.input.files,
    key: repository.key,
    series,
    resolvePath,
    settleFinding,
    fingerprint: (f) => {
      const line = lineHashOf(p.input.headDir, f.path, f.line);
      return { titleKey: titleKey(f.title), lineHash: line?.hash, lineText: line?.text, blobSha: fileByPath.get(f.path)?.sha };
    },
  });
  // The run the report says it is compared with: never one that is ahead of this head.
  const last = seriesRuns.findLast((r) => ephemeral(r.result.change.head.sha) || inOrder(r.result.change.head.sha));

  const savedAt = now().toISOString();
  writeRun(p.root, {
    format: HISTORY_RUN_FORMAT,
    savedAt,
    engine: { version: p.engineVersion },
    repository,
    result: p.result,
    ...(p.credential !== undefined ? { credential: p.credential } : {}),
    ...(series !== LEGACY_REPO_SERIES ? { series } : {}),
    tracking: out.tracking,
    settled: out.settled,
    unknown: out.unknown,
    unknownIds: out.unknownIds,
    ...(p.usageRunId !== undefined ? { usageRunId: p.usageRunId } : {}),
  });
  // The run is already saved: a pruning failure must not turn it into "not saved" or drop the annotation.
  try {
    prune(p.root, repository.key, p.days, now);
  } catch (error) {
    p.warn(`history: old runs could not be pruned (${error instanceof Error ? error.message : error})`);
  }

  return {
    byIndex: new Map(
      out.tracking.map((t, i) => [
        i,
        { status: t.status, firstHead: t.firstHead, runs: t.runs, id: t.firstId, verdict: verdicts.get(t.firstId)?.verdict },
      ]),
    ),
    settled: out.settled,
    unknown: out.unknown,
    lastRun: last ? { head: last.result.change.head.sha, savedAt: last.savedAt } : undefined,
    hasRepoRuns: runs.length > 0,
  };
}
