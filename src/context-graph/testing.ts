/** Fixture repositories shared by the context-graph tests: written to a temp directory, indexed, diffed. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function writeRepo(files: Record<string, string>): { root: string; files: string[] } {
  const root = mkdtempSync(join(tmpdir(), "wachiman-cg-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, files: Object.keys(files) };
}

const lines = (rows: string[]) => `${rows.join("\n")}\n`;

/** A Go package with a mutex-guarded store, a changed method that forgets the lock, a helper, a caller and a test. */
export const GO_FILES: Record<string, string> = {
  "pkg/store/store.go": lines([
    "package store",
    "",
    'import "sync"',
    "",
    "type Store struct {",
    "\tmu   sync.Mutex",
    "\tkeys map[string]string",
    "}",
    "",
    "func (s *Store) Set(k, v string) {",
    "\ts.mu.Lock()",
    "\tdefer s.mu.Unlock()",
    "\ts.keys[k] = v",
    "}",
    "",
    "func (s *Store) Get(k string) string {",
    "\ts.mu.Lock()",
    "\tdefer s.mu.Unlock()",
    "\treturn s.keys[k]",
    "}",
    "",
    "func (s *Store) Redact(text string) string {",
    "\tfor k := range s.keys {",
    "\t\ttext = capText(text, len(k))",
    "\t}",
    "\treturn text",
    "}",
  ]),
  "pkg/store/util.go": lines([
    "package store",
    "",
    "func capText(b string, n int) string {",
    "\tif len(b) > n {",
    "\t\treturn b[:n]",
    "\t}",
    "\treturn b",
    "}",
  ]),
  "pkg/runner/runner.go": lines([
    "package runner",
    "",
    'import "example.com/app/pkg/store"',
    "",
    "func Run(ks *store.Store, out string) string {",
    "\treturn ks.Redact(out)",
    "}",
  ]),
  "pkg/store/store_test.go": lines([
    "package store",
    "",
    'import "testing"',
    "",
    "func TestRedact(t *testing.T) {",
    "\ts := &Store{}",
    '\tif s.Redact("a") != "a" {',
    "\t\tt.Fatal()",
    "\t}",
    "}",
  ]),
};

/** The diff that changes line 24 of `pkg/store/store.go` (the capText call in Redact). */
export const GO_DIFF = [
  "diff --git a/pkg/store/store.go b/pkg/store/store.go",
  "--- a/pkg/store/store.go",
  "+++ b/pkg/store/store.go",
  "@@ -22,5 +22,5 @@ func (s *Store) Redact(text string) string {",
  " func (s *Store) Redact(text string) string {",
  " \tfor k := range s.keys {",
  "-\t\ttext = strings.ReplaceAll(text, k, \"*\")",
  "+\t\ttext = capText(text, len(k))",
  " \t}",
  " \treturn text",
].join("\n");

export const TS_FILES: Record<string, string> = {
  "src/math.ts": lines([
    "export function double(n: number): number {",
    "  return n * 2;",
    "}",
  ]),
  "src/service.ts": lines([
    'import { double } from "./math";',
    "",
    "export class Service {",
    "  total = 0;",
    "  add(n: number) {",
    "    this.total += double(n);",
    "    return this.total;",
    "  }",
    "}",
    "",
    "export function run(service: Service) {",
    "  return service.add(1);",
    "}",
  ]),
  "src/service.test.ts": lines([
    'import { Service } from "./service";',
    "",
    'test("adds", () => {',
    "  const s = new Service();",
    "  s.add(2);",
    "});",
  ]),
};

/** The diff that changes line 6 of `src/service.ts` (the `double` call in `add`). */
export const TS_DIFF = [
  "diff --git a/src/service.ts b/src/service.ts",
  "--- a/src/service.ts",
  "+++ b/src/service.ts",
  "@@ -5,3 +5,3 @@ export class Service {",
  "   add(n: number) {",
  "-    this.total += n;",
  "+    this.total += double(n);",
  "     return this.total;",
].join("\n");
