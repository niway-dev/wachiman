import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureTypeScriptLsp,
  type InstallLspDeps,
  managedLspBinary,
  managedLspDir,
  resolveLspBinary,
  TS_LSP_VERSION,
  TS_VERSION,
} from "./install";

const HOME = "/home/wm";
const BIN = managedLspBinary(HOME, "typescript", "linux")!;
const TSSERVER = join(managedLspDir(HOME), "node_modules", "typescript", "lib", "tsserver.js");
const PKG = join(managedLspDir(HOME), "package.json");
const PINNED = JSON.stringify({ dependencies: { "typescript-language-server": TS_LSP_VERSION, typescript: TS_VERSION } });

describe("managed paths", () => {
  test("the managed directory is <home>/tools/lsp and only TypeScript has a managed binary", () => {
    expect(managedLspDir(HOME)).toBe(join(HOME, "tools", "lsp"));
    expect(BIN).toBe(join(HOME, "tools", "lsp", "node_modules", ".bin", "typescript-language-server"));
    expect(managedLspBinary(HOME, "typescript", "win32")).toEndWith("typescript-language-server.cmd");
    expect(managedLspBinary(HOME, "go")).toBeNull();
  });
});

describe("resolveLspBinary", () => {
  test("resolveLspBinary prefers PATH, falls back to managed dir, and handles invalid WACHIMAN_HOME", () => {
    const env = { PATH: "/usr/bin", WACHIMAN_HOME: HOME };
    const onPath = (b: string) => `/usr/bin/${b}`;
    const present = new Set([BIN]);
    const exists = (p: string) => present.has(p);
    // PATH wins when both exist.
    expect(resolveLspBinary("typescript", env, { which: onPath, exists, platform: "linux" })).toEqual({
      path: "/usr/bin/typescript-language-server",
      source: "path",
    });
    // Managed copy when PATH lacks it.
    expect(resolveLspBinary("typescript", env, { which: () => null, exists, platform: "linux" })).toEqual({ path: BIN, source: "managed" });
    // Nothing installed.
    expect(resolveLspBinary("typescript", env, { which: () => null, exists: () => false, platform: "linux" })).toBeNull();
    // Go has no managed binary, even if a file sits at the TypeScript path.
    expect(resolveLspBinary("go", env, { which: () => null, exists: () => true, platform: "linux" })).toBeNull();
    // A relative WACHIMAN_HOME is treated as no managed directory and does not throw.
    expect(
      resolveLspBinary("typescript", { PATH: "", WACHIMAN_HOME: "relative/home" }, { which: () => null, exists: () => true }),
    ).toBeNull();
  });
});

type Fake = { files: Map<string, string>; spawned: { bin: string; args: string[]; cwd: string }[]; deps: InstallLspDeps; made: string[] };

function fake(opts: { files?: Record<string, string>; spawn?: InstallLspDeps["spawn"]; createOnSpawn?: boolean } = {}): Fake {
  const files = new Map(Object.entries(opts.files ?? {}));
  const spawned: Fake["spawned"] = [];
  const made: string[] = [];
  const deps: InstallLspDeps = {
    bunPath: "/bun",
    platform: "linux",
    exists: (p) => files.has(p),
    mkdir: (p) => void made.push(p),
    readFile: (p) => files.get(p) ?? "",
    writeFile: (p, c) => void files.set(p, c),
    spawn:
      opts.spawn ??
      ((bin, args, o) => {
        spawned.push({ bin, args, cwd: o.cwd });
        if (opts.createOnSpawn !== false) {
          files.set(BIN, "");
          files.set(TSSERVER, "");
        }
        return { status: 0 };
      }),
  };
  return { files, spawned, deps, made };
}

describe("ensureTypeScriptLsp", () => {
  const env = { WACHIMAN_HOME: HOME };

  test("spawns bun add with exact pins and no scripts in <home>/tools/lsp, and reports the installed paths", () => {
    const f = fake();
    const lines: string[] = [];
    const out = ensureTypeScriptLsp(env, (l) => lines.push(l), f.deps);
    expect(out).toEqual({ ok: true, result: { status: "installed", path: BIN, tsserver: TSSERVER } });
    expect(f.spawned).toEqual([
      {
        bin: "/bun",
        args: ["add", "--exact", "--ignore-scripts", `typescript-language-server@${TS_LSP_VERSION}`, `typescript@${TS_VERSION}`],
        cwd: managedLspDir(HOME),
      },
    ]);
    expect(f.made).toEqual([managedLspDir(HOME)]);
    expect(JSON.parse(f.files.get(PKG)!)).toEqual({ private: true });
    expect(lines.join("\n")).toContain("installed typescript-language-server@4.3.3");
  });

  test("skips spawning when the pinned versions, the binary and tsserver.js are already there", () => {
    const f = fake({ files: { [PKG]: PINNED, [BIN]: "", [TSSERVER]: "" } });
    const out = ensureTypeScriptLsp(env, undefined, f.deps);
    expect(out).toEqual({ ok: true, result: { status: "already-installed", path: BIN, tsserver: TSSERVER } });
    expect(f.spawned).toEqual([]);
  });

  test("reinstalls when the recorded versions differ, and keeps a valid package.json", () => {
    const old = JSON.stringify({ dependencies: { "typescript-language-server": "4.0.0", typescript: TS_VERSION } });
    const f = fake({ files: { [PKG]: old, [BIN]: "", [TSSERVER]: "" } });
    const out = ensureTypeScriptLsp(env, undefined, f.deps);
    expect(out.ok).toBe(true);
    expect(f.spawned).toHaveLength(1);
    expect(f.files.get(PKG)).toBe(old);
  });

  test("repairs a package.json that does not parse before installing", () => {
    const f = fake({ files: { [PKG]: "{not json", [BIN]: "", [TSSERVER]: "" } });
    ensureTypeScriptLsp(env, undefined, f.deps);
    expect(JSON.parse(f.files.get(PKG)!)).toEqual({ private: true });
    expect(f.spawned).toHaveLength(1);
  });

  test("repairs a package.json that parses but is not an object (null, an array, a string)", () => {
    for (const content of ["null", "[]", '"x"', "7"]) {
      const f = fake({ files: { [PKG]: content, [BIN]: "", [TSSERVER]: "" } });
      expect(ensureTypeScriptLsp(env, undefined, f.deps).ok).toBe(true);
      expect(JSON.parse(f.files.get(PKG)!)).toEqual({ private: true });
      expect(f.spawned).toHaveLength(1);
    }
  });

  test("a non-zero exit comes back as a failure with the stderr as the reason, and does not throw", () => {
    const f = fake({ spawn: () => ({ status: 1, stderr: "  error: network down\n" }) });
    const lines: string[] = [];
    const out = ensureTypeScriptLsp(env, (l) => lines.push(l), f.deps);
    expect(out).toEqual({ ok: false, result: { status: "failed", reason: "error: network down" } });
    expect(lines.at(-1)).toBe("typescript-language-server install failed: error: network down");
  });

  test("a spawn error, an exit with no message and missing files each fail with a reason", () => {
    expect(ensureTypeScriptLsp(env, undefined, fake({ spawn: () => ({ status: null, error: new Error("ENOENT bun") }) }).deps)).toEqual({
      ok: false,
      result: { status: "failed", reason: "ENOENT bun" },
    });
    expect(ensureTypeScriptLsp(env, undefined, fake({ spawn: () => ({ status: 3 }) }).deps)).toEqual({
      ok: false,
      result: { status: "failed", reason: "bun add exited with status 3" },
    });
    expect(ensureTypeScriptLsp(env, undefined, fake({ createOnSpawn: false }).deps)).toEqual({
      ok: false,
      result: { status: "failed", reason: "installed files missing after bun add" },
    });
  });

  test("a relative WACHIMAN_HOME fails without spawning", () => {
    const f = fake();
    const out = ensureTypeScriptLsp({ WACHIMAN_HOME: "relative" }, undefined, f.deps);
    expect(out.ok).toBe(false);
    expect(f.spawned).toEqual([]);
  });

  test("with the default filesystem, a failing spawn leaves a private package.json in the managed directory only", () => {
    const home = mkdtempSync(join(tmpdir(), "wm-lsp-"));
    try {
      const out = ensureTypeScriptLsp({ WACHIMAN_HOME: home }, undefined, { spawn: () => ({ status: 1, stderr: "boom" }) });
      expect(out).toEqual({ ok: false, result: { status: "failed", reason: "boom" } });
      expect(Bun.file(join(home, "tools", "lsp", "package.json")).size).toBeGreaterThan(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
