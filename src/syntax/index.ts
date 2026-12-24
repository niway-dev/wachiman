/**
 * The in-memory syntax index of a checked-out head (docs/features/context-graph.md): every definition by name, every call and
 * selector occurrence by name with the definition that holds it, every file's imports, and the Go package
 * (directory) of every Go file. Built once per review from the files the caller names; never persisted.
 *
 * It never throws. A file it cannot read, parse or query is listed in `skipped`; a file whose tree holds
 * ERROR nodes is listed in `errorFiles` and still contributes what parsed. When the time budget runs out the
 * index holds what it had and `truncated` is true.
 */
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { readHeadLines } from "../evidence.ts";
import { emptyModuleMap, isModuleConfig, readModuleConfig, type ModuleMap } from "./modules.ts";
import { languageFor, parse, parserFailures } from "./parser.ts";
import { extractFacts, extractTypeRefs, type Def, type Import, type Occurrence } from "./queries.ts";

export type { Def, Import, Occurrence } from "./queries.ts";

/** An occurrence with the file it is in and the innermost definition that holds its line. */
export type Ref = Occurrence & { file: string; enclosing: Def | null };

export type IndexOptions = {
  /** Wall clock for the whole build. Default 20 s. */
  timeBudgetMs?: number;
  /** Files larger than this are skipped. Default 512 KB. */
  maxFileBytes?: number;
  now?: () => number;
  /** `WACHIMAN_EXP_GRAPH_PLUS`: parse `.py` files too. */
  python?: boolean;
  /** `WACHIMAN_EXP_GRAPH_PLUS`: record where TypeScript files name a type (`typeRefsByName`). */
  typeRefs?: boolean;
  /** Files the time budget never drops: the change's own files, which the graph's symbols come from. */
  keep?: ReadonlySet<string>;
};

export type SyntaxIndex = {
  defsByName: Map<string, Def[]>;
  defsByFile: Map<string, Def[]>;
  refsByName: Map<string, Ref[]>;
  /** TypeScript type references by name, kept apart from `refsByName`. Empty unless `typeRefs` was asked for. */
  typeRefsByName: Map<string, Ref[]>;
  importsByFile: Map<string, Import[]>;
  /** Go files only: the repository-relative directory, which is the package. `.` for the root. */
  packageByFile: Map<string, string>;
  /** Workspace package names and tsconfig `paths` aliases, read from the tracked config files in the list. */
  modules: ModuleMap;
  /** The innermost definition (fields excluded) whose lines hold `line` (1-based) in `file`, or `null`. */
  enclosingDef: (file: string, line: number) => Def | null;
  truncated: boolean;
  /** Files of a supported language the time budget left unread. */
  unindexed: number;
  /** Files parsed and read for facts. */
  parsed: number;
  skipped: { file: string; reason: string }[];
  errorFiles: string[];
  /** Why the runtime, a grammar or a query failed, if it did. */
  failures: string[];
  ms: number;
};

export const DEFAULT_TIME_BUDGET_MS = 20_000;
export const MAX_FILE_BYTES = 512 * 1024;

const MINIFIED = /\.min\.[cm]?js$/;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** Smaller range wins; on equal ranges the later definition (the more specific one) wins. */
function innermost(defs: Def[] | undefined, line: number): Def | null {
  let best: Def | null = null;
  for (const d of defs ?? []) {
    // A field or an interface method signature belongs to the type around it, never a symbol of its own.
    if (d.kind === "field" || d.kind === "interface_method" || line < d.startLine || line > d.endLine) continue;
    if (!best || d.endLine - d.startLine <= best.endLine - best.startLine) best = d;
  }
  return best;
}

/** Parses the files of `files` (repository-relative paths) that have a supported language and indexes them. */
export async function buildIndex(repoRoot: string, files: string[], opts: IndexOptions = {}): Promise<SyntaxIndex> {
  const now = opts.now ?? Date.now;
  const budget = opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const maxBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const started = now();
  const index: SyntaxIndex = {
    defsByName: new Map(),
    defsByFile: new Map(),
    refsByName: new Map(),
    typeRefsByName: new Map(),
    importsByFile: new Map(),
    packageByFile: new Map(),
    modules: emptyModuleMap(),
    enclosingDef: (file, line) => innermost(index.defsByFile.get(file), line),
    truncated: false,
    unindexed: 0,
    parsed: 0,
    skipped: [],
    errorFiles: [],
    failures: [],
    ms: 0,
  };

  for (const file of files) {
    if (!isModuleConfig(file)) continue;
    const lines = readHeadLines(repoRoot, file);
    if (lines) readModuleConfig(index.modules, file, lines.join("\n"));
  }

  for (const file of files) {
    const language = languageFor(file, opts.python);
    if (!language) continue;
    if (!opts.keep?.has(file) && (index.truncated || now() - started >= budget)) {
      index.truncated = true;
      index.unindexed++;
      continue;
    }
    if (MINIFIED.test(file)) {
      index.skipped.push({ file, reason: "minified" });
      continue;
    }
    let source: string;
    try {
      if (lstatSync(join(repoRoot, file)).size > maxBytes) {
        index.skipped.push({ file, reason: `over ${maxBytes} bytes` });
        continue;
      }
      const lines = readHeadLines(repoRoot, file);
      if (!lines) {
        index.skipped.push({ file, reason: "unreadable" });
        continue;
      }
      source = lines.join("\n");
    } catch {
      index.skipped.push({ file, reason: "unreadable" });
      continue;
    }
    const parsed = await parse(file, source, opts.python);
    if (!parsed) {
      index.skipped.push({ file, reason: "not parsed" });
      continue;
    }
    try {
      const facts = await extractFacts(file, parsed);
      if (!facts) {
        index.skipped.push({ file, reason: "no query" });
        continue;
      }
      if (parsed.hasError) index.errorFiles.push(file);
      index.parsed++;
      index.defsByFile.set(file, facts.defs);
      for (const def of facts.defs) push(index.defsByName, def.name, def);
      for (const occurrence of facts.occurrences) {
        push(index.refsByName, occurrence.name, { ...occurrence, file, enclosing: innermost(facts.defs, occurrence.line) });
      }
      if (opts.typeRefs) {
        for (const occurrence of await extractTypeRefs(parsed)) {
          push(index.typeRefsByName, occurrence.name, { ...occurrence, file, enclosing: innermost(facts.defs, occurrence.line) });
        }
      }
      if (facts.imports.length > 0) index.importsByFile.set(file, facts.imports);
      if (language === "go") index.packageByFile.set(file, dirname(file));
    } catch {
      index.skipped.push({ file, reason: "query failed" });
    } finally {
      parsed.tree.delete();
    }
  }
  index.failures = [...parserFailures()];
  index.ms = now() - started;
  return index;
}
