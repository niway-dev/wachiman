/**
 * Renders the context graph as the compact outline the reviewer reads (ADR 0074, the spec's "What the outline
 * looks like"). The text is deterministic: the graph is sorted when built and nothing here depends on time or
 * order of discovery, so the block is byte-stable across the batches of one review.
 *
 * Over budget, the outline gives up what matters least first: tests, callers, receiver fields, used bodies
 * (cut shorter before they go), then the used list, the receiver, removed rows and trailing symbols. The changed lines never go.
 */
import type { ContextGraph, FieldFact, SymbolFact, UseFact } from "./build.ts";

export const DEFAULT_BUDGET_BYTES = 24 * 1024;

type Shape = {
  tests: boolean;
  callers: boolean;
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

function fieldLines(symbol: SymbolFact): string[] {
  const fields = symbol.receiver!.fields;
  const nameWidth = Math.max(...fields.map((f) => f.name.length));
  const typeWidth = Math.max(...fields.map((f) => (f.typeText ?? "").length));
  const rows = fields.map((f) => {
    const type = f.typeText ?? "";
    return f.lock
      ? `    ${f.name.padEnd(nameWidth)} ${type.padEnd(typeWidth)}  ${lockNote(f, symbol)}`
      : `    ${f.name.padEnd(nameWidth)} ${type}`.trimEnd();
  });
  if (symbol.receiver!.fieldsOmitted > 0) rows.push(`    ... ${symbol.receiver!.fieldsOmitted} more fields`);
  return rows;
}

function useLines(use: UseFact, bodyLines: number): string[] {
  const out = [`    ${use.signature}   ${where(use)}${tag(use.provenance)}`];
  if (bodyLines <= 0) return out;
  for (const line of use.body.slice(0, bodyLines)) out.push(`      | ${line}`);
  if (use.body.length > bodyLines || use.bodyCut) out.push("      | ...");
  return out;
}

function symbolLines(symbol: SymbolFact, shape: Shape): string[] {
  const out = [`changed: ${symbol.signature}   ${where(symbol)}${tag(symbol.provenance)}`];
  out.push(`  changed lines: ${rangesOf(symbol.changedLines)}${symbol.wholesale ? " (added whole)" : ""}`);
  const receiver = symbol.receiver;
  if (receiver && shape.receiver) {
    out.push(`  receiver ${receiver.name}  ${where(receiver)}${tag(receiver.provenance)}`);
    if (shape.fields && receiver.fields.length > 0) out.push(...fieldLines(symbol));
  }
  const hasUses = symbol.uses.length > 0 || symbol.ambiguous.length > 0;
  if (shape.uses && hasUses) {
    out.push("  uses:");
    for (const use of symbol.uses) out.push(...useLines(use, shape.bodyLines));
    if (symbol.usesOmitted > 0) out.push(`    ... ${symbol.usesOmitted} more`);
    for (const a of symbol.ambiguous) {
      out.push(`    ${a.name}   ambiguous: ${a.candidates.map((c) => `${c.file}:${c.line}`).join(", ")}`);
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

function render(graph: ContextGraph, shape: Shape, trimmed: string): string {
  const attrs = [graph.pr ? ` pr="${attr(graph.pr)}"` : "", graph.head ? ` head="${attr(graph.head)}"` : ""].join("");
  const rows: string[] = [];
  for (const symbol of graph.symbols.slice(0, shape.symbols)) rows.push(...symbolLines(symbol, shape));
  for (const removed of graph.removed.slice(0, shape.removed)) rows.push(`removed: ${removed.name}   ${removed.file}`);
  const omitted = graph.symbolsOmitted + (graph.symbols.length - Math.min(shape.symbols, graph.symbols.length));
  if (omitted > 0) rows.push(`${omitted} more changed symbols not shown`);
  const removedOmitted = graph.removed.length - Math.min(shape.removed, graph.removed.length);
  if (removedOmitted > 0) rows.push(`${removedOmitted} more removed symbols not shown`);
  for (const note of graph.notes) rows.push(`note: ${note}`);
  if (trimmed) rows.push(trimmed);
  return `<context-graph${attrs}>\n${rows.map(defang).join("\n")}\n</context-graph>\n`;
}

const FULL: Shape = {
  tests: true,
  callers: true,
  fields: true,
  bodyLines: Number.POSITIVE_INFINITY,
  uses: true,
  receiver: true,
  symbols: Number.POSITIVE_INFINITY,
  removed: Number.POSITIVE_INFINITY,
};

/** The steps taken, in order, until the outline fits; each adds what it gives up to the note. */
const STEPS: { shape: Partial<Shape>; says: string }[] = [
  { shape: { tests: false }, says: "tests" },
  { shape: { callers: false }, says: "callers" },
  { shape: { fields: false }, says: "receiver fields" },
  { shape: { bodyLines: 20 }, says: "used bodies cut to 20 lines" },
  { shape: { bodyLines: 10 }, says: "used bodies cut to 10 lines" },
  { shape: { bodyLines: 5 }, says: "used bodies cut to 5 lines" },
  { shape: { bodyLines: 2 }, says: "used bodies cut to 2 lines" },
  { shape: { bodyLines: 0 }, says: "used bodies" },
  { shape: { uses: false }, says: "used definitions" },
  { shape: { receiver: false }, says: "receivers" },
];

export function renderContextGraph(graph: ContextGraph, budgetBytes: number = DEFAULT_BUDGET_BYTES): string {
  let shape: Shape = { ...FULL };
  const dropped: string[] = [];
  const note = () => `(trimmed to fit ${budgetBytes} bytes: dropped ${dropped.join(", ")})`;
  let text = render(graph, shape, "");
  for (const step of STEPS) {
    if (bytesOf(text) <= budgetBytes) return text;
    shape = { ...shape, ...step.shape };
    if (step.says.startsWith("used bodies cut")) {
      const at = dropped.findIndex((d) => d.startsWith("used bodies cut"));
      if (at >= 0) dropped.splice(at, 1);
    }
    if (step.says === "used bodies") {
      const at = dropped.findIndex((d) => d.startsWith("used bodies cut"));
      if (at >= 0) dropped.splice(at, 1);
    }
    dropped.push(step.says);
    text = render(graph, shape, note());
  }
  while (bytesOf(text) > budgetBytes && Math.min(shape.removed, graph.removed.length) > 0) {
    shape = { ...shape, removed: Math.min(shape.removed, graph.removed.length) - 1 };
    text = render(graph, shape, note());
  }
  while (bytesOf(text) > budgetBytes && Math.min(shape.symbols, graph.symbols.length) > 1) {
    shape = { ...shape, symbols: Math.min(shape.symbols, graph.symbols.length) - 1 };
    text = render(graph, shape, note());
  }
  return text;
}
