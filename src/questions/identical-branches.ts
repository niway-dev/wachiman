/**
 * Code whose two sides cannot differ (docs/features/review-questions.md, "State questions"): an `if`/`else` or a
 * conditional expression with identical branches, a name compared with itself, or a condition tested twice in one
 * else-if chain. Read from the added lines alone, by text and indentation, so it expects formatted code. Only
 * languages whose comments `codeLines` reads correctly: a Rust `#[...]` or `#name` line would be blanked.
 */
import { codeLines, indentOf, maskLiterals } from "./source-lines";
import { isSource } from "./state-source";
import type { DataPathQuestion } from "./types";

const LANGUAGES = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|java|kt)$/i;
/** The most lines read on each side of an `else`. */
const MAX_BLOCK = 40;

const ELSE = /^\s*(?:\}\s*)?else\s*[{:]?\s*$/;
const BRANCH_HEADER = /^\s*(?:(?:\}\s*)?else\s+)?(?:if|unless)\b|^\s*(?:elif|elsif)\b/;
const IF = /^\s*(?:if|unless)\b(.*)$/;
const ELSE_IF = /^\s*(?:(?:\}\s*)?else\s+if|elif|elsif)\b(.*)$/;
const CHAIN_PART = /^\s*(?:\}|end\b|else\b|\{)/;

const OPERAND = String.raw`[A-Za-z_$@][\w$]*(?:\??\.[\w$]+)*`;
const COMPARISON = new RegExp(String.raw`(?<![\w$@.])(${OPERAND})\s*(?:===|!==|==|!=|<=|>=)\s*(${OPERAND})`, "g");
/** What may stand on either side of a whole comparison: anything else (a bit mask included) would bind tighter. */
const BEFORE_COMPARISON = /(?:^|&&|\|\||[(!?:=,{]|\b(?:if|elif|elsif|unless|while|return|and|or|not))$/;
const AFTER_COMPARISON = /^(?:$|&&|\|\||[)?;{:,}]|(?:and|or|then)\b)/;
/** A condition that binds a name: the same text later in the chain can test another value. */
const BINDS = /:=|;|\blet\s/;
const TERNARY = /\s\?\s+([^?:]{1,120}?)\s+:\s+/g;
const STRING = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60/g;

/** `line` with string contents hidden and positions kept, so a `?` or `:` inside a string is not read as one. */
const hideStrings = (line: string) => line.replace(STRING, (s) => `${s[0]}${"_".repeat(s.length - 2)}${s[0]}`);

function comparesItself(line: string): boolean {
  const code = maskLiterals(line);
  for (const m of code.matchAll(COMPARISON)) {
    if (m[1] !== m[2]) continue;
    if (BEFORE_COMPARISON.test(code.slice(0, m.index).trimEnd()) && AFTER_COMPARISON.test(code.slice(m.index + m[0].length).trimStart()))
      return true;
  }
  return false;
}

/** Where the false branch of a conditional expression that starts at `from` ends; -1 when it holds another `?`. */
function branchEnd(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth-- === 0) return i;
    } else if (depth === 0 && (c === ";" || c === ",")) return i;
    else if (depth === 0 && c === "?" && code[i + 1] !== ".") return -1;
  }
  return code.length;
}

const sameText = (a: string, b: string) => a.trim() !== "" && a.trim() === b.trim();

function identicalConditional(line: string, python: boolean): boolean {
  const code = hideStrings(line);
  if (python) {
    const otherwise = code.lastIndexOf(" else ");
    const when = otherwise < 0 ? -1 : code.lastIndexOf(" if ", otherwise);
    if (when < 0) return false;
    const assigned = code.lastIndexOf("= ", when);
    const returned = code.lastIndexOf("return ", when);
    const start = Math.max(assigned < 0 ? -1 : assigned + 2, returned < 0 ? -1 : returned + 7);
    return start >= 0 && sameText(line.slice(start, when), line.slice(otherwise + 6).replace(/[),;]\s*$/, ""));
  }
  for (const m of code.matchAll(TERNARY)) {
    const trueStart = m.index + m[0].indexOf(m[1]!);
    const falseStart = m.index + m[0].length;
    const falseEnd = branchEnd(code, falseStart);
    if (falseEnd >= 0 && sameText(line.slice(trueStart, trueStart + m[1]!.length), line.slice(falseStart, falseEnd))) return true;
  }
  return false;
}

/** A conditional expression a formatter wrapped: a line starting with `?` and the next with `:`. */
function identicalWrapped(line: string, next: string): boolean {
  const yes = /^\s*\?\s+(.*)$/.exec(line);
  const no = /^\s*:\s+(.*)$/.exec(next);
  return !!yes && !!no && sameText(yes[1]!, no[1]!.replace(/[;,]+\s*$/, ""));
}

/** The indices of the lines indented deeper than `indent`, walking from `from` by `step`, and where the walk stopped. */
function block(code: string[], from: number, step: 1 | -1, indent: number): { body: string[]; stop: number } {
  const body: string[] = [];
  let i = from;
  for (let read = 0; i >= 0 && i < code.length && read < MAX_BLOCK; i += step, read++) {
    const line = code[i]!;
    if (line.trim() === "") continue;
    if (indentOf(line) <= indent) break;
    body.push(line.trim());
  }
  return { body: step === 1 ? body : body.reverse(), stop: i };
}

/** The line of the `if` whose `else` is at `at`, when both branches hold the same code. */
function identicalElse(code: string[], at: number): number {
  const indent = indentOf(code[at]!);
  const before = block(code, at - 1, -1, indent);
  const header = code[before.stop];
  if (header === undefined || indentOf(header) !== indent || !BRANCH_HEADER.test(header)) return -1;
  const after = block(code, at + 1, 1, indent);
  return before.body.length > 0 && before.body.join("\n") === after.body.join("\n") ? before.stop : -1;
}

/** The condition written after `if` on one line, or "" when it carries on to the next line. */
function condition(rest: string, ruby: boolean): string {
  const text = rest.replace(/\s(?:\/\/|#\s).*$/, "").trim();
  const open = maskLiterals(text);
  const balanced = open.split("(").length === open.split(")").length;
  const ended = ruby ? !/(?:&&|\|\||\band|\bor|[,(+])$/.test(text) : /(?:[{:);]|\bthen)$/.test(text);
  if (!balanced || !ended) return "";
  return text
    .replace(/(?:\{|:|\bthen)$/, "")
    .trim()
    .replace(/^\((.*)\)$/, "$1")
    .trim();
}

/** Indices into `lines` where one of the patterns shows. */
function locate(lines: string[], filename: string): number[] {
  if (!isSource(filename, LANGUAGES)) return [];
  const ruby = filename.endsWith(".rb");
  const python = filename.endsWith(".py");
  const code = codeLines(lines);
  const found = new Set<number>();
  /** The conditions already tested by the else-if chain open at each indent. */
  const chains = new Map<number, Set<string>>();
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!;
    if (line.trim() === "") continue;
    if (comparesItself(line) || identicalConditional(line, python) || identicalWrapped(line, code[i + 1] ?? "")) found.add(i);
    if (ELSE.test(line)) {
      const header = identicalElse(code, i);
      if (header >= 0) found.add(header);
    }
    const indent = indentOf(line);
    for (const open of chains.keys()) if (open > indent) chains.delete(open);
    const elseIf = ELSE_IF.exec(line);
    const first = elseIf ? null : IF.exec(line);
    if (first) chains.set(indent, new Set([condition(first[1]!, ruby)]));
    else if (elseIf) {
      const tested = chains.get(indent);
      const text = condition(elseIf[1]!, ruby);
      if (BINDS.test(elseIf[1]!)) tested?.clear();
      else if (tested?.has(text) && text !== "") found.add(i);
      tested?.add(text);
    } else if (!CHAIN_PART.test(line)) chains.delete(indent);
  }
  return [...found].sort((a, b) => a - b);
}

export const QUESTION: DataPathQuestion = {
  id: "identical-branches",
  title: "Two sides that cannot differ",
  text: "The added lines hold identical if/else or conditional branches, a value compared with itself, or a condition tested twice in one else-if chain. Read each place and say which side was meant to differ (another variable, field, constant or case) and what the program does wrong today, or why the repetition is intended. Report a finding only when some input gets the wrong result or a branch can never run.",
  applies: (addedLines, filename) => locate(addedLines, filename).length > 0,
  locate,
  escalates: false,
};
