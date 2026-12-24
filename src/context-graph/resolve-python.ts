/**
 * Which definition does a name in a Python file mean (docs/features/context-graph.md), behind
 * `WACHIMAN_EXP_GRAPH_PLUS`. It follows only what the file says: its own definitions, its imports (absolute and
 * relative, through package re-exports), and receivers typed by `self`, `super()`, an annotation or a constructor.
 *
 * A bare name never falls back to "the only one in the repository", and a method on a receiver of unknown type is at
 * most ambiguous, never resolved: two modules with the same name are never guessed between.
 */
import { dirname } from "node:path";
import type { Def, Ref, SyntaxIndex } from "../syntax/index.ts";
import type { Resolution } from "./resolve.ts";

export const isPython = (file: string) => file.endsWith(".py");

/** What a name is bound to: a definition, a module of the repository, or something outside it. */
type Bound = { def: Def } | { module: string } | { external: true } | null;

const MAX_CANDIDATES = 8;
/** Re-exports and base classes followed, so an import or inheritance cycle ends. */
const DEPTH = 4;

/** Members of builtins, the standard library and the common clients that a receiver of unknown type most likely means. */
const COMMON_MEMBERS = new Set([
  "add", "all", "any", "append", "clear", "close", "commit", "connect", "copy", "count", "create", "debug", "decode",
  "delete", "discard", "encode", "endswith", "error", "exception", "execute", "exists", "extend", "fetchall",
  "fetchone", "filter", "find", "first", "flush", "format", "get", "group", "groups", "index", "info", "insert",
  "isoformat", "items", "join", "keys", "log", "lower", "lstrip", "match", "open", "pop", "read", "recv", "remove",
  "replace", "reverse", "rollback", "rstrip", "run", "save", "search", "seek", "send", "set", "sort", "split",
  "start", "startswith", "stop", "strip", "sub", "update", "upper", "values", "warning", "write",
]); // prettier-ignore

type Root = { file: string; root: string };
type Modules = { files: Set<string>; bySuffix: Map<string, Root[]> };

const cache = new WeakMap<SyntaxIndex, Modules>();

/** Every Python file under each dotted name it could be imported as, with the directory that name would be rooted at. */
function modulesOf(index: SyntaxIndex): Modules {
  let modules = cache.get(index);
  if (modules) return modules;
  const files = new Set([...index.defsByFile.keys()].filter(isPython));
  const bySuffix = new Map<string, Root[]>();
  // A package wins over a module of the same name, so packages are listed first.
  const ordered = [...files].sort((a, b) => Number(b.endsWith("/__init__.py")) - Number(a.endsWith("/__init__.py")));
  for (const file of ordered) {
    const parts = file.replace(/(?:\/__init__)?\.py$/, "").split("/");
    for (let i = 0; i < parts.length; i++) {
      const key = parts.slice(i).join("/");
      const list = bySuffix.get(key) ?? [];
      list.push({ file, root: parts.slice(0, i).join("/") });
      bySuffix.set(key, list);
    }
  }
  modules = { files, bySuffix };
  cache.set(index, modules);
  return modules;
}

const inDir = (dir: string, name: string) => (dir === "" || dir === "." ? name : `${dir}/${name}`);

/** The repository file an `import` names from `fromFile`, or `null` when it is not the repository's or not certain. */
export function pythonModuleFile(index: SyntaxIndex, fromFile: string, module: string): string | null {
  const { files, bySuffix } = modulesOf(index);
  const dots = /^\.*/.exec(module)![0].length;
  const rest = module.slice(dots).split(".").filter(Boolean);
  if (dots > 0) {
    const base = dirname(fromFile) === "." ? [] : dirname(fromFile).split("/");
    if (dots - 1 > base.length) return null;
    const stem = [...base.slice(0, base.length - (dots - 1)), ...rest].join("/");
    const tries = [inDir(stem, "__init__.py"), ...(rest.length > 0 ? [`${stem}.py`] : [])];
    return tries.find((f) => files.has(f)) ?? null;
  }
  const entries = bySuffix.get(rest.join("/")) ?? [];
  const isPackage = (dir: string) => files.has(inDir(dir, "__init__.py"));
  // A directory Python would have on its path: the root, `src` or `lib`, a script's own directory, or one that holds the top package.
  const onPath = (root: string) =>
    root === "" ||
    root === "src" ||
    root === "lib" ||
    (!isPackage(root) && (root === dirname(fromFile) || isPackage(inDir(root, rest[0]!))));
  let valid = entries.filter((e) => onPath(e.root));
  // A namespace package has no `__init__.py` to prove its root: a dotted name with one match is taken.
  if (valid.length === 0 && rest.length > 1)
    valid = entries.filter((e) => !isPackage(e.root)).length === 1 ? entries.filter((e) => !isPackage(e.root)) : [];
  if (valid.length > 1) {
    const roots = [...new Set(valid.map((e) => e.root))];
    if (roots.length > 1) {
      const above = roots.filter((r) => r === "" || fromFile.startsWith(`${r}/`)).sort((a, b) => b.length - a.length);
      valid = above.length > 0 ? valid.filter((e) => e.root === above[0]) : [];
    }
  }
  return valid[0]?.file ?? null;
}

/** `name` of `package/__init__.py` as a submodule, or `null`. */
function submodule(index: SyntaxIndex, moduleFile: string, name: string): string | null {
  if (!/(?:^|\/)__init__\.py$/.test(moduleFile)) return null;
  const { files } = modulesOf(index);
  const dir = dirname(moduleFile);
  return [inDir(dir, `${name}/__init__.py`), inDir(dir, `${name}.py`)].find((f) => files.has(f)) ?? null;
}

/** What `name` means at the top level of `file`: its own definition, then an import, then a `*` import. */
function bindingIn(index: SyntaxIndex, file: string, name: string, depth = DEPTH): Bound {
  const own = (index.defsByFile.get(file) ?? []).filter((d) => d.name === name && d.container === null && d.kind !== "field");
  // The last one wins, as at run time (`@overload` stubs come before the implementation).
  if (own.length > 0) return { def: own.at(-1)! };
  const imports = index.importsByFile.get(file) ?? [];
  for (const { module, bindings } of [...imports].reverse()) {
    for (const b of bindings) {
      if (b.local !== name) continue;
      if (b.imported === "*") {
        const target = pythonModuleFile(index, file, module);
        return target ? { module: target } : { external: true };
      }
      const target = pythonModuleFile(index, file, module);
      const found = target && depth > 0 ? bindingIn(index, target, b.imported, depth - 1) : null;
      if (found) return found;
      const sub = pythonModuleFile(index, file, module.endsWith(".") ? module + b.imported : `${module}.${b.imported}`);
      return sub ? { module: sub } : { external: true };
    }
  }
  if (depth <= 0) return null;
  for (const { module, bindings } of imports) {
    if (!bindings.some((b) => b.local === "*")) continue;
    const target = pythonModuleFile(index, file, module);
    const found = target ? bindingIn(index, target, name, depth - 1) : null;
    if (found && !("external" in found)) return found;
  }
  return null;
}

/** A method, or else a field, of a class or of the bases it names. */
function memberOf(index: SyntaxIndex, cls: Def, name: string, depth = DEPTH): Def | null {
  const own = (index.defsByFile.get(cls.file) ?? []).filter(
    (d) => d.name === name && d.container === cls.name && d.startLine >= cls.startLine && d.endLine <= cls.endLine,
  );
  const hit = own.find((d) => d.kind === "method") ?? own[0];
  if (hit) return hit;
  if (depth <= 0) return null;
  for (const base of cls.bases ?? []) {
    const parent = classOf(index, cls.file, base);
    const found = parent && parent !== cls ? memberOf(index, parent, name, depth - 1) : null;
    if (found) return found;
  }
  return null;
}

/** `a`, `a.b` or `pkg.mod.Name` as written in `file`, followed through modules, classes and typed module variables. */
function dotted(index: SyntaxIndex, file: string, segments: string[]): Bound {
  let bound: Bound = null;
  let used = 1;
  // `import a.b.c` binds the whole dotted name.
  for (let n = segments.length; n > 1 && !bound; n--) {
    const whole = segments.slice(0, n).join(".");
    const plain = (index.importsByFile.get(file) ?? []).find((i) => i.bindings.some((b) => b.local === whole && b.imported === "*"));
    if (!plain) continue;
    const target = pythonModuleFile(index, file, plain.module);
    bound = target ? { module: target } : { external: true };
    used = n;
  }
  bound ??= bindingIn(index, file, segments[0]!);
  for (const segment of segments.slice(used)) {
    if (!bound || "external" in bound) return bound;
    if ("module" in bound) {
      const sub = submodule(index, bound.module, segment);
      bound = bindingIn(index, bound.module, segment) ?? (sub ? { module: sub } : null);
    } else {
      const member: Def | null = bound.def.kind === "class" ? memberOf(index, bound.def, segment) : null;
      bound = member ? { def: member } : null;
    }
  }
  return bound;
}

/** The repository class an annotation or a base names from `file`. */
function classOf(index: SyntaxIndex, file: string, expression: string): Def | null {
  if (!expression) return null;
  const bound = dotted(index, file, expression.split("."));
  return bound && "def" in bound && bound.def.kind === "class" ? bound.def : null;
}

function classAround(index: SyntaxIndex, file: string, inside: Def | null): Def | null {
  if (!inside) return null;
  if (inside.kind === "class") return inside;
  return (
    (index.defsByFile.get(file) ?? []).find(
      (d) => d.kind === "class" && d.name === inside.container && d.startLine <= inside.startLine && d.endLine >= inside.endLine,
    ) ?? null
  );
}

export type PythonRef = Pick<Ref, "name" | "qualifier" | "kind" | "file" | "enclosing">;

export function resolvePython(index: SyntaxIndex, ref: PythonRef): Resolution {
  const { name, qualifier, file, enclosing } = ref;
  const locals = enclosing?.locals ?? {};
  const found = (def: Def | null): Resolution => (def ? { def } : null);
  const member = (cls: Def | null) => found(cls ? memberOf(index, cls, name) : null);

  /** A receiver nothing types: a list of the methods of that name at most, and only for a call. */
  const unknown = (): Resolution => {
    if (ref.kind !== "call" || name.startsWith("__") || COMMON_MEMBERS.has(name)) return null;
    const methods = (index.defsByName.get(name) ?? []).filter((d) => isPython(d.file) && d.kind === "method");
    return methods.length > 0 ? { ambiguous: methods.slice(0, MAX_CANDIDATES) } : null;
  };

  if (qualifier === null) {
    // A local of the function shadows everything outside it.
    if (Object.hasOwn(locals, name)) return null;
    const bound = bindingIn(index, file, name);
    return found(bound && "def" in bound ? bound.def : null);
  }
  if (qualifier === "self" || qualifier === "cls") return member(classAround(index, file, enclosing));
  if (qualifier.startsWith("super(")) {
    const cls = classAround(index, file, enclosing);
    for (const base of cls?.bases ?? []) {
      const parent = classOf(index, cls!.file, base);
      const hit = parent ? memberOf(index, parent, name) : null;
      if (hit) return { def: hit };
    }
    return null;
  }
  // A literal is a builtin value.
  if (/^(?:[rbfu]{0,2}["']|\[|\{)/i.test(qualifier)) return null;

  const constructed = /^([A-Za-z_][\w.]*)\(.*\)$/s.exec(qualifier)?.[1];
  if (constructed) {
    const cls = classOf(index, file, constructed);
    return cls ? member(cls) : unknown();
  }
  if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(qualifier)) return unknown();

  const segments = qualifier.split(".");
  const head = segments[0]!;
  if (head === "self" || head === "cls") {
    const cls = classAround(index, file, enclosing);
    const field = segments.length === 2 && cls ? memberOf(index, cls, segments[1]!) : null;
    // A field of a declared type that is not the repository's class is external, not unknown.
    return field?.kind === "field" && field.typeText ? member(classOf(index, field.file, field.typeText)) : unknown();
  }
  if (Object.hasOwn(locals, head)) {
    const type = segments.length === 1 ? locals[head] : "";
    return type ? member(classOf(index, file, type)) : unknown();
  }
  const bound = dotted(index, file, segments);
  if (!bound) return unknown();
  if ("external" in bound) return null;
  if ("module" in bound) {
    const inModule = bindingIn(index, bound.module, name);
    return found(inModule && "def" in inModule ? inModule.def : null);
  }
  if (bound.def.kind === "class") return member(bound.def);
  return bound.def.typeText ? member(classOf(index, bound.def.file, bound.def.typeText)) : unknown();
}
