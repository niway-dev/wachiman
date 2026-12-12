/**
 * Steps 3 to 5 of the context graph (docs/features/context-graph.md): for each changed symbol, what it uses (with the used
 * definitions' bodies), its receiver and which methods hold each lock field, who calls it, and which tests name it.
 * Every fact carries its provenance: `ast` from the syntax index, `lsp` when a language server answered for an
 * ambiguous name. Pure apart from `readFile` and the optional `resolver`; the result is plain JSON.
 */
import { isTestFile } from "../evidence.ts";
import type { Def, Ref, SyntaxIndex } from "../syntax/index.ts";
import { changedSymbols, keyOf, rankChangedSymbols, removedSymbols, symbolTier, type ChangedSymbol, type DiffInput } from "./changed.ts";
import { goDirsFor, resolveModuleFiles, resolveName, type Resolver, typeNameOf } from "./resolve.ts";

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
  /** A guarded field with more production write sites than this is not expanded: the frontier says so instead. */
  writeSites: number;
  /** Language-server questions for the implementations of interface methods, apart from the `resolverCalls` budget. */
  implementationCalls: number;
  /** Non-mock production implementations shown for an interface method. */
  implementations: number;
  /** Structural anomalies kept for the whole graph. */
  anomalies: number;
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
  writeSites: 20,
  implementationCalls: 8,
  implementations: 2,
  anomalies: 24,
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
  /** `body` is a compressed call and mutation skeleton of a definition longer than the body cap, not its first lines. */
  skeleton?: true;
  /** The interface method this definition implements: set on the implementations an interface method call was pierced to. */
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
};

/** Another call site of a settling call the changed lines make, with the lines before it, to compare their guards. */
export type SiblingCallerFact = {
  callee: string;
  file: string;
  line: number;
  enclosingName: string | null;
  /** Up to six lines before the call (its guards) and the call line. */
  contextLines: string[];
  /**
   * The next three fields are always set by `buildContextGraph`; they are optional in the type only so the fixtures of
   * the squad gate, which this layer does not touch, still type-check.
   */
  /** The line of the changed function's own call to `callee`, the one `contextLines` is compared with. */
  changedLine?: number;
  /** This site is guarded by a predicate that is absent before the changed call (`missingGuards`, at least one). */
  guardAsymmetry?: boolean;
  /** The predicates before this site that the six lines before the changed call do not hold, sorted. */
  missingGuards?: string[];
};

export type FrontierKind =
  | "write_sites_capped"
  | "interface_impls_capped"
  | "body_truncated"
  | "resolver_capped"
  | "hop2_capped"
  | "sibling_callers_capped"
  | "frontier_capped";

/** A place the expansion stopped, so the reviewer knows to read on: never left out silently. */
export type FrontierHint = { kind: FrontierKind; target: string; file: string | null; line: number | null; detail: string };

export type StructuralAnomalyKind = "guard_asymmetry" | "unheld_lock" | "toctou_yield";

/** A contradiction the graph computed by itself, with the places that disagree. */
export type StructuralAnomaly = {
  kind: StructuralAnomalyKind;
  /** The changed symbol the anomaly is about. */
  symbol: string;
  file: string;
  line: number;
  detail: string;
  /** The other places (siblings, writers, lock holders) that disagree with the changed code. */
  related: { file: string; line: number }[];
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
  };
  tests: TestFact[];
  hop2: Hop2Fact[];
  stateWriters: StateWriterFact[];
  siblingCallers: SiblingCallerFact[];
  /** Where the expansion of this symbol stopped. */
  frontier: FrontierHint[];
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
  /** Contradictions computed from the symbols' facts, sorted by place. Always set by `buildContextGraph`; optional in the type like the sibling guard fields. */
  anomalies?: StructuralAnomaly[];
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
};

const LOCK_TYPES = new Set(["sync.Mutex", "sync.RWMutex", "*sync.Mutex", "*sync.RWMutex", "Mutex", "RWMutex", "*Mutex", "*RWMutex"]);
const RECEIVER_KINDS = new Set(["class", "struct", "interface", "type"]);

/** Callees whose name says they release, delete, close or finish a resource or a record for good. */
const SETTLE_CALLEE = /^(?:delete|remove|clear|complete|finish|close|drop|reset|release|mark|resolve|purge|evict|destroy|cancel|forget)/i;
/** A line that tests something: an `if`, a boolean operator, or a comparison with nil or null. */
const GUARD_LINE = /\bif\b|&&|\|\||==\s*nil|!=\s*nil|===\s*null|!==\s*null/;
/** A used definition this short or shorter is a wrapper: what it calls is shown as a second hop. */
const WRAPPER_LINES = 12;
/** Lines kept before a sibling call. */
const SIBLING_CONTEXT_LINES = 6;
const UNHELD_SHARE = 0.2;
/** Words that say nothing about what a changed line has to do with a call: they are never what links the two. */
const COMMON_WORDS = new Set([
  "nil",
  "err",
  "ctx",
  "true",
  "false",
  "null",
  "undefined",
  "return",
  "func",
  "var",
  "let",
  "const",
  "string",
  "int",
  "bool",
  "else",
  "for",
  "range",
]);
const tokensOf = (text: string): Set<string> =>
  new Set(
    [...text.replace(/\/\/.*$/, "").matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]).filter((t) => t.length >= 2 && !COMMON_WORDS.has(t)),
  );
/** A predicate that holds on almost every path and says nothing about the state: error and found checks, constants. */
const NOISE_PREDICATE = /^!?(?:ok|err|true|false|nil|null)$|^err\s*[!=]=\s*nil$|^\d+$/;

/** Sorted by place, then kind and text, without duplicates. */
function anomaliesOf(list: StructuralAnomaly[]): StructuralAnomaly[] {
  const seen = new Set<string>();
  return list
    .filter((a) => {
      const key = JSON.stringify(a);
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.kind, b.kind) || cmp(a.symbol, b.symbol) || cmp(a.detail, b.detail));
}

/** `(a` and `b)` are halves of `(a && b)`: a parenthesis with no partner in the atom is dropped. */
function unwrapped(atom: string): string {
  let text = atom.trim();
  const count = (c: string) => text.split(c).length - 1;
  while (text.startsWith("(") && count("(") > count(")")) text = text.slice(1).trim();
  while (text.endsWith(")") && count(")") > count("(")) text = text.slice(0, -1).trim();
  return text;
}

/**
 * The atoms of the conditions the lines hold (`if a && b {` is two), as written, and their comparison key: the text
 * without the variable a member is read from (`rec.Status` and `record.Status` are the same test) or its spacing.
 */
export function guardPredicates(rows: readonly string[]): { text: string; key: string }[] {
  const out = new Map<string, string>();
  for (const row of rows) {
    let cond = row.replace(/\/\/.*$/, "").trim();
    if (cond === "" || !GUARD_LINE.test(cond)) continue;
    cond = cond.replace(/^\}?\s*(?:else\s+)?/, "");
    if (/^if\b/.test(cond)) cond = cond.replace(/^if\b\s*/, "");
    if (cond.includes(";")) cond = cond.slice(cond.lastIndexOf(";") + 1);
    cond = cond
      .replace(/\s*\{\s*$/, "")
      .replace(/^(?:&&|\|\|)\s*/, "")
      .replace(/\s*(?:&&|\|\|)$/, "")
      .trim();
    if (cond.startsWith("(") && cond.endsWith(")")) cond = cond.slice(1, -1).trim();
    for (const atom of cond.split(/\s*(?:&&|\|\|)\s*/)) {
      const text = unwrapped(atom);
      const key = text.replace(/\b[A-Za-z_$][\w$]*\./g, "").replace(/\s+/g, " ");
      if (text === "" || NOISE_PREDICATE.test(key) || out.has(key)) continue;
      out.set(key, text);
    }
  }
  return [...out].map(([key, text]) => ({ text, key }));
}

/** A write to a member (`.name = `, `.name[i] += `, `.name++`, `.name.set(`) or a `delete(.. .name ..)` of it. */
function mutationPattern(name: string): RegExp {
  const esc = escapeRe(name);
  return new RegExp(
    `\\.${esc}(?:\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)|\\[[^\\]]+\\]\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)|\\.(?:set|delete|clear|push|pop|splice|add|Set|Delete|Store|Add|Put|Remove|Append)\\()|\\bdelete\\([^\\n]*\\.${esc}\\b`,
  );
}
/** A call that changes or settles what it is given. */
const MUTATE_CALLEE =
  /^(?:set|save|put|update|write|store|add|insert|push|persist|commit|apply|upsert|delete|remove|clear|complete|finish|close|drop|reset|release|mark|resolve|purge|evict|destroy|cancel|forget)(?:$|[A-Z_\d])/;
/** `MUTATE_CALLEE` on a name whose first letter is lowered (Go exports `SetX`), so `address` and `setup` do not count. */
export const mutates = (name: string) => MUTATE_CALLEE.test(name.charAt(0).toLowerCase() + name.slice(1));
/** A line that lets other code run between the lines around it: an `await`, an unlock, a channel receive, a sleep. */
const YIELD_LINE = /\bawait\b|\.(?:R?Unlock)\(|<-|\btime\.Sleep\(|\bsetTimeout\(/;

/** Lines of the compressed skeleton shown for a callee longer than the body cap. */
const SKELETON_LINES = 25;
/** Lines whose shape the skeleton keeps, most important first: what locks, spawns, writes or stores, then what fails, then any call. */
const SKELETON_TIERS: RegExp[] = [
  /\.(?:R?Lock|R?Unlock|TryLock)\(|(?:^|[\s;{(])go\s+\S|\bawait\b|\basync\b|\bsetTimeout\(|\bPromise\.|\.then\(|<-|\b\w+(?:\.\w+|\[[^\]]+\])+\s*(?:[+\-*/%&|^]?=(?![=>])|\+\+|--)|\b(?:db|tx|store|repo|repository|conn|cache|queries|sql)\w*\.\w+\(|\.(?:Exec|Query|QueryRow|Begin|Commit|Rollback|Save|Put|Upsert|Insert|Update|Delete|Remove|Set|Store|Write)\w*\(/,
  /\bif\s+err\s*(?:!=|:=)|\breturn\b[^\n]*\berr\b|\bthrow\b|\bpanic\(|\bfmt\.Errorf\(|\berrors\.(?:New|Wrap)|\bcatch\b|\.catch\(/,
  /(?<![\w$])(?!(?:if|for|switch|while|func|return|select|catch)\b)[A-Za-z_$][\w$]*\(/,
];
/** A type or file of a test double: its implementation says nothing about production behavior. */
const MOCK_FILE = /(?:^|[/_.-])(?:mocks?|fakes?|stubs?|testing|testdata)(?:[/_.-]|$)/i;
const MOCK_TYPE = /^(?:[Mm]ock|[Ff]ake|[Ss]tub)(?=[A-Z_]|$)|(?:Mock|Fake|Stub|Spy)$/;

/**
 * A compressed call and mutation skeleton of a definition: its first line, the lines that lock, spawn, write state, store,
 * fail or call, in source order, and its closing line, with a `// … N lines` marker where lines were left out. At most
 * `SKELETON_LINES` lines. Null when no line besides the signature and the closing one has such a shape: the caller cuts instead.
 */
export function skeletonOf(lines: readonly string[], cap = SKELETON_LINES): string[] | null {
  if (lines.length <= cap) return null;
  const last = lines.length - 1;
  const closes = /^\s*[})\]]+[;,]?\s*$/.test(lines[last]!);
  const ranked: { index: number; tier: number }[] = [];
  for (let i = 1; i < (closes ? last : lines.length); i++) {
    const text = lines[i]!;
    if (/^\s*(?:\/\/|\/\*|\*|#)/.test(text)) continue;
    const tier = SKELETON_TIERS.findIndex((re) => re.test(text));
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
    return out;
  };
  for (let take = Math.min(ranked.length, cap); take > 0; take--) {
    const out = render(take);
    if (out.length <= cap) return out;
  }
  return null;
}

/** Files searched for the writers of one field. */
const WRITER_FILES = 200;
/** A field with this many references or more is too widely used to search for its writers at all (build time). */
const WRITER_REF_CEILING = 1000;
/** A constructor or an initializer sets a field before anything else runs: it is not a concurrent writer. */
const INITIALIZER = /^(?:constructor|init|__init__|New[A-Z_]\w*|new)$/;

/** Hints kept per symbol: a long wrapper chain must not grow the graph without bound. */
const FRONTIER_HINTS = 16;

/**
 * Sorted by place, then kind and target, without duplicates: the JSON must not depend on the order the walk found them.
 * Past `FRONTIER_HINTS` the rest is counted in one `frontier_capped` hint.
 */
export function frontierOf(hints: FrontierHint[]): FrontierHint[] {
  const seen = new Set<string>();
  const unique = hints.filter((h) => {
    const key = `${h.kind}\0${h.target}\0${h.file}\0${h.line}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  const sorted = unique.sort(
    (a, b) => cmp(a.file ?? "", b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) || cmp(a.kind, b.kind) || cmp(a.target, b.target),
  );
  if (sorted.length <= FRONTIER_HINTS) return sorted;
  const kept = sorted.slice(0, FRONTIER_HINTS);
  kept.push({
    kind: "frontier_capped",
    target: "frontier",
    file: null,
    line: null,
    detail: `${sorted.length - FRONTIER_HINTS} more hints not shown`,
  });
  return kept;
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byPlace = (a: { file: string; line: number }, b: { file: string; line: number }) =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPlace2 = (a: Def, b: Def) => byPlace({ file: a.file, line: a.startLine }, { file: b.file, line: b.startLine });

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
  const signatureOf = (d: Def) => clip(lineText(d.file, d.startLine).trim());

  const refsInFile = new Map<string, Ref[]>();
  for (const refs of index.refsByName.values()) {
    for (const ref of refs) {
      const list = refsInFile.get(ref.file);
      if (list) list.push(ref);
      else refsInFile.set(ref.file, [ref]);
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

  let resolverCalls = 0;
  let implementationCalls = 0;
  const askResolver = async (name: string, file: string, line: number, col: number): Promise<AskOutcome> => {
    if (!input.resolver) return { kind: "unresolved" };
    if (resolverCalls >= caps.resolverCalls) {
      frontierNow.push({
        kind: "resolver_capped",
        target: name,
        file,
        line,
        detail: `${name} is ambiguous and was not sent to the language server: its ${caps.resolverCalls} questions were used`,
      });
      return { kind: "unresolved" };
    }
    resolverCalls++;
    try {
      const res = await input.resolver.definition(file, line, col);
      if (!res) return { kind: "unresolved" };
      // Proved to be defined outside the repository: not one of the candidates, so not ambiguous either.
      if (res.kind === "external") return { kind: "external" };
      const def = defAt(res.loc, name);
      return def ? { kind: "def", def } : { kind: "unresolved" };
    } catch {
      return { kind: "unresolved" };
    }
  };

  /** The smallest definition of the file that holds `loc`, preferring one named `name`. */
  function defAt(loc: { file: string; line: number }, name: string): Def | null {
    const here = (index.defsByFile.get(loc.file) ?? []).filter(
      (d) => d.kind !== "field" && loc.line >= d.startLine && loc.line <= d.endLine,
    );
    const named = here.filter((d) => d.name === name);
    const pool = named.length > 0 ? named : here;
    return pool.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0] ?? null;
  }

  const changed = rankChangedSymbols(changedSymbols(index, input.diff));
  const kept = changed.slice(0, caps.symbols);
  const changedKeys = new Set(changed.map((s) => keyOf(s.def)));
  const wholesaleKeys = new Set(changed.filter((s) => s.wholesale).map((s) => keyOf(s.def)));
  let hop2Left = caps.hop2;
  const seenHop2 = new Set<string>();
  /** Where the expansion of the symbol being built stopped. Symbols are built one at a time. */
  let frontierNow: FrontierHint[] = [];
  const symbols: SymbolFact[] = [];
  const anomalyList: StructuralAnomaly[] = [];
  for (const symbol of kept) symbols.push(await factsFor(symbol));
  if (resolverCalls >= caps.resolverCalls) notes.push(`language server questions capped at ${caps.resolverCalls}`);

  const removedAll = removedSymbols(input.diff);
  if (removedAll.length > caps.symbols) notes.push(`${removedAll.length - caps.symbols} more removed symbols not shown`);
  const removed = removedAll.slice(0, caps.symbols).map((r) => ({ ...r, removed: true as const }));

  const anomalies = anomaliesOf(anomalyList);
  if (anomalies.length > caps.anomalies) notes.push(`${anomalies.length - caps.anomalies} more structural anomalies not shown`);

  return {
    head: input.head ?? null,
    pr: input.pr ?? null,
    symbols,
    symbolsOmitted: changed.length - kept.length,
    omittedFiles: [...new Set(changed.slice(caps.symbols).map((s) => s.def.file))].sort(),
    removed,
    anomalies: anomalies.slice(0, caps.anomalies),
    notes,
  };

  async function factsFor(symbol: ChangedSymbol): Promise<SymbolFact> {
    const { def } = symbol;
    frontierNow = [];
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
        frontier: [],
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
    if (def.file.endsWith(".go")) {
      const body = (linesOf(def.file) ?? []).slice(def.startLine, def.endLine);
      for (const [name, type] of Object.entries(goLocalTypes(body, index.importsByFile.get(def.file) ?? []))) types[name] ??= type;
    }
    const inside = (d: Def) => d.file === def.file && d.startLine >= def.startLine && d.endLine <= def.endLine;

    const changedLines = new Set(symbol.lines);
    const uses: UseFact[] = [];
    const ambiguous: AmbiguousUse[] = [];
    const seenUse = new Set<string>();
    const interfaceRef = new Map<string, Ref>();
    const seenAmbiguous = new Set<string>();
    const ownRefs = (refsInFile.get(def.file) ?? []).filter(
      (r) => changedLines.has(r.line) && !(r.name === def.name && r.qualifier === null),
    );
    ownRefs.sort((a, b) => a.line - b.line);
    for (const ref of ownRefs) {
      // A variable built by a standard-library call (`cmd := exec.Command(...)`): its members are not the repository's.
      if (ref.qualifier && types[ref.qualifier] === EXTERNAL_TYPE) continue;
      const resolved = resolveName(index, ref.name, ref.qualifier, ref.file, {
        types,
        line: ref.line,
        excludeFields: true,
        refKind: ref.kind,
      });
      if (!resolved) continue;
      let target: Def | null;
      let provenance: Provenance = "ast";
      if ("def" in resolved) target = resolved.def;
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
      const key = keyOf(target);
      if (seenUse.has(key)) continue;
      seenUse.add(key);
      if (wholesaleKeys.has(key)) {
        uses.push({ ...useOf(target, 0, provenance), body: [], bodyCut: false, inDiff: true });
        continue;
      }
      uses.push(useOf(target, caps.bodyLines, provenance, true));
      if (target.kind === "interface_method") interfaceRef.set(key, ref);
    }
    uses.sort((a, b) => byPlace({ file: a.file, line: a.startLine }, { file: b.file, line: b.startLine }));
    const usesOmitted = Math.max(0, uses.length - caps.uses);
    uses.length -= usesOmitted;
    // A call through an interface lands on a signature: the concrete code behind it follows the signature.
    const pierced: UseFact[] = [];
    for (const use of uses) {
      pierced.push(use);
      const ref = use.kind === "interface_method" ? interfaceRef.get(`${use.file}\0${use.kind}\0${use.name}\0${use.startLine}`) : undefined;
      if (!ref) continue;
      for (const impl of await implementationsOf(def, use, ref)) {
        const key = `${impl.file}\0${impl.kind}\0${impl.name}\0${impl.startLine}`;
        if (!seenUse.has(key)) {
          seenUse.add(key);
          pierced.push(impl);
        }
      }
    }
    uses.splice(0, uses.length, ...pierced);

    const logic = tier === 0;
    const hop2 = logic ? secondHops(def, uses) : [];
    const stateWriters = logic ? stateWritersFor(def, symbol.lines, hop2, types) : [];
    const siblingCallers = logic ? siblingCallersFor(def, symbol.lines) : [];
    const receiver = receiverFor(def);
    if (logic)
      anomalyList.push(
        ...guardAnomalies(def, siblingCallers),
        ...lockAnomalies(def, receiver, symbol.lines),
        ...yieldAnomalies(def, symbol.lines),
      );

    return {
      ...shared,
      receiver,
      uses,
      usesOmitted,
      ambiguous,
      ...callersFor(def),
      hop2,
      stateWriters,
      siblingCallers,
      frontier: frontierOf([...frontierNow, ...cutBodies(uses, hop2)]),
    };
  }

  /** The frontier hint of every definition shown with less than its whole body. */
  function cutBodies(uses: readonly UseFact[], hop2: readonly Hop2Fact[]): FrontierHint[] {
    return [...uses, ...hop2]
      .filter((u) => u.bodyCut)
      .map((u) => ({
        kind: "body_truncated" as const,
        target: u.name,
        file: u.file,
        line: u.startLine,
        detail: `${u.name} is shown ${u.skeleton ? "as a skeleton" : "cut"} (${u.body.length} of ${u.endLine - u.startLine + 1} lines): read ${u.file}:${u.startLine}-${u.endLine}`,
      }));
  }

  function useOf(target: Def, bodyLines: number, provenance: Provenance, compress = false): UseFact {
    const all = (linesOf(target.file) ?? []).slice(target.startLine - 1, target.endLine);
    const base = { name: target.name, kind: target.kind, ...span(target), signature: signatureOf(target), provenance };
    if (compress && all.length > bodyLines) {
      const skeleton = skeletonOf(all.map(clip));
      if (skeleton) return { ...base, body: skeleton, bodyCut: true, skeleton: true };
    }
    return { ...base, body: all.slice(0, bodyLines).map(clip), bodyCut: all.length > bodyLines };
  }

  function isMockImplementation(d: Def): boolean {
    return isTestFile(d.file) || MOCK_FILE.test(d.file) || MOCK_TYPE.test(d.container ?? "");
  }

  /** The concrete methods of the production types that hold every method of the interface `iface` is a method of, by the index alone. */
  function structuralImplementations(iface: Def): Def[] {
    const interfaceName = iface.container;
    if (!interfaceName) return [];
    const dirOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const required = (index.defsByFile.get(iface.file) ?? [])
      .filter((d) => d.kind === "interface_method" && d.container === interfaceName)
      .map((d) => d.name);
    // One method names too many types (`Close`, `Run`): the index guesses only from an interface of two methods or more.
    if (required.length < 2) return [];
    return (index.defsByName.get(iface.name) ?? []).filter((m) => {
      if (m.kind !== "method" || !m.container || m.container === interfaceName) return false;
      const have = new Set((methodsByContainer.get(m.container) ?? []).filter((x) => dirOf(x.file) === dirOf(m.file)).map((x) => x.name));
      return required.every((name) => have.has(name));
    });
  }

  /**
   * Up to `caps.implementations` production implementations of the interface method `use` stands for, called at `ref`:
   * the language server's answer first, then, when it is absent, capped or empty, the types of the index that hold every
   * method of an interface of two methods or more. Test doubles are left out. What is left over is named in the frontier.
   */
  async function implementationsOf(def: Def, use: UseFact, ref: Ref): Promise<UseFact[]> {
    const inside = (d: Def) => d.file === def.file && d.startLine >= def.startLine && d.endLine <= def.endLine;
    const iface = (index.defsByFile.get(use.file) ?? []).find(
      (d) => d.kind === "interface_method" && d.startLine === use.startLine && d.name === use.name,
    );
    const label = `${iface?.container ?? "interface"}.${use.name}`;
    let provenance: Provenance = "lsp";
    let defs: Def[] = [];
    if (input.resolver?.implementation) {
      if (implementationCalls >= caps.implementationCalls) {
        frontierNow.push({
          kind: "resolver_capped",
          target: label,
          file: ref.file,
          line: ref.line,
          detail: `${label} was not sent to the language server for its implementations: its ${caps.implementationCalls} questions were used`,
        });
      } else {
        implementationCalls++;
        const places = await input.resolver.implementation(ref.file, ref.line, ref.column).catch(() => null);
        defs = (places ?? []).map((loc) => defAt(loc, use.name)).filter((d): d is Def => d !== null && d.kind === "method");
      }
    }
    const production = (list: Def[]) => {
      const seen = new Set<string>();
      return list
        .filter(
          (d) =>
            !isMockImplementation(d) && !(d.file === use.file && d.startLine === use.startLine) && !inside(d) && keyOf(d) !== keyOf(def),
        )
        .filter((d) => (seen.has(keyOf(d)) ? false : (seen.add(keyOf(d)), true)))
        .sort(byPlace2);
    };
    let found = production(defs);
    if (found.length === 0) {
      provenance = "ast";
      found = iface ? production(structuralImplementations(iface)) : [];
    }
    if (found.length > caps.implementations) {
      frontierNow.push({
        kind: "interface_impls_capped",
        target: label,
        file: ref.file,
        line: ref.line,
        detail: `${label} has ${found.length} production implementations; ${caps.implementations} are shown`,
      });
    }
    return found
      .slice(0, caps.implementations)
      .map((d) =>
        wholesaleKeys.has(keyOf(d))
          ? { ...useOf(d, 0, provenance), body: [], bodyCut: false, inDiff: true, implementationOf: label }
          : { ...useOf(d, caps.bodyLines, provenance, true), implementationOf: label },
      );
  }

  /** The repository definition a call names, by the syntax index alone (no language server), or null. */
  function calleeOf(ref: Ref): Def | null {
    const resolved = resolveName(index, ref.name, ref.qualifier, ref.file, { line: ref.line });
    if (!resolved || !("def" in resolved)) return null;
    const d = resolved.def;
    return d.kind === "field" || d.kind === "interface_method" ? null : d;
  }

  /** Takes a second-hop place for `target` when one is left and it is not already shown anywhere near. */
  function takeHop2(target: Def, via: string, skip: Set<string>, out: Hop2Fact[]): boolean {
    const key = keyOf(target);
    if (skip.has(key) || changedKeys.has(key) || seenHop2.has(key)) return false;
    if (hop2Left <= 0) {
      frontierNow.push({
        kind: "hop2_capped",
        target: target.name,
        file: target.file,
        line: target.startLine,
        detail: `${target.name} (via ${via}) is not expanded: the ${caps.hop2} second-hop places were used`,
      });
      return false;
    }
    seenHop2.add(key);
    hop2Left--;
    out.push({ ...useOf(target, caps.hop2BodyLines, "ast"), via });
    return true;
  }

  /** What each short used definition (a wrapper or delegator) calls in the repository, one hop further. */
  function secondHops(def: Def, uses: UseFact[]): Hop2Fact[] {
    const out: Hop2Fact[] = [];
    const skip = new Set([keyOf(def), ...uses.map((u) => `${u.file}\0${u.kind}\0${u.name}\0${u.startLine}`)]);
    for (const use of uses) {
      if (use.inDiff || use.endLine - use.startLine + 1 > WRAPPER_LINES) continue;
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
      if (d.container) for (const r of index.refsByName.get(d.container) ?? []) files.add(r.file);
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

  function mayPromoteFields(type: string): boolean {
    const header = (t: Def) => {
      const text = linesOf(t.file) ?? [];
      const end = text.findIndex((row, i) => i >= t.startLine - 1 && row.includes("{"));
      return text.slice(t.startLine - 1, end < 0 ? t.startLine : Math.min(end + 1, t.startLine + 4)).join(" ");
    };
    return (index.defsByName.get(type) ?? []).some(
      (t) =>
        RECEIVER_KINDS.has(t.kind) &&
        (t.kind === "type" ||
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
      (d) => (d.kind === "field" || d.kind === "var") && d.typeText,
    );
    const here = named.filter((d) => d.file === def.file);
    const pool = here.length > 0 ? here : named.filter((d) => dirOf(d.file) === dirOf(def.file));
    const resolved = new Set(pool.map((d) => typeNameOf(d.typeText)).filter((t): t is string => t !== null));
    return resolved.size === 1 ? [...resolved][0]! : null;
  }

  /**
   * Who sets a field the changed lines test in a condition (`if rec.StaleBinary == nil`): the field must be one the
   * repository declares. Writers are assignments (`x.Field = `) and keys of composite or object literals (`Field: `)
   * in production files outside the symbol, nearest package first, two per field. What the writer assigns from, when
   * it is a call to a repository function, is taken as a second hop.
   *
   * A field is not dropped for being widely read: how many places read it says nothing about who sets it. What stops
   * the expansion is the number of production write sites (`caps.writeSites`), and the frontier says so.
   * Module-level mutable state (a TypeScript `let`, a Go package `var`) tested in the same guards is searched the same way.
   */
  function stateWritersFor(def: Def, lines: number[], hop2: Hop2Fact[], types: Readonly<Record<string, string>>): StateWriterFact[] {
    const out: StateWriterFact[] = [];
    const own = new Set(lines);
    const guarded = new Map<string, { field: string; qualifier: string; line: number }>();
    for (const ref of refsInFile.get(def.file) ?? []) {
      if (ref.kind !== "selector" || !ref.qualifier || !own.has(ref.line)) continue;
      if (!GUARD_LINE.test(lineText(ref.file, ref.line))) continue;
      const key = `${ref.name}\0${ref.qualifier}`;
      const first = guarded.get(key);
      if (!first || ref.line < first.line) guarded.set(key, { field: ref.name, qualifier: ref.qualifier, line: ref.line });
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
        files: new Set(imports.flatMap((i) => resolveModuleFiles(index, def.file, i.module))),
      };
      return imported;
    };
    const capped = (field: string, line: number, detail: string) =>
      frontierNow.push({ kind: "write_sites_capped", target: field, file: def.file, line, detail });
    const notSearched = (field: string, line: number) =>
      frontierNow.push({
        kind: "hop2_capped",
        target: field,
        file: def.file,
        line,
        detail: `the writers of ${field} were not searched: the ${caps.hop2} second-hop places were used`,
      });
    /** Writes the lines of `files` hold to `names`, outside the changed symbol and the declarations, nearest first. */
    const sitesIn = (
      files: Iterable<string>,
      isWrite: (text: string) => boolean,
      isDecl: (file: string, line: number) => boolean,
      literalKey: RegExp | null,
      only: string | null,
      rank: (file: string) => number,
    ) => {
      const found: { file: string; line: number; enclosing: Def }[] = [];
      for (const file of [...files]
        .filter((f) => !isTestFile(f))
        .sort((a, b) => rank(a) - rank(b) || cmp(a, b))
        .slice(0, WRITER_FILES)) {
        const text = linesOf(file) ?? [];
        for (let i = 0; i < text.length; i++) {
          if (!isWrite(text[i]!) || /^\s*(?:\/\/|\*|\/\*)/.test(text[i]!)) continue;
          const line = i + 1;
          if (isDecl(file, line)) continue;
          if (file === def.file && line >= def.startLine && line <= def.endLine) continue;
          const key = only && file.endsWith(".go") && literalKey ? literalKey.exec(text[i]!) : null;
          if (key && wrongStructLiteral(text, i, key.index + key[1]!.length, only!)) continue;
          const enclosing = index.enclosingDef(file, line);
          if (!enclosing || enclosing.kind === "struct" || enclosing.kind === "interface" || enclosing.kind === "type") continue;
          if (enclosing.kind === "var" || enclosing.kind === "const") continue;
          found.push({ file, line, enclosing });
        }
      }
      found.sort((a, b) => Number(samePkg(b.file)) - Number(samePkg(a.file)) || byPlace(a, b));
      return found;
    };
    /** Takes the first two writers of a field, each with the call that derives the value it sets. */
    const surface = (field: string, found: { file: string; line: number; enclosing: Def }[]) => {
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
    };
    for (const { field, qualifier, line: guardLine } of pairs) {
      if (hop2Left <= 0) {
        notSearched(field, guardLine);
        continue;
      }
      const simple = /^[A-Za-z_$][\w$]*$/.test(qualifier);
      if (simple && types[qualifier] === EXTERNAL_TYPE) continue;
      const container = qualifierType(qualifier, def, types);
      const fieldDecls = (index.defsByName.get(field) ?? []).filter((d) => d.kind === "field");
      const typed = container ? fieldDecls.filter((d) => d.container === container) : [];
      if (container && typed.length === 0 && !mayPromoteFields(container)) continue;
      const decls =
        typed.length > 0
          ? typed
          : fieldDecls.filter(
              (d) => d.file === def.file || samePkg(d.file) || importedBy().dirs.has(dirOf(d.file)) || importedBy().files.has(d.file),
            );
      const containers = new Set(decls.map((d) => d.container));
      if (decls.length === 0 || (typed.length === 0 && containers.size > 1)) continue;
      const refs = index.refsByName.get(field) ?? [];
      if (refs.length >= WRITER_REF_CEILING) {
        capped(field, guardLine, `${field} has ${refs.length} references, too many to search for its writers`);
        continue;
      }
      const only = containers.size === 1 ? [...containers][0]! : null;
      const write = new RegExp(`(?:\\.|^|[\\s{,(])${escapeRe(field)}\\s*(?::(?!=)|=(?!=))`);
      const literalKey = new RegExp(`(^|[\\s{,(])${escapeRe(field)}\\s*:(?!=)`);
      const named = new Set([...refs, ...(only ? (index.refsByName.get(only) ?? []) : [])].map((r) => r.file));
      const found = sitesIn(
        writerFilesFor(decls, refs),
        (text) => write.test(text),
        (file, line) => decls.some((d) => d.file === file && d.startLine === line),
        literalKey,
        only,
        (f) => (named.has(f) ? 0 : samePkg(f) ? 1 : 2),
      );
      if (found.length > caps.writeSites) {
        capped(field, guardLine, `${field} has ${found.length} production write sites, over the cap of ${caps.writeSites}; none are shown`);
        continue;
      }
      surface(field, found);
    }

    for (const { name, line: guardLine, decl } of moduleStateTested(def, own, types)) {
      if (hop2Left <= 0) {
        notSearched(name, guardLine);
        continue;
      }
      const go = def.file.endsWith(".go");
      const files = go ? [...index.packageByFile].filter(([, p]) => p === dirOf(def.file)).map(([f]) => f) : [def.file];
      const assigns = new RegExp(`(?<![\\w.$])${escapeRe(name)}\\s*(?:\\[[^\\]]*\\]\\s*)?(?:[+\\-*/%&|^]?=(?![=>])|\\+\\+|--)`);
      const declares = new RegExp(`\\b(?:let|const|var)\\s+${escapeRe(name)}\\b`);
      const found = sitesIn(
        files,
        (text) => assigns.test(text) && !declares.test(text),
        (file, line) => file === decl.file && line >= decl.startLine && line <= decl.endLine,
        null,
        null,
        (f) => (f === def.file ? 0 : 1),
      );
      if (found.length > caps.writeSites) {
        capped(name, guardLine, `${name} has ${found.length} production write sites, over the cap of ${caps.writeSites}; none are shown`);
        continue;
      }
      surface(name, found);
    }
    return out;
  }

  /**
   * The module-level mutable variables (a TypeScript `let`, a Go package `var`) the changed guard lines name: declared in
   * the module (the file, or the Go package), not shadowed by a parameter or a local of the changed symbol. Sorted by name.
   */
  function moduleStateTested(def: Def, own: ReadonlySet<number>, types: Readonly<Record<string, string>>) {
    const go = def.file.endsWith(".go");
    const dirOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const body = (linesOf(def.file) ?? []).slice(def.startLine - 1, def.endLine).join("\n");
    const found = new Map<string, { name: string; line: number; decl: Def }>();
    for (const line of [...own].sort((a, b) => a - b)) {
      if (line < def.startLine || line > def.endLine) continue;
      const text = lineText(def.file, line).replace(/\/\/.*$/, "");
      if (!GUARD_LINE.test(text)) continue;
      for (const m of text.matchAll(/(?<![\w.$])([A-Za-z_$][\w$]*)\b/g)) {
        const name = m[1]!;
        if (found.has(name) || Object.hasOwn(types, name)) continue;
        const decl = (index.defsByName.get(name) ?? []).find(
          (d) =>
            d.kind === "var" &&
            d.container === null &&
            (go ? d.file.endsWith(".go") && dirOf(d.file) === dirOf(def.file) : d.file === def.file),
        );
        if (!decl) continue;
        const local = new RegExp(
          `\\b(?:let|const|var)\\s+${escapeRe(name)}\\b|\\b${escapeRe(name)}\\s*:=|[(,]\\s*${escapeRe(name)}\\s*[:\\w*[]`,
        );
        if (local.test(body)) continue;
        found.set(name, { name, line, decl });
      }
    }
    return [...found.values()].sort((a, b) => cmp(a.name, b.name));
  }

  /**
   * Other production call sites of each settling call (delete, close, release...) the changed function makes, same file
   * first, then same package, with the lines just before each call, so the reviewer can compare the guards around them.
   *
   * A call counts when it is on a changed line, or when a changed line at or before it sits among the six lines before it
   * or names something its guards or arguments name: a change to what a settling call depends on is a change to the call,
   * though its own line is untouched. A call a wrapper makes to a method of its own name is not compared (a wrapper
   * settles through itself), and neither are sibling sites inside such a wrapper.
   *
   * Each sibling carries the predicates guarding it that the six lines before the changed call do not hold, which is
   * what `guardAsymmetry` says.
   */
  function siblingCallersFor(def: Def, lines: number[]): SiblingCallerFact[] {
    const changedInside = lines.filter((l) => l >= def.startLine && l <= def.endLine).sort((a, b) => a - b);
    const text = linesOf(def.file) ?? [];
    const sites = new Map<string, Ref>();
    for (const ref of (refsInFile.get(def.file) ?? []).slice().sort((a, b) => a.line - b.line || a.column - b.column)) {
      if (ref.kind !== "call" || ref.line < def.startLine || ref.line > def.endLine) continue;
      if (!SETTLE_CALLEE.test(ref.name) || ref.name === def.name) continue;
      const first = Math.max(def.startLine, ref.line - SIBLING_CONTEXT_LINES);
      const near = new Set<string>();
      for (let l = first; l <= ref.line; l++)
        if (l === ref.line || GUARD_LINE.test(text[l - 1] ?? "")) for (const t of tokensOf(text[l - 1] ?? "")) near.add(t);
      const relevant = changedInside.some(
        (c) => c <= ref.line && (c >= first || [...tokensOf(text[c - 1] ?? "")].some((t) => near.has(t))),
      );
      if (!relevant) continue;
      const known = sites.get(ref.name);
      const touched = (r: Ref) => changedInside.includes(r.line);
      if (!known || (!touched(known) && touched(ref))) sites.set(ref.name, ref);
    }
    const pkgOf = (f: string) => index.packageByFile.get(f) ?? f.slice(0, f.lastIndexOf("/"));
    const out: SiblingCallerFact[] = [];
    for (const callee of [...sites.keys()].sort()) {
      const all = index.refsByName.get(callee) ?? [];
      const site = sites.get(callee)!;
      if (all.length >= caps.commonRefs) {
        frontierNow.push({
          kind: "sibling_callers_capped",
          target: callee,
          file: site.file,
          line: site.line,
          detail: `${callee} has ${all.length} references repo-wide: its other call sites are not compared`,
        });
        continue;
      }
      const changedGuards = new Set(
        guardPredicates(text.slice(Math.max(def.startLine, site.line - SIBLING_CONTEXT_LINES) - 1, site.line - 1)).map((p) => p.key),
      );
      const near = (r: Ref) => (r.file === def.file ? 0 : pkgOf(r.file) === pkgOf(def.file) ? 1 : 2);
      const others = all
        .filter(
          (r) =>
            r.kind === "call" &&
            !isTestFile(r.file) &&
            !(r.file === def.file && r.line >= def.startLine && r.line <= def.endLine) &&
            r.enclosing?.name !== callee,
        )
        .sort((a, b) => near(a) - near(b) || byPlace(a, b));
      if (others.length > caps.siblingCallers) {
        frontierNow.push({
          kind: "sibling_callers_capped",
          target: callee,
          file: site.file,
          line: site.line,
          detail: `${callee} has ${others.length} other production call sites; the nearest ${caps.siblingCallers} are compared`,
        });
      }
      for (const r of others.slice(0, caps.siblingCallers)) {
        const from = Math.max(r.enclosing?.startLine ?? 1, r.line - SIBLING_CONTEXT_LINES);
        const rows = linesOf(r.file) ?? [];
        const missing = guardPredicates(rows.slice(from - 1, r.line - 1))
          .filter((p) => !changedGuards.has(p.key))
          .map((p) => clip(p.text))
          .sort();
        out.push({
          callee,
          file: r.file,
          line: r.line,
          enclosingName: r.enclosing?.name ?? null,
          contextLines: rows.slice(from - 1, r.line).map(clip),
          changedLine: site.line,
          guardAsymmetry: missing.length > 0,
          missingGuards: missing,
        });
      }
    }
    return out;
  }

  /** A settling call the changed function makes that other call sites guard with a predicate it lacks. */
  function guardAnomalies(def: Def, siblings: readonly SiblingCallerFact[]): StructuralAnomaly[] {
    const out: StructuralAnomaly[] = [];
    for (const callee of [...new Set(siblings.map((s) => s.callee))].sort()) {
      const asymmetric = siblings.filter((s) => s.callee === callee && s.guardAsymmetry);
      if (asymmetric.length === 0) continue;
      const line = asymmetric[0]!.changedLine ?? def.startLine;
      const missing = [...new Set(asymmetric.flatMap((s) => s.missingGuards ?? []))].sort();
      out.push({
        kind: "guard_asymmetry",
        symbol: def.name,
        file: def.file,
        line,
        detail: `${callee} is guarded by ${missing.join(", ")} at ${asymmetric.length} other call site${asymmetric.length === 1 ? "" : "s"}, not before the call on line ${line}`,
        related: asymmetric.map((s) => ({ file: s.file, line: s.line })).sort(byPlace),
      });
    }
    return out;
  }

  /** A method that uses a field the lock holders mutate without holding the lock itself. */
  function lockAnomalies(def: Def, receiver: ReceiverFact | null, lines: number[]): StructuralAnomaly[] {
    const out: StructuralAnomaly[] = [];
    for (const field of receiver?.fields ?? []) {
      const lock = field.lock;
      if (!lock || lock.changedHolds || lock.heldBy.length === 0 || lock.changedUses.length === 0) continue;
      const methods = methodsByContainer.get(receiver!.name) ?? [];
      out.push({
        kind: "unheld_lock",
        symbol: def.name,
        file: def.file,
        line: lines[0] ?? def.startLine,
        detail: `${def.name} uses ${lock.changedUses.join(", ")} without holding ${field.name}, which ${lock.heldBy.map((h) => h.method).join(", ")} hold`,
        related: lock.heldBy
          .map((h) => ({ file: methods.find((m) => m.name === h.method)?.file ?? receiver!.file, line: h.line }))
          .sort(byPlace),
      });
    }
    return out;
  }

  /**
   * A value read from shared state, held across a point where other code can run (an `await`, an unlock) and then passed
   * to a call that changes or settles something, while another production function of the module (not a constructor) mutates that state: by
   * the time the call runs the value may be stale. Only a read-to-use window a changed line falls in is reported.
   */
  function yieldAnomalies(def: Def, lines: number[]): StructuralAnomaly[] {
    const text = linesOf(def.file) ?? [];
    const calls = (refsInFile.get(def.file) ?? []).filter((r) => r.kind === "call" && r.line > def.startLine && r.line <= def.endLine);
    const pkg = index.packageByFile.get(def.file);
    const inModule = (f: string) => (def.file.endsWith(".go") ? index.packageByFile.get(f) === pkg : f === def.file);
    const out: StructuralAnomaly[] = [];
    // The first yield at or after each line, found once, so a long function costs one pass and not one per read.
    const yieldFrom: number[] = [];
    for (let y = def.endLine; y > def.startLine; y--) {
      const row = text[y - 1] ?? "";
      yieldFrom[y] = !/^\s*defer\b/.test(row) && YIELD_LINE.test(row) ? y : (yieldFrom[y + 1] ?? 0);
    }
    const lastChange = Math.max(0, ...lines.filter((l) => l <= def.endLine));
    for (let a = def.startLine + 1; a <= Math.min(def.endLine, lastChange) && out.length < 2; a++) {
      const read = /(?:^|[\s;(])(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(?:\s*,\s*[A-Za-z_$][\w$]*)*\s*(?::=|=)(?![=>])\s*(.+)$/.exec(
        text[a - 1] ?? "",
      );
      if (!read || read[1] === "_") continue;
      const value = read[1]!;
      const fields = [...read[2]!.matchAll(/\.([A-Za-z_$][\w$]*)(?![\w$]*\s*\()/g)].map((m) => m[1]!);
      if (fields.length === 0) continue;
      const yieldAt = yieldFrom[a + 1] ?? 0;
      if (!yieldAt) continue;
      const use = calls.find(
        (c) => c.line > yieldAt && mutates(c.name) && new RegExp(`(?<![\\w$.])${escapeRe(value)}(?![\\w$])`).test(text[c.line - 1] ?? ""),
      );
      if (!use || !lines.some((l) => l >= a && l <= use.line)) continue;
      for (const field of [...new Set(fields)].sort()) {
        const writes = mutationPattern(field);
        const writer = (index.refsByName.get(field) ?? [])
          .filter(
            (r) =>
              r.kind === "selector" &&
              inModule(r.file) &&
              !isTestFile(r.file) &&
              !(r.file === def.file && r.line >= def.startLine && r.line <= def.endLine) &&
              writes.test(lineText(r.file, r.line)) &&
              r.enclosing &&
              !INITIALIZER.test(r.enclosing.name),
          )
          .sort(byPlace)[0];
        if (!writer) continue;
        const kind = /\bawait\b/.test(text[yieldAt - 1]!) ? "an await" : /Unlock/.test(text[yieldAt - 1]!) ? "an Unlock" : "a yield";
        out.push({
          kind: "toctou_yield",
          symbol: def.name,
          file: def.file,
          line: use.line,
          detail: `${value} is read from ${field} on line ${a}, ${kind} on line ${yieldAt} follows, then it is passed to ${use.name} on line ${use.line}, while ${writer.enclosing!.name} also mutates ${field}`,
          related: [{ file: writer.file, line: writer.line }],
        });
        break;
      }
    }
    return out;
  }

  function receiverFor(def: Def): ReceiverFact | null {
    const name = def.container;
    if (!name) return null;
    const candidates = (index.defsByName.get(name) ?? []).filter((d) => RECEIVER_KINDS.has(d.kind));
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
    const bodyMutates = (m: Def, name: string) => mutationPattern(name).test(bodyOf(m));
    const guardedUse = (name: string) => {
      if (!mentions(changed, name)) return false;
      const others = methods.filter((m) => keyOf(m) !== keyOf(changed) && mentions(m, name));
      const holders = others.filter((m) => firstLock(m) !== null);
      const unheld = others.length - holders.length;
      return (
        holders.length > 0 && unheld <= Math.floor(others.length * UNHELD_SHARE) && [...holders, changed].some((m) => bodyMutates(m, name))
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

  function callersFor(def: Def): { callers: SymbolFact["callers"]; tests: TestFact[] } {
    const all = index.refsByName.get(def.name) ?? [];
    if (all.length >= caps.commonRefs) return { callers: { total: 0, shown: [], commonName: all.length }, tests: [] };
    const found: { ref: Ref; test: boolean }[] = [];
    for (const ref of all) {
      if (ref.file === def.file && ref.line >= def.startLine && ref.line <= def.endLine) continue;
      const resolved = resolveName(index, ref.name, ref.qualifier, ref.file, { line: ref.line });
      if (!resolved) continue;
      const hit = "def" in resolved ? keyOf(resolved.def) === keyOf(def) : resolved.ambiguous.some((d) => keyOf(d) === keyOf(def));
      if (hit) found.push({ ref, test: isTestFile(ref.file) });
    }
    const order = (a: { ref: Ref; test: boolean }, b: { ref: Ref; test: boolean }) =>
      Number(a.test) - Number(b.test) || byPlace(a.ref, b.ref);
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
    return {
      callers: { total: found.length, shown, commonName: null },
      tests: [...tests.values()].sort(byPlace).slice(0, caps.tests),
    };
  }
}
