import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../../config";
import { type LspIo, parseLspArgs, runLsp } from "./command";
import type { EnsureLspOutcome, ResolvedLsp } from "./install";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  const sink: LspIo = { stdout: (t) => void out.push(t), stderr: (l) => void err.push(l) };
  return { sink, out: () => out.join(""), err: () => err.join("\n") };
}

describe("parseLspArgs", () => {
  test("empty args and --help or -h ask for help", () => {
    expect(parseLspArgs([])).toEqual({ help: true });
    expect(parseLspArgs(["--help"])).toEqual({ help: true });
    expect(parseLspArgs(["-h"])).toEqual({ help: true });
  });

  test("status and install parse", () => {
    expect(parseLspArgs(["status"])).toEqual({ kind: "status" });
    expect(parseLspArgs(["install"])).toEqual({ kind: "install" });
  });

  test("an unknown subcommand or extra argument is a usage error that names both subcommands", () => {
    for (const argv of [["bogus"], ["status", "--json"], ["install", "now"]]) {
      expect(() => parseLspArgs(argv)).toThrow(UsageError);
    }
    expect(() => parseLspArgs(["bogus"])).toThrow(/status.*install/);
  });
});

describe("runLsp status", () => {
  test("prints where each server is found, with its source, and exits 0", () => {
    const resolve = (language: string): ResolvedLsp | null =>
      language === "typescript"
        ? { path: "/w/tools/lsp/node_modules/.bin/typescript-language-server", source: "managed" }
        : { path: "/usr/bin/gopls", source: "path" };
    const sink = io();
    expect(runLsp({ kind: "status" }, {}, sink.sink, { resolve: resolve as never })).toBe(0);
    expect(sink.out()).toBe(
      "typescript-language-server: /w/tools/lsp/node_modules/.bin/typescript-language-server (managed)\ngopls: /usr/bin/gopls (path)\n",
    );
  });

  test("names the install command when TypeScript is missing and still exits 0", () => {
    const sink = io();
    expect(runLsp({ kind: "status" }, {}, sink.sink, { resolve: () => null })).toBe(0);
    expect(sink.out()).toBe("typescript-language-server: not found (run `wachiman lsp install`)\ngopls: not found\n");
  });
});

describe("runLsp install", () => {
  test("forwards the installer's lines to stdout and exits 0", () => {
    const sink = io();
    const install = (_env: NodeJS.ProcessEnv, log?: (l: string) => void): EnsureLspOutcome => {
      log?.("installing typescript-language-server@4.3.3 into /w/tools/lsp");
      return { ok: true, result: { status: "installed", path: "/p", tsserver: "/t" } };
    };
    expect(runLsp({ kind: "install" }, {}, sink.sink, { install })).toBe(0);
    expect(sink.out()).toBe("installing typescript-language-server@4.3.3 into /w/tools/lsp\n");
    expect(sink.err()).toBe("");
  });

  test("a relative WACHIMAN_HOME is a usage error before anything is installed", () => {
    const sink = io();
    let called = false;
    const install = (): EnsureLspOutcome => {
      called = true;
      return { ok: true, result: { status: "installed", path: "/p", tsserver: "/t" } };
    };
    expect(() => runLsp({ kind: "install" }, { WACHIMAN_HOME: "relative" }, sink.sink, { install })).toThrow(UsageError);
    expect(called).toBe(false);
  });

  test("a failed install writes the reason to stderr and exits 1", () => {
    const sink = io();
    const install = (): EnsureLspOutcome => ({ ok: false, result: { status: "failed", reason: "network down" } });
    expect(runLsp({ kind: "install" }, {}, sink.sink, { install })).toBe(1);
    expect(sink.err()).toBe("network down");
  });
});

describe("wachiman lsp on the command line", () => {
  const cli = join(import.meta.dir, "..", "..", "cli.ts");
  const run = (args: string[], home: string) => {
    const out = Bun.spawnSync([process.execPath, cli, ...args], { env: { PATH: "", WACHIMAN_HOME: home } });
    return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
  };

  test("status prints the server lines, --help prints the page, and an unknown subcommand exits 2", () => {
    const home = mkdtempSync(join(tmpdir(), "wm-lsp-cli-"));
    try {
      const status = run(["lsp", "status"], home);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain("typescript-language-server: not found (run `wachiman lsp install`)");
      expect(status.stdout).toContain("gopls: not found");
      const help = run(["lsp", "--help"], home);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("wachiman lsp <status|install>");
      expect(run(["lsp", "bogus"], home).code).toBe(2);
      expect(run(["lsp", "install"], "relative/home").code).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
