/**
 * Step 2 of the context graph (ADR 0074): map the lines a diff changed to the definitions that hold them.
 * A hunk's added lines and the position of its removed lines are looked up with `index.enclosingDef`; a
 * definition that the diff added in full is also listed, so a new function shows even when its body is the
 * whole change. Pure: it reads the diff text and the index, never the disk.
 */
import type { Def, SyntaxIndex } from "../syntax/index.ts";

/** What a diff did to one file, in new-side line numbers. */
export type FileChange = {
  file: string;
  /** Lines the diff added. */
  added: number[];
  /** For each run of removed lines, the new-side line that follows it (where the removal sits). */
  removedAt: number[];
  /** Names of definitions a removal-only hunk deleted whole; they have no place in the head. Absent when none. */
  removed?: string[];
};

/** A definition the diff deleted whole: not a symbol of the head, so it maps to no neighbour. */
export type RemovedSymbol = { file: string; name: string };

export type ChangedSymbol = {
  def: Def;
  /** Sorted, unique new-side lines of the symbol the diff touched (the anchor of a removal counts). */
  lines: number[];
  /** The diff added the whole definition. */
  wholesale: boolean;
};

export type DiffInput = string | { file: string; patch: string }[];

const DEFINITION_START = [
  /^func\s*(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum)\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b)/,
];
const NOT_CODE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\/.*$/g;

/**
 * The names of the top-level definitions a run of removed lines holds when it holds them whole: the first line of
 * code starts one (Go `func` or `type`, TypeScript `function`, `class`, `export function`, `const x = (`) and the
 * brackets balance by the last line. A simple heuristic, not a parse. Empty when the run is only part of one.
 */
function wholeDefinitions(removed: string[]): string[] {
  const names: string[] = [];
  let depth = 0;
  let sawCode = false;
  for (const raw of removed) {
    const code = raw.replace(NOT_CODE, "");
    if (code.trim() === "" || /^\s*(\/\*|\*)/.test(raw)) continue;
    if (depth === 0) {
      const name = DEFINITION_START.map((re) => re.exec(raw)?.[1]).find((n) => n !== undefined);
      if (!name) return [];
      names.push(name);
    }
    sawCode = true;
    for (const ch of code) {
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") depth--;
      if (depth < 0) return [];
    }
  }
  return sawCode && depth === 0 ? names : [];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parsePatch(file: string | null, lines: string[], start: number, into: Map<string, FileChange>): number {
  let i = start;
  while (i < lines.length) {
    const header = HUNK.exec(lines[i]!);
    if (!header) break;
    let oldRemaining = header[2] === undefined ? 1 : Number(header[2]);
    let newRemaining = header[4] === undefined ? 1 : Number(header[4]);
    let newLine = Number(header[3]);
    i++;
    let inRemoval = false;
    let hunkAdds = false;
    const runs: { at: number; text: string[] }[] = [];
    while (i < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
      const row = lines[i]!;
      const mark = row[0];
      if (mark === "\\") {
        i++;
        continue;
      }
      if (mark === "+") {
        inRemoval = false;
        hunkAdds = true;
        if (file) record(into, file).added.push(newLine);
        newLine++;
        newRemaining--;
      } else if (mark === "-") {
        if (!inRemoval) runs.push({ at: newLine, text: [] });
        runs[runs.length - 1]!.text.push(row.slice(1));
        inRemoval = true;
        oldRemaining--;
      } else {
        inRemoval = false;
        newLine++;
        oldRemaining--;
        newRemaining--;
      }
      i++;
    }
    if (!file) continue;
    for (const run of runs) {
      const names = hunkAdds ? [] : wholeDefinitions(run.text);
      if (names.length === 0) record(into, file).removedAt.push(run.at);
      else (record(into, file).removed ??= []).push(...names);
    }
  }
  return i;
}

function record(into: Map<string, FileChange>, file: string): FileChange {
  let change = into.get(file);
  if (!change) into.set(file, (change = { file, added: [], removedAt: [] }));
  return change;
}

/** Parses a unified diff (git style, with `+++ b/path` headers) or a list of per-file patches. */
export function parseDiff(diff: DiffInput): FileChange[] {
  const into = new Map<string, FileChange>();
  if (typeof diff !== "string") {
    for (const { file, patch } of diff) parsePatch(file, patch.split("\n"), 0, into);
  } else {
    const lines = diff.split("\n");
    let file: string | null = null;
    let i = 0;
    while (i < lines.length) {
      const row = lines[i]!;
      if (row.startsWith("+++ ")) {
        const target = row.slice(4).split("\t")[0]!.trim();
        file = target === "/dev/null" ? null : target.replace(/^b\//, "");
        i++;
      } else if (row.startsWith("diff --git ")) {
        file = null;
        i++;
      } else if (HUNK.test(row)) {
        i = parsePatch(file, lines, i, into);
      } else i++;
    }
  }
  for (const change of into.values()) {
    change.added = [...new Set(change.added)].sort((a, b) => a - b);
    change.removedAt = [...new Set(change.removedAt)].sort((a, b) => a - b);
  }
  return [...into.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The definitions the diff deleted whole, in diff order. A removal inside a definition is not one. */
export function removedSymbols(diff: DiffInput): RemovedSymbol[] {
  return parseDiff(diff).flatMap((change) => (change.removed ?? []).map((name) => ({ file: change.file, name })));
}

export const keyOf = (d: Def) => `${d.file}\0${d.kind}\0${d.name}\0${d.startLine}`;

/** The definitions the diff changed, ordered by file then line. */
export function changedSymbols(index: SyntaxIndex, diff: DiffInput): ChangedSymbol[] {
  const found = new Map<string, ChangedSymbol>();
  const touch = (def: Def, line: number, wholesale: boolean) => {
    const key = keyOf(def);
    let symbol = found.get(key);
    if (!symbol) found.set(key, (symbol = { def, lines: [], wholesale: false }));
    if (!symbol.lines.includes(line)) symbol.lines.push(line);
    if (wholesale) symbol.wholesale = true;
  };
  for (const change of parseDiff(diff)) {
    for (const line of change.added) {
      const def = index.enclosingDef(change.file, line);
      if (def) touch(def, line, false);
    }
    for (const at of change.removedAt) {
      const def = index.enclosingDef(change.file, at) ?? index.enclosingDef(change.file, at - 1);
      if (def) touch(def, Math.min(Math.max(at, def.startLine), def.endLine), false);
    }
    const added = new Set(change.added);
    for (const def of index.defsByFile.get(change.file) ?? []) {
      if (def.kind === "field") continue;
      let whole = true;
      for (let line = def.startLine; line <= def.endLine && whole; line++) whole = added.has(line);
      if (!whole) continue;
      for (let line = def.startLine; line <= def.endLine; line++) touch(def, line, true);
    }
  }
  const out = [...found.values()];
  for (const symbol of out) symbol.lines.sort((a, b) => a - b);
  return out.sort((a, b) =>
    a.def.file !== b.def.file ? (a.def.file < b.def.file ? -1 : 1) : a.def.startLine - b.def.startLine || a.def.endLine - b.def.endLine,
  );
}
