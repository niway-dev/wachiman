/**
 * The verifier's evidence pack (`WACHIMAN_EXP_VERIFIER_PACK`, docs/features/verify.md, "The evidence pack"): the head
 * lines the candidates are about, read by code before the call, so the verifier does not start from nothing. For each
 * candidate: the lines around it (its enclosing function when the syntax layer has it), every `path:line` its text cites,
 * and call sites of the symbol concerned that the engine already found. No model, and nothing outside the head.
 *
 * The bytes are handed out in rounds over all candidates, so one candidate's extras cannot use up the lines another one
 * is about. Lines two candidates share are printed once, with both ids. Everything here is untrusted data: paths go
 * through the head resolver, lines are redacted and escaped, and a cap that cuts something says so.
 */
import { readFileSync, statSync } from "node:fs";
import type { ContextGraph } from "./context-graph/build";
import { repoFileResolver } from "./contracts";
import type { EvidenceDoc } from "./evidence";
import { redactGenericSecrets } from "./secrets";
import { extractFacts } from "./syntax/queries";
import { languageFor, parse } from "./syntax/parser";
import type { Candidate } from "./verify";
import { esc, HeadResolver, referencesOf, type ResolveIo } from "./verify-evidence";

/** UTF-8 bytes of the whole pack. */
export const VERIFIER_PACK_BYTES = 40 * 1024;
/** UTF-8 bytes one candidate may add to it. */
export const VERIFIER_FINDING_BYTES = 6 * 1024;
/** Call sites shown for one candidate. */
export const VERIFIER_CALL_SITES = 6;
/** Lines on each side of a finding when no function holds it (or a longer one does). */
const WINDOW_LINES = 40;
/** Lines on each side of a finding that are always asked for first: what its `<code>` element holds. */
const CORE_LINES = 15;
const CITED_LINES = 15;
const CALL_SITE_LINES = 4;
/** `path:line` references taken from one candidate's text, and the characters of it read. */
const MAX_CITED = 40;
const MAX_TEXT_CHARS = 8000;
/** The part of the pack's cap kept for the notes that say what was cut. */
const NOTE_BYTES = 2 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
/** A larger file is shown, but not parsed for its functions. */
const MAX_PARSE_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 300;

export const VERIFIER_PACK_SENTENCE =
  "The `<evidence-pack>` below was read by the engine from the head (`for` names the candidates a block serves): this is the head's content, so judge from it and read files only for what is missing.";

export interface VerifierPack {
  /** The `<evidence-pack>` element, or "" when there is nothing to say. */
  block: string;
  /** Per candidate id: the lines around its location that the pack holds whole and unaltered, `[from, to]`. */
  covered: Map<string, [number, number]>;
  excerpts: number;
  /** Lines of `<pack-notes>`: what was cut, not read or left out. */
  notes: number;
}

interface PackFile {
  /** The path it was first asked for by. */
  path: string;
  lines: string[];
  /** Lines that are not the file's own text: clipped or redacted. */
  altered: Set<number>;
  /** Chosen lines and the candidates each one serves. */
  chosen: Map<number, Set<string>>;
  /** Functions and methods, when the syntax layer parses the file. */
  functions: { name: string; startLine: number; endLine: number }[];
}

interface Request {
  id: string;
  file: PackFile;
  from: number;
  to: number;
  /** Where to keep from, when it does not all fit. */
  focus: number;
  what: string;
}

const bytes = (t: string) => Buffer.byteLength(t, "utf8");
const byId = (a: string, b: string) => Number(a.slice(1)) - Number(b.slice(1));

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BODY = /^\s*[A-Za-z0-9+/=\\]{32,}/;

/** `redactGenericSecrets` for numbered lines: a key block over several lines is redacted line by line, so numbers hold. */
function redactLines(lines: string[]): string[] {
  const hidden = new Set<number>();
  // Once one search for an end line reaches the end of the file, no later header has one either: a file full of headers
  // is read once, not once per header.
  let noMoreEnd = false;
  for (let i = 0; i < lines.length; i++) {
    const begin = PEM_BEGIN.exec(lines[i]!);
    if (!begin || PEM_END.test(lines[i]!.slice(begin.index))) continue;
    let end = noMoreEnd ? lines.length : i + 1;
    while (end < lines.length && !PEM_END.test(lines[end]!)) end++;
    if (end < lines.length) {
      for (let n = i; n <= end; n++) hidden.add(n);
      i = end;
    } else {
      noMoreEnd = true;
      // No end line: only what looks like key material after the header.
      for (let n = i + 1; n < lines.length && PEM_BODY.test(lines[n]!); n++) hidden.add(n);
    }
  }
  // Split at comment openers: `redactGenericSecrets` leaves HTML comments as they are, and a head line has no such claim.
  return lines.map((l, i) => (hidden.has(i) ? "[REDACTED]" : l.split("<!--").map(redactGenericSecrets).join("<!--")));
}

function clip(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `${Array.from(line.slice(0, MAX_LINE_CHARS * 2))
    .slice(0, MAX_LINE_CHARS)
    .join("")}…`;
}

/** The functions and methods of a file the syntax layer parses; none for any other. */
async function functionsOf(path: string, source: string): Promise<PackFile["functions"]> {
  const parsed = languageFor(path) ? await parse(path, source) : null;
  if (!parsed) return [];
  try {
    const facts = await extractFacts(path, parsed);
    return (facts?.defs ?? []).filter((d) => d.kind === "function" || d.kind === "method");
  } finally {
    parsed.tree.delete();
  }
}

async function loadFile(path: string, real: string): Promise<PackFile | string> {
  let source: string;
  try {
    if (statSync(real).size > MAX_FILE_BYTES) return "too big";
    source = readFileSync(real, "utf8");
  } catch {
    return "unreadable";
  }
  if (source.slice(0, 8000).includes("\u0000")) return "binary";
  const raw = source.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  const own = raw.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const lines = redactLines(own).map(clip);
  const altered = new Set<number>();
  for (let i = 0; i < own.length; i++) if (lines[i] !== own[i]) altered.add(i + 1);
  const functions = source.length <= MAX_PARSE_BYTES ? await functionsOf(path, source) : [];
  return { path, lines, altered, chosen: new Map(), functions };
}

/** The innermost function or method holding `line`. */
function enclosing(file: PackFile, line: number) {
  let best: PackFile["functions"][number] | undefined;
  for (const f of file.functions)
    if (f.startLine <= line && line <= f.endLine && (!best || f.endLine - f.startLine < best.endLine - best.startLine)) best = f;
  return best;
}

/** The `path:line` and `path:line-line` references of a candidate's text, in order, each once. A URL is not one. */
function citedIn(text: string): { token: string; path: string; line: number; end: number }[] {
  const out: { token: string; path: string; line: number; end: number }[] = [];
  const seen = new Set<string>();
  for (const raw of text.slice(0, MAX_TEXT_CHARS).split(/[\s`'"<>,;|]+|\]\(/)) {
    if (out.length >= MAX_CITED) break;
    let token = raw.replace(/^[([{*]+/, "");
    while (token.length > 0 && ")]}*.:;!?".includes(token[token.length - 1]!)) token = token.slice(0, -1);
    if (token.includes("://") || token.length > 300) continue;
    const m = /^(.+?):(\d{1,7})(?::\d+)?(?:-(\d{1,7}))?$/.exec(token);
    if (!m || !(m[1]!.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(m[1]!))) continue;
    const line = Number(m[2]);
    if (line < 1 || seen.has(token)) continue;
    seen.add(token);
    out.push({ token, path: m[1]!, line, end: Math.max(line, Number(m[3] ?? line)) });
  }
  return out;
}

export async function gatherVerifierPack(p: {
  headDir: string;
  candidates: Candidate[];
  /** The context graph of the change, when one was built. */
  graph?: ContextGraph;
  /** The call-site evidence gathered for each batch, when it was. */
  evidence?: readonly EvidenceDoc[];
  io?: ResolveIo;
}): Promise<VerifierPack> {
  const resolveFile = repoFileResolver(p.headDir);
  const resolver = new HeadResolver(p.headDir, p.io);
  const byReal = new Map<string, PackFile | string>();
  const load = async (path: string, real: string) => {
    let hit = byReal.get(real);
    if (hit === undefined) byReal.set(real, (hit = await loadFile(path, real)));
    return hit;
  };
  const notes: string[] = [];
  const core: Request[] = [];
  const cited: Request[] = [];
  const around: Request[] = [];
  const calls: Request[] = [];
  const span = (file: PackFile, id: string, from: number, to: number, focus: number, what: string): Request => ({
    id,
    file,
    from: Math.max(1, from),
    to: Math.min(file.lines.length, to),
    focus: Math.min(Math.max(1, focus), file.lines.length),
    what,
  });

  for (const { id, finding: f } of p.candidates) {
    const real = resolveFile(f.path);
    const own = real === null ? "not a file in the head" : await load(f.path, real);
    let concerned: ReturnType<typeof enclosing>;
    if (typeof own === "string") {
      notes.push(real === null ? `${id}: ${f.path} is ${own}` : `${id}: ${f.path} was not read (${own})`);
    } else if (own.lines.length > 0) {
      const at = Math.min(Math.max(0, f.line), own.lines.length);
      if (f.line > own.lines.length) notes.push(`${id}: ${f.path}:${f.line} is past the end of the file`);
      const [from, to] = at === 0 ? [1, 2 * CORE_LINES] : [at - CORE_LINES, at + CORE_LINES];
      core.push(span(own, id, from, to, at, `${f.path} around line ${f.line}`));
      concerned = at === 0 ? undefined : enclosing(own, at);
      let [wideFrom, wideTo] = at === 0 ? [1, 2 * WINDOW_LINES + 1] : [at - WINDOW_LINES, at + WINDOW_LINES];
      if (concerned) {
        if (concerned.endLine - concerned.startLine <= 2 * WINDOW_LINES) [wideFrom, wideTo] = [concerned.startLine, concerned.endLine];
        else [wideFrom, wideTo] = [Math.max(wideFrom, concerned.startLine), Math.min(wideTo, concerned.endLine)];
      }
      around.push(span(own, id, wideFrom, wideTo, at, `the code around ${f.path}:${f.line}`));
    }

    const text = [f.title, f.body, f.missingEvidence ?? ""].join("\n");
    for (const ref of citedIn(text)) {
      const path = ref.path.startsWith(`${p.headDir}/`) ? ref.path.slice(p.headDir.length + 1) : ref.path;
      const hit = resolver.resolve({ kind: "path", key: ref.token, path, line: ref.line }, f.path);
      if (!("place" in hit)) {
        notes.push(`${id}: cited ${ref.token} not read (not one file in the head)`);
        continue;
      }
      const file = await load(hit.place.path, hit.place.real);
      if (typeof file === "string") notes.push(`${id}: cited ${ref.token} not read (${file})`);
      else if (ref.line > file.lines.length) notes.push(`${id}: cited ${ref.token} is past the end of the file`);
      else cited.push(span(file, id, ref.line - CITED_LINES, ref.end + CITED_LINES, ref.line, `cited ${ref.token}`));
    }

    // Call sites of the symbol the candidate is about, from what the engine already computed: the graph's callers of the
    // changed symbol holding the line or named in the text, then the batches' call-site evidence for those names.
    const names = new Set(referencesOf(text).flatMap((r) => (r.kind === "symbol" ? [r.name] : [])));
    const sites: { file: string; line: number }[] = [];
    for (const s of p.graph?.symbols ?? []) {
      const holds = s.file === f.path && s.startLine <= f.line && f.line <= s.endLine;
      if (!holds && !names.has(s.name)) continue;
      names.add(s.name);
      sites.push(...(s.callers?.shown ?? []));
    }
    if (concerned) names.add(concerned.name);
    // Batches finish in any order, so the evidence's sites are sorted: the pack must not depend on which one came first.
    const found = (p.evidence ?? []).flatMap((doc) => doc.symbols.flatMap((e) => (names.has(e.symbol) ? e.call_sites : [])));
    sites.push(...found.sort((a, b) => a.file.localeCompare(b.file, "en") || a.line - b.line));
    const seen = new Set<string>();
    let taken = 0;
    let more = 0;
    for (const site of sites) {
      const key = `${site.file}:${site.line}`;
      if (seen.has(key) || (site.file === f.path && Math.abs(site.line - f.line) <= CORE_LINES)) continue;
      seen.add(key);
      if (taken >= VERIFIER_CALL_SITES) {
        more++;
        continue;
      }
      const real = resolveFile(site.file);
      if (real === null) continue;
      const file = await load(site.file, real);
      if (typeof file === "string" || site.line < 1 || site.line > file.lines.length) continue;
      taken++;
      calls.push(span(file, id, site.line - CALL_SITE_LINES, site.line + CALL_SITE_LINES, site.line, `call site ${key}`));
    }
    if (more > 0) notes.push(`${id}: ${more} more call site(s) of the symbol not shown`);
  }

  let left = VERIFIER_PACK_BYTES - NOTE_BYTES - 64;
  const spent = new Map<string, number>();
  const files: PackFile[] = [];
  const allocate = ({ id, file, from, to, focus, what }: Request) => {
    const width = String(file.lines.length).length;
    // One element's opening and closing tags, charged once to a request that adds lines.
    const header = bytes(esc(file.path)) + 64 + 4 * p.candidates.length;
    let opened = false;
    let limit: string | undefined;
    const take = (n: number): boolean => {
      const owners = file.chosen.get(n);
      if (owners) {
        owners.add(id);
        return true;
      }
      const cost = bytes(esc(file.lines[n - 1]!)) + width + 3 + (opened ? 0 : header);
      const own = VERIFIER_FINDING_BYTES - (spent.get(id) ?? 0);
      if (cost > left || cost > own) {
        limit = cost > own ? "6 KB per finding" : "40 KB in all";
        return false;
      }
      left -= cost;
      spent.set(id, (spent.get(id) ?? 0) + cost);
      opened = true;
      if (!files.includes(file)) files.push(file);
      file.chosen.set(n, new Set([id]));
      return true;
    };
    if (from > to) return;
    let lo = 0;
    let hi = 0;
    if (take(focus)) {
      lo = hi = focus;
      let up = true;
      let down = true;
      while (up || down) {
        if (up) up = lo > from && take(lo - 1) && !!--lo;
        if (down) down = hi < to && take(hi + 1) && !!++hi;
      }
    }
    if (limit === undefined) return;
    notes.push(
      lo === 0
        ? `${id}: ${what} (lines ${from}-${to}) not shown, by the ${limit} cap`
        : `${id}: ${what} (lines ${from}-${to}) cut to ${lo}-${hi} by the ${limit} cap`,
    );
  };
  for (const request of [...core, ...cited, ...around, ...calls]) allocate(request);

  const covered = new Map<string, [number, number]>();
  for (const { id, file, from, to } of core) {
    let whole = from <= to;
    for (let n = from; whole && n <= to; n++) whole = file.chosen.has(n) && !file.altered.has(n);
    if (whole) covered.set(id, [from, to]);
  }

  const elements: string[] = [];
  for (const file of files) {
    const numbers = [...file.chosen.keys()].sort((a, b) => a - b);
    for (let start = 0; start < numbers.length;) {
      let end = start;
      while (end + 1 < numbers.length && numbers[end + 1] === numbers[end]! + 1) end++;
      const run = numbers.slice(start, end + 1);
      const owners = [...new Set(run.flatMap((n) => [...file.chosen.get(n)!]))].sort(byId);
      const width = String(numbers[end]).length;
      elements.push(
        [
          `<excerpt path="${esc(file.path)}" lines="${run[0]}-${numbers[end]}" for="${owners.join(",")}">`,
          ...run.map((n) => `${String(n).padStart(width)}  ${esc(file.lines[n - 1]!)}`),
          "</excerpt>",
        ].join("\n"),
      );
      start = end + 1;
    }
  }
  const excerpts = elements.length;
  if (notes.length > 0) {
    const kept: string[] = [];
    let room = NOTE_BYTES - 128;
    for (const note of notes) {
      const line = esc(clip(note));
      if ((room -= bytes(line) + 1) < 0) break;
      kept.push(line);
    }
    if (kept.length < notes.length) kept.push(`... and ${notes.length - kept.length} more cut(s)`);
    elements.push(["<pack-notes>", ...kept, "</pack-notes>"].join("\n"));
  }
  return {
    block: elements.length > 0 ? `<evidence-pack>\n${elements.join("\n")}\n</evidence-pack>` : "",
    covered,
    excerpts,
    notes: notes.length,
  };
}
