/**
 * `wachiman loop`: one review round per call (docs/features/review-loop.md). A round is a local review with history on,
 * a comparison with the rounds before it, and an outcome the caller can branch on. The agent fixes
 * between calls; this command never edits code.
 *
 * Exit codes: 0 converged, 10 findings still open, 11 stopped without converging (`round cap`,
 * `review failed`), 2 usage error, 130 interrupted.
 *
 * The review is `runLocal` itself, asked for result `/2` with history on, so the account rules, the
 * prompt and the history are exactly those of `wachiman local`. Round 1 reviews the whole range from
 * `--base`; a later round reviews the commits since the previous round's head, as an ordinary range.
 * A round with no new commit makes no model call: it re-reads the verdicts and reports again.
 */
import { UsageError } from "../config";
import { neutralise, SEVERITY, TOPIC, type ReviewResult } from "../engine";
import { spawnGit } from "../evidence";
import { readReviewResultFormat } from "../formats";
import { wachimanHome } from "../accounts/config";
import { diffBlobLine, pathExistsInCommit, removedWithoutMove, renamesBetween, type RemovalCache } from "../history/diff-lines";
import { MIN_LINE_CHARS, stripWhitespace, titleKey } from "../history/fingerprint";
import { replay, type ReplayedFinding } from "../history/match";
import { historyRoot, readRuns, readVerdicts, repositoryKey } from "../history/store";
import { LOCAL_FLAGS, parseFlags, runLocal, type LocalArgs, type LocalDeps } from "../local";
import { candidatesForRound } from "../memory/candidates";
import { loadMemorySettings } from "../memory/settings";
import { location, privateLineFor, privateNote, sha7 } from "../sinks/common";
import { LOOP_STATE_FORMAT, readLoop, writeLoop, type LedgerEntry, type LoopState } from "./state";
import {
  evaluate,
  isRefutedBy,
  roundCapReached,
  type Decision,
  type LoopFinding,
  type LoopStatus,
  type OpenFinding,
  type Released,
} from "./stop-rule";

export const LOOP_RESULT_FORMAT = "wachiman.loop-round/1";
export const DEFAULT_MAX_ROUNDS = 3;

export const loopUsage = `wachiman loop [--base <ref>] [--max-rounds <n>] [--max-depth <n>] [--repo-dir <dir>]
               [--format terminal|json] [--profile <name>] [--verify | --no-verify]
               [--distributed-repo | --no-distributed-repo] [--sibling <dir>]…`;

export interface LoopArgs {
  /** Starts a loop (round 1 reviews the whole range from here). Absent: continue the open loop. */
  base?: string;
  maxRounds: number;
  format: "terminal" | "json";
  profile?: string;
  verify: boolean | undefined;
  maxDepth?: number;
  /** `--distributed-repo` (true) or `--no-distributed-repo` (false); unset leaves it to the per-user default, as in `local`. */
  distributedRepo?: boolean;
  siblings?: string[];
}

/** The flags `loop` takes, a subset of `local`'s plus `--max-rounds`. */
const LOOP_LOCAL_FLAGS = LOCAL_FLAGS.filter((f) =>
  [
    "--base",
    "--format",
    "--profile",
    "--verify",
    "--no-verify",
    "--max-depth",
    "--distributed-repo",
    "--no-distributed-repo",
    "--sibling",
  ].includes(f),
);

/** The arguments after `loop` (`--repo-dir` is already taken out). Both `--x v` and `--x=v`. */
export function parseLoopArgs(argv: string[]): LoopArgs {
  let maxRounds = DEFAULT_MAX_ROUNDS;
  let seenMax = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--max-rounds" || arg.startsWith("--max-rounds=")) {
      if (seenMax) throw new UsageError("--max-rounds was given twice.");
      seenMax = true;
      const v = arg === "--max-rounds" ? argv[++i] : arg.slice("--max-rounds=".length);
      if (v === undefined || v === "" || v.startsWith("--")) throw new UsageError("--max-rounds needs a value.");
      if (!/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v)))
        throw new UsageError(`--max-rounds must be a positive integer, got "${v}".`);
      maxRounds = Number(v);
    } else rest.push(arg);
  }
  const local = parseFlags(rest, "loop", LOOP_LOCAL_FLAGS);
  if (local.paths.length > 0)
    throw new UsageError(`loop takes no path or argument ("${local.paths[0]}"): it reviews the committed branch.`);
  if (local.format === "markdown") throw new UsageError("--format must be terminal or json for loop.");
  return {
    ...(local.base !== undefined ? { base: local.base } : {}),
    maxRounds,
    format: local.format as "terminal" | "json",
    ...(local.profile !== undefined ? { profile: local.profile } : {}),
    verify: local.verify,
    ...(local.maxDepth !== undefined ? { maxDepth: local.maxDepth } : {}),
    ...(local.distributedRepo !== undefined ? { distributedRepo: local.distributedRepo } : {}),
    ...(local.siblings ? { siblings: local.siblings } : {}),
  };
}

export interface LoopDeps extends LocalDeps {
  /** The review of one round; `runLocal` unless a test says otherwise. */
  review?: typeof runLocal;
}

type Why = "round cap" | "review failed";

/** What one call reports, in terminal and JSON form. */
export interface RoundReport {
  branch: string;
  round: number;
  maxRounds: number;
  /** What the round reviewed. */
  range: { kind: "whole"; base: string } | { kind: "since-previous-round"; from: string } | { kind: "none"; head: string };
  head: string;
  open: OpenFinding[];
  released: Released[];
  notes: LoopFinding[];
  outcome: { status: "converged" | "open" | "stopped"; reason?: Why; message: string };
  exitCode: 0 | 10 | 11;
  /** Proposable memory candidates that cite a finding of this loop or whose scope matches its files. Absent when there are none. */
  memoryCandidates?: { id: string; title: string }[];
  /** The private-context line: the round's review read a non-public sibling, or the retained findings came from one that did. */
  privateContext?: string;
}

const GIT_TIMEOUT_MS = 30_000;
const git = (repoDir: string, args: string[]) => spawnGit(args, { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS });

function currentBranch(repoDir: string): string {
  const out = git(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (out.status !== 0 || out.stdout.trim() === "")
    throw new UsageError("HEAD is detached; the loop is kept per branch, so check out a branch.");
  return out.stdout.trim();
}

function headOf(repoDir: string): string {
  const out = git(repoDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (out.status !== 0) throw new UsageError("HEAD has no commit yet; commit the change first.");
  return out.stdout.trim();
}

/**
 * The status of a finding the round did not report, in a file it read, by the evidence the history
 * settles with: a unique cited line is gone or still there; a short or repeated one is followed
 * through the diff from where it was last reported; a `line: 0` finding, or a state with no sighting,
 * compares the file's blob. Undefined keeps the status it had: nothing to compare, git failed, or which
 * copy of a repeated line was removed is ambiguous.
 */
function unreportedStatus(
  repoDir: string,
  head: string,
  e: LedgerEntry,
  fp: Pick<ReplayedFinding, "lineText" | "blobSha"> | undefined,
): "probably-fixed" | "not-repeated" | undefined {
  if (fp?.lineText !== undefined) {
    const shown = git(repoDir, ["show", `${head}:${e.path}`]);
    if (shown.status !== 0) return undefined;
    return shown.stdout.split("\n").some((l) => stripWhitespace(l) === fp.lineText) ? "not-repeated" : "probably-fixed";
  }
  if (e.line >= 1 && e.seenAt) {
    const line = diffBlobLine(repoDir, e.seenAt.head, e.seenAt.path, head, e.path, e.line);
    if (line.kind === "unknown") return undefined;
    return line.kind === "edited" ? "probably-fixed" : "not-repeated";
  }
  if (fp?.blobSha === undefined) return undefined;
  const blob = git(repoDir, ["rev-parse", `${head}:${e.path}`]);
  if (blob.status !== 0) return undefined;
  return blob.stdout.trim() === fp.blobSha ? "not-repeated" : "probably-fixed";
}

/**
 * What `unreportedStatus` compares against later: the cited line without whitespace, or the file's blob
 * when the line is too short, repeated or missing, as the history fingerprints a finding.
 */
function fingerprintAt(repoDir: string, head: string, path: string, line: number): { lineText?: string; blobSha?: string } {
  const shown = git(repoDir, ["show", `${head}:${path}`]);
  if (shown.status === 0 && Number.isInteger(line) && line >= 1) {
    const lines = shown.stdout.split("\n");
    const text = line <= lines.length ? stripWhitespace(lines[line - 1]) : "";
    if (text.length >= MIN_LINE_CHARS && lines.filter((l) => stripWhitespace(l) === text).length === 1) return { lineText: text };
  }
  const blob = git(repoDir, ["rev-parse", `${head}:${path}`]);
  return blob.status === 0 ? { blobSha: blob.stdout.trim() } : {};
}

/** A complete `/2` result whose findings all carry their history id. */
type IdentifiedResult = ReviewResult & { findings: { id: string }[] };
type Attempt = { ok: true; result: IdentifiedResult } | { ok: false; why: string } | { interrupted: true };

/** One review call: succeeds only with a complete `/2` result in which every finding has a history id. */
async function attempt(
  args: LocalArgs,
  repoDir: string,
  env: Record<string, string | undefined>,
  io: LoopIo,
  deps: LoopDeps,
  round: number,
): Promise<Attempt> {
  let out = "";
  let code: number;
  try {
    code = await (deps.review ?? runLocal)(
      args,
      repoDir,
      env,
      { stdout: (t) => (out += t), stderr: io.stderr, engineVersion: io.engineVersion },
      deps,
      { command: "loop", round },
    );
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return { ok: false, why: error instanceof Error ? error.message : String(error) };
  }
  if (code === 130) return { interrupted: true };
  if (code !== 0) return { ok: false, why: `the review exited ${code}` };
  let parsed: ReviewResult;
  try {
    parsed = JSON.parse(out);
    readReviewResultFormat(parsed);
  } catch {
    return { ok: false, why: "the review did not return a result" };
  }
  if (parsed.execution.stop !== "complete") return { ok: false, why: `the review stopped early (${parsed.execution.stop})` };
  if (parsed.coverage.partial) return { ok: false, why: "the review left files unread" };
  if (parsed.findings.some((f: { id?: string }) => typeof f.id !== "string"))
    return { ok: false, why: "the review's history entry was not saved, so its findings have no id" };
  return { ok: true, result: parsed as IdentifiedResult };
}

interface LoopIo {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
  engineVersion: string;
}

const withVerdicts = (ledger: LedgerEntry[], verdicts: ReturnType<typeof readVerdicts>): LoopFinding[] =>
  ledger.map((e) => ({
    ...e,
    ...(verdicts.get(e.id) ? { verdict: { verdict: verdicts.get(e.id)!.verdict, reason: verdicts.get(e.id)!.reason } } : {}),
  }));

export async function runLoop(
  args: LoopArgs,
  repoDir: string,
  env: Record<string, string | undefined>,
  io: LoopIo,
  deps: LoopDeps = {},
): Promise<number> {
  const home = wachimanHome(env);
  const root = historyRoot(home);
  const key = repositoryKey(repoDir).key;
  const branch = currentBranch(repoDir);
  const head = headOf(repoDir);
  // With --base the old state is about to be replaced, so one this version cannot read is no obstacle.
  let existing: LoopState | undefined;
  try {
    existing = readLoop(root, key, branch);
  } catch (error) {
    if (args.base === undefined || !(error instanceof UsageError)) throw error;
  }

  let state: LoopState;
  if (args.base !== undefined) {
    if (existing?.status === "open" && existing.rounds.length > 0)
      io.stderr(`loop: starting over on ${branch}; the open loop had run ${existing.rounds.length} round(s).`);
    state = { format: LOOP_STATE_FORMAT, branch, base: args.base, status: "open", rounds: [], ledger: [] };
  } else if (!existing) {
    throw new UsageError(`No loop is open on ${branch}; start one with \`wachiman loop --base <ref>\`.`);
  } else if (existing.status === "converged") {
    throw new UsageError(
      `The loop on ${branch} converged at round ${existing.rounds.length}; start a new one with \`wachiman loop --base <ref>\`.`,
    );
  } else state = existing;

  const verdicts = () => readVerdicts(root, key);
  const roundsRun = state.rounds.length;
  const render = (report: RoundReport) => {
    const candidates = memoryCandidatesOf(state, home, key, repoDir);
    // Retained findings may hold private sibling text, so any call that prints them carries the label.
    const retained = report.privateContext ? null : state.ledger.length > 0 ? privateLineFor(state.privateContext?.members) : null;
    const labelled: RoundReport = retained ? { ...report, privateContext: retained } : report;
    const full: RoundReport = candidates.length > 0 ? { ...labelled, memoryCandidates: candidates } : labelled;
    io.stdout(args.format === "json" ? renderJson(full) : renderTerminal(full));
    return report.exitCode;
  };

  // Stop before another round when the cap is reached: no model call.
  if (args.base === undefined && roundCapReached(roundsRun, args.maxRounds)) {
    const decision = evaluate(withVerdicts(state.ledger, verdicts()));
    return render(
      report(state, roundsRun, args, head, { kind: "none", head }, decision, 11, {
        status: "stopped",
        reason: "round cap",
        message: `Stopped without converging: round cap. ${roundsRun} round(s) ran (--max-rounds ${args.maxRounds}) and ${plural(decision.open.length, "finding")} still ${decision.open.length === 1 ? "keeps" : "keep"} the loop open. Raise --max-rounds to continue, or start a new loop with --base. A stop is never an approval.`,
      }),
    );
  }

  const previous = state.rounds.at(-1);
  const round = roundsRun + 1;
  const now = () => new Date().toISOString();

  // No new commit since the last round: nothing to review. The verdicts may have changed.
  if (previous && previous.head === head) {
    const decision = evaluate(withVerdicts(state.ledger, verdicts()));
    state = { ...state, rounds: [...state.rounds, { round, head, at: now() }], status: decision.converged ? "converged" : "open" };
    writeLoop(root, key, state);
    io.stderr(`loop: no commit since round ${previous.round} (${sha7(head)}); nothing was reviewed, the verdicts were read again.`);
    return render(
      report(state, round, args, head, { kind: "none", head }, decision, decision.converged ? 0 : 10, finish(decision, round, args)),
    );
  }

  const dirty = git(repoDir, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.status === 0 && dirty.stdout.trim() !== "") io.stderr("loop: uncommitted changes are not reviewed; commit the fix first.");

  const from = previous ? previous.head : (args.base ?? state.base);
  const localArgs: LocalArgs = {
    paths: [],
    format: "json",
    resultVersion: 2,
    agentPrompt: false,
    history: true,
    // Exactly what `local` would get: unset leaves the mode to the per-user default.
    ...(args.distributedRepo !== undefined ? { distributedRepo: args.distributedRepo } : {}),
    ...(args.siblings ? { siblings: args.siblings } : {}),
    verify: args.verify,
    base: from,
    ...(args.profile !== undefined ? { profile: args.profile } : {}),
    ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
  };
  let made = await attempt(localArgs, repoDir, env, io, deps, round);
  if ("ok" in made && !made.ok) {
    io.stderr(`loop: the review failed (${made.why}); trying once more.`);
    made = await attempt(localArgs, repoDir, env, io, deps, round);
  }
  if ("interrupted" in made) return 130;
  if (!made.ok) {
    // The round is not recorded; a fresh loop is, so the next call can retry it without --base.
    if (args.base !== undefined) writeLoop(root, key, state);
    const decision = evaluate(withVerdicts(state.ledger, verdicts()));
    return render(
      report(state, round, args, head, { kind: "none", head }, decision, 11, {
        status: "stopped",
        reason: "review failed",
        message: `Stopped without converging: review failed. The review call failed twice (${made.why}). Round ${round} was not recorded; run \`wachiman loop\` again to retry it. A stop is never an approval.`,
      }),
    );
  }

  const { result } = made;
  const decision = settle(state, result, repoDir, key, root, previous?.head ?? from, verdicts());
  // A labelled round that reported findings makes the retained set private; an emptied ledger holds nothing.
  const members = [
    ...new Set([...(state.privateContext?.members ?? []), ...(result.findings.length > 0 ? (result.privateContext?.members ?? []) : [])]),
  ];
  const { privateContext: _before, ...stateWithout } = state;
  state = {
    ...stateWithout,
    rounds: [...state.rounds, { round, head: result.change.head.sha, at: now() }],
    ledger: decision.ledger,
    status: decision.decision.converged ? "converged" : "open",
    ...(members.length > 0 && decision.ledger.length > 0 ? { privateContext: { members } } : {}),
  };
  writeLoop(root, key, state);
  const range: RoundReport["range"] = previous ? { kind: "since-previous-round", from: previous.head } : { kind: "whole", base: from };
  const privateContext = privateNote(result);
  return render({
    ...report(
      state,
      round,
      args,
      result.change.head.sha,
      range,
      decision.decision,
      decision.decision.converged ? 0 : 10,
      finish(decision.decision, round, args),
    ),
    ...(privateContext ? { privateContext } : {}),
  });
}

/** The memory candidates worth asking the owner about after this round; none when memory is not in use. */
function memoryCandidatesOf(state: LoopState, home: string, key: string, repoDir: string) {
  try {
    const min = loadMemorySettings(repoDir).minEvidence;
    return candidatesForRound(home, key, min, state.ledger);
  } catch {
    return [];
  }
}

/**
 * The new ledger and the decision after a round. The loop decides from the round's own result and the
 * code, never from the history's settled map (a review outside the loop writes to the same history).
 * Reported again means open. Not reported, with its file deleted since it was reported and the cited
 * code not moved elsewhere, means probably fixed. Otherwise a round that reads the file says probably fixed when the cited line is
 * gone or edited and not repeated, which still counts, when it is there; a round that does not read
 * the file keeps the previous state.
 */
function settle(
  state: LoopState,
  result: IdentifiedResult,
  repoDir: string,
  key: string,
  root: string,
  rangeFrom: string,
  verdicts: ReturnType<typeof readVerdicts>,
): { ledger: LedgerEntry[]; decision: Decision } {
  const head = result.change.head.sha;
  const renames = renamesBetween(repoDir, rangeFrom, head) ?? new Map<string, string>();
  const expected = new Set(result.coverage.expected);
  const readThisRound = new Set(result.coverage.reviewed.filter((p) => expected.has(p)));
  const dropped = (result.verification?.entries ?? []).filter((e) => e.outcome === "dropped" && e.status === "refuted");
  const droppedKeys = dropped.map((d) => ({ path: d.path, topic: d.topic, titleKey: titleKey(d.title) }));
  type Reported = { id: string; path: string; line: number; severity: LedgerEntry["severity"]; topic: LedgerEntry["topic"]; title: string };
  const findings = result.findings as unknown as Reported[];

  const prior = state.ledger.map((e) => ({ ...e, path: renames.get(e.path) ?? e.path }));
  // Deleted since it was reported, not merely absent: a finding can be about a removed file. And not
  // moved: a move git does not report as a rename looks like a deletion. A state with no sighting asks
  // the previous round's head.
  const priorPath = new Map(state.ledger.map((e) => [e.id, e.path]));
  const removalCache = new Map<string, RemovalCache>();
  const deleted = (e: LedgerEntry) => {
    const was = e.seenAt ?? { head: rangeFrom, path: priorPath.get(e.id)! };
    return (
      pathExistsInCommit(repoDir, head, e.path) === false &&
      pathExistsInCommit(repoDir, was.head, was.path) === true &&
      removedWithoutMove(repoDir, was.head, was.path, head, fingerprintOf(e)?.lineText, e.seenAt ? e.line : 0, spawnGit, removalCache)
    );
  };
  // A reported finding is the ledger entry with its id, or failing that the one in the same file with the same topic and title.
  const reportedBy = new Map<string, Reported>();
  const unmatched: Reported[] = [];
  for (const f of findings) {
    const e = prior.find((x) => x.id === f.id && !reportedBy.has(x.id));
    if (e) reportedBy.set(e.id, f);
    else unmatched.push(f);
  }
  const fresh: Reported[] = [];
  for (const f of unmatched) {
    const e = prior.find(
      (x) => !reportedBy.has(x.id) && x.path === f.path && x.topic === f.topic && titleKey(x.title) === titleKey(f.title),
    );
    if (e) reportedBy.set(e.id, f);
    else fresh.push(f);
  }

  // Fingerprints of entries written before the loop kept them come from the history, by id: data only, never a status.
  let past: Map<string, ReplayedFinding> | undefined;
  const fingerprintOf = (e: LedgerEntry) => {
    if (e.lineText !== undefined || e.blobSha !== undefined) return e;
    past ??= new Map(
      replay(
        readRuns(root, key, () => {}),
        verdicts,
      ).findings.map((f) => [f.firstId, f]),
    );
    return past.get(e.id);
  };
  const seen = (f: Reported): LedgerEntry => ({
    id: f.id,
    path: f.path,
    line: f.line,
    severity: f.severity,
    topic: f.topic,
    title: f.title,
    status: "open",
    refuted: false,
    seenAt: { head, path: f.path },
    ...fingerprintAt(repoDir, head, f.path, f.line),
  });

  const ledger: LedgerEntry[] = [
    ...prior.map((e): LedgerEntry => {
      const again = reportedBy.get(e.id);
      if (again) return { ...seen(again), id: e.id };
      const refuted = e.refuted || droppedKeys.some((d) => isRefutedBy(d, { path: e.path, topic: e.topic, titleKey: titleKey(e.title) }));
      // Before the coverage check: a deleted file is in no batch.
      if (deleted(e)) return { ...e, refuted, linesChanged: undefined, status: "probably-fixed" };
      if (!readThisRound.has(e.path)) return { ...e, refuted };
      const fp = fingerprintOf(e);
      const status = unreportedStatus(repoDir, head, e, fp);
      if (status === undefined) return { ...e, refuted };
      return { ...e, refuted, linesChanged: undefined, lineText: fp?.lineText, blobSha: fp?.blobSha, status };
    }),
    ...fresh.map(seen),
  ];
  return { ledger, decision: evaluate(withVerdicts(ledger, verdicts)) };
}

function finish(d: Decision, round: number, args: LoopArgs): RoundReport["outcome"] {
  if (d.converged) {
    return {
      status: "converged",
      message:
        round === 1
          ? "Converged: nothing keeps the loop open. Round 1 reviewed the whole range. This is not an approval."
          : "Converged on incremental rounds: round 1 reviewed the whole range and later rounds only the commits after the previous round. Interactions between a fix and code outside those commits were not re-read. This is not an approval.",
    };
  }
  const left = args.maxRounds - round;
  return {
    status: "open",
    message: `${plural(d.open.length, "finding")} ${d.open.length === 1 ? "keeps" : "keep"} the loop open. Fix each one and commit, or judge it wrong with a reason (wachiman history --verdict <id> wrong --reason "<why>"), then run \`wachiman loop\` again. ${left > 0 ? `${plural(left, "round")} left of ${args.maxRounds}.` : `That was round ${round} of ${args.maxRounds}; the next call stops at the round cap.`}`,
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function report(
  state: LoopState,
  round: number,
  args: LoopArgs,
  head: string,
  range: RoundReport["range"],
  d: Decision,
  exitCode: 0 | 10 | 11,
  outcome: RoundReport["outcome"],
): RoundReport {
  return {
    branch: state.branch,
    round,
    maxRounds: args.maxRounds,
    range,
    head,
    open: d.open,
    released: d.released,
    notes: d.notes,
    outcome,
    exitCode,
  };
}

const cleanFinding = (f: LoopFinding) => ({
  id: f.id,
  path: f.path,
  line: f.line,
  severity: f.severity,
  topic: f.topic,
  title: f.title,
  status: f.status,
});

export function renderJson(r: RoundReport): string {
  const doc = {
    format: LOOP_RESULT_FORMAT,
    branch: r.branch,
    round: r.round,
    maxRounds: r.maxRounds,
    range: r.range,
    head: r.head,
    exitCode: r.exitCode,
    outcome: r.outcome,
    open: r.open.map((f) => ({ ...cleanFinding(f), ...(f.unreasonedWrong ? { unreasonedWrong: true } : {}) })),
    released: r.released.map((x) => ({ ...cleanFinding(x.finding), why: x.why, ...(x.reason ? { reason: x.reason } : {}) })),
    notes: r.notes.map(cleanFinding),
    ...(r.privateContext ? { privateContext: r.privateContext } : {}),
    ...(r.memoryCandidates ? { memoryCandidates: r.memoryCandidates } : {}),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

const row = (f: LoopFinding) =>
  `${SEVERITY[f.severity].emoji} ${SEVERITY[f.severity].word} · ${TOPIC[f.topic].word}  ${location(f)}  ${neutralise(f.title).replace(/\s+/g, " ")}  (id ${f.id})`;

export function renderTerminal(r: RoundReport): string {
  const range =
    r.range.kind === "whole"
      ? `the whole range from ${neutralise(r.range.base)}`
      : r.range.kind === "since-previous-round"
        ? `the commits since round ${r.round - 1} (${sha7(r.range.from)})`
        : "no review this call";
  const lines = [`wachiman loop · ${neutralise(r.branch)} · round ${r.round} of ${r.maxRounds} · ${range} → ${sha7(r.head)}`, ""];
  if (r.privateContext) lines.push(r.privateContext, "");
  lines.push(`Keeps the loop open (${r.open.length}):`);
  for (const f of r.open)
    lines.push(`  ${row(f)}`, `      history: ${f.status}${f.unreasonedWrong ? " · judged wrong without a reason: still counts" : ""}`);
  if (r.open.length === 0) lines.push("  none");
  lines.push("", `No longer open (${r.released.length}):`);
  for (const x of r.released) lines.push(`  ${x.why}  ${row(x.finding)}${x.reason ? `\n      reason: ${neutralise(x.reason)}` : ""}`);
  if (r.released.length === 0) lines.push("  none");
  lines.push("", `Notes, never counted (${r.notes.length}):`);
  for (const f of r.notes) lines.push(`  ${row(f)}`);
  if (r.notes.length === 0) lines.push("  none");
  if (r.memoryCandidates) {
    lines.push(
      "",
      `Memory candidates the owner could approve (${r.memoryCandidates.length}); show one with \`wachiman memory show <id>\`:`,
    );
    for (const c of r.memoryCandidates) lines.push(`  ${c.id}  ${neutralise(c.title).replace(/\s+/g, " ")}`);
  }
  lines.push("", `Outcome (exit ${r.exitCode}): ${r.outcome.message}`);
  return `${lines.join("\n")}\n`;
}
