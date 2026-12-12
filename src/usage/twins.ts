/** When two usage log rows are the same run: a run recorded live and the same run's imported copy (docs/features/usage-log.md, "Decisions"). Pure; the admin commands feed it rows. */
import type { Database } from "bun:sqlite";

/** How far apart two starts of one run may be: the gap seen was under 0.1 s (issue #372). */
export const TWIN_WINDOW_MS = 2000;
/** Two costs of one run agree to this many dollars; both come from the same estimate. */
export const TWIN_COST_EPSILON = 1e-6;

/** What identifies a run for twin matching. */
export interface TwinKey {
  repoKey: string;
  headSha: string | null;
  findings: number | null;
  costUsd: number;
  startedAt: string;
}

export interface TwinRow extends TwinKey {
  id: string;
}

/** The distance in ms when `a` and `b` can be the same run, otherwise undefined. A run with no head or no finding count never matches: there is nothing to compare. */
export function twinDistance(a: TwinKey, b: TwinKey): number | undefined {
  if (a.headSha === null || a.headSha !== b.headSha || a.repoKey !== b.repoKey) return undefined;
  if (a.findings === null || a.findings !== b.findings) return undefined;
  if (!(Math.abs(a.costUsd - b.costUsd) <= TWIN_COST_EPSILON)) return undefined;
  const gap = Math.abs(Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return Number.isFinite(gap) && gap <= TWIN_WINDOW_MS ? gap : undefined;
}

/**
 * Pairs each candidate with at most one live row, and each live row with at most one candidate, closest starts first.
 * Two identical runs on one head therefore stay two rows when both are live, and a single live row twins a single candidate.
 * Returns candidate index to live index.
 */
export function pairTwins(candidates: readonly TwinKey[], live: readonly TwinKey[]): Map<number, number> {
  const edges: { candidate: number; live: number; gap: number }[] = [];
  candidates.forEach((c, candidate) => {
    live.forEach((l, index) => {
      const gap = twinDistance(c, l);
      if (gap !== undefined) edges.push({ candidate, live: index, gap });
    });
  });
  edges.sort((a, b) => a.gap - b.gap || a.candidate - b.candidate || a.live - b.live);
  const paired = new Map<number, number>();
  const taken = new Set<number>();
  for (const edge of edges) {
    if (paired.has(edge.candidate) || taken.has(edge.live)) continue;
    paired.set(edge.candidate, edge.live);
    taken.add(edge.live);
  }
  return paired;
}

interface Stored {
  id: string;
  repo_key: string;
  head_sha: string | null;
  findings: number | null;
  cost_usd: number;
  started_at: string;
}

/** Complete runs of `local` and `loop`, the only commands that write a run file; `imported` picks the live rows (0) or the imported ones (1). A row with a call of unknown cost is left out: its cost is partial, so it cannot prove a duplicate. */
export function storedRuns(db: Database, imported: 0 | 1): TwinRow[] {
  const rows = db
    .query(
      `select runs.id as id, projects.repo_key as repo_key, runs.head_sha as head_sha, runs.findings as findings,
              runs.cost_usd as cost_usd, runs.started_at as started_at
       from runs join projects on projects.id = runs.project_id
       where runs.imported = ? and runs.state = 'complete' and runs.command in ('local', 'loop')
         and runs.unknown_cost_calls = 0
       order by runs.started_at, runs.id`,
    )
    .all(imported) as Stored[];
  return rows.map((r) => ({
    id: r.id,
    repoKey: r.repo_key,
    headSha: r.head_sha,
    findings: r.findings,
    costUsd: r.cost_usd,
    startedAt: r.started_at,
  }));
}
