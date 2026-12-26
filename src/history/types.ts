/**
 * The shapes of the history files. The run file is internal and versioned
 * (`wachiman.history-run/1`); the `ReviewResult` it embeds is the public format, unchanged.
 *
 * A distributed-repo run's `siblings` (member, SHA, paths, status) and `privateContext` are optional
 * fields of that embedded result, so they are stored with it and the run format stays `/1`: a run
 * saved before them has neither and loads as it always did. `wachiman ask` reads them back to
 * re-create the same snapshots (spec "`ask` and history").
 */
import type { ReviewResult } from "../engine";

export const HISTORY_RUN_FORMAT = "wachiman.history-run/1";

/** What a run decided about each of its own findings. */
export interface Tracking {
  id: string;
  status: "new" | "open";
  firstId: string;
  /** The full sha of the first sighting. */
  firstHead: string;
  /** Sightings so far, this one included. */
  runs: number;
  reopened: number;
  titleKey: string;
  lineHash?: string;
  /** The cited line without whitespace; a hash cannot be searched for, the text can. */
  lineText?: string;
  blobSha?: string;
  matchedBy?: "line" | "title";
}

/** An earlier finding this run decided about. */
export interface Settled {
  firstId: string;
  status: "probably-fixed" | "not-repeated";
  path: string;
  line: number;
  title: string;
  lastHead: string;
}

export interface HistoryRepository {
  key: string;
  name: string;
  keyedBy: "remote" | "path";
  /** Credentials stripped; absent when keyed by path or when the URL did not parse. */
  remote?: string;
  path: string;
}

export interface HistoryRun {
  format: typeof HISTORY_RUN_FORMAT;
  savedAt: string;
  engine: { version: string };
  repository: HistoryRepository;
  result: ReviewResult;
  /**
   * Which earlier runs this one is compared with (docs/features/finding-tracking.md). Optional, so the run format
   * stays `/1`: a run saved before it has none, and `seriesOf` derives it from `result.change`.
   */
  series?: string;
  /** The provider credential of this run when recorded; absent in old runs (readers default to subscription). */
  credential?: string;
  /** One per `result.findings[i]`, same order. */
  tracking: Tracking[];
  settled: Settled[];
  /** How many open findings sit in files this run did not review. */
  unknown: number;
  /** The first ids of those findings, so a replay can say which ones are unsettled. */
  unknownIds: string[];
  /**
   * The id of this run's row in the usage log, when the run was recorded there. Optional, so the run
   * format stays `/1`: a file saved before it, or by a run that could not open the log, has none.
   * `wachiman usage import` uses it to skip a run the log already holds (docs/features/usage-log.md).
   */
  usageRunId?: string;
}

/**
 * `intentional` (the code is meant to be that way) and `not-important` (right, but not worth
 * acting on) were added for the memory report (layer 7). A verdicts file written before them has
 * only the first three words and reads as before.
 */
export type VerdictWord = "correct" | "partial" | "wrong" | "intentional" | "not-important";
export const VERDICT_WORDS: readonly VerdictWord[] = ["correct", "partial", "wrong", "intentional", "not-important"];

export interface VerdictLine {
  at: string;
  firstId: string;
  verdict: VerdictWord;
  reason?: string;
}
