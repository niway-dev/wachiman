/**
 * Evidence for the questions the hunk ledger promoted (`WACHIMAN_EXP_VERIFY_EVIDENCE`, docs/features/verify.md,
 * "A promoted question's evidence"). A question carries what Patrol could not check (`missing_evidence`). This file turns
 * that text into bounded head snippets for the verifier, deterministically: no model, no search wider than a definition
 * lookup, and nothing outside the head.
 *
 * Everything here reads untrusted data (the model's prose, the head's paths and files), so every step is linear in its
 * input and capped: the text, the references, the files read, the snippets and the bytes sent. A reference that does not
 * name exactly one file or one definition resolves to nothing; it is counted, never guessed.
 */
import { readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { repoFileResolver } from "./contracts";
import type { GitRunner } from "./evidence";
import { spawnGit } from "./evidence";
import { trackedFiles } from "./evidence-search";

/** Snippets sent for one question. */
export const SNIPPETS_PER_QUESTION = 2;
/** Lines in one snippet. */
export const SNIPPET_WINDOW = 25;
/** UTF-8 bytes of snippets, markers included, sent in one review. */
export const SNIPPET_BYTES = 8 * 1024;
/** A file larger than this is not read. */
export const MAX_FILE_BYTES = 256 * 1024;
/** The most definitions the symbol search looks at, and the longest it may run. */
export const SYMBOL_RESULTS = 20;
export const SYMBOL_SEARCH_MS = 2000;
/** All definition searches of one review together: the engine waits on `git grep`, so the step has its own deadline. */
export const SYMBOL_BUDGET_MS = 8000;
/** A line longer than this is cut, so one minified line cannot fill the cap. */
const MAX_LINE_CHARS = 200;
/** Characters of `missing_evidence` read, and references taken from it. */
const MAX_TEXT_CHARS = 2000;
const MAX_REFERENCES = 8;
/** A tracked list longer than this is not searched by basename. */
const MAX_TRACKED = 200_000;
/** The most definition searches one review runs, each bounded by `SYMBOL_SEARCH_MS`. */
const MAX_SYMBOL_SEARCHES = 24;
/** A snippet cut to fit keeps at least this many lines, or it is left out whole. */
const MIN_CUT_LINES = 3;

/** Markup in model-written text, paths and repository code cannot forge prompt structure. */
export const esc = (t: string) => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const bytes = (t: string) => Buffer.byteLength(t, "utf8");
/** True for a C0 control character or DEL, by code point: a literal control range in a RegExp is a lint finding. */
const hasControl = (text: string) => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const EXTENSIONS = new Set(
  "ts tsx js jsx mjs cjs json py go rs java kt kts swift rb c h cc cpp hpp cs php md yml yaml toml sh sql css scss html vue svelte m mm gradle xml lock proto".split(
    " ",
  ),
);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{2,79}$/;
/** A word the text did not mark as code: it counts as a symbol only when it looks like one (camelCase, snake_case or a call). */
const CODE_SHAPED = /^(?:[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z0-9]+_[A-Za-z0-9_]+)$/;

export type Reference = { kind: "path"; key: string; path: string; line?: number } | { kind: "symbol"; key: string; name: string };

/**
 * The file paths and symbols a `missing_evidence` text names, in the order it names them, each once, at most
 * `MAX_REFERENCES`. Quoted (backtick) words and calls (`name()`) are symbols when they are identifiers; a bare word is
 * one only when it is shaped like code. A URL is not a reference to the repository.
 */
export function referencesOf(text: string): Reference[] {
  const source = text.slice(0, MAX_TEXT_CHARS);
  const quoted = new Set<string>();
  for (const m of source.matchAll(/`([^`\n]{1,120})`/g)) quoted.add(m[1]!.trim());
  const out: Reference[] = [];
  const seen = new Set<string>();
  const add = (r: Reference) => {
    if (out.length >= MAX_REFERENCES || seen.has(r.key)) return;
    seen.add(r.key);
    out.push(r);
  };
  for (const raw of source.split(/[\s`'"<>,;{}|]+/)) {
    if (out.length >= MAX_REFERENCES) break;
    let token = raw;
    while (token.length > 0 && ".:;!?".includes(token[token.length - 1]!)) token = token.slice(0, -1);
    const call = /\(\)?$/.test(token);
    if (call) token = token.replace(/\(\)?$/, "");
    if (token === "" || token.includes("://") || hasControl(token)) continue;
    const located = /^(.+?):(\d+)(?:-\d+)?$/.exec(token);
    const bare = located ? located[1]! : token;
    const slash = bare.includes("/");
    const dot = bare.lastIndexOf(".");
    const ext = dot > 0 ? bare.slice(dot + 1) : "";
    if (slash || EXTENSIONS.has(ext)) {
      if (!slash && !EXTENSIONS.has(ext)) continue;
      const line = located ? Number(located[2]) : undefined;
      add({ kind: "path", key: `path\0${bare}\0${line ?? ""}`, path: bare, ...(line !== undefined && line > 0 ? { line } : {}) });
      continue;
    }
    // `Type.method` and `obj.method()`: the last segment names the definition.
    const name = bare.includes(".") ? bare.slice(bare.lastIndexOf(".") + 1) : bare;
    if (!IDENTIFIER.test(name)) continue;
    if (call || quoted.has(raw) || quoted.has(bare) || CODE_SHAPED.test(name)) add({ kind: "symbol", key: `symbol\0${name}`, name });
  }
  return out;
}

/** One resolved place: a head file and the line the window centres on. */
interface Place {
  path: string;
  real: string;
  line: number;
}

type Resolved = { place: Place } | { unresolved: true } | { unread: UnreadReason };
export type UnreadReason = "too_big" | "binary" | "unreadable";

/** The definition keywords a symbol search matches; a method of a class is not one, so it stays unresolved. */
const DEFINITION = "(function\\*?|class|interface|type|enum|struct|trait|def|fn|func|const|let|var|val|object|record|protocol|module|impl)";

function definitionPattern(name: string): string {
  const id = name.replaceAll("$", "\\$");
  return `(^|[^A-Za-z0-9_$])${DEFINITION}[[:space:]]+${id}([^A-Za-z0-9_$]|$)|(^|[^A-Za-z0-9_$])func[[:space:]]*\\([^)]*\\)[[:space:]]*${id}[[:space:]]*\\(`;
}

export interface ResolveIo {
  git: GitRunner;
  /** The clock for the symbol budget; `Date.now` by default. */
  now?: () => number;
}

/**
 * Resolves references against one head. The tracked file list is read once, only when a basename needs it.
 * Order, for one reference, stops at the first step that yields exactly one file; a step that yields several ends it
 * unresolved, because an ambiguous name is not evidence.
 */
export class HeadResolver {
  private readonly resolveFile: (path: string) => string | null;
  private byBase: Map<string, string[]> | null | undefined;
  private readonly symbols = new Map<string, Resolved>();
  private spentMs = 0;

  constructor(
    private readonly headDir: string,
    private readonly io: ResolveIo = { git: spawnGit },
  ) {
    this.resolveFile = repoFileResolver(headDir);
  }

  resolve(ref: Reference, candidatePath: string): Resolved {
    if (ref.kind === "symbol") return this.symbol(ref.name);
    return this.path(ref, candidatePath);
  }

  private place(path: string, line: number): Resolved {
    if (path === "" || hasControl(path) || path.includes("\\")) return { unresolved: true };
    const real = this.resolveFile(path);
    if (real === null) return { unresolved: true };
    return { place: { path, real, line } };
  }

  private path(ref: Extract<Reference, { kind: "path" }>, candidatePath: string): Resolved {
    const line = ref.line ?? 1;
    const token = ref.path;
    const relative = token.startsWith("./") || token.startsWith("../");
    // 1. A repo-relative path, with an optional `:line`; a bare file name is one too, at the root.
    if (!relative) {
      const hit = this.place(token, line);
      if ("place" in hit) return hit;
    }
    // 2. A path relative to the file the question is about; a bare file name is a sibling.
    const joined = posix.normalize(posix.join(posix.dirname(candidatePath), token));
    if (!joined.startsWith("../") && joined !== ".." && !posix.isAbsolute(joined)) {
      const hit = this.place(joined, line);
      if ("place" in hit) return hit;
    }
    if (token.includes("/") || relative) return { unresolved: true };
    // 3. A basename that matches exactly one tracked file.
    const matches = this.basenames()?.get(token);
    if (matches === undefined || matches.length !== 1) return { unresolved: true };
    return this.place(matches[0]!, line);
  }

  private basenames(): Map<string, string[]> | null {
    if (this.byBase !== undefined) return this.byBase;
    const listed = trackedFiles(this.headDir, this.io.git);
    if ("failed" in listed || listed.files.length > MAX_TRACKED) return (this.byBase = null);
    const map = new Map<string, string[]>();
    for (const file of listed.files) {
      const base = file.slice(file.lastIndexOf("/") + 1);
      const list = map.get(base);
      if (list === undefined) map.set(base, [file]);
      else if (list.length < 2) list.push(file);
    }
    return (this.byBase = map);
  }

  /** A symbol with exactly one definition among at most `SYMBOL_RESULTS` results found in `SYMBOL_SEARCH_MS`. */
  private symbol(name: string): Resolved {
    const known = this.symbols.get(name);
    if (known !== undefined) return known;
    // Past the cap a name is not searched: it resolves to nothing, like an ambiguous one.
    const found = this.symbols.size >= MAX_SYMBOL_SEARCHES ? ({ unresolved: true } as const) : this.search(name);
    if (this.symbols.size < MAX_SYMBOL_SEARCHES) this.symbols.set(name, found);
    return found;
  }

  private search(name: string): Resolved {
    // Out of the review's symbol budget a name is not searched: it resolves to nothing, like an ambiguous one.
    const left = SYMBOL_BUDGET_MS - this.spentMs;
    if (left <= 0) return { unresolved: true };
    const now = this.io.now ?? Date.now;
    const started = now();
    // `-o` prints one row per match, so two definitions on one line are two rows; `--null` ends the file name with a NUL,
    // so a name that holds `:` cannot be read as a path and a line number.
    const run = this.io.git(["grep", "--null", "-n", "-o", "-I", "-E", "--no-recurse-submodules", "-e", definitionPattern(name)], {
      cwd: this.headDir,
      timeoutMs: Math.min(SYMBOL_SEARCH_MS, left),
      maxBytes: 64 * 1024,
    });
    this.spentMs += Math.max(0, now() - started);
    if (run.timedOut || run.outputCut || run.error || (run.status !== 0 && run.status !== 1)) return { unresolved: true };
    const rows = run.stdout
      .split("\n")
      .filter((r) => r !== "")
      .slice(0, SYMBOL_RESULTS);
    if (rows.length !== 1) return { unresolved: true };
    const m = /^([^\0]+)\0(\d+)\0/.exec(rows[0]!);
    if (!m) return { unresolved: true };
    return this.place(m[1]!, Number(m[2]));
  }
}

/** A head file's lines, or why it was not read. */
export function readLines(real: string): { lines: string[] } | { unread: UnreadReason } {
  try {
    if (statSync(real).size > MAX_FILE_BYTES) return { unread: "too_big" };
    const text = readFileSync(real, "utf8");
    if (text.slice(0, 8000).includes("\u0000")) return { unread: "binary" };
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return { lines: lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)) };
  } catch {
    return { unread: "unreadable" };
  }
}

/** A line cut to `MAX_LINE_CHARS` code points, with an ellipsis, never in the middle of a character. */
function clip(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const points = Array.from(line.slice(0, MAX_LINE_CHARS * 2));
  return points.length > MAX_LINE_CHARS || line.length > MAX_LINE_CHARS * 2 ? `${points.slice(0, MAX_LINE_CHARS).join("")}…` : line;
}

/** The window of at most `SNIPPET_WINDOW` lines centred on `line`, kept inside the file; an empty file has none. */
export function windowOf(total: number, line: number): [number, number] | null {
  if (total <= 0) return null;
  const centre = Math.min(Math.max(1, line), total);
  let from = Math.max(1, centre - Math.floor(SNIPPET_WINDOW / 2));
  const to = Math.min(total, from + SNIPPET_WINDOW - 1);
  from = Math.max(1, to - SNIPPET_WINDOW + 1);
  return [from, to];
}

export interface Snippet {
  id: string;
  path: string;
  from: number;
  to: number;
  /** The rendered, escaped block. */
  block: string;
  /** Lines of the window left out to fit the cap. */
  cutLines: number;
}

/** What one candidate got: the snippets it shows (its first use of each carries the text), and what it did not get. */
export interface QuestionEvidence {
  /** Snippet ids, in order. */
  snippets: string[];
  /** References that named no one file or definition. */
  unresolved: number;
  /** Named files that were not read, by reason. */
  unread: Partial<Record<UnreadReason, number>>;
  /** Resolved snippets beyond `SNIPPETS_PER_QUESTION`. */
  overLimit: number;
  /** Resolved snippets left out whole by the byte cap. */
  capped: number;
}

export interface VerifyEvidence {
  snippets: Snippet[];
  byCandidate: Map<string, QuestionEvidence>;
  /** Snippets, each counted once, left out whole by the byte cap. */
  omitted: number;
  /** Bytes of the rendered snippets, markers excluded. */
  bytes: number;
}

function renderBlock(id: string, path: string, from: number, lines: string[], cutLines: number): string {
  const width = String(from + lines.length - 1).length;
  const body = lines.map((text, i) => `${String(from + i).padStart(width)}  ${clip(text)}`).join("\n");
  const marker = cutLines > 0 ? `\n(${cutLines} more line(s) of this window cut: the cap on snippets)` : "";
  return `<snippet id="${id}" path="${esc(path)}" lines="${from}-${from + lines.length - 1}">\n${esc(body)}${marker}\n</snippet>`;
}

/**
 * The snippets of the promoted questions of one review. `questions` are the candidates with their `missing_evidence`,
 * in candidate order. Per question at most `SNIPPETS_PER_QUESTION` snippets of `SNIPPET_WINDOW` lines; in all at most
 * `SNIPPET_BYTES` UTF-8 bytes, one snippet per question before any second one; a snippet two questions share is
 * rendered once and referenced by both; a snippet the cap cuts keeps its first lines and says so.
 */
export function gatherVerifyEvidence(p: {
  headDir: string;
  questions: readonly { id: string; path: string; missingEvidence: string }[];
  io?: ResolveIo;
}): VerifyEvidence {
  const resolver = new HeadResolver(p.headDir, p.io);
  const files = new Map<string, { lines: string[] } | { unread: UnreadReason }>();
  const read = (place: Place) => {
    let hit = files.get(place.real);
    if (hit === undefined) files.set(place.real, (hit = readLines(place.real)));
    return hit;
  };
  type Pick = { place: Place; from: number; to: number; lines: string[] };
  const picks = new Map<string, Pick[]>();
  const byCandidate = new Map<string, QuestionEvidence>();
  for (const q of p.questions) {
    const evidence: QuestionEvidence = { snippets: [], unresolved: 0, unread: {}, overLimit: 0, capped: 0 };
    byCandidate.set(q.id, evidence);
    const mine: Pick[] = [];
    const taken = new Set<string>();
    for (const ref of referencesOf(q.missingEvidence)) {
      const hit = resolver.resolve(ref, q.path);
      if (!("place" in hit)) {
        if ("unresolved" in hit) evidence.unresolved++;
        continue;
      }
      const got = read(hit.place);
      if ("unread" in got) {
        evidence.unread[got.unread] = (evidence.unread[got.unread] ?? 0) + 1;
        continue;
      }
      const win = windowOf(got.lines.length, hit.place.line);
      if (win === null) continue;
      const key = `${hit.place.real}\0${win[0]}`;
      if (taken.has(key)) continue;
      taken.add(key);
      if (mine.length >= SNIPPETS_PER_QUESTION) {
        evidence.overLimit++;
        continue;
      }
      mine.push({ place: hit.place, from: win[0], to: win[1], lines: got.lines.slice(win[0] - 1, win[1]) });
    }
    picks.set(q.id, mine);
  }
  // One snippet per question before a second one, in question order, within the byte cap.
  const budget = SNIPPET_BYTES;
  const out: Snippet[] = [];
  const byKey = new Map<string, Snippet>();
  const left = new Set<string>();
  let used = 0;
  for (let round = 0; round < SNIPPETS_PER_QUESTION; round++) {
    for (const q of p.questions) {
      const pick = picks.get(q.id)?.[round];
      if (pick === undefined) continue;
      const evidence = byCandidate.get(q.id)!;
      const key = `${pick.place.real}\0${pick.from}`;
      const shared = byKey.get(key);
      if (shared !== undefined) {
        evidence.snippets.push(shared.id);
        continue;
      }
      if (left.has(key)) {
        evidence.capped++;
        continue;
      }
      const id = `s${out.length + 1}`;
      // The whole window if it fits; else its first lines (never fewer than `MIN_CUT_LINES`) with a marker; else none.
      let lines = pick.lines;
      let block = "";
      for (let n = pick.lines.length; n >= Math.min(MIN_CUT_LINES, pick.lines.length); n--) {
        lines = pick.lines.slice(0, n);
        block = renderBlock(id, pick.place.path, pick.from, lines, pick.lines.length - n);
        if (used + bytes(block) <= budget) break;
      }
      if (used + bytes(block) > budget) {
        left.add(key);
        evidence.capped++;
        continue;
      }
      used += bytes(block);
      const snippet: Snippet = {
        id,
        path: pick.place.path,
        from: pick.from,
        to: pick.from + lines.length - 1,
        block,
        cutLines: pick.lines.length - lines.length,
      };
      out.push(snippet);
      byKey.set(key, snippet);
      evidence.snippets.push(id);
    }
  }
  return { snippets: out, byCandidate, omitted: left.size, bytes: used };
}

/** What the prompt says, inside one question, about the evidence it has: the first use of a snippet carries the text, a later one points to it. */
export function renderQuestionEvidence(evidence: VerifyEvidence, id: string, shown: Set<string>): string {
  const mine = evidence.byCandidate.get(id);
  if (mine === undefined) return "";
  const parts: string[] = [];
  for (const sid of mine.snippets) {
    if (shown.has(sid)) {
      parts.push(`<snippet-ref id="${sid}"/>`);
      continue;
    }
    shown.add(sid);
    parts.push(evidence.snippets.find((s) => s.id === sid)!.block);
  }
  const notes: string[] = [];
  if (mine.unresolved > 0)
    notes.push(`${mine.unresolved} reference(s) in the unchecked text did not name one file or one definition and are not shown`);
  const reasons = [
    mine.unread.too_big ? `${mine.unread.too_big} larger than ${MAX_FILE_BYTES / 1024} KB` : "",
    mine.unread.binary ? `${mine.unread.binary} binary` : "",
    mine.unread.unreadable ? `${mine.unread.unreadable} unreadable` : "",
  ].filter(Boolean);
  if (reasons.length > 0) notes.push(`named file(s) not read: ${reasons.join(", ")}`);
  if (mine.overLimit > 0) notes.push(`${mine.overLimit} more snippet(s) not shown: at most ${SNIPPETS_PER_QUESTION} per question`);
  if (mine.capped > 0) notes.push(`${mine.capped} snippet(s) not shown: the ${SNIPPET_BYTES / 1024} KB cap for the review`);
  if (notes.length > 0) parts.push(`<evidence-notes>${esc(notes.join("; "))}</evidence-notes>`);
  return parts.length > 0 ? `<evidence-snippets>\n${parts.join("\n")}\n</evidence-snippets>` : "";
}
