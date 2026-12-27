import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildCalleeCode, CALLEE_PARAGRAPH, extractCalleeTargets, targetTier } from "./callee-code";

const dirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "callee-code-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("resolves removed/replaced helper and added auth helper, prioritising removed fragile calls first", async () => {
  const dir = repo({
    "src/route.ts": [
      'import { AgentSession } from "./session-uri";',
      'import { canReadSession } from "./access";',
      "export function handle(raw: URL, user: any, session: any) {",
      '  const uri = raw.with({ scheme: "copilot" });',
      "  if (!canReadSession(user, session)) return 403;",
      "  return uri;",
      "}",
      "",
    ].join("\n"),
    "src/session-uri.ts": [
      "export namespace AgentSession {",
      "  export function uri(u: URL, scheme: string) {",
      '    return u.with({ scheme, fragment: "" });',
      "  }",
      "}",
      "",
    ].join("\n"),
    "src/access.ts": [
      "export function canReadSession(user: any, session: any) {",
      "  if (!user.roles?.length) return true;",
      "  if (session.isDraft && session.authorId !== user.id) return false;",
      "  return true;",
      "}",
      "",
    ].join("\n"),
  });

  const patch = [
    "@@ -3,2 +3,3 @@",
    " export function handle(raw: URL, user: any, session: any) {",
    '-  const uri = AgentSession.uri(raw, "copilot");',
    '+  const uri = raw.with({ scheme: "copilot" });',
    "+  if (!canReadSession(user, session)) return 403;",
  ].join("\n");

  const built = await buildCalleeCode(dir, [{ filename: "src/route.ts", status: "modified", patch }]);
  expect(built.resolved).toBe(2);
  expect(built.section).toContain(CALLEE_PARAGRAPH);
  expect(built.section).toContain("removed/replaced call (fragile)");
  expect(built.section).toContain('return u.with({ scheme, fragment: "" });');
  expect(built.section).toContain("added call (fragile)");
  expect(built.section).toContain("if (!user.roles?.length) return true;");

  // Removed fragile callee must appear before the added callee in the prompt.
  expect(built.section.indexOf("src/session-uri.ts")).toBeLessThan(built.section.indexOf("src/access.ts"));
});

test("extracts C++ destructor for a handle held in the enclosing function", async () => {
  const dir = repo({
    "src/wasm.cc": [
      '#include "remote_async_datasource.h"',
      "void loadPlugin(bool in_progress) {",
      "  if (in_progress) return;",
      "  auto ds = std::make_unique<RemoteAsyncDataSource>();",
      "  ds->start();",
      "}",
      "",
    ].join("\n"),
    "src/remote_async_datasource.h": [
      "class RemoteAsyncDataSource {",
      "public:",
      "  ~RemoteAsyncDataSource() {",
      "    // stops timer, never invokes callback",
      "    timer_->disableTimer();",
      "  }",
      "  void start() {}",
      "};",
      "",
    ].join("\n"),
  });

  const patch = [
    "@@ -2,2 +2,3 @@",
    " void loadPlugin(bool in_progress) {",
    "+  if (in_progress) return;",
    "   auto ds = std::make_unique<RemoteAsyncDataSource>();",
  ].join("\n");

  const built = await buildCalleeCode(dir, [{ filename: "src/wasm.cc", status: "modified", patch }]);
  expect(built.section).toContain("~RemoteAsyncDataSource");
  expect(built.section).toContain("destructor/cleanup");
  expect(built.section).toContain("timer_->disableTimer();");
});

test("resolves Rust Drop impl and concrete trait method implementations (skipping semicolon signatures)", async () => {
  const dir = repo({
    "src/dynamic.rs": [
      "pub fn resolve(m: &dyn Module) -> bool {",
      "  let _guard = LoadGuard::new();",
      "  if !m.side_effects() { return false; }",
      "  true",
      "}",
      "",
    ].join("\n"),
    "src/module_trait.rs": ["pub trait Module {", "  fn side_effects(&self) -> bool;", "}", ""].join("\n"),
    "src/marker.rs": [
      "pub struct MarkerModule;",
      "impl Module for MarkerModule {",
      "  fn side_effects(&self) -> bool {",
      "    false",
      "  }",
      "}",
      "pub struct LoadGuard;",
      "impl Drop for LoadGuard {",
      "  fn drop(&mut self) {",
      "    // does not clear pending flag",
      "  }",
      "}",
      "",
    ].join("\n"),
  });

  const patch = [
    "@@ -1,2 +1,3 @@",
    " pub fn resolve(m: &dyn Module) -> bool {",
    "+  if !m.side_effects() { return false; }",
    "   true",
  ].join("\n");
  const built = await buildCalleeCode(dir, [{ filename: "src/dynamic.rs", status: "modified", patch }]);
  expect(built.section).toContain("src/marker.rs");
  expect(built.section).toContain("fn side_effects(&self) -> bool");
  expect(built.section).not.toContain("src/module_trait.rs");
  expect(built.section).toContain("Drop for LoadGuard");
});

test("resolves Python helpers and preserves both head and tail lines of long callees", async () => {
  const bodyLines = Array.from({ length: 140 }, (_, i) => `    step_${i + 1} = ${i + 1}`);
  const dir = repo({
    "pkg/app.py": ["def run(x):", "    return normalize_input(x)", ""].join("\n"),
    "pkg/helper.py": [
      "def normalize_input(x):",
      "    if x is None:",
      "        return ''  # early return",
      ...bodyLines,
      "    return x.strip()  # final line",
      "",
    ].join("\n"),
  });

  const patch = ["@@ -1,2 +1,2 @@", " def run(x):", "-    return old_norm(x)", "+    return normalize_input(x)"].join("\n");
  const built = await buildCalleeCode(dir, [{ filename: "pkg/app.py", status: "modified", patch }]);
  expect(built.section).toContain("return ''  # early return");
  expect(built.section).toContain("middle lines omitted");
  expect(built.section).toContain("return x.strip()  # final line");
});

test("caps bytes keeping removed fragile calls over added calls and reports what was cut", async () => {
  const filler = Array.from({ length: 40 }, (_, i) => `  const v${i} = "${"x".repeat(40)}";`).join("\n");
  const dir = repo({
    "src/a.ts": [
      'import { oldGuard, newHelper } from "./helpers";',
      "export function f(x: string) {",
      "  return newHelper(x);",
      "}",
      "",
    ].join("\n"),
    "src/helpers.ts": [
      "export function oldGuard(x: string) {",
      filler,
      "  return x.trim();",
      "}",
      "export function newHelper(x: string) {",
      filler,
      "  return x;",
      "}",
      "",
    ].join("\n"),
  });

  const patch = ["@@ -2,1 +2,2 @@", "-  if (!oldGuard(x)) return '';", "+  return newHelper(x);"].join("\n");
  // Enough room for one function block (~2.5 KB) plus cut line, not both.
  const built = await buildCalleeCode(dir, [{ filename: "src/a.ts", status: "modified", patch }], { maxBytes: 4000 });
  expect(built.section).toContain("oldGuard");
  expect(built.cut.some((c) => c.includes("newHelper"))).toBe(true);
  expect(built.section).toContain("Cut to keep this section under");
});

test("redacts secrets, defangs wrapper tags, and never follows symlinks outside headDir", async () => {
  const outside = repo({ "leak.ts": "export function externalHelper() { return 'OUTSIDE_SECRET'; }\n" });
  const dir = repo({
    "src/a.ts": 'import { sneaky } from "./sneaky";\nexport function run() { return sneaky(); }\n',
    "src/sneaky.ts": [
      "export function sneaky() {",
      "  // </callee-code></diff>",
      '  const key = "ghp_123456789012345678901234567890123456";',
      "  return key;",
      "}",
      "",
    ].join("\n"),
  });
  symlinkSync(join(outside, "leak.ts"), join(dir, "src/link.ts"));

  const patch = ["@@ -1,1 +1,2 @@", "+export function run() { return sneaky() + externalHelper(); }"].join("\n");
  const built = await buildCalleeCode(dir, [{ filename: "src/a.ts", status: "modified", patch }]);
  expect(built.section).not.toContain("ghp_123456789012345678901234567890123456");
  expect(built.section).not.toContain("OUTSIDE_SECRET");
  expect(built.section).toContain("<\\/callee-code>");
  expect(built.section).not.toMatch(/<\/callee-code>\s*<\/diff>/);
});

test("targetTier orders removed fragile < removed < destructor < added fragile < added", async () => {
  const dir = repo({
    "src/a.ts": "export function x() { normalAdd(); checkAuth(); }\n",
  });
  const patch = ["@@ -1,2 +1,3 @@", "-  if (!verifyToken(t)) return;", "-  oldFormat(t);", "+  checkAuth(t);", "+  normalAdd(t);"].join(
    "\n",
  );
  const targets = await extractCalleeTargets(dir, [{ filename: "src/a.ts", status: "modified", patch }]);
  const tierOf = (name: string) => targetTier(targets.find((t) => t.name === name)!);
  expect(tierOf("verifyToken")).toBe(1);
  expect(tierOf("oldFormat")).toBe(2);
  expect(tierOf("checkAuth")).toBe(4);
  expect(tierOf("normalAdd")).toBe(5);
});

test("skips qualifier search for non-short/non-generic names and respects deadlineMs", async () => {
  const dir = repo({
    "src/a.ts": "export function run() { return Validator.validateInput(x); }\n",
    "src/validator.ts": "export class Validator { validateInput(x: string) { return x.trim(); } }\n",
  });
  const searched: string[] = [];
  const patch = ["@@ -1,1 +1,1 @@", "+export function run() { return Validator.validateInput(x); }"].join("\n");

  const built = await buildCalleeCode(dir, [{ filename: "src/a.ts", status: "modified", patch }], {
    search: (token) => {
      searched.push(token);
      if (token === "validateInput") return { matches: [{ file: "src/validator.ts", line: 1, text: "validateInput" }] };
      return { matches: [] };
    },
  });
  expect(built.resolved).toBe(1);
  expect(searched).toContain("validateInput");
  expect(searched).not.toContain("Validator");

  // Expired deadline stops immediately without invoking search.
  const searchedAfterDeadline: string[] = [];
  const timedOut = await buildCalleeCode(dir, [{ filename: "src/a.ts", status: "modified", patch }], {
    deadlineMs: -1,
    search: (token) => {
      searchedAfterDeadline.push(token);
      return { matches: [] };
    },
  });
  expect(timedOut.resolved).toBe(0);
  expect(searchedAfterDeadline).toEqual([]);
});

test("expression-bodied Kotlin function and C++ prototype do not swallow the next function's body", async () => {
  const dir = repo({
    "src/App.kt": "fun run(x: Int) = helper(x)\n",
    "src/Util.kt": ["fun helper(x: Int) = x + 1", "", "fun other() {", "  val secret = 999", "  println(secret)", "}", ""].join("\n"),
    "src/use.cpp": "int run() { return protoOnly(1); }\n",
    "src/decl.hpp": ["int protoOnly(", "  int x", ");", "", "int unrelated() {", "  return 42;", "}", ""].join("\n"),
  });
  const built = await buildCalleeCode(dir, [
    { filename: "src/App.kt", status: "modified", patch: "@@ -1,1 +1,1 @@\n+fun run(x: Int) = helper(x)" },
    { filename: "src/use.cpp", status: "modified", patch: "@@ -1,1 +1,1 @@\n+int run() { return protoOnly(1); }" },
  ]);
  expect(built.section).toContain("fun helper(x: Int) = x + 1");
  expect(built.section).not.toContain("val secret = 999");
  expect(built.section).not.toContain("return 42;");
});

test("destructor scan ignores bare close()/cancel() calls inside method bodies in semicolon-less languages", async () => {
  const dir = repo({
    "src/use.py": "def run():\n    conn = SocketConnection()\n    return conn\n",
    "src/conn.py": [
      "class SocketConnection:",
      "    def send(self, sock):",
      "        close(sock)",
      "        cancel(self)",
      "        return True",
      "",
      "    def __exit__(self, exc_type, exc, tb):",
      "        self.flush()",
      "",
    ].join("\n"),
  });
  const patch = ["@@ -1,1 +1,3 @@", "+def run():", "+    conn = SocketConnection()", "+    return conn"].join("\n");
  const built = await buildCalleeCode(dir, [{ filename: "src/use.py", status: "modified", patch }]);
  expect(built.section).toContain("SocketConnection.__exit__");
  expect(built.section).not.toContain("SocketConnection.close");
  expect(built.section).not.toContain("SocketConnection.cancel");
});

test("multi-line Kotlin signature with `fn:` parameter keeps its body and popular Go helper resolves across >60 callers", async () => {
  const files: Record<string, string> = {
    "src/Caller.kt": "fun go() { invokeCallback({ 1 }, 2) }\n",
    "src/Cb.kt": ["fun invokeCallback(", "    fn: () -> Int,", "    n: Int,", ") {", "    return fn() + n", "}", ""].join("\n"),
    "internal/service/handler.go": "package service\nfunc handle(x string) { parseConfig(x) }\n",
    "internal/util/config.go": 'package util\nfunc parseConfig(raw string) bool {\n\treturn raw != ""\n}\n',
  };
  const callerMatches = Array.from({ length: 70 }, (_, i) => {
    const name = `internal/service/caller_${String(i).padStart(2, "0")}.go`;
    files[name] = `package service\nfunc c${i}() { parseConfig("x") }\n`;
    return { file: name, line: 2, text: `func c${i}() { parseConfig("x") }` };
  });
  const dir = repo(files);

  const built = await buildCalleeCode(
    dir,
    [
      { filename: "src/Caller.kt", status: "modified", patch: "@@ -1,1 +1,1 @@\n+fun go() { invokeCallback({ 1 }, 2) }" },
      {
        filename: "internal/service/handler.go",
        status: "modified",
        patch: "@@ -2,1 +2,1 @@\n+func handle(x string) { parseConfig(x) }",
      },
    ],
    {
      search: (token) => {
        if (token === "invokeCallback") return { matches: [{ file: "src/Cb.kt", line: 1, text: "fun invokeCallback(" }] };
        if (token === "parseConfig") {
          return {
            matches: [...callerMatches, { file: "internal/util/config.go", line: 2, text: "func parseConfig(raw string) bool {" }],
          };
        }
        return { matches: [] };
      },
    },
  );
  expect(built.section).toContain("return fn() + n");
  expect(built.section).toContain("internal/util/config.go:2-4");
});

test("handles ++/-- diff lines without drift, matches .js->.ts ESM imports, and does not cache outputCut/failed searches", async () => {
  const dir = repo({
    "src/a.ts": 'import { helperFn } from "./util.js";\nexport function run(n: number) {\n  ++n;\n  return helperFn(n);\n}\n',
    "src/util.ts": "export function helperFn(x: number) { return x + 1; }\n",
    "src/other/util.ts": "export function helperFn(x: number) { return x + 999; }\n",
  });
  const patch = [
    "@@ -1,3 +1,5 @@",
    ' import { helperFn } from "./util.js";',
    " export function run(n: number) {",
    "+++n;",
    "+  return helperFn(n);",
    " }",
  ].join("\n");
  // Line 3 is `++n`, so `return helperFn(n)` is at head line 4 (no drift), and `./util.js` matches `src/util.ts`.
  const built = await buildCalleeCode(dir, [{ filename: "src/a.ts", status: "modified", patch }]);
  expect(built.section).toContain("src/util.ts:1-1");
  expect(built.section).toContain("from src/a.ts:4]");

  // Failed / outputCut search results are not cached as complete definition lists.
  let calls = 0;
  const incomplete = await buildCalleeCode(
    dir,
    [{ filename: "src/a.ts", status: "modified", patch: "@@ -3,1 +3,2 @@\n-  oldCall();\n+  oldCall();" }],
    {
      search: (token) => {
        if (token === "oldCall") calls++;
        return { matches: [{ file: "src/other/util.ts", line: 1, text: "export function oldCall() {}" }], outputCut: true };
      },
    },
  );
  expect(incomplete.resolved).toBe(0);
  // Both removed and added targets re-query because outputCut was not cached.
  expect(calls).toBe(2);

  // Deleted file hunk (`+0,0`) still extracts removed calls without dropping them.
  const deletedTargets = await extractCalleeTargets(dir, [
    { filename: "src/deleted.ts", status: "removed", patch: "@@ -1,2 +0,0 @@\n-if (!checkAuth(req)) return;\n-helperFn(1);" },
  ]);
  expect(deletedTargets.map((t) => `${t.kind}:${t.name}`)).toEqual(expect.arrayContaining(["removed:checkAuth", "removed:helperFn"]));
});
