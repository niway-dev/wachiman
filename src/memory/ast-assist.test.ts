import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnGit } from "../evidence";
import {
  checkEntrySymbols,
  checkSymbol,
  namedSymbols,
  openAssist,
  proposeAreaTable,
  renderAreaTable,
  renderCounterexamples,
  renderSeedAssistTail,
  renderSymbolReport,
  scopeCounterexamples,
  seedAssist,
} from "./ast-assist";
import { parseIndexMap } from "./entries";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wachiman-ast-assist-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git = (...args: string[]) => {
  const r = spawnGit(args, { cwd: root, timeoutMs: 30_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** Writes the files, commits them, and returns the commit. */
function repo(files: Record<string, string>): string {
  git("init", "-q");
  git("config", "user.email", "a@example.com");
  git("config", "user.name", "a");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return git("rev-parse", "HEAD");
}

const TS = {
  "src/store/write.ts":
    "export function flushStore(n: number) {\n  return n;\n}\nexport class Store {\n  write(x: number) {\n    return flushStore(x);\n  }\n}\n",
  "src/store/read.ts": "import { flushStore } from './write';\nexport function readStore() {\n  return flushStore(1);\n}\n",
  "src/store/util.ts": "export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n",
  "src/api/routes.ts": "import { flushStore } from '../store/write';\nexport function route() {\n  return flushStore(2);\n}\n",
  "src/api/dup.ts": "export function sharedName() {\n  return 1;\n}\n",
  "src/api/handlers.ts": "export function sharedName() {\n  return 2;\n}\nexport function h() {\n  return 3;\n}\n",
  "src/api/extra.ts": "export function e() {\n  return 4;\n}\n",
  "src/store/write.test.ts": "import { flushStore } from './write';\nflushStore(1);\n",
};

describe("namedSymbols", () => {
  test("keeps code-styled identifiers, dotted paths and calls", () => {
    const text = "Call `flushStore` before `Store.write` and `close()`; see `parseMemoryFile` and `snake_case`.";
    expect(namedSymbols(text)).toEqual(["flushStore", "Store.write", "close", "parseMemoryFile", "snake_case"]);
  });

  test("drops files, globs, commands, plain words and short names", () => {
    const text = "Edit `src/a.ts`, `entries.ts`, `src/**`, `git log`, `true`, `kind`, `go` and `a.b`.";
    expect(namedSymbols(text)).toEqual([]);
  });

  test("reports each symbol once", () => {
    expect(namedSymbols("`flushStore` then `flushStore` again")).toEqual(["flushStore"]);
  });
});

describe("AC15: named symbols against the syntax index", () => {
  test("found, missing, ambiguous and unsupported", async () => {
    const sha = repo({ ...TS, "tools/build.py": "def build():\n    pass\n" });
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const { index } = opened.assist;
    expect(checkSymbol(index, "flushStore").status).toBe("found");
    expect(checkSymbol(index, "flushStore").definedIn).toEqual(["src/store/write.ts"]);
    expect(checkSymbol(index, "Store.write").status).toBe("found");
    expect(checkSymbol(index, "removedLongAgo").status).toBe("missing");
    expect(checkSymbol(index, "sharedName").status).toBe("ambiguous");
    expect(checkSymbol(index, "sharedName").definedIn.sort()).toEqual(["src/api/dup.ts", "src/api/handlers.ts"]);
    // The scope of an entry narrows an ambiguous name to the one file it is about.
    expect(checkSymbol(index, "sharedName", ["src/api/dup.ts"]).status).toBe("found");
    // A scope with no supported language cannot be checked.
    expect(checkSymbol(index, "build", ["tools/build.py"]).status).toBe("unsupported");
  });

  test("a truncated index or one that skipped a file cannot prove a name missing", async () => {
    const sha = repo(TS);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const { index } = opened.assist;
    expect(checkSymbol(index, "removedLongAgo").status).toBe("missing");
    index.skipped.push({ file: "src/big.ts", reason: "over 524288 bytes" });
    expect(checkSymbol(index, "removedLongAgo").status).toBe("unsupported");
    expect(checkSymbol(index, "flushStore").status).toBe("found");
    index.skipped.length = 0;
    index.skipped.push({ file: "dist/app.min.js", reason: "minified" });
    expect(checkSymbol(index, "removedLongAgo").status).toBe("missing");
    index.skipped.length = 0;
    index.truncated = true;
    expect(checkSymbol(index, "removedLongAgo").status).toBe("unsupported");
  });

  test("an entry with a missing or ambiguous symbol warns; a found one is never called valid", async () => {
    const sha = repo(TS);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const entries = [
      { id: "aaaaaaa", title: "t1", scope: "src/store/**", rule: "Call `flushStore` after a write.", why: "Keeps the file whole." },
      { id: "bbbbbbb", title: "t2", scope: "src/**", rule: "Use `oldHelper()` only here.", why: "It is gone." },
      { id: "ccccccc", title: "t3", scope: "src/api/**", rule: "Keep `sharedName` in sync.", why: "Two copies." },
    ];
    const report = checkEntrySymbols(entries, opened.assist);
    expect(report.warnings.map((w) => [w.entry, w.symbol, w.status])).toEqual([
      ["bbbbbbb", "oldHelper", "missing"],
      ["ccccccc", "sharedName", "ambiguous"],
    ]);
    const text = renderSymbolReport(report).join("\n");
    expect(text).toContain("entry bbbbbbb names `oldHelper`");
    expect(text).toContain("entry ccccccc names `sharedName`");
    // The found symbol of entry aaaaaaa produces no line at all: nothing says it is valid.
    expect(text).not.toContain("aaaaaaa");
    expect(text).not.toMatch(/\bis valid\b/);
  });

  test("a found symbol defined outside the scope and holds-while is a suggestion", async () => {
    const sha = repo(TS);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const report = checkEntrySymbols(
      [
        {
          id: "ddddddd",
          title: "t",
          scope: "src/api/**",
          rule: "Route through `flushStore`.",
          why: "One writer.",
          holdsWhile: "src/api/routes.ts",
        },
      ],
      opened.assist,
    );
    expect(report.warnings).toEqual([]);
    expect(report.suggestions).toEqual([{ entry: "ddddddd", symbol: "flushStore", file: "src/store/write.ts" }]);
    const covered = checkEntrySymbols(
      [
        {
          id: "ddddddd",
          title: "t",
          scope: "src/api/**",
          rule: "Route through `flushStore`.",
          why: "One writer.",
          holdsWhile: "src/store/write.ts",
        },
      ],
      opened.assist,
    );
    expect(covered.suggestions).toEqual([]);
  });

  test("a repository with no supported language reports the entries as unsupported", async () => {
    const sha = repo({ "app/main.py": "def run():\n    pass\n", "app/util.py": "def helper():\n    pass\n" });
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const report = checkEntrySymbols(
      [{ id: "eeeeeee", title: "t", scope: "app/**", rule: "Always call `run_job()`.", why: "It is the entry point." }],
      opened.assist,
    );
    expect(report.warnings).toEqual([]);
    expect(report.unsupported).toEqual(["eeeeeee"]);
    expect(renderSymbolReport(report).join("\n")).toContain("not checked");
  });

  test("a Go symbol is found by name", async () => {
    const sha = repo({
      "pkg/store.go": "package pkg\n\ntype Store struct{}\n\nfunc (s *Store) Flush() {}\n\nfunc Redact(s string) string { return s }\n",
    });
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    expect(checkSymbol(opened.assist.index, "Redact").status).toBe("found");
    expect(checkSymbol(opened.assist.index, "Store.Flush").status).toBe("found");
    expect(checkSymbol(opened.assist.index, "Vanished").status).toBe("missing");
  });
});

describe("AC14: scope counterexamples", () => {
  test("lists files outside the scope that define or use a named symbol, never tests, and never changes the scope", async () => {
    const sha = repo(TS);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const draft = { scope: "src/store/**", rule: "Call `flushStore` after a write.", why: "Keeps the file whole." };
    const before = JSON.stringify(draft);
    const found = scopeCounterexamples(draft, opened.assist);
    expect(found.map((c) => [c.file, c.role])).toEqual([["src/api/routes.ts", "uses"]]);
    expect(JSON.stringify(draft)).toBe(before);
    expect(renderCounterexamples(found)).toContain("src/api/routes.ts uses `flushStore`");
    expect(renderCounterexamples(found)).toContain("the scope is unchanged");
  });

  test("a definition outside the scope comes before a use, and the list is capped", async () => {
    const files: Record<string, string> = { "src/a/def.ts": "export function target() {\n  return 1;\n}\n" };
    for (let i = 0; i < 8; i++)
      files[`src/b/use${i}.ts`] = `import { target } from '../a/def';\nexport function u${i}() {\n  return target();\n}\n`;
    const sha = repo(files);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const found = scopeCounterexamples(
      { scope: "src/other/**", rule: "Never call `target` twice.", why: "It is not idempotent." },
      opened.assist,
    );
    expect(found).toHaveLength(5);
    expect(found[0]).toMatchObject({ file: "src/a/def.ts", role: "defines" });
  });

  test("no symbols, no counterexamples", async () => {
    const sha = repo(TS);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    expect(scopeCounterexamples({ scope: "src/**", rule: "Keep functions short.", why: "Readability." }, opened.assist)).toEqual([]);
    expect(renderCounterexamples([])).toBe("");
  });

  test("seedAssist gathers them by draft id", async () => {
    const sha = repo(TS);
    const out = await seedAssist(
      root,
      sha,
      spawnGit,
      [{ id: "fffffff", scope: "src/store/**", rule: "Call `flushStore` after a write.", why: "x" }],
      false,
    );
    expect(out.counterexamples.get("fffffff")?.map((c) => c.file)).toEqual(["src/api/routes.ts"]);
    expect(out.areas).toEqual([]);
    expect(out.note).toBeUndefined();
  });

  test("a commit that is not checked out gets a note, not wrong answers", async () => {
    const sha = repo(TS);
    writeFileSync(join(root, "later.ts"), "export const x = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "later");
    const out = await seedAssist(root, sha, spawnGit, [{ id: "fffffff", scope: "src/**", rule: "Call `flushStore`.", why: "x" }], true);
    expect(out.counterexamples.size).toBe(0);
    expect(out.areas).toEqual([]);
    expect(out.note).toContain("is not checked out");
    expect(renderSeedAssistTail(out)).toContain("note: ");
  });
});

describe("AC16: area table", () => {
  test("a TypeScript workspace gets one area per package, from the parsed module structure", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
      "packages/core/package.json": JSON.stringify({ name: "@x/core" }),
      "packages/web/package.json": JSON.stringify({ name: "@x/web" }),
    };
    for (const pkg of ["core", "web"]) for (let i = 0; i < 3; i++) files[`packages/${pkg}/src/f${i}.ts`] = `export const v${i} = ${i};\n`;
    files["scripts/one.ts"] = "export const s = 1;\n";
    const sha = repo(files);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const areas = proposeAreaTable(opened.assist);
    expect(areas.map((a) => [a.glob, a.file, a.basis])).toEqual([
      ["packages/core/**", "packages-core.md", "workspace package"],
      ["packages/web/**", "packages-web.md", "workspace package"],
    ]);
    // The table is what `index.md` reads.
    expect(parseIndexMap(renderAreaTable(areas)).map((r) => [r.glob, r.file])).toEqual([
      ["packages/core/**", "packages-core.md"],
      ["packages/web/**", "packages-web.md"],
    ]);
  });

  test("Go packages are grouped under cmd, internal and pkg", async () => {
    const files: Record<string, string> = {
      "go.mod": "module example.com/x\n\ngo 1.22\n",
    };
    for (let i = 0; i < 3; i++) files[`internal/store/s${i}.go`] = `package store\n\nfunc F${i}() {}\n`;
    for (let i = 0; i < 3; i++) files[`internal/store/deep/d${i}.go`] = `package deep\n\nfunc D${i}() {}\n`;
    for (let i = 0; i < 3; i++) files[`cmd/server/m${i}.go`] = `package main\n\nfunc M${i}() {}\n`;
    const sha = repo(files);
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    const areas = proposeAreaTable(opened.assist);
    expect(areas.map((a) => [a.glob, a.files, a.basis])).toEqual([
      ["internal/store/**", 6, "go package"],
      ["cmd/server/**", 3, "go package"],
    ]);
  });

  test("with no grammar the table follows the directory structure and a note says so", async () => {
    const files: Record<string, string> = { "README.md": "# x\n" };
    for (let i = 0; i < 3; i++) files[`app/models/m${i}.py`] = `def m${i}():\n    pass\n`;
    for (let i = 0; i < 4; i++) files[`lib/util${i}.py`] = `def u${i}():\n    pass\n`;
    files["docs/guide.md"] = "# guide\n";
    const sha = repo(files);
    const out = await seedAssist(root, sha, spawnGit, [], true);
    expect(out.areas.map((a) => [a.glob, a.basis])).toEqual([
      ["lib/**", "directory"],
      ["app/**", "directory"],
    ]);
    expect(out.note).toContain("no file of a language the syntax index parses");
    expect(renderSeedAssistTail(out)).toContain("Proposed area table");
    expect(renderSeedAssistTail(out)).toContain("| lib/** | lib.md |");
  });

  test("a directory with fewer than three source files is not an area", async () => {
    const sha = repo({ "a/x.ts": "export const x = 1;\n", "a/y.ts": "export const y = 1;\n" });
    const opened = await openAssist(root, sha, spawnGit);
    if (!("assist" in opened)) throw new Error(opened.note);
    expect(proposeAreaTable(opened.assist)).toEqual([]);
    expect(renderAreaTable([])).toBe("");
  });
});
