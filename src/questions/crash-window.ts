import type { DataPathQuestion } from "./types";

/**
 * "A restart between two writes": new code that persists state more than once in a flow, or that
 * saves the record just before or after an effect outside the process (power off, kill, send,
 * publish, charge). The model reads each save as correct on its own and does not stop the process
 * between them to ask what a restart reads. When it does see the window it calls it "narrow" and
 * files nothing, so the question says a narrow window with no repair is still the answer.
 * FLOW_QUESTIONS asks what a failing call leaves behind; this asks what a dead process leaves.
 *
 * Trigger (all pure regex over lines; no I/O), over one non-test, non-component source file
 * (.tsx and .jsx are where autosave and draft handlers live), comment lines ignored:
 *
 * - Rule A, two saves: the same save-like call (`save`, `persist`, `checkpoint`, `flush` and names
 *   built on them: `s.saveLocked()`, `persistState(...)`) appears on two added lines.
 * - Rule B, a save beside an outside effect: a save-like call within WINDOW added lines of an
 *   effect call (`shutdown`, `kill`, `terminate`, `destroy`, `publish`, `deploy`, `provision`,
 *   `powerOff`, `charge`, `refund`, `sendEmail`, `sendMessage`). Either order counts.
 *
 * It stays off: a single save with no effect near it; plain file writes (`writeFile`, `rename`)
 * with or without an effect near them, because a download-then-run script does exactly that and
 * a named save is the signal that a record of state exists; effects with no save near them;
 * `spawn`, which starts a local child and not an outside effect; tests; components.
 */

/** How many added lines apart a save and an outside effect may be and still count as one flow. */
const WINDOW = 25;
/** Added lines longer than this are generated or minified; they are skipped. */
const MAX_LINE = 500;

const SOURCE_FILE = /\.(?:[cm]?[jt]s|go)$/i;
const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.[a-z]+$|_test\.go$|(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|fixtures?|e2e|mocks?|stories)\/)/i;
const COMMENT_ONLY = /^\s*(?:\/\/|\/\*|\*|#)/;

/** The callee name of a save-like call: group 1 of `saveLocked(`, `persistState(`, `s.checkpoint(`. */
const SAVE_CALL = /\b((?:[sS]ave|[pP]ersist|[cC]heckpoint|[fF]lush)[A-Za-z]*)\s*\(/g;
/** A call that does something outside this process. */
const OUTSIDE_EFFECT =
  /\b(?:[sS]hutdown|[kK]ill|[tT]erminate|[dD]estroy|[pP]ublish|[dD]eploy|[pP]rovision|[pP]ower(?:Off|Down)|[cC]harge|[rR]efund|[sS]end(?:Email|Mail|Message))\w*\s*\(/;
/** Declarations of the save itself are not calls: `func (s *S) saveLocked() {`, `function save() {`. */
const DECLARATION =
  /^\s*(?:export\s+)?(?:async\s+)?(?:func\b|function\b)|^\s*(?:private\s+|public\s+|async\s+)*[\w$]+\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/;

function saveCallees(line: string): string[] {
  if (DECLARATION.test(line)) return [];
  return [...line.matchAll(SAVE_CALL)].map((m) => m[1]!);
}

function applies(addedLines: string[], filename: string): boolean {
  if (!SOURCE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
  const lines = addedLines.map((l) => (l.length > MAX_LINE || COMMENT_ONLY.test(l) ? "" : l));
  const seen = new Map<string, number>();
  const persists: number[] = [];
  const effects: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (OUTSIDE_EFFECT.test(line) && !DECLARATION.test(line)) effects.push(i);
    const callees = saveCallees(line);
    for (const callee of callees) {
      const previous = seen.get(callee);
      if (previous !== undefined && i - previous <= WINDOW) return true; // rule A
      seen.set(callee, i);
    }
    if (callees.length > 0) persists.push(i);
  }
  return persists.some((p) => effects.some((e) => Math.abs(e - p) <= WINDOW)); // rule B
}

export const QUESTION: DataPathQuestion = {
  id: "crash-window",
  title: "What a restart reads between two writes",
  text:
    "For each place these lines save state more than once, or save the record just before or after " +
    "an effect outside the process (a power off, a kill, a send, a publish), write the steps in order " +
    "and stop the process after each one. What does a restart read in between: a record that says " +
    "done for work that never ran, an effect with no record that it happened, a device or file no " +
    "one owns any more? Does startup or a sweeper repair each in-between state, including for the " +
    "fields this change adds? A narrow window that nothing repairs is still a finding. Answer from the " +
    "code and cite the lines.",
  applies,
};
