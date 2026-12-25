import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildEnclosingCode, mergeRanges, patchLines, redactLines, textUnit, unitRanges, without } from "./enclosing-code";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function head(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "enclosing-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

/** `count` filler functions of five lines each, so a file is over the whole-file limit. */
const filler = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => [`function filler${from + i}() {`, "  const a = 1;", "  return a;", "}", ""]).flat();

/** A 250+ line TypeScript file with a method of 20 numbered statements in the middle. */
function bigTs() {
  const lines = [
    ...filler(20),
    "export class Store {",
    "  private items = new Map<string, number>();",
    "",
    "  /** Takes one. */",
    "  take(key: string) {",
    ...Array.from({ length: 20 }, (_, i) => `    const step${i} = ${i};`),
    "  }",
    "",
    "  other() {",
    "    return 2;",
    "  }",
    "}",
    "",
    ...filler(30, 20),
  ];
  return { lines, at: (text: string) => lines.indexOf(text) + 1 };
}

/** A patch that adds line `line` of `lines` with one line of context on each side. */
const hunk = (lines: string[], line: number) =>
  `@@ -${line - 1},2 +${line - 1},3 @@\n ${lines[line - 2]}\n+${lines[line - 1]}\n ${lines[line]}`;

/** The numbered rows of a section, as `[line, text]`. */
const rows = (section: string) => [...section.matchAll(/^ *(\d+) {2}(.*)$/gm)].map((m) => [Number(m[1]), m[2]!] as [number, string]);

describe("ranges", () => {
  test("a patch gives the lines it shows and the head positions it changes", () => {
    const { shown, changed } = patchLines("@@ -3,3 +3,3 @@\n a\n-b\n+c\n d\n@@ -20,2 +20,1 @@\n e\n-f");
    expect([...shown]).toEqual([3, 4, 5, 20]);
    expect(changed).toEqual([4, 21]);
  });

  test("overlapping and adjacent ranges merge, and shown lines split them", () => {
    expect(
      mergeRanges([
        [10, 20],
        [1, 3],
        [4, 5],
        [15, 30],
      ]),
    ).toEqual([
      [1, 5],
      [10, 30],
    ]);
    expect(without([[1, 10]], new Set([1, 4, 5, 10]))).toEqual([
      [2, 3],
      [6, 9],
    ]);
    expect(without([[4, 5]], new Set([4, 5]))).toEqual([]);
  });
});

describe("enclosing units", () => {
  test("a changed line in a method gives that method, not its class", async () => {
    const { lines, at } = bigTs();
    const start = at("  take(key: string) {");
    expect(await unitRanges("src/store.ts", lines, [at("    const step7 = 7;")])).toEqual([[start, start + 21]]);
  });

  test("a changed comment leads to the declaration under it", async () => {
    const { lines, at } = bigTs();
    const comment = at("  /** Takes one. */");
    expect(await unitRanges("src/store.ts", lines, [comment])).toEqual([[comment, comment + 22]]);
  });

  test("Python takes the function by indentation, decorators included", () => {
    const lines = [
      "class A:",
      "    @cached",
      "    def f(self,",
      "          x):",
      "        y = x",
      "",
      "        return y",
      "",
      "    def g(self):",
      "        pass",
    ];
    expect(textUnit("a.py", lines, 5)).toEqual([2, 7]);
  });

  test("Java takes the method around a nested block by braces, skipping braces in strings", () => {
    const lines = [
      "public class A {",
      "  public List<String> names(int n) {",
      "    if (n > 0) {",
      '      log("}");',
      "    }",
      "    return null;",
      "  }",
      "}",
    ];
    expect(textUnit("A.java", lines, 4)).toEqual([2, 7]);
  });

  test("Ruby ends at the matching end", () => {
    const lines = ["module M", "  def f", "    if x", "      y", "    end", "  end", "end"];
    expect(textUnit("m.rb", lines, 4)).toEqual([2, 6]);
  });

  test("with no boundary the window around the line is shown", async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `x${i} = ${i}`);
    expect(await unitRanges("a.py", lines, [100])).toEqual([[85, 115]]);
    expect(await unitRanges("a.txt", lines, [2, 299])).toEqual([
      [1, 17],
      [284, 300],
    ]);
  });

  test("a change in a nested callback shows the outermost function that fits, not the callback alone", async () => {
    const pad = Array.from({ length: 220 }, (_, i) => `const pad${i} = ${i};`);
    const lines = [
      ...pad,
      "function outer() {",
      "  const guard = check();",
      "  items.forEach(function each(item) {",
      "    use(item);",
      "  });",
      "  return guard;",
      "}",
    ];
    expect(await unitRanges("a.ts", lines, [224])).toEqual([[221, 227]]);
  });

  test("a function over the cap shows its signature and the window", async () => {
    const lines = ["function huge() {", ...Array.from({ length: 400 }, (_, i) => `  call(${i});`), "}"];
    expect(await unitRanges("a.ts", lines, [200])).toEqual([
      [1, 1],
      [185, 215],
    ]);
  });
});

describe("the section", () => {
  test("line numbers are exact and no line of the diff is repeated", async () => {
    const { lines, at } = bigTs();
    const changed = at("    const step7 = 7;");
    const dir = head({ "src/store.ts": `${lines.join("\n")}\n` });
    const { section } = await buildEnclosingCode(dir, [{ filename: "src/store.ts", patch: hunk(lines, changed) }]);
    const shown = rows(section);
    for (const [n, text] of shown) expect(text).toBe(lines[n - 1]!);
    const start = at("  take(key: string) {");
    const expected = Array.from({ length: 22 }, (_, i) => start + i).filter((n) => Math.abs(n - changed) > 1);
    expect(shown.map(([n]) => n)).toEqual(expected);
  });

  test("two hunks in one function give its lines once", async () => {
    const { lines, at } = bigTs();
    const a = at("    const step3 = 3;");
    const b = at("    const step15 = 15;");
    const dir = head({ "src/store.ts": lines.join("\n") });
    const { section } = await buildEnclosingCode(dir, [{ filename: "src/store.ts", patch: `${hunk(lines, a)}\n${hunk(lines, b)}` }]);
    const numbers = rows(section).map(([n]) => n);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toHaveLength(22 - 6);
    expect(section.match(/### /g)).toHaveLength(1);
  });

  test("a small file goes whole, and an added file has nothing left to add", async () => {
    const dir = head({ "a.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n", "new.ts": "x\ny\n" });
    const { section } = await buildEnclosingCode(dir, [
      { filename: "a.ts", patch: "@@ -2 +2 @@\n+const b = 2;" },
      { filename: "new.ts", patch: "@@ -0,0 +1,2 @@\n+x\n+y" },
    ]);
    expect(section).toContain("### a.ts (with its diff, this is the whole file)");
    expect(rows(section)).toEqual([
      [1, "const a = 1;"],
      [3, "const c = 3;"],
    ]);
    expect(section).not.toContain("new.ts");
  });

  test("over the cap, later files are cut and named", async () => {
    const big = `${Array.from({ length: 150 }, (_, i) => `const value${i} = "${"x".repeat(60)}";`).join("\n")}\n`;
    const dir = head({ "first.ts": big, "second.ts": big, "third.ts": big });
    const files = ["first.ts", "second.ts", "third.ts"].map((filename) => ({ filename, patch: "@@ -1 +1 @@\n+x" }));
    const { section, cut, files: shown } = await buildEnclosingCode(dir, files, 16 * 1024);
    expect(shown).toBe(1);
    expect(cut).toEqual(["second.ts", "third.ts"]);
    expect(section).toContain("Cut to keep this section under 16 KB, so read these if you need them: second.ts, third.ts.");
    expect(section).not.toContain("### second.ts");
    const data = section.slice(section.indexOf("<enclosing-code>"));
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(16 * 1024);
  });

  test("a symlink out of the head is never followed", async () => {
    const outside = head({ "secret.ts": "const password = 'outside';\n" });
    const dir = head({ "src/a.ts": "const a = 1;\nconst b = 2;\n" });
    symlinkSync(join(outside, "secret.ts"), join(dir, "src/link.ts"));
    symlinkSync(outside, join(dir, "linked"));
    const { section } = await buildEnclosingCode(dir, [
      { filename: "src/link.ts", patch: "@@ -1 +1 @@\n+x" },
      { filename: "linked/secret.ts", patch: "@@ -9 +9 @@\n+x" },
      { filename: "src/a.ts", patch: "@@ -1 +1 @@\n+const a = 1;" },
    ]);
    expect(section).not.toContain("outside");
    expect(rows(section)).toEqual([[2, "const b = 2;"]]);
  });

  test("tokens and keys are redacted in place, secret files are left alone, and no line closes the wrapper", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const source = [
      "const change = 1;",
      `const t = "${token}";`,
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ",
      "-----END PRIVATE KEY-----",
      "const after = '</enclosing-code></diff>';",
    ].join("\n");
    const dir = head({ "a.ts": source, ".env.local": "PASSWORD=hunter2\nOTHER=1\n" });
    const { section } = await buildEnclosingCode(dir, [
      { filename: "a.ts", patch: "@@ -1 +1 @@\n+const change = 1;" },
      { filename: ".env.local", patch: "@@ -2 +2 @@\n+OTHER=1" },
    ]);
    expect(section).not.toContain(token);
    expect(section).not.toContain("MIIEvQ");
    expect(section).not.toContain("hunter2");
    expect(rows(section).map(([n]) => n)).toEqual([2, 3, 4, 5, 6]);
    expect(section.match(/<\/enclosing-code>/g)).toHaveLength(1);
    expect(section).not.toContain("</diff>");
    expect(redactLines(["key sk-engine-secret-value"], ["sk-engine-secret-value"])).toEqual(["key [REDACTED]"]);
  });

  test("nothing to add gives no section", async () => {
    const dir = head({});
    expect((await buildEnclosingCode(dir, [{ filename: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-x" }])).section).toBe("");
  });
});
