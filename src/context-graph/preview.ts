import { DEFAULT_EXCLUDE, filterFiles, splitUnreviewable } from "../engine.ts";
import { localFiles, removeSnapshot, snapshotHead } from "../connectors/local-git.ts";
import { spawnGit, type GitRunner } from "../evidence.ts";
import { runContextGraph } from "./run.ts";

export type PreviewInput = {
  repoDir: string;
  base: string;
  head: string;
  lsp: "auto" | "on" | "off";
  budgetBytes: number;
  git?: GitRunner;
  /** `WACHIMAN_EXP_GRAPH_PLUS`. */
  plus?: boolean;
};

export type Preview = {
  /** The reviewable files the graph was built for, as the review would keep them. */
  files: string[];
  line: string;
  /** Why the outline is empty or cut. */
  reasons: string[];
  block: string;
  /** What `context-graph.json` would hold; absent when the graph was skipped. */
  json?: string;
};

function sha(git: GitRunner, repoDir: string, args: string[], what: string) {
  const r = git(args, { cwd: repoDir, timeoutMs: 30_000 });
  if (r.status !== 0 || r.stdout.trim() === "") throw new Error(`${what} is not a commit in this clone.`);
  return r.stdout.trim();
}

/**
 * The context graph of a local range with no provider and no cost: the files and patches the local review reads
 * (`localFiles` between the merge-base and the head), the review's default exclusions and unreviewable split, a
 * snapshot of the head, and `runContextGraph`, exactly as `reviewChange` calls it.
 */
export async function previewContextGraph(input: PreviewInput): Promise<Preview> {
  const git = input.git ?? spawnGit;
  const baseSha = sha(git, input.repoDir, ["rev-parse", "--verify", "-q", `${input.base}^{commit}`], input.base);
  const headSha = sha(git, input.repoDir, ["rev-parse", "--verify", "-q", `${input.head}^{commit}`], input.head);
  const mergeBase = sha(git, input.repoDir, ["merge-base", baseSha, headSha], `the merge-base of ${input.base} and ${input.head}`);
  const files = localFiles(input.repoDir, mergeBase, headSha, git);
  const { kept: filtered } = filterFiles(files, [...DEFAULT_EXCLUDE], []);
  const snapshot = snapshotHead(input.repoDir, headSha, git);
  try {
    const { reviewable } = splitUnreviewable(filtered, snapshot.dir);
    const built = await runContextGraph({
      repoDir: snapshot.dir,
      head: headSha,
      files: reviewable,
      budgetBytes: input.budgetBytes,
      lsp: input.lsp,
      // A developer's tool on a clone they chose, like `wachiman local`.
      local: true,
      git,
      ...(input.plus ? { plus: true } : {}),
    });
    const names = reviewable.map((f) => f.filename);
    if ("skipped" in built) return { files: names, line: `context graph: skipped: ${built.skipped}`, reasons: [], block: "" };
    return { files: names, line: built.line, reasons: built.reasons, block: built.block, json: built.json };
  } finally {
    removeSnapshot(snapshot.dir);
  }
}
