import type { DataPathQuestion } from "./types";

/**
 * "A guard on one path and not on its sibling": an enabled or disabled condition written twice
 * (a `disabled` prop and the handler behind it), or a fallback that answers differently from the
 * real thing (a web stub that returns an empty list next to one that throws). The model tends to
 * check the guard it was shown and never ask whether the sibling path applies the same one.
 * FLOW_QUESTIONS asks what a failing call returns; this asks whether two paths that should agree do.
 *
 * Trigger (all pure regex over lines; no I/O), over one non-test source file, comments ignored:
 *
 * - Rule A, JS/TS/JSX/TSX: an added `disabled={...}` whose expression is compound (at least two
 *   distinct identifiers joined by `&&`, `||`, `??` or a ternary) and an added `if (...)` guard
 *   that shares an identifier with that expression. Two conditions over the same names are
 *   exactly what can drift apart. A bare `disabled={busy}`, or a `disabled` prop with no guard
 *   on the same names in the added lines, does not count.
 * - Rule B, JS/TS and Go: a silent stub and a failing stub within WINDOW added lines. In JS/TS an
 *   object property whose function returns `[]`, `null`, `undefined`, `{}`, `""`, `false` or `0`
 *   beside one that throws or rejects. In Go a function whose whole body is `return nil` (or an
 *   empty value and a nil error) beside one whose whole body returns or panics with an error.
 *
 * It stays off: tests, mocks and stories; one stub kind without the other; a failing function with
 * a real body (a stub has one statement); and a `disabled` expression that is a single name.
 */

/** How many added lines apart two signals may be and still count as "in the same code". */
const WINDOW = 12;
/** Added lines longer than this are generated or minified; they are skipped. */
const MAX_LINE = 500;

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|go)$/i;
const GO_FILE = /\.go$/i;
const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.[a-z]+$|_test\.go$|(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|fixtures?|e2e|mocks?|stories)\/)/i;
const COMMENT_ONLY = /^\s*(?:\/\/|\/\*|\*|#)/;

const DISABLED_PROP = /\bdisabled=\{(.+?)\}(?=\s|\/?>|$)/;
const IF_GUARD = /\bif\s*\((.*)\)/;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** Words that are not a condition's own names: literals, keywords and wrappers. */
const NOT_A_NAME = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "typeof",
  "Boolean",
  "Number",
  "String",
  "this",
  "length",
  "current",
  "props",
  "event",
  "e",
  "if",
  "return",
  "const",
  "let",
  "new",
  "in",
  "of",
  "async",
  "await",
]);

function namesOf(expression: string): Set<string> {
  const names = new Set<string>();
  for (const word of expression.match(IDENTIFIER) ?? []) if (!NOT_A_NAME.has(word)) names.add(word);
  return names;
}

function isCompound(expression: string, names: Set<string>): boolean {
  return names.size >= 2 && /&&|\|\||\?\?|\s\?\s/.test(expression);
}

/** Rule A: a compound `disabled` expression and an `if` guard over some of the same names. */
function disabledAndGuard(lines: string[]): boolean {
  const disabled: Set<string>[] = [];
  lines.forEach((line) => {
    const m = DISABLED_PROP.exec(line);
    if (!m) return;
    const names = namesOf(m[1]!);
    if (isCompound(m[1]!, names)) disabled.push(names);
  });
  if (disabled.length === 0) return false;
  return lines.some((line) => {
    if (DISABLED_PROP.test(line)) return false;
    const m = IF_GUARD.exec(line);
    if (!m) return false;
    const guard = namesOf(m[1]!);
    return disabled.some((names) => [...names].some((name) => guard.has(name)));
  });
}

const EMPTY_VALUE = String.raw`(?:\[\]|null|undefined|\{\}|\(\{\}\)|""|''|false|0|Promise\.resolve\((?:\[\]|null|undefined|\{\})?\))`;
const SILENT_PROPERTY = new RegExp(String.raw`^\s*[\w$]+\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*${EMPTY_VALUE}\s*,?\s*$`);
const FAILING_PROPERTY = /^\s*[\w$]+\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:\{\s*throw\b|throw\b|Promise\.reject\()/;

const GO_FUNC_OPEN = /^\s*func\b.*\{\s*$/;
const GO_FUNC_ONE_LINE = /^\s*func\b.*\{\s*(return\b[^}]*)\}\s*$/;
const GO_SILENT_RETURN = /^return\b(?:\s*(?:nil|""|0|false|\w+\{\}|\[\]\w+\{\})\s*,?)*\s*$/;
const GO_FAILING_RETURN = /^(?:return\b.*(?:errors\.New|fmt\.Errorf|\bErr[A-Z]\w*|\berr\b)|panic\()/;

type StubKind = "silent" | "failing";

function goStubKind(body: string): StubKind | undefined {
  const t = body.trim();
  if (GO_SILENT_RETURN.test(t)) return "silent";
  if (GO_FAILING_RETURN.test(t)) return "failing";
  return undefined;
}

/** The kind of stub each added line starts, or undefined; a Go stub is marked on its `func` line. */
function stubKinds(lines: string[], go: boolean): (StubKind | undefined)[] {
  return lines.map((line, i) => {
    if (go) {
      const one = GO_FUNC_ONE_LINE.exec(line);
      if (one) return goStubKind(one[1]!);
      if (GO_FUNC_OPEN.test(line) && lines[i + 2]?.trim() === "}") return goStubKind(lines[i + 1]!);
      return undefined;
    }
    if (SILENT_PROPERTY.test(line)) return "silent";
    if (FAILING_PROPERTY.test(line)) return "failing";
    return undefined;
  });
}

/** Rule B: a silent stub and a failing stub within WINDOW added lines of each other. */
function siblingStubs(lines: string[], go: boolean): boolean {
  const kinds = stubKinds(lines, go);
  for (let i = 0; i < kinds.length; i++) {
    if (!kinds[i]) continue;
    for (let j = i + 1; j < kinds.length && j <= i + WINDOW; j++) {
      if (kinds[j] && kinds[j] !== kinds[i]) return true;
    }
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "guard-symmetry",
  title: "A guard on one path, none on its sibling",
  text:
    "Wherever these lines add a condition, guard or check, find its sibling and compare. Look for an " +
    "enabled or disabled expression and the handler it controls (a `disabled` prop and the function " +
    "behind the button, a key press or a drop target); two branches of one function where one filters " +
    "by owner, repository or tenant and the other does not; a fallback beside the real thing, such as " +
    "a stub that returns an empty result while its neighbour throws. Does each sibling apply the same " +
    "guard? Name one input or state where they disagree and what the user or caller sees. Answer from " +
    "the code and cite the lines.",
  applies(addedLines, filename) {
    if (!SOURCE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = addedLines.map((l) => (l.length > MAX_LINE || COMMENT_ONLY.test(l) ? "" : l));
    const go = GO_FILE.test(filename);
    if (!go && disabledAndGuard(lines)) return true;
    return siblingStubs(lines, go);
  },
};
