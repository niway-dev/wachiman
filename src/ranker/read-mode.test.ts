import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunner } from "../pr-template/gh";
import { readerForChange } from "./read";
import { buildState } from "./state";

let dir: string;
let outside: string;
let sha: string;
const git = (...a: string[]) => {
  const r = defaultRunner(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], dir);
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const change = (mode?: "staged" | "all") =>
  mode
    ? ({ kind: "working-tree", workingTree: { mode, baseCommit: sha, tree: "t" } } as const)
    : ({ kind: "branch", head: { sha } } as const);
const ctx = () => ({ run: defaultRunner, repoDir: dir });
const alone = (path: string, read: (p: string) => string | undefined) =>
  buildState({ severity: "consider", path, line: 1, title: "T", body: "B" }, read);

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ranker-mode-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "ranker-mode-out-")));
  writeFileSync(join(outside, "secret.txt"), "TOP SECRET\n");
  git("init", "-q");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "committed\n");
  writeFileSync(join(dir, "src/b.ts"), "committed b\n");
  symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"));
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  sha = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "src/a.ts"), "staged\n");
  git("add", "src/a.ts");
  writeFileSync(join(dir, "src/a.ts"), "unstaged on disk\n");
  writeFileSync(join(dir, "new-untracked.ts"), "untracked\n");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("readerForChange", () => {
  test("a commit or range reads the git object at the reviewed SHA", () => {
    expect(readerForChange(change(), ctx())("src/a.ts")).toBe("committed\n");
  });

  test("staged reads the index blob, not HEAD and not the disk", () => {
    const read = readerForChange(change("staged"), ctx());
    expect(read("src/a.ts")).toBe("staged\n");
    expect(read("src/b.ts")).toBe("committed b\n");
    expect(read("new-untracked.ts")).toBeUndefined();
  });

  test("staged refuses an escaping path", () => {
    expect(readerForChange(change("staged"), ctx())("../x")).toBeUndefined();
  });

  test("all reads the regular file on disk, unstaged edits included", () => {
    const read = readerForChange(change("all"), ctx());
    expect(read("src/a.ts")).toBe("unstaged on disk\n");
    expect(read("new-untracked.ts")).toBe("untracked\n");
  });

  test("all with a symlink sends the finding alone", () => {
    const read = readerForChange(change("all"), ctx());
    expect(read("link.txt")).toBeUndefined();
    expect(alone("link.txt", read)).toContain("Source code: not available.");
  });

  test("all through a directory symlink whose realpath escapes sends the finding alone", () => {
    symlinkSync(outside, join(dir, "outdir"));
    const read = readerForChange(change("all"), ctx());
    expect(read("outdir/secret.txt")).toBeUndefined();
    expect(alone("outdir/secret.txt", read)).not.toContain("TOP SECRET");
  });

  test("all refuses absolute and .. paths, a missing file and a directory", () => {
    const read = readerForChange(change("all"), ctx());
    expect(read(join(outside, "secret.txt"))).toBeUndefined();
    expect(read("../" + outside.split("/").pop() + "/secret.txt")).toBeUndefined();
    expect(read("nope.ts")).toBeUndefined();
    expect(read("src")).toBeUndefined();
  });
});
