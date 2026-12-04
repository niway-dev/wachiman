/**
 * The state sent to Jev for one finding: the finding, then 61 lines of the cited file centred on the
 * line. The same construction as the benchmark that measured the rule, so the measurement carries over.
 * Nothing else is sent: no diff, no other file, no repository name.
 */
import type { Finding } from "../engine";

const HALF = 30;
const WINDOW = 2 * HALF + 1;
const MAX_LINE = 500;
const MAX_BODY = 4000;

/** Git failed while reading the cited file. That is not the same as the file being absent from the commit. */
export class GitReadError extends Error {}

/** Reads a file at the reviewed commit, or `undefined` when it does not exist there. Throws `GitReadError` when git fails. */
export type ReadFileAtCommit = (path: string) => string | undefined;

/** The state for one finding, or `undefined` when git failed reading its code: that finding is not sent. */
export function buildState(f: Pick<Finding, "severity" | "path" | "line" | "title" | "body">, read: ReadFileAtCommit): string | undefined {
  const where = f.line > 0 ? `${f.path}:${f.line}` : f.path;
  const head = `Code review finding\nSeverity: ${f.severity}\nLocation: ${where}\nTitle: ${f.title}\n\n${f.body.slice(0, MAX_BODY)}\n\n`;
  let code: string | undefined;
  try {
    code = f.path ? read(f.path) : undefined;
  } catch (e) {
    if (e instanceof GitReadError) return undefined;
    throw e;
  }
  if (code === undefined) return `${head}Source code: not available.\n`;
  const lines = code.split("\n");
  const cited = f.line > 0 ? f.line : 0;
  const beyond = cited > lines.length;
  const lo = cited === 0 ? 1 : beyond ? Math.max(1, lines.length - WINDOW + 1) : Math.max(1, cited - HALF);
  const hi = cited === 0 ? Math.min(lines.length, WINDOW) : Math.min(lines.length, beyond ? lines.length : cited + HALF);
  const body = lines
    .slice(lo - 1, hi)
    .map((text, i) => `${lo + i}${lo + i === cited ? ">" : " "} ${text.slice(0, MAX_LINE)}`)
    .join("\n");
  const note =
    cited === 0
      ? "the first lines of the file"
      : cited > lines.length
        ? "the cited line is beyond the end of the file"
        : "the cited line is marked >";
  return `${head}Source code of ${f.path} at the reviewed commit, lines ${lo}-${hi} (${note}):\n${body}\n`;
}
