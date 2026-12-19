import { codeLines, indentOf, maskLiterals } from "./source-lines";
import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Error-channel preservation trigger.
 * Fires when a catch/recovery boundary wraps, replaces, or remaps an error in a block that also feeds an
 * independent channel (span, metric, error hook, cleanup), so Patrol compares those channels against prior behaviour.
 */
const TEXT = `These lines catch, wrap, or replace an error in an error-handling boundary. Compare the previous and new behaviour across each independent channel:
1. Propagation: is the error type, status, and \`cause\` preserved for callers?
2. Observability: did the previous path record the error on a span/trace, metric, or error hook that the new catch now swallows or bypasses without an outer handler restoring it?
3. Cleanup and rollback: do resources, locks, or pending state still clean up on the replaced error path?
Report a finding only when an existing channel was lost and no outer handler restores it.`;

const WINDOW = 30;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;

/** Catch, recovery, or error-remapping boundary. */
const CATCH_BOUNDARY =
  /\bcatch\s*(?:\([^)]*\))?\s*\{|\bexcept\b[^:]*:|\brescue\b|\.(?:catch|catchAll|catchTag|catchTags|mapError|orElse)\s*\(|\bEffect\.catch\w*\s*\(|\bonError\s*[:(]/;

/** Error wrapping, replacement, or re-throw with a new error object or cause. */
const ERROR_REPLACEMENT =
  /\bnew\s+\w*Error\s*\(|\bcause\s*:|\bthrow\s+new\b|\braise\s+\w+\s*\([^\n]*\)\s+from\b|\bfmt\.Errorf\s*\(|\bEffect\.fail\s*\(|\bErr\s*\(|\bwrapError\b|\btoError\b/i;

/** A channel independent of propagation: span or trace recording, a metric, an error hook, or cleanup. */
const INDEPENDENT_CHANNEL =
  /\b(?:(?:span|trace)\.(?:recordException|recordError|setStatus|end)|(?:metrics?|\w+Counter)\.(?:add|inc|increment|record)|onError|rollback|release|dispose|cleanup|unlock|close)\s*\(/i;

/** A line that starts with a closing brace (`}`, but not `} finally {`); it closes the catch block at the catch's indent. */
const BLOCK_END = /^\s*}(?!\s*finally\b)/;

/**
 * Fires when a catch boundary replaces or wraps the error and the same block also runs an independent channel
 * (a span, a metric, an error hook, cleanup), so the replacement can change what that channel sees. The block
 * runs from the boundary to the first closing brace indented no deeper than the boundary line, so a nested
 * `if { }` does not end it, and spans at most `WINDOW` lines. A plain wrap that keeps `cause`
 * and touches no other channel selects nothing.
 */
function matchesFile(addedLines: readonly string[]): boolean {
  const lines = codeLines(addedLines).map((line) => maskLiterals(line));
  return lines.some((line, i) => {
    const boundary = CATCH_BOUNDARY.exec(line);
    if (!boundary) return false;
    const block = lines.slice(i, i + WINDOW + 1);
    const depth = indentOf(line);
    const end = block.findIndex((t, j) => j > 0 && BLOCK_END.test(t) && indentOf(t) <= depth);
    if (end >= 0) block.length = end;
    block[0] = line.slice(boundary.index + boundary[0].length);
    return (
      block.some((t) => ERROR_REPLACEMENT.test(t)) &&
      block.some((t, j) => INDEPENDENT_CHANNEL.test(t) && (j === 0 || !CATCH_BOUNDARY.test(t)))
    );
  });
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
