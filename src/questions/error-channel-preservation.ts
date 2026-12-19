import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Error-channel preservation trigger.
 * Fires when a catch/recovery boundary wraps, replaces, or remaps an error so Patrol compares
 * propagation, observability (spans/metrics/logs), and cleanup channels against prior behaviour.
 */
const TEXT = `These lines catch, wrap, or replace an error in an error-handling boundary. Compare the previous and new behaviour across each independent channel:
1. Propagation: is the error type, status, and \`cause\` preserved for callers?
2. Observability: did the previous path record the error on a span/trace, metric, or error hook that the new catch now swallows or bypasses without an outer handler restoring it?
3. Cleanup and rollback: do resources, locks, or pending state still clean up on the replaced error path?
Report a finding only when an existing channel was lost and no outer handler restores it.`;

const WINDOW = 30;
const MAX_LINE = 500;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

/** Catch, recovery, or error-remapping boundary. */
const CATCH_BOUNDARY =
  /\bcatch\s*(?:\([^)]*\))?\s*\{|\bexcept\b[^:]*:|\brescue\b|\.(?:catch|catchAll|catchTag|catchTags|mapError|orElse)\s*\(|\bEffect\.catch\w*\s*\(|\bonError\s*[:(]/;

/** Error wrapping, replacement, or re-throw with a new error object or cause. */
const ERROR_REPLACEMENT =
  /\bnew\s+\w*Error\s*\(|\bcause\s*:|\bthrow\s+new\b|\bfmt\.Errorf\s*\(|\bEffect\.fail\s*\(|\bErr\s*\(|\bwrapError\b|\btoError\b/i;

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
  const caught = lines.map((l) => l !== "" && CATCH_BOUNDARY.test(l));
  const replaced = lines.map((l) => l !== "" && ERROR_REPLACEMENT.test(l));
  const replacedNear = prefixCounts(replaced);
  for (let i = 0; i < lines.length; i++) {
    if (caught[i] && near(replacedNear, i)) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "error-channel-preservation",
  title: "Error-channel preservation across propagation, observability, and cleanup",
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
      id: "error-channel-preservation:observability-and-cleanup",
      title: "Observability, span recording, and cleanup on caught/wrapped errors",
      check:
        "Even when the replacement error preserves `cause`, check the surrounding function and previous code for side-channel obligations—span/trace error recording, metrics, logging, or cleanup—that previously ran on failure. Report if a previously recorded channel is now bypassed and no outer handler restores it.",
      locations,
      keywords: ["span", "record", "trace", "metric", "observability", "swallow", "swallowed", "cleanup", "catch", "error"],
    };
    return [ob];
  },
};
