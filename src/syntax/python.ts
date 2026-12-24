/**
 * The Python family of the syntax index (docs/features/context-graph.md), behind `WACHIMAN_EXP_GRAPH_PLUS`: the query
 * and the code that turns its matches into definitions, call and selector occurrences and imports.
 *
 * Python declares no receiver types, so each function also records what its local names hold (from annotations and
 * constructor calls) and each class its bases. The resolver (`context-graph/resolve-python.ts`) uses only those: a
 * receiver it cannot type is never guessed.
 */
import type { Node, QueryMatch } from "web-tree-sitter";
import type { Def, FileFacts, Import, ImportBinding, Occurrence } from "./queries.ts";

export const PY_QUERY = `
(function_definition) @def.function
(class_definition) @def.class
(assignment left: (identifier) @name) @def.var
(assignment left: (attribute object: (identifier) @obj attribute: (identifier) @name)) @def.attribute

(call function: (identifier) @callee) @call
(call function: (attribute object: (_) @qual attribute: (identifier) @callee)) @call
(decorator (identifier) @callee) @call
(decorator (attribute object: (_) @qual attribute: (identifier) @callee)) @call
(attribute object: (_) @qual attribute: (identifier) @name) @sel

(import_statement) @import
(import_from_statement) @import
`;

const MAX_QUALIFIER_CHARS = 120;
const MAX_TYPE_CHARS = 200;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}...` : text);
const row = (node: Node) => node.startPosition.row + 1;
const lastSegment = (dotted: string) => dotted.slice(dotted.lastIndexOf(".") + 1);

/** The innermost function, lambda or class around `node`: what decides whether a definition is visible outside. */
function scopeOf(node: Node): Node | null {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "function_definition" || p.type === "lambda" || p.type === "class_definition") return p;
  }
  return null;
}

const classNameOf = (scope: Node | null) => (scope?.type === "class_definition" ? (scope.childForFieldName("name")?.text ?? null) : null);

/**
 * The class an annotation names, as written (`Store`, `models.Store`), or `""`: `Optional[X]`, `X | None` and a quoted
 * name give `X`, a generic gives its base, a union of two classes names neither.
 */
export function pythonType(annotation: string): string {
  const text = annotation.trim().replace(/^["']|["']$/g, "");
  const optional = /^(?:typing\.)?Optional\[(.+)\]$/s.exec(text)?.[1] ?? text;
  const parts = optional.split("|").map((p) => p.trim().replace(/^["']|["']$/g, ""));
  const named = parts.filter((p) => p !== "None");
  if (named.length !== 1) return "";
  const base = /^([A-Za-z_][\w.]*)(?:\[.*\])?$/s.exec(named[0]!)?.[1];
  return base && base.length <= MAX_TYPE_CHARS ? base : "";
}

/** `Store(...)` and `models.Store(...)` build a `Store`: a capitalized callee is taken as its class. */
function constructedType(value: Node | null): string {
  if (value?.type !== "call") return "";
  const callee = value.childForFieldName("function");
  if (!callee || (callee.type !== "identifier" && callee.type !== "attribute")) return "";
  const text = callee.text;
  return /^[A-Za-z_][\w.]*$/.test(text) && /^_*[A-Z]/.test(lastSegment(text)) ? text : "";
}

type Parameter = { name: string; type: string };

function parametersOf(fn: Node): Parameter[] {
  const out: Parameter[] = [];
  for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) {
    if (!p) continue;
    const typed = p.type === "typed_parameter" || p.type === "typed_default_parameter";
    let name: Node | null = p.type === "identifier" ? p : (p.childForFieldName("name") ?? p.firstNamedChild);
    if (name && name.type !== "identifier") name = name.firstNamedChild;
    if (!name || name.type !== "identifier") continue;
    const splat = p.firstNamedChild?.type.endsWith("splat_pattern") ?? false;
    out.push({ name: name.text, type: typed && !splat ? pythonType(p.childForFieldName("type")?.text ?? "") : "" });
  }
  return out;
}

/** Every name a function binds (parameters, assignments, loop and `with` targets, inner functions), with its class. */
function localsOf(fn: Node): Record<string, string> {
  const locals: Record<string, string> = {};
  const bind = (name: string, type: string) => {
    // Two different types for one name leave it unknown.
    locals[name] = Object.hasOwn(locals, name) && locals[name] !== type ? "" : type;
  };
  for (const p of parametersOf(fn)) if (p.name !== "self" && p.name !== "cls") bind(p.name, p.type);
  const names = (target: Node | null) => {
    if (!target) return;
    if (target.type === "identifier") return bind(target.text, "");
    if (target.type === "attribute" || target.type === "subscript") return;
    for (const child of target.namedChildren) names(child);
  };
  const body = fn.childForFieldName("body");
  const kinds = [
    "assignment",
    "augmented_assignment",
    "named_expression",
    "for_statement",
    "for_in_clause",
    "as_pattern",
    "function_definition",
  ];
  for (const node of body?.descendantsOfType(kinds) ?? []) {
    if (!node) continue;
    if (node.type === "function_definition") {
      const name = node.childForFieldName("name")?.text;
      if (name) bind(name, "");
      for (const p of parametersOf(node)) if (p.name !== "self" && p.name !== "cls") bind(p.name, p.type);
    } else if (node.type === "assignment") {
      const left = node.childForFieldName("left");
      const annotation = node.childForFieldName("type")?.text;
      if (left?.type === "identifier")
        bind(left.text, annotation ? pythonType(annotation) : constructedType(node.childForFieldName("right")));
      else names(left);
    } else if (node.type === "as_pattern") {
      const alias = node.childForFieldName("alias")?.firstNamedChild;
      if (alias?.type === "identifier") bind(alias.text, constructedType(node.firstNamedChild));
    } else {
      names(node.childForFieldName(node.type === "named_expression" ? "name" : "left"));
    }
  }
  return locals;
}

function importsOf(node: Node): Import[] {
  const line = row(node);
  const out: Import[] = [];
  const names = node.childrenForFieldName("name").filter((n): n is Node => n !== null);
  if (node.type === "import_statement") {
    for (const name of names) {
      const aliased = name.type === "aliased_import";
      const module = (aliased ? name.childForFieldName("name") : name)?.text;
      const local = aliased ? name.childForFieldName("alias")?.text : module;
      if (module && local) out.push({ module, bindings: [{ imported: "*", local }], line });
    }
    return out;
  }
  const module = node.childForFieldName("module_name")?.text.replace(/\s+/g, "");
  if (!module) return out;
  const bindings: ImportBinding[] = [];
  for (const name of names) {
    const aliased = name.type === "aliased_import";
    const imported = (aliased ? name.childForFieldName("name") : name)?.text;
    const local = aliased ? name.childForFieldName("alias")?.text : imported;
    if (imported && local) bindings.push({ imported, local });
  }
  if (node.namedChildren.some((c) => c?.type === "wildcard_import")) bindings.push({ imported: "*", local: "*" });
  return [{ module, bindings, line }];
}

/** A decorated definition starts at its first decorator, so a changed decorator belongs to it. */
function spanOf(file: string, node: Node, name: string, kind: Def["kind"], container: string | null, typeText: string | null): Def {
  const outer = node.parent?.type === "decorated_definition" ? node.parent : node;
  return {
    name,
    kind,
    file,
    startLine: row(outer),
    endLine: node.endPosition.row + 1,
    container,
    typeText,
    ...(outer !== node ? { signatureLine: row(node) } : {}),
  };
}

export function pythonFacts(file: string, matches: QueryMatch[]): FileFacts {
  const facts: FileFacts = { defs: [], occurrences: [], imports: [] };
  // `self.x = ...` appears once per assignment; the field is declared once per class, typed when any assignment types it.
  const fields = new Map<string, Def>();
  const addField = (def: Def) => {
    const key = `${def.container}\0${def.name}`;
    const known = fields.get(key);
    if (!known) fields.set(key, def);
    else if (!known.typeText && def.typeText) known.typeText = def.typeText;
  };
  const occurrence = (node: Node, qualifier: Node | null, kind: Occurrence["kind"]) =>
    facts.occurrences.push({
      name: node.text,
      qualifier: qualifier ? clip(qualifier.text, MAX_QUALIFIER_CHARS) : null,
      kind,
      line: row(node),
      column: node.startPosition.column,
    });

  for (const match of matches) {
    const captures: Record<string, Node> = {};
    for (const c of match.captures) captures[c.name] ??= c.node;
    const { callee, qual, name, obj } = captures;
    const main = captures["def.function"] ?? captures["def.class"] ?? captures["def.var"] ?? captures["def.attribute"];
    if (captures.call && callee) {
      occurrence(callee, qual ?? null, "call");
    } else if (captures.sel && name && qual) {
      const parent = captures.sel.parent;
      const isCallee =
        parent?.type === "decorator" || (parent?.type === "call" && parent.childForFieldName("function")?.equals(captures.sel));
      if (!isCallee) occurrence(name, qual, "selector");
    } else if (captures.import) {
      facts.imports.push(...importsOf(captures.import));
    } else if (main) {
      const scope = scopeOf(main);
      if (captures["def.function"] || captures["def.class"]) {
        // A definition inside a function is local to it.
        if (scope && scope.type !== "class_definition") continue;
        const own = main.childForFieldName("name")?.text;
        if (!own) continue;
        if (captures["def.class"]) {
          const bases = (main.childForFieldName("superclasses")?.namedChildren ?? [])
            .filter((b) => b?.type === "identifier" || b?.type === "attribute" || b?.type === "subscript")
            .map((b) => (b!.type === "subscript" ? (b!.childForFieldName("value")?.text ?? "") : b!.text))
            .filter((b) => b !== "");
          facts.defs.push({ ...spanOf(file, main, own, "class", null, null), ...(bases.length > 0 ? { bases } : {}) });
        } else {
          const container = classNameOf(scope);
          const def = spanOf(file, main, own, container ? "method" : "function", container, null);
          facts.defs.push({ ...def, locals: localsOf(main) });
        }
      } else if (captures["def.var"] && name) {
        const annotation = main.childForFieldName("type")?.text;
        const type = annotation ? pythonType(annotation) : constructedType(main.childForFieldName("right"));
        if (!scope) facts.defs.push(spanOf(file, main, name.text, "var", null, type || null));
        else if (scope.type === "class_definition") addField(spanOf(file, main, name.text, "field", classNameOf(scope), type || null));
      } else if (captures["def.attribute"] && name && obj?.text === "self" && scope?.type === "function_definition") {
        const owner = classNameOf(scopeOf(scope));
        if (!owner) continue;
        const annotation = main.childForFieldName("type")?.text;
        const value = main.childForFieldName("right");
        const parameter = value?.type === "identifier" ? parametersOf(scope).find((p) => p.name === value.text) : undefined;
        const type = annotation ? pythonType(annotation) : (parameter?.type ?? constructedType(value));
        addField(spanOf(file, main, name.text, "field", owner, type || null));
      }
    }
  }
  facts.defs.push(...fields.values());
  facts.defs.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  facts.occurrences.sort((a, b) => a.line - b.line);
  return facts;
}
