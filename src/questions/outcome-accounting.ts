import { codeLines, maskLiterals } from "./source-lines";
import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Outcome-dependent accounting trigger.
 * Fires when added lines mutate a counter, quota, hit tally, budget, or slot count before a configurable
 * callback that decides the outcome, or under a skip-on-outcome policy.
 */
const TEXT = `These lines mutate a counter, quota, usage, or slot count near a configurable callback or handler. Check from the code:
1. Does the accounting mutation (decrement, refund, release, increment, or status write) run before the extensible callback determines the final outcome (e.g. response status, allow vs deny, retry vs abort)?
2. Exercise a legal custom callback returning an alternative permitted outcome (such as allowing the request or returning a non-error status): does the counter or quota become inaccurate or bypassable?
Report a finding only when the callback contract permits the alternative outcome and no outer guard reconciles the count.`;

/** Lines after a mutation in which the callback that decides the outcome is looked for. */
const WINDOW = 40;
/** Lines before a mutation in which a skip-on-outcome policy is looked for. */
const POLICY_WINDOW = 4;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;

/** A mutation bound to a counter, hit tally, quota, token, credit, slot, budget or usage operand. */
const ACCOUNTING_MUTATION =
  /\b\w*(?:hits|count(?:er)?s?|quota|tokens?|credits?|budget|balance|usage|slots?|remaining|attempts?|retries|inflight|permits?|leases?)\b\s*(?:--|\+\+|[-+]=|\.(?:add|sub|inc|dec|incr|decr|decrement|increment|consume|refund|release|acquire|debit|credit)\s*\(|=\s*[^=;\n]*[+-]\s*1\b)/i;

/** A configurable callback or handler that can decide the final outcome. */
const OUTCOME_CALLBACK =
  /\b(?:cfg|config|opts|options|this|self)\.(?:\w*(?:Handler|Callback|Hook|Reached|Rejected|Denied)|reject|onReject|onLimit)\s*\(|\b(?:onReject|onRejected|onLimit|onDeny|onDenied|onFailure|onError|rejectHandler|errorHandler|customHandler|callback)\s*\(/i;

/** A policy that skips counting by outcome (`if (cfg.skipFailedRequests)`), which makes the count outcome-dependent. */
const OUTCOME_POLICY = /\bif\b[^{};]*\b(?:cfg|config|opts|options)\.skip_?(?:failed|successful)_?requests\b/i;

/**
 * Fires when an added line mutates a counter and a configurable outcome callback follows within `WINDOW` lines,
 * or a skip-on-outcome policy guards it within `POLICY_WINDOW` lines before. Strings and comments are masked, so
 * a word like "limit" in help text or a refusal branch selects nothing.
 */
function matchesFile(addedLines: readonly string[]): boolean {
  const lines = codeLines(addedLines).map((line) => maskLiterals(line));
  return lines.some(
    (line, i) =>
      ACCOUNTING_MUTATION.test(line) &&
      (lines.slice(i, i + WINDOW + 1).some((after) => OUTCOME_CALLBACK.test(after)) ||
        lines.slice(Math.max(0, i - POLICY_WINDOW), i + 1).some((before) => OUTCOME_POLICY.test(before))),
  );
}

export const QUESTION: DataPathQuestion = {
  id: "outcome-accounting",
  title: "Outcome-dependent accounting before an extensible callback",
  text: TEXT,
  escalates: false,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    return matchesFile(addedLines);
  },
  obligations(files: readonly QuestionFileInput[]) {
    const locations = files
      .filter((f) => CODE_FILE.test(f.filename) && !TEST_FILE.test(f.filename) && matchesFile(f.addedLines))
      .map((f) => f.filename);
    if (locations.length === 0) return [];
    const ob: QuestionObligation = {
      id: "outcome-accounting:callback-outcome",
      title: "Counter/quota mutation ordering relative to extensible callback outcome",
      check:
        "Check whether the counter/quota/usage mutation runs before a user-configurable callback establishes the actual response status or decision. Test a permitted custom callback that returns an alternative outcome (e.g. non-rejection status or allowing the call) and check if the count/quota diverges from the documented rule.",
      locations,
      keywords: ["counter", "quota", "decrement", "increment", "callback", "handler", "limit", "status", "hits"],
    };
    return [ob];
  },
};
