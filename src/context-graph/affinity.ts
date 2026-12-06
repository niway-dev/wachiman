import type { ContextGraph } from "./build.ts";

/** How strongly two files of a change are tied by the graph's edges; 0 for a pair with none. */
export type FileAffinity = (a: string, b: string) => number;

/**
 * The edges of the graph between files of the change: each changed symbol's file to the file of every definition it
 * uses (and of its receiver) and to the file of every caller shown, one unit per edge, the same in both directions.
 * Files outside `files`, and an edge from a file to itself, count for nothing.
 */
export function fileAffinity(graph: ContextGraph, files: readonly string[]): FileAffinity {
  const inChange = new Set(files);
  const weight = new Map<string, number>();
  const key = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
  const add = (a: string, b: string) => {
    if (a === b || !inChange.has(a) || !inChange.has(b)) return;
    weight.set(key(a, b), (weight.get(key(a, b)) ?? 0) + 1);
  };
  for (const symbol of graph.symbols) {
    for (const use of symbol.uses) add(symbol.file, use.file);
    if (symbol.receiver) add(symbol.file, symbol.receiver.file);
    for (const caller of symbol.callers.shown) add(symbol.file, caller.file);
  }
  return (a, b) => (a === b ? 0 : (weight.get(key(a, b)) ?? 0));
}
