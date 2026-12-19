import type { DataPathQuestion } from "./types";

/**
 * Work repeated for every item: I/O or a query inside a loop, and diagnostics built whether or not anyone reads
 * them (docs/features/review-questions.md).
 *
 * Trigger rule, behind `WACHIMAN_EXP_QUESTIONS`. The question applies to a batch only when one file's added
 * lines (source code, not a test, a comment line or a line over 500 characters) show one of:
 *
 * 1. A loop header (`for`, `while`, `.forEach(`, `.map(`, `.flatMap(`, `for await`, Python `for x in`, Go
 *    `for ... range`) followed, in the next 12 added lines and indented deeper, by an I/O or query call: a
 *    database call, a request, a file or process call, an awaited call named for I/O, or an async callback
 *    passed to the loop. A loop header with an async callback counts alone.
 * 2. A diagnostic built eagerly: a debug, trace or verbose log call whose argument serializes, interpolates or
 *    joins, or a variable named for diagnostics holding a serialized value or a stack, with no
 *    debug-enabled guard in the 3 lines before it.
 *
 * What keeps it narrow: a loop over an in-memory list with no I/O call fires nothing, and neither does a plain
 * `console.log` of a name. Tests, docs, styles and CI files are rejected by the extension. Every test is a
 * linear scan with a bounded window.
 */
const TEXT = `For each loop, map or per-item callback these lines add or change, check from the code:
1. Does every iteration do I/O (a query, request, file read, subprocess) so the cost grows with the number of items? Would one batched call, a prefetch or a bounded concurrency do the same work?
2. Is anything computed per item that does not depend on the item?
For each log, trace or metric line these lines add: is diagnostic data (a serialized value, a stack, a timing, an interpolated string) built on every call even when that level is off?
Estimate the item count at a realistic size. Report a finding only with the line, the per-item call and what it multiplies.`;

const WINDOW = 12;
const GUARD_WINDOW = 3;
const MAX_LINE = 500;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php)$/i;
const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

const LOOP_HEADER =
  /\b(?:for|while)\s*(?:await\s*)?\(|\bfor\s+(?:await\s+)?\w[\w, ]*\s+(?:in|of)\s+|\bfor\s+[\w, ]*:?=\s*range\b|\.(?:forEach|map|flatMap|filter|reduce|each|map_async)\s*\(/;
const ASYNC_CALLBACK = /\.(?:forEach|map|flatMap|filter|reduce)\s*\(\s*async\b/;
const IO_CALL = new RegExp(
  [
    String.raw`\bfetch\s*\(`,
    String.raw`\b(?:axios|superagent|requests|httpx|aiohttp|urllib|https?)\.\w+\s*\(`,
    String.raw`\.(?:query|execute|executemany|queryRow|queryOne|findOne|findFirst|findUnique|findMany|findById|fetchOne|fetchAll|fetch_one|fetch_all|getById|\$queryRaw|\$executeRaw)\s*\(`,
    String.raw`\b(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|readdir|readdirSync|readlink|statSync|lstat|openSync|createReadStream|unlink|rename|mkdir)\s*\(`,
    String.raw`\bexec\.Command\w*\s*\(|\b(?:spawn|spawnSync|execSync|execFile|execFileSync|check_output|check_call|Popen)\s*\(|\bsubprocess\.\w+\s*\(|\bos\.system\s*\(`,
    String.raw`["'\x60]\s*(?:SELECT|INSERT|UPDATE|DELETE)\s`,
    String.raw`\bawait\s+(?:[\w$]+\.)*[\w$]*(?:fetch|load|read|write|get|find|query|request|call|send|download|upload|lookup|resolve|save|insert|update|delete|stat|exec|run|list)[\w$]*\s*\(`,
  ].join("|"),
  "i",
);

const DEBUG_LOG = /\b(?:logger|log|console|logging|slog|tracing|debug)\.(?:debug|trace|verbose|silly)\s*\(|\b(?:debug|trace|verbose)\s*\(/i;
const EAGER_ARG = /JSON\.stringify\s*\(|util\.inspect\s*\(|\.join\s*\(|\.stack\b|\.map\s*\(|json\.dumps\s*\(|pformat\s*\(/;
const DIAG_VAR =
  /\b(?:const|let|var)\s+\w*(?:diagnostic|debugInfo|debugData|trace|dump|snapshot)\w*\s*=\s*(?:JSON\.stringify\s*\(|util\.inspect\s*\(|structuredClone\s*\(|new\s+Error\s*\(\s*\)\s*\.stack|[\w$.]+\.map\s*\()/i;
const LEVEL_GUARD =
  /\bif\b[^\n]*\b(?:isDebug\w*|debug\w*|trace\w*|verbose\w*|DEBUG\w*|is\w*Enabled\w*|isEnabledFor)\b|\b(?:debug\w*|isDebug\w*|DEBUG\w*)\s*&&|process\.env\.\w*DEBUG\w*/;

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
  return n;
}

export const QUESTION: DataPathQuestion = {
  id: "per-item-work",
  title: "I/O in a loop and diagnostics built on every call",
  text: TEXT,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = addedLines.map((line) => (line.length > MAX_LINE || COMMENT_LINE.test(line) ? "" : line));
    if (lines.every((line) => line === "")) return false;

    const guard = lines.map((line) => line !== "" && LEVEL_GUARD.test(line));
    let lastGuard = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (guard[i]) lastGuard = i;
      if (line === "") continue;
      if (ASYNC_CALLBACK.test(line)) return true;
      if (LOOP_HEADER.test(line)) {
        if (IO_CALL.test(line)) return true;
        const indent = indentOf(line);
        for (let j = i + 1; j < lines.length && j <= i + WINDOW; j++) {
          const body = lines[j]!;
          if (body !== "" && indentOf(body) > indent && IO_CALL.test(body)) return true;
        }
      }
      const guarded = i - lastGuard <= GUARD_WINDOW;
      if (!guarded && ((DEBUG_LOG.test(line) && EAGER_ARG.test(line)) || DIAG_VAR.test(line))) return true;
    }
    return false;
  },
};
