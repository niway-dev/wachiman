/**
 * What the questions behind `WACHIMAN_EXP_STATE_QUESTIONS` share: which files are hand-written production source, and
 * which of the added lines are code. Every step is a linear scan; the input is untrusted.
 */
import { CODE_FILE, codeLines, maskLiterals, TEST_FILE } from "./source-lines";

const GENERATED =
  /(?:^|\/)(?:dist|build|out|vendor|third_party|node_modules|generated|__generated__)\/|\.(?:gen|generated|min)\.[a-z]+$|\.pb\.go$|_pb2?(?:_grpc)?\.(?:py|rb|js|ts)$|(?:^|\/)zz_generated[^/]*$|Grpc\.java$/i;
const DOCS_DIR = /(?:^|\/)docs?\//i;
const TYPE_TEST = /\.test-d\.[cm]?tsx?$/i;

/** True for a file of one of `extensions` that is not a test, documentation or generated code. */
export function isSource(filename: string, extensions: RegExp = CODE_FILE): boolean {
  return (
    extensions.test(filename) &&
    !TEST_FILE.test(filename) &&
    !TYPE_TEST.test(filename) &&
    !GENERATED.test(filename) &&
    !DOCS_DIR.test(filename)
  );
}

/** The added lines with comments and over-long lines blanked and string literals masked, positions kept. */
export function maskedCode(lines: readonly string[]): string[] {
  return codeLines(lines).map((line) => maskLiterals(line));
}
