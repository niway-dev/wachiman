#!/usr/bin/env bun
/**
 * Installs the pinned `typescript-language-server` for the context graph, for CI (`context_lsp: "on"`) and for
 * anyone who wants it without `wachiman lsp install`. Prints what it does.
 *
 *   bun --no-env-file --config=bunfig.toml src/install-ts-lsp.ts
 *
 * Exit 0 always: a usable server is there, or the install failed and the review then runs on tree-sitter alone
 * (the failure is a warning annotation in Actions). Where it installs: `<Wachiman home>/tools/lsp`
 * (`WACHIMAN_HOME`, else `~/.wachiman`), outside every checkout. On success in Actions it writes
 * `installed=true` to `$GITHUB_OUTPUT`, which is what lets the workflow cache the directory only after a good install.
 */
import { appendFileSync } from "node:fs";
import { ensureTypeScriptLsp } from "./context-graph/lsp/install";

const { ok, result } = ensureTypeScriptLsp(process.env, (line) => console.log(line));
if (!ok) console.log(`::warning title=typescript-lsp::${result.reason}`);
else if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "installed=true\n");
process.exit(0);
