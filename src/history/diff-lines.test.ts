import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import type { GitRunner } from "../evidence";
import { diffBlobLine, isLineInPatchHunks, pathExistsInCommit, removedWithoutMove, renamesBetween, type RemovalCache } from "./diff-lines";

afterAll(removeTempRepos);

const text = (lines: string[]) => `${lines.join("\n")}\n`;

/** 90 lines; the cited `REPEATED` is line 72 and line 83. */
const REPEATED = "  const tabs = readStoredTabs(storage);";
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `export const value${i + 1} = ${i + 1};`);
const storage = () => {
  const lines = numbered(90);
  lines[71] = REPEATED;
  lines[82] = REPEATED;
  return lines;
};

/** Commits `before` then `after` at `path` and follows `line` across the two. */
function follow(before: string[], after: string[], line: number, path = "src/a.ts") {
  const dir = emptyRepo();
  const from = commit(dir, { [path]: text(before) }, "before");
  const to = commit(dir, { [path]: text(after) }, "after");
  return diffBlobLine(dir, from, path, to, path, line);
}

describe("diffBlobLine", () => {
  test("a repeated line stays where it is when another part of the file changes", () => {
    const after = storage();
    after[9] = "export const value10 = 1000;";
    expect(follow(storage(), after, 72)).toEqual({ kind: "unchanged", mappedLine: 72 });
    expect(follow(storage(), after, 83)).toEqual({ kind: "unchanged", mappedLine: 83 });
  });

  test("deletions and insertions above shift the line", () => {
    const before = storage();
    const after = [...before.slice(0, 4), ...before.slice(7, 20), "// one", "// two", ...before.slice(20)];
    expect(follow(before, after, 72)).toEqual({ kind: "unchanged", mappedLine: 71 });
    expect(follow(before, after, 83)).toEqual({ kind: "unchanged", mappedLine: 82 });
  });

  test("a pure insertion right above the line shifts it, one right below does not", () => {
    const before = storage();
    const above = [...before.slice(0, 71), "// inserted", ...before.slice(71)];
    expect(follow(before, above, 72)).toEqual({ kind: "unchanged", mappedLine: 73 });
    const below = [...before.slice(0, 72), "// inserted", ...before.slice(72)];
    expect(follow(before, below, 72)).toEqual({ kind: "unchanged", mappedLine: 72 });
  });

  test("a line that was only re-indented into a block is unchanged", () => {
    const before = storage();
    const after = [...before.slice(0, 71), "  if (ok) {", `  ${before[71]}`, "  }", ...before.slice(72)];
    expect(follow(before, after, 72)).toEqual({ kind: "unchanged", mappedLine: 73 });
  });

  test("an edited or deleted line is reported as edited", () => {
    const edited = storage();
    edited[71] = "  const tabs = readStoredTabs(storage) ?? [];";
    expect(follow(storage(), edited, 72)).toEqual({ kind: "edited" });
    const deleted = storage().filter((_, i) => i !== 71);
    expect(follow(storage(), deleted, 72)).toEqual({ kind: "edited" });
  });

  test.each([
    ["the first of two copies", ["x();", "x();"], ["x();"]],
    ["the middle of three copies", ["x();", "  x();", "x();"], ["x();"]],
    ["one copy, the other edited", ["x();", "x();"], ["x();", "y();"]],
    ["one of two repeated blocks", ["a();", "b();", "a();", "b();"], ["a();", "b();"]],
  ])("which copy survived is unknown after removing %s", (_, run, left) => {
    const around = (middle: string[]) => ["before();", ...middle, "after();"];
    for (let line = 2; line < 2 + run.length; line++) expect(follow(around(run), around(left), line)).toEqual({ kind: "unknown" });
    expect(follow(around(run), around(left), 1)).toEqual({ kind: "unchanged", mappedLine: 1 });
  });

  test.each([
    ["at the end of a periodic block", ["X();"], ["a();", "b();", "X();"]],
    ["at the start of a periodic block", ["X();"], ["X();", "a();", "b();"]],
  ])("which copy survived is unknown after replacing lines %s", (_, __, left) => {
    const before = ["a();", "b();", "a();", "b();", "c();"];
    const after = [...left, "c();"];
    for (let line = 1; line <= 4; line++) expect(follow(before, after, line)).toEqual({ kind: "unknown" });
    expect(follow(before, after, 5)).toEqual({ kind: "unchanged", mappedLine: 4 });
  });

  test("removing every copy of a repeated line is an edit", () => {
    expect(follow(["a();", "x();", "x();", "b();"], ["a();", "b();"], 2)).toEqual({ kind: "edited" });
    expect(follow(["a();", "x();", "x();", "b();"], ["a();", "b();"], 3)).toEqual({ kind: "edited" });
  });

  test("an edit elsewhere leaves a repeated line in place", () => {
    expect(follow(["x();", "x();", "a();"], ["x();", "x();", "b();"], 1)).toEqual({ kind: "unchanged", mappedLine: 1 });
  });

  test("the developer's inter-hunk context does not turn an untouched line between two edits into an edited one", () => {
    const dir = emptyRepo();
    git(dir, "config", "diff.interHunkContext", "20");
    const from = commit(dir, { "src/a.ts": text(numbered(20)) }, "before");
    const after = numbered(20);
    after[4] = "changed();";
    after[11] = "changed();";
    const to = commit(dir, { "src/a.ts": text(after) }, "after");
    expect(diffBlobLine(dir, from, "src/a.ts", to, "src/a.ts", 8)).toEqual({ kind: "unchanged", mappedLine: 8 });
  });

  test("a file git treats as binary by attribute is still compared line by line", () => {
    const dir = emptyRepo();
    const from = commit(dir, { ".gitattributes": "*.ts -diff\n", "a.ts": text(numbered(5)) }, "before");
    const after = numbered(5);
    after[2] = "changed();";
    const to = commit(dir, { "a.ts": text(after) }, "after");
    expect(diffBlobLine(dir, from, "a.ts", to, "a.ts", 3)).toEqual({ kind: "edited" });
  });

  test("a bracket path is read literally, also from a subdirectory", () => {
    const dir = emptyRepo();
    const from = commit(dir, { "app/[id].ts": text(numbered(5)), "app/i.ts": text(numbered(5)) }, "before");
    const other = numbered(5);
    other[2] = "changed();";
    const to = commit(dir, { "app/i.ts": text(other) }, "after");
    const sub = join(dir, "app");
    expect(diffBlobLine(sub, from, "app/[id].ts", to, "app/[id].ts", 3)).toEqual({ kind: "unchanged", mappedLine: 3 });
    expect(diffBlobLine(sub, from, "app/i.ts", to, "app/i.ts", 3)).toEqual({ kind: "edited" });
  });

  test("a renamed file is followed across its two paths", () => {
    const dir = emptyRepo();
    const from = commit(dir, { "old.ts": text(numbered(30)) }, "before");
    git(dir, "mv", "old.ts", "new.ts");
    const to = commit(dir, { "new.ts": text(["// header", ...numbered(30)]) }, "after");
    expect(diffBlobLine(dir, from, "old.ts", to, "new.ts", 10)).toEqual({ kind: "unchanged", mappedLine: 11 });
  });

  test("the same commit and path need no git", () => {
    const never: GitRunner = () => {
      throw new Error("git must not run");
    };
    expect(diffBlobLine("/nowhere", "a".repeat(40), "a.ts", "a".repeat(40), "a.ts", 4, never)).toEqual({
      kind: "unchanged",
      mappedLine: 4,
    });
  });

  test("a line under 1, an unknown commit and a missing path are unknown", () => {
    const dir = emptyRepo();
    const head = commit(dir, { "a.ts": "a\n" }, "a");
    const gone = "d".repeat(40);
    expect(diffBlobLine(dir, head, "a.ts", head, "a.ts", 0)).toEqual({ kind: "unknown" });
    expect(diffBlobLine(dir, head, "a.ts", head, "a.ts", 1.5)).toEqual({ kind: "unknown" });
    expect(diffBlobLine(dir, gone, "a.ts", head, "a.ts", 1)).toEqual({ kind: "unknown" });
    expect(diffBlobLine(dir, head, "a.ts", head, "missing.ts", 1)).toEqual({ kind: "unknown" });
  });

  test("a cut output is unknown, not an unchanged line", () => {
    const cut: GitRunner = () => ({ status: 0, stdout: "", stderr: "", outputCut: true });
    expect(diffBlobLine("/x", "a".repeat(40), "a.ts", "b".repeat(40), "a.ts", 1, cut)).toEqual({ kind: "unknown" });
  });

  test("an edited line still reads as edited when the hunk-header context contains U+2028 or a lone CR", () => {
    for (const sep of ["\u2028", "\r"]) {
      const dir = emptyRepo();
      // Indented filler lines do not match git's default funcname rule, so line 1 lands in the `@@` header.
      const before =
        [`const s = "a${sep}b";`, "  const two = 2;", "  const three = 3;", "  const four = 4;", "  return old;"].join("\n") + "\n";
      const after =
        [`const s = "a${sep}b";`, "  const two = 2;", "  const three = 3;", "  const four = 4;", "  return fixed;"].join("\n") + "\n";
      const from = commit(dir, { "a.ts": before }, "before");
      const to = commit(dir, { "a.ts": after }, "after");
      const raw = git(dir, "diff", "-w", "-U0", `${from}:a.ts`, `${to}:a.ts`);
      expect(raw).toContain(`@@ -5 +5 @@ const s = "a${sep}b";`);
      expect(diffBlobLine(dir, from, "a.ts", to, "a.ts", 5)).toEqual({ kind: "edited" });
    }
  });
});

describe("removedWithoutMove cache", () => {
  test("runs the whole-tree diff once across multiple findings in a deleted file", () => {
    const dir = emptyRepo();
    const from = commit(dir, { "gone.ts": "export const first = computeOne();\nexport const second = computeTwo();\n" }, "add");
    git(dir, "rm", "-q", "gone.ts");
    const to = commit(dir, { "other.ts": "export const keep = 1;\n" }, "remove");
    const calls: string[][] = [];
    const countingGit: GitRunner = (args, opts) => {
      calls.push(args);
      const out = Bun.spawnSync(["git", ...args], { cwd: opts.cwd });
      return { status: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
    };
    const cache = new Map<string, RemovalCache>();
    expect(removedWithoutMove(dir, from, "gone.ts", to, "exportconstfirst=computeOne();", 1, countingGit, cache)).toBe(true);
    expect(removedWithoutMove(dir, from, "gone.ts", to, "exportconstsecond=computeTwo();", 2, countingGit, cache)).toBe(true);
    const treeDiffs = calls.filter((a) => a.includes("-U0") && a.includes("--no-renames"));
    expect(treeDiffs).toHaveLength(1);
  });
});

describe("renamesBetween", () => {
  test("maps renamed paths, exact and edited, with spaces and non-ASCII names, among other changes", () => {
    const dir = emptyRepo();
    const from = commit(
      dir,
      { "a b.ts": text(numbered(20)), "señal.ts": text(numbered(40).slice(20)), "gone.ts": "gone\n", "kept.ts": "kept\n" },
      "before",
    );
    git(dir, "mv", "a b.ts", "c d.ts");
    git(dir, "mv", "señal.ts", "ñandú.ts");
    git(dir, "rm", "-q", "gone.ts");
    const edited = numbered(40).slice(20);
    edited[0] = "changed();";
    const to = commit(dir, { "ñandú.ts": text(edited), "kept.ts": "kept, edited\n", "added.ts": "added\n" }, "after");
    expect([...renamesBetween(dir, from, to)!].sort()).toEqual([
      ["a b.ts", "c d.ts"],
      ["señal.ts", "ñandú.ts"],
    ]);
  });

  test("a copy consumes both paths and is not a rename", () => {
    const fake: GitRunner = () => ({
      status: 0,
      stdout: ["C075", "a.ts", "b.ts", "R085", "c.ts", "d.ts", "T", "e.ts", "R100", "f.ts", "g.ts", ""].join("\0"),
      stderr: "",
    });
    expect([...renamesBetween("/x", "a", "b", fake)!]).toEqual([
      ["c.ts", "d.ts"],
      ["f.ts", "g.ts"],
    ]);
  });

  test("the same head has no renames; an unknown commit is no answer rather than none", () => {
    const dir = emptyRepo();
    const head = commit(dir, { "a.ts": "a\n" }, "a");
    expect(renamesBetween(dir, head, head)).toEqual(new Map());
    expect(renamesBetween(dir, "d".repeat(40), head)).toBeUndefined();
  });
});

describe("pathExistsInCommit", () => {
  test("true, false for a path the commit lacks, undefined for a commit git cannot read", () => {
    const dir = emptyRepo();
    const head = commit(dir, { "app/[id].ts": "a\n" }, "a");
    expect(pathExistsInCommit(dir, head, "app/[id].ts")).toBe(true);
    expect(pathExistsInCommit(dir, head, "app/i.ts")).toBe(false);
    expect(pathExistsInCommit(dir, "d".repeat(40), "app/[id].ts")).toBeUndefined();
  });

  test("a probe that never ran is undefined, not an absent path", () => {
    const timedOut: GitRunner = (args) =>
      args[2].endsWith("^{commit}")
        ? { status: 0, stdout: "", stderr: "" }
        : { status: null, stdout: "", stderr: "", error: "ETIMEDOUT", timedOut: true };
    expect(pathExistsInCommit("/x", "a".repeat(40), "a.ts", timedOut)).toBeUndefined();
  });
});

describe("isLineInPatchHunks", () => {
  const patch = "@@ -1,3 +1,4 @@\n a\n+b\n c\n d\n@@ -20,2 +21,0 @@\n-x\n-y";

  test("true only for a line on the new side of a hunk", () => {
    expect(isLineInPatchHunks(patch, 1)).toBe(true);
    expect(isLineInPatchHunks(patch, 4)).toBe(true);
    expect(isLineInPatchHunks(patch, 5)).toBe(false);
  });

  test("a deletion-only hunk holds no line, and neither does a missing patch or line 0", () => {
    expect(isLineInPatchHunks(patch, 21)).toBe(false);
    expect(isLineInPatchHunks(undefined, 1)).toBe(false);
    expect(isLineInPatchHunks(patch, 0)).toBe(false);
  });
});
