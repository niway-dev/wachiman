/**
 * Layer 1c of the Jev ranker (spec 2026-12-04, AC7): checks that the engine's states score like the benchmark's
 * cached scores, and that a finding keeps its section across repeat calls. Method and results:
 * docs/research/2026-12-04-jev-ranker-agreement.md.
 *
 *   TYPESAFE_API_KEY=... bun scripts/ranker-agreement.ts --inputs <export.json> --cache <cache.json> [--dry-run]
 *     [--out <result.json>] [--cap-usd 0.5] [--seed 1] [--sample 1500] [--variance-n 50] [--reps 3] [--threshold 5]
 *
 * Maintainer script, not shipped: it spends money on TypeSafe only with `TYPESAFE_API_KEY` set (egress: the
 * TypeSafe row of docs/on-your-machine.md). `--inputs` comes from `scripts/ranker-agreement-export.py`. Answers are
 * kept in `--cache` per state, repeat, model and prompt version, so a rerun never pays twice. One cache file serves
 * one run at a time; there is no locking. The key goes only to the client and is never printed or written.
 * Exit code: 0 done, 1 stopped at the cap or by a failed batch, 2 bad arguments.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Finding } from "../src/engine";
import { type JevScores, type ScoreStep, scoreStates } from "../src/ranker/jev";
import { JEV_PRICES, PROMPT_VERSION, RANKER_MODEL } from "../src/ranker/prompt";
import { averageRanks } from "../src/ranker/rule";
import { buildState } from "../src/ranker/state";

export interface Exported {
  run: string;
  pr: string;
  id: number;
  severity: Finding["severity"];
  path: string;
  line: number;
  title: string;
  body: string;
  code: string | null;
  behaves: number;
  importance: number;
  benchState: string;
}

export function spearman(x: number[], y: number[]): number | undefined {
  if (x.length !== y.length || x.length < 2) return undefined;
  const rx = averageRanks(x);
  const ry = averageRanks(y);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const mx = mean(rx);
  const my = mean(ry);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < rx.length; i++) {
    sxy += (rx[i]! - mx) * (ry[i]! - my);
    sxx += (rx[i]! - mx) ** 2;
    syy += (ry[i]! - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? undefined : sxy / Math.sqrt(sxx * syy);
}

export function seededSample<T>(items: T[], n: number, seed: number): T[] {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, n);
}

export interface RepeatStats {
  findings: number;
  changedSection: number;
  shareChanged: number;
  meanAbsDiff: number;
}

/** `calls[c][f]` is call `c`'s scores for finding `f`; minor is `s < threshold`. */
export function repeatStats(calls: JevScores[][], threshold: number): RepeatStats {
  const n = calls[0]?.length ?? 0;
  let changed = 0;
  let diffSum = 0;
  for (let f = 0; f < n; f++) {
    const s = calls.map((c) => c[f]!.behaves + c[f]!.importance);
    if (new Set(s.map((v) => v < threshold)).size > 1) changed++;
    let pairs = 0;
    let total = 0;
    for (let i = 0; i < s.length; i++)
      for (let j = i + 1; j < s.length; j++) {
        total += Math.abs(s[i]! - s[j]!);
        pairs++;
      }
    diffSum += pairs ? total / pairs : 0;
  }
  return { findings: n, changedSection: changed, shareChanged: n ? changed / n : 0, meanAbsDiff: n ? diffSum / n : 0 };
}

/** The engine's header sentence in the benchmark's wording. */
export const benchmarkHeader = (state: string): string =>
  state.replace(" at the reviewed commit, lines ", " at the pull request head, lines ");

export const spendLeft = (capUsd: number, inputTokens: number): number => capUsd - (inputTokens * JEV_PRICES[RANKER_MODEL]!.input) / 1e6;

export interface Cache {
  inputTokens: number;
  calls: number;
  failedCalls: number;
  scores: Record<string, JevScores>;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

export const cacheKey = (state: string, rep: string): string => `${sha1(state)}#${rep}#${RANKER_MODEL}#${PROMPT_VERSION}`;

export const batchFitsCap = (capUsd: number, inputTokens: number, batchSize: number, tokensPerCall: number): boolean =>
  spendLeft(capUsd, inputTokens) * 1e6 >= batchSize * tokensPerCall * JEV_PRICES[RANKER_MODEL]!.input;

const readerFor = (f: Exported) => (path: string) => (path === f.path && f.code !== null ? f.code : undefined);
const stateOf = (f: Exported) =>
  buildState({ severity: f.severity, path: f.path, line: f.line, title: f.title, body: f.body }, readerFor(f));

export class StopRun extends Error {}
export class CapReached extends StopRun {}
export class BatchFailed extends StopRun {}

export async function scoreWithCache(
  states: string[],
  rep: string,
  cache: Cache,
  opts: { key: string; capUsd: number; save: () => void; batch: number; score?: (batch: string[]) => Promise<ScoreStep> },
): Promise<(JevScores | undefined)[]> {
  const score = opts.score ?? ((b: string[]) => scoreStates(b, { key: opts.key, fetch, stepCapMs: 600_000 }));
  const keyOf = (s: string) => cacheKey(s, rep);
  const todo = [...new Set(states.filter((s) => !cache.scores[keyOf(s)]))];
  const perCall = cache.calls > 0 ? Math.ceil((cache.inputTokens / cache.calls) * 1.3) : 2_400;
  for (let i = 0; i < todo.length; i += opts.batch) {
    const batch = todo.slice(i, i + opts.batch);
    if (!batchFitsCap(opts.capUsd, cache.inputTokens, batch.length, perCall)) throw new CapReached("the next batch could pass the cap");
    const step = await score(batch);
    cache.calls += step.calls;
    cache.failedCalls += step.errors.length;
    cache.inputTokens += step.inputTokens;
    step.scores.forEach((sc, k) => {
      if (sc) cache.scores[keyOf(batch[k]!)] = sc;
    });
    opts.save();
    if (step.scores.every((sc) => !sc) && !step.refused && !step.noKey)
      throw new BatchFailed(
        `every call in a batch of ${batch.length} failed (${step.errors[0] ?? "no error text"}); their input tokens are estimates and stay counted as spend`,
      );
    if (step.refused || step.noKey) throw new Error("the client made no call (no key, or the URL was refused)");
    process.stderr.write(
      `  ${rep}: ${Math.min(i + opts.batch, todo.length)}/${todo.length}, ${step.errors.length} failed, $${((cache.inputTokens * JEV_PRICES[RANKER_MODEL]!.input) / 1e6).toFixed(4)} so far\n`,
    );
  }
  return states.map((s) => cache.scores[keyOf(s)]);
}

const flag = (argv: string[], n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);

export class FlagError extends Error {}

/** A numeric flag, or its default. A missing value, an empty one, text, NaN, a fraction where an integer is needed, or a value under `min` throws. */
export function numberFlag(argv: string[], name: string, fallback: number, opts: { min: number; integer?: boolean }): number {
  const raw = flag(argv, name);
  if (raw === undefined) {
    if (argv.includes(name)) throw new FlagError(`${name} needs a value`);
    return fallback;
  }
  const n = raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < opts.min || (opts.integer && !Number.isInteger(n)))
    throw new FlagError(`${name} must be ${opts.integer ? "an integer" : "a number"} of at least ${opts.min}, got ${JSON.stringify(raw)}`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const inputs = flag(argv, "--inputs");
  const cachePath = flag(argv, "--cache");
  if (!inputs || !cachePath) {
    console.error(
      "usage: TYPESAFE_API_KEY=... bun scripts/ranker-agreement.ts --inputs <export.json> --cache <cache.json> [--dry-run] [--out <file>]",
    );
    return 2;
  }
  const key = process.env.TYPESAFE_API_KEY ?? "";
  let capUsd: number;
  let seed: number;
  let threshold: number;
  let reps: number;
  let sampleN: number;
  let varianceN: number;
  try {
    capUsd = numberFlag(argv, "--cap-usd", 0.5, { min: 0 });
    seed = numberFlag(argv, "--seed", 1, { min: 0, integer: true });
    threshold = numberFlag(argv, "--threshold", 5, { min: 0 });
    reps = numberFlag(argv, "--reps", 3, { min: 2, integer: true });
    sampleN = numberFlag(argv, "--sample", 1500, { min: 1, integer: true });
    varianceN = numberFlag(argv, "--variance-n", 50, { min: 1, integer: true });
  } catch (e) {
    if (!(e instanceof FlagError)) throw e;
    console.error(e.message);
    return 2;
  }
  const all = JSON.parse(readFileSync(inputs, "utf8")) as Exported[];
  const cache: Cache = existsSync(cachePath)
    ? (JSON.parse(readFileSync(cachePath, "utf8")) as Cache)
    : { inputTokens: 0, calls: 0, failedCalls: 0, scores: {} };
  const save = () => {
    const tmp = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache));
    renameSync(tmp, cachePath);
  };
  const o = { key, capUsd, save, batch: 100 };

  if (argv.includes("--dry-run")) {
    const first = all.slice(0, 5);
    const step = await scoreStates(first.map(stateOf), { key, fetch });
    console.log(`dry run: ${step.calls} calls, ${step.unscored} unscored, ${step.inputTokens} input tokens, $${step.usd.toFixed(6)}`);
    first.forEach((f, i) =>
      console.log(`  engine ${JSON.stringify(step.scores[i])} benchmark {behaves:${f.behaves},importance:${f.importance}}`),
    );
    if (step.errors.length) console.log(`  errors: ${step.errors.join("; ")}`);
    cache.inputTokens += step.inputTokens;
    cache.calls += step.calls;
    cache.failedCalls += step.errors.length;
    save();
    return step.unscored === 0 ? 0 : 1;
  }

  const sampled = seededSample(all, sampleN, seed);
  const built = sampled.flatMap((f) => {
    const state = stateOf(f);
    return state === undefined ? [] : [{ f, state }];
  });
  const skipped = sampled.length - built.length;
  if (skipped) console.log(`skipped ${skipped} findings whose file could not be read`);
  const set = built.map((x) => x.f);
  const states = built.map((x) => x.state);
  const stateByFinding = new Map(built.map((x) => [x.f, x.state]));
  const same = states.filter((s, i) => benchmarkHeader(s) === set[i]!.benchState).length;
  console.log(
    `findings: ${all.length} exact-commit, ${set.length} used; states identical to the benchmark's after the header wording: ${same}`,
  );

  let result: Record<string, unknown>;
  let stopped = false;
  try {
    const scored = await scoreWithCache(states, "main", cache, o);
    const pairs = set.flatMap((f, i) => (scored[i] ? [{ f, e: scored[i]! }] : []));
    const sp = (pick: (x: { f: Exported; e: JevScores }, engine: boolean) => number) =>
      spearman(
        pairs.map((x) => pick(x, true)),
        pairs.map((x) => pick(x, false)),
      );
    const rho = {
      s: sp((x, e) => (e ? x.e.behaves + x.e.importance : x.f.behaves + x.f.importance)),
      behaves: sp((x, e) => (e ? x.e.behaves : x.f.behaves)),
      importance: sp((x, e) => (e ? x.e.importance : x.f.importance)),
    };
    const identical = pairs.filter((x) => benchmarkHeader(stateByFinding.get(x.f)!) === x.f.benchState);
    const rhoIdentical = spearman(
      identical.map((x) => x.e.behaves + x.e.importance),
      identical.map((x) => x.f.behaves + x.f.importance),
    );

    const vset = seededSample(set, varianceN, seed + 1);
    const vstates = vset.map((f) => stateByFinding.get(f)!);
    const calls: JevScores[][] = [];
    for (let r = 1; r <= reps; r++) calls.push((await scoreWithCache(vstates, `rep${r}`, cache, o)) as JevScores[]);
    const complete = vset
      .map((_, i) => calls.every((c) => c[i]))
      .map((ok, i) => (ok ? i : -1))
      .filter((i) => i >= 0);
    const variance = repeatStats(
      calls.map((c) => complete.map((i) => c[i]!)),
      threshold,
    );
    const rho08 = pairs.length > 0 && rho.s !== undefined && rho.s >= 0.8;
    const enoughStates = variance.findings >= 50;
    const stable = enoughStates && variance.shareChanged <= 0.1;
    result = {
      exactCommit: all.length,
      used: set.length,
      skipped,
      scored: pairs.length,
      unscored: set.length - pairs.length,
      identicalStates: same,
      rho,
      rhoIdentical: { n: identical.length, s: rhoIdentical },
      variance: { ...variance, threshold, reps, sampled: vset.length },
      gate: { rhoAtLeast08: rho08, atLeast50Variance: enoughStates, atMostOneInTenChange: stable, passed: rho08 && stable },
    };
  } catch (e) {
    if (!(e instanceof StopRun)) throw e;
    result = { stopped: e.message };
    stopped = true;
  }
  result.spend = {
    inputTokens: cache.inputTokens,
    calls: cache.calls,
    failedCalls: cache.failedCalls,
    usd: (cache.inputTokens * JEV_PRICES[RANKER_MODEL]!.input) / 1e6,
    capUsd,
  };
  const out = flag(argv, "--out");
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  return stopped ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
