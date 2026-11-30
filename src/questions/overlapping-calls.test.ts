import { describe, expect, test } from "bun:test";
import { QUESTION } from "./overlapping-calls";

const SETTINGS_FILE = "apps/kaipu-record/src/main/workspaces/workspace-settings.ts";

// Positive fixtures: the real added lines of kaipu-record, copied verbatim from the commits named
// on each one (the files were new in those pull requests, so every line was an added line).

// kaipu-record #482, commit 833ca60 (first reviewed head), workspace-settings.ts:218-248.
// `applyFolder` reads the file, awaits, writes it and records the hash; two edits of one
// workspace interleave and lose a key (audit D2/F10).
const APPLY_FOLDER_482: string[] = [
  "  private async applyFolder(",
  "    ws: { id: string; path: string },",
  "    keys: FolderOverrideKey[],",
  "    changes: Changes,",
  '  ): Promise<"pending" | "unreadable" | null> {',
  "    // Always from the disk: the cache may predate a sync.",
  "    const read = await this.read(ws.path);",
  "    this.reads.set(ws.id, read);",
  "    const state = folderState(read, this.deps.machine.get(ws.id).folderOverrides);",
  '    if (state === "unreadable") return "unreadable";',
  "    // The user has not seen these values: writing now would activate them by the back door.",
  '    if (state === "pending") return "pending";',
  "    // An ignored file is replaced by the keys this Mac now writes (spec, decision 26).",
  '    const base: FolderOverrides = state === "active" && read.kind === "ok" ? read.overrides : {};',
  "    const next: Record<string, unknown> = { ...base };",
  "    for (const key of keys) {",
  "      if (changes[key] === null) delete next[key];",
  "      else next[key] = changes[key];",
  "    }",
  "    const unchanged =",
  "      JSON.stringify(next) === JSON.stringify(base) &&",
  '      (state === "active" || Object.keys(next).length === 0);',
  "    if (unchanged) return null;",
  "    const sha256 = await writeFolderOverrides(ws.path, next as FolderOverrides);",
  '    this.reads.set(ws.id, { kind: "ok", overrides: next as FolderOverrides, sha256 });',
  "    await this.deps.machine.update(ws.id, (entry) => ({",
  "      ...entry,",
  '      folderOverrides: { sha256, decision: "use", at: this.deps.now() },',
  "    }));",
  "    return null;",
  "  }",
];

// kaipu-record #482, commit 833ca60, workspace-settings.ts:88-98.
// `refresh` caches a read after two awaits; a slow one can overwrite a newer write (F12-F15).
const REFRESH_482: string[] = [
  "  async refresh(id: string): Promise<void> {",
  "    const ws = this.known(id);",
  "    if (!ws) return;",
  "    const before = JSON.stringify(this.overridesOf(id));",
  "    this.reads.set(",
  "      id,",
  '      (await this.deps.isAvailable(id)) ? await this.read(ws.path) : { kind: "unreadable" },',
  "    );",
  "    if (id === this.deps.activeId() && before !== JSON.stringify(this.overridesOf(id))) {",
  "      this.deps.changed();",
  "    }",
];

// kaipu-record #449, commit 1eb06389 (the commit Wachiman reviewed), registry.ts:507-518.
// `setActive` sets `this.key.activeId`, awaits `persist`, then rolls back (audit F4, second scenario).
const SET_ACTIVE_449: string[] = [
  "  async setActive(id: string): Promise<void> {",
  '    if (this.readOnly) throw new Error("workspaces: preferences are read-only this session");',
  "    if (!this.get(id)) throw new Error(`workspaces: unknown workspace ${id}`);",
  "    const previous = this.key.activeId;",
  "    this.key.activeId = id;",
  "    try {",
  "      await this.persist({ mirrorVault: true });",
  "    } catch (error) {",
  "      this.key.activeId = previous;",
  "      throw error;",
  "    }",
  "  }",
];

// kaipu-record #449, commit 1eb06389, index.ts:99-140. `requireCaptureWorkspace` and `listState`
// compare the probed id with the gate stamp after an `await`; `rebindAfterAdoption` rewrites the
// gate (audit F4, the check Wachiman did find: the positive example of this reasoning).
const ADOPTION_449: string[] = [
  "",
  "/**",
  " * The active workspace, checked to be connected, for a capture that is about to start.",
  " * Throws `WorkspaceNotConnectedError` otherwise; a switch in progress counts as stale.",
  " */",
  "export async function requireCaptureWorkspace(): Promise<WorkspaceEntry> {",
  "  const reg = requireRegistry();",
  "  if (workspaceGate().switching) throw new StaleWorkspaceError();",
  "  const active = reg.active();",
  "  const { availability, id } = await reg.availability(active.id);",
  "  if (id !== workspaceGate().stamp.workspaceId) rebindAfterAdoption(id);",
  '  if (availability.state !== "available") throw new WorkspaceNotConnectedError(active.name);',
  "  return reg.active();",
  "}",
  "",
  "/** Every workspace whose folder is reachable, for the startup and quit sweeps. */",
  "export async function availableWorkspacePaths(): Promise<string[]> {",
  "  const reg = requireRegistry();",
  "  const paths: string[] = [];",
  "  // A copy: a probe may update an entry (a pending one adopting its folder's id).",
  "  for (const entry of reg.entries().slice()) {",
  "    const { availability } = await reg.availability(entry.id);",
  '    if (availability.state === "available") paths.push(entry.path);',
  "  }",
  "  return paths;",
  "}",
  "",
  "/** A pending active entry adopted its folder's id: windows must take the new stamp. */",
  "function rebindAfterAdoption(id: string): void {",
  "  workspaceGate().rebind(id);",
  "  void broadcastState();",
  "}",
  "",
  "async function listState(): Promise<WorkspacesState> {",
  "  const reg = requireRegistry();",
  "  const views: WorkspaceView[] = [];",
  "  for (const entry of reg.entries().slice()) {",
  "    const { availability, id } = await reg.availability(entry.id);",
  "    if (entry.id === reg.active().id && id !== workspaceGate().stamp.workspaceId) {",
  "      rebindAfterAdoption(id);",
  "    }",
  "    const count =",
];

describe("overlapping-calls: applies to real shared-state writes around an await", () => {
  test("kaipu-record #482 applyFolder (read, await, write, record)", () => {
    expect(QUESTION.applies(APPLY_FOLDER_482, SETTINGS_FILE)).toBe(true);
  });

  test("kaipu-record #482 refresh (cache set after awaits)", () => {
    expect(QUESTION.applies(REFRESH_482, SETTINGS_FILE)).toBe(true);
  });

  test("kaipu-record #449 setActive (field set, await persist, roll back)", () => {
    expect(QUESTION.applies(SET_ACTIVE_449, "apps/kaipu-record/src/main/workspaces/registry.ts")).toBe(true);
  });

  test("kaipu-record #449 adoption check (gate rebound after an await)", () => {
    expect(QUESTION.applies(ADOPTION_449, "apps/kaipu-record/src/main/workspaces/index.ts")).toBe(true);
  });

  test("small synthetic shapes: map set after await, file write after await, Python", () => {
    const mapWrite = [
      "const cache = new Map();",
      "export async function load(id) {",
      "  const v = await fetchOne(id);",
      "  cache.set(id, v);",
      "}",
    ];
    const fileWrite = [
      "async function save(path, text) {",
      "  const old = await Bun.file(path).text();",
      "  await writeFile(path, old + text);",
      "}",
    ];
    const pyWrite = ["async def save(path, text):", "    old = await read(path)", "    path.write_text(old + text)"];
    expect(QUESTION.applies(mapWrite, "src/cache.ts")).toBe(true);
    expect(QUESTION.applies(fileWrite, "src/save.js")).toBe(true);
    expect(QUESTION.applies(pyWrite, "app/save.py")).toBe(true);
  });
});

// Go fixtures. They are small synthetic shapes (illustrative, not copied from a repository) of the
// concurrency defects the question targets in Go code.

// A goroutine records a boot under one lock after the value was read under another.
const GO_GOROUTINE_FIELD = [
  "func (p *Provider) recordBoots(id string) {",
  "\tgo func() {",
  "\t\tboot := p.probe(id)",
  "\t\tp.mu.Lock()",
  "\t\tdefer p.mu.Unlock()",
  "\t\tp.bootIDs[id] = boot",
  "\t}()",
  "}",
];

// An in-progress flag makes the handler return early: the boot event is dropped, not deferred.
const GO_FLAG_DROPS_EVENT = [
  "func (p *Provider) NoteBooted(device Device) {",
  "\tif p.replacingHub {",
  "\t\treturn",
  "\t}",
  "\tp.replacingHub = true",
  "\tgo p.restartHub(device)",
  "}",
];

// A value is read before the lock and used after it; the check and the record are separate sections.
const GO_STALE_READ_THEN_LOCK = [
  "func (s *Service) Open(key string) error {",
  "\tdevices := s.provider.List()",
  "\ts.mu.Lock()",
  "\tdefer s.mu.Unlock()",
  "\tdelete(s.owned, staleKey(devices))",
  "\treturn nil",
  "}",
];

// A channel hand-off with a map write, a select with a persisted record, and a sleep-then-write.
const GO_CHANNEL_MAP_WRITE = [
  "func (r *Registry) loop() {",
  "\tfor id := range r.work {",
  "\t\tr.inFlight[id] = true",
  "\t\tr.done <- id",
  "\t}",
  "}",
];
const GO_SELECT_PERSIST = [
  "func (j *Journal) run(ctx context.Context) {",
  "\tselect {",
  "\tcase <-ctx.Done():",
  "\t\treturn",
  "\tcase ev := <-j.events:",
  "\t\tj.saveLocked(ev)",
  "\t}",
  "}",
];
const GO_SLEEP_FILE_WRITE = [
  "func flushLater(path string, data []byte) {",
  "\ttime.Sleep(time.Second)",
  "\t_ = os.WriteFile(path, data, 0o600)",
  "}",
];

describe("overlapping-calls: applies to Go", () => {
  test("a goroutine writing a map entry of the receiver under a mutex", () => {
    expect(QUESTION.applies(GO_GOROUTINE_FIELD, "internal/device/provider.go")).toBe(true);
  });

  test("an in-progress flag that drops an event", () => {
    expect(QUESTION.applies(GO_FLAG_DROPS_EVENT, "internal/device/provider.go")).toBe(true);
  });

  test("a value read before a lock and a delete on the receiver map after it", () => {
    expect(QUESTION.applies(GO_STALE_READ_THEN_LOCK, "internal/devices/service.go")).toBe(true);
  });

  test("a channel send next to a map write, a select with a persisted record, a sleep then a file write", () => {
    expect(QUESTION.applies(GO_CHANNEL_MAP_WRITE, "internal/registry.go")).toBe(true);
    expect(QUESTION.applies(GO_SELECT_PERSIST, "internal/journal.go")).toBe(true);
    expect(QUESTION.applies(GO_SLEEP_FILE_WRITE, "internal/flush.go")).toBe(true);
  });

  test("a lock section that calls a state-changing helper", () => {
    const lines = [
      "func (p *Provider) Boot(ctx context.Context, id string) {",
      "\tboot := p.currentBoots(ctx)[id]",
      "\tp.mu.Lock()",
      "\tp.storeBootsLocked(map[string]string{id: boot})",
      "\tp.mu.Unlock()",
      "}",
    ];
    expect(QUESTION.applies(lines, "internal/provider.go")).toBe(true);
  });

  test("a receiver with a longer name is recognised from the added func line", () => {
    const lines = [
      "func (manager *Manager) mark(id string) {",
      "\tmanager.mu.Lock()",
      "\tmanager.active[id] = true",
      "\tmanager.mu.Unlock()",
      "}",
    ];
    expect(QUESTION.applies(lines, "internal/manager.go")).toBe(true);
  });
});

describe("overlapping-calls: Go stays quiet without a suspension or a shared write", () => {
  test("a goroutine that only touches locals", () => {
    const lines = [
      "func sum(xs []int) int {",
      "\tvar total int",
      "\tch := make(chan int)",
      "\tgo func() { ch <- len(xs) }()",
      "\ttotal = <-ch",
      "\treturn total",
      "}",
    ];
    expect(QUESTION.applies(lines, "internal/sum.go")).toBe(false);
  });

  test("a function that fills a struct it just declared, with a lock around a local", () => {
    const lines = [
      "func build(name string) *Config {",
      "\tcfg := &Config{}",
      "\tcfg.Name = name",
      "\tcfg.Retries = 3",
      "\tvar mu sync.Mutex",
      "\tmu.Lock()",
      "\tdefer mu.Unlock()",
      "\treturn cfg",
      "}",
    ];
    expect(QUESTION.applies(lines, "internal/config.go")).toBe(false);
  });

  test("a receiver write with no suspension point", () => {
    const lines = ["func (s *Service) SetName(name string) {", "\ts.name = name", "\ts.names[name] = true", "}"];
    expect(QUESTION.applies(lines, "internal/service.go")).toBe(false);
  });

  test("comparisons are not writes", () => {
    const lines = ["\ttime.Sleep(d)", "\tif s.count >= 3 && s.state != idle && s.ready == true {", "\t\treturn", "\t}"];
    expect(QUESTION.applies(lines, "internal/service.go")).toBe(false);
  });

  test("comments that mention the pattern", () => {
    const lines = ["// go func() { s.mu.Lock(); s.m[k] = v }()", "// delete(s.m, k) after time.Sleep"];
    expect(QUESTION.applies(lines, "internal/service.go")).toBe(false);
  });

  test("the same Go code in a test file or a generated file", () => {
    expect(QUESTION.applies(GO_GOROUTINE_FIELD, "internal/device/provider_test.go")).toBe(false);
    expect(QUESTION.applies(GO_GOROUTINE_FIELD, "internal/api/service.pb.go")).toBe(false);
  });

  test("the same Go code in a non-code file", () => {
    expect(QUESTION.applies(GO_GOROUTINE_FIELD, "docs/concurrency.md")).toBe(false);
  });
});

describe("overlapping-calls: TypeScript stays narrow", () => {
  test("a React component that awaits fetch, retries and calls setState", () => {
    const lines = [
      "export function Files({ id }: Props) {",
      "  const [files, setFiles] = useState<string[]>([]);",
      "  const reload = useCallback(async () => {",
      "    for (let attempt = 0; attempt < 3; attempt += 1) {",
      "      const res = await fetch(`/api/files/${id}`);",
      "      if (res.ok) {",
      "        setFiles(await res.json());",
      "        return;",
      "      }",
      "    }",
      "  }, [id]);",
      "  return <List items={files} onReload={reload} />;",
      "}",
    ];
    expect(QUESTION.applies(lines, "src/components/Files.tsx")).toBe(false);
  });

  test("Go syntax in a TypeScript file does not count as a goroutine", () => {
    const lines = ["ch <- v", "s.field = 2"];
    // The same lines are a suspension plus a shared write for Go, so only the extension keeps the TS file quiet.
    expect(QUESTION.applies(["func (s *T) run() {", ...lines, "}"], "src/x.go")).toBe(true);
    expect(QUESTION.applies(["function run() {", ...lines, "}"], "src/x.ts")).toBe(false);
  });
});

describe("overlapping-calls: Go parameters and read-only helpers", () => {
  test("a short function parameter is a local, not a shared receiver", () => {
    const lines = ["func fill(p *Config, ch chan int) {", "  ch <- 1", '  p.name = "x"', "}"];
    expect(QUESTION.applies(lines, "pkg/fill.go")).toBe(false);
  });

  test("a closure parameter is a local", () => {
    const lines = ["go func(p *Job) {", "  p.done = true", "}(job)"];
    expect(QUESTION.applies(lines, "pkg/run.go")).toBe(false);
  });

  test("grouped parameters are all locals", () => {
    const lines = ["func fill(a, b *Config) {", "  mu.Lock()", "  b.name = a.name", "}"];
    expect(QUESTION.applies(lines, "pkg/fill.go")).toBe(false);
  });

  test("a method receiver stays shared even with other parameters", () => {
    const lines = ["func (s *Svc) set(p *Job) {", "  mu.Lock()", "  s.job = p", "}"];
    expect(QUESTION.applies(lines, "pkg/svc.go")).toBe(true);
  });

  test("a read-only ...Locked helper does not count as a write", () => {
    const lines = ["  mu.Lock()", "  v := getLocked(key)", "  mu.Unlock()"];
    expect(QUESTION.applies(lines, "pkg/svc.go")).toBe(false);
    expect(QUESTION.applies(["  mu.Lock()", "  storeBootsLocked(key)", "  mu.Unlock()"], "pkg/svc.go")).toBe(true);
  });
});

describe("overlapping-calls: Go skipped files", () => {
  const lines = ["func (s *Svc) set() {", "  mu.Lock()", "  s.job = 1", "}"];
  test("the same lines fire in a plain Go file", () => {
    expect(QUESTION.applies(lines, "pkg/svc.go")).toBe(true);
  });
  test.each(["vendor/x/y.go", "pkg/vendor/y.go", "pkg/svc_gen.go", "pkg/svc_mock.go", "pkg/mock_svc.go", "pkg/svc.pb.go"])(
    "%s is skipped",
    (file) => expect(QUESTION.applies(lines, file)).toBe(false),
  );
  test("a Code generated header skips the file", () => {
    expect(QUESTION.applies(["// Code generated by mockgen. DO NOT EDIT.", ...lines], "pkg/svc.go")).toBe(false);
  });
});

describe("overlapping-calls: Go write paths", () => {
  const fires = (write: string) =>
    QUESTION.applies(["func (s *Svc) run() {", "  mu.Lock()", `  ${write}`, "  mu.Unlock()", "}"], "pkg/svc.go");
  test.each([
    "s.job = j",
    "s.jobs[id] = j",
    "s.total += n",
    "delete(s.jobs, id)",
    "s.cache.Delete(id)",
    "sessions.Store(id, j)",
    "s.byID.LoadOrStore(id, j)",
    "s.v.Swap(j)",
    "s.v.CompareAndSwap(a, b)",
    "os.WriteFile(path, data, 0o600)",
    "os.Rename(a, b)",
    "os.Remove(path)",
    "saveState(j)",
    "persistJob(j)",
    "s.storeBoot(j)",
    "s.recordBoot(j)",
    "s.forgetStopped(id)",
    "s.out.WriteString(line)",
  ])("%s is a shared write", (write) => expect(fires(write)).toBe(true));

  test.each(["data := compute()", "v := getLocked(id)", "buf.WriteString(line)", "p.out.WriteString(line)"])(
    "%s is not a shared write",
    (write) => {
      const lines = ["func (s *Svc) run(p *Out) {", "  mu.Lock()", "  buf := newBuf()", `  ${write}`, "  mu.Unlock()", "}"];
      expect(QUESTION.applies(lines, "pkg/svc.go")).toBe(false);
    },
  );

  test("a receiver writer counts, a local writer does not", () => {
    expect(fires("s.WriteHeader(code)")).toBe(true);
    expect(fires("buf.WriteString(line)")).toBe(false);
  });
});

describe("overlapping-calls: stays quiet when there is no shared-state write", () => {
  test("a React component with await fetch and setState", () => {
    const component = [
      "export function Users() {",
      "  const [users, setUsers] = useState<User[]>([]);",
      "  const [loading, setLoading] = useState(true);",
      "  useEffect(() => {",
      "    (async () => {",
      "      const res = await fetch('/api/users');",
      "      const json = await res.json();",
      "      setUsers(json);",
      "      setLoading(false);",
      "    })();",
      "  }, []);",
      "  return <List items={users} loading={loading} />;",
      "}",
    ];
    expect(QUESTION.applies(component, "src/components/Users.tsx")).toBe(false);
  });

  test("a React class component that calls this.setState after an await", () => {
    const lines = [
      "async componentDidMount() {",
      "  const res = await fetch(this.props.url);",
      "  this.setState({ data: await res.json() });",
      "}",
    ];
    expect(QUESTION.applies(lines, "src/Legacy.jsx")).toBe(false);
  });

  test("a pure async helper with local variables only", () => {
    const helper = [
      "export async function readConfig(path: string): Promise<Config> {",
      "  const text = await Bun.file(path).text();",
      "  const parsed = JSON.parse(text);",
      "  const out: Record<string, unknown> = {};",
      "  for (const key of Object.keys(parsed)) out[key] = parsed[key];",
      "  return out as Config;",
      "}",
    ];
    expect(QUESTION.applies(helper, "src/config.ts")).toBe(false);
  });

  test("constructor injection next to an await is not shared-state mutation", () => {
    const lines = [
      "class Service {",
      "  constructor(deps: Deps) {",
      "    this.deps = deps;",
      "    this.items = new Map();",
      "  }",
      "  async get(id: string) { return await this.deps.fetch(id); }",
      "}",
    ];
    expect(QUESTION.applies(lines, "src/service.ts")).toBe(false);
  });

  test("a store write without any await", () => {
    expect(QUESTION.applies(["export function put(id, v) {", "  cache.set(id, v);", "}"], "src/cache.ts")).toBe(false);
  });

  test("an await that only appears in a comment", () => {
    expect(QUESTION.applies(["// we await the read, then cache.set(id, v)", "cache.set(id, v);"], "src/cache.ts")).toBe(false);
  });

  test("CSS, markdown, JSON and YAML lines", () => {
    const css = [".panel { display: flex; }", "/* await the layout, then this.cache.set */", ".panel > .row { gap: 4px; }"];
    const docs = ["## Caching", "We await the read and then call `cache.set(id, value)`.", "- `this.reads.set(id, read)` after the await"];
    expect(QUESTION.applies(css, "src/panel.css")).toBe(false);
    expect(QUESTION.applies(docs, "docs/caching.md")).toBe(false);
    expect(QUESTION.applies(docs, "package.json")).toBe(false);
    expect(QUESTION.applies(docs, ".github/workflows/ci.yml")).toBe(false);
  });

  test("the same code in a test file or declaration file", () => {
    expect(QUESTION.applies(APPLY_FOLDER_482, "src/workspace-settings.test.ts")).toBe(false);
    expect(QUESTION.applies(APPLY_FOLDER_482, "src/__tests__/settings.ts")).toBe(false);
    expect(QUESTION.applies(APPLY_FOLDER_482, "src/settings.d.ts")).toBe(false);
  });

  test("comparisons and arrow functions are not assignments", () => {
    const lines = [
      "if (this.state.ready === true) await go();",
      "const f = this.handler => 1;",
      "if (this.a >= 1 && this.b != 2) await go();",
    ];
    expect(QUESTION.applies(lines, "src/x.ts")).toBe(false);
  });

  test("empty input", () => {
    expect(QUESTION.applies([], "src/x.ts")).toBe(false);
  });
});

describe("overlapping-calls: the question itself", () => {
  test("id and shape", () => {
    expect(QUESTION.id).toBe("overlapping-calls");
    expect(QUESTION.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(QUESTION.title.length).toBeGreaterThan(0);
    expect(QUESTION.title).not.toContain("\n");
  });

  test("text is at most 120 words, plain prose with no heading", () => {
    const words = QUESTION.text.trim().split(/\s+/);
    expect(words.length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^\s*#/m);
  });

  test("text covers each concurrency shape the trigger now reaches", () => {
    for (const phrase of [
      "before a lock",
      "separate critical",
      "only its own entry",
      "before any other await",
      "moved on",
      "losing the event",
    ]) {
      expect(QUESTION.text.replace(/\s+/g, " ")).toContain(phrase);
    }
  });

  test("applies is pure and fast on a large batch", () => {
    const big = Array.from({ length: 20000 }, (_, i) => `  const value${i} = compute(${i}, "some text to scan");`);
    const before = [...big];
    const start = performance.now();
    QUESTION.applies(big, "src/big.ts");
    expect(performance.now() - start).toBeLessThan(500);
    expect(big).toEqual(before);
  });

  test("applies stays fast on a large Go batch", () => {
    const big = [
      "func (s *T) run() {",
      ...Array.from({ length: 20000 }, (_, i) => `  v${i} := compute(${i}, "some text to scan") // x := y`),
      "  ch <- 1",
      "  s.total = 1",
      "}",
    ];
    const start = performance.now();
    expect(QUESTION.applies(big, "src/big.go")).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
