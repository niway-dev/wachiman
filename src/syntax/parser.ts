/**
 * The vendored tree-sitter runtime and grammars (docs/features/context-graph.md, the approval table in docs/features/runtime-and-dependencies.md), loaded lazily: nothing is
 * read until the first `parse` or `loadGrammar`, so a review with the context graph off pays nothing. Only
 * this folder imports `src/vendor/tree-sitter/`.
 *
 * Nothing here throws to a caller. A runtime or grammar that cannot load, or a parse that fails, gives `null`
 * and a line in `parserFailures()` saying why.
 */
import { join } from "node:path";
import type { Language, Parser, Query, Tree } from "web-tree-sitter";

export type LanguageName = "typescript" | "tsx" | "go" | "python";

const DEFAULT_VENDOR_DIR = join(import.meta.dir, "..", "vendor", "tree-sitter");
// A constant: the vendored `.d.ts` is an ambient module, which cannot type a relative `.js` import.
const RUNTIME_MODULE = "../vendor/tree-sitter/web-tree-sitter.js";
const GRAMMAR_FILE: Record<LanguageName, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  go: "tree-sitter-go.wasm",
  python: "tree-sitter-python.wasm",
};
const MAX_RECORDED_FAILURES = 50;

const EXTENSION_LANGUAGE: Record<string, LanguageName> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  jsx: "tsx",
  js: "tsx",
  mjs: "tsx",
  cjs: "tsx",
  go: "go",
};

/**
 * The grammar that parses `path`, by extension, or `null`. JavaScript goes through the TSX grammar, which accepts it.
 * Python (`.py`) is asked for by name: it is behind `WACHIMAN_EXP_GRAPH_PLUS`.
 */
export function languageFor(path: string, python = false): LanguageName | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || path.lastIndexOf("/") > dot) return null;
  const extension = path.slice(dot + 1);
  if (python && extension === "py") return "python";
  return EXTENSION_LANGUAGE[extension] ?? null;
}

type Runtime = typeof import("web-tree-sitter");

let vendorDir = DEFAULT_VENDOR_DIR;
let runtime: Promise<Runtime | null> | null = null;
const grammars = new Map<LanguageName, Promise<{ language: Language; parser: Parser } | null>>();
let failures: string[] = [];

function fail(why: string): null {
  if (failures.length < MAX_RECORDED_FAILURES && !failures.includes(why)) failures.push(why);
  return null;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

/** Why the runtime, a grammar or a parse failed so far, oldest first, without repeats. */
export const parserFailures = (): readonly string[] => failures;

/** Test hook: forget the loaded runtime and grammars and the recorded failures; `vendorDir` points the loader elsewhere. */
export function resetParserForTests(opts: { vendorDir?: string } = {}): void {
  for (const entry of grammars.values()) void entry.then((g) => g?.parser.delete()).catch(() => {});
  grammars.clear();
  queries.clear();
  runtime = null;
  failures = [];
  vendorDir = opts.vendorDir ?? DEFAULT_VENDOR_DIR;
}

function loadRuntime(): Promise<Runtime | null> {
  runtime ??= (async () => {
    try {
      const dir = vendorDir;
      const mod = (await import(RUNTIME_MODULE)) as Runtime;
      await mod.Parser.init({ locateFile: (name: string) => join(dir, name) });
      return mod;
    } catch (e) {
      return fail(`tree-sitter runtime did not load: ${describe(e)}`);
    }
  })();
  return runtime;
}

function loadEntry(name: LanguageName) {
  let entry = grammars.get(name);
  if (!entry) {
    const dir = vendorDir;
    entry = (async () => {
      const mod = await loadRuntime();
      if (!mod) return null;
      try {
        const language = await mod.Language.load(join(dir, GRAMMAR_FILE[name]));
        const parser = new mod.Parser();
        parser.setLanguage(language);
        return { language, parser };
      } catch (e) {
        return fail(`tree-sitter grammar ${name} did not load: ${describe(e)}`);
      }
    })();
    grammars.set(name, entry);
  }
  return entry;
}

/** The loaded grammar, for compiling queries against it; `null` when it cannot load. Memoized. */
export async function loadGrammar(name: LanguageName): Promise<Language | null> {
  return (await loadEntry(name))?.language ?? null;
}

const queries = new Map<string, Query | null>();

/** A query compiled once per grammar and source text; `null` (and a recorded failure) when the grammar or the query is rejected. */
export async function compileQuery(name: LanguageName, source: string): Promise<Query | null> {
  const key = `${name}\0${source}`;
  if (queries.has(key)) return queries.get(key)!;
  const language = await loadGrammar(name);
  let query: Query | null = null;
  if (language && runtime) {
    try {
      const mod = await runtime;
      query = mod ? new mod.Query(language, source) : null;
    } catch (e) {
      fail(`tree-sitter query for ${name} did not compile: ${describe(e)}`);
    }
  }
  queries.set(key, query);
  return query;
}

export type Parsed = {
  language: LanguageName;
  /** The caller owns it and calls `tree.delete()` when done: the tree lives in WASM memory. */
  tree: Tree;
  /** The tree holds ERROR or MISSING nodes. The nodes that parsed are still usable. */
  hasError: boolean;
};

/** Parses `source` with the grammar for `path`'s extension. `null` for an unsupported path or any failure. */
export async function parse(path: string, source: string, python = false): Promise<Parsed | null> {
  const language = languageFor(path, python);
  if (!language) return null;
  const entry = await loadEntry(language);
  if (!entry) return null;
  try {
    const tree = entry.parser.parse(source);
    if (!tree) return fail(`tree-sitter returned no tree for ${path}`);
    return { language, tree, hasError: tree.rootNode.hasError };
  } catch (e) {
    entry.parser.reset();
    return fail(`tree-sitter failed on ${path}: ${describe(e)}`);
  }
}
