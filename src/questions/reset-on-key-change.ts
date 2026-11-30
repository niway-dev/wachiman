import type { DataPathQuestion } from "./types";

/**
 * "State reset because a key changed, with a field left behind": the code switches to another host,
 * project, harness, session or mode and clears some of the state that depended on the old one. The
 * model checks the fields the diff resets and does not list the fields keyed by the same value
 * that it does not reset (a models list cleared, a skills list kept). The diff shows only the
 * resets, so the question tells the model to go and count the rest.
 *
 * Trigger (all pure regex over lines; no I/O), over one non-test source file, comments ignored:
 * at least two distinct reset statements (an empty or initial value assigned or set, a `clear`) that
 * belong to a key change, in one of two shapes:
 *
 * - a change check: an `if` whose condition compares two values with `!==`, `!=` or a
 *   `changed`-style name, followed within BLOCK added lines by the resets (Go: `if s.host != host {`
 *   then `s.models = nil` and `s.options = nil`);
 * - a React effect whose dependency list is not empty and whose body, in the BLOCK lines before
 *   the closing `}, [deps])`, holds the resets (`setModels([])`, `setOptions([])`).
 *
 * It stays off: a single reset (`useEffect(() => setPage(0), [query])` is the idiom, and the
 * missed field is not visible from one), resets with no key change near them (a `finally` block,
 * a form's reset button), effects with an empty dependency list (run once, nothing changed), tests
 * and stories.
 */

/** How many added lines the resets may span after a change check, or before an effect's end. */
const BLOCK = 10;
/** Resets needed to look like "state of a key" rather than one field being cleared. */
const MIN_RESETS = 2;
/** Added lines longer than this are generated or minified; they are skipped. */
const MAX_LINE = 500;

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|go)$/i;
const GO_FILE = /\.go$/i;
const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.[a-z]+$|_test\.go$|(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|fixtures?|e2e|mocks?|stories)\/)/i;
const COMMENT_ONLY = /^\s*(?:\/\/|\/\*|\*|#)/;

/** `!= nil`, `!== null` and `!= undefined` test presence, not a key change. */
const PRESENCE_TEST = /!==?\s*(?:nil|null|undefined)\b/g;
const CHANGE_CHECK_JS = /\bif\s*\(.*(?:!==|!=|\b\w*[Cc]hanged\b)/;
const CHANGE_CHECK_GO = /^\s*(?:\}\s*else\s*)?if\b.*(?:!=|\b\w*[Cc]hanged\b).*\{\s*$/;
const EFFECT_END = /^\s*\}\s*,\s*\[\s*[^\]\s][^\]]*\]\s*\)/;
const EFFECT_START = /\buse(?:Layout)?Effect\s*\(/;

const EMPTY_JS =
  String.raw`(?:\[\]|null|undefined|\{\}|""|''|` + "``" + String.raw`|0|false|new\s+(?:Map|Set)\(\s*\)|initial\w*|default\w*|EMPTY\w*)`;
/** `setModels([])`, `setSelected(null)`, `cache.clear()`, `this.models = []`, `ref.current = null`. */
const RESET_JS = new RegExp(
  String.raw`\bset[A-Z]\w*\(\s*${EMPTY_JS}\s*\)|\.clear\(\s*\)|^\s*(?:this\.)?[\w$.]+\s*=\s*${EMPTY_JS}\s*;?\s*$`,
);
/** `s.models = nil`, `s.name = ""`, `s.index = map[string]int{}`, `s.items = s.items[:0]`, `clear(s.cache)`. */
const RESET_GO = /^\s*[\w.]+\s*=\s*(?:nil|""|0|false|\w+\{\}|\[\]\w+\{\}|map\[[^\]]+\][\w.*[\]]+\{\}|[\w.]+\[:0\])\s*$|\bclear\(/;

/** Distinct reset statements: the same line twice (`x.value = 0` before and after) is one field. */
function resetCount(lines: string[], from: number, to: number, go: boolean): number {
  const reset = go ? RESET_GO : RESET_JS;
  const distinct = new Set<string>();
  for (let i = Math.max(0, from); i < Math.min(lines.length, to); i++) {
    if (reset.test(lines[i]!)) distinct.add(lines[i]!.trim());
  }
  return distinct.size;
}

function applies(addedLines: string[], filename: string): boolean {
  if (!SOURCE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
  const lines = addedLines.map((l) => (l.length > MAX_LINE || COMMENT_ONLY.test(l) ? "" : l));
  const go = GO_FILE.test(filename);
  const check = go ? CHANGE_CHECK_GO : CHANGE_CHECK_JS;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (check.test(line.replace(PRESENCE_TEST, "")) && resetCount(lines, i + 1, i + 1 + BLOCK, go) >= MIN_RESETS) return true;
    if (!go && EFFECT_END.test(line)) {
      const from = i - BLOCK;
      const start = lines.slice(Math.max(0, from), i).some((l) => EFFECT_START.test(l));
      if (start && resetCount(lines, from, i, false) >= MIN_RESETS) return true;
    }
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "reset-on-key-change",
  title: "Every field keyed by the value that changed",
  text:
    "For each place these lines reset state because a key, mode or identity changed (another host, " +
    "project, harness, session, user or tab), list every state variable, ref, cache and in-flight " +
    "request that is keyed by or derived from that value, including ones declared elsewhere in the " +
    "file or in a hook it calls. Is each one reset, re-keyed, or left alone on purpose? Find one that " +
    "keeps the old key's value and say what the user sees after the switch (a list from the previous " +
    "host, a stale selection). Does the reset also run when the key is first set, or when it is " +
    "assigned directly instead of compared? Answer from the code and cite the lines.",
  applies,
};
