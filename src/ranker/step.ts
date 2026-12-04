/**
 * The ranker step of a review (spec 2026-12-04, "Calls and failure"; ADR 0071, 0072). It runs after the review, the
 * verifier and memory muting, over the findings that are left. It scores only eligible Consider findings, sets
 * each scored finding's `ranker`, and returns the run-level `execution.ranker` record. Nothing in it throws: a
 * ranker that cannot run leaves the findings as they are and says why in the record.
 */
import type { Finding } from "../engine";
import type { FindingRanker, Origin, RunRanker } from "../formats";
import { isRankerEligible } from "./eligible";
import {
  DEFAULT_JEV_URL,
  isAllowedRankerUrl,
  scoreStates,
  STEP_CAP_MS,
  stepStatus,
  type JevScores,
  type JevDeps,
  type ScoreStep,
} from "./jev";
import { PROMPT_VERSION, RANKER_MODEL } from "./prompt";
import { RULE_NAME, sectionOfScore } from "./rule";
import { buildState, type ReadFileAtCommit } from "./state";

export interface RankerStepDeps {
  /** `TYPESAFE_API_KEY`; absent means the step makes no call. */
  key: string | undefined;
  /** `WACHIMAN_RANKER_URL`; the client refuses anything but https or loopback. */
  url?: string;
  fetch: typeof fetch;
  /** Reads the cited file at the reviewed commit (or the index, or the disk): see `readerForChange`. */
  read: ReadFileAtCommit;
  log: (line: string) => void;
  /** The clock, for tests of the step cap. Default: `Date.now`. */
  now?: () => number;
  /** Passed through to the client, for tests that drive its timeouts. */
  client?: Pick<JevDeps, "callTimeoutMs" | "stepCapMs" | "concurrency" | "timeoutSignal" | "loadPrompt">;
}

/** What `CoreDeps.ranker` holds: the step's inputs that are not the findings. */
export interface CoreRankerDeps {
  key?: string;
  url?: string;
  fetch?: typeof fetch;
  /** Replaces the git reader, for tests. */
  read?: ReadFileAtCommit;
  /** The repository the cited files are read from. Default: the review input's `headDir`, which is the checkout in Actions; a local review passes its own repository, because its `headDir` is a snapshot without git history. */
  repoDir?: string;
  client?: RankerStepDeps["client"];
}

type Candidate = Pick<Finding, "severity" | "topic" | "path" | "line" | "title" | "body"> & { origin?: Origin };

export interface RankerStepResult<F> {
  findings: F[];
  run: RunRanker;
}

export async function runRankerStep<F extends Candidate & { ranker?: FindingRanker }>(
  findings: F[],
  deps: RankerStepDeps,
): Promise<RankerStepResult<F>> {
  const at = findings.flatMap((f, i) => (isRankerEligible(f) ? [i] : []));
  try {
    // Nothing is read through git for a step that will make no call. The step cap is one deadline for the
    // reads and the calls: a finding not read in time is not sent, and the calls get what is left.
    const now = deps.now ?? Date.now;
    const started = now();
    const cap = deps.client?.stepCapMs ?? STEP_CAP_MS;
    const willCall = Boolean(deps.key) && isAllowedRankerUrl(deps.url ?? DEFAULT_JEV_URL);
    const sent: number[] = [];
    const states: (string | undefined)[] = [];
    at.forEach((i, k) => {
      if (willCall && now() - started >= cap) return;
      sent.push(k);
      states.push(willCall ? buildState(findings[i]!, deps.read) : undefined);
    });
    const late = at.length - sent.length;
    if (late > 0) deps.log(`Ranker: step cap reached while reading the cited files; ${late} finding${late === 1 ? "" : "s"} not sent`);
    const step = await scoreStates(states, {
      fetch: deps.fetch,
      key: deps.key ?? "",
      url: deps.url,
      ...deps.client,
      stepCapMs: Math.max(0, cap - (now() - started)),
    });
    for (const line of step.errors) deps.log(`Ranker: ${line}`);
    const scores = at.map((): JevScores | undefined => undefined);
    sent.forEach((k, j) => void (scores[k] = step.scores[j]));
    const whole = { ...step, scores, unscored: step.unscored + late };
    return { findings: apply(findings, at, whole), run: runOf(whole) };
  } catch (error) {
    // The key is only ever in a header; the log gets the text without it, and the record gets no text.
    const text = error instanceof Error ? error.message : String(error);
    deps.log(`Ranker: the step failed and was skipped: ${deps.key ? text.split(deps.key).join("[key]") : text}`);
    return { findings, run: { status: "failed", calls: 0, unscored: at.length, inputTokens: 0, usd: 0 } };
  }
}

function apply<F extends { ranker?: FindingRanker }>(findings: F[], at: number[], step: ScoreStep): F[] {
  if (step.scores.every((s) => s === undefined)) return findings;
  const out = [...findings];
  at.forEach((index, k) => {
    const s = step.scores[k];
    if (!s) return;
    out[index] = {
      ...findings[index]!,
      ranker: {
        name: "jev",
        model: RANKER_MODEL,
        prompt: PROMPT_VERSION,
        rule: RULE_NAME,
        behaves: s.behaves,
        importance: s.importance,
        section: sectionOfScore(s.behaves + s.importance),
      },
    };
  });
  return out;
}

const runOf = (step: ScoreStep): RunRanker => ({
  status: stepStatus(step),
  calls: step.calls,
  unscored: step.unscored,
  inputTokens: step.inputTokens,
  usd: step.usd,
  ...(step.costEstimated ? { costEstimated: true } : {}),
});
