/**
 * `wachiman memory seed`, the parts that call no model and read no GitHub (spec
 * docs/specs/2026-12-05-memory-seed-design.md, ADR 0075): the entry-count gate, the hygiene check on the
 * model's drafts, the drafts store and `--accept`. Drafting itself plugs in through `SeedSeams`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { localMemorySource } from "../connectors/local-git";
import { repositoryKey } from "../history/store";
import {
  candidateProblem,
  isCandidate,
  newCandidate,
  proposability,
  renderEntry,
  SEED_KINDS,
  withEvidence,
  withoutUnsafeCharacters,
  type Candidate,
  type Evidence,
  type SeedKind,
} from "./candidates";
import { parseMemoryFile, type MemoryEntry } from "./entries";
import { DUPLICATE_THRESHOLD, scopesOverlap, similarity, writeFileAtomically } from "./hygiene";
import { ARCHIVE_FILE, globsOf, INDEX_FILE, loadableRows, type MemorySource } from "./load";
import { personalSourceFor, proposePersonal } from "./personal";
import type { CaptureContext } from "./capture";

/** ADR 0075 decision 4: the hygiene limits, in code. */
export const MAX_SEED_DRAFTS = 10;
export const MAX_SEED_RULE = 240;
/** Spec decision 8: without `--force`, the seed runs only when fewer than this many entries are loaded. */
export const SEED_GATE = 5;

/** What a pull request's kept review threads show (spec decision 4): a fixed finding, a comment by the operator. */
export interface PullFacts {
  fixed: boolean;
  operator: boolean;
}

export interface SeedContext {
  /** The repository paths at the base commit. */
  basePaths: ReadonlySet<string>;
  /** The numbers of the merged pull requests in the window. */
  windowPulls: ReadonlySet<number>;
  /** Per pull request, from its kept threads. Absent: the evidence kinds are not checked (a caller that read no threads). */
  pullFacts?: ReadonlyMap<number, PullFacts>;
  /** Every entry already loaded, which a draft must not duplicate. */
  loaded: readonly MemoryEntry[];
  minEvidence: number;
  /** `YYYY-MM-DD`: the evidence date and the entry's `added` line. */
  date: string;
}

const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";

/** What goes stale in an entry's text: [what it is, the pattern]. Deliberately narrow, so ordinary technical text passes (ADR 0075). */
const STALE: [string, RegExp][] = [
  ["a pull request reference", /#\d+\b/],
  ["a pull request reference", /\b(?:PRs?|pull requests?)\s+#?\d+\b/i],
  ["a date", /\b\d{4}[-/]\d{2}[-/]\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b/],
  [
    "a date",
    new RegExp(
      `\\b${MONTH}\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?\\d{4}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\.?,?\\s+\\d{4}\\b`,
    ),
  ],
  ["a version pin", /\bv?\d+\.\d+\.\d+\b|\bv\d+\.\d+\b|@v?\d+(?:\.\d+)*\b|[\^~]\d+\.\d+/],
  ["a line number", /\.\w{1,6}:\d+\b|(?:^|\s):\d+\b|\blines?\s+\d+\b|#L\d+\b|\bL\d{2,}(?:-L?\d+)?\b|\bL\d+-L?\d+\b/i],
];

/** A digit and a letter are required, so words such as "defaced" pass. */
const hashesIn = (text: string) => (text.match(/\b[0-9a-f]{7,40}\b/gi) ?? []).filter((w) => /\d/.test(w) && /[a-f]/i.test(w));

function staleProblems(field: "title" | "rule" | "why" | "holds while", text: string): string[] {
  const out: string[] = [];
  for (const [what, pattern] of STALE) {
    const m = pattern.exec(text);
    if (m && !out.some((o) => o.includes(what)))
      out.push(`the ${field} holds ${what} ("${m[0].trim()}"), which goes stale; say it without it`);
  }
  const hash = hashesIn(text)[0];
  if (hash) out.push(`the ${field} holds a commit hash ("${hash}"), which goes stale; say it without it`);
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Inspected {
  problems: string[];
  candidate?: Candidate;
}

/** The items the model cited, as evidence, plus what is wrong with them. */
function evidenceOf(raw: unknown, ctx: SeedContext): { evidence: Evidence[]; problems: string[] } {
  if (!Array.isArray(raw) || raw.length === 0) return { evidence: [], problems: ["the draft has no evidence"] };
  const evidence: Evidence[] = [];
  const problems: string[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.kind !== "string" || !(SEED_KINDS as readonly string[]).includes(item.kind)) {
      problems.push(`an evidence item is not one of ${SEED_KINDS.join(", ")}`);
      continue;
    }
    let kind = item.kind as SeedKind;
    const base = { date: ctx.date, source: "seed" as const, agent: false };
    if (item.kind === "file") {
      const path = typeof item.path === "string" ? item.path.trim() : "";
      if (path === "" || !ctx.basePaths.has(path)) problems.push(`the evidence file ${path || "(none)"} does not exist at the base commit`);
      else evidence.push({ ...base, seed: kind, file: path });
    } else {
      const pr = item.pr;
      if (typeof pr !== "number" || !Number.isSafeInteger(pr) || !ctx.windowPulls.has(pr))
        problems.push(`the evidence pull request ${String(pr)} is not a merged pull request in the window`);
      else if (ctx.pullFacts && !ctx.pullFacts.has(pr))
        problems.push(`the evidence pull request ${pr} has no review thread left after the bot filter, so no thread supports it`);
      else if (kind === "fixed" && ctx.pullFacts && !ctx.pullFacts.get(pr)?.fixed)
        problems.push(`the evidence pull request ${pr} has no fixed review thread, so it cannot be cited as a fixed finding`);
      else {
        // Not shown to be the operator's comment (or no thread facts at all): it counts as a plain instruction.
        if (kind === "operator-instruction" && !ctx.pullFacts?.get(pr)?.operator) kind = "instruction";
        evidence.push({ ...base, seed: kind, pr });
      }
    }
  }
  return { evidence, problems };
}

function inspect(
  draft: unknown,
  ctx: SeedContext,
  earlier: readonly Pick<MemoryEntry, "id" | "title" | "kind" | "scope" | "rule">[],
): Inspected {
  if (!isRecord(draft)) return { problems: ["the draft is not an object"] };
  const problems: string[] = [];
  const text = (name: string) => (typeof draft[name] === "string" ? (draft[name] as string).replace(/\s+/g, " ").trim() : "");
  if (draft.kind !== "convention" && draft.kind !== "exception") problems.push('the kind must be "convention" or "exception"');
  for (const name of ["scope", "rule", "why"]) if (text(name) === "") problems.push(`the draft has no ${name}`);
  const { rule, why, scope } = { rule: text("rule"), why: text("why"), scope: text("scope") };
  if (rule.length > MAX_SEED_RULE) problems.push(`the rule is ${rule.length} characters; the limit is ${MAX_SEED_RULE}`);
  const title = text("title");
  const holdsWhile = text("holdsWhile") || text("holds while");
  problems.push(
    ...staleProblems("rule", rule),
    ...staleProblems("why", why),
    ...staleProblems("title", title),
    ...staleProblems("holds while", holdsWhile),
  );
  if (globsOf(scope).some((g) => g.startsWith("!")))
    problems.push("the scope holds a ! glob; a path exclusion belongs in .wachiman.yml, not in memory");
  const { evidence, problems: evidenceProblems } = evidenceOf(draft.evidence, ctx);
  problems.push(...evidenceProblems);
  if (problems.length > 0) return { problems };

  if (draft.kind === "exception" && evidence.some((e) => e.seed === "fixed"))
    return { problems: ["a fix supports only a convention, never an exception; drop the fixed item or make it a convention"] };
  let candidate: Candidate;
  try {
    candidate = newCandidate(
      {
        kind: draft.kind as string,
        scope,
        rule,
        why,
        holdsWhile: holdsWhile || undefined,
        title: title || undefined,
      },
      evidence[0],
      ctx.date,
    );
    candidate = withEvidence(candidate, evidence.slice(1));
  } catch (error) {
    return { problems: [error instanceof Error ? error.message : String(error)] };
  }
  const bad = candidateProblem(candidate);
  if (bad) problems.push(bad);
  const q = proposability(candidate, ctx.minEvidence);
  if (!q.proposable) problems.push(q.why ?? "the evidence is not enough");
  const loadedIds = new Set(ctx.loaded.map((e) => e.id));
  for (const e of [...ctx.loaded, ...earlier]) {
    const same = e.id === candidate.id;
    if (
      same ||
      (e.kind === candidate.kind && scopesOverlap(e.scope, candidate.scope) && similarity(e.rule, candidate.rule) >= DUPLICATE_THRESHOLD)
    ) {
      problems.push(
        loadedIds.has(e.id)
          ? `the rule duplicates the loaded entry ${e.id} ("${e.title}"); edit that one instead`
          : `the rule duplicates draft ${e.id} ("${e.title}") of this run`,
      );
      break;
    }
  }
  return problems.length > 0 ? { problems } : { problems, candidate };
}

/** Why `draft` cannot be stored, in plain sentences; empty when it can. `draft` is untrusted model output. */
export function seedDraftProblems(draft: unknown, ctx: SeedContext): string[] {
  return inspect(draft, ctx, []).problems;
}

export interface SeedValidation {
  /** At most `MAX_SEED_DRAFTS`, in the order the model gave them. */
  drafts: Candidate[];
  rejected: { index: number; title: string; reasons: string[] }[];
  /** Valid drafts left out because of the cap. */
  overCap: number;
  /** The output was not a list of drafts at all. */
  malformed: boolean;
}

/** Model output (`[...]` or `{ "drafts": [...] }`) checked draft by draft; a later draft is also checked against the earlier valid ones. */
export function validateSeedDrafts(raw: unknown, ctx: SeedContext): SeedValidation {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.drafts) ? raw.drafts : undefined;
  if (!list) return { drafts: [], rejected: [], overCap: 0, malformed: true };
  const out: SeedValidation = { drafts: [], rejected: [], overCap: 0, malformed: false };
  list.forEach((draft, index) => {
    const { problems, candidate } = inspect(draft, ctx, out.drafts);
    if (!candidate) {
      const title = isRecord(draft) && typeof draft.rule === "string" ? draft.rule.slice(0, 60) : "(not a draft)";
      out.rejected.push({ index, title: withoutUnsafeCharacters(title), reasons: problems.map(withoutUnsafeCharacters) });
    } else if (out.drafts.length >= MAX_SEED_DRAFTS) out.overCap++;
    else out.drafts.push(candidate);
  });
  return out;
}

/** The entries `memory seed` checks against: `index.md`, each area file its table names, and personal memory, each entry once. */
export function readSeedEntries(repoDir: string, sha: string, home: string, warn: (line: string) => void = () => {}): MemoryEntry[] {
  const seen = new Set<string>();
  const entries: MemoryEntry[] = [];
  const take = (name: string, text: string | null) => {
    for (const e of text === null ? [] : parseMemoryFile(name, text).entries) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      entries.push(e);
    }
  };
  const committed = localMemorySource(repoDir, sha, undefined, warn);
  const index = committed.read(INDEX_FILE);
  if (index !== null) {
    take(INDEX_FILE, index);
    for (const row of loadableRows(index, committed.list())) take(row.file, committed.read(row.file));
  }
  const personal: MemorySource | undefined = personalSourceFor(home, repoDir, undefined, warn);
  for (const name of personal?.list().filter((n) => n !== ARCHIVE_FILE) ?? []) take(name, personal!.read(name));
  return entries;
}

export type SeedGate = { stop: false } | { stop: true; message: string };

/** Spec decision 8 (AC8): with `SEED_GATE` or more entries and no `--force`, the seed stops before any model call or GitHub read. */
export function seedGate(entries: readonly MemoryEntry[], force: boolean): SeedGate {
  if (force || entries.length < SEED_GATE) return { stop: false };
  return {
    stop: true,
    message: `memory seed: ${entries.length} entries are already loaded (the seed is for a repository with fewer than ${SEED_GATE}), so nothing was drafted and no model was called. Run it again with --force to draft anyway.`,
  };
}

export const SEED_FORMAT = "wachiman.memory-seed/1";
/** `<home>/memory-seed/<repository key>.json`: the drafts waiting for `--accept`. */
export const seedStorePath = (home: string, key: string) => join(home, "memory-seed", `${key}.json`);

export function writeSeedDrafts(home: string, key: string, drafts: Candidate[], at: string): void {
  const path = seedStorePath(home, key);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileAtomically(path, `${JSON.stringify({ format: SEED_FORMAT, at, drafts }, null, 2)}\n`, 0o600);
}

/** The store as written: when the drafts were made, and the drafts. Undefined when nothing was stored; a file that is not a drafts file is a usage error. */
function readSeedStore(home: string, key: string): { at: string; drafts: Candidate[] } | undefined {
  const path = seedStorePath(home, key);
  if (!existsSync(path)) return undefined;
  const refuse = (why: string) =>
    new UsageError(
      `${path} could not be used as seed drafts (${why}); fix or remove it, then run \`wachiman memory seed\` again. Nothing was changed.`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(parsed) || parsed.format !== SEED_FORMAT || typeof parsed.at !== "string" || !Array.isArray(parsed.drafts))
    throw refuse("it is not in the wachiman.memory-seed/1 format");
  if (!parsed.drafts.every((d) => isCandidate(d) && candidateProblem(d) === undefined)) throw refuse("a draft in it is not valid");
  return { at: parsed.at, drafts: parsed.drafts as Candidate[] };
}

/** When the stored drafts were made, and how many of them are still waiting for `--accept`; undefined when none wait. A store that cannot be read is a usage error. */
export function seedDraftsWaiting(home: string, key: string): { count: number; at: string } | undefined {
  const store = readSeedStore(home, key);
  const count = store?.drafts.filter((d) => !d.personal).length ?? 0;
  return store && count > 0 ? { count, at: store.at } : undefined;
}

/** The stored drafts; none when nothing was stored. */
export function readSeedDrafts(home: string, key: string): Candidate[] {
  return readSeedStore(home, key)?.drafts ?? [];
}

export interface SeedInputs {
  basePaths: ReadonlySet<string>;
  windowPulls: ReadonlySet<number>;
  pullFacts?: ReadonlyMap<number, PullFacts>;
}

/** What drafting plugs into: both are called only after the gate passes. */
export interface SeedSeams<I extends SeedInputs = SeedInputs> {
  /** Reads the files and pull requests of the window (`seed-collect.ts`). */
  collect: () => Promise<I>;
  /** One model call; returns its parsed JSON output, which is untrusted (`seed-draft.ts`). */
  draft: (inputs: I, loaded: readonly MemoryEntry[]) => Promise<unknown>;
}

export interface SeedRunInput {
  repoDir: string;
  home: string;
  key: string;
  /** The base commit the files and the committed memory are read at. */
  sha: string;
  minEvidence: number;
  date: string;
  force: boolean;
  warn?: (line: string) => void;
}

/** What the run did to the drafts an earlier run left: `replaced` when this run stored new ones, `kept` when it had none to store. */
export interface SeedEarlierDrafts {
  count: number;
  at: string;
  outcome: "replaced" | "kept";
}

export type SeedRun = ({ gated: true; message: string } | ({ gated: false } & SeedValidation & { earlier?: SeedEarlierDrafts })) & {
  loaded: number;
};

/** The seed's pipeline up to the drafts store: gate, collect, one draft call, hygiene, store. Nothing reaches memory until `--accept`. */
export async function runSeedDrafting<I extends SeedInputs>(input: SeedRunInput, seams: SeedSeams<I>): Promise<SeedRun> {
  const loaded = readSeedEntries(input.repoDir, input.sha, input.home, input.warn);
  const gate = seedGate(loaded, input.force);
  if (gate.stop) return { gated: true, message: gate.message, loaded: loaded.length };
  const waiting = seedDraftsWaiting(input.home, input.key);
  const inputs = await seams.collect();
  const raw = await seams.draft(inputs, loaded);
  const result = validateSeedDrafts(raw, {
    basePaths: inputs.basePaths,
    windowPulls: inputs.windowPulls,
    pullFacts: inputs.pullFacts,
    loaded,
    minEvidence: input.minEvidence,
    date: input.date,
  });
  if (result.drafts.length > 0) writeSeedDrafts(input.home, input.key, result.drafts, new Date().toISOString());
  const earlier = waiting && { ...waiting, outcome: result.drafts.length > 0 ? ("replaced" as const) : ("kept" as const) };
  return { gated: false, ...result, ...(earlier ? { earlier } : {}), loaded: loaded.length };
}

const ID = /^[0-9a-f]{7}$/;

/** `wachiman memory seed --accept <id>...`: each named draft goes into personal memory through the personal write path. */
function accept(
  ids: string[],
  repoDir: string,
  io: { stdout: (t: string) => void; stderr: (l: string) => void },
  ctx: CaptureContext,
): number {
  if (ids.length === 0) throw new UsageError("memory seed --accept needs the id of each draft to accept.");
  if (ids.some((id) => id.toLowerCase() === "all"))
    throw new UsageError("memory seed --accept has no accept-all: name each draft id, so each entry's exact text is a deliberate choice.");
  for (const id of ids) if (!ID.test(id)) throw new UsageError(`"${id}" is not a draft id (seven hex characters).`);
  const env = ctx.env ?? process.env;
  const home = wachimanHome(env);
  const key = repositoryKey(repoDir).key;
  const store = readSeedStore(home, key);
  const drafts = store?.drafts ?? [];
  if (store === undefined || drafts.length === 0)
    throw new UsageError("No seed drafts for this repository; run `wachiman memory seed` first.");
  const unknown = ids.filter((id) => !drafts.some((d) => d.id === id));
  if (unknown.length > 0) throw new UsageError(`No seed draft ${unknown.join(", ")} for this repository; nothing was written.`);
  const at = (ctx.now ?? (() => new Date()))().toISOString();
  let failed = false;
  const marked = new Set<string>();
  for (const id of [...new Set(ids)]) {
    const draft = drafts.find((d) => d.id === id)!;
    io.stdout(`accepting ${draft.id}:\n${renderEntry(draft)}`);
    if (proposePersonal(draft, repoDir, home, io).recorded) marked.add(id);
    else failed = true;
  }
  if (marked.size > 0)
    writeSeedDrafts(
      home,
      key,
      drafts.map((d) => (marked.has(d.id) ? { ...d, personal: { at } } : d)),
      store.at,
    );
  return failed ? 1 : 0;
}

/**
 * `wachiman memory seed --accept <id>...`, and the gate of `memory seed`. Drafting is async: `seed-command.ts`.
 */
export function runSeed(
  argv: string[],
  repoDir: string,
  io: { stdout: (t: string) => void; stderr: (l: string) => void },
  ctx: CaptureContext = {},
): number {
  let acceptMode = false;
  let force = false;
  const ids: string[] = [];
  for (const arg of argv) {
    if (arg === "--accept") acceptMode = true;
    else if (arg === "--force") force = true;
    else if (arg.startsWith("--")) throw new UsageError(`Unknown option "${arg}" for wachiman memory seed.`);
    else ids.push(arg);
  }
  if (acceptMode) {
    if (force) throw new UsageError("--force and --accept exclude each other: --force drafts, --accept writes drafts you named.");
    return accept(ids, repoDir, io, ctx);
  }
  if (ids.length > 0) throw new UsageError(`wachiman memory seed takes no argument without --accept, got "${ids[0]}".`);
  const env = ctx.env ?? process.env;
  const entries = readSeedEntries(repoDir, "HEAD", wachimanHome(env), (line) => io.stderr(line));
  const gate = seedGate(entries, force);
  if (gate.stop) {
    io.stdout(`${gate.message}\n`);
    return 0;
  }
  io.stderr(
    "memory seed: drafting is async and runs from the command line (src/cli.ts routes `memory seed` to `runSeedCommand`); nothing was drafted.",
  );
  return 1;
}
