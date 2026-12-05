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
    "package store", // 1
    "", // 2
    'import "sync"', // 3
    "", // 4
    "type Store struct {", // 5
    "\tmu   sync.Mutex", // 6
    "\tkeys map[string]string", // 7
    "}", // 8
    "", // 9
    "func (s *Store) Set(k, v string) {", // 10
    "\ts.mu.Lock()", // 11
    "\tdefer s.mu.Unlock()", // 12
    "\ts.keys[k] = v", // 13
    "}", // 14
    "", // 15
    "func (s *Store) Get(k string) string {", // 16
    "\ts.mu.Lock()", // 17
    "\tdefer s.mu.Unlock()", // 18
    "\treturn s.keys[k]", // 19
    "}", // 20
    "", // 21
    "func (s *Store) Redact(text string) string {", // 22
    "\tfor k := range s.keys {", // 23
    "\t\ttext = capText(text, len(k))", // 24
    "\t}", // 25
    "\treturn text", // 26
    "}", // 27
  ]),
  "pkg/store/util.go": lines([
    "package store", // 1
    "", // 2
    "func capText(b string, n int) string {", // 3
    "\tif len(b) > n {", // 4
    "\t\treturn b[:n]", // 5
    "\t}", // 6
    "\treturn b", // 7
    "}", // 8
  ]),
  "pkg/runner/runner.go": lines([
    "package runner", // 1
    "", // 2
    'import "example.com/app/pkg/store"', // 3
    "", // 4
    "func Run(ks *store.Store, out string) string {", // 5
    "\treturn ks.Redact(out)", // 6
    "}", // 7
  ]),
  "pkg/store/store_test.go": lines([
    "package store", // 1
    "", // 2
    'import "testing"', // 3
    "", // 4
    "func TestRedact(t *testing.T) {", // 5
    "\ts := &Store{}", // 6
    '\tif s.Redact("a") != "a" {', // 7
    "\t\tt.Fatal()", // 8
    "\t}", // 9
    "}", // 10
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
    "export function double(n: number): number {", // 1
    "  return n * 2;", // 2
    "}", // 3
  ]),
  "src/service.ts": lines([
    'import { double } from "./math";', // 1
    "", // 2
    "export class Service {", // 3
    "  total = 0;", // 4
    "  add(n: number) {", // 5
    "    this.total += double(n);", // 6
    "    return this.total;", // 7
    "  }", // 8
    "}", // 9
    "", // 10
    "export function run(service: Service) {", // 11
    "  return service.add(1);", // 12
    "}", // 13
  ]),
  "src/service.test.ts": lines([
    'import { Service } from "./service";', // 1
    "", // 2
    'test("adds", () => {', // 3
    "  const s = new Service();", // 4
    "  s.add(2);", // 5
    "});", // 6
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
