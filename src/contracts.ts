/**
 * Contracts: the answers a batch gives to the flow questions (spec 2026-10-31, decisions 1 and 2;
 * ADR 0009). One entry per question: what a new action or call does, which existing path does the
 * same, how the result reaches the user, what happens when it fails, with `file:line` citations.
 *
 * The engine owns three checks and nothing else: the entry has the right shape, every citation
 * names a file that exists in the checked-out head with a line inside it, and a closed entry that
 * names a defect and calls it minor has a finding about it (`contractLapses`, which reads the
 * entry's prose for those words and nothing more). It never judges whether the answer is true; a
 * citation that does not resolve is a logged warning and `evidence_checked: false` on the entry,
 * which the review shows.
 *
 * This module does not import the engine (the engine imports it); rendering lives in the engine,
 * next to `neutralise`.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const CONTRACT_STATUSES = ["closed", "open"] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export interface Contract {
  /** The new user action, screen state or call into unchanged code the entry is about. */
  action: string;
  /** `path:line` where the action lives. */
  location: string;
  /** The existing path that does the same thing. */
  equivalent_path?: string;
  /** What that path does before and after, and whether the new path does the same. */
  before_after?: string;
  /** How the result reaches what the user sees. */
  visible_effect?: string;
  /** What happens when it rejects, times out, never delivers or the sender is not who is expected. */
  failure_mode?: string;
  status: ContractStatus;
  /** `path:line` or `path:from-to`, repository-relative, for every claim in the entry. */
  evidence: string[];
  /** What could not be answered from the files read; for `open` entries. */
  open_question?: string;
  /** Files that would answer `open_question`. */
  candidates?: string[];
  /**
   * Set by the engine, never by the model: whether every citation in `evidence` resolved in the
   * head. `false` also for a `closed` entry that cites nothing. Absent means "not checked".
   */
  evidence_checked?: boolean;
}

/**
 * Part of the batch output schema. Every property is required, as the existing schema does for
 * findings, because a provider's strict structured-output mode (Codex) rejects optional ones: the
 * fields that do not apply are an empty string or an empty array, and `parseContracts` turns them
 * back into absent.
 */
export const CONTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "action",
    "location",
    "equivalent_path",
    "before_after",
    "visible_effect",
    "failure_mode",
    "status",
    "evidence",
    "open_question",
    "candidates",
  ],
  properties: {
    action: { type: "string" },
    location: { type: "string" },
    equivalent_path: { type: "string" },
    before_after: { type: "string" },
    visible_effect: { type: "string" },
    failure_mode: { type: "string" },
    status: { enum: [...CONTRACT_STATUSES] },
    evidence: { type: "array", items: { type: "string" } },
    open_question: { type: "string" },
    candidates: { type: "array", items: { type: "string" } },
  },
} as const;

const OPTIONAL_TEXT = ["equivalent_path", "before_after", "visible_effect", "failure_mode", "open_question"] as const;

/**
 * The entries of a batch's `contracts` that have the right shape. A malformed entry is dropped
 * with a warning: one bad entry must not cost the batch's findings. A missing `contracts` (a
 * provider that ignored the schema, or a review from before it existed) is an empty list.
 */
export function parseContracts(raw: unknown, warn: (line: string) => void): Contract[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warn("The batch's contracts is not a list; ignored.");
    return [];
  }
  const out: Contract[] = [];
  for (const [i, item] of raw.entries()) {
    const problem = shapeProblem(item);
    if (problem) {
      warn(`Dropped contract #${i + 1}: ${problem}.`);
      continue;
    }
    const entry = item as Record<string, unknown>;
    const contract: Contract = {
      action: (entry.action as string).trim(),
      location: (entry.location as string).trim(),
      status: entry.status as ContractStatus,
      evidence: (entry.evidence as string[]).map((e) => e.trim()).filter(Boolean),
    };
    for (const key of OPTIONAL_TEXT) {
      const value = entry[key];
      if (typeof value === "string" && value.trim() !== "") contract[key] = value.trim();
    }
    if (Array.isArray(entry.candidates)) {
      const candidates = (entry.candidates as unknown[])
        .filter((c): c is string => typeof c === "string")
        .map((c) => c.trim())
        .filter(Boolean);
      if (candidates.length > 0) contract.candidates = candidates;
    }
    out.push(contract);
  }
  return out;
}

function shapeProblem(item: unknown): string | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return "not an object";
  const entry = item as Record<string, unknown>;
  for (const key of ["action", "location"] as const)
    if (typeof entry[key] !== "string" || (entry[key] as string).trim() === "") return `${key} is missing`;
  if (!(CONTRACT_STATUSES as readonly unknown[]).includes(entry.status))
    return `status is ${JSON.stringify(entry.status)}, not closed or open`;
  if (!Array.isArray(entry.evidence) || entry.evidence.some((e) => typeof e !== "string")) return "evidence is not a list of strings";
  for (const key of OPTIONAL_TEXT) if (entry[key] !== undefined && typeof entry[key] !== "string") return `${key} is not text`;
  if (entry.candidates !== undefined && !Array.isArray(entry.candidates)) return "candidates is not a list";
  return null;
}

/** How many lines the file at a repository-relative path has in the head, or null when it does not exist. */
export type LineCounter = (path: string) => number | null;

/** Files bigger than this are not read to count lines: a citation into one is not checked. */
const MAX_CITED_BYTES = 8 * 1024 * 1024;

/**
 * A `LineCounter` over the checked-out head at `repoDir`. A path that leaves the directory
 * (`..`, an absolute path elsewhere, a symlink pointing out) does not exist for it: the model
 * chooses these paths, and the engine must not read outside the head on its behalf.
 */
export function repoLineCounter(repoDir: string): LineCounter {
  const resolveFile = repoFileResolver(repoDir);
  return (path) => {
    const real = resolveFile(path);
    if (real === null) return null;
    try {
      if (statSync(real).size > MAX_CITED_BYTES) return Number.MAX_SAFE_INTEGER;
      return countLines(readFileSync(real, "utf8"));
    } catch {
      return null;
    }
  };
}

/**
 * The real path of a regular file inside `repoDir`, or null when the path is empty, absolute,
 * missing, not a file, or leaves the directory (`..`, a symlink pointing out). The model and
 * GitHub choose these paths; the engine must not read outside the head on their behalf.
 */
export function repoFileResolver(repoDir: string): (path: string) => string | null {
  let root: string;
  try {
    root = realpathSync(repoDir);
  } catch {
    return () => null;
  }
  return (path) => {
    if (path === "" || isAbsolute(path)) return null;
    try {
      const real = realpathSync(resolve(root, path));
      const rel = relative(root, real);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      return statSync(real).isFile() ? real : null;
    } catch {
      return null;
    }
  };
}

/** `a\nb\n` has 2 lines, `a\nb` has 2, an empty file has 0. */
export function countLines(text: string) {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** `src/a.ts:12` or `src/a.ts:12-30`; a path may itself hold colons only before the last one. */
const CITATION = /^(.+):(\d+)(?:-(\d+))?$/;

/** The problem with one citation, or null when it names an existing file and a line inside it. */
export function citationProblem(citation: string, lines: LineCounter): string | null {
  const match = citation.match(CITATION);
  if (!match) return `${citation} is not path:line`;
  const [, path, fromText, toText] = match;
  const from = Number(fromText);
  const to = toText === undefined ? from : Number(toText);
  if (from < 1 || to < from) return `${citation} is not a valid line range`;
  const count = lines(path);
  if (count === null) return `${path} does not exist in the head`;
  if (to > count) return `${citation} is past the end of ${path} (${count} lines)`;
  return null;
}

/**
 * Checks every citation of every entry and sets `evidence_checked`. Each failing entry is one
 * warning naming the problems; nothing else changes: the entry keeps its status and text.
 */
export function checkContracts(contracts: Contract[], lines: LineCounter, warn: (line: string) => void): Contract[] {
  return contracts.map((c) => {
    const problems = c.evidence.map((e) => citationProblem(e, lines)).filter((p): p is string => p !== null);
    if (c.status === "closed" && c.evidence.length === 0) problems.push("closed without a citation");
    if (problems.length > 0) warn(`Contract "${c.action}": evidence not verified: ${problems.join("; ")}.`);
    return { ...c, evidence_checked: problems.length === 0 };
  });
}

const rank = (c: Contract) => (c.status === "open" ? 2 : c.evidence_checked === false ? 1 : 0);

/**
 * One entry per action and location across batches. Two batches may reach the same place from
 * different parts: the better answer is kept, a closed entry whose citations resolved over a
 * closed one whose did not, over an open one; on a tie, the first.
 */
export function mergeContracts(contracts: Contract[]): Contract[] {
  const kept = new Map<string, Contract>();
  for (const c of contracts) {
    const key = `${c.action.toLowerCase().replace(/\s+/g, " ")}\u0000${c.location.toLowerCase()}`;
    const old = kept.get(key);
    if (!old || rank(c) < rank(old)) kept.set(key, c);
  }
  return [...kept.values()];
}

/** What one contract that dismissed its own defect looks like to the caller. */
export interface ContractLapse {
  contract: Contract;
  /** The sentences of the entry that name the defect, as the model wrote them. */
  defect: string;
  /** The sentence that waves that defect away; absent when the dismissing words sit in a sentence about something else. */
  dismissal: string | undefined;
}

/** A way state is lost, left inconsistent or an action dropped, as the model words it. */
const DEFECT =
  /\b(?:lost|loses|loss of|never (?!blocks?\b)\w+|no longer|stale|orphan\w*|inconsistent|dropped|drops|duplicates?|overwrit\w+|overwrites|silently|corrupt\w*|out of sync|stuck|leaks?|leaked|leaves? \S+(?: \S+){0,3} but|deletes (?:the|an?) entry|is not (?:returned|restored|saved|persisted|cleaned|released|delivered|shown)|are not (?:returned|restored|saved|persisted|cleaned|released|delivered|shown)|not (?:returned|restored|saved|persisted|delivered) to)\b/i;

/** The words with which the entry calls that defect unimportant. */
const DISMISSAL =
  /\b(?:brief|narrow|small|tiny|short|rare(?:ly)?|unlikely|improbable|negligible|acceptable|harmless|benign|minor|edge case|same as|pre-existing|no (?:data|state|input) is lost|nothing is lost)\b/i;

/** `No data is lost` says the opposite of a loss: it is removed before `DEFECT` reads a sentence. */
const NO_LOSS = /\b(?:no \w+(?: \w+)? (?:is|are) lost|nothing (?:is )?lost)\b/gi;

/** The prose fields of an entry, where a defect is named or waved away. */
const PROSE = ["before_after", "visible_effect", "failure_mode"] as const;

const sentencesOf = (text: string) =>
  text
    .split(/(?<=[.!?])\s+(?=[A-Z`"(])/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Words long enough to name the thing, so that a finding about the same thing shares one. */
const STOP = new Set(["which", "there", "their", "after", "before", "where", "while", "would", "could", "other", "again", "being"]);
const termsOf = (text: string) => {
  const words = text.toLowerCase().match(/[a-z_][a-z0-9_.]{5,}/g) ?? [];
  return new Set(words.map((w) => w.replace(/[.]+$/, "")).filter((w) => !STOP.has(w)));
};

/** The files an entry rests on: where it is, and every citation. */
function contractFiles(c: Contract) {
  const files = new Set<string>();
  for (const cite of [c.location, ...c.evidence]) {
    const m = cite.match(CITATION);
    if (m) files.add(m[1]);
  }
  return files;
}

/**
 * Closed contracts that describe a defect and wave it away, with no finding about it. An entry
 * qualifies when its text names a way state is lost or left inconsistent (`DEFECT`) and also calls
 * it brief, narrow, rare or the same as existing code (`DISMISSAL`): the model saw the defect and
 * decided not to file it. An entry that only describes a failure and its handling does not. A finding covers
 * the entry when it sits in a file the entry rests on and shares at least two of its defect's
 * distinctive words, so a finding about something else in the same file does not hide the lapse.
 * Open entries are already questions for the author.
 */
export function contractLapses(contracts: Contract[], findings: { path: string; title: string; body: string }[]): ContractLapse[] {
  const lapses: ContractLapse[] = [];
  for (const contract of contracts) {
    if (contract.status !== "closed") continue;
    const sentences = PROSE.flatMap((k) => sentencesOf(contract[k] ?? ""));
    const defect = sentences.filter((s) => DEFECT.test(s.replace(NO_LOSS, "")));
    const dismissals = sentences.filter((s) => DISMISSAL.test(s));
    if (defect.length === 0 || dismissals.length === 0) continue;
    const files = contractFiles(contract);
    const terms = termsOf(defect.join(" "));
    // The sentence quoted back is one about the defect: it is a defect sentence, sits right next to
    // one ("The window is brief."), or shares a word with them. With none, the question quotes the defect alone.
    const dismissal = dismissals.find((s) => {
      const i = sentences.indexOf(s);
      return defect.includes(s) || defect.includes(sentences[i - 1]) || [...termsOf(s)].some((t) => terms.has(t));
    });
    const covered = findings.some((f) => {
      if (!files.has(f.path)) return false;
      const theirs = termsOf(`${f.title} ${f.body}`);
      let shared = 0;
      for (const t of terms) if (theirs.has(t) && ++shared >= 2) return true;
      return false;
    });
    if (!covered) lapses.push({ contract, defect: defect.join(" "), dismissal });
  }
  return lapses;
}
