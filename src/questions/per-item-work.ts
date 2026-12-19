import { CODE_FILE, codeLines, indentOf, TEST_FILE } from "./source-lines";
import type { DataPathQuestion } from "./types";

/**
 * Work repeated for every item: I/O or a query inside a loop, and diagnostics built whether or not anyone reads
 * them (docs/features/review-questions.md).
 *
 * Trigger rule, behind `WACHIMAN_EXP_QUESTIONS`. The question applies to a batch only when one file's added
 * lines (source code, not a test, a comment line or a line over 500 characters) show one of:
 *
 * 1. A loop header (`for`, `while`, `.forEach(`, `.map(`, `.flatMap(`, `for await`, Python `for x in`, Go
 *    `for ... range`) followed, within its body (the next 12 added lines, until a line back at the header's depth), by an I/O or query call: a
 *    database call, a request, a file or process call, an awaited call named for I/O, or an async callback
 *    passed to the loop. A loop header with an async callback counts alone.
 * 2. A diagnostic built eagerly: a debug, trace or verbose log call whose argument serializes, interpolates or
 *    joins, or a variable named for diagnostics holding a serialized value or a stack, with no
 *    debug-enabled guard whose block it is not inside.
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
    String.raw`\bawait\s+(?:[\w$]+\.)*[\w$]*(?:fetch|load|read|write|get|find|query|request|call|send|download|upload|lookup|resolve|save|insert|update|delete|stat|exec|run|list)[\w$]*\s*\(`,
  ].join("|"),
  "i",
);

// Upper-case SQL only, in its full shape: "Select all" or 'Update profile' in a UI string is not a query. The first
// line of a multi-line statement (`SELECT id, "name"` at the end of a template line) counts too, with quoted
// identifiers but not a quoted word that ends the string (`"SELECT ALL",`).
const SQL_STRING =
  /["'\x60]\s*(?:SELECT\s[^"'\x60]*\bFROM\b|SELECT\s(?:[\w*.,\s]|"[\w.]+")*$|INSERT\s+INTO\b|UPDATE\s+[\w."\x60]+\s+SET\b|DELETE\s+FROM\b)/;
const isIo = (line: string) => IO_CALL.test(line) || SQL_STRING.test(line);

const DEBUG_LOG = /\b(?:logger|log|console|logging|slog|tracing|debug)\.(?:debug|trace|verbose|silly)\s*\(|\b(?:debug|trace|verbose)\s*\(/i;
const EAGER_ARG = /JSON\.stringify\s*\(|util\.inspect\s*\(|\.join\s*\(|\.stack\b|\.map\s*\(|json\.dumps\s*\(|pformat\s*\(/;
const DIAG_VAR =
  /\b(?:const|let|var)\s+\w*(?:diagnostic|debugInfo|debugData|trace|dump|snapshot)\w*\s*=\s*(?:JSON\.stringify\s*\(|util\.inspect\s*\(|structuredClone\s*\(|new\s+Error\s*\(\s*\)\s*\.stack|[\w$.]+\.map\s*\()/i;
const GUARD_WORD = /\b(?:isDebug\w*|debug\w*|trace\w*|verbose\w*|DEBUG\w*|is\w*Enabled\w*|isEnabledFor)\b/;
const OTHER_GUARD = /\b(?:debug\w*|isDebug\w*|DEBUG\w*)\s*&&|process\.env\.\w*DEBUG\w*/;

/** At most this many `if` words of one line are read, so a hostile line of repeated `if` stays linear. */
const MAX_IFS = 4;

/**
 * The condition that follows the `if` word at `at`: the balanced parentheses, or, with none (Python, Go, Rust,
 * Ruby), the text up to the first colon, brace or semicolon outside any parenthesis, or an unbalanced closing
 * parenthesis. One pass, so a guard word that follows a call (`if (getLevel() === DEBUG)`) is found, and the
 * `debug` of `if (ok) logger.debug(...)` or of `if ok { log.debug(...) }` is not.
 */
function conditionAfter(line: string, at: number): string {
  const rest = line.slice(at + 2);
  const parenthesised = /^\s*\(/.test(rest);
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0 && parenthesised) return rest.slice(0, i + 1);
      if (depth < 0) return rest.slice(0, i);
    } else if (depth === 0 && !parenthesised && (c === ":" || c === "{" || c === ";")) return rest.slice(0, i);
  }
  return rest;
}

/**
 * Whether `at` sits inside a string literal of its line. One left-to-right scan that remembers which quote opened
 * the string and skips escaped characters, so an apostrophe inside `"it's"` or an escaped `\"` does not flip the
 * state. A `'` right after a word character, `&` or `<` is an apostrophe or a Rust lifetime (`it's`, `&'a`,
 * `<'a>`), not a quote, unless that word is a Python string prefix (`f'`, `rb'`).
 */
/** A Python string prefix (`f`, `r`, `b`, `rb`, ...) that starts a word: the `'` after it opens a string. */
const STRING_PREFIX = /(?:^|[^\w])[rRbBfFuU]{1,2}$/;

function insideString(line: string, at: number): boolean {
  let open = "";
  for (let i = 0; i < at; i++) {
    const c = line[i];
    if (open) {
      if (c === "\\") i++;
      else if (c === open) open = "";
    } else if (c === '"' || c === "\x60") open = c;
    else if (c === "'" && (!/[\w&<]/.test(line[i - 1] ?? "") || STRING_PREFIX.test(line.slice(Math.max(0, i - 3), i)))) open = c;
  }
  return open !== "";
}

/** A line with an `if` whose condition names a log level, or that gates on a debug flag with `&&` or the environment. */
function isLevelGuard(line: string): boolean {
  if (OTHER_GUARD.test(line)) return true;
  let seen = 0;
  for (const m of line.matchAll(/\bif\b/g)) {
    if (seen++ >= MAX_IFS) break;
    if (insideString(line, m.index)) continue;
    if (GUARD_WORD.test(conditionAfter(line, m.index))) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "per-item-work",
  title: "I/O in a loop and diagnostics built on every call",
  text: TEXT,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = codeLines(addedLines);
    if (lines.every((line) => line === "")) return false;

    // A level guard covers the lines indented deeper than it; the first line back at its depth ends it.
    let guardIndent = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line === "") continue;
      const indent = indentOf(line);
      const guardLine = isLevelGuard(line);
      if (guardIndent >= 0 && indent <= guardIndent && !guardLine) guardIndent = -1;
      if (guardLine) guardIndent = indent;
      if (ASYNC_CALLBACK.test(line)) return true;
      if (LOOP_HEADER.test(line)) {
        if (isIo(line)) return true;
        // The body ends at the first line back at the header's depth (a closing brace, a dedent).
        for (let j = i + 1; j < lines.length && j <= i + WINDOW; j++) {
          const body = lines[j]!;
          if (body === "") continue;
          if (indentOf(body) <= indent) break;
          if (isIo(body)) return true;
        }
      }
      const guarded = guardLine || guardIndent >= 0;
      if (!guarded && ((DEBUG_LOG.test(line) && EAGER_ARG.test(line)) || DIAG_VAR.test(line))) return true;
    }
    return false;
  },
};
