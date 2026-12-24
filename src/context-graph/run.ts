import { extname, isAbsolute } from "node:path";
import { isTestFile, readHeadLines, spawnGit, type GitRunner } from "../evidence.ts";
import { trackedFiles } from "../evidence-search.ts";
import { buildIndex } from "../syntax/index.ts";
import { isModuleConfig } from "../syntax/modules.ts";
import { languageFor } from "../syntax/parser.ts";
import { buildContextGraph, type ContextGraph } from "./build.ts";
import {
  MAX_CONSECUTIVE_TIMEOUTS,
  startLanguageServer,
  type LanguageServerClient,
  type LspLanguage,
  type StartResult,
} from "./lsp/client.ts";
import { indexableFiles } from "./indexable.ts";
import { renderContextGraphWithMeta } from "./render.ts";
import type { Resolver, ResolveResult } from "./resolve.ts";

export type ContextGraphRunInput = {
  /** The checkout of the head: files are read and the servers started here. */
  repoDir: string;
  head: string;
  pr?: string;
  /** The whole change's files, as the review sees them. */
  files: { filename: string; patch?: string }[];
  budgetBytes: number;
  lsp: "auto" | "on" | "off";
  /**
   * The review of the developer's own checkout (`wachiman local`). `auto` starts a language server only then: in CI
   * the checkout is a pull request's content, and a server can run code from it (docs/features/context-graph-lsp.md).
   */
  local?: boolean;
  git?: GitRunner;
  now?: () => number;
  /** `WACHIMAN_EXP_GRAPH_PLUS` (docs/features/context-graph.md). */
  plus?: boolean;
  /** The syntax index's time budget, for tests. */
  indexBudgetMs?: number;
  /** Swapped in tests. */
  startServer?: (language: LspLanguage, root: string, touchedFiles: readonly string[]) => Promise<StartResult>;
};

export type ContextGraphRun =
  | {
      /** The rendered outline, or empty when the change touches no symbol the index knows. */
      block: string;
      /** What `context-graph.json` holds. */
      json: string;
      /** The graph itself, for what plans from its edges (the batches). */
      graph: ContextGraph;
      /** The files the rendered outline genuinely covers (`renderContextGraphWithMeta`): their plain calls are not searched again. Empty when the block is. */
      coveredFiles: ReadonlySet<string>;
      /** The one log line. */
      line: string;
      /** Why the outline is empty or cut, one log line each. For the log only: nothing here reaches a prompt. */
      reasons: string[];
    }
  | { skipped: string };

const LANGUAGE_OF: Record<string, LspLanguage> = {
  ".go": "go",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "typescript",
  ".jsx": "typescript",
  ".mjs": "typescript",
  ".cjs": "typescript",
};

type Family = "go" | "typescript" | "python";

/** The grammar family of a file: TypeScript, TSX and JavaScript share one, Go and Python are their own. `null` when no grammar parses it. */
const familyOf = (file: string, python: boolean): Family | null => {
  const name = languageFor(file, python);
  return name === null ? null : name === "go" || name === "python" ? name : "typescript";
};

/** Generated protobuf code, the Python counterpart of the generated files `indexable.ts` leaves out. */
const GENERATED_PYTHON = /_pb2(?:_grpc)?\.py$/;

/** Code the graph cannot read, named in the log so an empty outline is not mistaken for a clean one. */
const UNSUPPORTED: Record<string, string> = {
  ".py": "Python",
  ".java": "Java",
  ".rb": "Ruby",
  ".rs": "Rust",
  ".kt": "Kotlin",
  ".c": "C",
  ".h": "C/C++",
  ".cpp": "C++",
  ".cc": "C++",
  ".cs": "C#",
  ".php": "PHP",
  ".swift": "Swift",
  ".scala": "Scala",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".vue": "Vue",
  ".svelte": "Svelte",
};

/** `.java (Java, 3 files)` for each changed language no grammar here parses. */
function unsupportedIn(files: readonly string[], python: boolean): string[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const extension = extname(file).toLowerCase();
    if (UNSUPPORTED[extension] && familyOf(file, python) === null) counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return [...counts].sort().map(([extension, n]) => `${extension} (${UNSUPPORTED[extension]}, ${n} file${n === 1 ? "" : "s"})`);
}

const languageOfFile = (file: string): LspLanguage | undefined => LANGUAGE_OF[extname(file).toLowerCase()];

/** What a resolver counts per language: names asked, answered with one place in the repository, and proved external. */
export type ResolverTally = { asked: number; resolved: number; external: number };

/** A file a server answered with that is outside the repository: `../` up from the root, or absolute on another drive. */
const isExternalPath = (file: string) => file.startsWith("..") || isAbsolute(file);

/**
 * The language servers see a line as 1-based and a column as a 0-based UTF-16 code unit. The index records each
 * reference's column in UTF-16 code units, so the column goes through unchanged.
 */
export function resolverOf(clients: Map<LspLanguage, LanguageServerClient>, tally?: Map<LspLanguage, ResolverTally>): Resolver {
  return {
    async definition(file, line, col): Promise<ResolveResult> {
      const language = languageOfFile(file);
      const client = language ? clients.get(language) : undefined;
      if (!client) return null;
      const counts = tally?.get(language!);
      if (counts) counts.asked++;
      const found = await client.definition(file, line, col);
      if (!found || found.length === 0) return null;
      const local = found.filter((l) => !isExternalPath(l.file));
      if (local.length === 0) {
        if (counts) counts.external++;
        return { kind: "external" };
      }
      if (local.length !== 1) return null;
      if (counts) counts.resolved++;
      return { kind: "local", loc: { file: local[0]!.file, line: local[0]!.line, col: local[0]!.character } };
    },
    async implementation(file, line, col) {
      const language = languageOfFile(file);
      const client = language ? clients.get(language) : undefined;
      if (!client?.implementation) return [];
      const found = await client.implementation(file, line, col);
      if (!found || found.length === 0) return [];
      return found
        .filter((l) => !isExternalPath(l.file) && !isTestFile(l.file))
        .slice(0, 2)
        .map((l) => ({ file: l.file, line: l.line, col: l.character }));
    },
  };
}

/**
 * The context graph of a whole change, rendered, with its log line. Never throws: a failure is `{ skipped }` and the
 * review goes on without a graph. The language servers it starts are shut down before it returns.
 */
export async function runContextGraph(input: ContextGraphRunInput): Promise<ContextGraphRun> {
  const now = input.now ?? Date.now;
  const clients = new Map<LspLanguage, LanguageServerClient>();
  try {
    const listed = trackedFiles(input.repoDir, input.git ?? spawnGit);
    if ("failed" in listed) return { skipped: listed.failed };

    const plus = input.plus === true;
    const changedFiles = input.files.map((f) => f.filename);
    const families = new Set(changedFiles.map((f) => familyOf(f, plus)).filter((f): f is Family => f !== null));
    const reasons: string[] = [];
    const unsupported = unsupportedIn(changedFiles, plus);
    if (unsupported.length > 0) reasons.push(`no grammar for ${unsupported.join(", ")}: nothing of these files is in the outline`);
    if (families.size === 0) {
      reasons.push("empty: no changed file is in a supported language");
      const empty: ContextGraph = {
        head: input.head,
        pr: input.pr ?? null,
        symbols: [],
        symbolsOmitted: 0,
        omittedFiles: [],
        removed: [],
        notes: [],
      };
      const json = JSON.stringify(
        {
          head: input.head,
          pr: input.pr ?? null,
          budgetBytes: input.budgetBytes,
          bytes: 0,
          truncated: false,
          indexMs: 0,
          graphMs: 0,
          lsp: "off",
          graph: empty,
        },
        null,
        2,
      );
      return {
        block: "",
        json,
        line: "context graph: 0 symbol(s), index 0 ms (0 files), graph 0 ms, lsp off, 0 bytes",
        graph: empty,
        coveredFiles: new Set(),
        reasons,
      };
    }
    const indexStarted = now();
    const changedSet = new Set(changedFiles);
    const candidates = indexableFiles(listed.files, changedFiles).filter((file) => {
      if (families.has("typescript") && isModuleConfig(file)) return true;
      const family = familyOf(file, plus);
      return family !== null && families.has(family) && (changedSet.has(file) || !(family === "python" && GENERATED_PYTHON.test(file)));
    });
    // `plus`: the change's own files are read first and whatever the clock says, since its symbols come from them.
    if (plus) candidates.sort((a, b) => Number(changedSet.has(b)) - Number(changedSet.has(a)));
    const index = await buildIndex(input.repoDir, candidates, {
      now,
      ...(input.indexBudgetMs !== undefined ? { timeBudgetMs: input.indexBudgetMs } : {}),
      ...(plus ? { python: true, typeRefs: true, keep: changedSet } : {}),
    });
    const indexMs = now() - indexStarted;
    if (index.failures.length > 0 && index.parsed === 0) return { skipped: `the syntax index failed: ${index.failures[0]}` };

    const wantedFiles = new Map<LspLanguage, number>();
    const serversAllowed = input.lsp === "on" || (input.lsp === "auto" && input.local === true);
    for (const f of input.files) {
      const language = f.patch ? languageOfFile(f.filename) : undefined;
      if (language) wantedFiles.set(language, (wantedFiles.get(language) ?? 0) + 1);
    }
    const wanted = serversAllowed ? [...wantedFiles.keys()] : [];
    const start = input.startServer ?? ((language, root, touchedFiles) => startLanguageServer({ language, root, touchedFiles }));
    const touchedFiles = input.files.map((f) => f.filename);
    const lspNotes: string[] = [];
    const tally = new Map<LspLanguage, ResolverTally>();
    await Promise.all(
      wanted.map(async (language) => {
        const result = await start(language, input.repoDir, touchedFiles).catch(
          (error) => ({ client: null, reason: String(error) }) as StartResult,
        );
        if (result.client) {
          clients.set(language, result.client);
          tally.set(language, { asked: 0, resolved: 0, external: 0 });
        } else {
          lspNotes.push(/not found/.test(result.reason) ? `not found: ${result.reason}` : `not started: ${result.reason}`);
        }
      }),
    );
    const graphStarted = now();
    const graph = await buildContextGraph({
      index,
      ...(plus ? { plus } : {}),
      diff: input.files.filter((f) => f.patch).map((f) => ({ file: f.filename, patch: f.patch! })),
      readFile: (file) => readHeadLines(input.repoDir, file),
      ...(clients.size > 0 ? { resolver: resolverOf(clients, tally) } : {}),
      head: input.head,
      ...(input.pr ? { pr: input.pr } : {}),
    });
    const graphMs = now() - graphStarted;
    for (const [language, client] of clients) {
      const counts = tally.get(language)!;
      const stats = client.stats;
      let note = `started ${binaryOf(client)} in ${stats.startMs} ms, answered ${counts.resolved} local + ${counts.external} external of ${counts.asked} ambiguous name(s)`;
      if (stats.errors > 0 || stats.timeouts > 0) {
        note += `, ${stats.errors} errors, ${stats.timeouts} timeouts`;
        if (stats.lastError) note += ` (${stats.lastError})`;
      }
      if (stats.gaveUp) note += `, gave up after ${MAX_CONSECUTIVE_TIMEOUTS} timeouts`;
      if (stats.diagnostic) note += ` (${stats.diagnostic})`;
      lspNotes.push(note);
    }
    const lspText =
      lspNotes.length > 0 ? lspNotes.sort().join("; ") : input.lsp === "auto" && !serversAllowed ? "off (auto: not a local review)" : "off";

    const rendered =
      graph.symbols.length + graph.removed.length > 0
        ? renderContextGraphWithMeta(graph, input.budgetBytes, { callersLast: plus })
        : { text: "", coveredFiles: new Set<string>() };
    const block = rendered.text;
    // A Python caller the outline does not resolve is one the evidence search can still find, so it keeps searching.
    const coveredFiles = plus ? new Set([...rendered.coveredFiles].filter((f) => !f.endsWith(".py"))) : rendered.coveredFiles;
    const bytes = Buffer.byteLength(block);
    const truncated = block.includes("(trimmed to fit ");
    const json = JSON.stringify(
      { head: input.head, pr: input.pr ?? null, budgetBytes: input.budgetBytes, bytes, truncated, indexMs, graphMs, lsp: lspText, graph },
      null,
      2,
    );
    const line = `context graph: ${graph.symbols.length} symbol(s), index ${indexMs} ms (${index.parsed} files), graph ${graphMs} ms, lsp ${lspText}, ${bytes} bytes${truncated ? ", truncated" : ""}`;
    if (index.truncated) {
      reasons.push(
        `cut: the index time budget was reached with ${index.unindexed} file(s) left unread; callers and definitions in them are missing`,
      );
    }
    const notRead = index.skipped.filter((s) => changedSet.has(s.file));
    if (notRead.length > 0) reasons.push(`changed file(s) not indexed: ${notRead.map((s) => `${s.file} (${s.reason})`).join(", ")}`);
    if (families.size > 0 && block === "") reasons.push("empty: no changed line is inside a definition");
    const note = /^\(trimmed to fit .*\)$/m.exec(block)?.[0];
    if (note) reasons.push(`cut: the outline was ${note.slice(1, -1)}`);
    if (graph.symbolsOmitted > 0) reasons.push(`cut: ${graph.symbolsOmitted} changed symbol(s) past the symbol cap`);
    for (const [language, files] of [...wantedFiles]) {
      if (!clients.has(language) && serversAllowed)
        reasons.push(`no ${language} language server: ambiguous names in ${files} changed file(s) stay ambiguous`);
    }
    return { block, json, line, graph, coveredFiles, reasons };
  } catch (error) {
    return { skipped: String((error as Error)?.message ?? error) };
  } finally {
    await Promise.all([...clients.values()].map((c) => c.shutdown().catch(() => {})));
  }
}

const binaryOf = (client: LanguageServerClient) => client.command.split("/").pop() ?? client.command;
