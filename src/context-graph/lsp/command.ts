/**
 * `wachiman lsp status|install`: where the context graph finds its language servers, and the one command that
 * installs one. `status` reads the `PATH` and the managed directory and makes no request; `install` is the only
 * thing besides the CI step that puts `typescript-language-server` on disk, and a review never does.
 */
import { wachimanHome } from "../../accounts/config";
import { UsageError } from "../../config";
import { ensureTypeScriptLsp, lspBinaryName, resolveLspBinary } from "./install";

export const lspUsage = "wachiman lsp <status|install>";

export type LspCommand = { kind: "status" } | { kind: "install" } | { help: true };

export interface LspIo {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
}

export interface LspCommandDeps {
  resolve?: typeof resolveLspBinary;
  install?: typeof ensureTypeScriptLsp;
}

export function parseLspArgs(argv: readonly string[]): LspCommand {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") return { help: true };
  if (argv.length === 1 && argv[0] === "status") return { kind: "status" };
  if (argv.length === 1 && argv[0] === "install") return { kind: "install" };
  throw new UsageError(`wachiman lsp takes \`status\` or \`install\`, got ${argv.map((a) => `"${a}"`).join(" ")}.`);
}

export function runLsp(cmd: Exclude<LspCommand, { help: true }>, env: NodeJS.ProcessEnv, io: LspIo, deps: LspCommandDeps = {}): number {
  if (cmd.kind === "status") {
    const resolve = deps.resolve ?? resolveLspBinary;
    const ts = resolve("typescript", env);
    const go = resolve("go", env);
    const ask = "(run `wachiman lsp install`)";
    io.stdout(`${lspBinaryName("typescript")}: ${ts ? `${ts.path} (${ts.source})` : `not found ${ask}`}\n`);
    io.stdout(`${lspBinaryName("go")}: ${go ? `${go.path} (${go.source})` : "not found"}\n`);
    return 0;
  }
  // A relative WACHIMAN_HOME is a usage error (exit 2), as for every other command, not an install failure.
  wachimanHome(env);
  const install = deps.install ?? ensureTypeScriptLsp;
  const { ok, result } = install(env, (line) => io.stdout(`${line}\n`));
  if (!ok) {
    io.stderr(result.status === "failed" ? result.reason : "install failed");
    return 1;
  }
  return 0;
}
