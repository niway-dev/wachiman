/**
 * Where the context graph finds its language servers, and the one installer for them (docs/features/context-graph-lsp.md).
 *
 * `typescript-language-server` is looked for on the `PATH` first, then in `<WACHIMAN_HOME>/tools/lsp`, a directory
 * outside every repository. It is put there only by an explicit command (`wachiman lsp install`) or an explicit CI
 * input (`context_lsp: "on"`), never during a review: a review reads the checkout and never installs anything.
 * `gopls` is a Go binary tied to the local toolchain and is only ever looked up on the `PATH`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../../accounts/config";
import { UsageError } from "../../config";
import type { LspLanguage } from "./client";

export const TS_LSP_VERSION = "4.3.3";
export const TS_VERSION = "5.8.3";

const BINARIES: Record<LspLanguage, string> = { go: "gopls", typescript: "typescript-language-server" };

export type LspSource = "path" | "managed";
export type ResolvedLsp = { path: string; source: LspSource };
export type InstallLspResult =
  | { status: "already-installed"; path: string; tsserver: string }
  | { status: "installed"; path: string; tsserver: string }
  | { status: "failed"; reason: string };
export type EnsureLspOutcome =
  | { ok: true; result: { status: "already-installed" | "installed"; path: string; tsserver: string } }
  | { ok: false; result: { status: "failed"; reason: string } };

export interface ResolveLspDeps {
  which?: (binary: string, pathEnv: string) => string | null;
  exists?: (path: string) => boolean;
  platform?: string;
}

export interface InstallLspDeps {
  bunPath?: string;
  platform?: string;
  exists?: (path: string) => boolean;
  mkdir?: (path: string) => void;
  readFile?: (path: string) => string;
  writeFile?: (path: string, content: string) => void;
  spawn?: (
    bin: string,
    args: string[],
    opts: { cwd: string },
  ) => { status: number | null; stdout?: string; stderr?: string; error?: Error };
}

export const lspBinaryName = (language: LspLanguage): string => BINARIES[language];

export const managedLspDir = (home: string): string => join(home, "tools", "lsp");

/** The managed server of a language, or null for a language that has none (Go). */
export function managedLspBinary(home: string, language: LspLanguage, platform: string = process.platform): string | null {
  if (language !== "typescript") return null;
  const name = platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server";
  return join(managedLspDir(home), "node_modules", ".bin", name);
}

/** The server to run: the one on the `PATH`, else (TypeScript only) the managed one. Never throws; null when neither exists. */
export function resolveLspBinary(language: LspLanguage, env: NodeJS.ProcessEnv, deps: ResolveLspDeps = {}): ResolvedLsp | null {
  const which = deps.which ?? ((binary: string, pathEnv: string) => Bun.which(binary, { PATH: pathEnv }));
  const exists = deps.exists ?? existsSync;
  const onPath = which(BINARIES[language], env.PATH ?? "");
  if (onPath !== null) return { path: onPath, source: "path" };
  let managed: string | null;
  try {
    managed = managedLspBinary(wachimanHome(env), language, deps.platform);
  } catch (error) {
    if (error instanceof UsageError) return null;
    throw error;
  }
  return managed !== null && exists(managed) ? { path: managed, source: "managed" } : null;
}

/**
 * Installs the pinned `typescript-language-server` and `typescript` into `<WACHIMAN_HOME>/tools/lsp` with
 * `bun add --exact --ignore-scripts` (no package runs a lifecycle script). Idempotent: when the pinned versions
 * and both files are already there, nothing is spawned. Never throws; a failure comes back as `{ ok: false }`.
 */
export function ensureTypeScriptLsp(env: NodeJS.ProcessEnv, log?: (line: string) => void, deps: InstallLspDeps = {}): EnsureLspOutcome {
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const mkdir = deps.mkdir ?? ((path: string) => void mkdirSync(path, { recursive: true }));
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const writeFile = deps.writeFile ?? ((path: string, content: string) => writeFileSync(path, content, "utf8"));
  const spawn =
    deps.spawn ??
    ((bin: string, args: string[], opts: { cwd: string }) => spawnSync(bin, args, { cwd: opts.cwd, encoding: "utf8", timeout: 120_000 }));
  let home: string;
  try {
    home = wachimanHome(env);
  } catch (error) {
    if (error instanceof UsageError) return { ok: false, result: { status: "failed", reason: error.message } };
    throw error;
  }
  const dir = managedLspDir(home);
  const bin = managedLspBinary(home, "typescript", platform)!;
  const tsserver = join(dir, "node_modules", "typescript", "lib", "tsserver.js");
  const pkgPath = join(dir, "package.json");

  let pkgValid = false;
  if (exists(pkgPath)) {
    try {
      const pkg = JSON.parse(readFile(pkgPath)) as { dependencies?: Record<string, string> } | null;
      // Only a JSON object is a package.json to keep; `null`, an array or a string is rewritten below.
      if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("not a package.json object");
      pkgValid = true;
      if (
        exists(bin) &&
        exists(tsserver) &&
        pkg.dependencies?.["typescript-language-server"] === TS_LSP_VERSION &&
        pkg.dependencies?.["typescript"] === TS_VERSION
      ) {
        log?.(`typescript-language-server ${TS_LSP_VERSION} already installed at ${bin}`);
        return { ok: true, result: { status: "already-installed", path: bin, tsserver } };
      }
    } catch {
      // a package.json that does not parse, or is not an object, is rewritten below
    }
  }

  try {
    mkdir(dir);
    if (!pkgValid) writeFile(pkgPath, `${JSON.stringify({ private: true })}\n`);
    log?.(`installing typescript-language-server@${TS_LSP_VERSION} into ${dir}`);
    const out = spawn(
      deps.bunPath ?? process.execPath,
      ["add", "--exact", "--ignore-scripts", `typescript-language-server@${TS_LSP_VERSION}`, `typescript@${TS_VERSION}`],
      { cwd: dir },
    );
    if (out.error || out.status !== 0 || !exists(bin) || !exists(tsserver)) {
      const reason =
        out.error?.message ||
        out.stderr?.trim() ||
        (out.status !== 0 ? `bun add exited with status ${out.status}` : "installed files missing after bun add");
      log?.(`typescript-language-server install failed: ${reason}`);
      return { ok: false, result: { status: "failed", reason } };
    }
    log?.(`installed typescript-language-server@${TS_LSP_VERSION} at ${bin}`);
    return { ok: true, result: { status: "installed", path: bin, tsserver } };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log?.(`typescript-language-server install failed: ${reason}`);
    return { ok: false, result: { status: "failed", reason } };
  }
}
