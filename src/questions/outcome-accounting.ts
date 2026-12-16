import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Outcome-dependent accounting trigger.
 * Fires when added lines mutate a counter, quota, hit tally, budget, or slot count near an
 * extensible callback, hook, or configurable rejection/decision handler.
 */
const TEXT = `These lines mutate a counter, quota, usage, or slot count near a configurable callback or handler. Check from the code:
1. Does the accounting mutation (decrement, refund, release, increment, or status write) run before the extensible callback determines the final outcome (e.g. response status, allow vs deny, retry vs abort)?
2. Exercise a legal custom callback returning an alternative permitted outcome (such as allowing the request or returning a non-error status): does the counter or quota become inaccurate or bypassable?
Report a finding only when the callback contract permits the alternative outcome and no outer guard reconciles the count.`;

const WINDOW = 40;
const MAX_LINE = 500;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

/** Accounting mutation on a counter, hit count, quota, token, credit, slot, budget, or usage variable. */
const ACCOUNTING_VAR =
  /\b\w*(?:hits?|count(?:er)?s?|quota|limit|tokens?|credits?|budget|balance|usage|slots?|remaining|attempts?|retries|inflight|active|permits?|leases?)\w*/i;
const ACCOUNTING_MUTATION =
  /(?:--|\+\+|[-+]=|\.(?:add|sub|inc|dec|incr|decr|decrement|increment|consume|refund|release|acquire|debit|credit|set|store|update)\s*\(|=\s*[^=\n]*[+-]\s*1\b)/i;

/** Extensible callback / configurable handler / rejection hook in the same flow. */
const EXTENSIBLE_CALLBACK =
  /\b(?:cfg|config|opts|options|this|self|s|c|m|l)\.[A-Za-z_]\w*(?:Reached|Reject|Rejected|Handler|Callback|Hook|Fallback|Policy|On[A-Z]\w*|Next|Skip|Denied|Limit)\s*\(|\b(?:onReject|onRejected|onLimit|onDeny|onDenied|onFailure|onError|rejectHandler|errorHandler|customHandler|callback)\s*\(|\b(?:cfg|config|opts|options)\.reject\s*\(/i;

/** Rejection/limit-enforcement branch where an accounting rollback precedes delegating the outcome. */
const REJECTION_OR_QUOTA_BRANCH =
  /\b(?:reject\w*|refus\w*|den(?:y|ied)|throttl\w*|exceed\w*|too_?many\w*|429|skip_?failed\w*|skip_?successful\w*|over_?limit\w*)\b|\bremaining\s*<=?\s*0\b/i;

function prefixCounts(marks: boolean[]): number[] {
  const prefix = [0];
  for (const m of marks) prefix.push(prefix[prefix.length - 1]! + (m ? 1 : 0));
  return prefix;
}

function near(prefix: number[], at: number): boolean {
  const lo = Math.max(0, at - WINDOW);
  const hi = Math.min(prefix.length - 1, at + WINDOW + 1);
  return prefix[hi]! - prefix[lo]! > 0;
}

function cleanLines(addedLines: readonly string[]): string[] {
  return addedLines.map((line) => (line.length > MAX_LINE || COMMENT_LINE.test(line) ? "" : line));
}

function matchesFile(addedLines: readonly string[]): boolean {
  const lines = cleanLines(addedLines);
  if (lines.every((l) => l === "")) return false;
  const mutation = lines.map((l) => l !== "" && ACCOUNTING_VAR.test(l) && ACCOUNTING_MUTATION.test(l));
  const callback = lines.map((l) => l !== "" && (EXTENSIBLE_CALLBACK.test(l) || REJECTION_OR_QUOTA_BRANCH.test(l)));
  const callbackNear = prefixCounts(callback);
  for (let i = 0; i < lines.length; i++) {
    if (mutation[i] && near(callbackNear, i)) return true;
  }
  return false;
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
