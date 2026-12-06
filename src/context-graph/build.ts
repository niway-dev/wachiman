/**
 * Steps 3 to 5 of the context graph (ADR 0074): for each changed symbol, what it uses (with the used
 * definitions' bodies), its receiver and which methods hold each lock field, who calls it, and which tests name it.
 * Every fact carries its provenance: `ast` from the syntax index, `lsp` when a language server answered for an
 * ambiguous name. Pure apart from `readFile` and the optional `resolver`; the result is plain JSON.
 */
import { isTestFile } from "../evidence.ts";
import type { Def, Ref, SyntaxIndex } from "../syntax/index.ts";
import { changedSymbols, keyOf, removedSymbols, type ChangedSymbol, type DiffInput } from "./changed.ts";
import { resolveName, type Resolver } from "./resolve.ts";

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
};

export const DEFAULT_GRAPH_CAPS: GraphCaps = {
  symbols: 12,
  uses: 8,
  bodyLines: 40,
  lineChars: 160,
  callers: 6,
  tests: 5,
  commonRefs: 50,
  fields: 24,
  resolverCalls: 20,
};

export type Span = { file: string; startLine: number; endLine: number };

export type LockInfo = {
  /** Methods of the receiver that call `Lock` or `RLock` on the field, with the line of the first call. */
  heldBy: { method: string; line: number }[];
  /** Set when the changed symbol is a method of the receiver and locks the field. */
  changedHolds: { line: number } | null;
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
};

export type ContextGraph = {
  head: string | null;
  pr: string | null;
  symbols: SymbolFact[];
  /** Changed symbols past the cap. */
  symbolsOmitted: number;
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
};

const LOCK_TYPES = new Set(["sync.Mutex", "sync.RWMutex", "*sync.Mutex", "*sync.RWMutex", "Mutex", "RWMutex", "*Mutex", "*RWMutex"]);
const RECEIVER_KINDS = new Set(["class", "struct", "interface", "type"]);

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byPlace = (a: { file: string; line: number }, b: { file: string; line: number }) =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line;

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
  const askResolver = async (name: string, file: string, line: number, col: number): Promise<AskOutcome> => {
    if (!input.resolver || resolverCalls >= caps.resolverCalls) return { kind: "unresolved" };
    resolverCalls++;
    try {
      const res = await input.resolver.definition(file, line, col);
      if (!res) return { kind: "unresolved" };
      // Proved to be defined outside the repository: not one of the candidates, so not ambiguous either.
      if (res.kind === "external") return { kind: "external" };
      const { loc } = res;
      const here = (index.defsByFile.get(loc.file) ?? []).filter(
        (d) => d.kind !== "field" && loc.line >= d.startLine && loc.line <= d.endLine,
      );
      const named = here.filter((d) => d.name === name);
      const pool = named.length > 0 ? named : here;
      const def = pool.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
      return def ? { kind: "def", def } : { kind: "unresolved" };
    } catch {
      return { kind: "unresolved" };
    }
  };

  const changed = changedSymbols(index, input.diff);
  const kept = changed.slice(0, caps.symbols);
  const symbols: SymbolFact[] = [];
  for (const symbol of kept) symbols.push(await factsFor(symbol));
  if (resolverCalls >= caps.resolverCalls) notes.push(`language server questions capped at ${caps.resolverCalls}`);

  const removedAll = removedSymbols(input.diff);
  if (removedAll.length > caps.symbols) notes.push(`${removedAll.length - caps.symbols} more removed symbols not shown`);
  const removed = removedAll.slice(0, caps.symbols).map((r) => ({ ...r, removed: true as const }));

  return { head: input.head ?? null, pr: input.pr ?? null, symbols, symbolsOmitted: changed.length - kept.length, removed, notes };

  async function factsFor(symbol: ChangedSymbol): Promise<SymbolFact> {
    const { def } = symbol;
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
    const seenAmbiguous = new Set<string>();
    const ownRefs = (refsInFile.get(def.file) ?? []).filter(
      (r) => changedLines.has(r.line) && !(r.name === def.name && r.qualifier === null),
    );
    ownRefs.sort((a, b) => a.line - b.line);
    for (const ref of ownRefs) {
      // A variable built by a standard-library call (`cmd := exec.Command(...)`): its members are not the repository's.
      if (ref.qualifier && types[ref.qualifier] === EXTERNAL_TYPE) continue;
      const resolved = resolveName(index, ref.name, ref.qualifier, ref.file, { types, line: ref.line });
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
      const text = linesOf(target.file) ?? [];
      const all = text.slice(target.startLine - 1, target.endLine);
      uses.push({
        name: target.name,
        kind: target.kind,
        ...span(target),
        signature: signatureOf(target),
        body: all.slice(0, caps.bodyLines).map(clip),
        bodyCut: all.length > caps.bodyLines,
        provenance,
      });
    }
    uses.sort((a, b) => byPlace({ file: a.file, line: a.startLine }, { file: b.file, line: b.startLine }));
    const usesOmitted = Math.max(0, uses.length - caps.uses);
    uses.length -= usesOmitted;

    return {
      name: def.name,
      kind: def.kind,
      container: def.container,
      ...span(def),
      signature: signatureOf(def),
      changedLines: symbol.lines,
      wholesale: symbol.wholesale,
      provenance: "ast",
      receiver: receiverFor(def),
      uses,
      usesOmitted,
      ambiguous,
      ...callersFor(def),
    };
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
      const lock = f.typeText && LOCK_TYPES.has(f.typeText.trim()) ? lockInfo(f, methods, def) : null;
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

  function lockInfo(field: Def, methods: Def[], changed: Def): LockInfo {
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
    return { heldBy, changedHolds, provenance: "ast" };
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
