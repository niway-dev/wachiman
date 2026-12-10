/**
 * `wachiman memory seed --write-remote <file>` (spec https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md decision 10,
 * docs/features/repository-memory.md): the writing half of the remote seed. The drafting job hands over a drafts file, which is model output
 * that passed through an artifact, so nothing in it is trusted: every draft is rebuilt from its text and evidence
 * items, checked again by the same hygiene code as the local seed, and each evidence claim is read again from git
 * and GitHub. What survives is written through `proposeCandidate`, one commit per entry on `wachiman/memory` and one
 * draft pull request. This step makes no model call and takes no provider.
 */
import { readFileSync } from "node:fs";
import type { GhFn } from "../engine";
import type { GitRunner } from "../evidence";
import { evidenceLine, type Candidate } from "./candidates";
import { proposeCandidate, type ProposeDeps } from "./propose";
import { PULL_REQUEST_SETTING } from "./remember";
import { pullFactsOf, readKeptThreads, resolveSeedCommit, type SeedThread } from "./seed-collect";
import { readSeedEntries, SEED_FORMAT, validateSeedDrafts } from "./seed";

export interface WriteRemoteInput {
  /** The drafts file the drafting job uploaded. */
  file: string;
  repoDir: string;
  /** `owner/name`, for the `gh` reads. */
  repo: string;
  /** Wachiman's home: read only for personal memory, which a job has none of. */
  home: string;
  minEvidence: number;
  /** `YYYY-MM-DD`, the date written on the entries. */
  date: string;
  /** The configured operator login: an operator-instruction claim holds only for a thread this login wrote in. */
  operator: string | undefined;
}

export interface WriteRemoteSeams {
  git: GitRunner;
  gh: GhFn;
  propose?: ProposeDeps;
}

interface Io {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const GIT_MS = 60_000;

/** A drafts-file entry as the model's own output shape, so `validateSeedDrafts` rebuilds the candidate (its id, its evidence lines) itself. */
function rawDraft(d: unknown): unknown {
  if (!isRecord(d)) return d;
  const evidence = Array.isArray(d.evidence)
    ? d.evidence.map((e) =>
        isRecord(e)
          ? {
              kind: e.seed,
              ...(e.file !== undefined ? { path: e.file } : { pr: e.pr }),
            }
          : e,
      )
    : d.evidence;
  return {
    kind: d.kind,
    scope: d.scope,
    rule: d.rule,
    why: d.why,
    title: d.title,
    holdsWhile: d.holdsWhile,
    evidence,
  };
}

const citedPulls = (drafts: readonly unknown[]): number[] => {
  const out = new Set<number>();
  for (const d of drafts)
    if (isRecord(d) && Array.isArray(d.evidence))
      for (const e of d.evidence) if (isRecord(e) && typeof e.pr === "number" && Number.isSafeInteger(e.pr) && e.pr > 0) out.add(e.pr);
  return [...out];
};

function bodyOf(drafts: readonly Candidate[]): string {
  return [
    `These entries are seed drafts awaiting review: \`wachiman memory seed\` drafted them from the repository's files and the review threads of merged pull requests, and no person has read them yet. Each entry was checked again in code before it was written (length, no pull request or date in the text, evidence that resolves, no duplicate of a loaded entry).`,
    "",
    "Nothing here is active until a person merges this pull request: reviews read `.wachiman/memory/` from the base commit. Each entry is its own commit, so drop or edit any before merging.",
    "",
    "Entries:",
    ...drafts.flatMap((d) => [
      `- \`${d.id}\` ${d.title} (${d.kind}, scope \`${d.scope}\`)`,
      ...d.evidence.map((e) => `  - ${evidenceLine(e)}`),
    ]),
  ].join("\n");
}

/** Exit code: 0 when every valid draft was written or none was valid, 1 when the file is not a drafts file or a write was refused. */
export function writeRemote(input: WriteRemoteInput, seams: WriteRemoteSeams, io: Io): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(input.file, "utf8"));
  } catch (error) {
    io.stderr(
      `memory seed: ${input.file} could not be read as JSON (${error instanceof Error ? error.message : String(error)}); nothing was written.`,
    );
    return 1;
  }
  if (!isRecord(parsed) || parsed.format !== SEED_FORMAT) {
    io.stderr(`memory seed: ${input.file} is not a ${SEED_FORMAT} file; nothing was written.`);
    return 1;
  }
  const list = Array.isArray(parsed.drafts) ? parsed.drafts : [];
  if (list.length === 0) {
    io.stdout("memory seed: no valid draft (the drafts file is empty), so no branch and no pull request was written.\n");
    return 0;
  }
  const sha = isRecord(parsed.base) ? parsed.base.sha : undefined;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    io.stderr(`memory seed: ${input.file} does not name its base commit; nothing was written.`);
    return 1;
  }
  const base = resolveSeedCommit(input.repoDir, sha, seams.git);

  const tree = seams.git(["ls-tree", "-r", "-z", "--name-only", base.sha], {
    cwd: input.repoDir,
    timeoutMs: GIT_MS,
    maxBytes: 256 * 1024 * 1024,
  });
  if (tree.status !== 0) {
    io.stderr(`memory seed: git ls-tree ${base.sha.slice(0, 7)} failed; nothing was written.`);
    return 1;
  }
  const basePaths = new Set(tree.stdout.split("\0").filter(Boolean));

  const windowPulls = new Set<number>();
  const threads: SeedThread[] = [];
  const notes: string[] = [];
  const before = Date.parse(base.date);
  for (const pr of citedPulls(list)) {
    try {
      const view = JSON.parse(seams.gh(["pr", "view", String(pr), "--repo", input.repo, "--json", "number,mergedAt"])) as unknown;
      const mergedAt = isRecord(view) && typeof view.mergedAt === "string" ? Date.parse(view.mergedAt) : Number.NaN;
      if (!(mergedAt < before)) continue;
    } catch (error) {
      io.stderr(
        `memory seed: pull request ${pr} could not be read (${error instanceof Error ? error.message : String(error)}); evidence citing it is dropped.`,
      );
      continue;
    }
    windowPulls.add(pr);
    threads.push(...readKeptThreads(seams.gh, input.repo, pr, notes).threads);
  }
  for (const n of notes) io.stderr(`memory seed: ${n}`);

  const loaded = readSeedEntries(input.repoDir, base.sha, input.home, io.stderr);
  const result = validateSeedDrafts(list.map(rawDraft), {
    basePaths,
    windowPulls,
    pullFacts: pullFactsOf(threads, input.operator),
    loaded,
    minEvidence: input.minEvidence,
    date: input.date,
  });
  const out: string[] = [];
  if (result.rejected.length > 0) {
    out.push(`memory seed: dropped ${result.rejected.length} draft${result.rejected.length === 1 ? "" : "s"} that failed the check again:`);
    for (const x of result.rejected) out.push(`- ${x.title}`, ...x.reasons.map((reason) => `    ${reason}`));
  }
  if (result.overCap > 0)
    out.push(`memory seed: ${result.overCap} valid draft${result.overCap === 1 ? " was" : "s were"} left out by the cap.`);
  if (result.drafts.length === 0) {
    io.stdout(`${[...out, "memory seed: no valid draft, so no branch and no pull request was written."].join("\n")}\n`);
    return 0;
  }
  if (out.length > 0) io.stdout(`${out.join("\n")}\n`);

  const deps: ProposeDeps = { ...seams.propose, body: bodyOf(result.drafts) };
  let pullRequestFailed = false;
  for (const draft of result.drafts) {
    const r = proposeCandidate(draft, input.repoDir, io, deps);
    if (!r.recorded) {
      io.stderr(`memory seed: entry ${draft.id} was not written; stopping.`);
      return 1;
    }
    if (r.pullRequestFailed) pullRequestFailed = true;
  }
  if (pullRequestFailed) {
    io.stderr(
      `memory seed: the entries are on the branch wachiman/memory, but the draft pull request could not be opened. A workflow token can open one only when the repository setting "${PULL_REQUEST_SETTING}" is on (Settings, Actions, General). Turn it on, or open the pull request from that branch by hand.`,
    );
    return 1;
  }
  return 0;
}
