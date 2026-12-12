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

    const families = new Set(input.files.map((f) => familyOf(f.filename)).filter((f): f is "go" | "typescript" => f !== null));
    if (families.size === 0) {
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
      };
    }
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
    const start = input.startServer ?? ((language, root, touchedFiles) => startLanguageServer({ language, root, touchedFiles }));
    const touchedFiles = input.files.map((f) => f.filename);
    const lspNotes: string[] = [];
    const tally = new Map<LspLanguage, ResolverTally>();
    await Promise.all(
      [...wanted].map(async (language) => {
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
        ? renderContextGraphWithMeta(graph, input.budgetBytes)
        : { text: "", coveredFiles: new Set<string>() };
    const block = rendered.text;
    const bytes = Buffer.byteLength(block);
    const truncated = block.includes("(trimmed to fit ");
    const json = JSON.stringify(
      { head: input.head, pr: input.pr ?? null, budgetBytes: input.budgetBytes, bytes, truncated, indexMs, graphMs, lsp: lspText, graph },
      null,
      2,
    );
    const line = `context graph: ${graph.symbols.length} symbol(s), index ${indexMs} ms (${index.parsed} files), graph ${graphMs} ms, lsp ${lspText}, ${bytes} bytes${truncated ? ", truncated" : ""}`;
    return { block, json, line, graph, coveredFiles: rendered.coveredFiles };
  } catch (error) {
    return { skipped: String((error as Error)?.message ?? error) };
  } finally {
    await Promise.all([...clients.values()].map((c) => c.shutdown().catch(() => {})));
  }
}

const binaryOf = (client: LanguageServerClient) => client.command.split("/").pop() ?? client.command;
