/**
 * A language-server client for the context graph (docs/features/context-graph-lsp.md): `gopls` for Go,
 * `typescript-language-server` for TypeScript, found on the PATH or, for TypeScript, in the managed directory that
 * `wachiman lsp install` fills (never installed during a review). It asks two questions, where a name is defined
 * and where it is referenced, about names tree-sitter cannot tie to one definition.
 *
 * Nothing here throws to the caller and nothing here may fail a review: a server that is absent, slow, broken
 * or gone gives `null` (and a count in `stats`), and the graph goes on without it.
 *
 * Positions in and out are as in LSP, except the line: lines are 1-based, characters are 0-based UTF-16 code
 * units. Files in answers are relative to the root; a file outside it (the Go standard library, a package in
 * `node_modules`) comes out with a leading `../`, or absolute on another drive, for the caller to drop.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wachimanHome } from "../../accounts/config";
import { managedLspDir, resolveLspBinary } from "./install";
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
  /** Definition, implementation and references requests sent. */
  requests: number;
  /** Requests that got no answer inside the request budget. */
  timeouts: number;
  /** Requests answered with an error, or lost because the server had gone. */
  errors: number;
  gaveUp: boolean;
  /** The first useful error the server answered with, or its last words on stderr when it died; at most 180 characters. */
  lastError?: string;
  /** Why the server is likely to fail before it is asked anything, for the log: a Go version the toolchain cannot load. */
  diagnostic?: string;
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
  /** As `definition`, for `textDocument/implementation`: the concrete places that implement an interface method or type. */
  implementation(file: string, line: number, character: number): Promise<LspLocation[] | null>;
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
  /**
   * The budget of the first request: it makes the server load the package of the opened file (gopls with an empty
   * build cache), so it takes longer than the rest. Defaults to 8 seconds.
   */
  firstRequestTimeoutMs?: number;
  /** The change's files, relative to the root: where the Go version and the Go modules are read from. */
  touchedFiles?: readonly string[];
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

/** How much of a server's stderr is kept, from its end. */
const STDERR_TAIL_BYTES = 1024;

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

/** The installed Go toolchain: the directory of the real `go` binary and its version. */
export interface GoToolchain {
  binDir: string;
  goroot: string;
  version: string;
}

/**
 * The real `go` binary, so `gopls` does not reach `go` through a version-manager shim: a shim run with the scratch
 * `HOME` cannot find its tools and tries to install them. Undefined when `go` is absent or does not answer.
 */
function localGo(parent: NodeJS.ProcessEnv): GoToolchain | undefined {
  try {
    const out = spawnSync("go", ["env", "GOROOT", "GOVERSION"], {
      env: { PATH: parent.PATH ?? "", HOME: parent.HOME ?? "", GOTOOLCHAIN: "local" },
      encoding: "utf8",
      timeout: 5000,
    });
    const [goroot = "", goversion = ""] =
      out.status === 0
        ? out.stdout
            .trim()
            .split("\n")
            .map((l) => l.trim())
        : [];
    if (!goroot || !existsSync(join(goroot, "bin", "go"))) return undefined;
    return { binDir: join(goroot, "bin"), goroot, version: goversion.replace(/^go/, "").split(/[^\d.]/)[0] ?? "" };
  } catch {
    return undefined;
  }
}

/** `1.27.4` against `1.26.11`, as numbers part by part; a missing part counts as 0. */
export function compareGoVersion(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const GO_DIRECTIVE = /^\s*go\s+(\d+\.\d+(?:\.\d+)?)\b/m;

function goDirectiveOf(path: string): string | null {
  try {
    return GO_DIRECTIVE.exec(readFileSync(path, "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The directories holding the nearest `go.mod` above each changed Go file, never above the root. */
function goModuleDirs(root: string, touchedFiles: readonly string[]): string[] {
  const dirs = new Set<string>();
  const top = resolve(root);
  for (const file of touchedFiles) {
    if (!file.endsWith(".go")) continue;
    for (let dir = dirname(resolve(top, file)); ; dir = dirname(dir)) {
      const rel = relative(top, dir);
      if (rel.startsWith("..") || isAbsolute(rel)) break;
      if (existsSync(join(dir, "go.mod"))) {
        dirs.add(dir);
        break;
      }
      if (dir === top) break;
    }
  }
  return [...dirs];
}

/**
 * The Go version the checkout asks for: the `go` directive of the root `go.work`, else the highest of the `go.mod`
 * files nearest the changed Go files, else of the root `go.mod`. Null when none says.
 */
export function requiredGoVersion(root: string, touchedFiles: readonly string[] = []): string | null {
  const work = goDirectiveOf(join(root, "go.work"));
  if (work) return work;
  const versions = goModuleDirs(root, touchedFiles)
    .map((dir) => goDirectiveOf(join(dir, "go.mod")))
    .filter((v): v is string => v !== null);
  if (versions.length > 0) return versions.sort(compareGoVersion).at(-1)!;
  return goDirectiveOf(join(root, "go.mod"));
}

/** `process.platform` and `process.arch` as Go names them. */
export function goPlatform(platform: string = process.platform, arch: string = process.arch): { goos: string; goarch: string } {
  const goos = platform === "win32" ? "windows" : platform;
  const goarch = arch === "x64" ? "amd64" : arch === "ia32" ? "386" : arch;
  return { goos, goarch };
}

/**
 * A Go toolchain already in the module cache (`golang.org/toolchain@v0.0.1-go<version>.<goos>-<goarch>`, where the
 * `go` command keeps the ones it downloaded) that can load a checkout asking for `required`: the exact version, else
 * the lowest above it. Nothing is downloaded; null when none is there.
 */
export function cachedGoToolchain(
  required: string,
  modCache: string,
  platform: { goos: string; goarch: string } = goPlatform(),
): GoToolchain | null {
  let entries: string[];
  try {
    entries = readdirSync(join(modCache, "golang.org"));
  } catch {
    return null;
  }
  const pattern = new RegExp(`^toolchain@v0\\.0\\.1-go(\\d+\\.\\d+(?:\\.\\d+)?)\\.${platform.goos}-${platform.goarch}$`);
  const binary = platform.goos === "windows" ? "go.exe" : "go";
  const found: GoToolchain[] = [];
  for (const entry of entries) {
    const version = pattern.exec(entry)?.[1];
    if (!version || compareGoVersion(version, required) < 0) continue;
    const goroot = join(modCache, "golang.org", entry);
    if (existsSync(join(goroot, "bin", binary))) found.push({ binDir: join(goroot, "bin"), goroot, version });
  }
  return found.sort((a, b) => compareGoVersion(a.version, b.version))[0] ?? null;
}

/**
 * The workspace folders of gopls: the root when it has a `go.work` or a `go.mod`, else the modules holding the changed
 * Go files (a repository whose Go code lives in `backend/`), else the root.
 */
export function goWorkspaceRoots(root: string, touchedFiles: readonly string[]): string[] {
  const top = resolve(root);
  if (existsSync(join(top, "go.work")) || existsSync(join(top, "go.mod"))) return [top];
  const modules = goModuleDirs(top, touchedFiles);
  return modules.length > 0 ? modules : [top];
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
  goToolchain?: Pick<GoToolchain, "binDir" | "goroot">,
): NodeJS.ProcessEnv {
  const bin = language === "go" ? (goToolchain?.binDir ?? goBin) : undefined;
  const env: NodeJS.ProcessEnv = {
    PATH: bin ? `${bin}${delimiter}${parent.PATH ?? ""}` : (parent.PATH ?? ""),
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
    // A toolchain from the module cache, found offline, for a checkout that asks for a newer Go than the installed one.
    if (goToolchain) env.GOROOT = goToolchain.goroot;
    if (!existsSync(join(root, "go.work"))) env.GOWORK = "off";
  }
  return env;
}

export async function startLanguageServer(opts: StartOptions): Promise<StartResult> {
  const parent = opts.env ?? process.env;
  const { binary, args } = SERVERS[opts.language];
  const resolved = resolveLspBinary(opts.language, parent);
  if (resolved === null) {
    let managedDir: string | null = null;
    if (opts.language === "typescript") {
      try {
        managedDir = managedLspDir(wachimanHome(parent));
      } catch {
        managedDir = null;
      }
    }
    return { client: null, reason: managedDir ? `${binary} not found on PATH or in ${managedDir}` : `${binary} not found on PATH` };
  }
  // Why only a PATH hit: docs/features/context-graph-lsp.md.
  const found = resolved.source === "path" ? withoutShim(resolved.path, binary, parent) : resolved.path;
  const startTimeoutMs = opts.startTimeoutMs ?? 10_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2000;
  const firstRequestTimeoutMs = opts.firstRequestTimeoutMs ?? 8000;
  const root = resolve(opts.root);
  const touched = opts.touchedFiles ?? [];
  const tsserver = opts.language === "typescript" ? trustedTsserver(found, root) : undefined;
  if (opts.language === "typescript" && tsserver === undefined) return { client: null, reason: "no trusted tsserver outside the checkout" };
  const t0 = Date.now();

  let goBin: string | undefined;
  let goToolchain: GoToolchain | undefined;
  let diagnostic: string | undefined;
  if (opts.language === "go") {
    const local = localGo(parent);
    goBin = local?.binDir;
    const required = requiredGoVersion(root, touched);
    if (local && required && local.version && compareGoVersion(required, local.version) > 0) {
      const cached = cachedGoToolchain(required, existingModuleCache(parent));
      if (cached) goToolchain = cached;
      else
        diagnostic = `the checkout requires go ${required}, local go is ${local.version} and no cached toolchain was found in GOMODCACHE`;
    }
  }
  const workspaceRoots = opts.language === "go" ? goWorkspaceRoots(root, touched) : [root];

  let server: ServerProcess;
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), "wachiman-lsp-"));
    for (const dir of ["home", "tmp"]) mkdirSync(join(scratch, dir));
    server = new ServerProcess(found, args, root, languageServerEnv(opts.language, parent, root, scratch, goBin, goToolchain), scratch);
  } catch (error) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    return { client: null, reason: `${binary} could not be started: ${describe(error)}` };
  }
  // The first workspace folder is the root URI: the root itself, or the module of the changed files when the root has none.
  const workspaceFolders = workspaceRoots.map((dir) => ({ uri: pathToFileURL(dir).href, name: basename(dir) }));
  try {
    await server.connection.request(
      "initialize",
      {
        // null: a server of the checkout's own would otherwise learn which process to read the environment of.
        processId: null,
        clientInfo: { name: "wachiman" },
        ...(tsserver ? { initializationOptions: { tsserver: { path: tsserver }, plugins: [] } } : {}),
        rootUri: workspaceFolders[0]!.uri,
        workspaceFolders,
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false },
            definition: { dynamicRegistration: false, linkSupport: true },
            implementation: { dynamicRegistration: false, linkSupport: true },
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
    const said = server.stderrTail();
    return { client: null, reason: said ? `${reason} (${said.slice(0, 180)})` : reason };
  }
  server.connection.notify("initialized", {});
  const stats: LspStats = { started: true, startMs: Date.now() - t0, requests: 0, timeouts: 0, errors: 0, gaveUp: false };
  if (diagnostic) stats.diagnostic = diagnostic;
  return { client: new Client(opts.language, found, root, { first: firstRequestTimeoutMs, rest: requestTimeoutMs }, server, stats) };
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
    private readonly timeoutsMs: { first: number; rest: number },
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

  implementation(file: string, line: number, character: number): Promise<LspLocation[] | null> {
    return this.query("textDocument/implementation", file, line, character, {});
  }

  references(file: string, line: number, character: number, includeDeclaration = false): Promise<LspLocation[] | null> {
    return this.query("textDocument/references", file, line, character, { context: { includeDeclaration } });
  }

  private async query(method: string, file: string, line: number, character: number, extra: object): Promise<LspLocation[] | null> {
    if (this.down || this.counters.gaveUp || !this.didOpen(file)) return null;
    const timeoutMs = this.counters.requests === 0 ? this.timeoutsMs.first : this.timeoutsMs.rest;
    this.counters.requests++;
    try {
      const result = await this.server.connection.request(
        method,
        {
          textDocument: { uri: pathToFileURL(resolve(this.root, file)).href },
          position: { line: line - 1, character },
          ...extra,
        },
        timeoutMs,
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
        const said = error instanceof JsonRpcClosed ? this.server.stderrTail() : "";
        this.counters.lastError ??= (said ? `${describe(error)}: ${said}` : describe(error)).slice(0, 180);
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
  /** The last bytes the server wrote to stderr, kept so a fatal error can be told; never more than `STDERR_TAIL_BYTES`. */
  private stderr: Buffer = Buffer.alloc(0);

  constructor(
    binary: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly scratch: string,
  ) {
    // Own process group, so the kill reaches `tsserver`. stderr is read as it comes (a full pipe would stall gopls) and only its tail is kept.
    this.child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const child = this.child;
    this.connection = new JsonRpcConnection((bytes) => {
      child.stdin!.write(bytes);
    });
    child.stdin!.on("error", () => {});
    child.stdout!.on("data", (chunk: Buffer) => this.connection.feed(chunk));
    child.stderr!.on("data", (chunk: Buffer) => {
      const joined = Buffer.concat([this.stderr, chunk]);
      this.stderr = joined.length > STDERR_TAIL_BYTES ? joined.subarray(joined.length - STDERR_TAIL_BYTES) : joined;
    });
    child.stderr!.on("error", () => {});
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

  /** The last non-empty line of what the server wrote to stderr, or "". */
  stderrTail(): string {
    const lines = this.stderr
      .toString("utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.at(-1) ?? "";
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
