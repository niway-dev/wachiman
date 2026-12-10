/**
 * Memory candidates kept on the laptop (spec decisions 6 and 7). A candidate is an entry somebody
 * drafted, with the evidence for it. It lives under the Wachiman home, per repository, keyed like the
 * local history, and becomes repository memory only through `wachiman memory propose`.
 *
 * The id is the entry digest (`entryId`), so a candidate is the exact text the developer is shown:
 * `renderEntry` produces that text, `show` prints it and `propose` writes it. Evidence and the added
 * date are not part of the id, so evidence can grow without changing what was approved.
 *
 * Reactions and silence are never evidence; there is no source for them.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { UsageError } from "../config";
import { loopFiles, readVerdicts } from "../history/store";
import { entryId, isKind, parseMemoryFile, type MemoryKind } from "./entries";
import { matchesGlob } from "./load";

export const CANDIDATE_FORMAT = "wachiman.memory-candidate/1";

export type EvidenceSource = "instruction" | "judged" | "fixed" | "seed";
export const EVIDENCE_SOURCES: readonly EvidenceSource[] = ["instruction", "judged", "fixed", "seed"];

/**
 * What one `seed` evidence line names (docs/features/repository-memory.md): a file at the base commit, a pull request thread,
 * or, for an invariant only, a historical fix commit reachable from the base commit.
 */
export type SeedKind = "file" | "fixed" | "rejected" | "operator-instruction" | "instruction" | "fix-commit";
export const SEED_KINDS: readonly SeedKind[] = ["file", "fixed", "rejected", "operator-instruction", "instruction", "fix-commit"];
/** What the conventions seed may cite: everything but a fix commit, which only the invariants seed reads. */
export const SEED_DRAFT_KINDS: readonly SeedKind[] = SEED_KINDS.filter((k) => k !== "fix-commit");
/** The seed kinds a pull request thread can carry, which `--seed-pr` accepts. */
export const SEED_PR_KINDS: readonly SeedKind[] = SEED_DRAFT_KINDS.filter((k) => k !== "file");

const SOURCE_LABEL: Record<Exclude<EvidenceSource, "seed">, string> = {
  instruction: "operator instruction",
  judged: "finding judged wrong or intentional",
  fixed: "finding fixed",
};

const SEED_LABEL: Record<SeedKind, string> = {
  file: "seed from a file",
  fixed: "seed from a fixed finding",
  rejected: "seed from a rejected finding",
  "operator-instruction": "seed from an operator instruction",
  instruction: "seed from an instruction",
  "fix-commit": "seed from a fix commit",
};

/** A fix supports only a convention (docs/features/repository-memory.md), whether the local loop or the seed saw it. */
const isFix = (e: Evidence) => e.source === "fixed" || (e.source === "seed" && e.seed === "fixed");
/** Evidence that is enough alone: an operator's instruction, or a file at the base commit (docs/features/repository-memory.md). */
const isEnoughAlone = (e: Evidence) =>
  e.source === "instruction" ||
  (e.source === "seed" && (e.seed === "file" || e.seed === "operator-instruction" || e.seed === "fix-commit"));
/** A fix commit backs an invariant only: it shows a bug the rule would have caught, not a style choice. */
const isFixCommit = (e: Evidence) => e.source === "seed" && e.seed === "fix-commit";

export interface Evidence {
  /** `YYYY-MM-DD`. */
  date: string;
  source: EvidenceSource;
  /** The pull request it came from, or else the branch (a laptop review has no pull request number). */
  pr?: number;
  branch?: string;
  /** The kind of a `seed` item; `file` items name `file` instead of a pull request. */
  seed?: SeedKind;
  file?: string;
  /** The abbreviated hash of the fix commit a `fix-commit` item names. */
  commit?: string;
  /** An agent wrote the reply or the instruction on the owner's behalf (spec open question 1). */
  agent: boolean;
  /** The local history id of the finding, for `judged` and `fixed`. Never written into the repository. */
  finding?: string;
  /**
   * The evidence line verbatim, for an entry that already exists as text (one read back from personal
   * memory by `propose --from-personal`). Never stored in a candidate file.
   */
  text?: string;
}

export interface Candidate {
  format: typeof CANDIDATE_FORMAT;
  id: string;
  title: string;
  kind: MemoryKind;
  scope: string;
  rule: string;
  why: string;
  holdsWhile?: string;
  /** `YYYY-MM-DD` of the first sighting; it is the entry's `added` line. */
  added: string;
  evidence: Evidence[];
  /** Sent to the team's memory pull request. */
  proposed?: { at: string };
  /** Kept in personal memory only; the team never received it. */
  personal?: { at: string };
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
export const today = (now: Date = new Date()) => now.toISOString().slice(0, 10);

const refKey = (e: Evidence) =>
  e.commit !== undefined
    ? `commit:${e.commit}`
    : e.file !== undefined
      ? `file:${e.file}`
      : e.pr !== undefined
        ? `pr:${e.pr}`
        : `branch:${e.branch ?? ""}`;
const evidenceKey = (e: Evidence) => `${e.source}|${e.seed ?? ""}|${refKey(e)}|${e.finding ?? ""}|${e.text ?? ""}`;

/** The evidence line as it is written in the entry. */
export function evidenceLine(e: Evidence): string {
  if (e.text !== undefined) return squash(e.text);
  const ref =
    e.commit !== undefined
      ? `commit ${squash(e.commit)}`
      : e.file !== undefined
        ? `file ${squash(e.file)}`
        : e.pr !== undefined
          ? `pull request ${e.pr}`
          : `branch ${squash(e.branch ?? "")}`;
  const label = e.source === "seed" ? SEED_LABEL[e.seed ?? "instruction"] : SOURCE_LABEL[e.source];
  return `${e.date} ${label}, ${ref}${e.agent ? ", written by an agent" : ""}`;
}

/**
 * The evidence `evidenceLine` wrote, read back; undefined for a line it did not write. `finding` is
 * never written into the repository, so it is never read back.
 */
export function parseEvidenceLine(line: string): Evidence | undefined {
  const labels: [EvidenceSource, SeedKind | undefined, string][] = [
    ...(Object.entries(SOURCE_LABEL) as [EvidenceSource, string][]).map(([source, label]): [EvidenceSource, undefined, string] => [
      source,
      undefined,
      label,
    ]),
    ...SEED_KINDS.map((kind): [EvidenceSource, SeedKind, string] => ["seed", kind, SEED_LABEL[kind]]),
  ];
  const m =
    /^(\d{4}-\d{2}-\d{2}) (.+?), (?:pull request ([1-9]\d*)|branch (.+?)|file (.+?)|commit ([0-9a-f]{7,40}))(, written by an agent)?$/.exec(
      line,
    );
  const found = labels.find(([, , label]) => label === m?.[2]);
  if (!m || !found) return undefined;
  const [source, seed] = found;
  if ((m[5] !== undefined) !== (seed === "file")) return undefined;
  if ((m[6] !== undefined) !== (seed === "fix-commit")) return undefined;
  if (seed !== undefined && seed !== "file" && seed !== "fix-commit" && m[3] === undefined) return undefined;
  const pr = m[3] !== undefined ? Number(m[3]) : undefined;
  if (pr !== undefined && !Number.isSafeInteger(pr)) return undefined;
  return {
    date: m[1],
    source,
    ...(seed ? { seed } : {}),
    agent: m[7] !== undefined,
    ...(m[6] !== undefined ? { commit: m[6] } : m[5] !== undefined ? { file: m[5] } : pr !== undefined ? { pr } : { branch: m[4] }),
  };
}

export interface EntryFields {
  kind: string;
  scope: string;
  rule: string;
  why: string;
  holdsWhile?: string;
  title?: string;
}

const MAX_TITLE = 80;
const defaultTitle = (rule: string) => {
  const t = squash(rule);
  return t.length <= MAX_TITLE ? t : `${t.slice(0, MAX_TITLE - 1).trimEnd()}…`;
};

/** The exact text of the entry: what `show` prints and `propose` writes. Ends with one newline. */
export function renderEntry(c: Candidate): string {
  const lines = [
    `### ${c.id} ${squash(c.title)}`,
    "",
    `- kind: ${c.kind}`,
    `- scope: ${squash(c.scope)}`,
    `- rule: ${squash(c.rule)}`,
    `- why: ${squash(c.why)}`,
    ...(c.holdsWhile ? [`- holds while: ${squash(c.holdsWhile)}`] : []),
    "- evidence:",
    ...c.evidence.map((e) => `  - ${evidenceLine(e)}`),
    `- added: ${c.added}`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Characters a terminal acts on or a reader cannot see: control characters (an escape sequence can
 * rewrite what `show` appears to print), zero-width, direction-changing and other format characters (category Cf, line and paragraph separators, variation selectors, filler characters). Whitespace is
 * already folded away by `squash`, so none of these is legitimate in an entry.
 */
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;

/** `text` with each such character replaced by U+FFFD, for untrusted text that is only printed. */
export const withoutUnsafeCharacters = (text: string): string => text.replace(new RegExp(UNSAFE_CHARACTER, "gu"), "\uFFFD");

/**
 * Why `c` cannot be shown and committed as the same bytes, or undefined when it can: a character the
 * terminal would interpret, an id that is not the digest of the fields, or text that does not read
 * back as exactly this one entry (the text `propose` writes is what `memory check` must accept).
 */
export function candidateProblem(c: Candidate): string | undefined {
  const texts: [string, string | undefined][] = [
    ["title", c.title],
    ["kind", c.kind],
    ["scope", c.scope],
    ["rule", c.rule],
    ["why", c.why],
    ["holds while", c.holdsWhile],
    ["added", c.added],
    ...c.evidence.flatMap((e, i): [string, string | undefined][] => [
      [`evidence ${i + 1} date`, e.date],
      [`evidence ${i + 1} branch`, e.branch],
      [`evidence ${i + 1} file`, e.file],
      [`evidence ${i + 1} text`, e.text],
    ]),
  ];
  for (const [name, value] of texts) {
    const bad = value === undefined ? undefined : UNSAFE_CHARACTER.exec(value);
    if (bad) {
      const code = (bad[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
      return `The ${name} holds the control or invisible character U+${code}, which a terminal would not show as written; remove it.`;
    }
  }
  const digest = entryId({ kind: c.kind, scope: c.scope, rule: c.rule, why: c.why, ...(c.holdsWhile ? { holdsWhile: c.holdsWhile } : {}) });
  if (digest !== c.id)
    return `The id ${c.id} is not the digest ${digest} of the entry's fields, so the text shown would not be the text recorded.`;
  const parsed = parseMemoryFile("index.md", renderEntry(c));
  if (parsed.problems.length > 0 || parsed.entries.length !== 1 || parsed.entries[0].id !== c.id) {
    return `The entry does not read back as one valid memory entry (${parsed.problems[0]?.message ?? "unreadable"}).`;
  }
  return undefined;
}

/** A new candidate from entry fields and its first evidence. Throws a `UsageError` for a field the format cannot carry. */
export function newCandidate(fields: EntryFields, first: Evidence, date: string): Candidate {
  const need = (name: string, value: string | undefined) => {
    if (value === undefined || squash(value) === "") throw new UsageError(`The entry needs a ${name}.`);
    return squash(value);
  };
  const kind = need("kind", fields.kind);
  if (!isKind(kind)) throw new UsageError(`kind must be "convention", "exception" or "invariant", got "${kind}".`);
  const scope = need("scope", fields.scope);
  const rule = need("rule", fields.rule);
  const why = need("why (the reason an owner gave)", fields.why);
  const holdsWhile = fields.holdsWhile !== undefined && squash(fields.holdsWhile) !== "" ? squash(fields.holdsWhile) : undefined;
  const id = entryId({ kind, scope, rule, why, ...(holdsWhile ? { holdsWhile } : {}) });
  const title = squash(fields.title ?? "") || defaultTitle(rule);
  const candidate: Candidate = {
    format: CANDIDATE_FORMAT,
    id,
    title,
    kind,
    scope,
    rule,
    why,
    ...(holdsWhile ? { holdsWhile } : {}),
    added: date,
    evidence: [first],
  };
  const problem = candidateProblem(candidate);
  if (problem) throw new UsageError(problem);
  return candidate;
}

/** `candidate` with `more` evidence added once: the same source, reference and finding is not counted twice. */
export function withEvidence(candidate: Candidate, more: Evidence[]): Candidate {
  const seen = new Set(candidate.evidence.map(evidenceKey));
  const added: Evidence[] = [];
  for (const e of more) {
    if (seen.has(evidenceKey(e))) continue;
    seen.add(evidenceKey(e));
    added.push(e);
  }
  return { ...candidate, evidence: [...candidate.evidence, ...added] };
}

export interface Proposability {
  proposable: boolean;
  /** Evidence that counts for this kind of entry. */
  counted: number;
  /** Distinct pull requests or branches among it. */
  distinct: number;
  needed: number;
  /** Why not, when it is not proposable. */
  why?: string;
}

/**
 * Spec decision 6: an explicit instruction is enough alone; a finding judged wrong or intentional, or
 * fixed, needs `minEvidence` pieces from different pull requests or branches; a fix supports only a
 * convention. The seed adds a file and an operator instruction as enough alone (docs/features/repository-memory.md).
 */
export function proposability(c: Candidate, minEvidence: number): Proposability {
  // A fix supports only a convention; a fix commit supports only an invariant.
  const eligible = c.evidence.filter((e) => (isFixCommit(e) ? c.kind === "invariant" : !isFix(e) || c.kind === "convention"));
  const distinct = new Set(eligible.map(refKey)).size;
  const base = { counted: eligible.length, distinct, needed: minEvidence };
  if (eligible.some(isEnoughAlone)) return { ...base, proposable: true };
  if (distinct >= minEvidence) return { ...base, proposable: true };
  const ignored = c.evidence.length - eligible.length;
  const why = `needs evidence from ${minEvidence} different pull requests or branches, has ${distinct}${ignored > 0 ? "; a fix supports only a convention and a fix commit only an invariant, so it does not count for this kind" : ""}`;
  return { ...base, proposable: false, why };
}

const ID = /^[0-9a-f]{7}$/;

/** `<home>/memory-candidates/<repo key>`; the key is `repositoryKey(repoDir).key`. */
export const candidatesDir = (home: string, key: string) => join(home, "memory-candidates", key);

function privateDirs(...dirs: string[]) {
  for (const dir of dirs) {
    if (existsSync(dir)) continue;
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/**
 * Runs `fn` while holding a lock on one candidate, so two runs that read, change and write the same
 * candidate (`add` with new evidence, the `proposed` mark of `propose`) cannot drop each other's
 * change. The lock is a directory made with `mkdir`, which is atomic; one left by a run that died is
 * taken over after 30 seconds. Waiting longer than 5 seconds is a usage error, never a silent write.
 */
export function withCandidateLock<T>(home: string, key: string, id: string, fn: () => T): T {
  const dir = candidatesDir(home, key);
  privateDirs(home, join(home, "memory-candidates"), dir);
  const lock = join(dir, `${id}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Released between the two calls: try again.
      }
      if (Date.now() > deadline)
        throw new UsageError(`Another wachiman memory command is changing candidate ${id}; try again in a moment.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function writeCandidate(home: string, key: string, c: Candidate): void {
  const dir = candidatesDir(home, key);
  privateDirs(home, join(home, "memory-candidates"), dir);
  const path = join(dir, `${c.id}.json`);
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(c, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function isCandidate(v: any): v is Candidate {
  return (
    v &&
    typeof v === "object" &&
    v.format === CANDIDATE_FORMAT &&
    typeof v.id === "string" &&
    ID.test(v.id) &&
    typeof v.title === "string" &&
    typeof v.kind === "string" &&
    isKind(v.kind) &&
    typeof v.scope === "string" &&
    typeof v.rule === "string" &&
    typeof v.why === "string" &&
    (v.holdsWhile === undefined || typeof v.holdsWhile === "string") &&
    typeof v.added === "string" &&
    Array.isArray(v.evidence) &&
    v.evidence.every(
      (e: any) =>
        e &&
        EVIDENCE_SOURCES.includes(e.source) &&
        typeof e.date === "string" &&
        typeof e.agent === "boolean" &&
        (e.source !== "seed" || SEED_KINDS.includes(e.seed)) &&
        (e.seed === undefined || e.source === "seed") &&
        (e.file === undefined || (e.source === "seed" && e.seed === "file" && typeof e.file === "string")) &&
        (e.commit === undefined || (e.seed === "fix-commit" && typeof e.commit === "string" && /^[0-9a-f]{7,40}$/.test(e.commit))) &&
        (e.source !== "seed"
          ? typeof e.pr === "number" || typeof e.branch === "string"
          : e.seed === "file"
            ? typeof e.file === "string"
            : e.seed === "fix-commit"
              ? typeof e.commit === "string"
              : typeof e.pr === "number"),
    )
  );
}

/** The candidate with this id, or undefined. A malformed id is a usage error: it never reaches a path. */
export function readCandidate(home: string, key: string, id: string): Candidate | undefined {
  if (!ID.test(id)) throw new UsageError(`"${id}" is not a memory entry id (seven hex characters).`);
  const path = join(candidatesDir(home, key), `${id}.json`);
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${path} (${error instanceof Error ? error.message : error}); check its permissions.`);
  }
  try {
    const parsed = JSON.parse(text);
    if (isCandidate(parsed) && parsed.id === id) {
      const problem = candidateProblem(parsed);
      if (problem) throw new UsageError(`${path}: ${problem}`);
      return parsed;
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    // fall through
  }
  throw new UsageError(`${path} is not a memory candidate; remove it to start that candidate again.`);
}

/**
 * Every usable candidate of the repository, by id: the same checks `readCandidate` makes (the id is the
 * file name, the text is terminal-safe and reads back as one entry). A file that fails them is not
 * listed, so `candidates` never offers what `show` and `propose` refuse; `skipped` is told which files
 * were left out and why, so that the listing can say so instead of hiding them.
 */
export function readCandidates(home: string, key: string, skipped: (name: string, why: string) => void = () => {}): Candidate[] {
  const dir = candidatesDir(home, key);
  if (!existsSync(dir)) return [];
  const out: Candidate[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/^[0-9a-f]{7}\.json$/.test(name)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      skipped(
        name,
        error instanceof SyntaxError ? "it is not JSON" : `it cannot be read (${error instanceof Error ? error.message : error})`,
      );
      continue;
    }
    if (!isCandidate(parsed)) {
      skipped(name, "it is not a memory candidate");
      continue;
    }
    if (`${parsed.id}.json` !== name) {
      skipped(name, "its id is not its file name");
      continue;
    }
    const problem = candidateProblem(parsed);
    if (problem) {
      skipped(name, problem);
      continue;
    }
    out.push(parsed);
  }
  return out;
}

/**
 * The evidence a finding in the local loop history supports, checked against the history rather than
 * taken on trust: `judged` needs a `wrong` verdict with a reason; `fixed` needs the loop to have marked
 * the finding probably fixed. The reference is `pr` when given, else the branch of the loop that saw it.
 */
export function evidenceFromFinding(
  key: string,
  historyRoot: string,
  finding: string,
  source: "judged" | "fixed",
  opts: { pr?: number; agent: boolean; date: string },
): Evidence {
  let found: { branch: string; status: string } | undefined;
  for (const path of loopFiles(historyRoot, key)) {
    try {
      const state = JSON.parse(readFileSync(path, "utf8"));
      const entry = Array.isArray(state?.ledger) ? state.ledger.find((e: any) => e?.id === finding) : undefined;
      if (entry && typeof state.branch === "string") {
        found = { branch: state.branch, status: String(entry.status) };
        if (source === "fixed" ? entry.status === "probably-fixed" : true) break;
      }
    } catch {
      // an unreadable loop file is not evidence
    }
  }
  if (!found)
    throw new UsageError(`No finding ${finding} in the loop history of this repository; run \`wachiman history\` to list the ids.`);
  if (source === "judged") {
    const verdict = readVerdicts(historyRoot, key).get(finding);
    if (verdict?.verdict !== "wrong" || !verdict.reason?.trim()) {
      throw new UsageError(
        `Finding ${finding} has no verdict "wrong" with a reason; record one first: wachiman history --verdict ${finding} wrong --reason "<why>".`,
      );
    }
  } else if (found.status !== "probably-fixed") {
    throw new UsageError(`The loop did not mark finding ${finding} as fixed (its status is ${found.status}), so it is not evidence.`);
  }
  return { date: opts.date, source, ...(opts.pr !== undefined ? { pr: opts.pr } : { branch: found.branch }), agent: opts.agent, finding };
}

/**
 * Proposable candidates relevant to a loop round: one cites a finding of the round's ledger, or its
 * scope matches the path of one. Never throws: the round's report does not depend on memory.
 */
export function candidatesForRound(
  home: string,
  key: string,
  minEvidence: number,
  ledger: { id: string; path: string }[],
): { id: string; title: string }[] {
  try {
    const ids = new Set(ledger.map((e) => e.id));
    return readCandidates(home, key)
      .filter((c) => !c.proposed && !c.personal && proposability(c, minEvidence).proposable)
      .filter(
        (c) => c.evidence.some((e) => e.finding !== undefined && ids.has(e.finding)) || ledger.some((e) => matchesGlob(c.scope, e.path)),
      )
      .map((c) => ({ id: c.id, title: c.title }));
  } catch {
    return [];
  }
}
