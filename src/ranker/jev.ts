/**
 * The Jev client: one `POST` per finding with the consumer's own key (ADR 0072). The fetch function is
 * injected so tests use no network. A failed or timed-out call leaves its finding unscored; nothing here
 * throws out of `scoreStates`. The key goes only in the `Authorization` header and never into a message.
 */
import { isHttpsOrLoopback } from "../ledger-read/credentials";
import { jevCostUsd, loadPrompt, RANKER_MODEL } from "./prompt";

export const DEFAULT_JEV_URL = "https://api.typesafe.ai/v1/systemone";
export const CALL_TIMEOUT_MS = 10_000;
export const STEP_CAP_MS = 60_000;
export const CONCURRENCY = 4;

export interface JevScores {
  behaves: number;
  importance: number;
}

export interface JevDeps {
  fetch: typeof fetch;
  key: string;
  url?: string;
  callTimeoutMs?: number;
  stepCapMs?: number;
  concurrency?: number;
  /** Replaces `AbortSignal.timeout`, so a test drives the timeouts by hand. */
  timeoutSignal?: (ms: number) => AbortSignal;
  /** Replaces the frozen-prompt loader, for tests. */
  loadPrompt?: typeof loadPrompt;
}

export interface ScoreStep {
  /** One entry per input state, in order; `undefined` when that call failed. */
  scores: (JevScores | undefined)[];
  /** Findings left without a score: failed, timed out, or never started before the step cap. */
  unscored: number;
  /** No key was given: no call was made. */
  noKey: boolean;
  /** The address broke the URL rule: no call was made. */
  refused: boolean;
  /** Calls made, including failed ones. */
  calls: number;
  /** Input tokens Jev reported, over the calls that answered. */
  inputTokens: number;
  usd: number;
  /** A call ended without an answer, so its tokens are an estimate (the state's characters over 4, rounded up). */
  costEstimated: boolean;
  /** Failure reasons, without the key. */
  errors: string[];
}

const scoreOf = (answers: unknown, name: string): number | undefined => {
  const v = (answers as Record<string, { score?: unknown }> | undefined)?.[name]?.score;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 4 ? v : undefined;
};

const redact = (text: string, key: string): string => (key ? text.split(key).join("[key]") : text);

/** `undefined` in `states` is a finding whose code could not be read because git failed: it is not sent and stays unscored. */
export async function scoreStates(states: (string | undefined)[], deps: JevDeps): Promise<ScoreStep> {
  const url = deps.url ?? DEFAULT_JEV_URL;
  const perCall = deps.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const timeout = deps.timeoutSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const step = timeout(deps.stepCapMs ?? STEP_CAP_MS);
  const out: ScoreStep = {
    scores: states.map(() => undefined),
    unscored: states.length,
    noKey: !deps.key,
    refused: false,
    calls: 0,
    inputTokens: 0,
    usd: 0,
    costEstimated: false,
    errors: [],
  };
  const allowed = (() => {
    try {
      const u = new URL(url);
      return isHttpsOrLoopback(u) && u.username === "" && u.password === "";
    } catch {
      return false;
    }
  })();
  if (!deps.key) return out;
  if (!allowed) {
    out.refused = true;
    if (states.length > 0) out.errors.push("the ranker URL must be https (http is accepted only for localhost) and carry no user name or password; no call was made");
    return out;
  }
  let prompt: ReturnType<typeof loadPrompt>;
  try {
    if (states.length === 0) return out;
    prompt = (deps.loadPrompt ?? loadPrompt)();
  } catch (e) {
    out.errors.push(redact(`the ranker prompt could not be loaded: ${e instanceof Error ? e.message : String(e)}`, deps.key));
    return out;
  }
  let next = 0;

  async function one(i: number): Promise<void> {
    const state = states[i];
    if (state === undefined) {
      out.errors.push(`finding ${i + 1}: its code could not be read because git failed; not sent`);
      return;
    }
    out.calls++;
    let counted = false;
    const estimate = () => {
      out.inputTokens += Math.ceil(state!.length / 4);
      out.costEstimated = true;
    };
    try {
      const res = await deps.fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${deps.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ state, model: RANKER_MODEL, questions: prompt.questions }),
        redirect: "error",
        signal: AbortSignal.any([step, timeout(perCall)]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { answers?: unknown; usage?: { input_tokens?: unknown } };
      const behaves = scoreOf(body.answers, "behaves");
      const importance = scoreOf(body.answers, "importance");
      const reported = body.usage?.input_tokens;
      const billed = typeof reported === "number" && Number.isInteger(reported) && reported >= 0 ? reported : undefined;
      counted = true;
      if (billed !== undefined) out.inputTokens += billed;
      else estimate();
      if (behaves === undefined || importance === undefined) throw new Error("answer without both scores in the range 0 to 4");
      if (reported !== undefined && billed === undefined) throw new Error("answer with an invalid input token count");
      out.scores[i] = { behaves, importance };
      out.unscored--;
    } catch (e) {
      if (!counted) estimate();
      out.errors.push(redact(`finding ${i + 1}: ${e instanceof Error ? e.message : String(e)}`, deps.key));
    }
  }

  async function worker(): Promise<void> {
    while (next < states.length && !step.aborted) await one(next++);
  }
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? CONCURRENCY, states.length) }, worker));
  out.usd = jevCostUsd(RANKER_MODEL, out.inputTokens) ?? 0;
  return out;
}

/**
 * Checked in this order: no key is `no-key`; an address the URL rule refused is `failed`; nothing eligible is
 * `none` (no call); otherwise all scored is `ran`, some unscored is `partial`, all unscored is `failed`.
 */
export function stepStatus(
  step: Pick<ScoreStep, "unscored" | "scores" | "noKey" | "refused">,
): "ran" | "none" | "partial" | "failed" | "no-key" {
  if (step.noKey) return "no-key";
  if (step.refused) return "failed";
  if (step.scores.length === 0) return "none";
  if (step.unscored === 0) return "ran";
  return step.unscored === step.scores.length ? "failed" : "partial";
}
