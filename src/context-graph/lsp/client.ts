/**
 * A language-server client for the context graph (ADR 0074 decision 3): `gopls` for Go,
 * `typescript-language-server` for TypeScript, found on the PATH and never installed. It asks two questions,
 * where a name is defined and where it is referenced, about names tree-sitter cannot tie to one definition.
 *
 * Nothing here throws to the caller and nothing here may fail a review: a server that is absent, slow, broken
 * or gone gives `null` (and a count in `stats`), and the graph goes on without it.
 *
 * Positions in and out are as in LSP, except the line: lines are 1-based, characters are 0-based UTF-16 code
 * units. Files in answers are relative to the root; a file outside it (the Go standard library, a package in
 * `node_modules`) comes out with a leading `../`, or absolute on another drive, for the caller to drop.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JsonRpcClosed, JsonRpcConnection, JsonRpcTimeout } from "./jsonrpc";

export type LspLanguage = "go" | "typescript";

export interface LspLocation {
  /** Relative to the root the server was started in. */
  file: string;
  /** 1-based. */
  line: number;
  /** 0-based. */
  character: number;
}

export interface LspStats {
  /** The server answered `initialize` inside the start budget. */
  started: boolean;
  /** Time from spawning to the answer to `initialize`; the time spent before giving up when it failed. */
  startMs: number;
  /** Definition and references requests sent. */
  requests: number;
  /** Requests that got no answer inside the request budget. */
  timeouts: number;
  /** Requests answered with an error, or lost because the server had gone. */
  errors: number;
  gaveUp: boolean;
}

export interface LanguageServerClient {
  readonly language: LspLanguage;
  /** What was started, for the log: the binary's path. */
  readonly command: string;
  readonly stats: Readonly<LspStats>;
  /** Sends the file's text to the server, once per file. False when the file cannot be read or the server is gone. */
  didOpen(file: string): boolean;
  /** Opens the file if needed. Null on a timeout, an error, an unreadable file, or a server that is gone. */
  definition(file: string, line: number, character: number): Promise<LspLocation[] | null>;
  /** As `definition`. The declaration is left out of the answer unless asked for. */
  references(file: string, line: number, character: number, includeDeclaration?: boolean): Promise<LspLocation[] | null>;
  /** `shutdown`, `exit`, and a kill one second later if it is still running. Safe to call twice. */
  shutdown(): Promise<void>;
}

export type StartResult = { client: LanguageServerClient; reason?: undefined } | { client: null; reason: string };

export interface StartOptions {
  language: LspLanguage;
  /** The checkout the server works in. */
  root: string;
  startTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** The environment the server's own is taken from: only `PATH` and `LANG` pass, and the binary is looked up in that PATH. */
  env?: NodeJS.ProcessEnv;
}

const SERVERS: Record<LspLanguage, { binary: string; args: string[] }> = {
  go: { binary: "gopls", args: [] },
  typescript: { binary: "typescript-language-server", args: ["--stdio"] },
};

const LANGUAGE_IDS: Record<string, string> = {
  ".go": "go",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
};

export const MAX_CONSECUTIVE_TIMEOUTS = 3;

/** How long a server gets to answer `shutdown`, and then to exit after `exit`, before it is killed. */
const SHUTDOWN_GRACE_MS = 1000;

function existingModuleCache(parent: NodeJS.ProcessEnv): string {
  if (parent.GOMODCACHE) return parent.GOMODCACHE;
  const gopath = parent.GOPATH?.split(delimiter)[0] || join(parent.HOME ?? homedir(), "go");
  return join(gopath, "pkg", "mod");
}

/**
 * The real file behind a version-manager shim (`mise`, `asdf`). A shim run with the scratch `HOME` cannot find its
 * tools and exits, so the server would start and then fail every request. Other paths come back unchanged.
 */
function withoutShim(path: string, binary: string, parent: NodeJS.ProcessEnv): string {
  try {
    // A mise shim is a symlink to `mise`; an asdf shim is a regular script named like the binary, in a `shims` directory.
    if (basename(realpathSync(path)) === binary && basename(dirname(path)) !== "shims") return path;
    for (const manager of ["mise", "asdf"]) {
      const out = spawnSync(manager, ["which", binary], {
        env: { PATH: parent.PATH ?? "", HOME: parent.HOME ?? "" },
        encoding: "utf8",
        timeout: 5000,
      });
      const real = out.status === 0 ? out.stdout.trim() : "";
      if (real && isAbsolute(real) && existsSync(real)) return real;
    }
  } catch {
    // no manager answered: keep the path found on PATH
  }
  return path;
}

/**
 * The directory of the real `go` binary, so `gopls` does not reach `go` through a version-manager shim: a shim run with the
 * scratch `HOME` cannot find its tools and tries to install them. Undefined when `go` is absent or does not answer.
 */
function goBinDir(parent: NodeJS.ProcessEnv): string | undefined {
  try {
    const out = spawnSync("go", ["env", "GOROOT"], {
      env: { PATH: parent.PATH ?? "", HOME: parent.HOME ?? "", GOTOOLCHAIN: "local" },
      encoding: "utf8",
      timeout: 5000,
    });
    const goroot = out.status === 0 ? out.stdout.trim() : "";
    return goroot && existsSync(join(goroot, "bin", "go")) ? join(goroot, "bin") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `tsserver.js` of the TypeScript installed next to the language server (its own `node_modules`, or the
 * `node_modules` it sits in, as a global install lays them out), never one inside the reviewed checkout: a server
 * left to choose prefers the workspace's `node_modules/typescript`, which a pull request can commit and so run.
 * Undefined when there is none, or when the server itself is inside the checkout.
 */
export function trustedTsserver(serverPath: string, root: string): string | undefined {
  try {
    const realRoot = realpathSync(root);
    const outside = (path: string) => relative(realRoot, path).startsWith("..") || isAbsolute(relative(realRoot, path));
    const server = realpathSync(serverPath);
    if (!outside(server)) return undefined;
    for (let dir = dirname(server); ; dir = dirname(dir)) {
      for (const candidate of [
        join(dir, "node_modules", "typescript", "lib", "tsserver.js"),
        ...(basename(dir) === "node_modules" ? [join(dir, "typescript", "lib", "tsserver.js")] : []),
      ]) {
        if (!existsSync(candidate)) continue;
        const real = realpathSync(candidate);
        if (outside(real)) return real;
      }
      if (dirname(dir) === dir) return undefined;
    }
  } catch {
    return undefined;
  }
}

/**
 * The environment of a server: the reviewed checkout is the pull request's own content, and the server may run
 * code from it, so nothing of the job's environment reaches it except `PATH` and `LANG`. `HOME`, `TMPDIR` and,
 * for Go, `GOPATH` and the build cache live in `scratch`, a fresh directory; the existing module cache is read
 * as it is. Go gets no network and only the installed toolchain.
 */
export function languageServerEnv(
  language: LspLanguage,
  parent: NodeJS.ProcessEnv,
  root: string,
  scratch: string,
  goBin?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: goBin && language === "go" ? `${goBin}${delimiter}${parent.PATH ?? ""}` : (parent.PATH ?? ""),
    HOME: join(scratch, "home"),
    TMPDIR: join(scratch, "tmp"),
  };
  if (parent.LANG !== undefined) env.LANG = parent.LANG;
  if (language === "go") {
    Object.assign(env, {
      GOPATH: join(scratch, "go"),
      GOCACHE: join(scratch, "gocache"),
      GOMODCACHE: existingModuleCache(parent),
      GOTOOLCHAIN: "local",
      GOPROXY: "off",
      GOFLAGS: "-mod=readonly",
      // `go list -compiled` runs cgo and pkg-config processing on the checkout's files; off, none of that runs.
      CGO_ENABLED: "0",
    });
    if (!existsSync(join(root, "go.work"))) env.GOWORK = "off";
  }
  return env;
}

export async function startLanguageServer(opts: StartOptions): Promise<StartResult> {
  const parent = opts.env ?? process.env;
  const { binary, args } = SERVERS[opts.language];
  const onPath = Bun.which(binary, { PATH: parent.PATH ?? "" });
  if (onPath === null) return { client: null, reason: `${binary} not found on PATH` };
  const found = withoutShim(onPath, binary, parent);
  const startTimeoutMs = opts.startTimeoutMs ?? 10_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2000;
  const root = resolve(opts.root);
  const tsserver = opts.language === "typescript" ? trustedTsserver(found, root) : undefined;
  if (opts.language === "typescript" && tsserver === undefined) return { client: null, reason: "no trusted tsserver outside the checkout" };
  const t0 = Date.now();

  let server: ServerProcess;
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), "wachiman-lsp-"));
    for (const dir of ["home", "tmp"]) mkdirSync(join(scratch, dir));
    server = new ServerProcess(
      found,
      args,
      root,
      languageServerEnv(opts.language, parent, root, scratch, opts.language === "go" ? goBinDir(parent) : undefined),
      scratch,
    );
  } catch (error) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    return { client: null, reason: `${binary} could not be started: ${describe(error)}` };
  }
  const rootUri = pathToFileURL(root).href;
  try {
    await server.connection.request(
      "initialize",
      {
        // null: a server of the checkout's own would otherwise learn which process to read the environment of.
        processId: null,
        clientInfo: { name: "wachiman" },
        ...(tsserver ? { initializationOptions: { tsserver: { path: tsserver }, plugins: [] } } : {}),
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: basename(root) }],
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false },
            definition: { dynamicRegistration: false, linkSupport: true },
            references: { dynamicRegistration: false },
          },
          workspace: { workspaceFolders: true },
        },
      },
      startTimeoutMs,
    );
  } catch (error) {
    await server.stop();
    const reason =
      error instanceof JsonRpcTimeout
        ? `${binary} did not answer initialize in ${startTimeoutMs} ms`
        : `${binary} failed to start: ${error instanceof JsonRpcClosed ? error.message : describe(error)}`;
    return { client: null, reason };
  }
  server.connection.notify("initialized", {});
  const stats: LspStats = { started: true, startMs: Date.now() - t0, requests: 0, timeouts: 0, errors: 0, gaveUp: false };
  return { client: new Client(opts.language, found, root, rootUri, requestTimeoutMs, server, stats) };
}

class Client implements LanguageServerClient {
  private readonly opened = new Set<string>();
  private down = false;
  private timeoutsInARow = 0;
  private stopping: Promise<void> | undefined;

  constructor(
    readonly language: LspLanguage,
    readonly command: string,
    private readonly root: string,
    private readonly rootUri: string,
    private readonly requestTimeoutMs: number,
    private readonly server: ServerProcess,
    private readonly counters: LspStats,
  ) {}

  get stats(): Readonly<LspStats> {
    return { ...this.counters };
  }

  didOpen(file: string): boolean {
    if (this.down) return false;
    const path = resolve(this.root, file);
    if (this.opened.has(path)) return true;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return false;
    }
    this.opened.add(path);
    this.server.connection.notify("textDocument/didOpen", {
      textDocument: { uri: pathToFileURL(path).href, languageId: LANGUAGE_IDS[extname(path)] ?? this.language, version: 1, text },
    });
    return true;
  }

  definition(file: string, line: number, character: number): Promise<LspLocation[] | null> {
    return this.query("textDocument/definition", file, line, character, {});
  }

  references(file: string, line: number, character: number, includeDeclaration = false): Promise<LspLocation[] | null> {
    return this.query("textDocument/references", file, line, character, { context: { includeDeclaration } });
  }

  private async query(method: string, file: string, line: number, character: number, extra: object): Promise<LspLocation[] | null> {
    if (this.down || this.counters.gaveUp || !this.didOpen(file)) return null;
    this.counters.requests++;
    try {
      const result = await this.server.connection.request(
        method,
        {
          textDocument: { uri: pathToFileURL(resolve(this.root, file)).href },
          position: { line: line - 1, character },
          ...extra,
        },
        this.requestTimeoutMs,
      );
      this.timeoutsInARow = 0;
      return toLocations(result, this.root);
    } catch (error) {
      if (error instanceof JsonRpcTimeout) {
        this.counters.timeouts++;
        if (++this.timeoutsInARow >= MAX_CONSECUTIVE_TIMEOUTS) this.counters.gaveUp = true;
      } else {
        this.timeoutsInARow = 0;
        this.counters.errors++;
      }
      return null;
    }
  }

  shutdown(): Promise<void> {
    this.down = true;
    this.stopping ??= (async () => {
      const connection = this.server.connection;
      if (!connection.closed) {
        await connection.request("shutdown", undefined, SHUTDOWN_GRACE_MS).catch(() => undefined);
        connection.notify("exit");
      }
      await this.server.stop(SHUTDOWN_GRACE_MS);
    })();
    return this.stopping;
  }
}

/** The child process and the connection to it. Kills the whole process group, on `stop` and when this process exits. */
class ServerProcess {
  readonly connection: JsonRpcConnection;
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private readonly onExit = () => {
    this.killGroup();
    rmSync(this.scratch, { recursive: true, force: true });
  };
  private hasExited = false;

  constructor(
    binary: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly scratch: string,
  ) {
    // Own process group, so the kill reaches `tsserver`; stderr is dropped because a full pipe would stall gopls.
    this.child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
    const child = this.child;
    this.connection = new JsonRpcConnection((bytes) => {
      child.stdin!.write(bytes);
    });
    child.stdin!.on("error", () => {});
    child.stdout!.on("data", (chunk: Buffer) => this.connection.feed(chunk));
    this.exited = new Promise((done) => {
      child.on("error", (error) => {
        this.hasExited = true;
        this.connection.close(`could not run ${binary}: ${error.message}`);
        done();
      });
      child.on("exit", (code, signal) => {
        this.hasExited = true;
        this.connection.close(`${binary} exited (${signal ?? `status ${code}`})`);
        done();
      });
    });
    process.on("exit", this.onExit);
  }

  /** Waits up to `graceMs` for it to exit by itself, then kills it and whatever it started. */
  async stop(graceMs = 0): Promise<void> {
    if (graceMs > 0 && !this.hasExited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.exited, new Promise<void>((done) => (timer = setTimeout(done, graceMs)))]);
      clearTimeout(timer);
    }
    this.connection.close("stopped");
    this.killGroup();
    process.off("exit", this.onExit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.exited, new Promise<void>((done) => (timer = setTimeout(done, 500)))]);
    clearTimeout(timer);
    rmSync(this.scratch, { recursive: true, force: true });
  }

  private killGroup(): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        this.child.kill("SIGKILL");
      } catch {
        return;
      }
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface WireRange {
  start?: { line?: unknown; character?: unknown };
}
/** A `Location` (uri, range) or a `LocationLink` (targetUri, ranges), as far as this client reads them. */
interface WireLocation {
  uri?: unknown;
  range?: WireRange;
  targetUri?: unknown;
  targetRange?: WireRange;
  targetSelectionRange?: WireRange;
}

/** A definition or references answer: null, one `Location`, `Location[]` or `LocationLink[]`. */
function toLocations(result: unknown, root: string): LspLocation[] {
  const items = result === null || result === undefined ? [] : Array.isArray(result) ? result : [result];
  const out: LspLocation[] = [];
  for (const item of items as Array<WireLocation | null>) {
    // A LocationLink names the symbol in `targetSelectionRange`; its `targetRange` is the whole declaration.
    const uri = item?.targetUri ?? item?.uri;
    const start = (item?.targetSelectionRange ?? item?.targetRange ?? item?.range)?.start;
    if (typeof uri !== "string" || typeof start?.line !== "number" || typeof start?.character !== "number") continue;
    let path: string;
    try {
      path = fileURLToPath(uri);
    } catch {
      continue;
    }
    out.push({ file: isAbsolute(path) ? relative(root, path) : path, line: start.line + 1, character: start.character });
  }
  return out;
}
