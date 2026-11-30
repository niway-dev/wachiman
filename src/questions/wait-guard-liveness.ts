import type { DataPathQuestion } from "./types";

/**
 * "A wait until something is ready, with no way out": a new early return, skip or blocking receive
 * that holds work back until a load, a config, a connection or a navigation state is ready. The
 * model checks that the guard works when the value arrives and does not ask what happens when it
 * never does (the request fails and the value stays null, so the saved action never runs), nor
 * whether the other conditions checked before the wait still hold after it. FLOW_QUESTIONS item 6
 * asks about a call that fails; this asks about a guard whose input never arrives.
 *
 * Trigger (all pure regex over lines; no I/O), over one non-test source file, comments aside from
 * the wording check:
 *
 * - Rule A, a guard that exits: an added `if (...) return` or `continue` (Go: `if ... {` with the
 *   exit on the next line), not returning JSX, that either negates a readiness flag in its
 *   condition (`!ready`, `!loaded`, `!configResolved`, `hydrated === false`; `if (t.isResolved)
 *   continue` is the opposite and does not count) or has wait wording on its own line or in the
 *   comment line right above ("wait for", "until", "not yet", "first load", "once ... is ready").
 * - Rule B, a blocking wait: an added bare receive from a readiness channel (`<-s.ready`), a
 *   `cond.Wait()`, or an `await` of a readiness promise (`await whenReady()`, `await this.ready`).
 *
 * It stays off: a loading flag that renders a spinner (`if (loading) return <Spinner />`); an exit
 * guard on a null or empty value with no readiness name and no wait wording (the common
 * `if (!x) return`); receives inside a `select` (a `case <-ready:` has other arms); tests and stories.
 */

/** Added lines longer than this are generated or minified; they are skipped. */
const MAX_LINE = 500;

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|go)$/i;
const GO_FILE = /\.go$/i;
const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.[a-z]+$|_test\.go$|(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|fixtures?|e2e|mocks?|stories)\/)/i;
const COMMENT_ONLY = /^\s*(?:\/\/|\/\*|\*|#)/;

const READY_WORD = String.raw`[\w.?]*(?:[Rr]eady|[Ll]oaded|[Rr]esolved|[Hh]ydrated|[Ii]nitiali[sz]ed|[Ss]ettled)\b`;
/** The flag is negated: the guard exits while the thing is NOT ready (`!ready`, `loaded === false`). */
const NOT_READY = new RegExp(String.raw`!\s*${READY_WORD}|\b${READY_WORD}\s*(?:===?|:=)\s*false\b|\bnot\s+${READY_WORD}`);
const WAIT_WORDING =
  /\bwait(?:s|ing)?\s+(?:for|until|on)\b|\buntil\b|\bnot\s+yet\b|\b(?:isn't|hasn't|haven't|not)\s+(?:ready|loaded|resolved|arrived)\b|\bfirst\s+load\b|\bonce\s+(?:\w+\s+){0,3}(?:is|are|has|have)\s+(?:ready|loaded|resolved|available|known)\b/i;

/** A guard that returns JSX (`return <Spinner />` or `return (` opening multi-line JSX) renders a spinner. */
const GUARD_JS = /\bif\s*\((.*)\)\s*(?:\{\s*)?(?:return|continue)\b(?!\s*(?:<|\(\s*(?:<|$)))/;
const GUARD_GO_OPEN = /^\s*if\b(.*)\{\s*$/;
const GO_EXIT = /^\s*(?:return|continue)\b/;

const BLOCKING_WAIT =
  /^\s*<-\s*[\w.()]*(?:[Rr]eady|[Ss]tarted|[Ll]oaded|[Ii]nit\w*|[Ss]ettled)\w*\s*$|\b\w*[Cc]ond\.Wait\(\s*\)|\bawait\s+(?:this\.)?(?:\w+\.)?(?:\w*(?:[Ww]hen|[Ww]ait|[Uu]ntil)\w*(?:Ready|Loaded|Resolved|Initiali[sz]ed|Started)\w*\(|ready\b)/;

/** The condition text of an exiting guard on line `i`, or undefined when the line is not one. */
function guardCondition(lines: string[], i: number, go: boolean): string | undefined {
  const line = lines[i]!;
  if (go) {
    const open = GUARD_GO_OPEN.exec(line)?.[1];
    return open !== undefined && GO_EXIT.test(lines[i + 1] ?? "") ? open : undefined;
  }
  return GUARD_JS.exec(line)?.[1];
}

function applies(addedLines: string[], filename: string): boolean {
  if (!SOURCE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
  const go = GO_FILE.test(filename);
  const lines = addedLines.map((l) => (l.length > MAX_LINE ? "" : l));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!COMMENT_ONLY.test(line) && BLOCKING_WAIT.test(line)) return true;
    const condition = COMMENT_ONLY.test(line) ? undefined : guardCondition(lines, i, go);
    if (condition === undefined) continue;
    if (NOT_READY.test(condition)) return true;
    // Wording counts on the guard's own line (a trailing comment) or in a comment line right above it.
    const above = lines[i - 1];
    const comment = above !== undefined && COMMENT_ONLY.test(above) ? above : "";
    if (WAIT_WORDING.test(`${comment}\n${line}`)) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "wait-guard-liveness",
  title: "A wait that may never end",
  text:
    "For each new guard or wait that holds work back until something is ready (a first load, a " +
    "resolved config, a connection, a navigation state), ask what happens if that thing never " +
    "arrives: the request fails, the value stays null, the user never grants it. What does the user " +
    "or caller see (a blank screen, a hung call, a saved action that never runs), and is there a " +
    "timeout, error path or fallback that ends the wait? When the wait does end, are the conditions " +
    "checked before it still true, and does the guard run again when its input changes or only once? " +
    "Answer from the code and cite the lines.",
  applies,
};
