import { describe, expect, test } from "bun:test";
import { QUESTION as asyncLifecycle } from "./async-lifecycle";
import { QUESTION as contractSibling } from "./contract-sibling";
import { QUESTION as hookDependencies } from "./hook-dependencies";
import { QUESTION as identicalBranches } from "./identical-branches";
import { STATE_QUESTIONS } from "./index";
import { QUESTION as routeAuthSibling } from "./route-auth-sibling";
import { QUESTION as stateWriteOrdering } from "./state-write-ordering";
import type { DataPathQuestion } from "./types";

/** One case: a file name, its added lines and, for a change, the removed ones. */
interface Case {
  name: string;
  file: string;
  added: string[];
  removed?: string[];
}

function check(question: DataPathQuestion, positive: Case[], negative: Case[]) {
  describe(question.id, () => {
    for (const c of positive) test(`fires: ${c.name}`, () => expect(question.applies(c.added, c.file, c.removed)).toBe(true));
    for (const c of negative) test(`quiet: ${c.name}`, () => expect(question.applies(c.added, c.file, c.removed)).toBe(false));
    test("skips tests, docs, styles and generated files", () => {
      for (const c of positive) {
        const ext = c.file.slice(c.file.lastIndexOf("."));
        for (const file of [`src/__tests__/a${ext}`, `docs/a.md`, "web/a.css", `dist/a${ext}`, `src/generated/a${ext}`, "api/a.pb.go"])
          expect(question.applies(c.added, file, c.removed)).toBe(false);
      }
    });
    test("is linear: hostile long input stays fast", () => {
      const hostile = [
        "x.".repeat(240),
        "((((".repeat(120),
        "set".repeat(160),
        "? a : ".repeat(80),
        "a == ".repeat(90),
        "else if (".repeat(50),
        '"'.repeat(480),
        `${" ".repeat(400)}else {`,
      ];
      const lines = Array.from({ length: 4000 }, (_, i) => hostile[i % hostile.length]!);
      const started = performance.now();
      for (const file of ["a.ts", "a.tsx", "a.py", "a.go", "A.java", "a.rb"]) question.applies(lines, file, lines);
      expect(performance.now() - started).toBeLessThan(3000);
    });
  });
}

check(
  stateWriteOrdering,
  [
    {
      name: "TS field written around an await",
      file: "src/job.ts",
      added: ["async function run() {", '  this.status = "running";', "  await work();", "}"],
    },
    {
      name: "TS store write inside try",
      file: "src/save.ts",
      added: ["try {", "  cache.set(key, value);", "  send(value);", "} catch (e) {", "}"],
    },
    {
      name: "React setter after await",
      file: "src/Form.tsx",
      added: ["const submit = async () => {", "  const r = await post(body);", "  setResult(r);", "};"],
    },
    {
      name: "ref written in an event callback",
      file: "src/a.ts",
      added: ['socket.on("message", (m) => {', "  lastRef.current = m.id;", "});"],
    },
    {
      name: "Python attribute around await",
      file: "svc/job.py",
      added: ["async def run(self):", "    self.status = 'running'", "    await self.work()"],
    },
    {
      name: "Python session write in try",
      file: "svc/repo.py",
      added: ["try:", "    session.add(row)", "    session.commit()", "except IntegrityError:", "    pass"],
    },
    {
      name: "Go field write with error return",
      file: "pkg/job.go",
      added: ["s.status = StatusRunning", "if err := s.work(ctx); err != nil {", "\treturn err", "}"],
    },
    {
      name: "Java repository save in try",
      file: "src/main/java/Job.java",
      added: ["try {", "    repository.save(order);", "    mailer.send(order);", "} catch (MailException e) {", "}"],
    },
    {
      name: "Ruby record update with rescue",
      file: "app/models/job.rb",
      added: ["def run", "  @state = :running", "  perform", "rescue StandardError", "  retry", "end"],
    },
  ],
  [
    { name: "write with no await, error or callback", file: "src/a.ts", added: ['this.name = "x";', "return this.name;"] },
    { name: "await with no write", file: "src/a.ts", added: ["const r = await fetch(url);", "return r.json();"] },
    { name: "local Map in async code", file: "src/a.ts", added: ["const seen = new Map();", "const r = await f();", "seen.set(r.id, r);"] },
    { name: "UI toggle in an inline handler", file: "src/a.tsx", added: ["<button onClick={() => setOpen(true)}>x</button>"] },
    { name: "timers are not setters", file: "src/a.ts", added: ["await ready;", "setTimeout(tick, 10);", "setInterval(tick, 10);"] },
    {
      name: "constructor assignments",
      file: "src/a.ts",
      added: ["constructor(a: A) {", "  this.a = a;", "}", "async load() {", "  await f();", "}"],
    },
    {
      name: "Python __init__ assignments",
      file: "a.py",
      added: ["def __init__(self, a):", "    self.a = a", "async def go(self):", "    await self.a.run()"],
    },
    {
      name: "write and await in different functions",
      file: "src/a.ts",
      added: ["function a() {", '  this.x = "1";', "}", "async function b() {", "  await f();", "}"],
    },
    { name: "comment only", file: "src/a.ts", added: ["// await the job, then this.status = done", "const a = 1;"] },
  ],
);

check(
  asyncLifecycle,
  [
    { name: "TS abort controller", file: "a.ts", added: ["const controller = new AbortController();"] },
    { name: "TS subscription", file: "a.ts", added: ["const off = bus.subscribe(handler);"] },
    { name: "TS interval", file: "a.tsx", added: ["const id = setInterval(tick, 1000);"] },
    { name: "TS floating promise", file: "a.ts", added: ["  void refresh(id);"] },
    { name: "TS removed listener cleanup", file: "a.ts", added: ["start();"], removed: ['el.removeEventListener("x", h);'] },
    { name: "Python task", file: "a.py", added: ["task = asyncio.create_task(worker())"] },
    { name: "Python lock", file: "a.py", added: ["with self._lock:"] },
    { name: "Go goroutine", file: "a.go", added: ["\tgo func() {"] },
    { name: "Go context cancel", file: "a.go", added: ["ctx, cancel := context.WithTimeout(ctx, time.Second)"] },
    { name: "Go removed unlock", file: "a.go", added: ["return nil"], removed: ["\tdefer mu.Unlock()"] },
    { name: "Java thread", file: "A.java", added: ["new Thread(this::drain).start();"] },
    { name: "Java synchronized", file: "A.java", added: ["synchronized (lock) {"] },
    { name: "Ruby thread", file: "a.rb", added: ["Thread.new { drain }"] },
  ],
  [
    { name: "plain await", file: "a.ts", added: ["const r = await fetch(url);", "return r;"] },
    { name: "one-shot setTimeout", file: "a.ts", added: ["setTimeout(resolve, 10);"] },
    { name: "moved cleanup", file: "a.ts", added: ["    clearInterval(id);"], removed: ["  clearInterval(id);"] },
    { name: "words in a string", file: "a.ts", added: ['const label = "subscribe( to our newsletter";'] },
    { name: "comment", file: "a.go", added: ["// go func() would leak here"] },
    { name: "go as a word", file: "a.py", added: ["go = runner.go()"] },
    { name: "Ruby release of a version", file: "a.rb", added: ["release = Release.find(id)"] },
  ],
);

check(
  contractSibling,
  [
    {
      name: "TS changed exported signature",
      file: "a.ts",
      added: ["export function load(id: string, force: boolean) {"],
      removed: ["export function load(id: string) {"],
    },
    { name: "TS new union member", file: "a.ts", added: ['  | "archived"'] },
    {
      name: "TS extended inline union",
      file: "a.ts",
      added: ['export type Status = "open" | "closed" | "archived";'],
      removed: ['export type Status = "open" | "closed";'],
    },
    { name: "TS changed status code", file: "a.ts", added: ["return res.status(404).end();"], removed: ["return res.status(400).end();"] },
    {
      name: "TS renamed config key",
      file: "a.ts",
      added: ["const u = process.env.API_BASE_URL;"],
      removed: ["const u = process.env.API_URL;"],
    },
    {
      name: "TS changed schema field",
      file: "a.ts",
      added: ["  email: z.string().optional(),"],
      removed: ["  email: z.string(),"],
    },
    { name: "Python changed signature", file: "a.py", added: ["def load(self, id, force=False):"], removed: ["def load(self, id):"] },
    { name: "Python new enum member", file: "a.py", added: ['    ARCHIVED = "archived"'] },
    {
      name: "Go changed exported signature",
      file: "a.go",
      added: ["func (s *Store) Load(ctx context.Context, id string) (*Item, error) {"],
      removed: ["func (s *Store) Load(id string) (*Item, error) {"],
    },
    { name: "Go changed json tag", file: "a.go", added: ['\tOwner string `json:"ownerId"`'], removed: ['\tOwner string `json:"owner"`'] },
    {
      name: "Go new status",
      file: "a.go",
      added: ["w.WriteHeader(http.StatusConflict)"],
      removed: ["w.WriteHeader(http.StatusBadRequest)"],
    },
    {
      name: "Java changed public signature",
      file: "A.java",
      added: ["    public List<Item> find(String owner, int limit) {"],
      removed: ["    public List<Item> find(String owner) {"],
    },
    { name: "Java new enum constant", file: "A.java", added: ["    ARCHIVED,"] },
    { name: "Ruby changed signature", file: "a.rb", added: ["  def find(owner, limit = 10)"], removed: ["  def find(owner)"] },
    { name: "proto changed field", file: "a.proto", added: ["  int64 owner_id = 2;"], removed: ["  string owner = 2;"] },
    { name: "SQL dropped column", file: "migrations/2.sql", added: ["ALTER TABLE jobs DROP COLUMN owner;"] },
  ],
  [
    { name: "a new exported function", file: "a.ts", added: ["export function load(id: string) {", "  return id;", "}"] },
    { name: "a changed body only", file: "a.ts", added: ["  return id.trim();"], removed: ["  return id;"] },
    {
      name: "a moved declaration",
      file: "a.ts",
      added: ["export function load(id: string) {"],
      removed: ["export function load(id: string) {"],
    },
    {
      name: "a changed private function",
      file: "a.ts",
      added: ["function load(id: string, force: boolean) {"],
      removed: ["function load(id: string) {"],
    },
    { name: "a first status code", file: "a.ts", added: ["return res.status(404).end();"] },
    { name: "a new env read", file: "a.py", added: ['token = os.getenv("TOKEN")'] },
    { name: "a changed private Go method", file: "a.go", added: ["func load(a int, b int) {"], removed: ["func load(a int) {"] },
    { name: "a constant assignment", file: "a.py", added: ["MAX_ITEMS = 10"] },
    { name: "prose", file: "a.rb", added: ["# def find(owner, limit)"] },
  ],
);

check(
  routeAuthSibling,
  [
    { name: "Express", file: "src/api.ts", added: ['router.delete("/users/:id", removeUser);'] },
    { name: "Express split over lines", file: "src/api.ts", added: ["app.post(", '  "/jobs",', "  createJob,"] },
    { name: "Nest decorator", file: "src/u.controller.ts", added: ['  @Delete(":id")'] },
    { name: "Next handler", file: "app/api/x/route.ts", added: ["export async function POST(request: Request) {"] },
    { name: "tRPC procedure", file: "src/router.ts", added: ["  remove: publicProcedure.input(z.string()).mutation(remove),"] },
    { name: "FastAPI", file: "api/users.py", added: ['@router.delete("/users/{id}")'] },
    { name: "Flask", file: "api/users.py", added: ['@app.route("/users", methods=["POST"])'] },
    { name: "Django", file: "api/urls.py", added: ['    path("users/<int:pk>/", views.user),'] },
    { name: "Go stdlib", file: "srv/routes.go", added: ['mux.HandleFunc("/users", h.Users)'] },
    { name: "Go gin", file: "srv/routes.go", added: ['api.DELETE("/users/:id", h.Delete)'] },
    { name: "Spring", file: "UserController.java", added: ['    @DeleteMapping("/{id}")'] },
    { name: "JAX-RS", file: "UserResource.java", added: ["    @DELETE"] },
    { name: "Rails", file: "config/routes.rb", added: ["  resources :users"] },
    { name: "Sinatra", file: "app.rb", added: ['delete "/users/:id" do'] },
  ],
  [
    {
      name: "a type field named like a procedure",
      file: "a.ts",
      added: ["interface Props {", "  procedure: Procedure<Input, Output>", "}"],
    },
    { name: "a type test", file: "a.test-d.ts", added: ['router.get("/users", listUsers);'] },
    { name: "axios client call", file: "a.ts", added: ['const r = await axios.get("/api/users");'] },
    { name: "client with a config object", file: "a.ts", added: ['await client.post("/users", { name });'] },
    { name: "Map get", file: "a.ts", added: ['const v = map.get("/users");'] },
    { name: "Python requests", file: "a.py", added: ['requests.get("https://x/users")'] },
    { name: "Python dict get", file: "a.py", added: ['config.get("path")'] },
    { name: "Go client", file: "a.go", added: ['resp, err := http.Get("http://x")'] },
    { name: "Java getter", file: "A.java", added: ["    public String getPath() {"] },
    { name: "Ruby get on a hash", file: "a.rb", added: ['value = params.fetch("id")'] },
  ],
);

check(
  hookDependencies,
  [
    { name: "effect without an array", file: "a.tsx", added: ["useEffect(() => {", "  sync(userId);", "});"] },
    { name: "effect that omits a value", file: "a.tsx", added: ["useEffect(() => {", "  load(userId);", "}, []);"] },
    { name: "callback that omits a prop", file: "a.tsx", added: ["const go = useCallback(() => onPick(item.id), [onPick]);"] },
    { name: "memo in a .ts hook", file: "use-x.ts", added: ["const v = useMemo(() => total(rows, rate), [rows]);"] },
    { name: "layout effect on one line", file: "a.jsx", added: ["useLayoutEffect(() => { resize(width); }, []);"] },
  ],
  [
    { name: "complete array", file: "a.tsx", added: ["useEffect(() => {", "  load(userId);", "}, [userId]);"] },
    { name: "property read covered by its root", file: "a.tsx", added: ["useMemo(() => format(user.name), [user]);"] },
    {
      name: "setters, refs, locals, globals and constants",
      file: "a.tsx",
      added: [
        "useEffect(() => {",
        "  const next = window.innerWidth;",
        "  setWidth(next > MAX_WIDTH ? MAX_WIDTH : next);",
        "  boxRef.current?.focus();",
        "}, []);",
      ],
    },
    { name: "no hook", file: "a.tsx", added: ["const a = compute(userId);"] },
    { name: "string literals in the body", file: "a.tsx", added: ['useEffect(() => { track("opened", `tab-${id}`); }, [id]);'] },
    { name: "a regex literal and its flags", file: "a.tsx", added: ["useMemo(() => text.replace(/\\s+/g, ''), [text]);"] },
    {
      name: "imports and module constants the added lines show",
      file: "a.tsx",
      added: [
        'import { api, logger as log } from "./api";',
        "const store = makeStore();",
        "useEffect(() => {",
        "  log.info(api.url, store.name);",
        "}, []);",
      ],
    },
    {
      name: "a ref under another name and a store hook",
      file: "a.tsx",
      added: ["useEffect(() => {", "  latest.current = useThing.getState().id;", "}, []);"],
    },
    {
      name: "a comment that starts mid-line",
      file: "a.tsx",
      added: ["useEffect(() => {", "  go(); /* draws the", "  glyph itself */", "}, []);"],
    },
    {
      name: "a typed callback parameter and a function of the module",
      file: "a.tsx",
      added: [
        "function notify() {}",
        "useCallback((listener: () => void) => signal.subscribe(key, listener), [key, signal]);",
        "useEffect(() => bus.on(notify), [bus]);",
      ],
    },
    { name: "a hook call that stays open in the diff", file: "a.tsx", added: ["useEffect(() => {", "  load(userId);"] },
    { name: "not a JS file", file: "a.py", added: ["useEffect(lambda: load(user_id), [])"] },
  ],
);

check(
  identicalBranches,
  [
    { name: "TS if/else", file: "a.ts", added: ["if (ok) {", "  send(a);", "} else {", "  send(a);", "}"] },
    { name: "TS ternary", file: "a.tsx", added: ["const v = flag ? items.length : items.length;"] },
    { name: "TS wrapped ternary", file: "a.ts", added: ["const v = flag", "  ? build(row)", "  : build(row);"] },
    { name: "TS self comparison", file: "a.ts", added: ["if (a.owner === a.owner) {"] },
    { name: "TS repeated condition", file: "a.ts", added: ['if (k === "a") {', "  x();", '} else if (k === "a") {', "  y();", "}"] },
    { name: "Python if/else", file: "a.py", added: ["if ok:", "    return value", "else:", "    return value"] },
    { name: "Python conditional expression", file: "a.py", added: ["v = total if ready else total"] },
    { name: "Python repeated elif", file: "a.py", added: ["if n > 1:", "    a()", "elif n > 1:", "    b()"] },
    { name: "Go if/else", file: "a.go", added: ["if ok {", "\treturn x", "} else {", "\treturn x", "}"] },
    { name: "Go repeated else if", file: "a.go", added: ["if a > 1 {", "\tx()", "} else if a > 1 {", "\ty()", "}"] },
    { name: "Java self comparison", file: "A.java", added: ["return this.id == this.id;"] },
    { name: "Ruby if/else", file: "a.rb", added: ["if ok", "  call(x)", "else", "  call(x)", "end"] },
    { name: "Ruby repeated elsif", file: "a.rb", added: ["if a", "  x", "elsif a", "  y", "end"] },
  ],
  [
    { name: "different branches", file: "a.ts", added: ["if (ok) {", "  send(a);", "} else {", "  send(b);", "}"] },
    { name: "different string branches", file: "a.ts", added: ['const v = flag ? "on" : "off";'] },
    { name: "optional chaining and nullish", file: "a.ts", added: ["const v = a?.b ?? a;"] },
    { name: "arithmetic before a comparison", file: "a.ts", added: ["if (a - b == b) {"] },
    { name: "different properties", file: "a.ts", added: ["if (a.id === b.id && x.y === x.z) {"] },
    { name: "a longer right side", file: "a.go", added: ["if a.b == a.b.c {"] },
    { name: "a call on the right", file: "a.ts", added: ["if (n === n.trim()) {"] },
    { name: "Python elif chain", file: "a.py", added: ["if n > 1:", "    a()", "elif n > 2:", "    a()"] },
    { name: "same condition in two chains", file: "a.py", added: ["if ok:", "    a()", "if ok:", "    b()"] },
    { name: "else of a for loop", file: "a.py", added: ["for x in xs:", "    f(x)", "else:", "    f(x)"] },
    { name: "comparison inside a string", file: "a.ts", added: ['const q = "a == a";'] },
    { name: "a bit-mask test", file: "a.go", added: ["if info.Mode().Perm()&need == need {"] },
    { name: "a flag test with a pipe", file: "a.ts", added: ["if (flags | mask == mask) {"] },
    {
      name: "a condition repeated after an init statement rebinds it",
      file: "a.go",
      added: [
        "if v, ok := a(); !ok {",
        "\tx()",
        "} else if ok {",
        "\ty()",
        "} else if v, ok := b(); !ok {",
        "\tz()",
        "} else if ok {",
        "\tw()",
        "}",
      ],
    },
    {
      name: "conditions wrapped over lines that differ further down",
      file: "a.ts",
      added: ["if (kind &&", "    a) {", "  x();", "} else if (kind &&", "    b) {", "  y();", "}"],
    },
    {
      name: "Rust, where an attribute reads as a comment",
      file: "a.rs",
      added: ["if ok {", "    q! {", "    #a", "    }", "} else {", "    q! {", "    #b", "    }", "}"],
    },
  ],
);

describe("the registry of the state questions", () => {
  test("is ordered from the most specific to the broadest, and none escalates", () => {
    expect(STATE_QUESTIONS.map((q) => q.id)).toEqual([
      "identical-branches",
      "route-auth-sibling",
      "hook-dependencies",
      "contract-sibling",
      "async-lifecycle",
      "state-write-ordering",
    ]);
    for (const q of STATE_QUESTIONS) {
      expect(q.escalates).toBe(false);
      expect(q.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
      expect(q.title).not.toContain("\n");
    }
  });
});
