import { extname } from "node:path";
import { readHeadLines, spawnGit, type GitRunner } from "../evidence.ts";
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
import { renderContextGraph } from "./render.ts";
import type { Loc, Resolver } from "./resolve.ts";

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
   * the checkout is a pull request's content, and a server can run code from it (ADR 0074 decision 3).
   */
  local?: boolean;
  git?: GitRunner;
  now?: () => number;
  /** Swapped in tests. */
  startServer?: (language: LspLanguage, root: string) => Promise<StartResult>;
};

export type ContextGraphRun =
  | {
      /** The rendered outline, or empty when the change touches no symbol the index knows. */
      block: string;
      /** What `context-graph.json` holds. */
      json: string;
      /** The graph itself, for what plans from its edges (the batches). */
      graph: ContextGraph;
      /** The one log line. */
      line: string;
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

/** The grammar family of a file: TypeScript, TSX and JavaScript share one, Go is its own. `null` when no grammar parses it. */
const familyOf = (file: string): "go" | "typescript" | null => {
  const name = languageFor(file);
  return name === null ? null : name === "go" ? "go" : "typescript";
};

const languageOfFile = (file: string): LspLanguage | undefined => LANGUAGE_OF[extname(file).toLowerCase()];

/**
 * The language servers see a line as 1-based and a column as a 0-based UTF-16 code unit. The index records each
 * reference's column in UTF-16 code units, so the column goes through unchanged.
 */
export function resolverOf(
  clients: Map<LspLanguage, LanguageServerClient>,
  tally?: Map<LspLanguage, { asked: number; resolved: number }>,
): Resolver {
  return {
    async definition(file, line, col): Promise<Loc | null> {
      const language = languageOfFile(file);
      const client = language ? clients.get(language) : undefined;
      if (!client) return null;
      const counts = tally?.get(language!);
      if (counts) counts.asked++;
      const found = await client.definition(file, line, col);
      if (!found || found.length !== 1) return null;
      if (counts) counts.resolved++;
      return { file: found[0]!.file, line: found[0]!.line, col: found[0]!.character };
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

    const families = new Set(input.files.map((f) => familyOf(f.filename)).filter((f): f is "go" | "typescript" => f !== null));
    const indexStarted = now();
    const index = await buildIndex(
      input.repoDir,
      indexableFiles(
        listed.files,
        input.files.map((f) => f.filename),
      ).filter((file) => (families.has("typescript") && isModuleConfig(file)) || families.has(familyOf(file)!)),
      { now },
    );
    const indexMs = now() - indexStarted;
    if (index.failures.length > 0 && index.parsed === 0) return { skipped: `the syntax index failed: ${index.failures[0]}` };

    const wanted = new Set<LspLanguage>();
    const serversAllowed = input.lsp === "on" || (input.lsp === "auto" && input.local === true);
    if (serversAllowed) {
      for (const f of input.files) {
        const language = f.patch ? languageOfFile(f.filename) : undefined;
        if (language) wanted.add(language);
      }
    }
    const start = input.startServer ?? ((language, root) => startLanguageServer({ language, root }));
    const lspNotes: string[] = [];
    const tally = new Map<LspLanguage, { asked: number; resolved: number }>();
    await Promise.all(
      [...wanted].map(async (language) => {
        const result = await start(language, input.repoDir).catch((error) => ({ client: null, reason: String(error) }) as StartResult);
        if (result.client) {
          clients.set(language, result.client);
          tally.set(language, { asked: 0, resolved: 0 });
        } else {
          lspNotes.push(/not found/.test(result.reason) ? `not found: ${result.reason}` : `not started: ${result.reason}`);
        }
      }),
    );
    const graphStarted = now();
    const graph = await buildContextGraph({
      index,
      diff: input.files.filter((f) => f.patch).map((f) => ({ file: f.filename, patch: f.patch! })),
      readFile: (file) => readHeadLines(input.repoDir, file),
      ...(clients.size > 0 ? { resolver: resolverOf(clients, tally) } : {}),
      head: input.head,
      ...(input.pr ? { pr: input.pr } : {}),
    });
    const graphMs = now() - graphStarted;
    for (const [language, client] of clients) {
      const counts = tally.get(language)!;
      let note = `started ${binaryOf(client)} in ${client.stats.startMs} ms, answered ${counts.resolved} of ${counts.asked} ambiguous name(s) with one location`;
      if (client.stats.gaveUp) note += `, gave up after ${MAX_CONSECUTIVE_TIMEOUTS} timeouts`;
      lspNotes.push(note);
    }
    const lspText =
      lspNotes.length > 0 ? lspNotes.sort().join("; ") : input.lsp === "auto" && !serversAllowed ? "off (auto: not a local review)" : "off";

    const block = graph.symbols.length + graph.removed.length > 0 ? renderContextGraph(graph, input.budgetBytes) : "";
    const bytes = Buffer.byteLength(block);
    const truncated = block.includes("(trimmed to fit ");
    const json = JSON.stringify(
      { head: input.head, pr: input.pr ?? null, budgetBytes: input.budgetBytes, bytes, truncated, indexMs, graphMs, lsp: lspText, graph },
      null,
      2,
    );
    const line = `context graph: ${graph.symbols.length} symbol(s), index ${indexMs} ms (${index.parsed} files), graph ${graphMs} ms, lsp ${lspText}, ${bytes} bytes${truncated ? ", truncated" : ""}`;
    return { block, json, line, graph };
  } catch (error) {
    return { skipped: String((error as Error)?.message ?? error) };
  } finally {
    await Promise.all([...clients.values()].map((c) => c.shutdown().catch(() => {})));
  }
}

const binaryOf = (client: LanguageServerClient) => client.command.split("/").pop() ?? client.command;
