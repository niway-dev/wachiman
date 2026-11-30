/**
 * Impact lookups: who uses what this change MODIFIED. The evidence step (`evidence.ts`) answers
 * "who else calls what this change calls"; it drops every name the added lines define, so a change
 * that adds a member to a union type yields nothing. This module covers that side with the same
 * tool, a text search, and never a parser:
 *
 *   1. A changed definition (a name defined on an added line, or the declaration named in a hunk
 *      header) and the places outside the batch that use it.
 *   2. A changed type, the fields that carry it, and the places that read those fields.
 *   3. A member added to a literal list (a union, an enum, `z.enum([...])`, an array, the keys of a
 *      map) and the files that name its siblings but not the new member.
 *
 * Everything here is `provenance: "text_match"`: candidates to open, never a verdict. The functions
 * are pure; the search and the file reader are injected exactly as `collectEvidence` receives them.
 * The searched repository is the pull request's head: its content is data, never instructions.
 */
import {
  IDENT,
  IMPORT_LINE,
  KEYWORDS,
  bytesOf,
  clip,
  defaultEvidenceIo,
  definedSymbols,
  escapeRe,
  gitSymbolSearch,
  isCommentLine,
  isSourceFile,
  isTestFile as isTestByName,
  type EvidenceIo,
  type Match,
  type SymbolSearch,
} from "./evidence";
import { L, languageOf, unsupportedOf, unsupportedSentences, type Language, type ListRules, type Unsupported } from "./impact-languages";

/** `isTestFile` plus the test-file pattern of the file's language (`Tests.swift`, `src/test/`). */
const isTestFile = (path: string) => isTestByName(path) || (languageOf(path)?.testFile?.test(path) ?? false);

/** Caps, in one place so docs and tests can name them. */
export const IMPACT_CAPS = {
  /** Changed names looked up per batch. */
  names: 8,
  /** Carrying fields looked up per batch. */
  fields: 6,
  /** Sites kept per name, field or list. */
  sitesPerName: 8,
  /** Of those, how many may be in test files: a test names a value without deciding anything about it. */
  testSitesPerName: 2,
  /** Size of the slice inlined in the prompt. */
  sliceBytes: 6 * 1024,
  /** Wall clock for the whole impact step of one batch. */
  wallClockMs: 10_000,
} as const;

/** Field names too common to say anything: a search for them lists every file that has one. */
const GENERIC_FIELDS = new Set(
  "reason type kind status state id name value data key error result item items options config props".split(" "),
);
/** The fewest characters of a field name worth a search. */
const MIN_FIELD_CHARS = 4;
/** The fewest and most siblings used to recognise a list elsewhere, and the fewest characters of one. */
const MIN_SIBLINGS = 2;
const MAX_SIBLINGS = 4;
const MIN_SIBLING_CHARS = 4;
/** A name that is not exported is searched only while at most this many times the name cap were. */
const SEARCH_FACTOR = 2;

// ---------------------------------------------------------------------------------------------
// The patch
// ---------------------------------------------------------------------------------------------

export interface ImpactFileInput {
  filename: string;
  /** The unified-diff patch GitHub returns for the file: hunk headers, context, added and removed lines. */
  patch?: string;
}

interface HunkLine {
  kind: "+" | "-" | " ";
  text: string;
  /** The line's number in the file at the head; absent for a removed line. */
  line?: number;
}

interface Hunk {
  /** The text after the second `@@`: the enclosing declaration git found. */
  context: string;
  lines: HunkLine[];
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

function parseHunks(patch: string | undefined): Hunk[] {
  if (!patch) return [];
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  let next = 0;
  for (const row of patch.split("\n")) {
    const header = row.match(HUNK_HEADER);
    if (header) {
      current = { context: header[2], lines: [] };
      hunks.push(current);
      next = Number(header[1]);
      continue;
    }
    if (!current || row.startsWith("\\")) continue;
    const kind = row[0];
    if (kind === "+") current.lines.push({ kind, text: row.slice(1), line: next++ });
    else if (kind === "-") current.lines.push({ kind, text: row.slice(1) });
    else if (kind === " ") current.lines.push({ kind, text: row.slice(1), line: next++ });
  }
  return hunks;
}

const addedOf = (hunks: Hunk[]) => hunks.flatMap((h) => h.lines.filter((l) => l.kind === "+").map((l) => l.text));

// ---------------------------------------------------------------------------------------------
// Names a change defines or modifies
// ---------------------------------------------------------------------------------------------

/** The declaration a hunk header names: `export function priceCart(`, `func (r *Repo) Load(`, `type Money struct {`. */
function declarationOf(text: string, lang: Language): { name: string; typeLike: boolean } | undefined {
  const rules = lang.declarations;
  if (rules.receiverMethod) {
    const receiver = text.match(rules.receiverMethod);
    if (receiver) return { name: receiver[1], typeLike: false };
  }
  const keyword = text.match(new RegExp(`\\b(${rules.keywords})\\s+(${IDENT})`));
  if (keyword) return { name: keyword[2], typeLike: new RegExp(`^(?:${rules.typeKeywords})$`).test(keyword[1]) };
  if (rules.variables) {
    const variable = text.match(new RegExp(`\\b(?:${rules.variables})\\s+(${IDENT})`));
    if (variable) return { name: variable[1], typeLike: false };
  }
  for (const extra of rules.extra) {
    const m = text.match(extra.re);
    if (m) return { name: m[1], typeLike: extra.typeLike };
  }
  const method = rules.method && text.match(rules.method);
  if (method && !KEYWORDS.has(method[1])) return { name: method[1], typeLike: false };
  return undefined;
}

/** The names the added lines define: what `evidence.ts` reads, plus the declarations the language adds, and whether each is a type. */
function definedIn(added: string[], lang: Language): Map<string, boolean> {
  const names = new Map<string, boolean>();
  const joined = added.join("\n");
  for (const name of definedSymbols(added)) {
    names.set(name, new RegExp(`\\b(?:${lang.declarations.typeKeywords}|struct)\\s+${escapeRe(name)}\\b`).test(joined));
  }
  const rules = lang.declarations;
  const keyword = new RegExp(`\\b(${rules.keywords})\\s+(${IDENT})`, "g");
  const typeKeyword = new RegExp(`^(?:${rules.typeKeywords})$`);
  const variable = rules.variables ? new RegExp(`\\b(?:${rules.variables})\\s+(${IDENT})`, "g") : undefined;
  for (const raw of added) {
    if (isCommentLine(raw)) continue;
    const line = raw.replace(STRING, '""');
    const note = (name: string, typeLike: boolean) => names.set(name, (names.get(name) ?? false) || typeLike);
    // The keywords of this language, which `definedSymbols` knows only in part (`protocol`, `record`, `object`).
    for (const m of line.matchAll(keyword)) note(m[2], typeKeyword.test(m[1]));
    if (variable) for (const m of line.matchAll(variable)) note(m[1], false);
    for (const extra of rules.extra) {
      const m = line.match(extra.re);
      if (m) note(m[1], extra.typeLike);
    }
  }
  return names;
}

const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;

/** Parameters and locals of the given added lines: a name nothing outside the file can reach. */
function localNamesOf(lines: string[]): Set<string> {
  const locals = new Set<string>();
  const add = (name: string | undefined) => {
    if (name && new RegExp(`^${IDENT}$`).test(name)) locals.add(name);
  };
  for (const raw of lines) {
    if (isCommentLine(raw)) continue;
    const line = raw.replace(STRING, '""');
    if (/^(?:\s{2,}|\t)/.test(line)) {
      for (const m of line.matchAll(new RegExp(`\\b(?:const|let|var|val)\\s+(${IDENT})`, "g"))) add(m[1]);
      for (const m of line.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}/g)) {
        for (const part of m[1].split(",")) add(part.split(":").pop()?.split("=")[0].trim());
      }
    }
    for (const m of line.matchAll(/\(([^()]*)\)\s*(?::\s*[^=>{]+)?\s*(?:=>|\{)/g)) {
      for (const part of m[1].split(",")) add(part.trim().replace(/^\.\.\./, "").match(new RegExp(`^(${IDENT})`))?.[1]);
    }
  }
  return locals;
}

interface Candidate {
  name: string;
  /** The batch file that defines or modifies it. */
  file: string;
  typeLike: boolean;
  exported: boolean;
}

const isDocFile = (path: string) => /\.(?:md|mdx|markdown|rst|txt)$/i.test(path) || /(^|\/)docs?\//.test(path);
/** Files whose definitions are looked up: source, not tests (a helper a test defines has no user outside it worth a search). */
const definesNames = (path: string) => isSourceFile(path) && !isTestFile(path);

interface FileHunks {
  file: string;
  hunks: Hunk[];
}

/**
 * The names the batch defines on added lines or modifies inside a declaration, exported first.
 * `headOf` reads a file at the head, which decides whether a name is exported; a file it cannot read is judged by its added lines.
 */
function candidatesOf(files: FileHunks[], headOf: (path: string) => string[] | null, plan = false): Candidate[] {
  const found = new Map<string, Candidate>();
  for (const { file, hunks } of files) {
    const lang = languageOf(file);
    if (!lang) continue;
    const added = addedOf(hunks);
    const locals = localNamesOf(added);
    const head = headOf(file) ?? added;
    const note = (name: string, typeLike: boolean, fromHeader: boolean) => {
      if (name.length < 3 || KEYWORDS.has(name)) return;
      const exported = plan ? false : lang.exported(name, head);
      if (!exported && !fromHeader && locals.has(name)) return;
      if (!exported && GENERIC_FIELDS.has(name)) return;
      const known = found.get(name);
      if (known) {
        known.typeLike ||= typeLike;
        known.exported ||= exported;
        return;
      }
      found.set(name, { name, file, typeLike, exported });
    };
    const headerNames = new Map<string, boolean>();
    for (const hunk of hunks) {
      if (!hunk.lines.some((l) => l.kind !== " ")) continue;
      const decl = declarationOf(hunk.context, lang);
      if (decl) headerNames.set(decl.name, decl.typeLike);
    }
    for (const [name, typeLike] of definedIn(added, lang)) note(name, typeLike, false);
    for (const [name, typeLike] of headerNames) note(name, typeLike, true);
  }
  return [...found.values()].sort((a, b) => Number(b.exported) - Number(a.exported));
}

/**
 * The names `collectImpact` would look up first, in the order it meets them, so the engine can have
 * ripgrep search them in one run before collecting. Cheap and approximate: it cannot tell which
 * names are exported, and a name it misses is found by the engine's dry pass and searched then.
 */
export function planImpactNames(files: ImpactFileInput[]): string[] {
  const parsed = files.filter((f) => definesNames(f.filename)).map((f) => ({ file: f.filename, hunks: parseHunks(f.patch) }));
  return candidatesOf(parsed, () => null, true)
    .slice(0, IMPACT_CAPS.names * SEARCH_FACTOR)
    .map((c) => c.name);
}

// ---------------------------------------------------------------------------------------------
// Carrying fields
// ---------------------------------------------------------------------------------------------

/** A line that declares a field of `type`: `couponRejection?: CouponRejection | null`, `readonly items: Money[]`, or in Go `Total Money`; `undefined` when the file's language has no rule. */
const fieldDeclaration = (type: string, file: string): RegExp | undefined => languageOf(file)?.field?.(type);

/** The names of the fields a line declares: the first group of the pattern that matched. */
const fieldNamesIn = (pattern: RegExp, text: string): string[] =>
  [...text.matchAll(new RegExp(pattern.source, "g"))].map((m) => m.slice(1).find((g) => g !== undefined)).filter((g): g is string => g !== undefined);

const NOT_FIELD_NAMES = new Set(["type", "var", "const", "func", "return", "let", "case", "default", "export"]);

// ---------------------------------------------------------------------------------------------
// Literal lists
// ---------------------------------------------------------------------------------------------

const LIT = /"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n$]*)`/g;

function tokenize(text: string): { shape: string; lits: string[] } {
  const lits: string[] = [];
  const shape = text.trim().replace(LIT, (_m, a?: string, b?: string, c?: string) => {
    lits.push(a ?? b ?? c ?? "");
    return L;
  });
  return { shape, lits };
}

const MEMBER_LINE = new RegExp(`^\\|?\\s*${L}(?:\\s*\\|\\s*${L})*\\s*[|;,]?$`);
const ENUM_LINE = new RegExp(`^(${IDENT})(?:\\s+[A-Za-z_$][\\w$.]*)?\\s*=\\s*${L}\\s*[,;]?$`);
const KEY_LINE = new RegExp(`^(?:${L}|[A-Za-z][A-Za-z0-9]*[_-][\\w-]*|[A-Z][A-Z0-9_]+)\\s*:\\s*\\S`);
const QUOTED_KEY_LINE = new RegExp(`^${L}\\s*:\\s*\\S`);

type Family = "lit" | "enum" | "key";

/** What kind of list member a whole line is in this language, or `undefined`. */
function familyOf(raw: string, rules: ListRules): Family | undefined {
  const { shape } = tokenize(raw);
  if (rules.literalLines && MEMBER_LINE.test(shape)) return "lit";
  const enumLine = shape.match(ENUM_LINE);
  // An enum or const-block member is indented; `const x = "a"` is a variable, not a member.
  if (rules.valueLines && enumLine && /^\s/.test(raw) && !KEYWORDS.has(enumLine[1])) return "enum";
  if (rules.keyLines && (rules.keyLines === "any" ? KEY_LINE : QUOTED_KEY_LINE).test(shape)) return "key";
  return undefined;
}

/** The string literals a line contributes to a list. */
function literalsOf(raw: string, rules: ListRules): string[] {
  const family = familyOf(raw, rules);
  const { shape, lits } = tokenize(raw);
  if (family === "lit") return lits;
  if (family === "enum") return lits.slice(-1);
  if (family === "key") return [raw.trim().startsWith('"') || raw.trim().startsWith("'") ? lits[0] : (raw.trim().match(/^[A-Za-z_$][\w$-]*/)?.[0] ?? "")];
  for (const re of rules.inline) {
    const m = shape.match(re);
    if (!m || m.index === undefined) continue;
    const before = shape.slice(0, m.index).split(L).length - 1;
    return lits.slice(before, before + m[0].split(L).length - 1);
  }
  return [];
}

/** What a list is called, read from its opening line or the line itself: `export type X =`, `enum X {`, `key: z.enum([`. */
function listNameOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const decl = text.match(new RegExp(`\\b(?:type|enum|interface|class)\\s+(${IDENT})`)) ?? text.match(new RegExp(`\\b(?:const|let|var|val)\\s+(${IDENT})`));
  if (decl) return decl[1];
  return text.match(new RegExp(`(${IDENT})\\s*[:=]`))?.[1];
}

/** The literals of a run of lines, and the ones an added line brings that no removed line had. */
function runLiterals(lines: string[], start: number, end: number, added: (j: number) => boolean, removed: Set<string>, rules: ListRules) {
  const all: string[] = [];
  const fresh: string[] = [];
  for (let j = start; j <= end; j++) {
    for (const lit of literalsOf(lines[j], rules).filter((l) => l !== "")) {
      if (!all.includes(lit)) all.push(lit);
      if (added(j) && !removed.has(lit) && !fresh.includes(lit)) fresh.push(lit);
    }
  }
  return { all, fresh };
}

interface ListChange {
  file: string;
  name: string;
  members: string[];
  siblings: string[];
  /** A line of another file that names a sibling the way the list's language writes it; the default reads a string literal or a key. */
  use?: (sibling: string) => RegExp;
}

/** The siblings used to recognise a list elsewhere: the longest ones that are not new. */
const siblingsOf = (all: string[], fresh: string[]) =>
  all
    .filter((lit) => !fresh.includes(lit) && lit.length >= MIN_SIBLING_CHARS)
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_SIBLINGS);

/**
 * The enum an added bare-identifier member belongs to: the run of member lines around `at`, which must
 * sit right under the line that opens an enum (attributes, annotations, comments and blank lines are skipped).
 */
function enumRunAt(lines: string[], at: number, body: NonNullable<ListRules["enumBody"]>) {
  if (!body.members(lines[at])) return undefined;
  let start = at;
  let end = at;
  let j = at - 1;
  while (j >= 0) {
    if (body.members(lines[j])) start = j;
    else if (!body.skip.test(lines[j])) break;
    j--;
  }
  j = at + 1;
  while (j < lines.length) {
    if (body.members(lines[j])) end = j;
    else if (!body.skip.test(lines[j])) break;
    j++;
  }
  let o = start - 1;
  while (o >= 0 && body.skip.test(lines[o])) o--;
  const owner = o >= 0 ? lines[o].match(body.opener)?.[1] : undefined;
  return owner ? { start, end, owner } : undefined;
}

/** The bare-identifier members of an enum run, and the ones an added line brings that no removed line had. */
function enumMembers(lines: string[], start: number, end: number, added: (j: number) => boolean, removed: Set<string>, body: NonNullable<ListRules["enumBody"]>) {
  const all: string[] = [];
  const fresh: string[] = [];
  const names = lines.slice(start, end + 1).map((line, i) => ({ line: start + i, names: body.members(line) ?? [] }));
  for (const { line, names: found } of names) {
    for (const name of found.filter((n) => !all.includes(n))) all.push(name);
    if (added(line)) fresh.push(...found.filter((n) => !removed.has(n) && !fresh.includes(n)));
  }
  return { all, fresh };
}

/** The members the hunks of a file add to literal lists, each with its siblings. */
function listChangesOf(file: string, hunks: Hunk[], head: string[] | null): ListChange[] {
  const rules = languageOf(file)?.lists;
  if (!rules) return [];
  const changes = new Map<string, ListChange>();
  for (const hunk of hunks) {
    const removed = new Set(hunk.lines.filter((l) => l.kind === "-").flatMap((l) => literalsOf(l.text, rules)));
    const removedNames = new Set(hunk.lines.filter((l) => l.kind === "-").flatMap((l) => rules.enumBody?.members(l.text) ?? []));
    const view = hunk.lines.filter((l) => l.kind !== "-");
    const hunkText = view.map((l) => l.text);
    const addedNos = new Set(view.filter((v) => v.kind === "+").map((v) => v.line));
    const runs = new Map<string, { lines: string[]; start: number; end: number; inline: boolean; added: (j: number) => boolean }>();
    const enums = new Map<string, { lines: string[]; start: number; end: number; owner: string; added: (j: number) => boolean }>();
    view.forEach((l, vi) => {
      if (l.kind !== "+") return;
      // The head file gives the whole list; the hunk alone gives what its context lines reach.
      const fromHead = head !== null && l.line !== undefined && head[l.line - 1] === l.text;
      const lines = fromHead ? head : hunkText;
      const at = fromHead ? l.line! - 1 : vi;
      const addedAt = fromHead ? (j: number) => addedNos.has(j + 1) : (j: number) => view[j]?.kind === "+";
      if (rules.enumBody) {
        const run = enumRunAt(lines, at, rules.enumBody);
        if (run) {
          enums.set(`${fromHead}:${run.start}:${run.end}`, { lines, ...run, added: addedAt });
          return;
        }
      }
      const family = familyOf(lines[at], rules);
      let start = at;
      let end = at;
      if (family) {
        while (start > 0 && familyOf(lines[start - 1], rules) === family) start--;
        while (end < lines.length - 1 && familyOf(lines[end + 1], rules) === family) end++;
      } else if (literalsOf(lines[at], rules).length < 2) return;
      runs.set(`${fromHead}:${start}:${end}`, { lines, start, end, inline: !family, added: addedAt });
    });
    const keep = (name: string, members: string[], siblings: string[], use?: ListChange["use"]) => {
      if (siblings.length < MIN_SIBLINGS) return;
      const key = `${name}\u0000${siblings.join("\u0000")}`;
      const known = changes.get(key);
      if (known) known.members.push(...members.filter((m) => !known.members.includes(m)));
      else changes.set(key, { file, name, members, siblings, use });
    };
    for (const { lines, start, end, inline, added } of runs.values()) {
      const { all, fresh } = runLiterals(lines, start, end, added, removed, rules);
      if (fresh.length === 0) continue;
      // A list written on one line names itself; a list on several lines is named by the line that opens it.
      keep(listNameOf(inline ? lines[start] : lines[start - 1]) ?? "a list", fresh, siblingsOf(all, fresh));
    }
    for (const { lines, start, end, owner, added } of enums.values()) {
      const { all, fresh } = enumMembers(lines, start, end, added, removedNames, rules.enumBody!);
      if (fresh.length > 0) keep(owner, fresh, siblingsOf(all, fresh), (sibling) => rules.enumBody!.use(sibling, owner));
    }
  }
  return [...changes.values()];
}

// ---------------------------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------------------------

export interface ImpactSite {
  file: string;
  line: number;
  /** The matching line, trimmed and clipped. */
  text: string;
}

export interface ImpactGroup {
  /** `modified`: users of a changed definition. `carried`: readers of a field that carries a changed type. `siblings`: files that name a list's other members. */
  kind: "modified" | "carried" | "siblings";
  /** The changed name, the carrying field, or what the list is called. */
  name: string;
  /** `carried`: the changed type, so a site's path reads type, field, site. */
  type?: string;
  /** The batch file the change is in. */
  source: string;
  /** `siblings`: the members the change adds. */
  members?: string[];
  /** `siblings`: how many files name the siblings. */
  files?: number;
  /** Sites found, before any cap. */
  total: number;
  /** The sites kept, ranked: not tests first. */
  sites: ImpactSite[];
  /** Sites cut by `sitesPerName`. */
  left: ImpactSite[];
}

export interface ImpactDoc {
  provenance: "text_match";
  /** The batch's own files, never listed as sites. */
  batchFiles: string[];
  groups: ImpactGroup[];
  /** Field names not searched because they are too generic. */
  skippedFields: string[];
  /** Per lookup the language has no rule for, the changed files of that language in this batch. */
  unsupported: Unsupported[];
  /** What a cap left unsearched, as sentences. */
  notRun: string[];
  /** A time box, a failed search and the like, as sentences. */
  notes: string[];
  /** How many names, fields and lists were looked up. */
  stats: { names: number; fields: number; siblingSets: number };
}

export interface ImpactCaps {
  wallClockMs?: number;
  names?: number;
  fields?: number;
  sitesPerName?: number;
}

const toSite = (m: Match): ImpactSite => ({ file: m.file, line: m.line, text: clip(m.text.trim()) });
const testsLast = <T extends { file: string }>(items: T[]) =>
  items.map((item, i) => ({ item, i })).sort((a, b) => Number(isTestFile(a.item.file)) - Number(isTestFile(b.item.file)) || a.i - b.i).map((x) => x.item);

const first = (items: string[], n = 3) => `${items.slice(0, n).join(", ")}${items.length > n ? ", …" : ""}`;

/**
 * Runs the three lookups for one batch. It never throws: a failing search is a warning and a note,
 * a search past the time box stops the step and says so. The batch's own files are never sites,
 * documents never are, and test files come after the rest.
 */
export function collectImpact(
  files: ImpactFileInput[],
  ctx: { repoDir: string; batchFiles: string[] },
  io: EvidenceIo = defaultEvidenceIo,
  caps: ImpactCaps = {},
  search: SymbolSearch = gitSymbolSearch(io, ctx.repoDir),
): { doc: ImpactDoc; warnings: string[] } {
  const wallClockMs = caps.wallClockMs ?? IMPACT_CAPS.wallClockMs;
  const maxNames = caps.names ?? IMPACT_CAPS.names;
  const maxFields = caps.fields ?? IMPACT_CAPS.fields;
  const maxSites = caps.sitesPerName ?? IMPACT_CAPS.sitesPerName;
  const deadline = io.now() + wallClockMs;
  const own = new Set(ctx.batchFiles);
  const warnings: string[] = [];
  const doc: ImpactDoc = {
    provenance: "text_match",
    batchFiles: ctx.batchFiles,
    groups: [],
    skippedFields: [],
    unsupported: [],
    notRun: [],
    notes: [],
    stats: { names: 0, fields: 0, siblingSets: 0 },
  };
  const headCache = new Map<string, string[] | null>();
  const headOf = (path: string) => {
    if (!headCache.has(path)) headCache.set(path, io.readLines(ctx.repoDir, path));
    return headCache.get(path)!;
  };

  let stopped = false;
  const stop = (why: string) => {
    stopped = true;
    doc.notes.push(`${why}; the remaining lookups were not run.`);
  };
  /** The matches of one word, or `undefined` once the step has stopped. */
  const find = (symbol: string): Match[] | undefined => {
    if (stopped) return undefined;
    if (io.now() >= deadline) {
      stop(`The ${wallClockMs / 1000} s time box ran out`);
      return undefined;
    }
    let run: ReturnType<SymbolSearch>;
    try {
      run = search(symbol, Math.max(1, deadline - io.now()));
    } catch (error) {
      run = { failed: String(error) };
    }
    if ("timedOut" in run) {
      stop(`Searching for ${symbol} timed out`);
      return undefined;
    }
    if ("failed" in run) {
      warnings.push(`Impact lookups skipped: ${run.failed}`);
      stop(`Search failed (${run.failed})`);
      return undefined;
    }
    if (run.outputCut) doc.notes.push(`The search for ${symbol} produced more output than the buffer; its list is partial.`);
    return run.matches;
  };
  // A line that is only a name and a comma is a member of an import or export list, not a use.
  const outside = (m: Match) =>
    !own.has(m.file) && !isDocFile(m.file) && !IMPORT_LINE.test(m.text) && !isCommentLine(m.text) && !/^\s*[\w$]+\s*,?\s*$/.test(m.text);
  const group = (base: Omit<ImpactGroup, "total" | "sites" | "left">, matches: Match[]): ImpactGroup => {
    const ranked = testsLast(matches);
    const sites: Match[] = [];
    const left: Match[] = [];
    let tests = 0;
    for (const m of ranked) {
      const test = isTestFile(m.file);
      if (sites.length < maxSites && (!test || tests < IMPACT_CAPS.testSitesPerName)) {
        sites.push(m);
        if (test) tests++;
      } else left.push(m);
    }
    return { ...base, total: ranked.length, sites: sites.map(toSite), left: left.map(toSite) };
  };

  const parsed: FileHunks[] = files.filter((f) => definesNames(f.filename)).map((f) => ({ file: f.filename, hunks: parseHunks(f.patch) }));
  const groups: ImpactGroup[] = [];
  doc.unsupported = unsupportedOf(parsed.map((p) => p.file));

  // Lookup 3: a member added to a literal list, and where its siblings appear without it.
  const lists = parsed.flatMap(({ file, hunks }) => listChangesOf(file, hunks, headOf(file)));
  let setsLooked = 0;
  const setsCut: string[] = [];
  for (const change of lists) {
    if (stopped) break;
    if (setsLooked >= maxNames) {
      setsCut.push(`${change.name} (${change.members.map((m) => `"${m}"`).join(", ")})`);
      continue;
    }
    const withMember = new Set<string>();
    for (const member of change.members) for (const m of find(member) ?? []) withMember.add(m.file);
    const byFile = new Map<string, Map<number, { text: string; siblings: Set<string> }>>();
    for (const sibling of change.siblings) {
      const literal = change.use?.(sibling) ?? new RegExp(`["'\`]${escapeRe(sibling)}["'\`]|(?<![\\w$.])${escapeRe(sibling)}["']?\\s*:`);
      for (const m of find(sibling) ?? []) {
        if (!outside(m) || !literal.test(m.text)) continue;
        if (!byFile.has(m.file)) byFile.set(m.file, new Map());
        const lines = byFile.get(m.file)!;
        if (!lines.has(m.line)) lines.set(m.line, { text: m.text, siblings: new Set() });
        lines.get(m.line)!.siblings.add(sibling);
      }
    }
    if (stopped) break;
    setsLooked++;
    const hits = [...byFile.entries()]
      .map(([file, lines]) => ({ file, lines, distinct: new Set([...lines.values()].flatMap((v) => [...v.siblings])).size }))
      .filter((h) => h.distinct >= MIN_SIBLINGS && !withMember.has(h.file));
    const ordered = testsLast(hits.sort((a, b) => b.distinct - a.distinct || a.file.localeCompare(b.file)));
    const matches: Match[] = [];
    for (const hit of ordered) {
      let previous = -2;
      for (const line of [...hit.lines.keys()].sort((a, b) => a - b)) {
        // A run of adjacent lines is one site, at the first of them.
        if (line !== previous + 1) matches.push({ file: hit.file, line, text: hit.lines.get(line)!.text });
        previous = line;
      }
    }
    if (matches.length > 0) {
      groups.push({ ...group({ kind: "siblings", name: change.name, source: change.file, members: change.members }, matches), files: ordered.length });
    }
  }
  doc.stats.siblingSets = setsLooked;
  if (setsCut.length > 0) {
    doc.notRun.push(`${setsCut.length} more list(s) not looked up (cap of ${maxNames}): ${first(setsCut)}.`);
  }

  // Lookup 1: the users of a changed definition.
  const candidates = candidatesOf(parsed, headOf);
  const kept: { candidate: Candidate; sites: Match[] }[] = [];
  const namesCut: string[] = [];
  let searched = 0;
  for (const candidate of candidates) {
    if (stopped) break;
    if (kept.length >= maxNames || searched >= maxNames * SEARCH_FACTOR) {
      namesCut.push(candidate.name);
      continue;
    }
    const found = find(candidate.name);
    if (!found) break;
    searched++;
    const sites = found.filter(outside);
    // A name that is not exported and that no other file mentions is a local.
    if (!candidate.exported && sites.length === 0) continue;
    kept.push({ candidate, sites });
    if (sites.length > 0) groups.push(group({ kind: "modified", name: candidate.name, source: candidate.file }, sites));
  }
  doc.stats.names = kept.length;
  if (namesCut.length > 0) doc.notRun.push(`${namesCut.length} more name(s) not looked up (cap of ${maxNames}): ${first(namesCut)}.`);

  // Lookup 2: a changed type, the fields that carry it, and the readers of those fields.
  let fieldsLeft = maxFields;
  const fieldsCut: string[] = [];
  const skipped = new Set<string>();
  for (const { candidate, sites } of kept) {
    if (!candidate.typeLike || stopped) continue;
    const counts = new Map<string, number>();
    const note = (file: string, text: string) => {
      const pattern = fieldDeclaration(candidate.name, file);
      if (!pattern) return;
      for (const name of fieldNamesIn(pattern, text)) {
        if (NOT_FIELD_NAMES.has(name) || KEYWORDS.has(name)) continue;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    };
    for (const m of sites) note(m.file, m.text);
    for (const file of ctx.batchFiles) for (const text of definesNames(file) ? (headOf(file) ?? []) : []) note(file, text);
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [field] of ranked) {
      if (field.length < MIN_FIELD_CHARS || GENERIC_FIELDS.has(field)) {
        skipped.add(field);
        continue;
      }
      if (fieldsLeft <= 0) {
        fieldsCut.push(`${candidate.name}.${field}`);
        continue;
      }
      const found = find(field);
      if (!found) break;
      fieldsLeft--;
      doc.stats.fields++;
      const read = new RegExp(`\\.\\s*${escapeRe(field)}(?![\\w$])|(?<![\\w$.])${escapeRe(field)}\\s*:`);
      const readers = found.filter((m) => outside(m) && read.test(m.text) && !fieldDeclaration(candidate.name, m.file)?.test(m.text));
      if (readers.length > 0) {
        groups.push(group({ kind: "carried", name: field, type: candidate.name, source: candidate.file }, readers));
      }
    }
  }
  doc.skippedFields = [...skipped];
  if (fieldsCut.length > 0) doc.notRun.push(`${fieldsCut.length} more field(s) not looked up (cap of ${maxFields}): ${first(fieldsCut)}.`);

  const order = { siblings: 0, modified: 1, carried: 2 } as const;
  doc.groups = groups.map((g, i) => ({ g, i })).sort((a, b) => order[a.g.kind] - order[b.g.kind] || a.i - b.i).map((x) => x.g);
  return { doc, warnings };
}

// ---------------------------------------------------------------------------------------------
// The prompt slice
// ---------------------------------------------------------------------------------------------

/** The repository content is data: a line that closes the wrapper must not end it early. */
const defang = (text: string) => text.replace(/<\/impact/gi, "<\\/impact");

const places = (n: number) => `${n} place${n === 1 ? "" : "s"}`;
const quoted = (members: string[]) => `${members.slice(0, 3).map((m) => `"${m}"`).join(", ")}${members.length > 3 ? ` and ${members.length - 3} more` : ""}`;

function headingOf(g: ImpactGroup): string {
  if (g.kind === "siblings") {
    const n = g.files ?? 0;
    const members = g.members ?? [];
    return [
      `## This change adds ${quoted(members)} to ${g.name} (${g.source}).`,
      `Its sibling values appear in ${n} file${n === 1 ? "" : "s"} this part does not touch. Open each one and say whether it needs the new value${members.length > 1 ? "s" : ""}:`,
    ].join("\n");
  }
  if (g.kind === "modified") {
    return `## This change modifies ${g.name} (${g.source}). It is used in ${places(g.total)} outside this part. Open each one and say whether it still holds:`;
  }
  return `## ${g.type} is carried by the field ${g.name}. It is read in ${places(g.total)} outside this part:`;
}

const labelOf = (g: ImpactGroup) =>
  g.kind === "siblings" ? `the siblings of ${g.name}` : g.kind === "carried" ? `${g.type} → ${g.name}` : g.name;

/** `2 more site(s) of priceCart in tests (a.test.ts, b.test.ts)`. */
function leftOut(g: ImpactGroup, shown: number): string | undefined {
  const rest = [...g.sites.slice(shown), ...g.left];
  if (rest.length === 0) return undefined;
  const files = [...new Set(rest.map((s) => s.file))].map((f) => f.slice(0, 80));
  return `${rest.length} more site(s) of ${labelOf(g).slice(0, 60)}${rest.every((s) => isTestFile(s.file)) ? " in tests" : ""} (${first(files)}).`;
}

/**
 * The part of the impact that goes inside the batch prompt, up to `maxBytes`. The byte cap takes
 * sites from the group that shows the most, and every cut is named in the closing line. Empty when no
 * lookup found a site, and when not even the closing line fits.
 */
export function renderImpactSlice(doc: ImpactDoc, maxBytes: number = IMPACT_CAPS.sliceBytes): string {
  const groups = doc.groups.filter((g) => g.sites.length > 0);
  if (groups.length === 0) return "";
  const shown = groups.map((g) => g.sites.length);
  const head = `<impact provenance="text_match">\n`;
  const compose = (fragments: number) => {
    const body = groups
      .map((g, i) =>
        shown[i] === 0 ? "" : `${headingOf(g)}\n${g.sites.slice(0, shown[i]).map((s) => `- ${s.file}:${s.line}\n    ${s.text}`).join("\n")}\n`,
      )
      .join("");
    const listed = [...groups.map((g, i) => leftOut(g, shown[i])), ...doc.notRun].filter((x): x is string => x !== undefined);
    const kept = listed.slice(0, fragments);
    const cutNote = kept.length < listed.length ? [`${listed.length - kept.length} more cut item(s) not named here.`] : [];
    const sentences = [
      ...(kept.length > 0 || cutNote.length > 0 ? [`Not listed: ${[...kept, ...cutNote].join(" ")}`] : []),
      ...(doc.skippedFields.length > 0 ? [`Field names skipped as too generic: ${doc.skippedFields.join(", ")}.`] : []),
      ...unsupportedSentences(doc.unsupported),
      ...doc.notes,
    ];
    return `${head}${defang(`${body}${sentences.join(" ")}`)}${sentences.length > 0 ? "\n" : ""}</impact>`;
  };
  const total = groups.length + doc.notRun.length;
  let fragments = total;
  let text = compose(fragments);
  // Sites go first; then the closing line shrinks; past that there is nothing to show.
  while (bytesOf(text) > maxBytes) {
    // The group that shows the most gives up a site, the last one on a tie, so no group is emptied
    // while another still lists several.
    // A list's siblings are the sites a reader is least likely to find alone: they are cut last.
    let i = -1;
    for (let k = 0; k < shown.length; k++) if (groups[k].kind !== "siblings" && shown[k] > 1 && (i < 0 || shown[k] >= shown[i])) i = k;
    if (i < 0) for (let k = 0; k < shown.length; k++) if (shown[k] > 0 && (i < 0 || shown[k] >= shown[i])) i = k;
    if (i >= 0) shown[i]--;
    else if (fragments > 0) fragments--;
    else return "";
    text = compose(fragments);
  }
  return text;
}

/** One line for the run log: names, fields and lists looked up, sites found, bytes of the slice, milliseconds. */
export function impactLogLine(doc: ImpactDoc, bytes: number, ms: number) {
  const sites = doc.groups.reduce((n, g) => n + g.total, 0);
  return `impact: ${doc.stats.names} name(s), ${doc.stats.fields} field(s), ${doc.stats.siblingSets} sibling set(s), ${sites} site(s), ${bytes} bytes, ${ms} ms`;
}
