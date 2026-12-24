import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildIndex } from "../syntax/index.ts";
import { renderContextGraphWithMeta } from "./render.ts";
import { resolveTypeName } from "./resolve.ts";
import { resolvePython, type PythonRef } from "./resolve-python.ts";
import { runContextGraph, type ContextGraphRunInput } from "./run.ts";
import { GO_DIFF, GO_FILES, PLUS_CHANGE, PLUS_FILES, TS_DIFF, TS_FILES, writeRepo } from "./testing.ts";

/** `WACHIMAN_EXP_GRAPH_PLUS`: changed files first, no constructor by bare name, type uses, Python, and the reasons. */
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function gitRepo(files: Record<string, string>) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo.root });
  Bun.spawnSync(["git", "add", "-A"], { cwd: repo.root });
  return repo.root;
}

async function indexOf(files: Record<string, string>) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  return buildIndex(repo.root, repo.files, { python: true, typeRefs: true });
}

const filesOfDiff = (diff: string) => {
  const [header, ...hunks] = diff.split(/^(?=@@)/m);
  return [{ filename: /^\+\+\+ b\/(.+)$/m.exec(header!)![1]!, patch: hunks.join("") }];
};

const merged = (list: { filename: string; patch: string }[]) => {
  const byFile = new Map<string, string[]>();
  for (const f of list) byFile.set(f.filename, [...(byFile.get(f.filename) ?? []), f.patch]);
  return [...byFile].map(([filename, patches]) => ({ filename, patch: patches.join("\n") }));
};

const lines = (rows: string[]) => rows.join("\n") + "\n";

/** Rewrites the given lines of `source`. */
const rewrite = (filename: string, source: string, first: number, count: number) => ({
  filename,
  patch: [
    `@@ -${first},${count} +${first},${count} @@`,
    ...source
      .split("\n")
      .slice(first - 1, first - 1 + count)
      .flatMap((l) => [`-${l} `, `+${l}`]),
  ].join("\n"),
});

async function graphOf(files: ContextGraphRunInput["files"], extra: Partial<ContextGraphRunInput> = {}, repo = PLUS_FILES) {
  const run = await runContextGraph({
    repoDir: gitRepo(repo),
    head: "abc1234",
    pr: "#7",
    files,
    budgetBytes: 24_576,
    lsp: "off",
    ...extra,
  });
  if ("skipped" in run) throw new Error(run.skipped);
  return run;
}

/** The part of the block about one changed symbol. */
const section = (block: string, header: string) => {
  const start = block.indexOf(`changed: ${header}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = block.indexOf("\nchanged: ", start + 1);
  return block.slice(start, end < 0 ? block.length : end);
};

describe("switch off", () => {
  // The fixture is this same input as the engine printed it before the switch existed (27d3179c).
  test("renders the outline byte for byte as before, at three budgets", async () => {
    const all = merged([...filesOfDiff(GO_DIFF), ...filesOfDiff(TS_DIFF), ...PLUS_CHANGE]);
    const repo = { ...GO_FILES, ...TS_FILES, ...PLUS_FILES };
    for (const plus of [undefined, false]) {
      let out = "";
      for (const budgetBytes of [24_576, 1_600, 700]) {
        const run = await graphOf(all, { budgetBytes, ...(plus === undefined ? {} : { plus }) }, repo);
        out += `--- ${budgetBytes} covered=${[...run.coveredFiles].sort().join(",")}\n${run.block}`;
      }
      expect(out).toBe(readFileSync(join(import.meta.dir, "fixtures", "graph-off.txt"), "utf-8"));
    }
  });
});

describe("changed files first", () => {
  test("a spent time budget still indexes every changed file", async () => {
    const off = await graphOf(PLUS_CHANGE, { indexBudgetMs: 0 });
    expect(off.block).toBe("");
    const on = await graphOf(PLUS_CHANGE, { indexBudgetMs: 0, plus: true });
    expect(on.block).toContain("changed: def total(lines):");
    expect(on.block).toContain("changed: export function draw(shape: Shape): string {");
    const changed = new Set(PLUS_CHANGE.map((f) => f.filename)).size;
    expect(on.line).toContain(`(${changed} files)`);
    const unread = Object.keys(PLUS_FILES).filter((f) => /\.(ts|py)$/.test(f)).length - changed;
    expect(on.reasons).toContain(
      `cut: the index time budget was reached with ${unread} file(s) left unread; callers and definitions in them are missing`,
    );
  });
});

describe("constructor", () => {
  test("is not matched by its bare name", async () => {
    const off = await graphOf(PLUS_CHANGE);
    expect(section(off.block, "constructor(readonly shape: Shape)")).toContain("src/names.ts:2");
    const on = await graphOf(PLUS_CHANGE, { plus: true });
    const own = section(on.block, "constructor(readonly shape: Shape)");
    expect(own).toContain("callers: not listed (a constructor cannot be matched by name)");
    expect(on.block).not.toContain("src/names.ts");
  });
});

describe("type references", () => {
  test("count as uses of a changed interface and are listed as its uses", async () => {
    const off = await graphOf(PLUS_CHANGE);
    expect(section(off.block, "export interface Shape {")).not.toContain("src/draw.ts:3");
    const on = await graphOf(PLUS_CHANGE, { plus: true });
    const shape = section(on.block, "export interface Shape {");
    expect(shape).toContain("src/draw.ts:3");
    expect(shape).toContain("src/shapes.ts:7");
    expect(section(on.block, "export function draw(shape: Shape)")).toContain("export interface Shape {   src/shapes.ts:1-4");
  });

  test("follow the import when two modules declare the name, and guess nothing without one", async () => {
    const index = await indexOf({
      "a.ts": "export interface Opts {\n  a: number;\n}\n",
      "b.ts": "export interface Opts {\n  b: number;\n}\n",
      "use.ts": 'import type { Opts } from "./b";\n\nexport const x: Opts = { b: 1 };\n',
      "other.ts": "export const y: Opts = { a: 1 };\n",
    });
    expect(resolveTypeName(index, "Opts", null, "use.ts")?.file).toBe("b.ts");
    expect(resolveTypeName(index, "Opts", null, "other.ts")).toBeNull();
  });
});

const PY: Record<string, string> = {
  "pkg/__init__.py": "",
  "pkg/a.py": lines(["def build():", "    return 1"]),
  "pkg/b.py": lines(["def build():", "    return 2"]),
  "pkg/models.py": lines([
    "class Base:",
    "    def save_row(self):",
    "        return 1",
    "",
    "class User(Base):",
    "    def name_of(self):",
    "        return self.save_row()",
    "",
    "    def other(self):",
    "        return super().save_row()",
  ]),
  "pkg/use.py": lines([
    "import pkg.a",
    "from pkg import b as second",
    "from .a import build as make",
    "from .models import User",
    "",
    "def run(thing: User, blind):",
    "    pkg.a.build()",
    "    second.build()",
    "    make()",
    "    thing.name_of()",
    "    blind.name_of()",
  ]),
  "tools/third.py": lines(["def go():", "    return build()"]),
};

describe("Python resolution", () => {
  const resolve = async (name: string, qualifier: string | null, file: string, enclosingName: string) => {
    const index = await indexOf(PY);
    const enclosing = index.defsByName.get(enclosingName)!.find((d) => d.file === file)!;
    const ref: PythonRef = { name, qualifier, kind: "call", file, enclosing };
    const found = resolvePython(index, ref);
    return found && "def" in found ? `${found.def.file}:${found.def.startLine}` : found ? "ambiguous" : null;
  };

  test("follows absolute imports, aliases and relative imports", async () => {
    expect(await resolve("build", "pkg.a", "pkg/use.py", "run")).toBe("pkg/a.py:1");
    expect(await resolve("build", "second", "pkg/use.py", "run")).toBe("pkg/b.py:1");
    expect(await resolve("make", null, "pkg/use.py", "run")).toBe("pkg/a.py:1");
  });

  test("resolves methods on self, super() and a typed parameter, and only lists them for an untyped one", async () => {
    expect(await resolve("save_row", "self", "pkg/models.py", "name_of")).toBe("pkg/models.py:2");
    expect(await resolve("save_row", "super()", "pkg/models.py", "other")).toBe("pkg/models.py:2");
    expect(await resolve("name_of", "thing", "pkg/use.py", "run")).toBe("pkg/models.py:6");
    expect(await resolve("name_of", "blind", "pkg/use.py", "run")).toBe("ambiguous");
  });

  test("never guesses between two modules that define the name", async () => {
    expect(await resolve("build", null, "tools/third.py", "go")).toBeNull();
    const run = await graphOf([rewrite("pkg/a.py", PY["pkg/a.py"]!, 2, 1)], { plus: true }, PY);
    const build = section(run.block, "def build():");
    expect(build).toContain("pkg/use.py:7");
    expect(build).toContain("pkg/use.py:9");
    expect(build).not.toContain("pkg/use.py:8");
    expect(build).not.toContain("tools/third.py");
  });

  test("gives the changed function the callers that reach it through a re-export, and self calls", async () => {
    const run = await graphOf(PLUS_CHANGE, { plus: true });
    const total = section(run.block, "def total(lines):");
    expect(total).toContain("app/reports.py:8  return invoice_total(lines)");
    expect(total).toContain("app/billing/invoice.py:20");
    expect(total).toContain("def round_cents(value):");
    expect(section(run.block, "def summary(self):")).toContain("app/billing/invoice.py:17  return self.summary()");
    expect(section(run.block, "def apply(amount):")).not.toContain("app/audit.py");
  });

  test("lists only the constructions of a class as callers of its __init__", async () => {
    const source = lines(["class Box:", "    def __init__(self):", "        self.sides = 4"]);
    const repo = {
      "box.py": source,
      "use.py": lines(["import box", "", "def read(one: box.Box):", "    return one.sides", "", "def make():", "    return box.Box()"]),
    };
    const run = await graphOf([rewrite("box.py", source, 3, 1)], { plus: true }, repo);
    const init = section(run.block, "def __init__(self):");
    expect(init).toContain("callers (1 of 1):");
    expect(init).toContain("use.py:7  return box.Box()");
  });

  test("is not read with the switch off", async () => {
    const run = await graphOf(PLUS_CHANGE);
    expect(run.block).not.toContain(".py");
    expect([...run.coveredFiles].some((f) => f.endsWith(".py"))).toBe(false);
  });

  test("never counts as covered, so the evidence search still reads its calls", async () => {
    const run = await graphOf(PLUS_CHANGE, { plus: true });
    expect(run.block).toContain("app/billing/invoice.py");
    expect([...run.coveredFiles].some((f) => f.endsWith(".py"))).toBe(false);
  });
});

describe("a tight budget", () => {
  test("gives up the used definitions before the callers", async () => {
    const { graph } = await graphOf(PLUS_CHANGE, { plus: true });
    const before = renderContextGraphWithMeta(graph, 1_700).text;
    expect(before).toContain("(trimmed to fit 1700 bytes: dropped callers)");
    expect(before).not.toContain("callers (");
    const after = renderContextGraphWithMeta(graph, 1_700, { callersLast: true }).text;
    expect(after).toContain("(trimmed to fit 1700 bytes: dropped receiver fields, used bodies, used definitions)");
    expect(after).toContain("callers (");
    expect(Buffer.byteLength(after)).toBeLessThanOrEqual(1_700);
    expect((await graphOf(PLUS_CHANGE, { plus: true, budgetBytes: 1_700 })).block).toBe(after);
  });
});

describe("why the outline is empty or cut", () => {
  const patch = "@@ -1 +1 @@\n-a\n+b\n";

  test("names the languages no grammar reads, with the switch on or off", async () => {
    for (const plus of [false, true]) {
      const run = await graphOf(
        [
          { filename: "Main.java", patch },
          { filename: "tool.rb", patch },
        ],
        { plus },
      );
      expect(run.block).toBe("");
      expect(run.reasons).toContain("no grammar for .java (Java, 1 file), .rb (Ruby, 1 file): nothing of these files is in the outline");
      expect(run.reasons).toContain("empty: no changed file is in a supported language");
    }
    const off = await graphOf([{ filename: "app/money.py", patch }]);
    expect(off.reasons).toContain("no grammar for .py (Python, 1 file): nothing of these files is in the outline");
  });

  test("says when no changed line is inside a definition", async () => {
    const run = await graphOf([rewrite("app/billing/__init__.py", PLUS_FILES["app/billing/__init__.py"]!, 1, 1)], { plus: true });
    expect(run.reasons).toContain("empty: no changed line is inside a definition");
  });

  test("says when a language server is missing", async () => {
    const run = await graphOf(
      filesOfDiff(TS_DIFF),
      { lsp: "on", startServer: async () => ({ client: null, reason: "not found" }) },
      TS_FILES,
    );
    expect(run.reasons).toContain("no typescript language server: ambiguous names in 1 changed file(s) stay ambiguous");
  });
});
