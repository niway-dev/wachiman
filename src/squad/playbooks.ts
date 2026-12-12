/**
 * The investigation playbooks of the squad: the four bug shapes K9 hunts (`between`, `outside`, `twice`, `settle`),
 * distilled so the lead can pick one per question and a specialist gets the checklist for exactly that shape.
 * K9's own units (`lenses.ts`) stay what they are for the `WACHIMAN_LENSES` research hook; this module only borrows their reasoning.
 */

export const PLAYBOOK_IDS = ["between", "outside", "twice", "settle", "spec", "omission"] as const;
export type PlaybookId = (typeof PLAYBOOK_IDS)[number];

/** What a task may name: one of the four, or `custom` when none fits. */
export const TASK_PLAYBOOKS = [...PLAYBOOK_IDS, "custom"] as const;
export type TaskPlaybook = (typeof TASK_PLAYBOOKS)[number];

export interface Playbook {
  id: PlaybookId;
  title: string;
  /** One line for the lead's library: when to pick it. */
  when: string;
  /** What a specialist walks through, one entry per step. */
  checklist: readonly string[];
}

export const PLAYBOOKS: readonly Playbook[] = [
  {
    id: "between",
    title: "Something happens between two steps",
    when: "two steps in sequence where the second relies on the first still holding: check then act, read then write, write one record then another, await then use.",
    checklist: [
      "Name the two steps and the state the second one relies on.",
      "Put something between them: a second call of the same code, another component or the outside world changing the same thing, the process stopping between two writes that are each saved alone, one async operation finishing before or after another, a callback arriving late or after the thing it belongs to was removed.",
      "Work out the state left behind and what the next reader of that state does with it.",
      'Answer "breaks" when the result is wrong: a duplicate action, a lost or leaked resource, a stale value over a newer one, an expected event treated as foreign, a hidden failure (such as logging an error while returning a success value to a caller).',
    ],
  },
  {
    id: "outside",
    title: "The outside answer is valid but not what the code assumes",
    when: "a value from outside the code: an HTTP response, a remote ref, a directory scan, a config or manifest, a user's path or name, a cache or a leftover local copy.",
    checklist: [
      "Name the outside value and what the code assumes about it.",
      "Try a valid answer that breaks the assumption: a redirect, move or rename so it describes another entity; a leftover local copy with the right name and stale content; two sources that derive the same key, so one hides the other; the same item in two roots, taken from one place by one part and from the other by another; one malformed field that drops everything else.",
      "Work out which entity the code ends up using or showing.",
      'Answer "breaks" when it is the wrong one, or something the user expects silently disappears.',
    ],
  },
  {
    id: "twice",
    title: "One rule in two places, and the paths nobody tries",
    when: "a rule, limit, permission or availability check enforced in two places; a feature path whose capability may be absent; a dialog, menu or flow that closes, cancels or fails.",
    checklist: [
      "Find both places that enforce the rule, or the path that needs a capability, or the flow that can close.",
      "Compute both checks with concrete numbers in the in-between states the change introduces (in flight, queued, being restored); a disagreement is a bug: one place accepts what the other rejects, or counts what the other does not.",
      "For a missing dependency or capability (no host API, unsupported environment, empty result, missing permission), check the user gets the real reason, not a silent empty or disabled state.",
      "For a dialog or flow, check where keyboard focus, selection and pending input are left after it closes, cancels or fails.",
    ],
  },
  {
    id: "settle",
    title: "Released or marked done too early",
    when: "code that deletes, clears, releases or marks done something that protects work in progress: a journal or outbox row, a retry marker, a lock or lease, a queue entry, a dirty or in-flight flag, a draft, a recovery state.",
    checklist: [
      "Write down what the record protects and what must be true before it may go.",
      'On every path that reaches the delete or the "done", check that the condition is proven there, not assumed (a call returned without error, a counter moved, a waiter returned).',
      "Check whether a crash, restart or failure between two steps can make the condition look true when the protected work was never published or finished; read the functions that set or derive the fields the condition relies on, even outside the diff.",
      "Compare sibling callers that release the same record (the context graph lists them): when two paths prove it differently, the weaker one is the suspect.",
      'Answer "breaks" when the record can go while the work it protects is unfinished or lost, so nothing will retry or recover it.',
    ],
  },
  {
    id: "spec",
    title: "Parser, regex or pure-logic edge case against its grammar",
    when: "a regex, parser, tokenizer, linkifier, formatter, sanitizer, validator, glob/path matcher or pure state reducer.",
    checklist: [
      "Name the external grammar, standard or contract the logic implements (CommonMark, RFC 3986 URLs, JSON, SQL, glob, semver, path/URL encoding, UTF-16/Unicode).",
      "Construct 5 to 8 concrete adversarial inputs for that grammar: multi-character delimiters (e.g. double backticks containing a single backtick), nested or escaped delimiters, trailing punctuation, empty/zero/whitespace strings, CRLF/Unicode boundaries, and repeated adjacent tokens.",
      "Trace every input character-by-character through BOTH the scanner/regex and any helper predicate (such as caret/cursor checks) to find disagreements between helpers or between observed output and spec-required behavior.",
      'Answer "breaks" when a concrete valid input produces wrong output, mis-parses delimiters, or behaves differently across two helpers for the same syntax.',
    ],
  },
  {
    id: "omission",
    title: "Forwarded option, reset or cleanup omitted on another path",
    when: "a new state field, cache, listener, flag or forwarded option whose lifecycle depends on existing reset/switch/cleanup paths or callers setting it.",
    checklist: [
      "Identify what new state, field, option or resource the change adds or forwards.",
      "Find every existing place that switches context, resets state, unmounts, cancels, shuts down or constructs the enclosing object/call (including untouched sibling files).",
      "Check whether any reset/cleanup path forgets to clear the new state, or whether a forwarded option/flag is never set by callers so the protective branch is dead code.",
      'Answer "breaks" when stale state leaks across context switches, or a guard/timeout/cleanup path is unreachable because callers never supply the option.',
    ],
  },
];

const byId = new Map<string, Playbook>(PLAYBOOKS.map((p) => [p.id, p]));

/** The playbook a task names, or undefined for `custom`, a missing name or a name that is not one. */
export function playbookOf(name: string | undefined): Playbook | undefined {
  return name === undefined ? undefined : byId.get(name);
}

/** The lead's library: one line per playbook. */
export function renderPlaybookLibrary(): string {
  return PLAYBOOKS.map((p) => `- \`${p.id}\` (${p.title}): ${p.when}`).join("\n");
}

/** The specialist's checklist for the playbook its task names, or an empty string for `custom`. */
export function renderPlaybookChecklist(name: string | undefined): string {
  const playbook = playbookOf(name);
  if (!playbook) return "";
  return `Playbook \`${playbook.id}\` (${playbook.title}). Walk it before you answer:\n${playbook.checklist.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
}
