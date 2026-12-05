/**
 * Replays the Jev ranker over labelled, already-scored findings, to measure the rule and to choose its threshold.
 *
 *   bun scripts/ranker-replay.ts <findings.jsonl> --scope run
 *   bun scripts/ranker-replay.ts <findings.jsonl> --scope pr --threshold 3.5,4,4.5
 *
 * Input: JSONL, one finding per line, no header:
 *   {"run": string, "pr": string, "id": string|number, "severity": "blocker"|"fix"|"consider"|"info",
 *    "confidence": "high"|"medium"|"low"|null, "behaves": number, "importance": number,
 *    "label": "golden"|"fp"|"neither", "hc": boolean, "preExisting"?: boolean, "topic"?: string}
 * `run` is one review run (the unit the benchmark ranks over); `pr` is the pull request inside it.
 * `hc` marks a golden of High or Critical severity. `behaves` and `importance` are Jev's scores (0 to 4).
 * `label`: golden = matched a known bug, fp = judged a false positive, neither = left out of every figure
 * that needs a verdict (AUC, precision).
 *
 * `--scope run` ranks all findings of each run with the benchmark's definitions (baseline = severity then
 * confidence; R1 = rank(behaves) + rank(baseline); R2 = rank(behaves + importance) + rank(baseline)) and prints
 * the AUC of golden against fp per run and pooled (mean over runs).
 *
 * `--scope pr` applies the engine's rule (`src/ranker/rule.ts`, not a copy) to the eligible
 * Consider findings of each pull request, for each threshold, and prints what moved to "Probably minor".
 */
import { readFileSync } from "node:fs";
import { isRankerEligible } from "../src/ranker/eligible";
import { averageRanks, rankFindings } from "../src/ranker/rule";
import type { Confidence, Severity, Topic } from "../src/engine";

export interface ReplayRow {
  run: string;
  pr: string;
  id: string | number;
  severity: Severity;
  confidence: Confidence | null;
  behaves: number;
  importance: number;
  label: "golden" | "fp" | "neither";
  hc: boolean;
  preExisting?: boolean;
  topic?: string;
}

const SEVERITY_VALUE: Record<string, number> = { blocker: 3, fix: 2, consider: 1, info: 0 };
const CONFIDENCE_VALUE: Record<string, number> = { high: 2, medium: 1, low: 0 };

export function parseJsonl(text: string): ReplayRow[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      let r: ReplayRow;
      try {
        r = JSON.parse(l) as ReplayRow;
      } catch {
        throw new Error(`line ${i + 1}: not JSON`);
      }
      if (typeof r !== "object" || r === null) throw new Error(`line ${i + 1}: not an object`);
      if (!["golden", "fp", "neither"].includes(r.label)) throw new Error(`line ${i + 1}: bad label`);
      if (!Object.hasOwn(SEVERITY_VALUE, r.severity)) throw new Error(`line ${i + 1}: bad severity`);
      for (const f of ["run", "pr"] as const) {
        const v: unknown = r[f];
        if (typeof v !== "string" || v === "") throw new Error(`line ${i + 1}: bad ${f}`);
      }
      if (typeof r.hc !== "boolean") throw new Error(`line ${i + 1}: bad hc`);
      if (r.preExisting != null && typeof r.preExisting !== "boolean") throw new Error(`line ${i + 1}: bad preExisting`);
      if (r.topic != null && (typeof r.topic !== "string" || r.topic !== r.topic.toLowerCase()))
        throw new Error(`line ${i + 1}: bad topic (a lowercase string)`);
      for (const f of ["behaves", "importance"] as const) {
        const v: unknown = r[f];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 4) throw new Error(`line ${i + 1}: bad ${f}`);
      }
      if (r.confidence !== null && !["high", "medium", "low"].includes(r.confidence as string))
        throw new Error(`line ${i + 1}: bad confidence`);
      return r;
    });
}

/** Mann-Whitney AUC of positives against negatives, with ties counted half. Undefined without both sides. */
export function auc(pos: number[], neg: number[]): number | undefined {
  if (!pos.length || !neg.length) return undefined;
  const ranks = averageRanks([...pos, ...neg]);
  const sumPos = ranks.slice(0, pos.length).reduce((a, b) => a + b, 0);
  return (sumPos - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
}

const baselineValue = (r: ReplayRow) => SEVERITY_VALUE[r.severity]! * 4 + (r.confidence ? CONFIDENCE_VALUE[r.confidence]! : -1);

export const SCORERS = ["baseline", "r1", "r2"] as const;
export type Scorer = (typeof SCORERS)[number];

/** Each scorer's value per row (higher = more likely a real bug), ranked over all the rows given. */
export function runScores(rows: ReplayRow[]): Record<Scorer, number[]> {
  const base = averageRanks(rows.map(baselineValue));
  const b = averageRanks(rows.map((r) => r.behaves));
  const bi = averageRanks(rows.map((r) => r.behaves + r.importance));
  return { baseline: base, r1: b.map((x, i) => x + base[i]!), r2: bi.map((x, i) => x + base[i]!) };
}

export interface RunAuc {
  run: string;
  all: Record<Scorer, number | undefined>;
  hc: Record<Scorer, number | undefined>;
}

export function runScope(rows: ReplayRow[]): { runs: RunAuc[]; pooled: RunAuc } {
  const byRun = new Map<string, ReplayRow[]>();
  for (const r of rows) byRun.set(r.run, [...(byRun.get(r.run) ?? []), r]);
  const runs: RunAuc[] = [...byRun].map(([run, items]) => {
    const s = runScores(items);
    const one = (hcOnly: boolean) =>
      Object.fromEntries(
        SCORERS.map((k) => [
          k,
          auc(
            items.flatMap((r, i) => (r.label === "golden" && (!hcOnly || r.hc) ? [s[k][i]!] : [])),
            items.flatMap((r, i) => (r.label === "fp" ? [s[k][i]!] : [])),
          ),
        ]),
      ) as Record<Scorer, number | undefined>;
    return { run, all: one(false), hc: one(true) };
  });
  const mean = (pick: (r: RunAuc) => Record<Scorer, number | undefined>) =>
    Object.fromEntries(
      SCORERS.map((k) => {
        const v = runs.map((r) => pick(r)[k]).filter((x): x is number => x !== undefined);
        return [k, v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined];
      }),
    ) as Record<Scorer, number | undefined>;
  return { runs, pooled: { run: "pooled", all: mean((r) => r.all), hc: mean((r) => r.hc) } };
}

export interface ThresholdStats {
  threshold: number;
  findings: number;
  /** Findings the rule may move: eligible Consider findings. */
  eligible: number;
  moved: number;
  goldens: number;
  movedGoldens: number;
  hcGoldens: number;
  movedHcGoldens: number;
  /** Goldens over goldens plus fp among all findings that were not moved. */
  precisionVisible: number | undefined;
  /** Moved goldens over all goldens. */
  shareGoldensMoved: number | undefined;
}

const isEligible = (r: ReplayRow) =>
  isRankerEligible({
    severity: r.severity,
    topic: (r.topic ?? "bug") as Topic,
    ...(r.preExisting ? { origin: "pre-existing" as const } : {}),
  });

/** Which rows the rule moves to "Probably minor" at a threshold: the rule runs per pull request, over its eligible Consider findings. */
export function movedRows(rows: ReplayRow[], threshold: number): Set<ReplayRow> {
  const moved = new Set<ReplayRow>();
  const byPr = new Map<string, ReplayRow[]>();
  for (const r of rows) {
    if (!isEligible(r)) continue;
    const key = JSON.stringify([r.run, r.pr]);
    byPr.set(key, [...(byPr.get(key) ?? []), r]);
  }
  for (const items of byPr.values()) {
    const ranked = rankFindings(
      items.map((r) => ({ ...(r.confidence ? { confidence: r.confidence } : {}), behaves: r.behaves, importance: r.importance })),
      { threshold },
    );
    for (const x of ranked) if (x.section === "minor") moved.add(items[x.index]!);
  }
  return moved;
}

export function prStats(rows: ReplayRow[], threshold: number): ThresholdStats {
  const moved = movedRows(rows, threshold);
  const kept = rows.filter((r) => !moved.has(r));
  const g = (rs: Iterable<ReplayRow>, hc = false) => [...rs].filter((r) => r.label === "golden" && (!hc || r.hc)).length;
  const keptG = g(kept);
  const keptFp = kept.filter((r) => r.label === "fp").length;
  const goldens = g(rows);
  return {
    threshold,
    findings: rows.length,
    eligible: rows.filter(isEligible).length,
    moved: moved.size,
    goldens,
    movedGoldens: g(moved),
    hcGoldens: g(rows, true),
    movedHcGoldens: g(moved, true),
    precisionVisible: keptG + keptFp ? keptG / (keptG + keptFp) : undefined,
    shareGoldensMoved: goldens ? g(moved) / goldens : undefined,
  };
}

const f3 = (x: number | undefined) => (x === undefined ? "n/a" : x.toFixed(3));
const pct = (x: number | undefined) => (x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);

export function formatRunScope(res: ReturnType<typeof runScope>): string {
  const line = (r: RunAuc) =>
    `${r.run.padEnd(24)} all: baseline ${f3(r.all.baseline)} r1 ${f3(r.all.r1)} r2 ${f3(r.all.r2)} | hc: baseline ${f3(r.hc.baseline)} r1 ${f3(r.hc.r1)} r2 ${f3(r.hc.r2)}`;
  return [...res.runs.map(line), line(res.pooled)].join("\n");
}

export function formatPrScope(rows: ReplayRow[], thresholds: number[]): string {
  const runs = [...new Set(rows.map((r) => r.run))];
  const one = (label: string, s: ThresholdStats) =>
    `${label.padEnd(24)} T=${s.threshold}: moved ${s.moved}/${s.findings} findings (${pct(s.findings ? s.moved / s.findings : undefined)}), ${s.moved}/${s.eligible} eligible Consider (${pct(s.eligible ? s.moved / s.eligible : undefined)}), goldens moved ${s.movedGoldens}/${s.goldens} (${pct(s.shareGoldensMoved)}), hc goldens moved ${s.movedHcGoldens}/${s.hcGoldens}, precision visible ${pct(s.precisionVisible)}`;
  const out: string[] = [];
  for (const t of thresholds) {
    out.push(one("pooled", prStats(rows, t)));
    for (const run of runs)
      out.push(
        one(
          run,
          prStats(
            rows.filter((r) => r.run === run),
            t,
          ),
        ),
      );
  }
  return out.join("\n");
}

function main(argv: string[]): number {
  const file = argv.find(
    (a) => !a.startsWith("--") && argv[argv.indexOf(a) - 1] !== "--scope" && argv[argv.indexOf(a) - 1] !== "--threshold",
  );
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const scope = flag("--scope");
  if (!file || (scope !== "run" && scope !== "pr")) {
    console.error(
      "usage: bun scripts/ranker-replay.ts <findings.jsonl> --scope run | --scope pr --threshold T[,T...]   (--consider-only is accepted and ignored)",
    );
    return 2;
  }
  let rows: ReplayRow[];
  try {
    rows = parseJsonl(readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`${file}: ${(err as Error).message}`);
    return 2;
  }
  if (scope === "run") {
    console.log(formatRunScope(runScope(rows)));
    return 0;
  }
  const raw = flag("--threshold");
  const parts = (raw ?? "").split(",");
  const thresholds = parts.map(Number);
  if (!raw || parts.some((p) => p.trim() === "") || thresholds.some((t) => !Number.isFinite(t))) {
    console.error("--scope pr needs --threshold T[,T...]");
    return 2;
  }
  console.log(formatPrScope(rows, thresholds));
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
