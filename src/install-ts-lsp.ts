#!/usr/bin/env bun
/**
 * Installs the pinned `typescript-language-server` for the context graph, for CI (`context_lsp: "on"`) and for
 * anyone who wants it without `wachiman lsp install`. Prints what it does.
 *
 *   bun --no-env-file --config=bunfig.toml src/install-ts-lsp.ts
 *
 * Exit 0 always: a usable server is there, or the install failed and the review then runs on tree-sitter alone
 * (the failure is a warning annotation in Actions). Where it installs: `<Wachiman home>/tools/lsp`
 * (`WACHIMAN_HOME`, else `~/.wachiman`), outside every checkout.
 */
import { ensureTypeScriptLsp } from "./context-graph/lsp/install";

const { ok, result } = ensureTypeScriptLsp(process.env, (line) => console.log(line));
if (!ok) console.log(`::warning title=typescript-lsp::${result.reason}`);
process.exit(0);
