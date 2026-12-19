/**
 * The lockfile check: a deterministic read of a lockfile diff, with no model call. Lockfiles stay
 * out of the model's review (`DEFAULT_EXCLUDE`: huge, generated), but a lockfile change can hide the
 * one thing a supply-chain change needs: a package nobody declared, or a package allowed to run
 * install scripts. This module finds those two things in `bun.lock` and `package-lock.json` and
 * reports them as findings with fixed wording, on the lockfile line.
 *
 * It reads the lockfile at the head (full text) and the diff (to know which lines are new). A
 * package is new when its entry line is added by the diff and no removed line names the same
 * package, so a version bump is not new. Other lockfile formats are not checked.
 *
 * Every entry keeps its identity (its lockfile key) and its dependency specifications, and each
 * dependency edge is resolved to one entry by the format's own rules (`resolveEdge`). Reachability
 * and grouping use those resolved edges, never bare names: a name can belong to several entries,
 * and a package that reuses a common name must not hide under another one's root. An edge that does
 * not resolve to exactly one entry is unresolved and proves nothing.
 *
 * New packages nobody reaches are grouped, so one cause is one alert: a missing manifest root (a
 * name the lockfile records for a workspace that its package.json does not declare) alerts once
 * with the new packages it brings in; the rest alert once per strongly connected component that no
 * other new unreachable component depends on. Install scripts and `trustedDependencies` always alert
 * on their own.
 */
import { readFileSync, statSync } from "node:fs";
import { repoFileResolver } from "./contracts";
import type { Finding, ReviewFile } from "./engine";

/** The only lockfile formats the check reads. */
export type LockfileKind = "bun" | "npm";

export function isCheckedLockfile(path: string): LockfileKind | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base === "bun.lock") return "bun";
  if (base === "package-lock.json") return "npm";
  return null;
}

/** What a reader sees for each rule: fixed, so the same change is worded the same every time. The package is the line the thread sits on. */
export const LOCKFILE_MESSAGES = {
  undeclared: {
    title: "Lockfile adds a package that no package.json declares",
    body: "This lockfile line adds a package that no package.json of the workspace lists, and that no declared package reaches through the dependencies the lockfile records. A dependency change should start in a package.json. Find out where it came from before anyone runs an install. No model read this file: the check compares the lockfile with the workspace's package.json files.",
  },
  manifestRoot: {
    title: "Lockfile lists a dependency that its package.json does not declare",
    body: "The lockfile records this package as a direct dependency of a workspace whose package.json does not list it, and this change adds it or a package that depends on it. A dependency change should start in a package.json. It may be a package.json edit that was left out or a lockfile edited by hand. This check does not show that an install would fail; run one to find out. No model read this file: the check compares the lockfile with the workspace's package.json files.",
  },
  trusted: {
    title: "Lockfile lets a new package run install scripts",
    body: "This line adds a package to `trustedDependencies`, the list of packages Bun lets run install scripts. Those scripts run on a developer machine and in CI, with access to their secrets. Confirm the package is needed and that a package.json declares it. No model read this file.",
  },
  installScript: {
    title: "Lockfile adds a package that runs an install script",
    body: "This line adds an install script (`hasInstallScript`) to a package in the lockfile, either a new package or a new version that gained one. npm runs it on every install, on developer machines and in CI, with access to their secrets. Confirm the package is expected. No model read this file.",
  },
} as const;

/** How many package names a grouped alert spells out; the rest are counted. */
const MAX_NAMED = 5;

/** One dependency a package records: the name it asks for and the specification (version range, alias or protocol). */
export interface LockDependency {
  name: string;
  spec: string;
}

/** One package entry of a lockfile. */
export interface LockPackage {
  /** The entry's identity: its key in the lockfile (`node_modules/a/node_modules/b`, `parent/child`). Unique in a lockfile. */
  key: string;
  /** The package's name (`@scope/name`), from its identity, not from where it sits. */
  name: string;
  /** npm: the entry's own `name` field when it differs from the key's, as for an `npm:real@1` alias. */
  realName?: string;
  /** Dependencies, optional dependencies and peer dependencies, with their specifications. */
  dependencies: LockDependency[];
  /** 1-based line of the entry in the file. */
  line: number;
  /** A workspace member: declared by being one. */
  workspace: boolean;
  /** npm: the line of `"hasInstallScript": true` inside the entry. */
  installScriptLine?: number;
}

/** A workspace the lockfile lists: the root and each member. */
export interface LockWorkspace {
  /** Its path in the lockfile (`""` for the root). */
  path: string;
  /** Where its dependencies resolve from: the entry key a nested `node_modules` hangs under (npm), or its package name (Bun). */
  scope: string;
  /** 1-based line of its entry. */
  line: number;
  /** Its own name and the names the lockfile records it declares. */
  declared: string[];
  /** Only the dependency names the lockfile records for it. */
  dependencies: string[];
}

export interface ParsedLockfile {
  packages: LockPackage[];
  /** Names a package.json of the workspace declares directly, and the workspace members themselves. */
  declared: Set<string>;
  /** Bun's install-script allow list, with the line of each name. */
  trusted: { name: string; line: number }[];
  /** Each workspace the lockfile lists. */
  workspaces: LockWorkspace[];
}

/** JSONC as Bun writes it (comments, trailing commas) as JSON text. Strings are left alone. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      if (text[j] === "}" || text[j] === "]") i++;
      else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const namesIn = (obj: unknown, fields: readonly string[]): string[] =>
  isRecord(obj) ? fields.flatMap((f) => (isRecord(obj[f]) ? Object.keys(obj[f] as object) : [])) : [];
/** The dependencies an entry records, with the specification of each (a non-string specification reads as empty). */
const dependenciesIn = (obj: unknown, fields: readonly string[]): LockDependency[] =>
  isRecord(obj)
    ? fields.flatMap((f) => {
        const group = obj[f];
        return isRecord(group) ? Object.entries(group).map(([name, spec]) => ({ name, spec: typeof spec === "string" ? spec : "" })) : [];
      })
    : [];
const PACKAGE_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/** `name` of `name@version`, scoped names included. */
const nameOfIdent = (ident: string): string | null => ident.match(/^(@[^/@]+\/[^@]+|[^@]+)@/)?.[1] ?? null;

/** The last package name in a bun.lock key: `parent/@scope/child` is `@scope/child`. */
function nameOfKey(key: string): string {
  const parts = key.split("/");
  const last = parts[parts.length - 1] as string;
  const before = parts[parts.length - 2];
  return before !== undefined && before.startsWith("@") ? `${before}/${last}` : last;
}

/** A line that opens an entry: `"key": [` or `"key": {`, with the key unescaped. */
const ENTRY_LINE = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*[[{]/;
function entryKey(line: string): string | null {
  const m = line.match(ENTRY_LINE);
  if (!m) return null;
  try {
    return JSON.parse(m[1] as string) as string;
  } catch {
    return null;
  }
}

/** The 1-based line of each entry key, from the line that opens `section` on. First one wins. */
function entryLines(text: string, section: string): Map<string, number> {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith(`"${section}"`));
  const out = new Map<string, number>();
  if (start === -1) return out;
  for (let i = start + 1; i < lines.length; i++) {
    const key = entryKey(lines[i] as string);
    if (key !== null && !out.has(key)) out.set(key, i + 1);
  }
  return out;
}

/** The lines of a diff: new-side numbers of the added ones, and the text of the removed ones. */
export function addedLines(patch: string): { added: Set<number>; removed: string[] } {
  const added = new Set<number>();
  const removed: string[] = [];
  let next = 0;
  for (const row of patch.split("\n")) {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) next = Number(hunk[1]);
    else if (row.startsWith("+")) added.add(next++);
    else if (row.startsWith("-")) removed.push(row.slice(1));
    else if (row.startsWith(" ")) next++;
  }
  return { added, removed };
}

export function parseBunLock(text: string): ParsedLockfile | null {
  let doc: unknown;
  try {
    doc = JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
  if (!isRecord(doc) || !isRecord(doc.workspaces) || !isRecord(doc.packages)) return null;
  const lines = entryLines(text, "packages");
  const packages: LockPackage[] = [];
  for (const [key, entry] of Object.entries(doc.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const ident = entry[0];
    const name = nameOfIdent(ident) ?? nameOfKey(key);
    packages.push({
      key,
      name,
      dependencies: dependenciesIn(entry[2], PACKAGE_DEPENDENCY_FIELDS),
      line: lines.get(key) ?? 0,
      workspace: /@workspace:/.test(ident),
    });
  }
  const workspaceLines = entryLines(text, "workspaces");
  const workspaces = Object.entries(doc.workspaces).map(([path, ws]): LockWorkspace => {
    const wsName = isRecord(ws) && typeof ws.name === "string" ? ws.name : undefined;
    return {
      path,
      // The root workspace resolves from the top level; a member's own nested keys are `<name>/<dep>`.
      scope: path === "" ? "" : (wsName ?? ""),
      line: workspaceLines.get(path) ?? 0,
      declared: [...(wsName !== undefined ? [wsName] : []), ...namesIn(ws, DEPENDENCY_FIELDS)],
      dependencies: namesIn(ws, DEPENDENCY_FIELDS),
    };
  });
  const trusted = trustedEntries(text, Array.isArray(doc.trustedDependencies) ? doc.trustedDependencies : []);
  return { packages, declared: new Set(workspaces.flatMap((w) => w.declared)), trusted, workspaces };
}

/** Each name of `trustedDependencies` with the line it is written on (the key's line for a one-line list). */
function trustedEntries(text: string, names: unknown[]): { name: string; line: number }[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith('"trustedDependencies"'));
  if (start === -1) return [];
  let end = start;
  if (!/\]/.test(lines[start] as string)) while (end < lines.length - 1 && !/\]/.test(lines[end] as string)) end++;
  return names
    .filter((n): n is string => typeof n === "string")
    .map((name) => {
      const quoted = JSON.stringify(name);
      for (let i = start; i <= end; i++) if ((lines[i] as string).includes(quoted)) return { name, line: i + 1 };
      return { name, line: start + 1 };
    });
}

const NODE_MODULES = "node_modules/";

export function parseNpmLock(text: string): ParsedLockfile | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(doc) || !isRecord(doc.packages)) return null;
  const lines = entryLines(text, "packages");
  const body = text.split("\n");
  const packages: LockPackage[] = [];
  const workspaces: ParsedLockfile["workspaces"] = [];
  for (const [key, entry] of Object.entries(doc.packages)) {
    if (!isRecord(entry)) continue;
    const at = key.lastIndexOf(NODE_MODULES);
    if (at === -1) {
      // The root and the workspace members: their own package.json declares directly.
      workspaces.push({
        path: key,
        scope: key,
        line: lines.get(key) ?? 0,
        declared: [...(typeof entry.name === "string" ? [entry.name] : []), ...namesIn(entry, DEPENDENCY_FIELDS)],
        dependencies: namesIn(entry, DEPENDENCY_FIELDS),
      });
      continue;
    }
    const name = key.slice(at + NODE_MODULES.length);
    const line = lines.get(key) ?? 0;
    const pkg: LockPackage = {
      key,
      name,
      ...(typeof entry.name === "string" && entry.name !== name ? { realName: entry.name } : {}),
      dependencies: dependenciesIn(entry, PACKAGE_DEPENDENCY_FIELDS),
      line,
      // A link is a workspace member installed into node_modules.
      workspace: entry.link === true,
    };
    if (entry.hasInstallScript === true && line > 0) {
      for (let i = line; i < body.length; i++) {
        if (/^\s*"hasInstallScript"\s*:\s*true/.test(body[i] as string)) {
          pkg.installScriptLine = i + 1;
          break;
        }
        // The next package started: this one has no such line (it was written some other way).
        if (entryKey(body[i] as string)?.includes(NODE_MODULES)) break;
      }
    }
    packages.push(pkg);
  }
  return { packages, declared: new Set(workspaces.flatMap((w) => w.declared)), trusted: [], workspaces };
}

/** The declared names of one workspace, from its package.json when the head has a readable one. */
function declaredIn(content: string | null): string[] | null {
  if (content === null) return null;
  try {
    const json: unknown = JSON.parse(content);
    return isRecord(json) ? [...namesIn(json, DEPENDENCY_FIELDS), ...(typeof json.name === "string" ? [json.name] : [])] : null;
  } catch {
    return null;
  }
}

/** A workspace with the names its package.json declares, and whether those came from the head's own file. */
interface DeclaredWorkspace {
  workspace: LockWorkspace;
  /** The manifest path as the repository knows it, for a message. */
  manifest: string;
  /** The names declared: the head's package.json when it is readable, else the lockfile's own listing. */
  names: string[];
  /** The head's package.json was read: the lockfile's extra names are then manifest drift. */
  fromHead: boolean;
}

/**
 * The names each workspace declares directly. A workspace whose package.json the head holds is
 * declared by that file alone (the lockfile's own copy of its dependencies is what a hand edit
 * would change); the lockfile's listing stands only for one whose file cannot be read.
 */
function declaredWorkspaces(parsed: ParsedLockfile, lockfileDir: string, read: (path: string) => string | null): DeclaredWorkspace[] {
  return parsed.workspaces.map((workspace) => {
    const manifest = [lockfileDir, workspace.path, "package.json"].filter((p) => p !== "").join("/");
    const head = declaredIn(read(manifest));
    return { workspace, manifest, names: head ?? workspace.declared, fromHead: head !== null };
  });
}

/** The index of the last `node_modules/` that starts a path segment, or -1. */
function lastModulesAt(path: string): number {
  for (let at = path.lastIndexOf(NODE_MODULES); at > 0; at = path.lastIndexOf(NODE_MODULES, at - 1)) if (path[at - 1] === "/") return at;
  return path.startsWith(NODE_MODULES) ? 0 : -1;
}

/** The keys npm looks at for `name` from `scope`, nearest first: the scope's own `node_modules`, then each ancestor's, then the top. */
function* npmCandidates(scope: string, name: string): Generator<string> {
  let dir = scope;
  for (;;) {
    yield dir === "" ? `${NODE_MODULES}${name}` : `${dir}/${NODE_MODULES}${name}`;
    if (dir === "") return;
    const at = lastModulesAt(dir);
    dir = at === -1 ? "" : dir.slice(0, at).replace(/\/$/, "");
  }
}

/** A bun.lock key as its package names: `@s/a/@s/b` is `@s/a` then `@s/b`. */
function bunSegments(key: string): string[] {
  const parts = key.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (part.startsWith("@") && i + 1 < parts.length) out.push(`${part}/${parts[++i]}`);
    else out.push(part);
  }
  return out;
}

/** The keys Bun looks at for `name` from `scope`, nearest first: the scope's own nested key, then each ancestor's, then the top level. */
function* bunCandidates(scope: string, name: string): Generator<string> {
  let segments = scope === "" ? [] : bunSegments(scope);
  for (;;) {
    yield [...segments, name].join("/");
    if (segments.length === 0) return;
    segments = segments.slice(0, -1);
  }
}

/** A dependency that is an alias (`npm:real@1`) is met only by an entry that really is that package. */
function meetsSpec(entry: LockPackage, dep: { name: string; spec?: string }): boolean {
  if (!dep.spec?.startsWith("npm:")) return true;
  const target = dep.spec.slice("npm:".length);
  return (entry.realName ?? entry.name) === (nameOfIdent(target) ?? target);
}

/**
 * The entry a dependency of `scope` resolves to, by the format's own rules, or null when it does not
 * resolve to exactly one entry: npm takes the nearest `node_modules` ancestor that holds the name,
 * Bun the nearest nested key and then the top level. The nearest hit is the only one the package
 * manager would use, so an alias it does not match is unresolved, never matched further out.
 */
type Resolve = (scope: string, dep: { name: string; spec?: string }) => LockPackage | null;
function resolverFor(kind: LockfileKind, packages: LockPackage[], budget: { left: number }): Resolve {
  const byKey = new Map(packages.map((p) => [p.key, p]));
  const candidates = kind === "npm" ? npmCandidates : bunCandidates;
  return (scope, dep) => {
    // A key no real tree has, or work past the budget, resolves nothing: the entry then keeps its own alert.
    if (scope.length > MAX_SCOPE_LENGTH) return null;
    for (const key of candidates(scope, dep.name)) {
      if ((budget.left -= 1 + (key.length >> 6)) < 0) return null;
      const hit = byKey.get(key);
      if (hit) return meetsSpec(hit, dep) ? hit : null;
    }
    return null;
  };
}

/** The longest lockfile key whose dependencies are resolved: real keys are far shorter, and each level of a key costs a rescan of it. */
const MAX_SCOPE_LENGTH = 1024;

/** What resolving dependencies may cost in one lockfile, one unit per candidate key plus one per 64 characters of it. */
const RESOLVE_BUDGET = 20_000_000;

/** How many entries the grouping may visit in one lockfile: a hostile head must not turn many roots over a shared tail into quadratic work. */
const GROUPING_BUDGET = 2_000_000;

/**
 * Every entry reachable from `starts` (themselves included) through `edges`, or null once `budget` is spent
 * (each visit costs one; the budget is shared by every call that is given it). Iterative: the head is untrusted
 * and may chain deeply.
 */
function closure(
  starts: Iterable<LockPackage>,
  edges: (p: LockPackage) => LockPackage[],
  budget?: { left: number },
): Set<LockPackage> | null {
  const seen = new Set<LockPackage>();
  const stack = [...starts];
  while (stack.length > 0) {
    const next = stack.pop() as LockPackage;
    if (seen.has(next)) continue;
    if (budget && --budget.left < 0) return null;
    seen.add(next);
    for (const to of edges(next)) if (!seen.has(to)) stack.push(to);
  }
  return seen;
}

/** The strongly connected components of the graph over `nodes` (edges to anything else ignored): Tarjan, iterative. */
function components(nodes: LockPackage[], edges: (p: LockPackage) => LockPackage[]): LockPackage[][] {
  const inside = new Set(nodes);
  const index = new Map<LockPackage, number>();
  const low = new Map<LockPackage, number>();
  const onStack = new Set<LockPackage>();
  const stack: LockPackage[] = [];
  const out: LockPackage[][] = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { node: LockPackage; next: LockPackage[]; at: number }[] = [];
    const open = (node: LockPackage) => {
      index.set(node, counter);
      low.set(node, counter++);
      stack.push(node);
      onStack.add(node);
      work.push({ node, next: edges(node).filter((to) => inside.has(to)), at: 0 });
    };
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1] as (typeof work)[number];
      if (frame.at < frame.next.length) {
        const to = frame.next[frame.at++] as LockPackage;
        if (!index.has(to)) open(to);
        else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node) as number, index.get(to) as number));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node) as number, low.get(frame.node) as number));
      if (low.get(frame.node) === index.get(frame.node)) {
        const comp: LockPackage[] = [];
        let member: LockPackage;
        do {
          member = stack.pop() as LockPackage;
          onStack.delete(member);
          comp.push(member);
        } while (member !== frame.node);
        out.push(comp);
      }
    }
  }
  return out;
}

/** The package a removed diff line names, or null. */
function removedName(kind: LockfileKind, row: string): string | null {
  const key = entryKey(row);
  if (key === null) return null;
  if (kind === "npm") {
    const at = key.lastIndexOf(NODE_MODULES);
    return at === -1 ? null : key.slice(at + NODE_MODULES.length);
  }
  if (!/^\s*"(?:[^"\\]|\\.)*"\s*:\s*\[/.test(row)) return null; // a package entry opens an array
  const ident = row.match(/^\s*"(?:[^"\\]|\\.)*"\s*:\s*\[\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  return (ident ? nameOfIdent(ident) : null) ?? nameOfKey(key);
}

const finding = (path: string, line: number, kind: keyof typeof LOCKFILE_MESSAGES, detail = ""): Finding => ({
  path,
  line,
  severity: "fix",
  topic: "security",
  title: LOCKFILE_MESSAGES[kind].title,
  body: detail === "" ? LOCKFILE_MESSAGES[kind].body : `${LOCKFILE_MESSAGES[kind].body}\n\n${detail}`,
});

export interface LockfileCheck {
  findings: Finding[];
  /** A lockfile of a checked kind that could not be read, with the reason: the check says nothing about it. */
  unchecked: { path: string; reason: string }[];
}

const quoted = (names: string[]): string => names.map((n) => `\`${n}\``).join(", ");

/** "12 new packages it brings in (`a`, `b`, `c`, `d`, `e` and 7 more)", or "" when there are none. */
function bringsIn(names: string[]): string {
  if (names.length === 0) return "";
  return `It brings in ${names.length} other new package${names.length === 1 ? "" : "s"}: ${namedSample(names)}.`;
}

/** The 1-based line of each quoted key inside a workspace entry, read once (the first row that opens with it wins). */
function workspaceKeyLines(body: string[], workspace: LockWorkspace): Map<string, number> {
  const out = new Map<string, number>();
  if (workspace.line === 0) return out;
  const indent = (body[workspace.line - 1] as string).search(/\S/);
  for (let i = workspace.line; i < body.length; i++) {
    const row = body[i] as string;
    if (/^\s*[}\]]/.test(row) && row.search(/\S/) <= indent) break;
    const key = row.match(/^\s*("(?:[^"\\]|\\.)*")\s*:/)?.[1];
    if (key !== undefined && !out.has(key)) out.set(key, i + 1);
  }
  return out;
}

/** The smallest line of `lines`, or `fallback` when there are none (a spread of a big list would overflow the argument stack). */
function lowest(lines: Iterable<number>, fallback: number): number {
  let min = fallback;
  for (const line of lines) if (line < min) min = line;
  return min;
}

/** At most `MAX_NAMED` names of `names`, and how many were left out. */
function namedSample(names: string[]): string {
  const shown = names.slice(0, MAX_NAMED);
  const more = names.length - shown.length;
  return `${quoted(shown)}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * The findings for the lockfiles among `files` (their diff) read at the head through `read`, which
 * returns a file's text or null. A lockfile of another kind is ignored; a checked one that cannot be
 * read, parsed or compared (no diff) is named in `unchecked`, never reported as clean.
 */
export function lockfileFindings(files: Pick<ReviewFile, "filename" | "patch">[], read: (path: string) => string | null): LockfileCheck {
  const findings: Finding[] = [];
  const unchecked: LockfileCheck["unchecked"] = [];
  for (const file of files) {
    const kind = isCheckedLockfile(file.filename);
    if (kind === null) continue;
    if (!file.patch) {
      unchecked.push({ path: file.filename, reason: "GitHub sent no diff for it" });
      continue;
    }
    const text = read(file.filename);
    const parsed = text === null ? null : kind === "bun" ? parseBunLock(text) : parseNpmLock(text);
    if (!parsed || text === null) {
      unchecked.push({
        path: file.filename,
        reason: text === null ? "it could not be read at the head" : "it is not a lockfile this check understands",
      });
      continue;
    }
    const dir = file.filename.includes("/") ? file.filename.slice(0, file.filename.lastIndexOf("/")) : "";
    const diff = addedLines(file.patch);
    const before = new Set(diff.removed.map((row) => removedName(kind, row)).filter((n): n is string => n !== null));
    const body = text.split("\n");

    // Edges, resolved by identity: what each entry depends on, as the entries themselves.
    const resolve = resolverFor(kind, parsed.packages, { left: RESOLVE_BUDGET });
    const edgeCache = new Map<LockPackage, LockPackage[]>();
    const edges = (p: LockPackage): LockPackage[] => {
      let got = edgeCache.get(p);
      if (!got) {
        got = p.dependencies.map((d) => resolve(p.key, d)).filter((e): e is LockPackage => e !== null);
        edgeCache.set(p, got);
      }
      return got;
    };
    const workspaces = declaredWorkspaces(parsed, dir, read);
    const roots = [
      ...parsed.packages.filter((p) => p.workspace),
      ...workspaces.flatMap((w) => w.names.map((name) => resolve(w.workspace.scope, { name })).filter((e): e is LockPackage => e !== null)),
    ];
    const reach = closure(roots, edges) as Set<LockPackage>;

    // A removed install-script line means a moved block already ran its script; none means it gained one.
    const hadScript = diff.removed.some((row) => /^\s*"hasInstallScript"\s*:\s*true/.test(row));
    // The undeclared additions: new entries nothing declared reaches. A bump moves an existing entry, and an entry npm only
    // moved (hoisted, deduped: its block is removed and added again) is no change; neither is new.
    const isNew = (p: LockPackage) => diff.added.has(p.line) && !before.has(p.name) && !reach.has(p) && !p.workspace;
    const fresh = parsed.packages.filter(isNew);
    const freshSet = new Set(fresh);
    const alerts: Finding[] = [];
    const byLine = (a: LockPackage, b: LockPackage) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const namesOf = (list: Iterable<LockPackage>) => [...list].sort(byLine).map((p) => p.name);
    const covered = new Set<LockPackage>();

    // Missing manifest roots: names the lockfile records for a workspace whose package.json (read at the head) does not declare them.
    const missing = new Map<LockPackage, { manifests: string[]; workspace: LockWorkspace; name: string }>();
    const budget = { left: GROUPING_BUDGET };
    for (const w of workspaces) {
      if (!w.fromHead) continue;
      const declared = new Set(w.names);
      for (const name of w.workspace.dependencies) {
        if (declared.has(name)) continue;
        const root = resolve(w.workspace.scope, { name });
        if (!root || root.workspace || reach.has(root)) continue;
        const known = missing.get(root);
        if (known) known.manifests.push(w.manifest);
        else missing.set(root, { manifests: [w.manifest], workspace: w.workspace, name });
      }
    }
    const keyLines = new Map<LockWorkspace, Map<string, number>>();
    for (const [root, info] of missing) {
      // Null when the budget ran out: what the root brings in is then neither counted nor covered, so it is judged on its own.
      const reached = closure([root], edges, budget);
      const brought = reached === null ? null : [...reached].filter((p) => p !== root && freshSet.has(p));
      let wsKeys = keyLines.get(info.workspace);
      if (!wsKeys) keyLines.set(info.workspace, (wsKeys = workspaceKeyLines(body, info.workspace)));
      const listed = wsKeys.get(JSON.stringify(info.name)) ?? 0;
      // An unchanged root has a verdict only through what it brings in; with that unknown, only a line the diff adds speaks for it.
      if (!freshSet.has(root) && (brought === null ? !diff.added.has(root.line) && !diff.added.has(listed) : brought.length === 0))
        continue;
      covered.add(root);
      for (const p of brought ?? []) covered.add(p);
      // The root's added entry line; else the added line that lists it in its workspace entry, else the workspace entry line
      // (the lowest line of what it brings in when the lockfile has no line for the workspace).
      const line = diff.added.has(root.line)
        ? root.line
        : diff.added.has(listed)
          ? listed
          : info.workspace.line ||
            lowest(
              (brought ?? []).map((p) => p.line),
              root.line,
            );
      const where = `${info.manifests.length === 1 ? "Workspace manifest" : "Workspace manifests"}: ${quoted(info.manifests)}. Root: \`${root.name}\`.`;
      alerts.push(
        finding(file.filename, line, "manifestRoot", [where, bringsIn(namesOf(brought ?? []))].filter((x) => x !== "").join(" ")),
      );
    }

    // The rest: one alert per strongly connected component of new unreachable entries that no other such component depends on.
    const rest = fresh.filter((p) => !covered.has(p));
    const restSet = new Set(rest);
    const restEdges = (p: LockPackage) => edges(p).filter((to) => restSet.has(to));
    const comps = components(rest, restEdges);
    const compOf = new Map<LockPackage, number>();
    comps.forEach((comp, i) => comp.forEach((p) => compOf.set(p, i)));
    const depended = new Set<number>();
    for (const p of rest) for (const to of restEdges(p)) if (compOf.get(to) !== compOf.get(p)) depended.add(compOf.get(to) as number);
    comps.forEach((comp, i) => {
      if (depended.has(i)) return;
      const members = new Set(comp);
      const reached = closure(comp, restEdges, budget);
      const brought = reached === null ? [] : [...reached].filter((p) => !members.has(p));
      const line = lowest(
        comp.map((p) => p.line),
        Infinity,
      );
      alerts.push(
        finding(
          file.filename,
          line,
          "undeclared",
          comp.length > 1 ? `Together: ${namedSample(namesOf(comp))}. ${bringsIn(namesOf(brought))}`.trim() : bringsIn(namesOf(brought)),
        ),
      );
    });

    // An install script is always its own alert, whatever grouped the package. A bump that gains the
    // install-script line is the way a script reaches an old package, so its line counts on its own.
    for (const pkg of parsed.packages) {
      const entryAdded = diff.added.has(pkg.line);
      if (
        pkg.installScriptLine !== undefined &&
        diff.added.has(pkg.installScriptLine) &&
        !pkg.workspace &&
        !(entryAdded && before.has(pkg.name) && hadScript)
      )
        alerts.push(finding(file.filename, pkg.installScriptLine, "installScript"));
    }
    for (const alert of alerts.sort((a, b) => a.line - b.line)) findings.push(alert);

    const removedTrusted = new Set(
      diff.removed.map((row) => row.match(/^\s*"((?:[^"\\]|\\.)*)",?\s*$/)?.[1]).filter((n): n is string => n !== undefined),
    );
    for (const t of parsed.trusted)
      if (diff.added.has(t.line) && !removedTrusted.has(t.name)) findings.push(finding(file.filename, t.line, "trusted"));
  }
  return { findings, unchecked };
}

/** A lockfile bigger than this is not read: a real one is far smaller, and the head is untrusted. */
const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024;

/**
 * `lockfileFindings` over the checked-out head at `headDir`. A path that leaves the directory (a
 * symlink pointing out) reads as missing, as for every other head read the engine does.
 */
export function lockfileCheckOf(files: Pick<ReviewFile, "filename" | "patch">[], headDir: string): LockfileCheck {
  const resolve = repoFileResolver(headDir);
  return lockfileFindings(files, (path) => {
    const real = resolve(path);
    if (real === null) return null;
    try {
      return statSync(real).size > MAX_LOCKFILE_BYTES ? null : readFileSync(real, "utf8");
    } catch {
      return null;
    }
  });
}
