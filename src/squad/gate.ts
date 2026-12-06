/**
 * Layer 1 of the lead squad's clean-pull-request gate: a pure, deterministic check that runs after `patrol` and
 * before any lead call. It costs nothing. The lead runs only when the change shows at least one structural risk
 * signal that `patrol` could not settle on its own; a change with none (documentation, tests, copy, a small
 * refactor, plain CRUD) never reaches the lead, so a clean pull request pays nothing extra.
 *
 * Every signal is computed from the diff, the context graph and what `patrol` returned, never from a model.
 * The module imports only types from the engine: the engine imports it.
 */
import type { Contract } from "../contracts";
import type { ContextGraph, SymbolFact } from "../context-graph/build";
import type { FileKind, ReviewFile } from "../engine";
import type { DataPathQuestion } from "../questions/types";

/** Below this many changed production lines only the graph, the contracts and the questions can send the lead: a word match alone cannot. */
export const SMALL_CHANGE_LINES = 20;

/** At or above this many changed production lines the change is large enough to run the lead on its own. */
export const LARGE_CHANGE_LINES = 150;

/** A name that deletes, closes or completes something: a caller that guards it is a sibling worth reading. */
const DESTRUCTIVE_NAME =
  /^(?:[Dd]elete|[Cc]lear|[Cc]omplete|[Rr]eset|[Rr]emove|[Dd]rop|[Cc]lose|[Dd]estroy|[Pp]urge|[Cc]ancel|[Aa]bort|DELETE|CLEAR|COMPLETE|RESET|REMOVE|DROP|CLOSE|DESTROY|PURGE|CANCEL|ABORT)(?![a-z])/;

/** The words with which a closed `patrol` contract admits a window, a race or a silent loss. */
const WINDOW_LANGUAGE = /\b(brief|narrow|window|race|best-effort|silently)\b/i;

/** Tokens that show a parser, a regular expression or a branch over a state in the added lines: any one is a signal. */
const STRONG_TOKEN = /\bRegExp\b|\.match\(|\.exec\(|\bswitch\s*\(|\.test\(|(^|[=(,:\s])\/[^/\s*][^/\n]*\/[dgimsuvy]*[.;,)\s]/;

/** Tokens that name a state machine only when they come in numbers: one `status` field is not one. */
const WEAK_TOKEN = /\b(state|status|stage)\b/i;

/** How many added lines of one file must carry a weak token before the file counts as a state machine. */
const WEAK_TOKEN_LINES = 3;

/** What `patrol` returned that the gate reads. */
export interface PatrolOutcome {
  contracts?: readonly Contract[];
}

/** The new-side lines a unified-diff patch adds, without the leading "+" and without the "+++" header. */
function addedLines(patch: string | undefined): string[] {
  if (!patch) return [];
  return patch
    .split("\n")
    .filter((row) => row.startsWith("+") && !row.startsWith("+++"))
    .map((row) => row.slice(1));
}

/** The contract's own words, joined, for the window language check. */
const contractText = (c: Contract) =>
  [c.action, c.before_after, c.visible_effect, c.failure_mode, c.open_question].filter((t): t is string => typeof t === "string").join(" ");

const isMethod = (s: SymbolFact) => s.kind === "method";

/** Signals the context graph shows. Only the symbols of production files count. */
function graphSignals(graph: ContextGraph | undefined, production: ReadonlySet<string>): string[] {
  if (!graph) return [];
  const signals: string[] = [];
  for (const symbol of graph.symbols) {
    if (!production.has(symbol.file)) continue;
    if (isMethod(symbol) && symbol.receiver) {
      for (const field of symbol.receiver.fields) {
        const lock = field.lock;
        if (lock && lock.changedHolds === null && lock.heldBy.length > 0) {
          const holders = lock.heldBy.map((h) => h.method);
          signals.push(
            `unheld lock: ${symbol.name} (${symbol.file}:${symbol.startLine}) does not hold \`${field.name}\`, which ${holders.length} method${holders.length === 1 ? "" : "s"} hold: ${holders.slice(0, 3).join(", ")}${holders.length > 3 ? ", ..." : ""}`,
          );
        }
      }
    }
    if (DESTRUCTIVE_NAME.test(symbol.name)) {
      const callers = symbol.callers.shown.filter((c) => !c.test && c.file !== symbol.file);
      if (callers.length > 0) {
        const where = callers
          .slice(0, 3)
          .map((c) => `${c.file}:${c.line}`)
          .join(", ");
        signals.push(`outside callers of a destructive change: ${symbol.name} is called from ${where}`);
      }
    }
  }
  return signals;
}

/** Signals `patrol`'s contracts show: a question it could not close, or an answer that admits a window or a loss. */
function contractSignals(contracts: readonly Contract[] | undefined): string[] {
  const signals: string[] = [];
  for (const c of contracts ?? []) {
    if (c.status === "open") signals.push(`open contract: ${c.action} (${c.location})`);
    else if (WINDOW_LANGUAGE.test(contractText(c))) signals.push(`closed contract with window language: ${c.action} (${c.location})`);
  }
  return signals;
}

/** Signals the added production lines show: a regular expression, a parser step, a state machine. */
function tokenSignals(files: readonly ReviewFile[]): string[] {
  const signals: string[] = [];
  for (const file of files) {
    const added = addedLines(file.patch);
    if (added.some((line) => STRONG_TOKEN.test(line))) {
      signals.push(`parser or pattern code in ${file.filename}`);
      continue;
    }
    if (added.filter((line) => WEAK_TOKEN.test(line)).length >= WEAK_TOKEN_LINES) signals.push(`state handling in ${file.filename}`);
  }
  return signals;
}

/**
 * Whether the lead may run for this change, and why. `signals` is empty exactly when `run` is false, and each entry
 * is one line the lead's prompt quotes. `kindOf` is the engine's `fileKind`, passed in so this module does not import it.
 *
 * Order of the checks: no production file at all (documentation, tests, translations, styles, generated output) stops
 * here; then every structural signal is collected, and a change with none stops, however many lines it touches below
 * `LARGE_CHANGE_LINES`.
 */
export function shouldRunLead(
  files: readonly ReviewFile[],
  graph: ContextGraph | undefined,
  patrol: PatrolOutcome,
  questions: readonly DataPathQuestion[],
  kindOf: (path: string) => FileKind,
): { run: boolean; signals: string[] } {
  const production = files.filter((f) => kindOf(f.filename) === "code");
  if (production.length === 0) return { run: false, signals: [] };
  const changedLines = production.reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const signals = [
    ...graphSignals(graph, new Set(production.map((f) => f.filename))),
    ...contractSignals(patrol.contracts),
    ...questions.map((q) => `data-path question fired: ${q.id}`),
    // A word match on a handful of lines is not evidence of a parser: below the small-change line it is not asked.
    ...(changedLines >= SMALL_CHANGE_LINES ? tokenSignals(production) : []),
    ...(changedLines >= LARGE_CHANGE_LINES ? [`large change: ${changedLines} production lines`] : []),
  ];
  return { run: signals.length > 0, signals };
}
