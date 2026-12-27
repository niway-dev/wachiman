/**
 * Read-only resolution of the installed external packages that a diff imports (`WACHIMAN_READ_DEPS=1`, `wachiman local`
 * only; repository-settings opt-in rule). The agent gets the on-disk source of a library instead of guessing how it behaves.
 *
 * Strictly local: this reads files and directory entries. It never runs a tool, never opens a network connection and
 * never writes. Packages come from the checkout's `node_modules` (TypeScript and JavaScript), the Go module cache (Go),
 * Python `.venv`/`venv`/`VIRTUAL_ENV` site-packages (Python), the Cargo registry (`CARGO_HOME`, Rust), and Swift
 * `.build/checkouts` (Swift). Source files are read from the head snapshot, because that is the commit under review.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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
  /** The real checkout the person runs `wachiman local` in: its `node_modules`, `.venv`, and `.build/checkouts` are read. */
  localRepoDir: string;
  /** The head snapshot the review reads: its changed files, `go.mod`, `Cargo.lock`, and `Package.resolved` are read. */
  headDir: string;
  /** Changed files, repository-relative. Deleted files and paths that leave the repository are skipped. */
  files: string[];
  /** The Go module cache, see `goModCacheOf`. */
  goModCache: string;
  /** Optional Cargo home directory (`CARGO_HOME`, else `~/.cargo`) for read-only crate source lookup. */
  cargoHome?: string;
  /** Optional active Python virtual environment (`VIRTUAL_ENV`) checked alongside `<localRepoDir>/.venv` and `venv`. */
  virtualEnv?: string;
};

/** The Cargo home directory: `CARGO_HOME`, else `~/.cargo`. */
export function cargoHomeOf(env: NodeJS.ProcessEnv): string {
  return env.CARGO_HOME || join(env.HOME ?? homedir(), ".cargo");
}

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
    // Path aliases like `@/components/ui` or `~/utils` are first-party, never npm packages.
    if (specifier.startsWith("@/") || specifier.startsWith("~/") || specifier === "~") continue;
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

/** A semver / crate version string without path separators or traversal characters. */
const SAFE_PKG_VERSION = /^[0-9A-Za-z.+-]+$/;

/** Complete Python 3.12 `sys.stdlib_module_names` (public modules + `__future__`). */
const PYTHON_STDLIB = new Set([
  "__future__",
  "abc",
  "aifc",
  "antigravity",
  "argparse",
  "array",
  "ast",
  "asyncio",
  "atexit",
  "audioop",
  "base64",
  "bdb",
  "binascii",
  "bisect",
  "builtins",
  "bz2",
  "cProfile",
  "calendar",
  "cgi",
  "cgitb",
  "chunk",
  "cmath",
  "cmd",
  "code",
  "codecs",
  "codeop",
  "collections",
  "colorsys",
  "compileall",
  "concurrent",
  "configparser",
  "contextlib",
  "contextvars",
  "copy",
  "copyreg",
  "crypt",
  "csv",
  "ctypes",
  "curses",
  "dataclasses",
  "datetime",
  "dbm",
  "decimal",
  "difflib",
  "dis",
  "doctest",
  "email",
  "encodings",
  "ensurepip",
  "enum",
  "errno",
  "faulthandler",
  "fcntl",
  "filecmp",
  "fileinput",
  "fnmatch",
  "fractions",
  "ftplib",
  "functools",
  "gc",
  "genericpath",
  "getopt",
  "getpass",
  "gettext",
  "glob",
  "graphlib",
  "grp",
  "gzip",
  "hashlib",
  "heapq",
  "hmac",
  "html",
  "http",
  "idlelib",
  "imaplib",
  "imghdr",
  "importlib",
  "inspect",
  "io",
  "ipaddress",
  "itertools",
  "json",
  "keyword",
  "lib2to3",
  "linecache",
  "locale",
  "logging",
  "lzma",
  "mailbox",
  "mailcap",
  "marshal",
  "math",
  "mimetypes",
  "mmap",
  "modulefinder",
  "msilib",
  "msvcrt",
  "multiprocessing",
  "netrc",
  "nis",
  "nntplib",
  "nt",
  "ntpath",
  "nturl2path",
  "numbers",
  "opcode",
  "operator",
  "optparse",
  "os",
  "ossaudiodev",
  "pathlib",
  "pdb",
  "pickle",
  "pickletools",
  "pipes",
  "pkgutil",
  "platform",
  "plistlib",
  "poplib",
  "posix",
  "posixpath",
  "pprint",
  "profile",
  "pstats",
  "pty",
  "pwd",
  "py_compile",
  "pyclbr",
  "pydoc",
  "pydoc_data",
  "pyexpat",
  "queue",
  "quopri",
  "random",
  "re",
  "readline",
  "reprlib",
  "resource",
  "rlcompleter",
  "runpy",
  "sched",
  "secrets",
  "select",
  "selectors",
  "shelve",
  "shlex",
  "shutil",
  "signal",
  "site",
  "smtplib",
  "sndhdr",
  "socket",
  "socketserver",
  "spwd",
  "sqlite3",
  "sre_compile",
  "sre_constants",
  "sre_parse",
  "ssl",
  "stat",
  "statistics",
  "string",
  "stringprep",
  "struct",
  "subprocess",
  "sunau",
  "symtable",
  "sys",
  "sysconfig",
  "syslog",
  "tabnanny",
  "tarfile",
  "telnetlib",
  "tempfile",
  "termios",
  "textwrap",
  "this",
  "threading",
  "time",
  "timeit",
  "tkinter",
  "token",
  "tokenize",
  "tomllib",
  "trace",
  "traceback",
  "tracemalloc",
  "tty",
  "turtle",
  "turtledemo",
  "types",
  "typing",
  "unicodedata",
  "unittest",
  "urllib",
  "uu",
  "uuid",
  "venv",
  "warnings",
  "wave",
  "weakref",
  "webbrowser",
  "winreg",
  "winsound",
  "wsgiref",
  "xdrlib",
  "xml",
  "xmlrpc",
  "zipapp",
  "zipfile",
  "zipimport",
  "zlib",
  "zoneinfo",
]);

const RUST_STD_CRATES = new Set(["std", "core", "alloc", "proc_macro", "test", "crate", "self", "super"]);

const SWIFT_SYSTEM_MODULES = new Set([
  "Foundation",
  "Swift",
  "SwiftUI",
  "UIKit",
  "AppKit",
  "Combine",
  "Dispatch",
  "CoreGraphics",
  "CoreFoundation",
  "CoreData",
  "CoreLocation",
  "CoreAnimation",
  "QuartzCore",
  "Darwin",
  "Glibc",
  "os",
  "OSLog",
  "Security",
  "CryptoKit",
  "Network",
  "WebKit",
  "Observation",
  "XCTest",
  "Testing",
  "Concurrency",
  "RegexBuilder",
]);

/** Top-level external Python module names imported by a Python file (relative imports and stdlib skipped). */
export function pythonImports(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/^\s*from\s+([A-Za-z_][\w]*)(?:\.[\w.]+)?\s+import\b/gm)) {
    const mod = m[1]!;
    if (!PYTHON_STDLIB.has(mod)) names.add(mod);
  }
  for (const m of text.matchAll(/^\s*import\s+([^\n#;]+)/gm)) {
    for (const part of m[1]!.split(",")) {
      const mod = part.trim().split(/[\s.]/)[0];
      if (mod && /^[A-Za-z_][\w]*$/.test(mod) && !PYTHON_STDLIB.has(mod)) names.add(mod);
    }
  }
  return [...names].sort(byText);
}

/** External crate names imported or referenced with `use <crate>::` in a Rust file. */
export function rustImports(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(?:::)?([a-z][a-z0-9_]*)::/gm)) {
    const crate = m[1]!;
    if (!RUST_STD_CRATES.has(crate)) names.add(crate);
  }
  return [...names].sort(byText);
}

/** External module names imported by a Swift file (system frameworks skipped). */
export function swiftImports(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(
    /^\s*(?:@\w+\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][\w]*)/gm,
  )) {
    const mod = m[1]!;
    if (!SWIFT_SYSTEM_MODULES.has(mod)) names.add(mod);
  }
  return [...names].sort(byText);
}

function sitePackagesDirs(localRepoDir: string, virtualEnv?: string): string[] {
  const roots = [join(localRepoDir, ".venv"), join(localRepoDir, "venv"), ...(virtualEnv ? [virtualEnv] : [])];
  const dirs: string[] = [];
  for (const root of roots) {
    const win = realDirectory(join(root, "Lib", "site-packages"));
    if (win) dirs.push(win);
    const libDir = realDirectory(join(root, "lib"));
    if (!libDir) continue;
    try {
      for (const entry of readdirSync(libDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("python")) continue;
        const sp = realDirectory(join(libDir, entry.name, "site-packages"));
        if (sp) dirs.push(sp);
      }
    } catch {
      // ignore unreadable venv dir
    }
  }
  return [...new Set(dirs)];
}

function pythonPackageVersion(sitePackages: string, pkg: string): string | undefined {
  const norm = pkg.toLowerCase().replace(/-/g, "_");
  try {
    for (const entry of readdirSync(sitePackages, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
      // PEP 427: `<distribution>-<version>.dist-info` — match the distribution name exactly before the first `-`.
      const stem = entry.name.slice(0, -".dist-info".length);
      const dash = stem.indexOf("-");
      if (dash <= 0) continue;
      const distName = stem.slice(0, dash).toLowerCase().replace(/-/g, "_");
      if (distName !== norm) continue;
      const meta = readFileSync(join(sitePackages, entry.name, "METADATA"), "utf8");
      const m = meta.match(/^Version:\s*(\S+)/m);
      if (m?.[1]) return m[1];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolvePython(siteDirs: readonly string[], mod: string): ResolvedDep | undefined {
  if (!isSafeModulePath(mod)) return undefined;
  for (const sp of siteDirs) {
    const real = realDirectory(join(sp, mod));
    if (real) return { name: mod, version: pythonPackageVersion(sp, mod), dir: real };
  }
  return undefined;
}

type CargoLockMap = Map<string, string[]>;

function parseCargoLock(text: string): CargoLockMap {
  const map: CargoLockMap = new Map();
  for (const block of text.split(/^\[\[package\]\]/m).slice(1)) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    if (!name || !version || !isSafeModulePath(name) || !SAFE_PKG_VERSION.test(version)) continue;
    const list = map.get(name) ?? [];
    if (!list.includes(version)) list.push(version);
    map.set(name, list);
  }
  return map;
}

function nearestCargoLock(headDir: string, fileDir: string, cache: Map<string, CargoLockMap | null>): CargoLockMap | undefined {
  let dir = fileDir;
  for (;;) {
    if (!cache.has(dir)) {
      const text = readSource(headDir, posix.join(dir, "Cargo.lock"));
      cache.set(dir, text === undefined ? null : parseCargoLock(text));
    }
    const found = cache.get(dir);
    if (found) return found;
    if (dir === "") return undefined;
    dir = parentOf(dir);
  }
}

function nearestCargoTomlVersion(headDir: string, fileDir: string, crateName: string): string | undefined {
  const escaped = crateName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const simpleRe = new RegExp(`^\\s*${escaped}\\s*=\\s*"[~^=]?([0-9]+(?:\\.[0-9]+){0,2})`, "m");
  const tableRe = new RegExp(`^\\s*${escaped}\\s*=\\s*\\{[^}]*version\\s*=\\s*"[~^=]?([0-9]+(?:\\.[0-9]+){0,2})`, "m");
  let dir = fileDir;
  for (;;) {
    const text = readSource(headDir, posix.join(dir, "Cargo.toml"));
    if (text !== undefined) {
      const m = text.match(simpleRe) ?? text.match(tableRe);
      if (m?.[1]) return m[1];
    }
    if (dir === "") return undefined;
    dir = parentOf(dir);
  }
}

function pickCargoVersion(versions: readonly string[], headDir: string, fileDir: string, name: string): string | undefined {
  if (versions.length === 1) return versions[0];
  if (versions.length === 0) return undefined;
  const spec = nearestCargoTomlVersion(headDir, fileDir, name);
  if (!spec) return undefined;
  const matches = versions.filter((v) => v === spec || v.startsWith(`${spec}.`));
  return matches.length === 1 ? matches[0] : undefined;
}

function cargoRegistryIndexDirs(cargoHome: string): string[] {
  const srcRoot = realDirectory(join(cargoHome, "registry", "src"));
  if (!srcRoot) return [];
  const out: string[] = [];
  try {
    for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const d = realDirectory(join(srcRoot, entry.name));
      if (d) out.push(d);
    }
  } catch {
    return [];
  }
  return out.sort(byText);
}

function resolveRust(
  headDir: string,
  fileDir: string,
  crateIdent: string,
  registryDirs: readonly string[],
  lockCache: Map<string, CargoLockMap | null>,
): ResolvedDep | undefined {
  if (registryDirs.length === 0) return undefined;
  const lock = nearestCargoLock(headDir, fileDir, lockCache);
  if (!lock) return undefined;
  const candidates = [crateIdent, crateIdent.replace(/_/g, "-")];
  for (const name of candidates) {
    const versions = lock.get(name);
    if (!versions || !isSafeModulePath(name)) continue;
    const version = pickCargoVersion(versions, headDir, fileDir, name);
    if (!version || !SAFE_PKG_VERSION.test(version)) continue;
    for (const reg of registryDirs) {
      const real = realDirectory(join(reg, `${name}-${version}`));
      if (real) return { name, version, dir: real };
    }
  }
  return undefined;
}

function swiftCheckouts(localRepoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = realDirectory(join(localRepoDir, ".build", "checkouts"));
  if (!root) return out;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const d = realDirectory(join(root, entry.name));
      if (d) out.set(entry.name.toLowerCase(), d);
    }
  } catch {
    return out;
  }
  return out;
}

function resolveSwift(checkouts: ReadonlyMap<string, string>, mod: string): ResolvedDep | undefined {
  if (checkouts.size === 0 || !isSafeModulePath(mod)) return undefined;
  const key = mod.toLowerCase();
  const exact = checkouts.get(key);
  if (exact) return { name: mod, dir: exact };
  for (const [folder, dir] of checkouts) {
    if (folder.replace(/[-_]/g, "") === key.replace(/[-_]/g, "") || folder.endsWith(`-${key}`)) {
      return { name: mod, dir };
    }
  }
  return undefined;
}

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
 * The installed external packages the changed files import, read-only, across npm (`node_modules`), Go (`GOMODCACHE`),
 * Python (`.venv`/`venv`/`VIRTUAL_ENV` site-packages), Rust (`CARGO_HOME` registry), and Swift (`.build/checkouts`).
 * Packages are ranked by how many changed files import them (then by name and path), so the cap of `MAX_DEP_DIRS`
 * keeps the ones that matter most. A package that is not installed, or a file that cannot be read, is skipped.
 */
export function resolveLocalDeps(input: LocalDepsInput): LocalDeps {
  const found = new Map<string, { count: number; dep: ResolvedDep }>();
  const goMods = new Map<string, GoModFile | null>();
  const cargoLocks = new Map<string, CargoLockMap | null>();
  let pySiteDirs: string[] | undefined;
  let cargoRegDirs: string[] | undefined;
  let swiftDirs: Map<string, string> | undefined;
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
    } else if (/\.pyi?$/.test(file)) {
      pySiteDirs ??= sitePackagesDirs(input.localRepoDir, input.virtualEnv);
      for (const mod of pythonImports(text)) add(resolvePython(pySiteDirs, mod));
    } else if (file.endsWith(".rs")) {
      cargoRegDirs ??= input.cargoHome ? cargoRegistryIndexDirs(input.cargoHome) : [];
      for (const crate of rustImports(text)) add(resolveRust(input.headDir, fileDir, crate, cargoRegDirs, cargoLocks));
    } else if (file.endsWith(".swift")) {
      swiftDirs ??= swiftCheckouts(input.localRepoDir);
      for (const mod of swiftImports(text)) add(resolveSwift(swiftDirs, mod));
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
