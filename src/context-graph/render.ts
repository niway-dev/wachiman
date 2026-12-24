/**
 * Renders the context graph as the compact outline the reviewer reads (docs/features/context-graph.md, the spec's "What the outline
 * looks like"). The text is deterministic: the graph is sorted when built and nothing here depends on time or
 * order of discovery, so the block is byte-stable across the batches of one review.
 *
 * Over budget, the outline gives up what matters least first: the changed test and generated symbols, the production
 * symbols past the first twelve, tests, callers, receiver fields, used bodies cut to five lines, second hops and state writers past the first four symbols, the rest
 * of the used bodies, the remaining second hops and state writers, sibling callers, then the used list, the receiver, removed rows and trailing symbols (they come ranked, the least useful
 * last). The changed lines never go.
 *
 * Nothing is printed twice: a used definition the diff added whole shows its signature and "(in diff)", one already
 * printed under an earlier symbol shows its signature and "(body shown above)", a receiver's fields print once (a later
 * method keeps only the guarded ones), and a sibling call site already shown says so. An ambiguous name lists three
 * candidates and counts the rest.
 */
import { isTestFile } from "../evidence.ts";
import type { ContextGraph, FieldFact, Hop2Fact, StateWriterFact, SymbolFact, UseFact } from "./build.ts";
import { isGeneratedFile } from "./indexable.ts";

export const DEFAULT_BUDGET_BYTES = 24 * 1024;

/**
 * Symbols past this many (they come ranked, the least useful last) are filler: over budget they go first, whole,
 * before any detail of the first ones is given up.
 */
export const FULL_DETAIL_SYMBOLS = 12;

type Shape = {
  nonProdSymbols: boolean;
  tests: boolean;
  callers: boolean;
  /** Symbols, from the first, that keep their second hops and state writers. */
  hop2: number;
  siblingCallers: boolean;
  fields: boolean;
  /** Body lines kept per used definition; 0 keeps the signature line only. */
  bodyLines: number;
  uses: boolean;
  receiver: boolean;
  /** Symbols rendered, from the first. */
  symbols: number;
  /** Removed rows rendered, from the first; they follow the changed symbols and go first when over budget. */
  removed: number;
};

const isNonProd = (file: string) => isTestFile(file) || isGeneratedFile(file);

function shownSymbols(graph: ContextGraph, shape: Shape): SymbolFact[] {
  const kept = graph.symbols.slice(0, shape.symbols);
  const production = shape.nonProdSymbols ? kept : kept.filter((s) => !isNonProd(s.file));
  return production.length > 0 ? production : kept;
}

function nextSymbolLimit(graph: ContextGraph, shape: Shape): number {
  let limit = Math.min(shape.symbols, graph.symbols.length);
  if (!shape.nonProdSymbols) while (limit > 1 && isNonProd(graph.symbols[limit - 1]!.file)) limit--;
  return Math.max(1, limit - 1);
}

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");
const defang = (text: string) => text.replace(/<\/context-graph/gi, "<\\/context-graph");
const attr = (text: string) => text.replace(/["<>\n]/g, " ");
const where = (s: { file: string; startLine: number; endLine: number }) => `${s.file}:${s.startLine}-${s.endLine}`;
const tag = (provenance: string) => (provenance === "ast" ? "" : `  [${provenance}]`);

/** `24`, `142-145, 150`. */
export function rangesOf(lines: number[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    let j = i;
    while (j + 1 < lines.length && lines[j + 1] === lines[j]! + 1) j++;
    out.push(j === i ? `${lines[i]}` : `${lines[i]}-${lines[j]}`);
    i = j + 1;
  }
  return out.join(", ");
}

function lockNote(field: FieldFact, symbol: SymbolFact): string {
  const lock = field.lock!;
  const held = lock.heldBy.map((h) => `${h.method} (L${h.line})`);
  if (lock.changedHolds) held.push(`${symbol.name} (changed, L${lock.changedHolds.line})`);
  const parts = [`held by: ${held.length > 0 ? held.join(", ") : "none"}`];
  if (!lock.changedHolds && symbol.kind === "method") parts.push(`NOT held by: ${symbol.name} (changed)`);
  return `← ${parts.join("; ")}`;
}

/** What this rendering already printed (bodies, receiver fields, sibling call sites), by place. */
type Printed = Set<string>;

/** Candidates listed for one ambiguous name; the rest are counted. */
const AMBIGUOUS_CANDIDATES = 3;

function fieldLines(symbol: SymbolFact, printed: Printed): string[] {
  const key = `fields:${where(symbol.receiver!)}`;
  const repeat = printed.has(key);
  printed.add(key);
  // A receiver's fields print once; a later method of it keeps only the guarded ones, whose lock note is its own.
  const fields = repeat ? symbol.receiver!.fields.filter((f) => f.lock) : symbol.receiver!.fields;
  if (repeat && fields.length === 0) return ["    (fields shown above)"];
  const nameWidth = Math.max(...fields.map((f) => f.name.length));
  const typeWidth = Math.max(...fields.map((f) => (f.typeText ?? "").length));
  const rows = fields.map((f) => {
    const type = f.typeText ?? "";
    return f.lock
      ? `    ${f.name.padEnd(nameWidth)} ${type.padEnd(typeWidth)}  ${lockNote(f, symbol)}`
      : `    ${f.name.padEnd(nameWidth)} ${type}`.trimEnd();
  });
  if (repeat) rows.push("    (other fields shown above)");
  else if (symbol.receiver!.fieldsOmitted > 0) rows.push(`    ... ${symbol.receiver!.fieldsOmitted} more fields`);
  return rows;
}

function useLines(use: UseFact, bodyLines: number, printed: Printed, suffix = ""): string[] {
  const implementing = use.implementationOf ? `  (implements ${use.implementationOf})` : "";
  const head = `    ${use.signature}   ${where(use)}${tag(use.provenance)}${suffix}${implementing}${use.skeleton ? "  (skeleton)" : ""}`;
  if (use.inDiff) return [`${head}  (in diff)`];
  if (bodyLines <= 0 || use.body.length === 0) return [head];
  const key = where(use);
  if (printed.has(key)) return [`${head}  (body shown above)`];
  printed.add(key);
  const out = [head];
  for (const line of use.body.slice(0, bodyLines)) out.push(`      | ${line}`);
  // Skeleton cut markers: docs/features/context-graph.md.
  if (use.body.length > bodyLines || (use.bodyCut && !use.skeleton)) out.push("      | ...");
  return out;
}

function hop2Lines(hop: Hop2Fact, bodyLines: number, printed: Printed): string[] {
  return useLines(hop, bodyLines, printed, `  (via ${hop.via})`);
}

function writerLines(w: StateWriterFact, bodyLines: number): string[] {
  const out = [`    ${w.file}:${w.writeLine}  (in ${w.enclosingName}, ${where(w)})`];
  if (bodyLines <= 0) return out;
  // Around the write line first, so a cut keeps it.
  const at = w.writeLine - w.startLine;
  const start = w.body.length <= bodyLines ? 0 : Math.max(0, Math.min(at - Math.floor(bodyLines / 2), w.body.length - bodyLines));
  if (start > 0) out.push("      | ...");
  for (const line of w.body.slice(start, start + bodyLines)) out.push(`      | ${line}`);
  if (start + bodyLines < w.body.length || w.bodyCut) out.push("      | ...");
  return out;
}

function symbolLines(symbol: SymbolFact, shape: Shape, printed: Printed, position: number): string[] {
  const deep = position < shape.hop2;
  const out = [`changed: ${symbol.signature}   ${where(symbol)}${tag(symbol.provenance)}`];
  out.push(`  changed lines: ${rangesOf(symbol.changedLines)}${symbol.wholesale ? " (added whole)" : ""}`);
  const receiver = symbol.receiver;
  if (receiver && shape.receiver) {
    out.push(`  receiver ${receiver.name}  ${where(receiver)}${tag(receiver.provenance)}`);
    if (shape.fields && receiver.fields.length > 0) out.push(...fieldLines(symbol, printed));
  }
  const hasUses = symbol.uses.length > 0 || symbol.ambiguous.length > 0;
  if (shape.uses && hasUses) {
    out.push("  uses:");
    for (const use of symbol.uses) out.push(...useLines(use, shape.bodyLines, printed));
    if (symbol.usesOmitted > 0) out.push(`    ... ${symbol.usesOmitted} more`);
    for (const a of symbol.ambiguous) {
      const places = a.candidates.map((c) => `${c.file}:${c.line}`);
      const key = `ambiguous:${a.name}:${places.join(",")}`;
      if (printed.has(key)) {
        out.push(`    ${a.name}   ambiguous (candidates shown above)`);
        continue;
      }
      printed.add(key);
      const shown = places.slice(0, AMBIGUOUS_CANDIDATES);
      const more = places.length - shown.length;
      out.push(`    ${a.name}   ambiguous: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
    }
  }
  if (deep && symbol.hop2.length > 0) {
    out.push("  second hop:");
    for (const hop of symbol.hop2) out.push(...hop2Lines(hop, shape.bodyLines, printed));
  }
  if (deep && symbol.stateWriters.length > 0) {
    for (const field of [...new Set(symbol.stateWriters.map((w) => w.field))]) {
      out.push(`  state writers of ${field} (who sets what the changed lines test):`);
      for (const w of symbol.stateWriters.filter((x) => x.field === field)) out.push(...writerLines(w, shape.bodyLines));
    }
  }
  if (shape.siblingCallers && symbol.siblingCallers.length > 0) {
    for (const callee of [...new Set(symbol.siblingCallers.map((c) => c.callee))]) {
      const sites = symbol.siblingCallers.filter((x) => x.callee === callee);
      if (sites.every((c) => printed.has(`sibling:${c.file}:${c.line}`))) {
        out.push(`  sibling callers of ${callee}: shown above`);
        continue;
      }
      out.push(`  sibling callers of ${callee} (compare guards before calling):`);
      for (const c of sites) {
        const from = c.line - c.contextLines.length + 1;
        const key = `sibling:${c.file}:${c.line}`;
        const asym = c.guardAsymmetry ? "  [GUARD ASYMMETRY]" : "";
        const head = `    ${c.file}:${from}-${c.line}${c.enclosingName ? `  (in ${c.enclosingName})` : ""}${asym}`;
        if (printed.has(key)) {
          out.push(`${head}  (shown above)`);
          continue;
        }
        printed.add(key);
        out.push(head);
        for (const line of c.contextLines) out.push(`      | ${line}`);
      }
    }
  }
  if (shape.callers) {
    const { callers } = symbol;
    if (callers.commonName !== null) out.push(`  callers: not listed, the name has ${callers.commonName} references`);
    else if (callers.unmatched === "constructor") out.push("  callers: not listed (a constructor cannot be matched by name)");
    else if (callers.total === 0 && callers.unknownReceivers) {
      out.push(`  callers: none resolved; ${callers.unknownReceivers} call(s) of this name on receivers of unknown type`);
    } else if (callers.unmatched === "implicit") out.push("  callers: not listed (Python calls this method implicitly)");
    else if (callers.total === 0) out.push("  callers: none found");
    else {
      out.push(`  callers (${callers.shown.length} of ${callers.total}):`);
      for (const c of callers.shown) out.push(`    ${c.file}:${c.line}  ${c.snippet}${c.test ? "  (test)" : ""}${tag(c.provenance)}`);
      if (callers.unknownReceivers) out.push(`    plus ${callers.unknownReceivers} call(s) of this name on receivers of unknown type`);
    }
  }
  if (shape.tests && symbol.tests.length > 0) {
    out.push(`  tests naming it: ${symbol.tests.map((t) => `${t.name} (${t.file}:${t.line})`).join(", ")}`);
  }
  return out;
}

function render(graph: ContextGraph, shape: Shape, trimmed: string): string {
  const attrs = [graph.pr ? ` pr="${attr(graph.pr)}"` : "", graph.head ? ` head="${attr(graph.head)}"` : ""].join("");
  const rows: string[] = [];
  const printed: Printed = new Set();
  shownSymbols(graph, shape).forEach((symbol, i) => rows.push(...symbolLines(symbol, shape, printed, i)));
  for (const removed of graph.removed.slice(0, shape.removed)) rows.push(`removed: ${removed.name}   ${removed.file}`);
  const past = graph.symbols.slice(Math.min(shape.symbols, graph.symbols.length));
  const omitted = graph.symbolsOmitted + (shape.nonProdSymbols ? past.length : past.filter((s) => !isNonProd(s.file)).length);
  if (omitted > 0) rows.push(`${omitted} more changed symbols not shown`);
  const removedOmitted = graph.removed.length - Math.min(shape.removed, graph.removed.length);
  if (removedOmitted > 0) rows.push(`${removedOmitted} more removed symbols not shown`);
  for (const note of graph.notes) rows.push(`note: ${note}`);
  if (trimmed) rows.push(trimmed);
  return `<context-graph${attrs}>\n${rows.map(defang).join("\n")}\n</context-graph>\n`;
}

const FULL: Shape = {
  nonProdSymbols: true,
  tests: true,
  callers: true,
  hop2: Number.POSITIVE_INFINITY,
  siblingCallers: true,
  fields: true,
  bodyLines: Number.POSITIVE_INFINITY,
  uses: true,
  receiver: true,
  symbols: Number.POSITIVE_INFINITY,
  removed: Number.POSITIVE_INFINITY,
};

/** Symbols that keep their second hops and state writers after the first cut of them: the top of the ranking. */
const DEEP_SYMBOLS = 4;

/** The steps taken, in order, until the outline fits; each adds what it gives up to the note. */
const STEPS: { shape: Partial<Shape>; says: string }[] = [
  { shape: { tests: false }, says: "tests" },
  { shape: { callers: false }, says: "callers" },
  { shape: { fields: false }, says: "receiver fields" },
  { shape: { bodyLines: 20 }, says: "used bodies cut to 20 lines" },
  { shape: { bodyLines: 10 }, says: "used bodies cut to 10 lines" },
  { shape: { bodyLines: 5 }, says: "used bodies cut to 5 lines" },
  { shape: { hop2: DEEP_SYMBOLS }, says: `second hops and state writers past the first ${DEEP_SYMBOLS} symbols` },
  { shape: { bodyLines: 2 }, says: "used bodies cut to 2 lines" },
  { shape: { bodyLines: 0 }, says: "used bodies" },
  { shape: { hop2: 0 }, says: "second hops and state writers" },
  { shape: { siblingCallers: false }, says: "sibling callers" },
  { shape: { uses: false }, says: "used definitions" },
  { shape: { receiver: false }, says: "receivers" },
];

/**
 * `WACHIMAN_EXP_GRAPH_PLUS`: who calls a changed definition is what a diff cannot show, so the used bodies are cut before a
 * changed symbol is dropped with its callers, and the rest of the outline is given up before the callers.
 */
const CALLERS_LAST: typeof STEPS = [...STEPS.filter((s) => s.says !== "callers"), ...STEPS.filter((s) => s.says === "callers")];
const BODIES_FIRST: typeof STEPS = STEPS.filter((s) => (s.shape.bodyLines ?? 0) >= 5);

const FAMILIES = ["used bodies", "second hops and state writers"];

/**
 * The outline and the files it genuinely covers: a file is covered when every changed symbol of it is rendered (none was past
 * the symbol cap, none was cut off the tail for the byte budget) and the budget kept what those symbols use, with at least
 * the first lines of each used body. Whatever else the outline says about a file, it cannot stand in for a text search of
 * the calls of a file that fails this test, so `<evidence>` keeps searching it in full.
 */
export type RenderedContextGraph = { text: string; coveredFiles: ReadonlySet<string> };

function coveredFilesOf(graph: ContextGraph, shape: Shape): ReadonlySet<string> {
  if (!shape.uses || shape.bodyLines <= 0) return new Set();
  const rendered = Math.min(shape.symbols, graph.symbols.length);
  const covered = new Set(graph.symbols.slice(0, rendered).map((s) => s.file));
  for (const symbol of graph.symbols.slice(rendered)) covered.delete(symbol.file);
  for (const file of graph.omittedFiles) covered.delete(file);
  for (const file of covered) if (isNonProd(file)) covered.delete(file);
  return covered;
}

export function renderContextGraph(graph: ContextGraph, budgetBytes: number = DEFAULT_BUDGET_BYTES): string {
  return renderContextGraphWithMeta(graph, budgetBytes).text;
}

export function renderContextGraphWithMeta(
  graph: ContextGraph,
  budgetBytes: number = DEFAULT_BUDGET_BYTES,
  opts: { callersLast?: boolean } = {},
): RenderedContextGraph {
  let shape: Shape = { ...FULL };
  const dropped: string[] = [];
  const note = () => `(trimmed to fit ${budgetBytes} bytes: dropped ${dropped.join(", ")})`;
  let text = render(graph, shape, "");
  const result = (): RenderedContextGraph => ({ text, coveredFiles: coveredFilesOf(graph, shape) });
  if (bytesOf(text) > budgetBytes) {
    const next = { ...shape, nonProdSymbols: false };
    if (render(graph, next, "") !== render(graph, shape, "")) {
      shape = next;
      dropped.push("test and generated symbols");
      text = render(graph, shape, note());
    }
  }
  const give = (steps: typeof STEPS) => {
    for (const step of steps) {
      if (bytesOf(text) <= budgetBytes) return;
      const next = { ...shape, ...step.shape };
      // A step that removes nothing from this graph is not noted: the note says only what was given up.
      const same = render(graph, next, "") === render(graph, shape, "");
      shape = next;
      if (same) continue;
      // A deeper cut of the same thing replaces the note of the lighter one.
      const family = FAMILIES.find((f) => step.says.startsWith(f));
      if (family) {
        const at = dropped.findIndex((d) => d.startsWith(family));
        if (at >= 0) dropped.splice(at, 1);
      }
      dropped.push(step.says);
      text = render(graph, shape, note());
    }
  };
  if (opts.callersLast) give(BODIES_FIRST);
  while (bytesOf(text) > budgetBytes && shownSymbols(graph, shape).length > FULL_DETAIL_SYMBOLS) {
    shape = { ...shape, symbols: nextSymbolLimit(graph, shape) };
    if (!dropped.includes("trailing symbols")) dropped.push("trailing symbols");
    text = render(graph, shape, note());
  }
  give(opts.callersLast ? CALLERS_LAST.filter((s) => !BODIES_FIRST.includes(s)) : STEPS);
  while (bytesOf(text) > budgetBytes && Math.min(shape.removed, graph.removed.length) > 0) {
    shape = { ...shape, removed: Math.min(shape.removed, graph.removed.length) - 1 };
    text = render(graph, shape, note());
  }
  while (bytesOf(text) > budgetBytes && shownSymbols(graph, shape).length > 1) {
    shape = { ...shape, symbols: nextSymbolLimit(graph, shape) };
    text = render(graph, shape, note());
  }
  return result();
}
