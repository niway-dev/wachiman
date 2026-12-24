/**
 * Steps 3 to 5 of the context graph (docs/features/context-graph.md): for each changed symbol, what it uses (with the used
 * definitions' bodies), its receiver and which methods hold each lock field, who calls it, and which tests name it.
 * Every fact carries its provenance: `ast` from the syntax index, `lsp` when a language server answered for an
 * ambiguous name. Pure apart from `readFile` and the optional `resolver`; the result is plain JSON.
 */
import { isTestFile } from "../evidence.ts";
import type { Def, Ref, SyntaxIndex } from "../syntax/index.ts";
import { changedSymbols, keyOf, rankChangedSymbols, removedSymbols, symbolTier, type ChangedSymbol, type DiffInput } from "./changed.ts";
import { isPython, pythonModuleFile, resolvePython } from "./resolve-python.ts";
import {
  goDirsFor,
  type ResolveOptions,
  type Resolution,
  resolveModuleFiles,
  resolveName,
  type Resolver,
  resolveTypeName,
  typeNameOf,
} from "./resolve.ts";

type AskOutcome = { kind: "def"; def: Def } | { kind: "external" } | { kind: "unresolved" };

export type Provenance = "ast" | "lsp";

export type GraphCaps = {
  /** Changed symbols kept. */
  symbols: number;
  /** Used definitions kept per changed symbol. */
  uses: number;
  /** Lines of a used body. */
  bodyLines: number;
  /** Characters kept per line. */
  lineChars: number;
  callers: number;
  tests: number;
  /** A name with this many references or more repo-wide gets no callers and no tests. */
  commonRefs: number;
  /** Receiver fields kept. */
  fields: number;
  /** Language-server questions for the whole graph. */
  resolverCalls: number;
  /** Second-hop definitions and state writers for the whole graph. */
  hop2: number;
  /** Lines of a second-hop body or of a state writer's window. */
  hop2BodyLines: number;
  /** Other call sites shown per settling call (delete, close, release...) a changed symbol makes. */
  siblingCallers: number;
};

export const DEFAULT_GRAPH_CAPS: GraphCaps = {
  // The renderer trims to the byte budget from the end, and the symbols come ranked, so a higher cap only fills the budget.
  symbols: 24,
  uses: 8,
  bodyLines: 40,
  lineChars: 160,
  callers: 6,
  tests: 5,
  commonRefs: 50,
  fields: 24,
  resolverCalls: 20,
  hop2: 6,
  hop2BodyLines: 30,
  siblingCallers: 4,
};

export type Span = { file: string; startLine: number; endLine: number };

export type LockInfo = {
  /** Methods of the receiver that call `Lock` or `RLock` on the field, with the line of the first call. */
  heldBy: { method: string; line: number }[];
  /** Set when the changed symbol is a method of the receiver and locks the field. */
  changedHolds: { line: number } | null;
  /** The `exhaustive` signals of the adaptive squad gate (docs/features/adaptive-squad.md). */
  changedUses: string[];
  provenance: Provenance;
};

export type FieldFact = { name: string; typeText: string | null; line: number; lock: LockInfo | null };

export type ReceiverFact = Span & { name: string; kind: string; fields: FieldFact[]; fieldsOmitted: number; provenance: Provenance };

export type UseFact = Span & {
  name: string;
  kind: string;
  signature: string;
  body: string[];
  /** The body had more lines than the cap. */
  bodyCut: boolean;
  provenance: Provenance;
  /** The diff added this definition whole: the reviewer has its body in the diff, so it is not repeated. */
  inDiff?: boolean;
  skeleton?: true;
  implementationOf?: string;
};

/** A definition two steps away: what a short used definition, or a state writer, calls. */
export type Hop2Fact = UseFact & { via: string };

/** A place outside the changed symbol that sets a field the changed lines test in a condition. */
export type StateWriterFact = Span & {
  field: string;
  enclosingName: string;
  writeLine: number;
  body: string[];
  bodyCut: boolean;
  provenance: "ast";
  /** True when the guarded name is a module/package-level mutable variable (`let`/`var`) rather than a struct/class field. */
  moduleVar?: boolean;
};

/** Another call site of a settling call the changed lines make, with the lines before it, to compare their guards. */
export type SiblingCallerFact = {
  callee: string;
  file: string;
  line: number;
  enclosingName: string | null;
  /** Up to six lines before the call (its guards) and the call line. */
  contextLines: string[];
  /** True when the sibling guards the settling call with a check that the changed symbol lacks before its own call. */
  guardAsymmetry?: boolean;
  /** Line number of the least-guarded call to `callee` inside the changed symbol. */
  ownLine?: number;
  /** Guard predicate names checked by the sibling that are absent before the changed symbol's call. */
  missingGuards?: string[];
};

export type AmbiguousUse = { name: string; candidates: { file: string; line: number }[] };

export type CallerFact = { file: string; line: number; snippet: string; test: boolean; provenance: Provenance };

export type TestFact = { name: string; file: string; line: number; provenance: Provenance };

export type SymbolFact = Span & {
  name: string;
  kind: string;
  container: string | null;
  signature: string;
  /** Sorted new-side lines the diff touched in this symbol. */
  changedLines: number[];
  wholesale: boolean;
  provenance: Provenance;
  receiver: ReceiverFact | null;
  uses: UseFact[];
  usesOmitted: number;
  ambiguous: AmbiguousUse[];
  callers: {
    /** In-scope references outside the symbol, tests included. */
    total: number;
    shown: CallerFact[];
    /** The name has `commonRefs` or more references repo-wide, so none are listed. */
    commonName: number | null;
    /** `WACHIMAN_EXP_GRAPH_PLUS`: the name cannot stand for this symbol, so an empty list is no evidence. */
    unmatched?: "constructor" | "implicit";
    /** Python: calls of this name on receivers of unknown type, which are not counted as callers. */
    unknownReceivers?: number;
  };
  tests: TestFact[];
  hop2: Hop2Fact[];
  stateWriters: StateWriterFact[];
  siblingCallers: SiblingCallerFact[];
};

export type ContextGraph = {
  head: string | null;
  pr: string | null;
  symbols: SymbolFact[];
  /** Changed symbols past the cap. */
  symbolsOmitted: number;
  /** The files of the changed symbols past the cap, sorted: the outline says nothing about those symbols, so it cannot stand in for a search of their file. */
  omittedFiles: string[];
  /** Definitions the diff deleted whole: no head location, no uses, no callers. */
  removed: RemovedFact[];
  notes: string[];
};

export type RemovedFact = { file: string; name: string; removed: true };

export type ContextGraphInput = {
  index: SyntaxIndex;
  diff: DiffInput;
  /** The file's lines at the head, or `null` when unreadable (`readHeadLines` bound to the checkout). */
  readFile: (file: string) => string[] | null;
  resolver?: Resolver;
  caps?: Partial<GraphCaps>;
  head?: string;
  pr?: string;
  /** `WACHIMAN_EXP_GRAPH_PLUS`: Python symbols, TypeScript type references, and no caller matched as `constructor`. */
  plus?: boolean;
};

const LOCK_TYPES = new Set(["sync.Mutex", "sync.RWMutex", "*sync.Mutex", "*sync.RWMutex", "Mutex", "RWMutex", "*Mutex", "*RWMutex"]);
const RECEIVER_KINDS = new Set(["class", "struct", "interface", "type"]);

/** Callees whose name says they release, delete, close or finish a resource or a record for good. */
const SETTLE_CALLEE =
  /^(?:delete|remove|clear|complete|finish|close|drop|reset|release|mark|purge|evict|destroy|cancel|abort|forget|prune|expire)/i;
/** A line that tests something: an `if`, a boolean operator, or a comparison with nil or null. */
const GUARD_LINE = /\bif\b|&&|\|\||==\s*nil|!=\s*nil|===\s*null|!==\s*null/;
/** A used definition this short or shorter is a wrapper: what it calls is shown as a second hop. */
const WRAPPER_LINES = 12;
/** Lines kept before a sibling call. */
const SIBLING_CONTEXT_LINES = 6;
/** Maximum distance from a changed line inside a modified symbol to consider an unchanged settling call. */
const SIBLING_PROXIMITY_LINES = 12;
const UNHELD_SHARE = 0.2;
// Skeletons, tier order, test-double matching and the Stub asymmetry: docs/features/context-graph.md.
const SKELETON_LINES = 25;
const SKELETON_TIERS: RegExp[] = [
  /\.(?:R?Lock|R?Unlock|TryLock)\(|(?:^|[\s;{(])go\s+\S|\bawait\b|\basync\b|\bsetTimeout\(|\bPromise\.|\.then\(|<-|\b\w+(?:\.\w+|\[[^\]]+\])+\s*(?:[+\-*/%&|^]?=(?![=>])|\+\+|--)|\b(?:db|tx|store|repo|repository|conn|cache|queries|sql)\w*\.\w+\(|\.(?:Exec|Query|QueryRow|Begin|Commit|Rollback|Save|Put|Upsert|Insert|Update|Delete|Remove|Set|Store|Write)\w*\(/,
  /\bif\s+err\s*(?:!=|:=)|\breturn\b[^\n]*\berr\b|\bthrow\b|\bpanic\(|\bfmt\.Errorf\(|\berrors\.(?:New|Wrap)|\bcatch\b|\.catch\(/,
  /(?<![\w$])(?!(?:if|for|switch|while|func|return|select|catch)\b)[A-Za-z_$][\w$]*\(/,
];
const MOCK_FILE = /(?:^|\/)(?:mocks?|fakes?|testing|testdata)\/|(?:^|\/)(?:mocks?|fakes?)[_.-][^/]*$|[_.-](?:mocks?|fakes?)\.[^/.]+$/i;
const MOCK_TYPE = /^(?:[Mm]ock|[Ff]ake|[Ss]tub|[Ss]py|test)(?=[A-Z_]|$)|(?:Mock|Fake|Spy)$/;

/** The same tiers for Python, whose blocks and errors are spelled differently. */
const PYTHON_SKELETON_TIERS: RegExp[] = [
  new RegExp(`${SKELETON_TIERS[0]!.source}|^\\s*(?:async\\s+)?with\\s|^\\s*yield\\b`),
  new RegExp(`${SKELETON_TIERS[1]!.source}|^\\s*(?:raise|except|finally)\\b`),
  SKELETON_TIERS[2]!,
];

export function skeletonOf(lines: readonly string[], cap = SKELETON_LINES, tiers = SKELETON_TIERS): string[] | null {
  if (lines.length <= cap) return null;
  const last = lines.length - 1;
  const closes = /^\s*[})\]]+[;,]?\s*$/.test(lines[last]!);
  const ranked: { index: number; tier: number }[] = [];
  for (let i = 1; i < (closes ? last : lines.length); i++) {
    const text = lines[i]!;
    if (/^\s*(?:\/\/|\/\*|\*(?:\s|\/|$)|#(?:\s|!|$))/.test(text)) continue;
    const tier = tiers.findIndex((re) => re.test(text));
    if (tier >= 0) ranked.push({ index: i, tier });
  }
  if (ranked.length === 0) return null;
  ranked.sort((a, b) => a.tier - b.tier || a.index - b.index);
  const render = (take: number) => {
    const picked = ranked
      .slice(0, take)
      .map((r) => r.index)
      .sort((a, b) => a - b);
    const out = [lines[0]!];
    let previous = 0;
    for (const i of [...picked, ...(closes ? [last] : [])]) {
      if (i - previous > 1) out.push(`${/^\s*/.exec(lines[i]!)![0]}// … ${i - previous - 1} lines`);
      out.push(lines[i]!);
      previous = i;
    }
    if (!closes && last > previous) out.push(`${/^\s*/.exec(lines[previous]!)![0]}// … ${last - previous} lines`);
    return out;
  };
  for (let take = Math.min(ranked.length, cap); take > 0; take--) {
    const out = render(take);
    if (out.length <= cap) return out;
  }
  return null;
}

/** Files searched for the writers of one field. */
const WRITER_FILES = 1500;
// WRITER_REF_CEILING: docs/features/context-graph.md.
const WRITER_REF_CEILING = 1000;
/**
 * Maximum distinct production write sites for a guarded field before treating it as too ubiquitous
 * (e.g. generic `ID`/`Name`). Scoping to production writes instead of all repo-wide references keeps
 * core domain state fields (`StaleBinary`, `Status`) that have 100+ reads/tests but only a few writers.
 */
const MAX_STATE_WRITE_SITES = 25;
/** Maximum concrete implementations resolved when a call targets an interface method. */
const MAX_INTERFACE_IMPLS = 2;

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byPlace = (a: { file: string; line: number }, b: { file: string; line: number }) =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const STRUCT_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "switch",
  "select",
  "func",
  "struct",
  "interface",
  "map",
  "chan",
  "case",
  "default",
  "return",
  "defer",
  "go",
  "type",
]);
const STRUCT_LOOKBACK = 8;

function otherStructLiteral(text: string, expected: string): boolean {
  if (new RegExp(`\\b${escapeRe(expected)}\\{`).test(text)) return false;
  for (const m of text.matchAll(/\b([A-Za-z_]\w*)\{/g)) if (!STRUCT_KEYWORDS.has(m[1]!) && m[1] !== expected) return true;
  return false;
}

function wrongStructLiteral(text: readonly string[], index: number, keyColumn: number, expected: string): boolean {
  if (otherStructLiteral(text[index]!.slice(0, keyColumn), expected)) return true;
  let depth = 0;
  for (let j = index - 1; j >= Math.max(0, index - STRUCT_LOOKBACK); j--) {
    const row = text[j]!;
    if (row.trim() === "" || /^\s*func\b/.test(row)) return false;
    depth += (row.match(/\}/g) ?? []).length - (row.match(/\{/g) ?? []).length;
    if (depth < 0) return otherStructLiteral(row, expected);
  }
  return false;
}

/**
 * The parameters a signature line declares, name to type name: Go `a, b *B`, TypeScript `b: B`. Only the first
 * line of the definition, so a signature that spans lines gives what that line holds.
 */
function parameterTypes(signature: string): Record<string, string> {
  const out: Record<string, string> = {};
  const typeName = (text: string) => /^(?:[*[\]]|\.\.\.)*(?:\w+\.)?([A-Za-z_]\w*)/.exec(text.trim())?.[1];
  const go = /^func\s*(?:\([^)]*\)\s*)?\w+(?:\[[^\]]*\])?\s*\(([^)]*)\)/.exec(signature);
  if (go) {
    let carried: string | undefined;
    for (const part of go[1]!.split(",").reverse()) {
      const named = /^\s*(\w+)\s+(\S.*)$/.exec(part);
      if (named) {
        carried = typeName(named[2]!);
        if (carried) out[named[1]!] = carried;
      } else if (carried && /^\s*\w+\s*$/.test(part)) out[part.trim()] = carried;
    }
    return out;
  }
  for (const m of signature.matchAll(/(\w+)\??\s*:\s*([A-Za-z_]\w*)/g)) out[m[1]!] = m[2]!;
  return out;
}

/** The type a Go local variable is marked with when a standard-library call built it: its members are not looked up. */
export const EXTERNAL_TYPE = "__external__";

/**
 * Go local variables of a function body, name to type name, from short declarations (`s := &Store{`, `s := pkg.Store{`,
 * `s := NewStore(`) and `var s *Store`. A variable assigned from a call into the standard library (`cmd :=
 * exec.Command(`, `var buf bytes.Buffer`) is marked `EXTERNAL_TYPE`. A package is the standard library's when the
 * file imports it under that name and its path has no dot in the first element (`os/exec`, not `github.com/...`).
 */
export function goLocalTypes(
  body: readonly string[],
  imports: readonly { module: string; bindings: { local: string }[] }[],
): Record<string, string> {
  const stdlib = new Set<string>();
  for (const i of imports) if (!i.module.split("/")[0]!.includes(".")) for (const b of i.bindings) stdlib.add(b.local);
  const out: Record<string, string> = {};
  const set = (name: string, type: string) => {
    if (name !== "_") out[name] ??= type;
  };
  for (const line of body) {
    let m = /(\w+)\s*(?:,\s*\w+\s*)?:=\s*&?(\w+)\.\w+/.exec(line);
    if (m && stdlib.has(m[2]!)) {
      set(m[1]!, EXTERNAL_TYPE);
      continue;
    }
    m = /\bvar\s+(\w+)\s+\*?(\w+)\.\w+/.exec(line);
    if (m && stdlib.has(m[2]!)) {
      set(m[1]!, EXTERNAL_TYPE);
      continue;
    }
    // A composite literal names the type; a constructor `NewStore(` is taken to return a `Store`.
    m = /(\w+)\s*:=\s*(?:&?(?:\w+\.)?([A-Z]\w*)\{|(?:\w+\.)?New([A-Z]\w*)\()/.exec(line);
    if (m) {
      set(m[1]!, (m[2] ?? m[3])!);
      continue;
    }
    m = /\bvar\s+(\w+)\s+\*?(?:\w+\.)?([A-Z]\w*)\b/.exec(line);
    if (m) set(m[1]!, m[2]!);
  }
  return out;
}

export async function buildContextGraph(input: ContextGraphInput): Promise<ContextGraph> {
  const { index } = input;
  const caps: GraphCaps = { ...DEFAULT_GRAPH_CAPS, ...input.caps };
  const notes: string[] = [];
  if (index.truncated) notes.push("the syntax index hit its time budget; facts may be missing");

  const cache = new Map<string, string[] | null>();
  const goDirsOf = new Map<string, Set<string>>();
  const linesOf = (file: string) => {
    if (!cache.has(file)) cache.set(file, input.readFile(file));
    return cache.get(file) ?? null;
  };
  const clip = (text: string) => text.trimEnd().slice(0, caps.lineChars);
  const lineText = (file: string, line: number) => linesOf(file)?.[line - 1] ?? "";
  const span = (d: Def): Span => ({ file: d.file, startLine: d.startLine, endLine: d.endLine });
  const signatureOf = (d: Def) => clip(lineText(d.file, d.signatureLine ?? d.startLine).trim());

  // Python is its own family: a name never crosses between it and the others. Without `plus` no Python is indexed.
  const plus = input.plus === true;
  const sameFamily = (a: string, b: string) => isPython(a) === isPython(b);
  const resolve = (ref: Ref, opts: ResolveOptions = {}): Resolution =>
    isPython(ref.file) ? resolvePython(index, ref) : resolveName(index, ref.name, ref.qualifier, ref.file, opts);
  /** `constructor` is every class's: matched by name it is wrong more often than right. */
  const isConstructorName = (name: string, file: string) => plus && name === "constructor" && !isPython(file);
  /** The repository files a Python file imports, submodules included. */
  const pythonImports = (file: string): Set<string> =>
    new Set(
      (index.importsByFile.get(file) ?? [])
        .flatMap((i) => [
          i.module,
          ...i.bindings.map((b) => (i.module.endsWith(".") ? i.module + b.imported : `${i.module}.${b.imported}`)),
        ])
        .map((module) => pythonModuleFile(index, file, module))
        .filter((f): f is string => f !== null),
    );

  const refsInFile = new Map<string, Ref[]>();
  for (const refs of index.refsByName.values()) {
    for (const ref of refs) {
      const list = refsInFile.get(ref.file);
      if (list) list.push(ref);
      else refsInFile.set(ref.file, [ref]);
    }
  }

  const typeRefsInFile = new Map<string, Ref[]>();
  for (const refs of index.typeRefsByName.values()) {
    for (const ref of refs) {
      const list = typeRefsInFile.get(ref.file);
      if (list) list.push(ref);
      else typeRefsInFile.set(ref.file, [ref]);
    }
  }

  const methodsByContainer = new Map<string, Def[]>();
  for (const defs of index.defsByName.values()) {
    for (const d of defs) {
      if (d.kind !== "method" || !d.container) continue;
      const list = methodsByContainer.get(d.container);
      if (list) list.push(d);
      else methodsByContainer.set(d.container, [d]);
    }
  }

  const defAtLocation = (name: string, file: string, line: number): Def | null => {
    const here = (index.defsByFile.get(file) ?? []).filter((d) => d.kind !== "field" && line >= d.startLine && line <= d.endLine);
    const named = here.filter((d) => d.name === name);
    const pool = named.length > 0 ? named : here;
    return pool.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0] ?? null;
  };

  let resolverCalls = 0;
  const askResolver = async (name: string, file: string, line: number, col: number): Promise<AskOutcome> => {
    // No Python language server: a question would spend the cap on nothing.
    if (!input.resolver || resolverCalls >= caps.resolverCalls || isPython(file)) return { kind: "unresolved" };
    resolverCalls++;
    try {
      const res = await input.resolver.definition(file, line, col);
      if (!res) return { kind: "unresolved" };
      // Proved to be defined outside the repository: not one of the candidates, so not ambiguous either.
      if (res.kind === "external") return { kind: "external" };
      const def = defAtLocation(name, res.loc.file, res.loc.line);
      return def ? { kind: "def", def } : { kind: "unresolved" };
    } catch {
      return { kind: "unresolved" };
    }
  };

  /** Generic lifecycle/accessor method names too ambiguous to match across packages by name alone in AST fallback. */
  const GENERIC_INTERFACE_METHODS = new Set([
    "abort",
    "apply",
    "build",
    "cancel",
    "check",
    "clear",
    "close",
    "create",
    "delete",
    "destroy",
    "dispose",
    "do",
    "error",
    "flush",
    "format",
    "get",
    "handle",
    "init",
    "load",
    "lock",
    "marshaljson",
    "next",
    "open",
    "parse",
    "read",
    "remove",
    "render",
    "reset",
    "run",
    "save",
    "send",
    "set",
    "start",
    "stop",
    "string",
    "unlock",
    "unmarshaljson",
    "update",
    "validate",
    "wait",
    "write",
  ]);

  const langFamily = (file: string): string => {
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    if (
      ext === ".ts" ||
      ext === ".tsx" ||
      ext === ".mts" ||
      ext === ".cts" ||
      ext === ".js" ||
      ext === ".jsx" ||
      ext === ".mjs" ||
      ext === ".cjs"
    ) {
      return "ts";
    }
    return ext;
  };

  const dirOf = (file: string): string => {
    const i = file.lastIndexOf("/");
    return i === -1 ? "" : file.slice(0, i);
  };

  /** Count top-level parameters inside `name(...)` on the definition's signature, or null if not parseable / variadic. */
  const paramCountOf = (d: Def): number | null => {
    const raw = (linesOf(d.file) ?? []).slice(d.startLine - 1, Math.min(d.endLine, d.startLine + 3)).join(" ");
    const escaped = d.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`\\b${escaped}(?:\\s*<[^>]*>|\\s*\\[[^\\]]*\\])?\\s*\\(`).exec(raw);
    if (!m) return null;
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    let commas = 0;
    while (i < raw.length && depth > 0) {
      const two = raw.slice(i, i + 2);
      if (two === "=>" || two === "->" || two === "<-" || two === "<=" || two === ">=") {
        i += 2;
        continue;
      }
      const ch = raw[i]!;
      if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
      else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth--;
      else if (ch === "," && depth === 1) commas++;
      i++;
    }
    if (depth !== 0) return null;
    const inner = raw.slice(start, i - 1).trim();
    if (inner === "") return 0;
    // Skip arity checks for variadic/rest parameters (Go/TS/JS `...`, Python `*args`/`**kwargs`).
    if (/\.\.\./.test(inner) || (langFamily(d.file) === ".py" && /(?:^|,)\s*\*{1,2}\w/.test(inner))) return null;
    // Ignore a trailing comma (e.g. multi-line TypeScript/Go parameter lists).
    return inner.endsWith(",") ? commas : commas + 1;
  };

  const fileMentionsIdent = (file: string, ident: string | null): boolean => {
    if (!ident) return false;
    const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`);
    return (linesOf(file) ?? []).some((line) => re.test(line));
  };

  const isMockImplementation = (d: Def) => isTestFile(d.file) || MOCK_FILE.test(d.file) || MOCK_TYPE.test(d.container ?? "");

  /**
   * When a call resolves to an `interface_method` (e.g. `ChatLauncher.StartChat`), try to follow it to its concrete
   * production implementation (via LSP `textDocument/implementation` when available, else bounded AST lookup
   * constrained by language family, parameter arity, and container proximity for generic names, capped at `MAX_INTERFACE_IMPLS`).
   */
  const concreteImplementations = async (
    ifaceMethod: Def,
    ref: { file: string; line: number; column: number },
  ): Promise<{ def: Def; provenance: Provenance }[]> => {
    if (input.resolver?.implementation && resolverCalls < caps.resolverCalls) {
      resolverCalls++;
      try {
        const locs = await input.resolver.implementation(ref.file, ref.line, ref.column);
        const defs: { def: Def; provenance: Provenance }[] = [];
        for (const loc of locs) {
          if (defs.length >= MAX_INTERFACE_IMPLS) break;
          const d = defAtLocation(ifaceMethod.name, loc.file, loc.line);
          if (d && d.kind !== "interface_method" && !isMockImplementation(d)) defs.push({ def: d, provenance: "lsp" });
        }
        if (defs.length > 0) return defs;
      } catch {
        // Fall through to AST lookup.
      }
    }
    const ifaceLang = langFamily(ifaceMethod.file);
    const ifaceArity = paramCountOf(ifaceMethod);
    const genericName = GENERIC_INTERFACE_METHODS.has(ifaceMethod.name.toLowerCase());
    const ifaceDir = dirOf(ifaceMethod.file);
    const candidates = (index.defsByName.get(ifaceMethod.name) ?? []).filter((d) => {
      if (d.kind !== "method" || isMockImplementation(d) || keyOf(d) === keyOf(ifaceMethod)) return false;
      if (langFamily(d.file) !== ifaceLang) return false;
      if (ifaceArity !== null) {
        const candArity = paramCountOf(d);
        if (candArity !== null) {
          const flexible = ifaceLang === "ts" || ifaceLang === ".py";
          if (flexible ? candArity > ifaceArity : candArity !== ifaceArity) return false;
        }
      }
      if (genericName) {
        const linked =
          dirOf(d.file) === ifaceDir ||
          fileMentionsIdent(d.file, ifaceMethod.container) ||
          fileMentionsIdent(ifaceMethod.file, d.container);
        if (!linked) return false;
      }
      return true;
    });
    if (candidates.length >= 1 && candidates.length <= MAX_INTERFACE_IMPLS) {
      return candidates.map((def) => ({ def, provenance: "ast" }));
    }
    return [];
  };

  const changed = rankChangedSymbols(changedSymbols(index, input.diff, plus));
  const kept = changed.slice(0, caps.symbols);
  const changedKeys = new Set(changed.map((s) => keyOf(s.def)));
  const wholesaleKeys = new Set(changed.filter((s) => s.wholesale).map((s) => keyOf(s.def)));
  let hop2Left = caps.hop2;
  const seenHop2 = new Set<string>();
  const symbols: SymbolFact[] = [];
  for (const symbol of kept) symbols.push(await factsFor(symbol));
  if (resolverCalls >= caps.resolverCalls) notes.push(`language server questions capped at ${caps.resolverCalls}`);

  const removedAll = removedSymbols(input.diff, plus);
  if (removedAll.length > caps.symbols) notes.push(`${removedAll.length - caps.symbols} more removed symbols not shown`);
  const removed = removedAll.slice(0, caps.symbols).map((r) => ({ ...r, removed: true as const }));

  return {
    head: input.head ?? null,
    pr: input.pr ?? null,
    symbols,
    symbolsOmitted: changed.length - kept.length,
    omittedFiles: [...new Set(changed.slice(caps.symbols).map((s) => s.def.file))].sort(),
    removed,
    notes,
  };

  async function factsFor(symbol: ChangedSymbol): Promise<SymbolFact> {
    const { def } = symbol;
    const tier = symbolTier(symbol);
    const shared = {
      name: def.name,
      kind: def.kind,
      container: def.container,
      ...span(def),
      signature: signatureOf(def),
      changedLines: symbol.lines,
      wholesale: symbol.wholesale,
      provenance: "ast" as const,
    };
    if (tier === 2) {
      return {
        ...shared,
        receiver: null,
        uses: [],
        usesOmitted: 0,
        ambiguous: [],
        ...callersFor(def),
        hop2: [],
        stateWriters: [],
        siblingCallers: [],
      };
    }
    const receiverName = def.kind === "method" ? def.container : null;
    const types: Record<string, string> = {};
    if (receiverName) {
      types.this = receiverName;
      const go = /^func\s*\(\s*(\w+)\s+\*?\s*(\w+)/.exec(lineText(def.file, def.startLine));
      if (go) types[go[1]!] = go[2]!;
    }
    Object.assign(types, parameterTypes(lineText(def.file, def.startLine)), types);
    if (isPython(def.file)) {
      if (def.container) types.self = def.container;
      for (const [name, type] of Object.entries(def.locals ?? {})) if (type) types[name] = type.slice(type.lastIndexOf(".") + 1);
    }
    if (def.file.endsWith(".go")) {
      const body = (linesOf(def.file) ?? []).slice(def.startLine, def.endLine);
      for (const [name, type] of Object.entries(goLocalTypes(body, index.importsByFile.get(def.file) ?? []))) types[name] ??= type;
    }
    const inside = (d: Def) => d.file === def.file && d.startLine >= def.startLine && d.endLine <= def.endLine;

    const changedLines = new Set(symbol.lines);
    const uses: UseFact[] = [];
    const ambiguous: AmbiguousUse[] = [];
    const seenUse = new Set<string>();
    const seenAmbiguous = new Set<string>();
    const ownRefs = (refsInFile.get(def.file) ?? []).filter(
      (r) =>
        (changedLines.has(r.line) ||
          (r.kind === "call" && r.line >= def.startLine && r.line <= def.endLine && changedLines.has(r.line - 1))) &&
        !(r.name === def.name && r.qualifier === null),
    );
    ownRefs.sort((a, b) => Number(changedLines.has(b.line)) - Number(changedLines.has(a.line)) || a.line - b.line);
    for (const ref of ownRefs) {
      // Adjacent calls immediately after an edited guard/stage line are resolved only while slots remain,
      // so they never crowd out calls made on the changed lines themselves.
      if (!changedLines.has(ref.line) && uses.length >= caps.uses) continue;
      // A variable built by a standard-library call (`cmd := exec.Command(...)`): its members are not the repository's.
      if (ref.qualifier && types[ref.qualifier] === EXTERNAL_TYPE) continue;
      if (isConstructorName(ref.name, ref.file)) continue;
      const resolved = resolve(ref, { types, line: ref.line, excludeFields: true, refKind: ref.kind });
      if (!resolved) continue;
      let target: Def | null;
      let provenance: Provenance = "ast";
      if ("def" in resolved) target = resolved.def;
      else if (!changedLines.has(ref.line)) continue;
      else {
        const outcome = await askResolver(ref.name, ref.file, ref.line, ref.column);
        target = null;
        if (outcome.kind === "def") {
          target = outcome.def;
          provenance = "lsp";
        } else if (outcome.kind === "external") continue;
        else if (!seenAmbiguous.has(ref.name)) {
          seenAmbiguous.add(ref.name);
          ambiguous.push({
            name: ref.name,
            candidates: resolved.ambiguous.map((d) => ({ file: d.file, line: d.startLine })).sort(byPlace),
          });
        }
      }
      if (!target || target.kind === "field" || inside(target) || keyOf(target) === keyOf(def)) continue;
      // Adjacent calls immediately after an edited guard/stage line are only followed when they hit an interface method
      // (e.g. `m.chat.StartChat` right after `versionMoveStage`), so routine adjacent helpers don't crowd the hop2 budget.
      if (!changedLines.has(ref.line) && target.kind !== "interface_method") continue;
      // Follow interface methods to their concrete production implementation(s) so callers see real behavior/state writes.
      const resolvedTargets: { def: Def; provenance: Provenance }[] =
        target.kind === "interface_method" ? [] : [{ def: target, provenance }];
      if (target.kind === "interface_method") {
        const impls = await concreteImplementations(target, ref);
        resolvedTargets.push(...(impls.length > 0 ? impls : [{ def: target, provenance }]));
      }
      const implementing = target.kind === "interface_method" && resolvedTargets.some((r) => r.def.kind !== "interface_method");
      const label = `${target.container ?? "interface"}.${target.name}`;
      for (const item of resolvedTargets) {
        if (inside(item.def) || keyOf(item.def) === keyOf(def)) continue;
        const key = keyOf(item.def);
        if (seenUse.has(key)) continue;
        seenUse.add(key);
        if (wholesaleKeys.has(key)) {
          const whole = { ...useOf(item.def, 0, item.provenance), body: [], bodyCut: false, inDiff: true };
          uses.push(implementing && item.def.kind !== "interface_method" ? { ...whole, implementationOf: label } : whole);
          continue;
        }
        const use = useOf(item.def, caps.bodyLines, item.provenance, true);
        uses.push(implementing && item.def.kind !== "interface_method" ? { ...use, implementationOf: label } : use);
      }
    }
    // The types the changed lines name (`plus`): after the calls, in the places they leave.
    const typeOnly = new Set<UseFact>();
    for (const ref of (typeRefsInFile.get(def.file) ?? []).filter((r) => changedLines.has(r.line))) {
      if (uses.length >= caps.uses) break;
      const target = resolveTypeName(index, ref.name, ref.qualifier, ref.file);
      if (!target || inside(target) || keyOf(target) === keyOf(def) || seenUse.has(keyOf(target))) continue;
      seenUse.add(keyOf(target));
      const use = wholesaleKeys.has(keyOf(target))
        ? { ...useOf(target, 0, "ast"), body: [], bodyCut: false, inDiff: true }
        : useOf(target, caps.bodyLines, "ast", true);
      uses.push(use);
      typeOnly.add(use);
    }
    uses.sort((a, b) => byPlace({ file: a.file, line: a.startLine }, { file: b.file, line: b.startLine }));
    const usesOmitted = Math.max(0, uses.length - caps.uses);
    uses.length -= usesOmitted;

    const logic = tier === 0;
    // Run stateWriters before wrapper secondHops so high-value cross-file state derivations (e.g. `StaleBinary`)
    // are never starved when LSP resolves extra wrapper callees.
    const hop2: Hop2Fact[] = [];
    const stateWriters = logic ? stateWritersFor(def, symbol.lines, hop2, types) : [];
    if (logic) hop2.push(...secondHops(def, uses, typeOnly));
    const siblingCallers = logic ? siblingCallersFor(def, symbol.lines) : [];

    return {
      ...shared,
      receiver: receiverFor(def),
      uses,
      usesOmitted,
      ambiguous,
      ...callersFor(def),
      hop2,
      stateWriters,
      siblingCallers,
    };
  }

  function useOf(target: Def, bodyLines: number, provenance: Provenance, compress = false): UseFact {
    const all = (linesOf(target.file) ?? []).slice(target.startLine - 1, target.endLine);
    const base = { name: target.name, kind: target.kind, ...span(target), signature: signatureOf(target), provenance };
    if (compress && all.length > bodyLines) {
      const skeleton = skeletonOf(all.map(clip), SKELETON_LINES, isPython(target.file) ? PYTHON_SKELETON_TIERS : SKELETON_TIERS);
      if (skeleton) return { ...base, body: skeleton, bodyCut: true, skeleton: true };
    }
    return { ...base, body: all.slice(0, bodyLines).map(clip), bodyCut: all.length > bodyLines };
  }

  /** The repository definition a call names, by the syntax index alone (no language server), or null. */
  function calleeOf(ref: Ref): Def | null {
    if (isConstructorName(ref.name, ref.file)) return null;
    const resolved = resolve(ref, { line: ref.line });
    if (!resolved || !("def" in resolved)) return null;
    const d = resolved.def;
    return d.kind === "field" || d.kind === "interface_method" ? null : d;
  }

  /** Takes a second-hop place for `target` when one is left and it is not already shown anywhere near. */
  function takeHop2(target: Def, via: string, skip: Set<string>, out: Hop2Fact[]): boolean {
    const key = keyOf(target);
    if (hop2Left <= 0 || skip.has(key) || changedKeys.has(key) || seenHop2.has(key)) return false;
    seenHop2.add(key);
    hop2Left--;
    out.push({ ...useOf(target, caps.hop2BodyLines, "ast"), via });
    return true;
  }

  /** What each short used definition (a wrapper or delegator) calls in the repository, one hop further. */
  function secondHops(def: Def, uses: UseFact[], typeOnly: ReadonlySet<UseFact>): Hop2Fact[] {
    const out: Hop2Fact[] = [];
    const skip = new Set([keyOf(def), ...uses.map((u) => `${u.file}\0${u.kind}\0${u.name}\0${u.startLine}`)]);
    for (const use of uses) {
      if (hop2Left <= 0) break;
      // A type that is only named is not a wrapper: nothing is called through it.
      if (typeOnly.has(use) || use.inDiff || use.endLine - use.startLine + 1 > WRAPPER_LINES) continue;
      const calls = (refsInFile.get(use.file) ?? []).filter((r) => r.kind === "call" && r.line >= use.startLine && r.line <= use.endLine);
      for (const ref of calls.sort((a, b) => a.line - b.line || a.column - b.column)) {
        const target = calleeOf(ref);
        if (target && !(target.file === use.file && target.startLine === use.startLine)) takeHop2(target, use.name, skip, out);
      }
    }
    return out;
  }

  function importedGoDirs(module: string): Set<string> {
    let dirs = goDirsOf.get(module);
    if (!dirs) goDirsOf.set(module, (dirs = goDirsFor(index, module)));
    return dirs;
  }

  function goPackageFiles(dir: string): string[] {
    const files: string[] = [];
    for (const [f, p] of index.packageByFile) if (p === dir) files.push(f);
    for (const [f, imports] of index.importsByFile) {
      if (f.endsWith(".go") && imports.some((i) => importedGoDirs(i.module).has(dir))) files.push(f);
    }
    return files;
  }

  function writerFilesFor(decls: Def[], refs: Ref[]): Set<string> {
    const files = new Set<string>();
    for (const d of decls) {
      files.add(d.file);
      if (d.container) for (const r of index.refsByName.get(d.container) ?? []) if (sameFamily(r.file, d.file)) files.add(r.file);
      if (isPython(d.file)) {
        for (const r of refs) if (pythonImports(r.file).has(d.file)) files.add(r.file);
        continue;
      }
      const dir = index.packageByFile.get(d.file);
      if (d.file.endsWith(".go")) {
        if (dir !== undefined) for (const f of goPackageFiles(dir)) files.add(f);
        continue;
      }
      const importsDecl = (r: Ref) =>
        (index.importsByFile.get(r.file) ?? []).some((i) => resolveModuleFiles(index, r.file, i.module).includes(d.file));
      for (const r of refs) if (importsDecl(r)) files.add(r.file);
    }
    return files;
  }

  function mayPromoteFields(type: string, file: string): boolean {
    const header = (t: Def) => {
      const text = linesOf(t.file) ?? [];
      const end = text.findIndex((row, i) => i >= t.startLine - 1 && row.includes("{"));
      return text.slice(t.startLine - 1, end < 0 ? t.startLine : Math.min(end + 1, t.startLine + 4)).join(" ");
    };
    return (index.defsByName.get(type) ?? []).some(
      (t) =>
        sameFamily(t.file, file) &&
        RECEIVER_KINDS.has(t.kind) &&
        (t.kind === "type" ||
          (t.bases?.length ?? 0) > 0 ||
          /\bextends\b/.test(header(t)) ||
          (index.defsByFile.get(t.file) ?? []).some(
            (f) => f.kind === "field" && f.container === type && typeNameOf(f.typeText) === f.name,
          )),
    );
  }

  function qualifierType(qualifier: string, def: Def, types: Readonly<Record<string, string>>): string | null {
    if (/^[A-Za-z_$][\w$]*$/.test(qualifier)) {
      if (Object.hasOwn(types, qualifier)) return types[qualifier] === EXTERNAL_TYPE ? null : types[qualifier]!;
      if (qualifier === "this") return def.container;
    }
    const dirOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const named = (index.defsByName.get(qualifier.split(".").pop()!) ?? []).filter(
      (d) => (d.kind === "field" || d.kind === "var") && d.typeText && sameFamily(d.file, def.file),
    );
    const here = named.filter((d) => d.file === def.file);
    const pool = here.length > 0 ? here : named.filter((d) => dirOf(d.file) === dirOf(def.file));
    const resolved = new Set(pool.map((d) => typeNameOf(d.typeText)).filter((t): t is string => t !== null));
    return resolved.size === 1 ? [...resolved][0]! : null;
  }

  /**
   * Who sets a field the changed lines test in a condition (`if rec.StaleBinary == nil`): the field must be one the
   * repository declares and not a common name. Writers are assignments (`x.Field = `) and keys of composite
   * or object literals (`Field: `) in production files outside the symbol, nearest package first, two per field. What
   * the writer assigns from, when it is a call to a repository function, is taken as a second hop.
   */
  function stateWritersFor(def: Def, lines: number[], hop2: Hop2Fact[], types: Readonly<Record<string, string>>): StateWriterFact[] {
    const out: StateWriterFact[] = [];
    const own = new Set(lines);
    const guarded = new Map<string, { field: string; qualifier: string }>();
    const guardedVars = new Set<string>();
    for (const ref of refsInFile.get(def.file) ?? []) {
      if (!own.has(ref.line)) continue;
      if (!GUARD_LINE.test(lineText(ref.file, ref.line))) continue;
      if (ref.kind === "selector" && ref.qualifier) {
        guarded.set(`${ref.name}\0${ref.qualifier}`, { field: ref.name, qualifier: ref.qualifier });
      }
    }
    // Also detect module/package-level mutable variables (`let x = ...` / Go package `var x`) tested on guarded lines.
    const fileVarDefs = (index.defsByFile.get(def.file) ?? []).filter(
      (d) => d.kind === "var" && d.container === null && (d.endLine < def.startLine || d.startLine > def.endLine),
    );
    for (const lineNo of lines) {
      const text = lineText(def.file, lineNo);
      if (!GUARD_LINE.test(text)) continue;
      for (const v of fileVarDefs) {
        if (new RegExp(`\\b${escapeRe(v.name)}\\b`).test(text)) guardedVars.add(v.name);
      }
    }
    const pairs = [...guarded.values()].sort((a, b) => cmp(a.field, b.field) || cmp(a.qualifier, b.qualifier));
    const dirOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const samePkg = (f: string) => dirOf(f) === dirOf(def.file);
    const skip = new Set([keyOf(def), ...hop2.map((h) => `${h.file}\0${h.kind}\0${h.name}\0${h.startLine}`)]);
    const seenByField = new Map<string, Set<string>>();
    let imported: { dirs: Set<string>; files: Set<string> } | null = null;
    const importedBy = () => {
      if (imported) return imported;
      const imports = index.importsByFile.get(def.file) ?? [];
      imported = {
        dirs: new Set(imports.flatMap((i) => [...importedGoDirs(i.module)])),
        files: isPython(def.file)
          ? pythonImports(def.file)
          : new Set(imports.flatMap((i) => resolveModuleFiles(index, def.file, i.module))),
      };
      return imported;
    };
    const candidates: { field: string; found: { file: string; line: number; enclosing: Def }[] }[] = [];
    for (const { field, qualifier } of pairs) {
      const simple = /^[A-Za-z_$][\w$]*$/.test(qualifier);
      if (simple && types[qualifier] === EXTERNAL_TYPE) continue;
      const container = qualifierType(qualifier, def, types);
      const fieldDecls = (index.defsByName.get(field) ?? []).filter((d) => d.kind === "field" && sameFamily(d.file, def.file));
      const typed = container ? fieldDecls.filter((d) => d.container === container) : [];
      if (container && typed.length === 0 && !mayPromoteFields(container, def.file)) continue;
      const decls =
        typed.length > 0
          ? typed
          : fieldDecls.filter(
              (d) => d.file === def.file || samePkg(d.file) || importedBy().dirs.has(dirOf(d.file)) || importedBy().files.has(d.file),
            );
      const containers = new Set(decls.map((d) => d.container));
      if (decls.length === 0 || (typed.length === 0 && containers.size > 1)) continue;
      const refs = (index.refsByName.get(field) ?? []).filter((r) => sameFamily(r.file, def.file));
      if (refs.length >= WRITER_REF_CEILING) continue;
      // Scope frequency cap to actual production write sites below, not total reads+tests (which dropped core domain fields like StaleBinary).
      const only = containers.size === 1 ? [...containers][0]! : null;
      // Python writes a field as an attribute: `field=` alone is a keyword argument.
      const write = isPython(def.file)
        ? new RegExp(`\\.${escapeRe(field)}\\s*(?:=(?!=)|[-+*/|&^]=)`)
        : new RegExp(`(?:\\.|^|[\\s{,(])${escapeRe(field)}\\s*(?::(?!=)|=(?!=))`);
      const literalKey = new RegExp(`(^|[\\s{,(])${escapeRe(field)}\\s*:(?!=)`);
      const files = writerFilesFor(decls, refs);
      const found: { file: string; line: number; enclosing: Def }[] = [];
      const refFiles = new Set(refs.map((r) => r.file));
      const typeFiles = new Set(
        only ? (index.refsByName.get(only) ?? []).filter((r) => sameFamily(r.file, def.file)).map((r) => r.file) : [],
      );
      const rank = (f: string) => (refFiles.has(f) ? 0 : samePkg(f) ? 1 : typeFiles.has(f) ? 2 : 3);
      for (const file of [...files]
        .filter((f) => !isTestFile(f))
        .sort((a, b) => rank(a) - rank(b) || cmp(a, b))
        .slice(0, WRITER_FILES)) {
        const text = linesOf(file) ?? [];
        for (let i = 0; i < text.length; i++) {
          if (!write.test(text[i]!) || /^\s*(?:\/\/|\*|\/\*|#)/.test(text[i]!)) continue;
          const line = i + 1;
          // A Python field is declared by its first assignment, which is a writer like any other.
          if (!isPython(file) && decls.some((d) => d.file === file && d.startLine === line)) continue;
          if (file === def.file && line >= def.startLine && line <= def.endLine) continue;
          const key = only && file.endsWith(".go") ? literalKey.exec(text[i]!) : null;
          if (key && wrongStructLiteral(text, i, key.index + key[1]!.length, only!)) continue;
          const enclosing = index.enclosingDef(file, line);
          // Only runtime functions/methods are state writers; package-level var tables and type declarations are not.
          if (!enclosing || (enclosing.kind !== "function" && enclosing.kind !== "method")) continue;
          found.push({ file, line, enclosing });
        }
      }
      if (found.length === 0 || found.length > MAX_STATE_WRITE_SITES) continue;
      found.sort((a, b) => Number(samePkg(b.file)) - Number(samePkg(a.file)) || byPlace(a, b));
      candidates.push({ field, found });
    }
    // Prefer cross-file writers outside the diff (e.g. `StaleBinary` in `session_store.go`) over wholesale-added
    // in-diff constructors (`NewSessionVersionMove`), then fewest production write sites, then name.
    const externalScore = (found: { file: string; enclosing: Def }[]) =>
      found.some((w) => w.file !== def.file && !wholesaleKeys.has(keyOf(w.enclosing))) ? 0 : 1;
    candidates.sort((a, b) => externalScore(a.found) - externalScore(b.found) || a.found.length - b.found.length || cmp(a.field, b.field));
    for (const { field, found } of candidates) {
      if (hop2Left <= 0) break;
      const seen = seenByField.get(field) ?? new Set<string>();
      seenByField.set(field, seen);
      for (const w of found) {
        if (out.filter((o) => o.field === field).length >= 2 || hop2Left <= 0) break;
        const key = keyOf(w.enclosing);
        if (seen.has(key)) continue;
        seen.add(key);
        hop2Left--;
        const e = w.enclosing;
        const short = e.endLine - e.startLine + 1 <= caps.hop2BodyLines;
        const half = Math.floor((caps.hop2BodyLines - 5) / 2);
        const from = short ? e.startLine : Math.max(e.startLine, w.line - half);
        const to = short ? e.endLine : Math.min(e.endLine, w.line + half);
        const text = linesOf(w.file) ?? [];
        out.push({
          field,
          enclosingName: e.name,
          writeLine: w.line,
          file: w.file,
          startLine: from,
          endLine: to,
          body: text.slice(from - 1, to).map(clip),
          bodyCut: !short,
          provenance: "ast",
        });
        // `StaleBinary: staleBinaryFromRow(row)`: the function the value comes from is the derivation to read.
        for (const ref of (refsInFile.get(w.file) ?? []).filter((r) => r.kind === "call" && r.line === w.line)) {
          const target = calleeOf(ref);
          if (target && keyOf(target) !== key) takeHop2(target, `${e.name} (sets ${field})`, skip, hop2);
        }
      }
    }
    // Check module/package-scoped mutable variables (`let x` / `var x`) mutated inside other functions/methods in the same file.
    const selfText = linesOf(def.file) ?? [];
    for (const varName of [...guardedVars].sort()) {
      if (hop2Left <= 0) break;
      const varDecls = fileVarDefs.filter((v) => v.name === varName);
      const assignRe = new RegExp(`(?:^|[^.\\w$])${escapeRe(varName)}\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)`);
      const seen = seenByField.get(varName) ?? new Set<string>();
      seenByField.set(varName, seen);
      for (let i = 0; i < selfText.length; i++) {
        if (out.filter((o) => o.field === varName).length >= 2 || hop2Left <= 0) break;
        const row = selfText[i]!;
        if (!assignRe.test(row) || /^\s*(?:\/\/|\*|\/\*|const\b|let\b|var\b|export\s+(?:const|let|var)\b)/.test(row)) continue;
        const line = i + 1;
        if (line >= def.startLine && line <= def.endLine) continue;
        if (varDecls.some((v) => line >= v.startLine && line <= v.endLine)) continue;
        const enclosing = index.enclosingDef(def.file, line);
        if (!enclosing || (enclosing.kind !== "function" && enclosing.kind !== "method")) continue;
        // In Python an assignment inside a function makes a local unless the function says `global`.
        if (isPython(def.file)) {
          const global = new RegExp(`^\\s*global\\s[^#]*\\b${escapeRe(varName)}\\b`);
          if (!selfText.slice(enclosing.startLine - 1, enclosing.endLine).some((l) => global.test(l))) continue;
        }
        const key = keyOf(enclosing);
        if (seen.has(key)) continue;
        seen.add(key);
        hop2Left--;
        const short = enclosing.endLine - enclosing.startLine + 1 <= caps.hop2BodyLines;
        const half = Math.floor((caps.hop2BodyLines - 5) / 2);
        const from = short ? enclosing.startLine : Math.max(enclosing.startLine, line - half);
        const to = short ? enclosing.endLine : Math.min(enclosing.endLine, line + half);
        out.push({
          field: varName,
          enclosingName: enclosing.name,
          writeLine: line,
          file: def.file,
          startLine: from,
          endLine: to,
          body: selfText.slice(from - 1, to).map(clip),
          bodyCut: !short,
          provenance: "ast",
          moduleVar: true,
        });
      }
    }
    return out;
  }

  /**
   * Other production call sites of each repository-defined settling call (delete, close, release, forget...) made on
   * or near the changed lines of a modified symbol, same file first, then same package, with the lines just before each
   * call and a deterministic guard-asymmetry flag.
   */
  function siblingCallersFor(def: Def, lines: number[]): SiblingCallerFact[] {
    const own = new Set(lines);
    const nearChanged = (lineNo: number) =>
      own.has(lineNo) || lines.some((changed) => Math.abs(changed - lineNo) <= SIBLING_PROXIMITY_LINES);
    const calleeLines = new Map<string, number[]>();
    // Python: the definition each settling call resolves to; only a call of that same one is its sibling.
    const calleeKeys = new Map<string, string>();
    for (const ref of refsInFile.get(def.file) ?? []) {
      if (ref.kind !== "call" || !SETTLE_CALLEE.test(ref.name)) continue;
      if (ref.line < def.startLine || ref.line > def.endLine) continue;
      if (!nearChanged(ref.line)) continue;
      // Drop tautological self-wrappers (`DeleteX` delegating to `store.DeleteX`).
      if (ref.name === def.name) continue;
      if (isPython(def.file)) {
        const target = calleeOf(ref);
        if (!target) continue;
        calleeKeys.set(ref.name, keyOf(target));
      }
      const list = calleeLines.get(ref.name) ?? [];
      list.push(ref.line);
      calleeLines.set(ref.name, list);
    }
    const selfText = linesOf(def.file) ?? [];
    const predToken = isPython(def.file)
      ? /\b(?:has|is|can|should|check|verify|validate|allow|require)_\w+/g
      : /\b(?:Has|Is|Can|Should|Check|Verify|Validate|Allow|Require)[A-Z]\w*|\b(?:has|is|can|should|check|verify|validate)[A-Z]\w*/g;
    const guardsIn = (contextRows: readonly string[]) => {
      const before = contextRows.slice(0, -1);
      const hasGuard = before.some((l) => GUARD_LINE.test(l));
      const preds = new Set<string>();
      for (const l of before) for (const m of l.matchAll(predToken)) preds.add(m[0]!);
      return { hasGuard, preds };
    };
    const dirOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const pkg = dirOf(def.file);
    const out: SiblingCallerFact[] = [];
    for (const callee of [...calleeLines.keys()].sort()) {
      // Only compare siblings of repository-defined functions/methods; skip stdlib/external calls like `slices.DeleteFunc` or `timer.Reset`.
      const repoDefs = (index.defsByName.get(callee) ?? []).filter(
        (d) =>
          sameFamily(d.file, def.file) &&
          !isTestFile(d.file) &&
          (d.kind === "function" || d.kind === "method" || d.kind === "interface_method"),
      );
      if (repoDefs.length === 0) continue;
      const all = (index.refsByName.get(callee) ?? []).filter((r) => sameFamily(r.file, def.file));
      if (all.length >= caps.commonRefs) continue;
      const defPkgs = new Set(repoDefs.map((d) => dirOf(d.file)));
      const samePkgOnly = defPkgs.size > 1;
      // When the symbol calls `callee` more than once near the diff, evaluate the least-guarded site so an unguarded
      // call (e.g. an unconditional cleanup after retry) is not masked by an earlier guarded call in the same function.
      // Check immediate guards (up to 3 lines before the call) for own-site ranking so an earlier unrelated `if`
      // block (like a logged warning before `release()`) does not disguise an unguarded settling call.
      const ownCandidates = calleeLines.get(callee)!.map((line) => {
        const from = Math.max(def.startLine, line - SIBLING_CONTEXT_LINES);
        const rows = selfText.slice(from - 1, line);
        const guards = guardsIn(rows);
        const immediateGuard = rows.slice(-4, -1).some((l) => GUARD_LINE.test(l));
        return { line, guards, immediateGuard, changed: own.has(line) };
      });
      ownCandidates.sort(
        (a, b) =>
          Number(a.immediateGuard) - Number(b.immediateGuard) ||
          Number(a.guards.hasGuard) - Number(b.guards.hasGuard) ||
          a.guards.preds.size - b.guards.preds.size ||
          Number(b.changed) - Number(a.changed) ||
          b.line - a.line,
      );
      const ownSite = ownCandidates[0]!;
      const ownGuards = ownSite.guards;
      const near = (r: Ref) => (r.file === def.file ? 0 : dirOf(r.file) === pkg ? 1 : 2);
      const others = all
        .filter(
          (r) =>
            r.kind === "call" &&
            !isTestFile(r.file) &&
            !(r.file === def.file && r.line >= def.startLine && r.line <= def.endLine) &&
            r.enclosing?.name !== callee &&
            (!isPython(def.file) || (calleeOf(r) !== null && keyOf(calleeOf(r)!) === calleeKeys.get(callee))) &&
            (!samePkgOnly || near(r) <= 1),
        )
        .map((r) => {
          const from = Math.max(r.enclosing?.startLine ?? 1, r.line - SIBLING_CONTEXT_LINES);
          const text = linesOf(r.file) ?? [];
          const contextLines = text.slice(from - 1, r.line).map(clip);
          const sibGuards = guardsIn(contextLines);
          const missingGuards = [...sibGuards.preds].filter((p) => !ownGuards.preds.has(p));
          const guardAsymmetry = (sibGuards.hasGuard && !ownGuards.hasGuard) || missingGuards.length > 0;
          return { r, contextLines, guardAsymmetry, missingGuards };
        })
        .sort((a, b) => Number(b.guardAsymmetry) - Number(a.guardAsymmetry) || near(a.r) - near(b.r) || byPlace(a.r, b.r))
        .slice(0, caps.siblingCallers);
      for (const { r, contextLines, guardAsymmetry, missingGuards } of others) {
        out.push({
          callee,
          file: r.file,
          line: r.line,
          enclosingName: r.enclosing?.name ?? null,
          contextLines,
          ownLine: ownSite.line,
          ...(guardAsymmetry ? { guardAsymmetry: true } : {}),
          ...(missingGuards.length > 0 ? { missingGuards } : {}),
        });
      }
    }
    return out;
  }

  function receiverFor(def: Def): ReceiverFact | null {
    const name = def.container;
    if (!name) return null;
    const candidates = (index.defsByName.get(name) ?? []).filter((d) => RECEIVER_KINDS.has(d.kind) && sameFamily(d.file, def.file));
    const samePackage = (d: Def) => (index.packageByFile.get(d.file) ?? "") === (index.packageByFile.get(def.file) ?? "");
    const recv = candidates.find((d) => d.file === def.file) ?? candidates.find(samePackage) ?? candidates[0];
    if (!recv) return null;
    const allFields = (index.defsByFile.get(recv.file) ?? [])
      .filter((d) => d.kind === "field" && d.container === name)
      .sort((a, b) => a.startLine - b.startLine);
    const methods = (methodsByContainer.get(name) ?? []).filter((d) => (recv.file.endsWith(".go") ? samePackage(d) : d.file === recv.file));
    const fields: FieldFact[] = allFields.slice(0, caps.fields).map((f) => {
      const lock = f.typeText && LOCK_TYPES.has(f.typeText.trim()) ? lockInfo(f, methods, def, allFields) : null;
      return { name: f.name, typeText: f.typeText, line: f.startLine, lock };
    });
    return {
      name,
      kind: recv.kind,
      ...span(recv),
      fields,
      fieldsOmitted: allFields.length - fields.length,
      provenance: "ast",
    };
  }

  function lockInfo(field: Def, methods: Def[], changed: Def, allFields: Def[]): LockInfo {
    const embedded = field.typeText?.replace(/^\*/, "").split(".").pop() === field.name;
    const call = new RegExp(embedded ? "\\.(?:R?Lock|TryLock)\\(" : `\\.${escapeRe(field.name)}\\.(?:R?Lock|TryLock)\\(`);
    const firstLock = (m: Def): number | null => {
      const text = linesOf(m.file) ?? [];
      for (let line = m.startLine; line <= m.endLine; line++) if (call.test(text[line - 1] ?? "")) return line;
      return null;
    };
    const heldBy: LockInfo["heldBy"] = [];
    let changedHolds: LockInfo["changedHolds"] = null;
    for (const m of methods) {
      const line = firstLock(m);
      if (line === null) continue;
      if (keyOf(m) === keyOf(changed)) changedHolds = { line };
      else heldBy.push({ method: m.name, line });
    }
    heldBy.sort((a, b) => (a.method < b.method ? -1 : a.method > b.method ? 1 : a.line - b.line));
    const mentions = (m: Def, name: string) =>
      new RegExp(`\\.${escapeRe(name)}\\b`).test((linesOf(m.file) ?? []).slice(m.startLine - 1, m.endLine).join("\n"));
    const bodyOf = (m: Def) => (linesOf(m.file) ?? []).slice(m.startLine - 1, m.endLine).join("\n");
    const mutates = (m: Def, name: string) => {
      const esc = escapeRe(name);
      return new RegExp(
        `\\.${esc}(?:\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)|\\[[^\\]]+\\]\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)|\\.(?:set|delete|clear|push|pop|splice|add|Set|Delete|Store|Add|Put|Remove|Append)\\()|\\bdelete\\([^\\n]*\\.${esc}\\b`,
      ).test(bodyOf(m));
    };
    const guardedUse = (name: string) => {
      if (!mentions(changed, name)) return false;
      const others = methods.filter((m) => keyOf(m) !== keyOf(changed) && mentions(m, name));
      const holders = others.filter((m) => firstLock(m) !== null);
      const unheld = others.length - holders.length;
      return (
        holders.length > 0 && unheld <= Math.floor(others.length * UNHELD_SHARE) && [...holders, changed].some((m) => mutates(m, name))
      );
    };
    const changedUses = [
      ...new Set(
        allFields
          .filter((f) => f.name !== field.name && !(f.typeText && LOCK_TYPES.has(f.typeText.trim())))
          .map((f) => f.name)
          .filter(guardedUse),
      ),
    ];
    return { heldBy, changedHolds, changedUses, provenance: "ast" };
  }

  /** The names other Python files import `name` under (`from m import name as other`), re-exports followed once more. */
  function pythonAliases(name: string): string[] {
    const names = new Set([name]);
    const bindings = [...index.importsByFile].flatMap(([file, imports]) => (isPython(file) ? imports.flatMap((i) => i.bindings) : []));
    for (let pass = 0; pass < 2; pass++) {
      for (const b of bindings) if (names.has(b.imported)) names.add(b.local);
    }
    return [...names];
  }

  function callersFor(def: Def): { callers: SymbolFact["callers"]; tests: TestFact[] } {
    const none = { total: 0, shown: [], commonName: null };
    if (isConstructorName(def.name, def.file)) return { callers: { ...none, unmatched: "constructor" }, tests: [] };
    const python = isPython(def.file);
    const found: { ref: Ref; test: boolean; type?: boolean }[] = [];
    const outside = (ref: Ref) => !(ref.file === def.file && ref.line >= def.startLine && ref.line <= def.endLine);
    let unknownReceivers = 0;

    const targets = [def];
    // `Foo(...)` runs `Foo.__init__`.
    if (python && def.name === "__init__") {
      const cls = (index.defsByFile.get(def.file) ?? []).find(
        (d) => d.kind === "class" && d.name === def.container && d.startLine <= def.startLine && d.endLine >= def.endLine,
      );
      if (cls) targets.push(cls);
    }
    for (const target of targets) {
      for (const name of python ? pythonAliases(target.name) : [target.name]) {
        const all = (index.refsByName.get(name) ?? []).filter((r) => sameFamily(r.file, def.file));
        // Python callers are only ever resolved, never matched by name, so a common name costs nothing there.
        if (!python && all.length >= caps.commonRefs) {
          return { callers: { total: 0, shown: [], commonName: all.length }, tests: [] };
        }
        for (const ref of all) {
          // The class stands for its `__init__` only where it is called: an annotation constructs nothing.
          if (!outside(ref) || (target !== def && ref.kind !== "call")) continue;
          const resolved = resolve(ref, { line: ref.line });
          if (!resolved) continue;
          const hit =
            "def" in resolved ? keyOf(resolved.def) === keyOf(target) : resolved.ambiguous.some((d) => keyOf(d) === keyOf(target));
          // A Python receiver nothing types is counted, never listed.
          if (hit && python && !("def" in resolved)) unknownReceivers++;
          else if (hit) found.push({ ref, test: isTestFile(ref.file) });
        }
      }
    }
    // A class, interface or type alias is mostly used by naming it (`plus`): one row per line.
    if (plus && !python && (def.kind === "class" || def.kind === "interface" || def.kind === "type")) {
      const lines = new Set(found.map(({ ref }) => `${ref.file}\0${ref.line}`));
      for (const ref of index.typeRefsByName.get(def.name) ?? []) {
        const at = `${ref.file}\0${ref.line}`;
        if (!outside(ref) || lines.has(at)) continue;
        const target = resolveTypeName(index, ref.name, ref.qualifier, ref.file);
        if (!target || keyOf(target) !== keyOf(def)) continue;
        lines.add(at);
        found.push({ ref, test: isTestFile(ref.file), type: true });
      }
    }
    // Production before tests, and calls before places that only name the type.
    const order = (a: (typeof found)[number], b: (typeof found)[number]) =>
      Number(a.test) - Number(b.test) || Number(a.type ?? false) - Number(b.type ?? false) || byPlace(a.ref, b.ref);
    found.sort(order);
    const shown: CallerFact[] = found.slice(0, caps.callers).map(({ ref, test }) => ({
      file: ref.file,
      line: ref.line,
      snippet: clip(lineText(ref.file, ref.line).trim()),
      test,
      provenance: "ast",
    }));
    const tests = new Map<string, TestFact>();
    for (const { ref, test } of found) {
      if (!test) continue;
      const name = ref.enclosing?.name ?? ref.file.split("/").pop()!;
      const key = `${ref.file}\0${name}`;
      if (!tests.has(key)) tests.set(key, { name, file: ref.file, line: ref.enclosing?.startLine ?? ref.line, provenance: "ast" });
    }
    const implicit = python && found.length === 0 && /^__\w+__$/.test(def.name);
    return {
      callers: {
        total: found.length,
        shown,
        commonName: null,
        ...(implicit ? { unmatched: "implicit" as const } : {}),
        ...(unknownReceivers > 0 ? { unknownReceivers } : {}),
      },
      tests: [...tests.values()].sort(byPlace).slice(0, caps.tests),
    };
  }
}
