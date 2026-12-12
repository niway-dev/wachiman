/**
 * Renders the context graph as the compact outline the reviewer reads (docs/features/context-graph.md, the spec's "What the outline
 * looks like"). The text is deterministic: the graph is sorted when built and nothing here depends on time or
 * order of discovery, so the block is byte-stable across the batches of one review.
 *
 * The block opens with `<structural-anomalies>`, the contradictions the graph computed by itself (a guard a sibling call has and
 * the changed one lacks, a field used without its lock, a stale read across an await). That section is never truncated and
 * never counts as something to give up; a symbol an anomaly names is ranked first, so the symbol cut cannot drop it.
 *
 * Over budget, the outline gives up routine detail before the facts the graph computed: the changed test and generated
 * symbols, the production symbols past the first twelve, tests, callers, receiver fields, routine used bodies cut to five
 * lines, second hops past the first eight symbols, sibling call sites that carry no guard asymmetry, the rest of the routine
 * bodies and second hops, and only then state writers, the bodies of state writers and concrete implementations, the
 * used list (implementations stay), the `unexpanded:` breadcrumbs, sibling call sites with a guard asymmetry, the receiver,
 * removed rows and trailing symbols (they come ranked, the least useful last). The changed lines never go.
 *
 * Nothing is printed twice: a used definition the diff added whole shows its signature and "(in diff)", one already
 * printed under an earlier symbol shows its signature and "(body shown above)", a receiver's fields print once (a later
 * method keeps only the guarded ones), and a sibling call site already shown says so. An ambiguous name lists three
 * candidates and counts the rest.
 */
import { isTestFile } from "../evidence.ts";
import type { ContextGraph, FieldFact, Hop2Fact, StateWriterFact, StructuralAnomaly, SymbolFact, UseFact } from "./build.ts";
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
  /** Symbols, from the first, that keep their second hops. */
  hop2: number;
  /** Symbols, from the first, that keep their state writers. */
  writers: number;
  /** Sibling call sites rendered: every one, only those with a guard asymmetry, or none. */
  siblingCallers: "all" | "asymmetric" | "none";
  fields: boolean;
  /** Body lines kept per routine used definition and second hop; 0 keeps the signature line only. */
  bodyLines: number;
  /** Body lines kept per state writer and per concrete implementation of an interface method, which outlive the routine bodies. */
  priorityLines: number;
  /** The `unexpanded:` breadcrumbs where the expansion stopped. */
  frontier: boolean;
  uses: boolean;
  receiver: boolean;
  /** Symbols rendered, from the first. */
  symbols: number;
  /** Removed rows rendered, from the first; they follow the changed symbols and go first when over budget. */
  removed: number;
};

const isNonProd = (file: string) => isTestFile(file) || isGeneratedFile(file);

/** The symbols in rendering order: the ones a structural anomaly names first, the rest in their ranking. */
function rankedSymbols(graph: ContextGraph): SymbolFact[] {
  const named = new Set((graph.anomalies ?? []).map((a) => `${a.file}\0${a.symbol}`));
  if (named.size === 0) return graph.symbols;
  const flagged = graph.symbols.filter((s) => named.has(`${s.file}\0${s.name}`));
  return flagged.length === 0 ? graph.symbols : [...flagged, ...graph.symbols.filter((s) => !flagged.includes(s))];
}

function shownSymbols(graph: ContextGraph, shape: Shape): SymbolFact[] {
  const kept = rankedSymbols(graph).slice(0, shape.symbols);
  const production = shape.nonProdSymbols ? kept : kept.filter((s) => !isNonProd(s.file));
  return production.length > 0 ? production : kept;
}

function nextSymbolLimit(graph: ContextGraph, shape: Shape): number {
  const ranked = rankedSymbols(graph);
  let limit = Math.min(shape.symbols, ranked.length);
  if (!shape.nonProdSymbols) while (limit > 1 && isNonProd(ranked[limit - 1]!.file)) limit--;
  return Math.max(1, limit - 1);
}

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");
const defang = (text: string) => text.replace(/<\/(context-graph|structural-anomalies)/gi, "<\\/$1");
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

/** Body lines kept for a used definition: a concrete implementation of an interface method is priority detail, the rest routine. */
const linesFor = (use: UseFact, shape: Shape) => (use.implementationOf ? shape.priorityLines : shape.bodyLines);

function useLines(use: UseFact, bodyLines: number, printed: Printed, suffix = ""): string[] {
  const implements_ = use.implementationOf ? `  (implements ${use.implementationOf})` : "";
  const head = `    ${use.signature}   ${where(use)}${tag(use.provenance)}${suffix}${implements_}${use.skeleton ? "  (skeleton)" : ""}`;
  if (use.inDiff) return [`${head}  (in diff)`];
  if (bodyLines <= 0 || use.body.length === 0) return [head];
  const key = where(use);
  if (printed.has(key)) return [`${head}  (body shown above)`];
  printed.add(key);
  const out = [head];
  for (const line of use.body.slice(0, bodyLines)) out.push(`      | ${line}`);
  // A skeleton is short by design: the `unexpanded:` breadcrumb says where the rest is, so it is not also marked as cut.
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
  const deepWriters = position < shape.writers;
  const out = [`changed: ${symbol.signature}   ${where(symbol)}${tag(symbol.provenance)}`];
  out.push(`  changed lines: ${rangesOf(symbol.changedLines)}${symbol.wholesale ? " (added whole)" : ""}`);
  const receiver = symbol.receiver;
  if (receiver && shape.receiver) {
    out.push(`  receiver ${receiver.name}  ${where(receiver)}${tag(receiver.provenance)}`);
    if (shape.fields && receiver.fields.length > 0) out.push(...fieldLines(symbol, printed));
  }
  // Without the used list, the concrete implementations of an interface method stay: they are what the call runs.
  const uses = shape.uses ? symbol.uses : symbol.uses.filter((u) => u.implementationOf);
  const hasUses = uses.length > 0 || (shape.uses && symbol.ambiguous.length > 0);
  if (hasUses) {
    out.push("  uses:");
    for (const use of uses) out.push(...useLines(use, linesFor(use, shape), printed));
    if (shape.uses && symbol.usesOmitted > 0) out.push(`    ... ${symbol.usesOmitted} more`);
    for (const a of shape.uses ? symbol.ambiguous : []) {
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
    for (const hop of symbol.hop2) out.push(...hop2Lines(hop, linesFor(hop, shape), printed));
  }
  if (deepWriters && symbol.stateWriters.length > 0) {
    for (const field of [...new Set(symbol.stateWriters.map((w) => w.field))]) {
      out.push(`  state writers of ${field} (who sets what the changed lines test):`);
      for (const w of symbol.stateWriters.filter((x) => x.field === field)) out.push(...writerLines(w, shape.priorityLines));
    }
  }
  const siblings = shape.siblingCallers === "asymmetric" ? symbol.siblingCallers.filter((c) => c.guardAsymmetry) : symbol.siblingCallers;
  if (shape.siblingCallers !== "none" && siblings.length > 0) {
    for (const callee of [...new Set(siblings.map((c) => c.callee))]) {
      const sites = siblings.filter((x) => x.callee === callee);
      if (sites.every((c) => printed.has(`sibling:${c.file}:${c.line}`))) {
        out.push(`  sibling callers of ${callee}: shown above`);
        continue;
      }
      out.push(`  sibling callers of ${callee} (compare guards before calling):`);
      for (const c of sites) {
        const from = c.line - c.contextLines.length + 1;
        const key = `sibling:${c.file}:${c.line}`;
        const head = `    ${c.file}:${from}-${c.line}${c.enclosingName ? `  (in ${c.enclosingName})` : ""}`;
        const asymmetry = c.guardAsymmetry ? [`      ← guard asymmetry: no ${(c.missingGuards ?? []).join(", ")} before the call`] : [];
        if (printed.has(key)) {
          out.push(`${head}  (shown above)`, ...asymmetry);
          continue;
        }
        printed.add(key);
        out.push(head, ...asymmetry);
        for (const line of c.contextLines) out.push(`      | ${line}`);
      }
    }
  }
  if (shape.frontier) {
    for (const hint of symbol.frontier) {
      const key = `frontier:${hint.kind}:${hint.target}:${hint.file}:${hint.line}`;
      if (printed.has(key)) continue;
      printed.add(key);
      const place = hint.file && !hint.detail.includes(`${hint.file}:`) ? ` (${hint.file}${hint.line ? `:${hint.line}` : ""})` : "";
      out.push(`  unexpanded: ${hint.detail}${place}`);
    }
  }
  if (shape.callers) {
    const { callers } = symbol;
    if (callers.commonName !== null) out.push(`  callers: not listed, the name has ${callers.commonName} references`);
    else if (callers.total === 0) out.push("  callers: none found");
    else {
      out.push(`  callers (${callers.shown.length} of ${callers.total}):`);
      for (const c of callers.shown) out.push(`    ${c.file}:${c.line}  ${c.snippet}${c.test ? "  (test)" : ""}${tag(c.provenance)}`);
    }
  }
  if (shape.tests && symbol.tests.length > 0) {
    out.push(`  tests naming it: ${symbol.tests.map((t) => `${t.name} (${t.file}:${t.line})`).join(", ")}`);
  }
  return out;
}

function anomalyLines(anomalies: readonly StructuralAnomaly[]): string[] {
  if (anomalies.length === 0) return [];
  const rows = anomalies.map((a) => {
    const also = a.related.length > 0 ? ` (also: ${a.related.map((r) => `${r.file}:${r.line}`).join(", ")})` : "";
    return `${a.kind}  ${a.symbol}  ${a.file}:${a.line}: ${a.detail}${also}`;
  });
  return ["<structural-anomalies>", ...rows, "</structural-anomalies>"];
}

function render(graph: ContextGraph, shape: Shape, trimmed: string): string {
  const attrs = [graph.pr ? ` pr="${attr(graph.pr)}"` : "", graph.head ? ` head="${attr(graph.head)}"` : ""].join("");
  const rows: string[] = [];
  const printed: Printed = new Set();
  shownSymbols(graph, shape).forEach((symbol, i) => rows.push(...symbolLines(symbol, shape, printed, i)));
  for (const removed of graph.removed.slice(0, shape.removed)) rows.push(`removed: ${removed.name}   ${removed.file}`);
  const past = rankedSymbols(graph).slice(Math.min(shape.symbols, graph.symbols.length));
  const omitted = graph.symbolsOmitted + (shape.nonProdSymbols ? past.length : past.filter((s) => !isNonProd(s.file)).length);
  if (omitted > 0) rows.push(`${omitted} more changed symbols not shown`);
  const removedOmitted = graph.removed.length - Math.min(shape.removed, graph.removed.length);
  if (removedOmitted > 0) rows.push(`${removedOmitted} more removed symbols not shown`);
  for (const note of graph.notes) rows.push(`note: ${note}`);
  if (trimmed) rows.push(trimmed);
  // The section's own tags are the engine's; only the repository text between them is defanged, and never cut.
  const section = anomalyLines(graph.anomalies ?? []).map((row, i, all) => (i === 0 || i === all.length - 1 ? row : defang(row)));
  return `<context-graph${attrs}>\n${[...section, ...rows.map(defang)].join("\n")}\n</context-graph>\n`;
}

const FULL: Shape = {
  nonProdSymbols: true,
  tests: true,
  callers: true,
  hop2: Number.POSITIVE_INFINITY,
  writers: Number.POSITIVE_INFINITY,
  siblingCallers: "all",
  fields: true,
  bodyLines: Number.POSITIVE_INFINITY,
  priorityLines: Number.POSITIVE_INFINITY,
  frontier: true,
  uses: true,
  receiver: true,
  symbols: Number.POSITIVE_INFINITY,
  removed: Number.POSITIVE_INFINITY,
};

/** Symbols that keep their second hops, and then their state writers, after the first cut of them: the top of the ranking. */
const DEEP_SYMBOLS = 8;

/**
 * The steps taken, in order, until the outline fits; each adds what it gives up to the note. Routine detail (helper bodies, second
 * hops, sibling sites with no asymmetry) goes before the facts the graph computed (state writers, concrete implementations,
 * guard-asymmetric siblings, breadcrumbs), which are the last detail to be given up.
 */
const STEPS: { shape: Partial<Shape>; says: string }[] = [
  { shape: { tests: false }, says: "tests" },
  { shape: { callers: false }, says: "callers" },
  { shape: { fields: false }, says: "receiver fields" },
  { shape: { bodyLines: 20 }, says: "used bodies cut to 20 lines" },
  { shape: { bodyLines: 10 }, says: "used bodies cut to 10 lines" },
  { shape: { bodyLines: 5 }, says: "used bodies cut to 5 lines" },
  { shape: { hop2: DEEP_SYMBOLS }, says: `second hops past the first ${DEEP_SYMBOLS} symbols` },
  { shape: { siblingCallers: "asymmetric" }, says: "sibling callers without a guard asymmetry" },
  { shape: { bodyLines: 2 }, says: "used bodies cut to 2 lines" },
  { shape: { bodyLines: 0 }, says: "used bodies" },
  { shape: { hop2: 0 }, says: "second hops" },
  { shape: { writers: DEEP_SYMBOLS }, says: `state writers past the first ${DEEP_SYMBOLS} symbols` },
  { shape: { priorityLines: 10 }, says: "state writer and implementation bodies cut to 10 lines" },
  { shape: { priorityLines: 4 }, says: "state writer and implementation bodies cut to 4 lines" },
  { shape: { priorityLines: 0 }, says: "state writer and implementation bodies" },
  { shape: { uses: false }, says: "used definitions (concrete implementations stay)" },
  { shape: { frontier: false }, says: "unexpanded breadcrumbs" },
  { shape: { writers: 0 }, says: "state writers" },
  { shape: { siblingCallers: "none" }, says: "sibling callers" },
  { shape: { receiver: false }, says: "receivers" },
];

const FAMILIES = ["used bodies", "second hops", "state writers", "state writer and implementation bodies", "sibling callers"];

/**
 * The outline and the files it genuinely covers: a file is covered when every changed symbol of it is rendered (none was past
 * the symbol cap, none was cut off the tail for the byte budget) and the budget kept what those symbols use, with at least
 * the first lines of each used body. Whatever else the outline says about a file, it cannot stand in for a text search of
 * the calls of a file that fails this test, so `<evidence>` keeps searching it in full.
 */
export type RenderedContextGraph = { text: string; coveredFiles: ReadonlySet<string> };

function coveredFilesOf(graph: ContextGraph, shape: Shape): ReadonlySet<string> {
  if (!shape.uses || shape.bodyLines <= 0) return new Set();
  const ranked = rankedSymbols(graph);
  const rendered = Math.min(shape.symbols, ranked.length);
  const covered = new Set(ranked.slice(0, rendered).map((s) => s.file));
  for (const symbol of ranked.slice(rendered)) covered.delete(symbol.file);
  for (const file of graph.omittedFiles) covered.delete(file);
  for (const file of covered) if (isNonProd(file)) covered.delete(file);
  return covered;
}

export function renderContextGraph(graph: ContextGraph, budgetBytes: number = DEFAULT_BUDGET_BYTES): string {
  return renderContextGraphWithMeta(graph, budgetBytes).text;
}

export function renderContextGraphWithMeta(graph: ContextGraph, budgetBytes: number = DEFAULT_BUDGET_BYTES): RenderedContextGraph {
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
  while (bytesOf(text) > budgetBytes && shownSymbols(graph, shape).length > FULL_DETAIL_SYMBOLS) {
    shape = { ...shape, symbols: nextSymbolLimit(graph, shape) };
    if (!dropped.includes("trailing symbols")) dropped.push("trailing symbols");
    text = render(graph, shape, note());
  }
  for (const step of STEPS) {
    if (bytesOf(text) <= budgetBytes) return result();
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
