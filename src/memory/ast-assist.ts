/**
 * The tree-sitter assists of the memory seed and `memory check` (layer 4 of
 * https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md, AC14 to AC16), on the syntax index of docs/features/context-graph.md.
 *
 * Three questions the index can answer without a model, and each answer is advice for a person:
 *
 * - AC14, scope counterexamples: which files outside a draft's `scope` define or use a symbol the draft
 *   names. The scope is never changed; the files are listed next to the draft.
 * - AC15, named symbols: whether a symbol a rule names is `found`, `missing`, `ambiguous` or `unsupported`
 *   in the checked-out tree. A found symbol proves nothing about the rule, so it never marks an entry valid.
 * - AC16, area table: a starter `index.md` table from the workspace packages and Go packages the index
 *   parsed, or from the directory structure when no grammar covers the repository.
 *
 * Every function but `openAssist` is pure. `openAssist` never throws: with no supported file, or a tree
 * that is not the one asked for, it says why and the caller prints nothing but that note.
 */
import { indexableFiles } from "../context-graph/indexable";
import type { GitRunner } from "../evidence";
import { buildIndex, type SyntaxIndex } from "../syntax/index.ts";
import { languageFor } from "../syntax/parser.ts";
import { globsOf, matchesGlob } from "./load";
import { concreteSymbols } from "./seed-invariants";

/** What the index found for one named symbol. */
export type SymbolStatus = "found" | "missing" | "ambiguous" | "unsupported";

export interface SymbolCheck {
  /** The symbol as the entry wrote it, such as `markCopySeen` or `Store.write`. */
  symbol: string;
  status: SymbolStatus;
  /** Files that define it (for `found` and `ambiguous`), at most `MAX_FILES`. */
  definedIn: string[];
}

/** What an assist knows about the tree: its files and the syntax index built from them. */
export interface Assist {
  /** The repository's files the assist looked at: tracked at the base commit. */
  files: string[];
  index: SyntaxIndex;
}

export const MAX_FILES = 5;
/** An area table needs a directory with at least this many source files to be worth a row. */
export const MIN_AREA_FILES = 3;
export const MAX_AREAS = 12;

const FILE_SUFFIX = /\.(?:[cm]?[jt]sx?|go|md|json|ya?ml|py|rs|sh|toml|css|html|lock|txt)$/i;
const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/**
 * The code-styled symbols a text names: the backticked words that read as an identifier, a dotted
 * path or a call (`parseMemoryFile`, `Store.write`, `flush()`). A backticked file name, a glob, a
 * command or a plain lowercase word (`true`, `kind`) is not a symbol.
 */
export function namedSymbols(text: string): string[] {
  const out = new Set<string>();
  for (const span of text.matchAll(/`([^`\n]+)`/g)) {
    const raw = span[1]!.trim();
    const call = raw.endsWith("()");
    const word = call ? raw.slice(0, -2) : raw;
    if (!IDENTIFIER.test(word) || FILE_SUFFIX.test(word)) continue;
    const last = word.split(".").pop()!;
    // A plain lowercase word with no call, dot or underscore is prose, not code.
    if (!call && !word.includes(".") && !/[A-Z_$0-9]/.test(word.slice(1))) continue;
    if (last.length < 3) continue;
    out.add(word);
  }
  return [...out];
}

const nameOf = (symbol: string) => symbol.split(".").pop()!;

/**
 * `found`, `missing`, `ambiguous` or `unsupported` for one symbol. `scope` narrows an ambiguous name to
 * the files the entry is about. An index that is truncated, or skipped a file other than a minified one, answers
 * `unsupported` instead of `missing`, because it cannot prove a name absent. A symbol only referenced, never defined, is `found`: it comes from outside
 * the parsed files, such as a library, and "found" then says only that the code uses the name.
 */
export function checkSymbol(index: SyntaxIndex, symbol: string, scopeFiles: readonly string[] = []): SymbolCheck {
  const supportedScope = scopeFiles.length === 0 || scopeFiles.some((f) => languageFor(f) !== null);
  if (index.parsed === 0 || !supportedScope) return { symbol, status: "unsupported", definedIn: [] };
  const name = nameOf(symbol);
  const qualifier = symbol.includes(".") ? symbol.split(".").slice(-2)[0] : undefined;
  let defs = index.defsByName.get(name) ?? [];
  if (qualifier && defs.some((d) => d.container === qualifier)) defs = defs.filter((d) => d.container === qualifier);
  if (defs.length === 0) {
    const referenced = (index.refsByName.get(name) ?? []).length > 0;
    const complete = !index.truncated && index.skipped.every((f) => f.reason === "minified");
    return { symbol, status: referenced ? "found" : complete ? "missing" : "unsupported", definedIn: [] };
  }
  const inScope = scopeFiles.length > 0 ? defs.filter((d) => scopeFiles.includes(d.file)) : [];
  const chosen = inScope.length > 0 ? inScope : defs;
  const files = [...new Set(chosen.map((d) => d.file))];
  return { symbol, status: files.length > 1 ? "ambiguous" : "found", definedIn: files.slice(0, MAX_FILES) };
}

export interface EntryText {
  id: string;
  title: string;
  scope: string;
  rule: string;
  why: string;
  holdsWhile?: string;
}

export interface SymbolWarning {
  entry: string;
  title: string;
  symbol: string;
  status: "missing" | "ambiguous";
  definedIn: string[];
}

export interface SymbolReport {
  warnings: SymbolWarning[];
  /** Entries whose symbols could not be checked because no grammar covers their scope. */
  unsupported: string[];
  /** `holds while` gaps: a found symbol's file is in neither the scope nor `holds while`. Suggestions only. */
  suggestions: { entry: string; symbol: string; file: string }[];
  checked: number;
}

const coveredBy = (globs: string[], file: string) => globs.some((g) => matchesGlob(g, file));

/** AC15: every named symbol of every entry, checked against the index. Never throws; marks nothing valid. */
export function checkEntrySymbols(entries: readonly EntryText[], assist: Assist): SymbolReport {
  const report: SymbolReport = { warnings: [], unsupported: [], suggestions: [], checked: 0 };
  for (const e of entries) {
    const symbols = namedSymbols(`${e.rule}\n${e.why}`);
    if (symbols.length === 0) continue;
    const scopeGlobs = globsOf(e.scope);
    const scopeFiles = assist.files.filter((f) => coveredBy(scopeGlobs, f));
    const holds = globsOf((e.holdsWhile ?? "").replaceAll("`", ""));
    let unsupported = false;
    for (const symbol of symbols) {
      const check = checkSymbol(assist.index, symbol, scopeFiles);
      report.checked++;
      if (check.status === "unsupported") unsupported = true;
      else if (check.status === "missing" || check.status === "ambiguous")
        report.warnings.push({ entry: e.id, title: e.title, symbol, status: check.status, definedIn: check.definedIn });
      else if (check.definedIn.length === 1 && !coveredBy(scopeGlobs, check.definedIn[0]!) && !coveredBy(holds, check.definedIn[0]!))
        report.suggestions.push({ entry: e.id, symbol, file: check.definedIn[0]! });
    }
    if (unsupported) report.unsupported.push(e.id);
  }
  return report;
}

/** The lines `memory check` prints for a report: warnings and suggestions, never an exit code. */
export function renderSymbolReport(report: SymbolReport): string[] {
  const lines: string[] = [];
  for (const w of report.warnings) {
    lines.push(
      w.status === "missing"
        ? `warning: entry ${w.entry} names \`${w.symbol}\`, which no parsed file defines or uses; the entry may be out of date.`
        : `warning: entry ${w.entry} names \`${w.symbol}\`, which ${w.definedIn.length} files define (${w.definedIn.join(", ")}); name the one it means.`,
    );
  }
  for (const s of report.suggestions) {
    lines.push(
      `suggestion: entry ${s.entry} names \`${s.symbol}\`, defined in ${s.file}, which its scope and \`holds while\` do not cover.`,
    );
  }
  if (report.unsupported.length > 0)
    lines.push(
      `note: ${report.unsupported.length} entr${report.unsupported.length === 1 ? "y names" : "ies name"} a symbol the syntax index cannot check, for a language it does not parse or because it did not cover every file (${report.unsupported.join(", ")}); not checked.`,
    );
  return lines;
}

const isTestFile = (file: string) => /(?:\.test\.|\.spec\.|_test\.go$|(?:^|\/)(?:tests?|__tests__)\/)/.test(file);

export interface Counterexample {
  symbol: string;
  file: string;
  role: "defines" | "uses";
}

/**
 * AC14: files outside `scope` that define or use a symbol the draft names, test files left out. At most
 * `MAX_FILES`, definitions first. It reads the draft and the index and changes neither.
 */
export function scopeCounterexamples(draft: { scope: string; rule: string; why: string }, assist: Assist): Counterexample[] {
  const globs = globsOf(draft.scope);
  const names = new Set([...namedSymbols(`${draft.rule}\n${draft.why}`).map(nameOf), ...concreteSymbols(draft.rule)]);
  const found = new Map<string, Counterexample>();
  const consider = (file: string, symbol: string, role: Counterexample["role"]) => {
    if (coveredBy(globs, file) || isTestFile(file)) return;
    const earlier = found.get(file);
    if (!earlier || (earlier.role === "uses" && role === "defines")) found.set(file, { symbol, file, role });
  };
  for (const name of names) {
    for (const d of assist.index.defsByName.get(name) ?? []) consider(d.file, name, "defines");
    for (const r of assist.index.refsByName.get(name) ?? []) consider(r.file, name, "uses");
  }
  return [...found.values()]
    .sort((a, b) => (a.role === b.role ? a.file.localeCompare(b.file) : a.role === "defines" ? -1 : 1))
    .slice(0, MAX_FILES);
}

export interface Area {
  glob: string;
  /** The area file the row maps to. */
  file: string;
  /** Source files under the glob. */
  files: number;
  basis: "workspace package" | "go package" | "directory";
}

/** Directories that group packages rather than being one: their children are the areas. */
const CONTAINERS = new Set(["src", "apps", "packages", "libs", "lib", "services", "internal", "cmd", "pkg", "modules", "crates"]);

const NOT_SOURCE = /\.(?:mdx?|json|lock|txt|svg|png|jpe?g|gif|ico|ya?ml|toml|csv|snap)$/i;

const slug = (glob: string) =>
  `${
    glob
      .replace(/\/\*\*$/, "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "root"
  }.md`;

/** The area a path belongs to by directory structure: the first directory, or the first two under a container. */
function areaDirOf(path: string): string | undefined {
  const parts = path.split("/");
  if (parts.length < 2) return undefined;
  return CONTAINERS.has(parts[0]!) && parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

/**
 * AC16: a starter area table. Each workspace package the index read is an area, then each Go package
 * grouped by its first directories; what neither covers is grouped by directory. Areas with fewer than
 * `MIN_AREA_FILES` source files are left out. The caller prints it as a proposal; nothing is written.
 */
export function proposeAreaTable(assist: Assist): Area[] {
  // With no grammar for any file the directory structure is all there is: every file that is not documentation or data counts.
  const parsed = assist.files.some((f) => languageFor(f) !== null);
  const source = assist.files.filter((f) => !isTestFile(f) && (parsed ? languageFor(f) !== null : !NOT_SOURCE.test(f)));
  const counts = new Map<string, Area>();
  const add = (dir: string, basis: Area["basis"]) => {
    const glob = `${dir}/**`;
    const area = counts.get(glob);
    if (area) area.files++;
    else counts.set(glob, { glob, file: slug(glob), files: 1, basis });
  };
  const packageDirs = [...new Set([...assist.index.modules.packages.values()])].filter((d) => d !== "." && d !== "");
  for (const file of source) {
    const owner = packageDirs.filter((d) => file.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
    if (owner) {
      add(owner, "workspace package");
      continue;
    }
    const goPackage = assist.index.packageByFile.get(file);
    const goDir = goPackage && goPackage !== "." ? areaDirOf(`${goPackage}/x`) : undefined;
    if (goDir) {
      add(goDir, "go package");
      continue;
    }
    const dir = areaDirOf(file);
    if (dir) add(dir, "directory");
  }
  return [...counts.values()]
    .filter((a) => a.files >= MIN_AREA_FILES)
    .sort((a, b) => b.files - a.files || a.glob.localeCompare(b.glob))
    .slice(0, MAX_AREAS);
}

/** The area table as `index.md` rows, for a person to review and copy; `memory check` reads these rows. */
export const renderAreaTable = (areas: readonly Area[]): string =>
  areas.length === 0 ? "" : `| Glob | Area file |\n| --- | --- |\n${areas.map((a) => `| ${a.glob} | ${a.file} |`).join("\n")}`;

/**
 * The files of the commit (`git ls-tree`), or, with no commit named, the files of the working tree: tracked
 * ones and untracked ones that are not ignored, which is what an author is about to commit.
 */
function filesOf(git: GitRunner, repoDir: string, sha: string | undefined): string[] | undefined {
  const args =
    sha === undefined ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"] : ["ls-tree", "-r", "-z", "--name-only", sha];
  const r = git(args, { cwd: repoDir, timeoutMs: 30_000, maxBytes: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : undefined;
}

export type AssistOpen = { assist: Assist } | { note: string };

/**
 * The syntax index of the working tree, when it is the tree of `sha`. The index reads files from disk, so
 * for another commit the assist would describe the wrong code: it says so and stays out of the way.
 * With no file of a supported language the index is empty (`index.parsed` is 0).
 */
export async function openAssist(repoDir: string, sha: string | undefined, git: GitRunner): Promise<AssistOpen> {
  try {
    const head = git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], { cwd: repoDir, timeoutMs: 30_000 });
    const headSha = head.status === 0 ? head.stdout.trim() : undefined;
    if (sha !== undefined && headSha !== sha)
      return {
        note: `the tree-sitter assists read the checked-out tree, and ${sha.slice(0, 7)} is not checked out; check it out to get them.`,
      };
    const tracked = filesOf(git, repoDir, sha);
    if (!tracked) return { note: "the tree-sitter assists could not list the files of the repository." };
    const files = indexableFiles(tracked, []);
    // With no file of a supported language the index is empty and every symbol is `unsupported`; the area table still has the directories.
    const index = await buildIndex(repoDir, files);
    return { assist: { files, index } };
  } catch (error) {
    return { note: `the tree-sitter assists failed (${error instanceof Error ? error.message : String(error)}); nothing was lost.` };
  }
}

export interface SeedAssist {
  /** Why the assists did not run, when they did not. */
  note?: string;
  /** AC14: the counterexamples of each draft, by entry id; a draft with none is absent. */
  counterexamples: Map<string, Counterexample[]>;
  /** AC16: the proposed area table, empty when none was asked for or none is worth proposing. */
  areas: Area[];
}

/**
 * The assists of one seed run: scope counterexamples for each draft (AC14) and, when `wantAreas`, an area
 * table (AC16). Builds the index only when there is something to answer, and says why when it cannot.
 */
export async function seedAssist(
  repoDir: string,
  sha: string,
  git: GitRunner,
  drafts: readonly { id: string; scope: string; rule: string; why: string }[],
  wantAreas: boolean,
): Promise<SeedAssist> {
  const none: SeedAssist = { counterexamples: new Map(), areas: [] };
  if (drafts.length === 0 && !wantAreas) return none;
  const opened = await openAssist(repoDir, sha, git);
  if ("note" in opened) return { ...none, note: opened.note };
  const unparsed = opened.assist.index.parsed === 0;
  const counterexamples = new Map<string, Counterexample[]>();
  for (const d of drafts) {
    const found = scopeCounterexamples(d, opened.assist);
    if (found.length > 0) counterexamples.set(d.id, found);
  }
  return {
    ...(unparsed
      ? {
          note: `no file of a language the syntax index parses: no scope counterexamples are listed${wantAreas ? ", and the area table follows the directory structure" : ""}.`,
        }
      : {}),
    counterexamples,
    areas: wantAreas ? proposeAreaTable(opened.assist) : [],
  };
}

/** The lines shown under a draft: the files outside its scope that handle what it names. The scope is not changed. */
export function renderCounterexamples(found: readonly Counterexample[] | undefined): string {
  if (!found || found.length === 0) return "";
  return `scope counterexamples (files outside the proposed scope that name what this entry names; the scope is unchanged):\n${found
    .map((c) => `  - ${c.file} ${c.role} \`${c.symbol}\``)
    .join("\n")}`;
}

/** The text a seed run appends: the note, or the area table proposal. Counterexamples are shown with each draft. */
export function renderSeedAssistTail(assist: SeedAssist | undefined): string {
  if (!assist) return "";
  const out: string[] = [];
  if (assist.note) out.push(`note: ${assist.note}`);
  if (assist.areas.length > 0)
    out.push(
      `Proposed area table for .wachiman/memory/index.md (from ${[...new Set(assist.areas.map((a) => a.basis))].join(" and ")}; a starting point, edit it and write the area files yourself):\n${renderAreaTable(assist.areas)}`,
    );
  return out.join("\n");
}

/** The JSON of a seed assist, for `--format json`. */
export const seedAssistJson = (assist: SeedAssist | undefined) =>
  assist
    ? {
        ...(assist.note ? { note: assist.note } : {}),
        scopeCounterexamples: Object.fromEntries(assist.counterexamples),
        areaTable: assist.areas,
      }
    : undefined;
