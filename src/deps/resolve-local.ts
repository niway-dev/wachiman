/**
 * Read-only resolution of the installed external packages that a diff imports (`WACHIMAN_READ_DEPS=1`, `wachiman local`
 * only; repository-settings opt-in rule). The agent gets the on-disk source of a library instead of guessing how it behaves.
 *
 * Strictly local: this reads files and directory entries. It never runs a tool, never opens a network connection and
 * never writes. Packages come from the checkout's own `node_modules` (TypeScript and JavaScript) and from the Go module
 * cache (Go). Source files are read from the head snapshot, because that is the commit under review.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { homedir } from "node:os";
import { delimiter, join, posix } from "node:path";

/** The most packages a review gives the agent: more would crowd the prompt and the read access for little gain. */
export const MAX_DEP_DIRS = 8;

/** The note is part of the prompt, so it stays short. Entries that do not fit are dropped, along with their directories. */
const NOTE_LIMIT_BYTES = 2048;

/** A changed file larger than this is not parsed for imports (the same cap as the syntax index). */
const MAX_SOURCE_BYTES = 512 * 1024;

const NOTE_HEAD = "Read-only source of external packages imported by this diff is available at:";
const NOTE_TAIL = "Open their implementation before assuming how a library handles edge cases.";

export type ResolvedDep = { name: string; version?: string; dir: string };

export type LocalDeps = { dirs: string[]; entries: ResolvedDep[]; note: string };

export type LocalDepsInput = {
  /** The real checkout the person runs `wachiman local` in: its `node_modules` is read. */
  localRepoDir: string;
  /** The head snapshot the review reads: its changed files and `go.mod` files are read. */
  headDir: string;
  /** Changed files, repository-relative. Deleted files and paths that leave the repository are skipped. */
  files: string[];
  /** The Go module cache, see `goModCacheOf`. */
  goModCache: string;
};

/** The Go module cache: `GOMODCACHE`, else `pkg/mod` under the first `GOPATH` entry, else `~/go/pkg/mod`. */
export function goModCacheOf(env: NodeJS.ProcessEnv): string {
  if (env.GOMODCACHE) return env.GOMODCACHE;
  const gopath = env.GOPATH?.split(delimiter)[0];
  return join(gopath || join(env.HOME ?? homedir(), "go"), "pkg", "mod");
}

/** The Go module cache's spelling of a module path: each uppercase letter becomes `!` and its lowercase letter. */
export function escapeModulePath(modulePath: string): string {
  return modulePath.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
}

const BUILTIN_MODULES = new Set<string>(builtinModules);
const TS_FILE = /\.[cm]?[jt]sx?$/;
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\1/g;

/**
 * The npm package names a TypeScript or JavaScript file imports: static, re-export, `require` and dynamic imports.
 * Relative, absolute, `#` (package-internal), `node:` and `bun:` specifiers, and Node builtins are not packages.
 * A scoped package keeps its scope, and a subpath is dropped: `@org/pkg/sub` is `@org/pkg`.
 */
export function externalImports(_path: string, text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[2]!;
    if (/^[./#]/.test(specifier) || specifier.includes(":")) continue;
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    if (name === "" || BUILTIN_MODULES.has(name)) continue;
    names.add(name);
  }
  return [...names].sort(byText);
}

const GO_SINGLE_IMPORT = /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm;
const GO_IMPORT_BLOCK = /import\s*\(([^)]*)\)/g;
const GO_BLOCK_LINE = /^\s*(?:[\w.]+\s+)?"([^"]+)"/gm;

/**
 * The import paths a Go file uses, minus the standard library (whose first path element has no dot). Reads the single
 * and the block forms, with or without an alias or a blank identifier.
 */
export function goImports(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(GO_SINGLE_IMPORT)) paths.add(match[1]!);
  for (const block of text.matchAll(GO_IMPORT_BLOCK)) {
    for (const match of block[1]!.matchAll(GO_BLOCK_LINE)) paths.add(match[1]!);
  }
  return [...paths].filter((path) => path.split("/")[0]!.includes(".")).sort(byText);
}

type GoModFile = {
  /** Module path to version, from the `require` directives. */
  requires: Map<string, string>;
  /** Module paths a `replace` directive redirects. Their cache directory is not the one the require names, so they are skipped. */
  replaced: Set<string>;
};

/** Parses the `require` and `replace` directives of a `go.mod`. */
function parseGoMod(text: string): GoModFile {
  const requires = new Map<string, string>();
  for (const block of text.matchAll(/require\s*\(([^)]*)\)/g)) {
    for (const line of block[1]!.matchAll(/^\s*(\S+)\s+(v\S+)/gm)) requires.set(line[1]!, line[2]!);
  }
  for (const line of text.matchAll(/^\s*require\s+(\S+)\s+(v\S+)/gm)) requires.set(line[1]!, line[2]!);
  const replaced = new Set<string>();
  for (const line of text.matchAll(/^\s*(?:replace\s+)?([^\s()]+)(?:\s+\S+)?\s+=>/gm)) replaced.add(line[1]!);
  return { requires, replaced };
}

/** Repository-relative and inside the repository: no absolute path, no `..`, no NUL. */
/**
 * A module path from a branch's own files (a `go.mod` or an import): it names a directory under the cache or the
 * package folder, so `.`, `..` and empty segments, absolute paths and backslashes are refused. Otherwise a
 * `require ../../x` could point the read access at any directory on the reviewer's machine.
 */
function isSafeModulePath(path: string): boolean {
  return (
    path !== "" &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/** A Go module version as `go.mod` writes it, such as `v1.2.3`, `v0.0.0-20240101-abc+incompatible`. */
const SAFE_GO_VERSION = /^v[0-9A-Za-z.+-]+$/;

function isRepoPath(file: string): boolean {
  return file !== "" && !file.startsWith("/") && !file.includes("\0") && !file.split("/").includes("..");
}

/** The parent directory in repository form: `""` is the root. */
function parentOf(dir: string): string {
  const parent = posix.dirname(dir);
  return parent === "." ? "" : parent;
}

/** A path as a real directory, or undefined: a missing path, a broken symlink or a file all count as absent. */
function realDirectory(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function readSource(headDir: string, file: string): string | undefined {
  try {
    const path = join(headDir, file);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function versionOf(packageDir: string): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The installed package a file imports: the nearest `node_modules` from the file's directory up to the checkout root.
 * A symlink (pnpm's store) is followed to the real directory, which is what gets reported.
 */
function resolveTs(localRepoDir: string, fileDir: string, name: string): ResolvedDep | undefined {
  if (!isSafeModulePath(name)) return undefined;
  let dir = fileDir;
  for (;;) {
    const real = realDirectory(join(localRepoDir, dir, "node_modules", name));
    if (real) return { name, version: versionOf(real), dir: real };
    if (dir === "") return undefined;
    dir = parentOf(dir);
  }
}

/**
 * The module cache directory of a Go import: the longest `require` module that the import path is or lies under,
 * with its version, from the nearest `go.mod` above the file. Unrequired (standard library, the module itself) and
 * replaced modules resolve to nothing.
 */
function resolveGo(
  headDir: string,
  fileDir: string,
  importPath: string,
  goModCache: string,
  goMods: Map<string, GoModFile | null>,
): ResolvedDep | undefined {
  const mod = nearestGoMod(headDir, fileDir, goMods);
  if (!mod) return undefined;
  let module: string | undefined;
  for (const candidate of mod.requires.keys()) {
    const under = importPath === candidate || importPath.startsWith(`${candidate}/`);
    if (under && (module === undefined || candidate.length > module.length)) module = candidate;
  }
  if (module === undefined || mod.replaced.has(module)) return undefined;
  const version = mod.requires.get(module)!;
  if (!isSafeModulePath(module) || !SAFE_GO_VERSION.test(version)) return undefined;
  const real = realDirectory(join(goModCache, `${escapeModulePath(module)}@${version}`));
  return real ? { name: module, version, dir: real } : undefined;
}

function nearestGoMod(headDir: string, fileDir: string, goMods: Map<string, GoModFile | null>): GoModFile | undefined {
  let dir = fileDir;
  for (;;) {
    if (!goMods.has(dir)) {
      const text = readSource(headDir, posix.join(dir, "go.mod"));
      goMods.set(dir, text === undefined ? null : parseGoMod(text));
    }
    const mod = goMods.get(dir);
    if (mod) return mod;
    if (dir === "") return undefined;
    dir = parentOf(dir);
  }
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The note the prompt carries: one line per package, then what to do with them. Empty when nothing resolved. */
function noteOf(entries: ResolvedDep[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => `- ${entry.name}${entry.version ? `@${entry.version}` : ""} -> ${entry.dir}`);
  return [NOTE_HEAD, ...lines, NOTE_TAIL].join("\n");
}

/**
 * The installed external packages the changed files import, read-only. Packages are ranked by how many changed files
 * import them (then by name and path), so the cap of `MAX_DEP_DIRS` keeps the ones that matter most. A package that is not
 * installed, or a file that cannot be read, is skipped without an error.
 */
export function resolveLocalDeps(input: LocalDepsInput): LocalDeps {
  const found = new Map<string, { count: number; dep: ResolvedDep }>();
  const goMods = new Map<string, GoModFile | null>();
  for (const file of input.files) {
    if (!isRepoPath(file)) continue;
    const text = readSource(input.headDir, file);
    if (text === undefined) continue;
    const seenInFile = new Set<string>();
    const add = (dep: ResolvedDep | undefined) => {
      if (!dep || seenInFile.has(dep.dir)) return;
      seenInFile.add(dep.dir);
      const hit = found.get(dep.dir);
      if (hit) hit.count++;
      else found.set(dep.dir, { count: 1, dep });
    };
    const fileDir = parentOf(file);
    if (file.endsWith(".go")) {
      for (const importPath of goImports(text)) add(resolveGo(input.headDir, fileDir, importPath, input.goModCache, goMods));
    } else if (TS_FILE.test(file)) {
      for (const name of externalImports(file, text)) add(resolveTs(input.localRepoDir, fileDir, name));
    }
  }
  const ranked = [...found.values()]
    .sort((a, b) => b.count - a.count || byText(a.dep.name, b.dep.name) || byText(a.dep.dir, b.dep.dir))
    .slice(0, MAX_DEP_DIRS)
    .map((hit) => hit.dep);
  // The note is part of the prompt: drop the last entries until it fits, and their directories with them.
  let entries = ranked;
  let note = noteOf(entries);
  while (entries.length > 0 && Buffer.byteLength(note) > NOTE_LIMIT_BYTES) {
    entries = entries.slice(0, -1);
    note = noteOf(entries);
  }
  return { dirs: entries.map((entry) => entry.dir), entries, note };
}
