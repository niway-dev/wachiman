import type { DataPathQuestion } from "./types";

/**
 * Pattern: a read error treated as "empty", then written back. A `catch` (or `.catch(() => …)`)
 * around a file or store read returns a default (empty map, `{}`, `[]`, a fresh store) while the
 * same value is persisted elsewhere. "Missing" (ENOENT) and "present but unreadable" (EACCES, EIO,
 * EBUSY, a cloud placeholder not downloaded, a lock) are different, and writing the empty default
 * over an unreadable file destroys the real data. Corrupt-JSON handling does not cover it.
 * Origin: kaipu-record #482, `MachineSettingsStore.open` (`catch { return store; }`).
 *
 * The trigger sees one file's added lines of one batch, so it is a regex over lines:
 *  1. a read call (`readFile`, `readJson`, `Bun.file(`, `getItem`, `loadX(`…) sits in a `try`
 *     whose `catch` returns, assigns an empty default, or does nothing but log; or on the same
 *     `.catch(() => …)` chain; and
 *  2. that catch does not rethrow, check an error code (ENOENT…), or return an error result; and
 *  3. the same added lines also call a write (`writeFile`, `atomicWriteFile`, `save…`, `this.write(`…).
 *
 * Test files never trigger it (see TEST_FILE).
 *
 * Trade-off for (3): the write must be in the same added lines, in any order. A catch added to an
 * existing store whose write is unchanged context is missed, which is the price of not sending
 * this question with every config loader that falls back to defaults and never writes. Widening
 * the trigger would need the file's unchanged lines, which `applies` does not receive.
 */

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
/**
 * Tests read and write fixtures on purpose. On the seven kaipu-record data PRs two of the four
 * firings were test files; the question is about production data paths, so they are excluded.
 */
const TEST_FILE = /(?:\.(?:test|spec)\.[a-z]+$|(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|fixtures?)\/)/i;

const READ = /\b(?:read[A-Za-z]*|load[A-Z][A-Za-z]*|getItem)\s*\(|\bBun\.file\s*\(|\b(?:fs|fsp|promises)\.[a-z]*[Rr]ead[A-Za-z]*\s*\(/;

const WRITE =
  /\b(?:write[A-Z]\w*|atomicWrite\w*|appendFile\w*|outputFile\w*|copyFile\w*|save[A-Z]?\w*|persist\w*|setItem)\s*\(|(?<![.\w])write\s*\(|\bBun\.write\s*\(|\b(?:this|self)\.(?:write|save|persist|flush|commit)\w*\s*\(/;

/** The author separated the cases, or the catch reports the failure instead of defaulting. */
const HANDLED =
  /\bthrow\b|\bENOENT\b|\bEACCES\b|\bEIO\b|\bEBUSY\b|\.code\b|\berrno\b|\bunreadable\b|\bNotFound\b|\breject\b|\bok\s*:\s*false\b|\b[Ee]rr\s*\(|\berror\s*:|\bnew\s+\w*Error\b/;

const EMPTY_DEFAULT = /=\s*(?:\{\s*\}|\[\s*\]|null\b|undefined\b|new\s+(?:Map|Set)\b|""|''|``)/;

/** Blank out whole-line and trailing `//` comments so prose never counts as code. */
function stripComments(line: string): string {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
  return line.replace(/(?:^|\s)\/\/.*$/, "");
}

// --- A small lexical scanner -------------------------------------------------------------------
// A logging call is removed by finding the `)` that closes it, and a parenthesis or quote inside a
// string, template, regex literal or comment must not count. This is a scanner for those shapes,
// not a parser: nothing else in the syntax is interpreted, and anything it cannot close is left
// alone, so a wrong guess keeps the text (the conservative answer: "handled").

type TokenKind = "space" | "word" | "punct" | "string" | "comment";
interface Token {
  kind: TokenKind;
  start: number;
  end: number;
}

/** A `/` after one of these punctuation characters begins a regex literal; after an operand it divides. */
const REGEX_AFTER_PUNCT = "(,=:[!&|?{};+-*%<>~^"; // `}` ends a block far more often than an object
/** A `/` after one of these keywords begins a regex literal too (`return /x/.test(s)`). */
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);
const WORD = /[A-Za-z0-9_$]+/y;
const SPACE = /\s+/y;

function matchAt(re: RegExp, text: string, i: number): number {
  re.lastIndex = i;
  const m = re.exec(text);
  return m ? i + m[0].length : -1;
}

/** End of the quoted string that opens at `i`; -1 when the line ends first. */
function endOfQuoted(text: string, i: number): number {
  const quote = text[i];
  for (let n = i + 1; n < text.length; n++) {
    if (text[n] === "\\") n++;
    else if (text[n] === quote) return n + 1;
    else if (text[n] === "\n") return -1;
  }
  return -1;
}

/** End of the template literal that opens at `i`. Its `${ }` holds code, which may nest templates. */
function endOfTemplate(text: string, i: number): number {
  for (let n = i + 1; n < text.length; n++) {
    if (text[n] === "\\") n++;
    else if (text[n] === "`") return n + 1;
    else if (text[n] === "$" && text[n + 1] === "{") {
      const close = endOfGroup(text, n + 2, "{", "}");
      if (close === -1) return -1;
      n = close - 1;
    }
  }
  return -1;
}

/** End of the regex literal (and its flags) that opens at `i`; -1 when the line ends first. */
function endOfRegex(text: string, i: number): number {
  let inClass = false;
  for (let n = i + 1; n < text.length; n++) {
    const c = text[n];
    if (c === "\n") return -1;
    if (c === "\\") n++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return matchAt(/[A-Za-z]*/y, text, n + 1);
  }
  return -1;
}

function regexCanFollow(prev: string): boolean {
  if (prev === "" || REGEX_AFTER_WORD.has(prev)) return true;
  return prev.length === 1 && REGEX_AFTER_PUNCT.includes(prev);
}

function readToken(text: string, i: number, prev: string): Token {
  const punct = (): Token => ({ kind: "punct", start: i, end: i + 1 });
  const ch = text[i];
  let end = matchAt(SPACE, text, i);
  if (end !== -1) return { kind: "space", start: i, end };
  end = matchAt(WORD, text, i);
  if (end !== -1) return { kind: "word", start: i, end };
  if (ch === "'" || ch === '"') end = endOfQuoted(text, i);
  else if (ch === "`") end = endOfTemplate(text, i);
  else if (ch === "/" && text[i + 1] === "/") {
    const eol = text.indexOf("\n", i);
    return { kind: "comment", start: i, end: eol === -1 ? text.length : eol };
  } else if (ch === "/" && text[i + 1] === "*") {
    const close = text.indexOf("*/", i + 2);
    return { kind: "comment", start: i, end: close === -1 ? text.length : close + 2 };
  } else if (ch === "/" && regexCanFollow(prev)) {
    end = endOfRegex(text, i);
  }
  return end === -1 ? punct() : { kind: "string", start: i, end };
}

/**
 * The tokens of `text` from `from`. `prev` is the last significant token (a word, a single
 * punctuation character, or `")"` after a literal, which is an operand), which is what tells a
 * regex literal from a division.
 */
function* tokens(text: string, from = 0): Generator<Token> {
  let prev = "";
  for (let i = from; i < text.length;) {
    const token = readToken(text, i, prev);
    if (token.kind === "word") prev = text.slice(token.start, token.end);
    else if (token.kind === "string") prev = ")";
    else if (token.kind === "punct") prev = text[token.start];
    yield token;
    i = token.end;
  }
}

/** Index just past the `close` that matches an `open` already consumed before `from`; -1 if none. */
function endOfGroup(text: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (const token of tokens(text, from)) {
    if (token.kind !== "punct") continue;
    const ch = text[token.start];
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return token.end;
  }
  return -1;
}

const LOG_RECEIVER = /\b(?:console|logger|log)$/;
const LOG_CALL = /\s*\.\s*[\w$]+\s*\(/y;
/** What precedes a logging call and belongs to it: `await this.deps.`, an optional chain, a `void`. */
const RECEIVER_PREFIX = /(?:\b(?:await|void)\s+)?(?:[\w$]+\s*\??\.\s*)*$/;

/**
 * `body` without its logging calls (`console.x(...)`, `logger.x(...)`, `log.x(...)`, with any
 * receiver in front and a trailing `;`) and without comments, so that neither counts as handling.
 * Strings stay, because `= ""` is a default. An unclosed call stays as it is.
 */
function removeLogging(body: string): string {
  let out = "";
  let skipTo = 0;
  for (const token of tokens(body)) {
    if (token.end <= skipTo) continue;
    if (token.kind === "comment") {
      out += " ";
      continue;
    }
    out += body.slice(token.start, token.end);
    if (token.kind !== "word" || !LOG_RECEIVER.test(out)) continue;
    const call = matchAt(LOG_CALL, body, token.end);
    const close = call === -1 ? -1 : endOfGroup(body, call, "(", ")");
    if (close === -1) continue;
    out = out.replace(LOG_RECEIVER, "").replace(RECEIVER_PREFIX, "");
    skipTo = close + matchAt(/\s*;?/y, body, close) - close;
  }
  return out;
}

/** Text from `start` of line `i` to the brace that closes the block opened at `start`. */
function blockBody(lines: string[], i: number, start: number): string {
  let depth = 0;
  let out = "";
  for (let n = i; n < Math.min(lines.length, i + 12); n++) {
    const text = n === i ? lines[n].slice(start) : lines[n];
    for (const ch of text) {
      if (ch === "{") {
        depth++;
        if (depth === 1) continue;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) return out;
      }
      if (depth >= 1) out += ch;
    }
    out += "\n";
  }
  return out;
}

/** True when a catch body falls back to a value instead of reporting the failure. */
function defaultsOnError(body: string, expression = false): boolean {
  // Logging is not handling: `logger.error({ error })` names the error and the value is still empty.
  const quiet = removeLogging(body);
  if (HANDLED.test(quiet)) return false;
  // `.catch(() => value)`: whatever the arrow evaluates to replaces the read, unless it exits.
  if (expression) return body.trim() !== "" && !/\b(?:exit|abort)\b/.test(quiet);
  const rest = quiet.replace(/[\s;{}]/g, "");
  return rest === "" || /\breturn\b/.test(quiet) || EMPTY_DEFAULT.test(quiet);
}

/** The lines that make up the try (or the call chain) a catch at line `c` belongs to. */
function guardedCode(lines: string[], c: number): string {
  let from = Math.max(0, c - 8);
  for (let n = c; n >= from; n--) {
    if (/\btry\s*\{/.test(lines[n])) {
      from = n;
      break;
    }
  }
  return lines.slice(from, c + 1).join("\n");
}

/** The lines of a method chain that ends on line `c`. */
function chainOf(lines: string[], c: number): string {
  let from = c;
  while (from > 0 && c - from < 4 && !/[;{}]\s*$/.test(lines[from - 1])) from--;
  return lines.slice(from, c + 1).join("\n");
}

function readFailureDefaults(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const block = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(line);
    if (block) {
      const open = line.indexOf("{", block.index);
      if (READ.test(guardedCode(lines, i)) && defaultsOnError(blockBody(lines, i, open))) {
        return true;
      }
    }
    const callback = /\.catch\s*\(\s*(?:\([^)]*\)|\w+)?\s*=>\s*/.exec(line);
    if (callback && READ.test(chainOf(lines, i))) {
      const after = callback.index + callback[0].length;
      if (line[after] === "{") {
        if (defaultsOnError(blockBody(lines, i, after))) return true;
      } else if (defaultsOnError(line.slice(after).replace(/\)\s*;?\s*$/, ""), true)) {
        return true;
      }
    }
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "read-error-as-empty",
  title: "An unreadable file treated as empty, then written back",
  text: `For each new or changed read of a file, store or cache whose value is written back later: does the failure handling tell a missing file (ENOENT: empty is right) from one that exists but cannot be read (EACCES, EIO, EBUSY, a cloud placeholder not yet downloaded, a lock, a timeout)? If a \`catch\` or \`.catch\` returns an empty default for every error, find the write that persists that value (an update, save or copy) and say what it overwrites. Unreadable must refuse or retry, never become the empty value. Handling corrupt JSON does not cover this. When it fails, report a finding naming the read, the write and the data lost.`,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = addedLines.map(stripComments);
    if (!lines.some((l) => WRITE.test(l))) return false;
    return readFailureDefaults(lines);
  },
};
