/**
 * Our own tree-sitter queries for TypeScript, TSX and Go (docs/features/context-graph.md; Python's are in `python.ts`), and the code that turns a parsed file into
 * facts: definitions, call and selector occurrences, imports. The grammars' official `tags.scm` files capture
 * calls by name only and have no receivers, so these are written for this index.
 *
 * Tree-sitter finds the shapes; ancestry decides the rest (container, top level, call versus selector), because
 * a few lines of code are easier to keep right than predicate-heavy queries.
 */
import type { Node, Query } from "web-tree-sitter";
import { compileQuery, type LanguageName, type Parsed } from "./parser.ts";
import { PY_QUERY, pythonFacts } from "./python.ts";

/** `interface_method` is a method signature inside a Go interface: no body, so not a symbol of its own. */
export type DefKind = "function" | "method" | "interface_method" | "class" | "interface" | "type" | "struct" | "field" | "const" | "var";

export type Def = {
  name: string;
  kind: DefKind;
  file: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  /** The receiver type (Go method), the class, struct or interface it belongs to; `null` at the top level. */
  container: string | null;
  /** For fields, and for a Go `var` with a declared type: the type as written. */
  typeText: string | null;
  /** Python: the `def` or `class` line of a decorated definition, whose `startLine` is its first decorator. */
  signatureLine?: number;
  /** Python functions: what each local name holds, a class name as written or `""` when unknown. */
  locals?: Record<string, string>;
  /** Python classes: the base classes as written. */
  bases?: string[];
};

/** A call (`f(x)`, `ks.Redact(s)`, `new Foo()`) or a selector read (`k.mu`, `a.b`) that is not itself a callee. */
export type Occurrence = {
  name: string;
  /** Everything before the final name: `ks` for `ks.Redact`, `window.electronAPI` for `window.electronAPI.start`. */
  qualifier: string | null;
  kind: "call" | "selector";
  /** 1-based. */
  line: number;
  /** 0-based, in UTF-16 code units: where the name starts on its line. */
  column: number;
};

export type ImportBinding = {
  /** The name in the other module: `default` and `*` (the namespace, or a whole Go package) are literal. */
  imported: string;
  /** The name in this file: the alias if there is one. */
  local: string;
};

export type Import = {
  /** The module string (TS) or the import path (Go), without quotes. */
  module: string;
  bindings: ImportBinding[];
  line: number;
};

export type FileFacts = {
  defs: Def[];
  occurrences: Occurrence[];
  imports: Import[];
};

const TS_QUERY = `
(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function
(class_declaration name: (type_identifier) @name) @def.class
(abstract_class_declaration name: (type_identifier) @name) @def.class
(method_definition name: (_) @name) @def.method
(public_field_definition name: (_) @name) @def.field
(interface_declaration name: (type_identifier) @name) @def.interface
(type_alias_declaration name: (type_identifier) @name) @def.type
(enum_declaration name: (identifier) @name) @def.type
(variable_declarator name: (identifier) @name) @def.var

(call_expression function: (identifier) @callee) @call
(call_expression function: (member_expression object: (_) @qual property: (property_identifier) @callee)) @call
(new_expression constructor: (identifier) @callee) @call
(new_expression constructor: (member_expression object: (_) @qual property: (property_identifier) @callee)) @call
(member_expression object: (_) @qual property: (property_identifier) @name) @sel

(import_statement source: (string (string_fragment) @module)) @import
(export_statement source: (string (string_fragment) @module)) @import
`;

/** The same shapes in the TSX grammar; JavaScript files parse with it. */
const TSX_QUERY = TS_QUERY;

const GO_QUERY = `
(function_declaration name: (identifier) @name) @def.function
(method_declaration name: (field_identifier) @name) @def.method
(method_elem name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name type: (_) @type) @def.type
(type_alias name: (type_identifier) @name) @def.type
(field_declaration) @def.field
(const_spec name: (identifier) @name) @def.const
(var_spec name: (identifier) @name) @def.var

(call_expression function: (identifier) @callee) @call
(call_expression function: (selector_expression operand: (_) @qual field: (field_identifier) @callee)) @call
(selector_expression operand: (_) @qual field: (field_identifier) @name) @sel

(import_spec name: (_)? @alias path: (_) @path) @import
`;

const QUERY_SOURCE: Record<LanguageName, string> = { typescript: TS_QUERY, tsx: TSX_QUERY, go: GO_QUERY, python: PY_QUERY };

/** The compiled query for a language, or `null`. Exposed so a test can prove every pattern compiles on every grammar. */
export const queryFor = (language: LanguageName): Promise<Query | null> => compileQuery(language, QUERY_SOURCE[language]);

const MAX_QUALIFIER_CHARS = 120;
const MAX_TYPE_CHARS = 200;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}...` : text);
const line = (node: Node) => node.startPosition.row + 1;
const column = (node: Node) => node.startPosition.column;
const unquote = (text: string) => text.replace(/^["'`]|["'`]$/g, "");

type Group = Record<string, Node[]>;

function groupOf(captures: { name: string; node: Node }[]): Group {
  const group: Group = {};
  for (const c of captures) (group[c.name] ??= []).push(c.node);
  return group;
}

const textOf = (nodes: Node[] | undefined) => nodes?.[0]?.text ?? null;

/** True when `node` is the `function` (callee) child of a call, so the call already records it. */
function isCallee(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "call_expression") return parent.childForFieldName("function")?.equals(node) ?? false;
  if (parent.type === "new_expression") return parent.childForFieldName("constructor")?.equals(node) ?? false;
  return false;
}

function spanOf(file: string, node: Node, name: string, kind: DefKind, container: string | null, typeText: string | null): Def {
  return { name, kind, file, startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1, container, typeText };
}

// ---------------------------------------------------------------------------------------------------------
// Go

/** `*KeyStore`, `KeyStore`, `*Cache[K, V]` -> `KeyStore`, `Cache`. */
function goTypeName(node: Node | null): string | null {
  let n = node;
  while (n) {
    if (n.type === "type_identifier") return n.text;
    if (n.type === "pointer_type") n = n.firstNamedChild;
    else if (n.type === "generic_type") n = n.childForFieldName("type");
    else if (n.type === "qualified_type") return n.childForFieldName("name")?.text ?? null;
    else if (n.type === "parenthesized_type") n = n.firstNamedChild;
    else return null;
  }
  return null;
}

function goDef(file: string, kind: string, main: Node, g: Group, out: Def[]): void {
  const name = textOf(g.name);
  switch (kind) {
    case "function":
      if (name) out.push(spanOf(file, main, name, "function", null, null));
      return;
    case "method": {
      if (!name) return;
      if (main.type === "method_elem") {
        const owner = main.parent?.parent;
        out.push(
          spanOf(
            file,
            main,
            name,
            "interface_method",
            owner?.type === "type_spec" ? (owner.childForFieldName("name")?.text ?? null) : null,
            null,
          ),
        );
        return;
      }
      const receiver = main.childForFieldName("receiver")?.namedChildren.find((c) => c?.type === "parameter_declaration");
      out.push(spanOf(file, main, name, "method", goTypeName(receiver?.childForFieldName("type") ?? null), null));
      return;
    }
    case "type": {
      if (!name) return;
      const body = g.type?.[0];
      const kindOfType: DefKind = body?.type === "struct_type" ? "struct" : body?.type === "interface_type" ? "interface" : "type";
      out.push(spanOf(file, main, name, kindOfType, null, kindOfType === "type" && body ? clip(body.text, MAX_TYPE_CHARS) : null));
      return;
    }
    case "field": {
      const spec = main.parent?.parent?.parent;
      const container = spec?.type === "type_spec" ? (spec.childForFieldName("name")?.text ?? null) : null;
      const typeNode = main.childForFieldName("type");
      const typeText = typeNode ? clip(typeNode.text, MAX_TYPE_CHARS) : null;
      const names = main.childrenForFieldName("name").filter((n): n is Node => n !== null);
      if (names.length === 0) {
        const embedded = goTypeName(typeNode);
        if (embedded) out.push(spanOf(file, main, embedded, "field", container, typeText));
      }
      for (const n of names) out.push(spanOf(file, main, n.text, "field", container, typeText));
      return;
    }
    case "const":
    case "var": {
      if (!name) return;
      const declaration = main.parent;
      const top = declaration?.parent?.type === "source_file" || declaration?.parent?.parent?.type === "source_file";
      if (!top) return;
      const typeNode = main.childForFieldName("type");
      out.push(spanOf(file, main, name, kind, null, typeNode ? clip(typeNode.text, MAX_TYPE_CHARS) : null));
      return;
    }
  }
}

/** The name a Go import path is used under: `foo` for `x/foo/v2`, `yaml` for `gopkg.in/yaml.v3`. */
function goPackageName(module: string): string {
  const parts = module.split("/");
  let last = parts.pop()!;
  if (/^v\d+$/.test(last) && parts.length > 0) last = parts.pop()!;
  return last.replace(/\.v\d+$/, "");
}

function goImport(main: Node, g: Group): Import | null {
  const path = g.path?.[0];
  if (!path) return null;
  const module = unquote(path.text);
  const alias = textOf(g.alias);
  return { module, bindings: [{ imported: "*", local: alias ?? goPackageName(module) }], line: line(main) };
}

// ---------------------------------------------------------------------------------------------------------
// TypeScript, TSX and JavaScript

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);

function enclosingClassName(node: Node): string | null {
  for (let p = node.parent; p; p = p.parent) {
    if (/^(abstract_)?class(_declaration)?$/.test(p.type)) return p.childForFieldName("name")?.text ?? null;
  }
  return null;
}

function tsTypeText(node: Node): string | null {
  const annotation = node.childForFieldName("type");
  return annotation ? clip(annotation.text.replace(/^:\s*/, ""), MAX_TYPE_CHARS) : null;
}

function tsDef(file: string, kind: string, main: Node, g: Group, out: Def[]): void {
  const name = textOf(g.name);
  if (!name) return;
  switch (kind) {
    case "function":
    case "class":
    case "interface":
    case "type": {
      out.push(spanOf(file, main, name, kind, null, null));
      return;
    }
    case "method":
      out.push(spanOf(file, main, name, "method", enclosingClassName(main), null));
      return;
    case "field": {
      const value = main.childForFieldName("value");
      const callable = value ? FUNCTION_VALUES.has(value.type) : false;
      out.push(spanOf(file, main, name, callable ? "method" : "field", enclosingClassName(main), callable ? null : tsTypeText(main)));
      return;
    }
    case "var": {
      const declaration = main.parent;
      if (!declaration || (declaration.type !== "lexical_declaration" && declaration.type !== "variable_declaration")) return;
      const holder = declaration.parent?.type === "export_statement" ? declaration.parent : declaration;
      if (holder.parent?.type !== "program") return;
      const value = main.childForFieldName("value");
      const callable = value ? FUNCTION_VALUES.has(value.type) : false;
      const single = declaration.namedChildren.filter((c) => c?.type === "variable_declarator").length === 1;
      const span = single ? declaration : main;
      const declared = declaration.type === "lexical_declaration" && declaration.firstChild?.text === "const" ? "const" : "var";
      out.push(spanOf(file, span, name, callable ? "function" : declared, null, callable ? null : tsTypeText(main)));
      return;
    }
  }
}

function tsImport(main: Node, g: Group): Import | null {
  const module = textOf(g.module);
  if (module === null) return null;
  const bindings: ImportBinding[] = [];
  const clause = main.namedChildren.find(
    (c) => c?.type === "import_clause" || c?.type === "export_clause" || c?.type === "namespace_export",
  );
  for (const part of clause?.namedChildren ?? []) {
    if (!part) continue;
    if (part.type === "identifier") bindings.push({ imported: "default", local: part.text });
    else if (part.type === "namespace_import") bindings.push({ imported: "*", local: part.firstNamedChild?.text ?? "*" });
    else if (part.type === "named_imports") {
      for (const spec of part.namedChildren) {
        const imported = spec?.childForFieldName("name")?.text;
        if (imported) bindings.push({ imported, local: spec?.childForFieldName("alias")?.text ?? imported });
      }
    } else if (part.type === "export_specifier") {
      const imported = part.childForFieldName("name")?.text;
      if (imported) bindings.push({ imported, local: part.childForFieldName("alias")?.text ?? imported });
    }
  }
  return { module, bindings, line: line(main) };
}

// ---------------------------------------------------------------------------------------------------------
// TypeScript type references: a separate query, run only under `WACHIMAN_EXP_GRAPH_PLUS`.

const TYPE_REF_QUERY = `
(type_identifier) @ref
(nested_type_identifier module: (_) @qual name: (type_identifier) @ref) @nested
(class_heritage (extends_clause value: (identifier) @ref))
(class_heritage (extends_clause value: (member_expression object: (_) @qual property: (property_identifier) @ref)) )
`;

/** Declarations whose `name` is the type being declared, not a use of one. */
const TYPE_DECLARATIONS = new Set([
  "interface_declaration",
  "type_alias_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "class",
]);

/** `T` in `<T>`, `infer T` and `[K in Keys]`: names that shadow any type of the repository in this file. */
function typeParameterNames(root: Node): Set<string> {
  const names = new Set<string>();
  for (const node of root.descendantsOfType(["type_parameter", "mapped_type_clause", "infer_type"])) {
    if (!node) continue;
    const name = node.childForFieldName("name") ?? node.firstNamedChild;
    if (name) names.add(name.text);
  }
  return names;
}

/** Every place a TypeScript file names a type (`: Foo`, `<Foo>`, `implements Foo`, `extends Foo`), as occurrences. */
export async function extractTypeRefs(parsed: Parsed): Promise<Occurrence[]> {
  if (parsed.language !== "typescript" && parsed.language !== "tsx") return [];
  const query = await compileQuery(parsed.language, TYPE_REF_QUERY);
  if (!query) return [];
  const shadowed = typeParameterNames(parsed.tree.rootNode);
  const out: Occurrence[] = [];
  for (const match of query.matches(parsed.tree.rootNode)) {
    const g = groupOf(match.captures);
    const node = g.ref?.[0];
    const parent = node?.parent;
    if (!node || !parent) continue;
    // The plain pattern also matches the name inside `a.B`, which the qualified one records with its qualifier.
    if (!g.qual && parent.type === "nested_type_identifier") continue;
    if (!g.qual && shadowed.has(node.text)) continue;
    if (TYPE_DECLARATIONS.has(parent.type) && parent.childForFieldName("name")?.equals(node)) continue;
    out.push({
      name: node.text,
      qualifier: g.qual ? clip(g.qual[0]!.text, MAX_QUALIFIER_CHARS) : null,
      kind: "selector",
      line: line(node),
      column: column(node),
    });
  }
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}

// ---------------------------------------------------------------------------------------------------------

/** Nodes whose body makes what it holds local: a definition inside one is not visible to other files. */
const FUNCTION_SCOPES = new Set([
  "function_declaration",
  "method_declaration",
  "func_literal",
  "function_expression",
  "function",
  "generator_function",
  "generator_function_declaration",
  "arrow_function",
  "method_definition",
]);

const insideFunction = (node: Node): boolean => {
  for (let p = node.parent; p; p = p.parent) if (FUNCTION_SCOPES.has(p.type)) return true;
  return false;
};

/**
 * Definitions, call and selector occurrences and imports of one parsed file. Never throws: a query that cannot
 * compile gives `null`; nodes the grammar could not parse are skipped, the rest still count.
 */
export async function extractFacts(file: string, parsed: Parsed): Promise<FileFacts | null> {
  const query = await queryFor(parsed.language);
  if (!query) return null;
  if (parsed.language === "python") return pythonFacts(file, query.matches(parsed.tree.rootNode));
  const facts: FileFacts = { defs: [], occurrences: [], imports: [] };
  const go = parsed.language === "go";
  const seenDefs = new Set<string>();
  for (const match of query.matches(parsed.tree.rootNode)) {
    const g = groupOf(match.captures);
    const mainName = Object.keys(g).find((k) => k.startsWith("def.") || k === "call" || k === "sel" || k === "import");
    const main = mainName ? g[mainName]?.[0] : undefined;
    if (!mainName || !main || (main.hasError && main.type === "ERROR")) continue;
    if (mainName.startsWith("def.")) {
      if (insideFunction(main)) continue;
      const defs: Def[] = [];
      const kind = mainName.slice(4);
      (go ? goDef : tsDef)(file, kind, main, g, defs);
      for (const d of defs) {
        const key = `${d.kind}\0${d.name}\0${d.container}\0${d.startLine}`;
        if (!seenDefs.has(key)) {
          seenDefs.add(key);
          facts.defs.push(d);
        }
      }
    } else if (mainName === "call") {
      const name = textOf(g.callee);
      if (name)
        facts.occurrences.push({
          name,
          qualifier: g.qual ? clip(g.qual[0]!.text, MAX_QUALIFIER_CHARS) : null,
          kind: "call",
          line: line(g.callee![0]!),
          column: column(g.callee![0]!),
        });
    } else if (mainName === "sel") {
      const name = textOf(g.name);
      if (name && !isCallee(main)) {
        facts.occurrences.push({
          name,
          qualifier: clip(g.qual![0]!.text, MAX_QUALIFIER_CHARS),
          kind: "selector",
          line: line(g.name![0]!),
          column: column(g.name![0]!),
        });
      }
    } else {
      const imp = go ? goImport(main, g) : tsImport(main, g);
      if (imp) facts.imports.push(imp);
    }
  }
  facts.defs.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  facts.occurrences.sort((a, b) => a.line - b.line);
  return facts;
}
