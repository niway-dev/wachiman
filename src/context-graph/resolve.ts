/**
 * Step 3 of the context graph (ADR 0074): which definition does a name in a file mean?
 * Order: the same file, then the same or an imported Go package (directory) or the TypeScript modules the file imports, then
 * one unique definition in the whole index. More than one candidate at the deciding level is ambiguous; the
 * caller may ask a language server (`Resolver`) about those, and only those.
 */
import { dirname, join, normalize } from "node:path";
import type { Def, SyntaxIndex } from "../syntax/index.ts";
import { aliasStems, packageFor } from "../syntax/modules.ts";

/** A place in a file, 1-based line and 0-based column, as a language server reports it. */
export type Loc = { file: string; line: number; col?: number };

/**
 * What a language server said about a name: one place in the repository, a definition outside it (the Go standard
 * library, the module cache, `node_modules`), which proves the name is not one of the repository's, or nothing
 * usable (a timeout, an error, no answer, several places in the repository).
 */
export type ResolveResult = { kind: "local"; loc: Loc } | { kind: "external" } | null;

/** Optional, plugged in by the language-server unit. Called for ambiguous names only. */
export interface Resolver {
  definition(file: string, line: number, col: number): Promise<ResolveResult>;
}

export type Resolution = { def: Def } | { ambiguous: Def[] } | null;

export type ResolveOptions = {
  /** Variable (or `this`) to type name, for example `{ k: "KeyStore" }` from a method's receiver. */
  types?: Record<string, string>;
  /** The line of the reference, so `this` can be typed by the class around it. */
  line?: number;
  /** Drop struct fields and property selectors: a use never keeps them, so they must neither be asked about nor listed as ambiguous. */
  excludeFields?: boolean;
  /** Whether the reference is a call or a plain selector. A qualified call on an untyped receiver is never a top-level function of an unrelated file. */
  refKind?: "call" | "selector";
};

const MAX_CANDIDATES = 8;
const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Globals whose members must never resolve to a same-named method of the repository. */
const GLOBALS = new Set([
  "console",
  "Math",
  "JSON",
  "Object",
  "Array",
  "Promise",
  "process",
  "Buffer",
  "Number",
  "String",
  "Date",
  "Map",
  "Set",
  "Reflect",
  "window",
  "document",
  "globalThis",
]);

/**
 * Members of Go standard-library types (`os/exec.Cmd`, `bytes.Buffer`, `error`, `context.Context`, `sync`, `time`,
 * `testing`, `log/slog`) that a receiver of unknown type most likely means. Such a member is not asked about when no
 * candidate is in the same file or package: `cmd.Stdin` would otherwise burn a language-server question and list
 * unrelated types of the repository as candidates.
 */
const GO_COMMON_UNTYPED_MEMBERS = new Set([
  // os/exec.Cmd, io, bytes, strings
  "Stdin", "Stdout", "Stderr", "Dir", "Env", "Path", "Args", "Process",
  "Run", "Start", "Wait", "Output", "CombinedOutput", "StdinPipe", "StdoutPipe", "StderrPipe",
  "Read", "Write", "Close", "Flush", "Reset", "Bytes", "String", "Len", "Cap", "WriteString", "WriteByte",
  // error, context, sync, time, testing, fmt, log
  "Error", "Unwrap", "Is", "As",
  "Done", "Err", "Deadline", "Value",
  "Lock", "Unlock", "RLock", "RUnlock", "TryLock", "Add", "Load", "Store", "Swap", "CompareAndSwap",
  "Now", "Since", "Until", "Sub", "After", "Before", "Equal", "Unix", "UTC", "Format", "IsZero", "Stop",
  "Fatalf", "Fatal", "Errorf", "Helper", "Cleanup", "TempDir", "Context", "Skip", "Logf", "Log", "Parallel",
  "Info", "Warn", "Debug", "With",
  // database/sql
  "Query", "QueryContext", "QueryRow", "QueryRowContext", "Exec", "ExecContext", "Next", "Scan",
  "Begin", "BeginTx", "Commit", "Rollback", "Prepare", "PrepareContext",
]); // prettier-ignore

/**
 * Members of built-in JavaScript and DOM types (arrays, strings, regular expressions, maps, promises, elements, events)
 * that a receiver of unknown type most likely means. Like the Go set above, such a member is not asked about when no
 * candidate is in the same file or an imported module: `items.join(",")` would otherwise list every unrelated `join`.
 */
const TS_COMMON_UNTYPED_MEMBERS = new Set([
  // Array / Iterable
  "join", "find", "findIndex", "push", "pop", "shift", "unshift", "map", "filter", "reduce",
  "forEach", "some", "every", "includes", "indexOf", "lastIndexOf", "slice", "splice", "concat",
  "flat", "flatMap", "sort", "reverse",
  // String / RegExp
  "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "match", "matchAll",
  "startsWith", "endsWith", "toLowerCase", "toUpperCase", "substring", "padStart", "padEnd",
  "repeat", "test", "exec",
  // Map / Set / Promise / Object
  "get", "set", "has", "delete", "add", "clear", "keys", "values", "entries",
  "then", "catch", "finally", "toString", "valueOf",
  // DOM / UI events & elements
  "focus", "blur", "select", "click", "preventDefault", "stopPropagation",
  "addEventListener", "removeEventListener", "querySelector", "querySelectorAll",
]); // prettier-ignore

const knownFilesCache = new WeakMap<SyntaxIndex, Set<string>>();
function knownFiles(index: SyntaxIndex): Set<string> {
  let files = knownFilesCache.get(index);
  if (!files) {
    files = new Set([...index.defsByFile.keys(), ...index.importsByFile.keys(), ...index.packageByFile.keys()]);
    knownFilesCache.set(index, files);
  }
  return files;
}

/** The first file `stem` names: itself, with an extension, or an index file of that directory. */
function guessFile(files: Set<string>, stem: string): string | undefined {
  const base = normalize(stem);
  const bare = base.replace(/\.(?:[cm]?js|jsx)$/, "");
  const tries = [base, ...TS_EXTENSIONS.map((e) => base + e), ...TS_EXTENSIONS.map((e) => join(base, `index${e}`))];
  if (bare !== base) tries.push(...TS_EXTENSIONS.map((e) => bare + e));
  return tries.find((t) => files.has(t));
}

const under = (files: Set<string>, dir: string): string[] => {
  const prefix = dir === "." ? "" : `${dir}/`;
  return [...files].filter((f) => f.startsWith(prefix));
};

const isEntry = (f: string) => /\/(?:src\/)?index\.[cm]?[jt]sx?$/.test(f) || /^(?:src\/)?index\.[cm]?[jt]sx?$/.test(f);

/**
 * What the repository itself declares for a bare specifier: the files of a matching tsconfig alias, else of a matching
 * workspace package. `null` when it declares nothing (the specifier may still be a directory-name guess or external).
 */
function declaredFiles(index: SyntaxIndex, fromFile: string, module: string): string[] | null {
  const files = knownFiles(index);
  const stems = aliasStems(index.modules, fromFile, module);
  if (stems) {
    const hits = stems.map((s) => guessFile(files, s)).filter((f): f is string => f !== undefined);
    if (hits.length > 0) return [hits[0]!];
  }
  const pkg = packageFor(index.modules, module);
  if (pkg) {
    if (pkg.subpath === "") {
      const inside = under(files, pkg.dir);
      const entry = inside.filter((f) => isEntry(pkg.dir === "." ? f : f.slice(pkg.dir.length + 1)));
      return entry.length > 0 ? entry : inside;
    }
    const direct = [pkg.subpath, join("src", pkg.subpath)].map((s) => guessFile(files, join(pkg.dir, s))).find((f) => f !== undefined);
    if (direct) return [direct];
    return [pkg.subpath, join("src", pkg.subpath)].flatMap((s) => under(files, join(pkg.dir, s)));
  }
  return stems ? [] : null;
}

/** The indexed files a TypeScript import resolves to: relative ones by extension guessing, then tsconfig aliases, workspace packages, and last a directory-name guess. */
export function resolveModuleFiles(index: SyntaxIndex, fromFile: string, module: string): string[] {
  if (module.startsWith(".")) {
    const hit = guessFile(knownFiles(index), join(dirname(fromFile), module));
    return hit ? [hit] : [];
  }
  if (module.startsWith("node:") || module.startsWith("bun:")) return [];
  const declared = declaredFiles(index, fromFile, module);
  if (declared && declared.length > 0) return declared;
  const files = knownFiles(index);
  const parts = module.replace(/^@[^/]+\//, "").split("/");
  const dir = parts[0]!;
  const out: string[] = [];
  for (const f of files) if (f.startsWith(`${dir}/`) || f.includes(`/${dir}/`)) out.push(f);
  const entry = out.filter((f) => /\/(?:src\/)?index\.[cm]?[jt]sx?$/.test(f));
  return parts.length === 1 && entry.length > 0 ? entry : out;
}

/**
 * A module known not to be the repository's: a runtime prefix, or a bare specifier (scoped or not) that matches no
 * file through a tsconfig alias or a workspace package name, nor a directory of that name. The first two are read from
 * the repository (`index.modules`); only a match that yields a file counts, so a catch-all `*` alias does not make
 * `lodash` local. `@/x` with no matching alias
 * stays undecided (unknown alias style) and falls through to the global lookup.
 */
function isExternalModule(index: SyntaxIndex, fromFile: string, module: string): boolean {
  if (module.startsWith("node:") || module.startsWith("bun:")) return true;
  if (/^[./#~]/.test(module)) return false;
  if ((declaredFiles(index, fromFile, module) ?? []).length > 0) return false;
  if (module.startsWith("@/")) return false;
  return resolveModuleFiles(index, fromFile, module).length === 0;
}

/** The Go package directories an import path points at (the path's tail matches the directory, either way). */
function goDirsFor(index: SyntaxIndex, importPath: string): Set<string> {
  const dirs = new Set<string>();
  for (const dir of index.packageByFile.values()) {
    if (dir === ".") continue;
    if (dir === importPath || importPath.endsWith(`/${dir}`) || dir.endsWith(`/${importPath}`)) dirs.add(dir);
  }
  return dirs;
}

/** `*KeyStore`, `[]*KeyStore`, `pkg.KeyStore`, `Cache[K, V]` -> `KeyStore`, `Cache`. */
function typeNameOf(typeText: string | null): string | null {
  if (!typeText) return null;
  const m = /^(?:[*[\]\d]|map\[[^\]]*\])*(?:[A-Za-z_][\w]*\.)?([A-Za-z_]\w*)/.exec(typeText.trim());
  return m?.[1] ?? null;
}

function fieldTypeName(index: SyntaxIndex, variable: string, fromFile: string): string | null {
  const named = (index.defsByName.get(variable) ?? []).filter((d) => (d.kind === "field" || d.kind === "var") && d.typeText);
  const here = named.filter((d) => d.file === fromFile);
  const pool = here.length > 0 ? here : named;
  const types = new Set(pool.map((d) => typeNameOf(d.typeText)));
  return types.size === 1 ? ([...types][0] ?? null) : null;
}

function decide(candidates: Def[]): Resolution | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return { def: candidates[0]! };
  return { ambiguous: candidates.slice(0, MAX_CANDIDATES) };
}

export function resolveName(
  index: SyntaxIndex,
  name: string,
  qualifier: string | null,
  fromFile: string,
  opts: ResolveOptions = {},
): Resolution {
  const isGo = fromFile.endsWith(".go");
  const imports = index.importsByFile.get(fromFile) ?? [];
  const simpleQualifier = qualifier && /^[A-Za-z_$][\w$]*$/.test(qualifier) ? qualifier : null;
  const root = qualifier?.split(/[.[(]/)[0] ?? null;
  if (root && GLOBALS.has(root)) return null;

  if (simpleQualifier) {
    const imported = imports.find((i) => i.bindings.some((b) => b.local === simpleQualifier && b.imported === "*"));
    if (imported) {
      const wanted = isGo ? goDirsFor(index, imported.module) : new Set(resolveModuleFiles(index, fromFile, imported.module));
      const scoped = (index.defsByName.get(name) ?? []).filter(
        (d) => d.kind !== "field" && (isGo ? wanted.has(d.file.slice(0, d.file.lastIndexOf("/")) || ".") : wanted.has(d.file)),
      );
      return decide(scoped) ?? null;
    }
  }

  // A name or qualifier an import binds to a module known to be external (`node:fs`, a package from `node_modules`) is not the repository's.
  // An aliased (`@/x`) or unplaceable relative import is not known to be external, so it falls through to the global fallback.
  const boundLocal = qualifier ? simpleQualifier : name;
  if (!isGo && imports.some((i) => i.bindings.some((b) => b.local === boundLocal) && isExternalModule(index, fromFile, i.module)))
    return null;

  let lookup = name;
  let importedFiles: Set<string> | null = null;
  if (!isGo && !qualifier) {
    for (const i of imports) {
      for (const b of i.bindings) {
        if (b.local !== name) continue;
        if (b.imported !== "default" && b.imported !== "*") lookup = b.imported;
        importedFiles = new Set(resolveModuleFiles(index, fromFile, i.module));
      }
    }
  }

  let all = (index.defsByName.get(lookup) ?? []).filter((d) => {
    if (opts.excludeFields && d.kind === "field") return false;
    return qualifier ? true : d.kind !== "method" && d.kind !== "interface_method" && d.kind !== "field";
  });
  if (all.length === 0) return null;

  let typed = false;
  if (qualifier) {
    const typeName =
      (simpleQualifier && opts.types?.[simpleQualifier]) ||
      (simpleQualifier === "this" && opts.line !== undefined ? index.enclosingDef(fromFile, opts.line)?.container : null) ||
      (qualifier.includes(".") ? fieldTypeName(index, qualifier.split(".").pop()!, fromFile) : null) ||
      (simpleQualifier ? fieldTypeName(index, simpleQualifier, fromFile) : null);
    if (typeName) {
      const narrowed = all.filter((d) => d.container === typeName);
      if (narrowed.length > 0) {
        all = narrowed;
        typed = true;
      }
    }
  }

  // A member of a receiver whose type is unknown is ambiguous when the candidates belong to different types, however near one is.
  // An imported package or namespace qualifier is not a receiver: the import scope below decides it.
  const importedQualifier = !!simpleQualifier && imports.some((i) => i.bindings.some((b) => b.local === simpleQualifier));
  if (qualifier && !typed && !importedQualifier && isGo && GO_COMMON_UNTYPED_MEMBERS.has(name)) {
    const pkg = index.packageByFile.get(fromFile) ?? dirname(fromFile);
    const near = all.some((d) => d.file === fromFile || (index.packageByFile.get(d.file) ?? dirname(d.file)) === pkg);
    if (!near) return null;
  }
  if (qualifier && !typed && !importedQualifier && !isGo && (opts.refKind === "call" || TS_COMMON_UNTYPED_MEMBERS.has(name))) {
    const importedSet = new Set(imports.flatMap((i) => resolveModuleFiles(index, fromFile, i.module)));
    if (opts.refKind === "call") {
      all = all.filter((d) => d.container !== null || d.file === fromFile || importedSet.has(d.file));
      if (all.length === 0) return null;
    }
    if (TS_COMMON_UNTYPED_MEMBERS.has(name) && !all.some((d) => d.file === fromFile || importedSet.has(d.file))) return null;
  }
  if (qualifier && !typed && !importedQualifier && new Set(all.map((d) => d.container)).size > 1)
    return { ambiguous: all.slice(0, MAX_CANDIDATES) };

  const sameFile = decide(all.filter((d) => d.file === fromFile));
  if (sameFile) return sameFile;

  let scope: (d: Def) => boolean;
  if (isGo) {
    const dirs = new Set([index.packageByFile.get(fromFile) ?? dirname(fromFile)]);
    if (qualifier) for (const i of imports) for (const dir of goDirsFor(index, i.module)) dirs.add(dir);
    scope = (d) => dirs.has(index.packageByFile.get(d.file) ?? dirname(d.file));
  } else {
    const files = importedFiles ?? new Set(imports.flatMap((i) => resolveModuleFiles(index, fromFile, i.module)));
    scope = (d) => files.has(d.file);
  }
  const scoped = decide(all.filter(scope));
  if (scoped) return scoped;

  // A member of a receiver whose type is unknown never resolves on the strength of being the only one in the repository.
  if (qualifier && !typed && all.length === 1) return { ambiguous: all };
  return decide(all) ?? null;
}
