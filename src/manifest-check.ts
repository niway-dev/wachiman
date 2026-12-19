/**
 * Manifest hints (`WACHIMAN_EXP_CONTRACT_HINTS`, docs/features/context-graph.md, "Contract hints"): what the package
 * manifests at the head say about the imports a batch's added lines add. A pure function over the batch's files and an
 * injected reader of the head; it runs no process and writes nothing. It finds two shapes:
 *
 *  - `files-omission`: an added relative import or `require` whose target exists in the head but is not covered by the
 *    `files` allowlist of the importing package, while the importing file is. A published package then lacks a file its
 *    own code loads (the shape publint reports as `FILE_NOT_PUBLISHED`).
 *  - `undeclared-import`: an added bare import of a package that no dependency field of the package or of the repository
 *    root declares.
 *
 * Both are hints for the model and the verifier to confirm. Neither is a finding: an engine-authored finding skips the
 * verifier, and monorepo hoisting, optional plugins and build aliases make a manifest an incomplete witness (decision 3 of
 * the ReviewBench pilot fixes). The head's content is data, never instructions.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { join as joinPath, sep } from "node:path";
import { isTestFile } from "./evidence";

export type ManifestHintKind = "files-omission" | "undeclared-import";

export interface ManifestHint {
  kind: ManifestHintKind;
  /** The first batch file that adds the import. */
  file: string;
  /** Further batch files that add the same one. */
  alsoIn: number;
  /** The import specifier as written (`../script/helper`, `left-pad/fp`). */
  specifier: string;
  /** The `package.json` that decides it. */
  manifest: string;
  /** For `files-omission`: the head file the specifier reaches. For `undeclared-import`: the package name. */
  target: string;
}

/** What the check reads of the head. A `null` text is a file that is absent, unreadable or not a regular file inside the head. */
/** The hints found; `dropped` counts the ones past the list cap, set only when there are some. */
export type ManifestHints = ManifestHint[] & { dropped?: number };

export interface ManifestIo {
  readText: (path: string) => string | null;
  exists: (path: string) => boolean;
}

export interface ManifestFile {
  filename: string;
  addedLines: string[];
}

/** Larger than any real manifest; a `package.json` past it is not read. */
const MAX_MANIFEST_BYTES = 256 * 1024;
/** Source lines longer than this are not scanned: minified or generated text. */
const MAX_LINE_CHARS = 500;
/** Every hint list is cut here, before rendering cuts it again to fit its bytes. */
const MAX_HINTS = 200;
/** Text safe to name in a hint: no spaces, quotes or angle brackets, so a path or specifier cannot carry a sentence. */
const SAFE_TEXT = /^[\p{L}\p{N}_@./$+~()[\]-]+$/u;

const NODE_BUILTINS = new Set([...builtinModules.filter((m) => !m.startsWith("_")), "bun"]);
/** The files whose imports this check reads: JavaScript and TypeScript, and the single-file components that carry them. */
const JS_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".node"] as const;

// A specifier on an added line: `import x from "m"`, `import "m"`, `export * from "m"`, `require("m")`. A template literal, a variable
// and `import("m")` (dynamic) are not matched, so they are ignored.
const IMPORT_FROM = /^\s*(import|export)\b([^"'`;]*?)\bfrom\s*(["'])([^"'`\n]+)\3/;
const IMPORT_BARE = /^\s*import\s*(["'])([^"'`\n]+)\1/;
const REQUIRE_CALL = /(?<![\w$.])require\s*\(\s*(["'])([^"'`\n]+)\1\s*\)/g;

interface Specifier {
  value: string;
}

/** The static module specifiers an added line loads at run time; a type-only import loads nothing. */
export function specifiersOf(line: string): Specifier[] {
  if (line.length > MAX_LINE_CHARS || /^\s*(?:\/\/|\/\*|\*|#)/.test(line)) return [];
  const out: Specifier[] = [];
  const from = line.match(IMPORT_FROM);
  if (from) {
    if (!isTypeOnly(from[1], from[2])) out.push({ value: from[4] });
    return out;
  }
  const bare = line.match(IMPORT_BARE);
  if (bare) return [{ value: bare[2] }];
  for (const m of line.matchAll(REQUIRE_CALL)) out.push({ value: m[2] });
  return out;
}

/** `import type X from`, `export type { X } from`, and `import { type A, type B } from` (every name a type) load nothing at run time. */
function isTypeOnly(keyword: string, clause: string): boolean {
  const text = clause.trim();
  if (/^type\b/.test(text)) return true;
  if (keyword !== "import" && keyword !== "export") return false;
  const braces = text.match(/^\{([^}]*)\}$/);
  if (!braces) return false;
  const names = braces[1]
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return names.length > 0 && names.every((n) => /^type\s/.test(n));
}

const dirname = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const join = (...parts: string[]) => parts.filter((p) => p !== "").join("/");

/** `a/b/../c` to `a/c`; `null` when it climbs out of the repository. */
function normalize(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

interface Manifest {
  path: string;
  dir: string;
  json: Record<string, unknown>;
}

function parseManifest(io: ManifestIo, path: string): Manifest | null {
  const text = io.readText(path);
  if (text === null || text.length > MAX_MANIFEST_BYTES) return null;
  try {
    const json: unknown = JSON.parse(text);
    return json && typeof json === "object" && !Array.isArray(json)
      ? { path, dir: dirname(path), json: json as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

/** Longest `files` entry and most entries read; past either the allowlist is not understood and nothing is claimed about it. */
const MAX_GLOB_CHARS = 120;
const MAX_FILES_ENTRIES = 100;

/** One path segment against a segment glob: `*` is any run of characters, `?` one. Greedy with one resume point, never backtracking exponentially. */
function segmentMatches(glob: string, text: string): boolean {
  let g = 0;
  let t = 0;
  let starG = -1;
  let starT = 0;
  while (t < text.length) {
    if (g < glob.length && (glob[g] === "?" || glob[g] === text[t]) && glob[g] !== "*") {
      g++;
      t++;
    } else if (g < glob.length && glob[g] === "*") {
      starG = g++;
      starT = t;
    } else if (starG >= 0) {
      g = starG + 1;
      t = ++starT;
    } else return false;
  }
  while (g < glob.length && glob[g] === "*") g++;
  return g === glob.length;
}

/**
 * Whether the glob of a `files` entry matches `path` or a directory above it. As in npm's matcher, a segment that is exactly `**` crosses
 * directories and any other `*` stays inside one. A table over (glob segments, path segments) in at most their product of steps: a head
 * file cannot make it blow up.
 */
function globCovers(glob: string, path: string): boolean {
  const ps = glob.split("/").filter((seg, i, all) => !(seg === "**" && all[i - 1] === "**"));
  const ss = path.split("/");
  let prev = new Array<boolean>(ss.length + 1).fill(false);
  prev[0] = true;
  for (const seg of ps) {
    const row = new Array<boolean>(ss.length + 1).fill(false);
    if (seg === "**") {
      for (let j = 0; j <= ss.length; j++) row[j] = prev[j] || (j > 0 && row[j - 1]);
    } else {
      for (let j = 1; j <= ss.length; j++) row[j] = prev[j - 1] && segmentMatches(seg, ss[j - 1]);
    }
    prev = row;
  }
  for (let j = 1; j <= ss.length; j++) if (prev[j]) return true;
  return false;
}

/** The path a `files` entry (or `main`, `bin`) names, relative to the package root, without `./` or a trailing slash. */
const cleanEntry = (entry: string) => entry.replace(/^\.\//, "").replace(/\/+$/, "");

/**
 * Whether npm publishes `rel` (a path relative to the package root) given the manifest's `files` array: an entry matches
 * the path itself or a directory above it, a `!` entry removes, and `package.json`, `main`, `bin` and README, LICENSE and
 * CHANGELOG files are always in. `null` when there is no explicit allowlist.
 */
export function publishedByFiles(manifest: Record<string, unknown>, rel: string): boolean | null {
  const files = manifest.files;
  if (!Array.isArray(files) || files.length > MAX_FILES_ENTRIES || !files.every((f) => typeof f === "string" && f.length <= MAX_GLOB_CHARS))
    return null;
  if (rel === "package.json" || /^(?:readme|licen[sc]e|changelog)(?:\.[^/]*)?$/i.test(rel)) return true;
  const always: string[] = [];
  if (typeof manifest.main === "string") always.push(cleanEntry(manifest.main));
  if (typeof manifest.bin === "string") always.push(cleanEntry(manifest.bin));
  else if (manifest.bin && typeof manifest.bin === "object") {
    for (const v of Object.values(manifest.bin as Record<string, unknown>)) if (typeof v === "string") always.push(cleanEntry(v));
  }
  const matches = (entry: string) => {
    const glob = cleanEntry(entry);
    if (glob === "") return false;
    return glob.length <= MAX_GLOB_CHARS && globCovers(glob, rel);
  };
  if (always.some((a) => a === rel || matches(a))) return true;
  let published = false;
  for (const entry of files as string[]) {
    if (entry.startsWith("!")) {
      if (published && matches(entry.slice(1))) published = false;
    } else if (matches(entry)) published = true;
  }
  return published;
}

/** The package name of a bare specifier: `left-pad/fp` is `left-pad`, `@a/b/c` is `@a/b`. `null` for a path, an alias or an internal import. */
export function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#") || specifier.startsWith("~")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null; // node:, bun:, virtual:, https:
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return NPM_NAME.test(name) ? name : null;
}

function isWorkspaceRoot(manifest: Manifest): boolean {
  const w = manifest.json.workspaces;
  return Array.isArray(w) || (w !== null && typeof w === "object" && Array.isArray((w as { packages?: unknown }).packages));
}

function declaredNames(manifest: Manifest): Set<string> {
  const names = new Set<string>();
  for (const field of DEP_FIELDS) {
    const deps = manifest.json[field];
    if (deps && typeof deps === "object") for (const name of Object.keys(deps as Record<string, unknown>)) names.add(name);
  }
  const bundled = manifest.json.bundledDependencies ?? manifest.json.bundleDependencies;
  if (Array.isArray(bundled)) for (const name of bundled) if (typeof name === "string") names.add(name);
  if (typeof manifest.json.name === "string") names.add(manifest.json.name); // a package may import itself
  return names;
}

/** Hints for the added imports of a batch. The same specifier added in several files is one hint. */
export function checkManifests(files: readonly ManifestFile[], io: ManifestIo): ManifestHints {
  const manifests = new Map<string, Manifest | null>();
  const manifestAt = (dir: string) => {
    const path = join(dir, "package.json");
    if (!manifests.has(path)) manifests.set(path, parseManifest(io, path));
    return manifests.get(path)!;
  };
  const nearestMemo = new Map<string, Manifest | null>();
  /** The nearest `package.json` at or above `dir` that describes a package: a bare `{"type": "commonjs"}` marker does not. */
  const nearest = (dir: string): Manifest | null => {
    const known = nearestMemo.get(dir);
    if (known !== undefined) return known;
    let at: Manifest | null = null;
    for (let d = dir; at === null; d = dirname(d)) {
      const m = manifestAt(d);
      if (m && describesPackage(m)) at = m;
      else if (d === "") break;
    }
    nearestMemo.set(dir, at);
    return at;
  };

  const found = new Map<string, ManifestHint>();
  const droppedKeys = new Set<string>();
  const filesOf = new Map<string, Set<string>>();
  const seen = new Map<string, ManifestHint | null>();
  /** One hint per (kind, manifest, target); the other files that add it are counted once each. */
  const record = (hint: ManifestHint, filename: string) => {
    const key = `${hint.kind}\u0000${hint.manifest}\u0000${hint.target}`;
    const known = found.get(key);
    if (!known) {
      if (found.size >= MAX_HINTS) droppedKeys.add(key);
      else {
        found.set(key, { ...hint, file: filename });
        filesOf.set(key, new Set([filename]));
      }
      return;
    }
    const set = filesOf.get(key)!;
    if (set.has(filename)) return;
    set.add(filename);
    known.alsoIn = set.size - 1;
  };
  for (const { filename, value } of addedSpecifiers(files)) {
    const dir = dirname(filename);
    const pkg = nearest(dir);
    if (!pkg || !SAFE_TEXT.test(value) || !SAFE_TEXT.test(filename)) continue;
    const relative = value.startsWith("./") || value.startsWith("../");
    // A private package is never published, so its `files` list decides nothing; its dependencies still do.
    if (relative && pkg.json.private === true) continue;
    const memo = `${filename}\u0000${value}`;
    let hint = seen.get(memo);
    if (hint === undefined) {
      hint = (relative ? filesOmission(filename, dir, value, pkg, io) : undeclared(filename, value, pkg, io, manifestAt)) ?? null;
      seen.set(memo, hint);
    }
    if (hint) record(hint, filename);
  }
  const hints: ManifestHints = [...found.values()];
  if (droppedKeys.size > 0) hints.dropped = droppedKeys.size;
  return hints;
}

/** The specifiers the added lines of the batch's JavaScript and TypeScript source files load, test files and declarations left out. */
function* addedSpecifiers(files: readonly ManifestFile[]): Generator<{ filename: string; value: string }> {
  for (const file of files) {
    if (!JS_SOURCE.test(file.filename) || file.filename.endsWith(".d.ts") || isTestFile(file.filename)) continue;
    for (const line of file.addedLines) for (const { value } of specifiersOf(line)) yield { filename: file.filename, value };
  }
}

/** A `package.json` that names a package or declares dependencies; a marker such as `{"type": "module"}` belongs to its parent. */
function describesPackage(manifest: Manifest): boolean {
  return typeof manifest.json.name === "string" || DEP_FIELDS.some((f) => manifest.json[f] !== undefined) || isWorkspaceRoot(manifest);
}

function filesOmission(file: string, dir: string, specifier: string, pkg: Manifest, io: ManifestIo): ManifestHint | undefined {
  const rel = (path: string) => (pkg.dir === "" ? path : path.startsWith(`${pkg.dir}/`) ? path.slice(pkg.dir.length + 1) : null);
  const importer = rel(file);
  if (importer === null || publishedByFiles(pkg.json, importer) !== true) return undefined; // the importer itself is not published
  const base = normalize(join(dir, specifier));
  if (base === null) return undefined;
  const reached = new Set<string>();
  for (const ext of EXTENSIONS) reached.add(`${base}${ext}`);
  for (const ext of EXTENSIONS.slice(1)) reached.add(`${base}/index${ext}`);
  const existing = [...reached].find((p) => io.exists(p));
  if (existing === undefined) return undefined;
  const target = rel(existing);
  if (target === null) return undefined; // leaves the package: not a `files` question
  // Every spelling of the target the loader would try, not only the first that exists: one covered spelling is enough.
  const covered = [...reached].some((p) => {
    const r = rel(p);
    return r !== null && io.exists(p) && publishedByFiles(pkg.json, r) === true;
  });
  if (covered || publishedByFiles(pkg.json, target) !== false) return undefined;
  return { kind: "files-omission", file, alsoIn: 0, specifier, manifest: pkg.path, target: existing };
}

function undeclared(
  file: string,
  specifier: string,
  pkg: Manifest,
  io: ManifestIo,
  manifestAt: (dir: string) => Manifest | null,
): ManifestHint | undefined {
  const name = packageNameOf(specifier);
  if (name === null || NODE_BUILTINS.has(name)) return undefined;
  // The repository root and any workspace root above the package count: hoisting makes what they declare resolvable.
  const declared = declaredNames(pkg);
  const root = manifestAt("");
  if (root) for (const n of declaredNames(root)) declared.add(n);
  for (let d = dirname(pkg.dir); d !== ""; d = dirname(d)) {
    const up = manifestAt(d);
    if (up && isWorkspaceRoot(up)) for (const n of declaredNames(up)) declared.add(n);
  }
  if (declared.has(name)) return undefined;
  // `src/util` with a `baseUrl` or a path alias is a folder of this repository, not a package.
  const first = name.split("/")[0];
  if (io.exists(join(pkg.dir, first)) || io.exists(first)) return undefined;
  return { kind: "undeclared-import", file, alsoIn: 0, specifier, manifest: pkg.path, target: name };
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

/** The most the `<manifest-hints>` block may weigh, in UTF-8 bytes, and the most hints it may list. */
export const MANIFEST_HINT_CAPS = { bytes: 1024, hints: 10, lineBytes: 200 } as const;

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

/** Repository text must not close the wrapper or break the line: control characters and angle brackets become `?`. */
const safe = (text: string) => Array.from(text, (ch) => (ch < " " || ch === "\u007f" || ch === "<" || ch === ">" ? "?" : ch)).join("");

/** `text` cut to at most `max` UTF-8 bytes on a character boundary, with an ellipsis when it was cut. */
function clipBytes(text: string, max: number): string {
  if (bytesOf(text) <= max) return text;
  let out = "";
  let used = bytesOf("…");
  for (const ch of text) {
    const n = bytesOf(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return `${out}…`;
}

function lineOf(hint: ManifestHint): string {
  const more = hint.alsoIn > 0 ? ` (and ${hint.alsoIn} more file(s))` : "";
  const text =
    hint.kind === "files-omission"
      ? `- ${safe(hint.file)} adds "${safe(hint.specifier)}", which reaches ${safe(hint.target)}; the "files" list of ${safe(hint.manifest)} does not cover it${more}`
      : `- ${safe(hint.file)} adds an import of "${safe(hint.target)}", which no dependency field of ${safe(hint.manifest)} or the repository root declares${more}`;
  return clipBytes(text, MANIFEST_HINT_CAPS.lineBytes);
}

/**
 * The `<manifest-hints>` block for a batch, or an empty string when nothing fired. At most 10 hints and 1 KB in UTF-8 bytes;
 * what does not fit is counted, never cut mid-hint. Same input, same bytes.
 */
export function renderManifestHints(hints: readonly ManifestHint[] & { dropped?: number }): string {
  if (hints.length === 0) return "";
  const total = hints.length + (hints.dropped ?? 0);
  const open = '<manifest-hints provenance="static_check">\n';
  const close = "</manifest-hints>";
  const candidates = hints.slice(0, MANIFEST_HINT_CAPS.hints).map(lineOf);
  for (let keep = candidates.length; keep >= 0; keep--) {
    const left = total - keep;
    const body = candidates.slice(0, keep).join("\n");
    const omitted = left > 0 ? `(${left} more hint(s) not shown.)\n` : "";
    const text = `${open}${body}${body ? "\n" : ""}${omitted}${close}`;
    if (bytesOf(text) <= MANIFEST_HINT_CAPS.bytes) return text;
  }
  return "";
}

// ---------------------------------------------------------------------------------------------
// The head on disk
// ---------------------------------------------------------------------------------------------

/** Reads the head checkout at `repoDir`: a path is absent when it leaves the head (`..`, or a symlink that resolves outside it). */
export function headManifestIo(repoDir: string): ManifestIo {
  let root: string | null = null;
  try {
    root = realpathSync(repoDir);
  } catch {
    root = null;
  }
  const inside = (path: string) => {
    if (root === null || path.split("/").includes("..")) return null;
    const full = joinPath(repoDir, path);
    try {
      const info = lstatSync(full);
      const real = realpathSync(full);
      return real === root || real.startsWith(root + sep) ? { full, info } : null;
    } catch {
      return null;
    }
  };
  return {
    readText: (path) => {
      const at = inside(path);
      if (!at || !at.info.isFile() || at.info.size > MAX_MANIFEST_BYTES) return null;
      try {
        return readFileSync(at.full, "utf8");
      } catch {
        return null;
      }
    },
    exists: (path) => inside(path) !== null,
  };
}
