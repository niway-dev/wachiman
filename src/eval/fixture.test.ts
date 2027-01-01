import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { gitEnv, spawnGit } from "../evidence";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { buildZeroLeakFixture, resolveCaseCommits } from "./fixture";

afterAll(removeTempRepos);

const gitStatus = (dir: string, ...args: string[]) => spawnGit(args, { cwd: dir, timeoutMs: 30_000 });
const filesAt = (dir: string, sha: string) => git(dir, "ls-tree", "-r", "--name-only", sha).trim().split("\n").filter(Boolean);
const show = (dir: string, spec: string) => git(dir, "show", spec);

describe("resolveCaseCommits", () => {
  test("resolves head and its parent, an explicit ancestor base, and a root commit", () => {
    const dir = emptyRepo();
    const root = commit(dir, { "a.txt": "root\n" }, "root");
    expect(resolveCaseCommits(dir, "HEAD")).toEqual({ baseSha: null, headSha: root });
    const child = commit(dir, { "a.txt": "child\n" }, "child");
    expect(resolveCaseCommits(dir, "HEAD")).toEqual({ baseSha: root, headSha: child });
    expect(resolveCaseCommits(dir, "HEAD", root)).toEqual({ baseSha: root, headSha: child });
  });

  test("refuses a head or base that is not a commit, and a base that is not an ancestor", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "a.txt": "base\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat");
    const head = commit(dir, { "a.txt": "head\n" }, "head");
    git(dir, "switch", "-q", "main");
    const other = commit(dir, { "other.txt": "other\n" }, "other");
    expect(() => resolveCaseCommits(dir, "missing")).toThrow(UsageError);
    expect(() => resolveCaseCommits(dir, "-bad")).toThrow(UsageError);
    expect(() => resolveCaseCommits(dir, head, "missing")).toThrow(UsageError);
    expect(() => resolveCaseCommits(dir, head, other)).toThrow(/not an ancestor/);
    expect(resolveCaseCommits(dir, head, base).baseSha).toBe(base);
  });
});

describe("buildZeroLeakFixture", () => {
  test("builds a deterministic detached 2-commit fixture with no .git/objects/info/alternates and no remotes", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "src/a.ts": "export const a = 1;\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat");
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n", "src/b.ts": "export const b = 3;\n" }, "head");
    const a = buildZeroLeakFixture(dir, base, head);
    const b = buildZeroLeakFixture(dir, base, head);
    try {
      expect(a.baseSha).not.toBeNull();
      expect(a.baseSha).toBe(b.baseSha);
      expect(a.headSha).toBe(b.headSha);
      expect(a.baseSha!).not.toBe(base);
      expect(a.headSha).not.toBe(head);
      expect(existsSync(join(a.dir, ".git", "objects", "info", "alternates"))).toBe(false);
      expect(git(a.dir, "remote").trim()).toBe("");
      expect(git(a.dir, "rev-parse", "HEAD^").trim()).toBe(a.baseSha!);
      expect(git(a.dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");
      expect(git(a.dir, "show", `${a.baseSha}:src/a.ts`)).toBe("export const a = 1;\n");
      expect(git(a.dir, "show", `${a.headSha}:src/a.ts`)).toBe("export const a = 2;\n");
      expect(filesAt(a.dir, a.baseSha!)).toEqual(["src/a.ts"]);
      expect(filesAt(a.dir, a.headSha)).toEqual(["src/a.ts", "src/b.ts"]);
      expect(show(a.dir, "HEAD:src/b.ts")).toBe("export const b = 3;\n");
    } finally {
      a.release();
      b.release();
    }
  });

  test("supports a multi-commit base..head range, preserving deleted files", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "keep.txt": "base\n", "gone.txt": "delete me\n" }, "base");
    commit(dir, { "middle.txt": "middle\n" }, "middle");
    const head = commit(dir, { "keep.txt": "head\n", "new.txt": "new\n", "gone.txt": "" }, "head");
    git(dir, "rm", "-q", "gone.txt");
    git(dir, "commit", "-q", "--amend", "--no-edit");
    const amendedHead = git(dir, "rev-parse", "HEAD").trim();
    expect(amendedHead).not.toBe(head);
    const built = buildZeroLeakFixture(dir, base, amendedHead);
    try {
      expect(built.baseSha).not.toBeNull();
      expect(filesAt(built.dir, built.baseSha!)).toEqual(["gone.txt", "keep.txt"]);
      expect(filesAt(built.dir, built.headSha)).toEqual(["keep.txt", "middle.txt", "new.txt"]);
      expect(git(built.dir, "show", `${built.baseSha}:gone.txt`)).toBe("delete me\n");
      expect(gitStatus(built.dir, "cat-file", "-e", `${built.headSha}:gone.txt`).status).not.toBe(0);
      expect(git(built.dir, "diff", "--name-status", built.baseSha!, built.headSha).trim().split("\n").sort()).toEqual([
        "A\tmiddle.txt",
        "A\tnew.txt",
        "D\tgone.txt",
        "M\tkeep.txt",
      ]);
    } finally {
      built.release();
    }
  });

  test("keeps .gitignore'd files that were tracked in the original commits", () => {
    const dir = emptyRepo();
    writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(dir, "ignored.txt"), "tracked base\n");
    writeFileSync(join(dir, "src.ts"), "base\n");
    git(dir, "add", "-A");
    git(dir, "add", "-f", "ignored.txt");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "-c", "feat");
    writeFileSync(join(dir, "ignored.txt"), "tracked head\n");
    writeFileSync(join(dir, "src.ts"), "head\n");
    git(dir, "add", "-A");
    git(dir, "add", "-f", "ignored.txt");
    git(dir, "commit", "-q", "-m", "head");
    const head = git(dir, "rev-parse", "HEAD").trim();
    const built = buildZeroLeakFixture(dir, base, head);
    try {
      expect(filesAt(built.dir, built.baseSha!)).toContain("ignored.txt");
      expect(filesAt(built.dir, built.headSha)).toContain("ignored.txt");
      expect(git(built.dir, "show", `${built.baseSha}:ignored.txt`)).toBe("tracked base\n");
      expect(git(built.dir, "show", `${built.headSha}:ignored.txt`)).toBe("tracked head\n");
      expect(git(built.dir, "ls-files").trim().split("\n")).toContain("ignored.txt");
    } finally {
      built.release();
    }
  });

  // Git skips a file whose stat data matches the index. `git archive` stamps both trees with their commit
  // time and ext4 reuses inodes, so two commits from the same second can leave nothing that differs.
  // The `git` on PATH here ignores the inode, so the collision happens on every file system.
  test.skipIf(process.platform === "win32")("records a same-size change between two commits made in the same second", () => {
    const dir = emptyRepo();
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    const commitAt = (content: string) => {
      writeFileSync(join(dir, "src.ts"), content);
      git(dir, "add", "-A");
      const made = spawnGit(
        [...identity, "commit", "-q", "-m", content.trim()],
        { cwd: dir, timeoutMs: 30_000 },
        { ...gitEnv(), GIT_COMMITTER_DATE: "1700000000 +0000" },
      );
      expect(made.status).toBe(0);
      return git(dir, "rev-parse", "HEAD").trim();
    };
    const base = commitAt("const n = 1;\n");
    const head = commitAt("const n = 2;\n");
    const bin = emptyRepo();
    writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${Bun.which("git")}" -c core.checkStat=minimal -c core.trustctime=false "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    let built: ReturnType<typeof buildZeroLeakFixture>;
    try {
      process.env.PATH = `${bin}:${path}`;
      built = buildZeroLeakFixture(dir, base, head);
    } finally {
      process.env.PATH = path;
    }
    try {
      expect(show(built.dir, `${built.baseSha}:src.ts`)).toBe("const n = 1;\n");
      expect(show(built.dir, `${built.headSha}:src.ts`)).toBe("const n = 2;\n");
    } finally {
      built.release();
    }
  });

  test("supports a root commit with no base commit", () => {
    const dir = emptyRepo();
    const head = commit(dir, { "root.txt": "only commit\n" }, "root");
    expect(resolveCaseCommits(dir, head)).toEqual({ baseSha: null, headSha: head });
    const built = buildZeroLeakFixture(dir, null, head);
    try {
      expect(built.baseSha).toBeNull();
      expect(git(built.dir, "rev-list", "--count", "HEAD").trim()).toBe("1");
      expect(git(built.dir, "rev-list", "--parents", "HEAD").trim().split(" ")).toHaveLength(1);
      expect(git(built.dir, "show", "HEAD:root.txt")).toBe("only commit\n");
    } finally {
      built.release();
    }
  });

  test("handles empty trees and base-to-head additions", () => {
    const dir = emptyRepo();
    git(dir, "commit", "-q", "--allow-empty", "-m", "empty base");
    const emptyBase = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "-c", "feat");
    const head = commit(dir, { "added.txt": "added\n" }, "add file");
    const built = buildZeroLeakFixture(dir, emptyBase, head);
    try {
      expect(built.baseSha).not.toBeNull();
      expect(filesAt(built.dir, built.baseSha!)).toEqual([]);
      expect(filesAt(built.dir, built.headSha)).toEqual(["added.txt"]);
      expect(git(built.dir, "rev-list", "--count", "HEAD").trim()).toBe("2");
    } finally {
      built.release();
    }
    const emptyRoot = emptyRepo();
    git(emptyRoot, "commit", "-q", "--allow-empty", "-m", "empty root");
    const rootSha = git(emptyRoot, "rev-parse", "HEAD").trim();
    const rootFixture = buildZeroLeakFixture(emptyRoot, null, rootSha);
    try {
      expect(filesAt(rootFixture.dir, rootFixture.headSha)).toEqual([]);
      expect(git(rootFixture.dir, "rev-list", "--count", "HEAD").trim()).toBe("1");
    } finally {
      rootFixture.release();
    }
  });

  test("strips .wachiman/eval/ from both fixture commits and keeps other repository files", () => {
    const dir = emptyRepo();
    const base = commit(
      dir,
      {
        ".wachiman/eval/cases.json": "{}\n",
        ".wachiman/eval/nested/eval.sqlite": "db\n",
        ".wachiman/memory/index.md": "# Memory\n",
        "src/a.ts": "base\n",
      },
      "base",
    );
    git(dir, "switch", "-q", "-c", "feat");
    const head = commit(
      dir,
      {
        ".wachiman/eval/cases.json": '{"changed":true}\n',
        ".wachiman/eval/secret.json": "secret\n",
        ".wachiman/memory/index.md": "# Memory\n\nHead.\n",
        "src/a.ts": "head\n",
      },
      "head",
    );
    const built = buildZeroLeakFixture(dir, base, head);
    try {
      expect(existsSync(join(built.dir, ".wachiman", "eval"))).toBe(false);
      expect(filesAt(built.dir, built.baseSha!)).toEqual([".wachiman/memory/index.md", "src/a.ts"]);
      expect(filesAt(built.dir, built.headSha)).toEqual([".wachiman/memory/index.md", "src/a.ts"]);
      expect(
        git(built.dir, "ls-files")
          .split("\n")
          .some((path) => path.startsWith(".wachiman/eval/")),
      ).toBe(false);
      expect(filesAt(built.dir, built.headSha)).toContain(".wachiman/memory/index.md");
    } finally {
      built.release();
    }
  });

  test("preserves symlinks and executable modes through git archive", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "README.md": "docs\n" }, "base");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "run.sh"), "#!/bin/sh\necho ok\n");
    chmodSync(join(dir, "bin", "run.sh"), 0o755);
    symlinkSync("bin/run.sh", join(dir, "link.sh"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "executable and symlink");
    const head = git(dir, "rev-parse", "HEAD").trim();
    const built = buildZeroLeakFixture(dir, base, head);
    try {
      expect(statSync(join(built.dir, "bin", "run.sh")).mode & 0o111).not.toBe(0);
      expect(lstatSync(join(built.dir, "link.sh")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(built.dir, "link.sh"))).toBe("bin/run.sh");
    } finally {
      built.release();
    }
  });

  test("release removes the temporary fixture directory and is safe to call twice", () => {
    const dir = emptyRepo();
    const head = commit(dir, { "a.txt": "a\n" }, "root");
    const built = buildZeroLeakFixture(dir, null, head);
    expect(existsSync(built.dir)).toBe(true);
    built.release();
    expect(existsSync(built.dir)).toBe(false);
    expect(existsSync(`${built.dir}.tar`)).toBe(false);
    expect(() => built.release()).not.toThrow();
  });

  test("cleans up when archiving an invalid head fails", () => {
    const dir = emptyRepo();
    commit(dir, { "a.txt": "a\n" }, "root");
    const fixtureDirs = () =>
      readdirSync(tmpdir())
        .filter((name) => name.startsWith("wachiman-eval-fixture-"))
        .sort();
    const before = fixtureDirs();
    expect(() => buildZeroLeakFixture(dir, null, "missing-ref")).toThrow();
    expect(fixtureDirs()).toEqual(before);
  });
});
