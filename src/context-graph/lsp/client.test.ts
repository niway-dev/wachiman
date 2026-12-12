import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  type LanguageServerClient,
  cachedGoToolchain,
  compareGoVersion,
  goWorkspaceRoots,
  languageServerEnv,
  requiredGoVersion,
  startLanguageServer,
} from "./client";

const FIXTURE = join(import.meta.dir, "fake-language-server.fixture.ts");
const cleanup: string[] = [];
const clients: LanguageServerClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.shutdown();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-lsp-"));
  cleanup.push(dir);
  return dir;
}

function fakeTsserver(dir: string): string {
  const path = join(dir, "node_modules", "typescript", "lib", "tsserver.js");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "// trusted\n");
  return realpathSync(path);
}

function fakeBin(names: string[], vars: Record<string, string> = {}): string {
  const bin = tempDir();
  const exports = Object.entries(vars)
    .map(([key, value]) => `export ${key}='${value}'\n`)
    .join("");
  for (const name of names) {
    const path = join(bin, name);
    // The trusted TypeScript the server finds next to itself (outside any checkout).
    if (name === "typescript-language-server") fakeTsserver(bin);
    writeFileSync(path, `#!/bin/sh\n${exports}exec "${process.execPath}" "${FIXTURE}" "$@"\n`);
    chmodSync(path, 0o755);
  }
  return bin;
}

function setup(mode = "normal", names = ["gopls"]) {
  const logFile = join(tempDir(), "server.log");
  const bin = fakeBin(names, { FAKE_LSP_MODE: mode, FAKE_LSP_LOG: logFile });
  const root = tempDir();
  mkdirSync(join(root, "pkg"));
  writeFileSync(join(root, "main.go"), 'package main\n\nfunc main() { Greet("é€😀") }\n');
  writeFileSync(join(root, "web.tsx"), "export const x = 1;\n");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const log = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const received = (method: string) =>
    log()
      .filter((e) => e.received?.method === method)
      .map((e) => e.received);
  return { bin, root, env, log, received };
}

async function start(mode = "normal", opts: Partial<Parameters<typeof startLanguageServer>[0]> = {}) {
  const s = setup(mode);
  const result = await startLanguageServer({ language: "go", root: s.root, env: s.env, ...opts });
  if (result.client) clients.push(result.client);
  return { ...s, result };
}

async function waitFor(done: () => boolean, deadlineMs = 15_000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (!done()) {
    if (Date.now() > until) throw new Error("waitFor: the condition never held");
    await Bun.sleep(10);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
type Wire = ReturnType<typeof JSON.parse>;
const serverPid = (log: () => Wire[]) => log().find((e) => e.started)?.started.pid as number;

describe("a server behind a version-manager shim", () => {
  test("is started from the real file the manager names, not from the shim", async () => {
    const real = setup();
    const shims = tempDir();
    writeFileSync(join(shims, "mise"), `#!/bin/sh\necho "${join(real.bin, "gopls")}"\n`);
    chmodSync(join(shims, "mise"), 0o755);
    symlinkSync(join(shims, "mise"), join(shims, "gopls"));
    const result = await startLanguageServer({ language: "go", root: real.root, env: { ...process.env, PATH: `${shims}:/usr/bin:/bin` } });
    if (result.client) clients.push(result.client);
    expect(result.client).not.toBeNull();
    expect(result.client!.command).toBe(join(real.bin, "gopls"));
  });

  test("an asdf shim, a regular script in a shims directory, is resolved the same way", async () => {
    const real = setup();
    const shims = join(tempDir(), "shims");
    mkdirSync(shims);
    writeFileSync(join(shims, "asdf"), `#!/bin/sh\necho "${join(real.bin, "gopls")}"\n`);
    chmodSync(join(shims, "asdf"), 0o755);
    writeFileSync(join(shims, "gopls"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shims, "gopls"), 0o755);
    const result = await startLanguageServer({ language: "go", root: real.root, env: { ...process.env, PATH: `${shims}:/usr/bin:/bin` } });
    if (result.client) clients.push(result.client);
    expect(result.client).not.toBeNull();
    expect(result.client!.command).toBe(join(real.bin, "gopls"));
  });
});

describe("the environment of the server", () => {
  const secrets = {
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    GH_TOKEN: "ghp_secret",
    GITHUB_TOKEN: "ghs_secret",
    GITHUB_REPOSITORY: "o/r",
    ACTIONS_RUNTIME_TOKEN: "actions-secret",
    MY_DEPLOY_KEY: "deploy-secret",
    NODE_OPTIONS: "--require /evil.js",
    npm_config_registry: "https://evil.example",
    GOFLAGS: "-mod=mod",
    GOPROXY: "https://evil.example",
    BUN_CONFIG_REGISTRY: "https://evil.example",
  };

  async function started(language: "go" | "typescript", extra: Record<string, string> = {}) {
    const s = setup("normal", [language === "go" ? "gopls" : "typescript-language-server"]);
    const home = tempDir();
    const result = await startLanguageServer({
      language,
      root: s.root,
      env: { ...s.env, ...secrets, HOME: home, LANG: "C.UTF-8", ...extra },
    });
    if (result.client) clients.push(result.client);
    expect(result.client).not.toBeNull();
    const env = s.log().find((e) => e.started).started.env as Record<string, string>;
    return { ...s, result, env, home };
  }

  test("carries no secret and nothing that changes how the toolchain runs", async () => {
    for (const language of ["go", "typescript"] as const) {
      const { env } = await started(language);
      const text = JSON.stringify(env);
      for (const value of Object.values(secrets)) expect(text).not.toContain(value);
      for (const key of Object.keys(secrets).filter((k) => !k.startsWith("GO"))) expect(Object.keys(env)).not.toContain(key);
    }
  });

  test("HOME and TMPDIR are a fresh directory, removed at shutdown", async () => {
    const { env, home, result } = await started("typescript");
    expect(env.HOME).not.toBe(home);
    expect(env.HOME!.startsWith(tmpdir())).toBe(true);
    expect(env.TMPDIR!.startsWith(tmpdir())).toBe(true);
    expect(existsSync(env.HOME!)).toBe(true);
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.PATH).toContain("/");
    await result.client!.shutdown();
    expect(existsSync(env.HOME!)).toBe(false);
  });

  test("Go reads the existing module cache of the job instead of an empty one", async () => {
    const cache = tempDir();
    expect((await started("go", { GOMODCACHE: cache })).env.GOMODCACHE).toBe(cache);
    const gopath = tempDir();
    expect((await started("go", { GOPATH: gopath, GOMODCACHE: "" })).env.GOMODCACHE).toBe(join(gopath, "pkg", "mod"));
  });

  test("Go gets a private build cache and GOPATH, no network, the local toolchain and a read-only module graph", async () => {
    const { env } = await started("go");
    expect(env.GOTOOLCHAIN).toBe("local");
    expect(env.GOPROXY).toBe("off");
    expect(env.GOFLAGS).toBe("-mod=readonly");
    expect(env.GOWORK).toBe("off");
    for (const key of ["GOPATH", "GOCACHE"]) expect(env[key]!.startsWith(dirname(env.HOME!))).toBe(true);
    // GOMODCACHE is the exception on purpose: it reuses the job's cache (read offline), so it is not under the scratch directory.
    expect(env.GOMODCACHE!.startsWith(dirname(env.HOME!))).toBe(false);
  });

  test("Go keeps the workspace file of the root when it has one", async () => {
    const s = setup("normal", ["gopls"]);
    writeFileSync(join(s.root, "go.work"), "go 1.22\n");
    const result = await startLanguageServer({ language: "go", root: s.root, env: s.env });
    if (result.client) clients.push(result.client);
    const env = s.log().find((e) => e.started).started.env as Record<string, string>;
    expect(Object.keys(env)).not.toContain("GOWORK");
  });

  test("Go gets cgo off, so no cgo or pkg-config processing runs on the checkout", async () => {
    const { env } = await started("go");
    expect(env.CGO_ENABLED).toBe("0");
  });

  test("TypeScript gets no Go variables", async () => {
    const { env } = await started("typescript");
    expect(Object.keys(env).filter((k) => k.startsWith("GO"))).toEqual([]);
  });
});

describe("the TypeScript server and the checkout", () => {
  async function tsStart(prepare: (s: ReturnType<typeof setup>) => void = () => {}) {
    const s = setup("normal", ["typescript-language-server"]);
    prepare(s);
    const result = await startLanguageServer({ language: "typescript", root: s.root, env: s.env });
    if (result.client) clients.push(result.client);
    return { ...s, result };
  }

  test("is pinned to the trusted tsserver next to the server, with no plugins", async () => {
    const { result, received, bin } = await tsStart();
    expect(result.reason).toBeUndefined();
    const [init] = received("initialize");
    expect(init.params.initializationOptions).toEqual({
      tsserver: { path: realpathSync(join(bin, "node_modules", "typescript", "lib", "tsserver.js")) },
      plugins: [],
    });
  });

  test("never uses a tsserver the checkout carries, and still starts with the trusted one", async () => {
    const { result, received, root, bin } = await tsStart((s) => fakeTsserver(s.root));
    const path = received("initialize")[0].params.initializationOptions.tsserver.path as string;
    expect(path.startsWith(realpathSync(root))).toBe(false);
    expect(path.startsWith(realpathSync(bin))).toBe(true);
    expect(result.client).not.toBeNull();
  });

  test("is not started when the only tsserver is inside the checkout", async () => {
    const s = setup("normal", ["typescript-language-server"]);
    rmSync(join(s.bin, "node_modules"), { recursive: true });
    fakeTsserver(s.root);
    const result = await startLanguageServer({ language: "typescript", root: s.root, env: s.env });
    expect(result.client).toBeNull();
    expect(result.reason).toBe("no trusted tsserver outside the checkout");
    expect(existsSync(join(s.bin, "server.log"))).toBe(false);
  });

  test("is not started when the server itself lives inside the checkout", async () => {
    const s = setup("normal", ["typescript-language-server"]);
    const inside = join(s.root, "bin");
    mkdirSync(inside);
    writeFileSync(join(inside, "typescript-language-server"), readFileSync(join(s.bin, "typescript-language-server")), { mode: 0o755 });
    fakeTsserver(inside);
    const result = await startLanguageServer({ language: "typescript", root: s.root, env: { ...s.env, PATH: inside } });
    expect(result.client).toBeNull();
    expect(result.reason).toBe("no trusted tsserver outside the checkout");
  });

  test("Go gets no initializationOptions", async () => {
    const { received } = await start();
    expect(received("initialize")[0].params.initializationOptions).toBeUndefined();
  });
});

describe("startLanguageServer: finding the binary", () => {
  test("returns null and a reason, without throwing, when the binary is not on the PATH", async () => {
    const empty = tempDir();
    const home = tempDir();
    for (const language of ["go", "typescript"] as const) {
      const result = await startLanguageServer({ language, root: tempDir(), env: { PATH: empty, WACHIMAN_HOME: home } });
      expect(result.client).toBeNull();
      expect(result.reason).toContain(language === "go" ? "gopls" : "typescript-language-server");
      expect(result.reason).toContain("not found on PATH");
      if (language === "typescript") expect(result.reason).toContain(`or in ${join(home, "tools", "lsp")}`);
      else expect(result.reason).not.toContain("tools");
    }
  });

  test("names no managed directory when WACHIMAN_HOME is not absolute", async () => {
    const result = await startLanguageServer({
      language: "typescript",
      root: tempDir(),
      env: { PATH: tempDir(), WACHIMAN_HOME: "relative" },
    });
    expect(result.client).toBeNull();
    expect(result.reason).toBe("typescript-language-server not found on PATH");
  });

  test("falls back to managed typescript-language-server under WACHIMAN_HOME and still rejects inside root", async () => {
    const root = tempDir();
    const logFile = join(tempDir(), "server.log");
    const install = (home: string) => {
      const managed = join(home, "tools", "lsp");
      const bin = join(managed, "node_modules", ".bin");
      const pkg = join(managed, "node_modules", "typescript-language-server", "lib");
      mkdirSync(bin, { recursive: true });
      mkdirSync(pkg, { recursive: true });
      fakeTsserver(managed);
      writeFileSync(
        join(pkg, "cli.mjs"),
        `#!/bin/sh\nexport FAKE_LSP_MODE=normal\nexport FAKE_LSP_LOG='${logFile}'\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`,
      );
      chmodSync(join(pkg, "cli.mjs"), 0o755);
      symlinkSync(join(pkg, "cli.mjs"), join(bin, "typescript-language-server"));
    };
    const marker = join(tempDir(), "mise-ran");
    const managers = tempDir();
    writeFileSync(join(managers, "mise"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(join(managers, "mise"), 0o755);

    const outside = tempDir();
    install(outside);
    const started = await startLanguageServer({
      language: "typescript",
      root,
      env: { ...process.env, PATH: managers, WACHIMAN_HOME: outside },
    });
    if (started.client) clients.push(started.client);
    expect(started.reason).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(started.client).not.toBeNull();
    expect(readFileSync(logFile, "utf8")).toContain('"--stdio"');

    const inside = join(root, ".wachiman");
    install(inside);
    const refused = await startLanguageServer({
      language: "typescript",
      root,
      env: { ...process.env, PATH: managers, WACHIMAN_HOME: inside },
    });
    expect(refused.client).toBeNull();
    expect(refused.reason).toBe("no trusted tsserver outside the checkout");
  });

  test("starts gopls with no arguments and typescript-language-server with --stdio", async () => {
    const go = setup("normal", ["gopls"]);
    const a = await startLanguageServer({ language: "go", root: go.root, env: go.env });
    if (a.client) clients.push(a.client);
    expect(go.log()[0].started.args).toEqual([]);

    const ts = setup("normal", ["typescript-language-server"]);
    const b = await startLanguageServer({ language: "typescript", root: ts.root, env: ts.env });
    if (b.client) clients.push(b.client);
    expect(ts.log()[0].started.args).toEqual(["--stdio"]);
  });

  test("a PATH with only the other language's server does not start it", async () => {
    const s = setup("normal", ["typescript-language-server"]);
    const result = await startLanguageServer({ language: "go", root: s.root, env: { ...s.env, PATH: s.env.PATH!.split(":")[0] } });
    expect(result.client).toBeNull();
  });
});

describe("startLanguageServer: the handshake", () => {
  test("sends initialize with the root, the workspace folder and the minimal capabilities, then initialized", async () => {
    const { result, received, root, log } = await start();
    expect(result.reason).toBeUndefined();
    const [init] = received("initialize");
    const rootUri = `file://${root}`;
    expect(init.params.rootUri).toBe(rootUri);
    expect(init.params.workspaceFolders).toEqual([{ uri: rootUri, name: root.split("/").at(-1) }]);
    expect(init.params.processId).toBeNull();
    const textDocument = init.params.capabilities.textDocument;
    expect(Object.keys(textDocument).sort()).toEqual(["definition", "implementation", "references", "synchronization"]);
    await waitFor(() => log().filter((e) => e.received).length >= 2);
    const methods = log().flatMap((e) => (e.received ? [e.received.method] : []));
    expect(methods).toEqual(["initialize", "initialized"]);
  });

  test("records that it started, how long it took, and no requests yet", async () => {
    const { result } = await start();
    expect(result.client!.stats).toMatchObject({ started: true, requests: 0, timeouts: 0, errors: 0 });
    expect(result.client!.stats.startMs).toBeGreaterThanOrEqual(0);
  });

  test("a server that never answers initialize is killed and reported after the start budget", async () => {
    const s = setup("no-initialize");
    const result = await startLanguageServer({ language: "go", root: s.root, env: s.env, startTimeoutMs: 300 });
    expect(result.client).toBeNull();
    expect(result.reason).toMatch(/did not answer initialize/i);
    const pid = serverPid(s.log);
    await waitFor(() => !alive(pid));
  });

  test("a server that exits at once is reported without waiting for the start budget", async () => {
    const s = setup("crash");
    const result = await startLanguageServer({ language: "go", root: s.root, env: s.env, startTimeoutMs: 5000 });
    expect(result.client).toBeNull();
    expect(result.reason).toMatch(/exited/);
  });
});

describe("didOpen", () => {
  test("sends the file's text with the language id of the language and of the extension", async () => {
    const { result, received } = await start();
    const client = result.client!;
    expect(client.didOpen("main.go")).toBe(true);
    await waitFor(() => received("textDocument/didOpen").length >= 1);
    const [sent] = received("textDocument/didOpen");
    expect(sent.params.textDocument).toMatchObject({
      languageId: "go",
      version: 1,
      text: 'package main\n\nfunc main() { Greet("é€😀") }\n',
    });
    expect(sent.params.textDocument.uri).toMatch(/^file:\/\/.*\/main\.go$/);
  });

  test("a TypeScript server gets typescript, typescriptreact, javascript by extension", async () => {
    const s = setup("normal", ["typescript-language-server"]);
    for (const [name, text] of [
      ["a.ts", "1"],
      ["b.tsx", "2"],
      ["c.js", "3"],
      ["d.jsx", "4"],
    ])
      writeFileSync(join(s.root, name), text);
    const { client } = await startLanguageServer({ language: "typescript", root: s.root, env: s.env });
    clients.push(client!);
    for (const name of ["a.ts", "b.tsx", "c.js", "d.jsx"]) client!.didOpen(name);
    await waitFor(() => s.received("textDocument/didOpen").length >= 4);
    expect(s.received("textDocument/didOpen").map((m) => m.params.textDocument.languageId)).toEqual([
      "typescript",
      "typescriptreact",
      "javascript",
      "javascriptreact",
    ]);
  });

  test("opens a file once, and returns false for a file that cannot be read", async () => {
    const { result, received } = await start();
    const client = result.client!;
    expect(client.didOpen("main.go")).toBe(true);
    expect(client.didOpen("main.go")).toBe(true);
    expect(client.didOpen("missing.go")).toBe(false);
    await client.definition("main.go", 3, 14);
    expect(received("textDocument/didOpen")).toHaveLength(1);
  });
});

describe("definition and references", () => {
  test("definition returns the locations relative to the root, 1-based lines", async () => {
    const { result, received } = await start();
    const found = await result.client!.definition("main.go", 3, 14);
    expect(found).toEqual([{ file: "pkg/util.go", line: 10, character: 5 }]);
    const [request] = received("textDocument/definition");
    expect(request.params.position).toEqual({ line: 2, character: 14 });
    expect(request.params.textDocument.uri).toMatch(/\/main\.go$/);
    expect(received("textDocument/didOpen")).toHaveLength(1);
  });

  test("a single Location and a LocationLink give the same shape", async () => {
    for (const mode of ["single", "links"]) {
      const { result } = await start(mode);
      expect(await result.client!.definition("main.go", 3, 14)).toEqual([{ file: "pkg/util.go", line: 10, character: 5 }]);
    }
  });

  test("a null answer is an empty list, not a failure", async () => {
    const { result } = await start("null");
    expect(await result.client!.definition("main.go", 3, 14)).toEqual([]);
    expect(result.client!.stats).toMatchObject({ requests: 1, errors: 0, timeouts: 0 });
  });

  test("references sends includeDeclaration, false by default", async () => {
    const { result, received } = await start();
    const client = result.client!;
    const expected = [
      { file: "a.go", line: 3, character: 4 },
      { file: "pkg/b.go", line: 8, character: 1 },
    ];
    expect(await client.references("main.go", 3, 14)).toEqual(expected);
    expect(await client.references("main.go", 3, 14, true)).toEqual(expected);
    const requests = received("textDocument/references");
    expect(requests.map((r) => r.params.context)).toEqual([{ includeDeclaration: false }, { includeDeclaration: true }]);
  });

  test("implementation asks textDocument/implementation at the same 0-based position and returns relative 1-based places", async () => {
    const { result, received } = await start();
    const found = await result.client!.implementation("main.go", 3, 14);
    expect(found).toEqual([
      { file: "pkg/impl.go", line: 5, character: 2 },
      { file: "pkg/other_impl.go", line: 12, character: 2 },
    ]);
    const [request] = received("textDocument/implementation");
    expect(request.params.position).toEqual({ line: 2, character: 14 });
    expect(request.params.textDocument.uri).toMatch(/\/main\.go$/);
    expect(result.client!.stats).toMatchObject({ requests: 1, errors: 0, timeouts: 0 });
  });

  test("implementation obeys the same give-up budget as definition", async () => {
    const { result, received } = await start("no-answers", { requestTimeoutMs: 50, firstRequestTimeoutMs: 50 });
    const client = result.client!;
    for (let i = 0; i < 6; i++) expect(await client.implementation("main.go", 3, 14)).toBeNull();
    expect(received("textDocument/implementation")).toHaveLength(3);
    expect(client.stats).toMatchObject({ requests: 3, timeouts: 3, gaveUp: true });
  });

  test("an error answer returns null and counts as an error", async () => {
    const { result } = await start("error");
    expect(await result.client!.definition("main.go", 3, 14)).toBeNull();
    expect(result.client!.stats).toMatchObject({ requests: 1, errors: 1, timeouts: 0 });
  });

  test("a request with no answer returns null after the request timeout and counts it", async () => {
    const { result } = await start("no-answers", { requestTimeoutMs: 100, firstRequestTimeoutMs: 100 });
    const client = result.client!;
    expect(await client.definition("main.go", 3, 14)).toBeNull();
    expect(await client.references("main.go", 3, 14)).toBeNull();
    expect(client.stats).toMatchObject({ requests: 2, timeouts: 2, errors: 0, gaveUp: false });
  });

  test("stops asking after three timeouts in a row, and says so in the stats", async () => {
    const { result, received } = await start("no-answers", { requestTimeoutMs: 50, firstRequestTimeoutMs: 50 });
    const client = result.client!;
    for (let i = 0; i < 6; i++) expect(await client.definition("main.go", 3, 14)).toBeNull();
    expect(received("textDocument/definition")).toHaveLength(3);
    expect(client.stats).toMatchObject({ requests: 3, timeouts: 3, gaveUp: true });
  });

  test("an answer between timeouts keeps the server in use", async () => {
    // "alternate" ignores every odd definition request, so no three timeouts are ever in a row.
    const { result } = await start("alternate", { requestTimeoutMs: 300, firstRequestTimeoutMs: 300 });
    const client = result.client!;
    const answers: unknown[] = [];
    for (let i = 0; i < 6; i++) answers.push(await client.definition("main.go", 3, 14));
    expect(answers.filter((a) => a === null)).toHaveLength(3);
    expect(client.stats).toMatchObject({ requests: 6, timeouts: 3, gaveUp: false });
  });

  test("a file that cannot be read gives null, not a request", async () => {
    const { result, received } = await start();
    expect(await result.client!.definition("nope.go", 1, 0)).toBeNull();
    expect(received("textDocument/definition")).toHaveLength(0);
  });

  test("answers split across chunks, inside the header and inside a character, are read", async () => {
    const { result } = await start("split");
    expect(await result.client!.definition("main.go", 3, 14)).toEqual([{ file: "pkg/util.go", line: 10, character: 5 }]);
    expect(await result.client!.references("main.go", 3, 14)).toHaveLength(2);
  });

  test("requests the server makes of the client are answered, so the server does not wait", async () => {
    const { result, log } = await start("server-requests");
    expect(await result.client!.definition("main.go", 3, 14)).toHaveLength(1);
    const repliesOf = () =>
      log()
        .map((e) => e.received)
        .filter((m) => m && m.method === undefined && typeof m.id === "string");
    await waitFor(() => repliesOf().length >= 3);
    const replies = repliesOf();
    expect(replies.map((m) => [m.id, m.result])).toEqual([
      ["s1", [null, null]],
      ["s2", null],
      ["s3", null],
    ]);
  });
});

describe("shutdown", () => {
  test("sends shutdown then exit, and the server exits by itself", async () => {
    const { result, received, log } = await start();
    const pid = serverPid(log);
    await result.client!.shutdown();
    expect(received("shutdown")).toHaveLength(1);
    expect(received("exit")).toHaveLength(1);
    expect(alive(pid)).toBe(false);
  });

  test("kills a server that ignores exit, one second later", async () => {
    const { result, log } = await start("ignore-exit");
    const pid = serverPid(log);
    expect(alive(pid)).toBe(true);
    await result.client!.shutdown();
    expect(alive(pid)).toBe(false);
  });

  test("can be called twice, and queries after it return null", async () => {
    const { result } = await start();
    await result.client!.shutdown();
    await result.client!.shutdown();
    expect(await result.client!.definition("main.go", 3, 14)).toBeNull();
  });

  test("the process is killed when this process exits", async () => {
    const s = setup("ignore-exit");
    const script = join(tempDir(), "parent.ts");
    writeFileSync(
      script,
      `import { startLanguageServer } from ${JSON.stringify(join(import.meta.dir, "client"))};
       const r = await startLanguageServer({ language: "go", root: ${JSON.stringify(s.root)}, env: process.env });
       if (!r.client) throw new Error(r.reason);
       process.exit(0);`,
    );
    const proc = Bun.spawn([process.execPath, script], { env: s.env, stdout: "ignore", stderr: "inherit" });
    expect(await proc.exited).toBe(0);
    const pid = serverPid(s.log);
    await waitFor(() => !alive(pid));
  });
});

const REAL = process.env.WACHIMAN_LSP_IT === "1";
describe.skipIf(!REAL)("real language servers (WACHIMAN_LSP_IT=1)", () => {
  const writeProject = (language: "go" | "typescript") => {
    const root = tempDir();
    if (language === "go") {
      writeFileSync(join(root, "go.mod"), "module example.com/it\n\ngo 1.21\n");
      writeFileSync(join(root, "util.go"), 'package it\n\nfunc Greet(name string) string { return "hi " + name }\n');
      writeFileSync(join(root, "main.go"), 'package it\n\nfunc Run() string { return Greet("x") }\n');
      return { root, file: "main.go", line: 3, character: 28, target: "util.go" };
    }
    writeFileSync(
      join(root, "tsconfig.json"),
      '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022"},"include":["*.ts"]}',
    );
    writeFileSync(join(root, "util.ts"), "export function greet(name: string): string { return `hi ${name}`; }\n");
    writeFileSync(join(root, "main.ts"), 'import { greet } from "./util";\nexport const run = () => greet("x");\n');
    return { root, file: "main.ts", line: 2, character: 29, target: "util.ts" };
  };
  for (const [language, binary] of [
    ["go", "gopls"],
    ["typescript", "typescript-language-server"],
  ] as const) {
    test.skipIf(Bun.which(binary) === null)(
      `${binary} answers definition and references`,
      async () => {
        const project = writeProject(language);
        const result = await startLanguageServer({ language, root: project.root, startTimeoutMs: 30_000, requestTimeoutMs: 15_000 });
        expect(result.reason).toBeUndefined();
        const client = result.client!;
        clients.push(client);
        console.error(`${binary}: started in ${client.stats.startMs} ms`);
        const definition = await client.definition(project.file, project.line, project.character);
        expect(definition?.map((d) => d.file)).toEqual([project.target]);
        const refs = await client.references(project.target, language === "go" ? 3 : 1, language === "go" ? 5 : 16, false);
        expect(refs?.some((r) => r.file === project.file)).toBe(true);
      },
      90_000,
    );
  }
});

describe("the Go version a checkout requires", () => {
  test("is read from the go directive of go.work", () => {
    const root = tempDir();
    writeFileSync(join(root, "go.work"), "go 1.27.4\n\nuse .\n");
    expect(requiredGoVersion(root)).toBe("1.27.4");
  });

  test("falls back to the go.mod nearest a changed Go file when there is no go.work", () => {
    const root = tempDir();
    mkdirSync(join(root, "backend", "x"), { recursive: true });
    writeFileSync(join(root, "backend", "go.mod"), "module example.com/backend\n\ngo 1.26.11\n");
    expect(requiredGoVersion(root, ["backend/x/y.go"])).toBe("1.26.11");
  });

  test("takes the highest of several go.mod files of the changed Go files", () => {
    const root = tempDir();
    for (const [dir, version] of [
      ["a", "1.25.1"],
      ["b", "1.27.0"],
    ] as const) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "go.mod"), `module example.com/${dir}\n\ngo ${version}\n`);
    }
    expect(requiredGoVersion(root, ["a/x.go", "b/y.go"])).toBe("1.27.0");
  });

  test("ignores a commented go line", () => {
    const root = tempDir();
    writeFileSync(join(root, "go.mod"), "module example.com/root\n// go 1.99\ngo 1.27.4\n");
    expect(requiredGoVersion(root)).toBe("1.27.4");
    writeFileSync(join(root, "go.work"), "// go 1.99\ngo 1.26.11\n");
    expect(requiredGoVersion(root)).toBe("1.26.11");
  });
});

describe("comparing Go versions", () => {
  test("compares part by part, so 1.27.4 is above 1.26.11", () => {
    expect(compareGoVersion("1.27.4", "1.26.11")).toBeGreaterThan(0);
    expect(compareGoVersion("1.26.11", "1.27.4")).toBeLessThan(0);
  });

  test("a missing patch part counts as 0, so 1.27 equals 1.27.0", () => {
    expect(compareGoVersion("1.27", "1.27.0")).toBe(0);
  });
});

describe("the Go toolchain already in the module cache", () => {
  const linux = { goos: "linux", goarch: "amd64" };

  function cacheWith(versions: string[], platform = "linux-amd64", withBinary = true): string {
    const modCache = tempDir();
    for (const version of versions) {
      const goroot = join(modCache, "golang.org", `toolchain@v0.0.1-go${version}.${platform}`);
      mkdirSync(join(goroot, "bin"), { recursive: true });
      if (withBinary) writeFileSync(join(goroot, "bin", "go"), "#!/bin/sh\n");
    }
    return modCache;
  }

  test("is returned with its bin directory, its GOROOT and its version", () => {
    const modCache = cacheWith(["1.27.4"]);
    const goroot = join(modCache, "golang.org", "toolchain@v0.0.1-go1.27.4.linux-amd64");
    expect(cachedGoToolchain("1.27.4", modCache, linux)).toEqual({ binDir: join(goroot, "bin"), goroot, version: "1.27.4" });
  });

  test("picks the lowest cached version that is at least the required one", () => {
    const modCache = cacheWith(["1.27.6", "1.28.0", "1.27.5", "1.26.11"]);
    expect(cachedGoToolchain("1.27.4", modCache, linux)?.version).toBe("1.27.5");
  });

  test("is null when the module cache has no golang.org folder", () => {
    expect(cachedGoToolchain("1.27.4", tempDir(), linux)).toBeNull();
  });

  test("is null when only a lower version is cached", () => {
    expect(cachedGoToolchain("1.27.4", cacheWith(["1.26.11"]), linux)).toBeNull();
  });

  test("is null when the toolchain folder has no bin/go", () => {
    expect(cachedGoToolchain("1.27.4", cacheWith(["1.27.4"], "linux-amd64", false), linux)).toBeNull();
  });

  test("is null when the cached toolchain is for another platform", () => {
    expect(cachedGoToolchain("1.27.4", cacheWith(["1.27.4"]), { goos: "darwin", goarch: "arm64" })).toBeNull();
  });
});

describe("the workspace folders of gopls", () => {
  test("are the root when it has a go.work", () => {
    const root = tempDir();
    writeFileSync(join(root, "go.work"), "go 1.27.4\n");
    expect(goWorkspaceRoots(root, ["backend/x/y.go"])).toEqual([root]);
  });

  test("are the root when it has a go.mod", () => {
    const root = tempDir();
    writeFileSync(join(root, "go.mod"), "module example.com/root\n\ngo 1.27.4\n");
    expect(goWorkspaceRoots(root, ["main.go"])).toEqual([root]);
  });

  test("are the modules of the changed files when the root has neither", () => {
    const root = tempDir();
    mkdirSync(join(root, "backend", "x"), { recursive: true });
    writeFileSync(join(root, "backend", "go.mod"), "module example.com/backend\n\ngo 1.27.4\n");
    expect(goWorkspaceRoots(root, ["backend/x/y.go"])).toEqual([join(root, "backend")]);
  });

  test("are the root when nothing is found", () => {
    const root = tempDir();
    expect(goWorkspaceRoots(root, ["main.go"])).toEqual([root]);
  });
});

describe("the environment with a cached Go toolchain", () => {
  const toolchain = { binDir: "/cache/toolchain/bin", goroot: "/cache/toolchain" };
  const parent = { PATH: "/usr/bin:/bin", HOME: "/home/someone" };

  test("puts its bin directory first on PATH and sets GOROOT", () => {
    const env = languageServerEnv("go", parent, tempDir(), tempDir(), undefined, toolchain);
    expect(env.PATH).toBe(`/cache/toolchain/bin${delimiter}/usr/bin:/bin`);
    expect(env.GOROOT).toBe("/cache/toolchain");
  });

  test("keeps GOPROXY off, GOTOOLCHAIN local and CGO_ENABLED 0", () => {
    const env = languageServerEnv("go", parent, tempDir(), tempDir(), undefined, toolchain);
    expect(env.GOPROXY).toBe("off");
    expect(env.GOTOOLCHAIN).toBe("local");
    expect(env.CGO_ENABLED).toBe("0");
  });

  test("without a cached toolchain there is no GOROOT", () => {
    const env = languageServerEnv("go", parent, tempDir(), tempDir());
    expect(env).not.toHaveProperty("GOROOT");
    expect(env.PATH).toBe("/usr/bin:/bin");
  });
});

describe("the budget of the first request", () => {
  test("a first answer slower than the request timeout still succeeds, and is not a timeout", async () => {
    const { result } = await start("slow-first", { requestTimeoutMs: 100, firstRequestTimeoutMs: 600 });
    const client = result.client!;
    expect(await client.definition("main.go", 3, 14)).not.toBeNull();
    expect(client.stats).toMatchObject({ requests: 1, timeouts: 0, errors: 0 });
  });

  test("later requests keep the request timeout", async () => {
    const { result } = await start("slow-first", { requestTimeoutMs: 100, firstRequestTimeoutMs: 600 });
    const client = result.client!;
    await client.definition("main.go", 3, 14);
    expect(await client.definition("main.go", 3, 14)).not.toBeNull();
    expect(client.stats).toMatchObject({ requests: 2, timeouts: 0 });
  });
});

describe("the last error of a server", () => {
  test("a JSON-RPC error answer counts once and keeps its message", async () => {
    const { result } = await start("version-error");
    const client = result.client!;
    expect(await client.definition("main.go", 3, 14)).toBeNull();
    expect(client.stats.errors).toBe(1);
    expect(client.stats.lastError).toContain("go.work requires go >= 1.27.4");
  });
});
