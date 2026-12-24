/**
 * A React hook whose dependency array is missing or looks incomplete (docs/features/review-questions.md,
 * "State questions").
 *
 * A cheap text heuristic, not a scope analysis: it reads a `useEffect`, `useLayoutEffect`, `useMemo`, `useCallback`,
 * `useImperativeHandle` or `useInsertionEffect` call whose closing parenthesis is among the added lines. It fires
 * when the call has no dependency array, or when the body reads a lower-case name that is not declared inside it, is
 * not called, is not a setter, ref, store hook or platform global, is not imported or declared at the margin of the
 * added lines, and is not in the array. A module-level value declared on an unchanged line looks the same as a prop,
 * so it can still fire on one.
 */
import { codeLines, maskLiterals } from "./source-lines";
import { isSource } from "./state-source";
import type { DataPathQuestion } from "./types";

const HOOK = /\b(?:useEffect|useLayoutEffect|useMemo|useCallback|useImperativeHandle|useInsertionEffect)\s*\(/g;
/** Bounds on the work for one file: hooks read, and characters read per call. */
const MAX_HOOKS = 20;
const MAX_CALL = 4000;

const IGNORED = new Set(
  (
    "abstract any arguments as asserts async await boolean break case catch class const continue debugger default delete do " +
    "else enum export extends false finally for from function get if implements import in infer instanceof interface is " +
    "keyof let never new null number object of private protected public readonly return satisfies set static string super " +
    "switch symbol this throw true try type typeof undefined unique unknown var void while with yield " +
    "window document console navigator localStorage sessionStorage globalThis process performance crypto location history " +
    "fetch setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame queueMicrotask " +
    "requestIdleCallback cancelIdleCallback dispatch t $"
  ).split(" "),
);

const NAME = /(?<![\w$.])[a-z_$][\w$]*/g;
const BINDINGS = [
  /\b(?:const|let|var|function)\s+([\w$]+)/g,
  /\b(?:const|let|var)\s*[[{]([^\]}=]*)[\]}]/g,
  /\(([^()]*)\)\s*(?::\s*[\w<>[\]|]+\s*)?=>/g,
  /(?<![\w$.])([\w$]+)\s*=>/g,
  /[(,]\s{0,4}([\w$]+)\??\s{0,4}:/g, // a typed parameter whose type holds parentheses
  /\b(?:function\s*[\w$]*|catch)\s*\(([^()]*)\)/g,
];

/** A name that is bound outside every component: an import, or a declaration at the margin. */
const MODULE_BINDINGS = [
  /^import\s+([^"'=]{0,300}?)\s+from\b/gm,
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|var|function)\s+([\w$]+)/gm,
];
const REGEX_LITERAL = /([(=,:|&!?]\s{0,4})\/(?![/*])(?:\\.|[^/\\\n]){1,200}\/[a-z]{0,8}/g;
const STRING = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;

const TEMPLATE = /\x60(?:\\.|[^\x60\\])*\x60/g;
const INTERPOLATION = /\$\{([^{}]*)\}/g;

const interpolated = (template: string) => `(${[...template.matchAll(INTERPOLATION)].map((m) => m[1]).join(" + ")})`;

/** `code` without its block comments, wherever on a line they start. An unclosed one is left. Linear. */
function withoutBlockComments(code: string): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const open = code.indexOf("/*", from);
    const close = open < 0 ? -1 : code.indexOf("*/", open + 2);
    if (close < 0) break;
    parts.push(code.slice(from, open), " ");
    from = close + 2;
  }
  parts.push(code.slice(from));
  return parts.join("");
}

/** Code with comments, string and regex literals blanked, keeping what a template literal interpolates. */
function readable(lines: readonly string[]): string {
  // Strings go first, so that a `/*` inside one does not open a comment.
  const unquoted = codeLines(lines).map((line) => line.replace(TEMPLATE, interpolated).replace(STRING, '""'));
  return withoutBlockComments(unquoted.join("\n"))
    .split("\n")
    .map((line) => maskLiterals(line).replace(REGEX_LITERAL, '$1""'))
    .join("\n");
}

/** The arguments of the call whose `(` is just before `from`, or undefined when it does not close in the added lines. */
function argumentsAt(code: string, from: number): string[] | undefined {
  const args: string[] = [];
  let depth = 0;
  let start = from;
  const end = Math.min(code.length, from + MAX_CALL);
  for (let i = from; i < end; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        if (c !== ")") return undefined;
        args.push(code.slice(start, i));
        return args.map((a) => a.trim()).filter((a) => a !== "");
      }
      depth--;
    } else if (c === "," && depth === 0) {
      args.push(code.slice(start, i));
      start = i + 1;
    }
  }
  return undefined;
}

function moduleNames(code: string): Set<string> {
  const out = new Set<string>();
  for (const binding of MODULE_BINDINGS)
    for (const m of code.matchAll(binding)) for (const name of m[1]!.matchAll(/[\w$]+/g)) out.add(name[0]);
  return out;
}

/** The names the body reads from outside itself and outside the module. */
function valuesRead(body: string, outer: ReadonlySet<string>): string[] {
  const code = body.replace(/\.\.\./g, " ").replace(/>[^<>{}()=;]*</g, "><");
  const local = new Set<string>();
  for (const binding of BINDINGS) for (const m of code.matchAll(binding)) for (const name of m[1]!.matchAll(/[\w$]+/g)) local.add(name[0]);
  const read: string[] = [];
  for (const m of code.matchAll(NAME)) {
    const name = m[0];
    if (IGNORED.has(name) || local.has(name) || outer.has(name) || /^(?:set|use)[A-Z]|^__|Ref$|^ref$/.test(name)) continue;
    const after = code.slice(m.index + name.length, m.index + name.length + 3).trimStart();
    const before = code.slice(Math.max(0, m.index - 3), m.index).trimEnd();
    if (after.startsWith("(") || after.startsWith("<")) continue; // called
    if (code.startsWith(".current", m.index + name.length)) continue; // a ref under another name
    if (/^=(?![=>])/.test(after)) continue; // assigned, or a JSX attribute
    if (after.startsWith(":") && /[{,]$|^$/.test(before)) continue; // an object key
    if (/<\/?$/.test(before)) continue; // a JSX tag
    read.push(name);
  }
  return read;
}

function applies(addedLines: string[], filename: string): boolean {
  if (!isSource(filename, /\.(?:tsx|jsx|ts)$/i)) return false;
  const code = readable(addedLines);
  const outer = moduleNames(code);
  let seen = 0;
  for (const hook of code.matchAll(HOOK)) {
    if (seen++ >= MAX_HOOKS) break;
    const args = argumentsAt(code, hook.index + hook[0].length);
    if (!args || args.length === 0) continue;
    const last = args[args.length - 1]!;
    if (args.length > 1 && !last.startsWith("[")) {
      // `useImperativeHandle(ref, create)` has no array; any other non-array last argument is an array held in a name.
      if (hook[0].startsWith("useImperativeHandle") && args.length === 2) return true;
      continue;
    }
    if (args.length === 1) {
      if (last.startsWith("[")) continue;
      return true;
    }
    const deps = new Set([...last.matchAll(NAME)].map((m) => m[0]));
    if (valuesRead(args.slice(0, -1).join(","), outer).some((name) => !deps.has(name))) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "hook-dependencies",
  title: "Hook dependencies: stale values and render loops",
  text: "For each React effect, memo or callback these lines add or change, list every prop, state or derived value its body reads and compare with its dependency array. For a missing one, say what stays stale after which user action. For a missing array, or a dependency that is a new object or function on every render, say whether it loops or re-subscribes, and whether the cleanup runs for the old value. Ignore setters, refs and module constants. Report a finding only with the sequence that shows the wrong value or the loop.",
  applies,
  escalates: false,
};
