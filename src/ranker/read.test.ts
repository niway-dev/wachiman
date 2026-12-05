import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunner } from "../pr-template/gh";
import { gitBlobReader, isSafeRepoPath } from "./read";
import { buildState, GitReadError } from "./state";

let dir: string;
let outside: string;
let sha: string;
const git = (...a: string[]) => {
  const r = defaultRunner(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], dir);
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ranker-read-"));
  outside = mkdtempSync(join(tmpdir(), "ranker-outside-"));
  writeFileSync(join(outside, "secret.txt"), "TOP SECRET\n");
  git("init", "-q");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), Array.from({ length: 100 }, (_, i) => `l${i + 1}`).join("\n"));
  symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"));
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  sha = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "src/a.ts"), "WORKING TREE EDIT\n");
  writeFileSync(join(dir, "untracked.txt"), "untracked\n");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("isSafeRepoPath", () => {
  test.each(["/etc/passwd", "../x", "a/../../x", "a/./b", "C:\\x", "a\\b", "", "a//b", "a\0b"])("refuses %p", (p) => {
    expect(isSafeRepoPath(p)).toBe(false);
  });
  test("accepts a plain relative path", () => {
    expect(isSafeRepoPath("src/a.ts")).toBe(true);
  });
});

describe("gitBlobReader", () => {
  test("reads the committed blob, not the working tree", () => {
    const text = gitBlobReader(defaultRunner, dir, sha)("src/a.ts");
    expect(text?.startsWith("l1\n")).toBe(true);
  });
  test("a file only in the working tree is absent", () => {
    expect(gitBlobReader(defaultRunner, dir, sha)("untracked.txt")).toBeUndefined();
  });
  test("an escaping path sends the finding alone", () => {
    const read = gitBlobReader(defaultRunner, dir, sha);
    for (const path of ["../ranker-outside/secret.txt", join(outside, "secret.txt")]) {
      expect(read(path)).toBeUndefined();
      expect(buildState({ severity: "consider", path, line: 1, title: "T", body: "B" }, read)).toContain("Source code: not available.");
    }
  });
  test("a committed symlink reads as a blob (its target text) and is never followed on disk", () => {
    const text = gitBlobReader(defaultRunner, dir, sha)("link.txt");
    expect(text).toBe(join(outside, "secret.txt"));
    expect(text).not.toContain("TOP SECRET");
  });
  test("a git failure is a GitReadError, not an absent file, and the state builder sends nothing for it", () => {
    const read = gitBlobReader(defaultRunner, dir, "0".repeat(40));
    expect(() => read("src/a.ts")).toThrow(GitReadError);
    expect(buildState({ severity: "consider", path: "src/a.ts", line: 1, title: "T", body: "B" }, read)).toBeUndefined();
    expect(gitBlobReader(defaultRunner, dir, sha)("missing.ts")).toBeUndefined();
  });
  test("a line past the end of the committed file sends the last 61 lines", () => {
    const s = buildState(
      { severity: "consider", path: "src/a.ts", line: 900, title: "T", body: "B" },
      gitBlobReader(defaultRunner, dir, sha),
    );
    expect(s).toContain("lines 40-100");
    expect(s).toContain("100  l100");
  });
});
