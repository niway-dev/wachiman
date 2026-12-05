/**
 * How a repository maps TypeScript import specifiers to its own files: workspace package names (`package.json`
 * `name` to its directory) and tsconfig / jsconfig `compilerOptions.paths` aliases. Read from the tracked config
 * files only, so a guess by directory name is the last resort and not the rule. A file that does not parse is skipped.
 */
import { basename, dirname, join, normalize } from "node:path";

/** One `paths` entry: `pattern` (with at most one `*`) maps to `targets`, repository-relative, for files under `scope`. */
export type PathAlias = { pattern: string; targets: string[]; scope: string };

export type ModuleMap = {
  /** Workspace package name to its repository-relative directory (`.` for the root). */
  packages: Map<string, string>;
  aliases: PathAlias[];
};

export const emptyModuleMap = (): ModuleMap => ({ packages: new Map(), aliases: [] });

const CONFIG_NAME = /^(?:tsconfig(?:\.[^/]+)?|jsconfig)\.json$/;

/** True for the config files `readModuleConfig` understands. */
export function isModuleConfig(file: string): boolean {
  const name = basename(file);
  return name === "package.json" || CONFIG_NAME.test(name);
}

/** JSON with comments and trailing commas (what tsconfig allows) to a value; `undefined` when it does not parse. */
export function parseTolerantJson(text: string): unknown {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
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
    } else {
      out += c;
      i++;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as unknown;
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Adds what `file` (a repository-relative config path) declares to `map`. */
export function readModuleConfig(map: ModuleMap, file: string, text: string): void {
  const parsed = parseTolerantJson(text);
  if (!isRecord(parsed)) return;
  const dir = dirname(file);
  if (basename(file) === "package.json") {
    if (typeof parsed.name === "string" && parsed.name && !map.packages.has(parsed.name)) map.packages.set(parsed.name, dir);
    return;
  }
  const options = parsed.compilerOptions;
  if (!isRecord(options) || !isRecord(options.paths)) return;
  const base = typeof options.baseUrl === "string" ? options.baseUrl : ".";
  for (const [pattern, targets] of Object.entries(options.paths)) {
    if (!Array.isArray(targets)) continue;
    const mapped = targets.filter((t): t is string => typeof t === "string").map((t) => normalize(join(dir, base, t)));
    if (mapped.length > 0) map.aliases.push({ pattern, targets: mapped, scope: dir });
  }
}

/** The repository-relative target stems an alias gives `module`, longest matching prefix first. */
export function aliasStems(map: ModuleMap, fromFile: string, module: string): string[] | null {
  let best: { prefix: number; stems: string[] } | null = null;
  for (const alias of map.aliases) {
    if (alias.scope !== "." && !fromFile.startsWith(`${alias.scope}/`)) continue;
    const star = alias.pattern.indexOf("*");
    let captured: string;
    if (star === -1) {
      if (module !== alias.pattern) continue;
      captured = "";
    } else {
      const head = alias.pattern.slice(0, star);
      const tail = alias.pattern.slice(star + 1);
      if (module.length < head.length + tail.length || !module.startsWith(head) || !module.endsWith(tail)) continue;
      captured = module.slice(head.length, module.length - tail.length);
    }
    const prefix = star === -1 ? alias.pattern.length + 1 : star;
    if (best && best.prefix >= prefix) continue;
    best = { prefix, stems: alias.targets.map((t) => (t.includes("*") ? t.replace("*", captured) : t)) };
  }
  return best?.stems ?? null;
}

/** The workspace package a bare specifier names, with the subpath after the name (`""` for the package itself). */
export function packageFor(map: ModuleMap, module: string): { dir: string; subpath: string } | null {
  let best: { name: string; dir: string } | null = null;
  for (const [name, dir] of map.packages) {
    if ((module === name || module.startsWith(`${name}/`)) && (!best || name.length > best.name.length)) best = { name, dir };
  }
  return best ? { dir: best.dir, subpath: module.slice(best.name.length + 1) } : null;
}
