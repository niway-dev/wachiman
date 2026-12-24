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
  '-\t\ttext = strings.ReplaceAll(text, k, "*")',
  "+\t\ttext = capText(text, len(k))",
  " \t}",
  " \treturn text",
].join("\n");

export const TS_FILES: Record<string, string> = {
  "src/math.ts": lines(["export function double(n: number): number {", "  return n * 2;", "}"]),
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

/**
 * A TypeScript and Python repository for `WACHIMAN_EXP_GRAPH_PLUS`: a changed interface used only as a type, a class
 * whose changed constructor shares its name with every other one, and a Python package with an aliased import, a
 * relative import, a method called on `self` and the same function name in two modules.
 */
export const PLUS_FILES: Record<string, string> = {
  "src/shapes.ts": lines([
    "export interface Shape {",
    "  sides: number;",
    "  label: string;",
    "}",
    "",
    "export class Box {",
    "  constructor(readonly shape: Shape) {",
    "    this.check();",
    "  }",
    "  check() {",
    "    return this.shape.sides;",
    "  }",
    "}",
    "",
    "export class Other {",
    "  constructor() {",
    "    this.ready = true;",
    "  }",
    "}",
  ]),
  "src/draw.ts": lines([
    'import { Box, type Shape } from "./shapes";',
    "",
    "export function draw(shape: Shape): string {",
    "  const box = new Box(shape);",
    "  return box.check() + shape.label;",
    "}",
  ]),
  "src/names.ts": lines(["export function nameOf(value: object): string {", "  return value.constructor.name;", "}"]),
  "app/__init__.py": "",
  "app/billing/__init__.py": lines(["from .invoice import total as invoice_total"]),
  "app/billing/invoice.py": lines([
    "from app.money import round_cents as cents",
    "from . import tax",
    "",
    "",
    "def total(lines):",
    "    amount = sum(line.price for line in lines)",
    "    return cents(amount + tax.apply(amount))",
    "",
    "",
    "class Invoice:",
    "    currency: str = 'usd'",
    "",
    "    def __init__(self, lines):",
    "        self.lines = lines",
    "",
    "    def render(self):",
    "        return self.summary()",
    "",
    "    def summary(self):",
    "        return str(total(self.lines))",
  ]),
  "app/billing/tax.py": lines(["def apply(amount):", "    return amount * 0.1"]),
  "app/money.py": lines(["def round_cents(value):", "    return round(value, 2)"]),
  "app/reports.py": lines([
    "from app.billing import invoice_total",
    "from app.billing.invoice import Invoice",
    "",
    "",
    "def monthly(lines):",
    "    invoice = Invoice(lines)",
    "    invoice.render()",
    "    return invoice_total(lines)",
  ]),
  "app/audit.py": lines([
    "def apply(entry):",
    "    return entry",
    "",
    "",
    "def review(entry, handler):",
    "    return handler.apply(entry)",
  ]),
};

const patchOf = (file: string, first: number, count: number) => ({
  filename: file,
  patch: [
    `@@ -${first},${count} +${first},${count} @@`,
    ...PLUS_FILES[file]!.split("\n")
      .slice(first - 1, first - 1 + count)
      .flatMap((l) => [`-${l} `, `+${l}`]),
  ].join("\n"),
});

/** The changed files of `PLUS_FILES`: each patch rewrites the lines it names. */
export const PLUS_CHANGE = [
  patchOf("src/shapes.ts", 1, 4),
  patchOf("src/shapes.ts", 7, 2),
  patchOf("src/draw.ts", 3, 3),
  patchOf("app/billing/invoice.py", 5, 3),
  patchOf("app/billing/invoice.py", 19, 2),
  patchOf("app/billing/tax.py", 1, 2),
];
