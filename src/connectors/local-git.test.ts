import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { UsageError } from "../config";
import { MAX_INSTRUCTION_BYTES } from "../engine";
import { missingSettingsNotice, parseRepoSettings, POLICY_EDIT_RULE } from "../repo-settings";
import { spawnGit, type GitRunner } from "../evidence";
import { validate } from "../../test/support/json-schema";
import { withPrivateTmp } from "../../test/support/private-tmp";
import { A_HEAD, branchRepo, commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { personalMemoryDir, personalSourceFor } from "../memory/personal";
import { entryId } from "../memory/entries";
import {
  blobReader,
  buildLocalInput,
  localFiles,
  localInstructions,
  localMemory,
  localMemorySource,
  localRepoSettings,
  localReviewPolicy,
  removeSnapshot,
  resolveRefs,
  snapshotHead,
  snapshotTimeoutMs,
  splitPatches,
  tarCommand,
} from "./local-git";

// These tests start many git and tar processes; a Windows runner needs 4-6 s for some of them, past Bun's 5 s default.
setDefaultTimeout(30_000);

afterAll(removeTempRepos);

const snapshots: string[] = [];
afterAll(() => snapshots.forEach(removeSnapshot));

/** `git diff` of one file, from its first `@@` line, without the trailing newline: GitHub's `patch`. */
function gitPatch(dir: string, from: string, to: string, file: string) {
  const out = git(dir, "diff", "-M", "--inter-hunk-context=1", from, to, "--", file);
  return out.slice(out.indexOf("@@")).replace(/\n$/, "");
}

describe("resolveRefs", () => {
  test("resolves the base, the merge-base and the head ref", () => {
    const r = branchRepo();
    expect(resolveRefs(r.dir, undefined)).toEqual({
      baseRef: "main",
      baseSha: r.mainTip,
      mergeBase: r.mergeBase,
      headRef: "feat/x",
      headSha: r.head,
      depth: 2,
    });
    expect(resolveRefs(r.dir, "main").mergeBase).toBe(r.mergeBase);
  });

  test("each revision is resolved by one git process, and the answer does not change", () => {
    const r = branchRepo();
    const calls: string[][] = [];
    const counting: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    const refs = resolveRefs(r.dir, undefined, counting);
    expect(refs).toEqual(resolveRefs(r.dir, undefined));
    // HEAD and the default base `main`: probing a revision and then reading it was two processes each.
    expect(calls.filter((c) => c[0] === "rev-parse")).toEqual([
      ["rev-parse", "--verify", "-q", "HEAD^{commit}"],
      ["rev-parse", "--verify", "-q", "main^{commit}"],
    ]);
    calls.length = 0;
    expect(resolveRefs(r.dir, "main", counting)).toEqual(refs);
    expect(calls.filter((c) => c[0] === "rev-parse").length).toBe(2);
  });

  test("--commit reads its revision with one git process and still refuses a non-commit", () => {
    const r = branchRepo();
    const calls: string[][] = [];
    const counting: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    const refs = resolveRefs(r.dir, undefined, counting, undefined, { commit: r.head });
    expect(refs).toEqual(resolveRefs(r.dir, undefined, undefined, undefined, { commit: r.head }));
    expect(calls.filter((c) => c.includes(`${r.head}^{commit}`))).toEqual([["rev-parse", "--verify", "-q", `${r.head}^{commit}`]]);
    expect(() => resolveRefs(r.dir, undefined, undefined, undefined, { commit: "nope" })).toThrow(
      "--commit nope is not a commit in this clone.",
    );
    const tree = spawnGit(["rev-parse", "HEAD^{tree}"], { cwd: r.dir, timeoutMs: 10_000 }).stdout.trim();
    expect(() => resolveRefs(r.dir, undefined, undefined, undefined, { commit: tree })).toThrow(
      `--commit ${tree} is not a commit in this clone.`,
    );
  });

  test("--from reads HEAD and its revision with one git process each", () => {
    const r = branchRepo();
    const calls: string[][] = [];
    const counting: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    const refs = resolveRefs(r.dir, undefined, counting, 50, { from: r.head });
    expect(refs).toEqual(resolveRefs(r.dir, undefined, undefined, 50, { from: r.head }));
    expect(refs.headSha).toBe(r.head);
    expect(calls.filter((c) => c[0] === "rev-parse" && c.some((a) => a.endsWith("^{commit}")))).toEqual([
      ["rev-parse", "--verify", "-q", "HEAD^{commit}"],
      ["rev-parse", "--verify", "-q", `${r.head}^{commit}`],
    ]);
  });

  test("a missing commit or base is still refused, in the same order", () => {
    const dir = emptyRepo();
    expect(() => resolveRefs(dir, "main")).toThrow("has no commit yet");
    const r = branchRepo();
    expect(() => resolveRefs(r.dir, "nope")).toThrow("--base nope is not a commit in this clone.");
  });

  test("the upstream's default branch wins over main when origin/HEAD resolves", () => {
    const r = branchRepo();
    const bare = mkdtempSync(join(tmpdir(), "wachiman-bare-"));
    git(bare, "init", "-q", "--bare");
    git(r.dir, "remote", "add", "origin", bare);
    git(r.dir, "push", "-q", "origin", "main");
    git(r.dir, "fetch", "-q", "origin");
    git(r.dir, "remote", "set-head", "origin", "main");
    const refs = resolveRefs(r.dir, undefined);
    expect(refs.baseRef).toBe("origin/main");
    expect(refs.mergeBase).toBe(r.mergeBase);
    rmSync(bare, { recursive: true, force: true });
  });

  test("with neither origin/HEAD nor main, a usage error names --base", () => {
    const dir = emptyRepo();
    git(dir, "switch", "-q", "-c", "trunk");
    commit(dir, { "a.txt": "a\n" }, "first");
    git(dir, "switch", "-q", "-c", "feat/y");
    commit(dir, { "a.txt": "b\n" }, "second");
    expect(() => resolveRefs(dir, undefined)).toThrow(UsageError);
    expect(() => resolveRefs(dir, undefined)).toThrow("--base");
    expect(resolveRefs(dir, "trunk").baseRef).toBe("trunk");
  });

  test("refuses a detached HEAD, an unborn HEAD and a base with no merge-base", () => {
    const detached = branchRepo();
    git(detached.dir, "switch", "-q", "--detach", "feat/x");
    expect(() => resolveRefs(detached.dir, undefined)).toThrow("HEAD is detached; check out a branch, or pass --input");

    const unborn = emptyRepo();
    expect(() => resolveRefs(unborn, "main")).toThrow(UsageError);
    expect(() => resolveRefs(unborn, "main")).toThrow("no commit");

    const orphan = branchRepo();
    git(orphan.dir, "switch", "-q", "--orphan", "lonely");
    commit(orphan.dir, { "x.txt": "x\n" }, "unrelated");
    expect(() => resolveRefs(orphan.dir, "main")).toThrow("`main` and HEAD have no common ancestor");
  });

  test("a base that is not a commit, or looks like an option, is a usage error", () => {
    const r = branchRepo();
    expect(() => resolveRefs(r.dir, "nope")).toThrow(UsageError);
    expect(() => resolveRefs(r.dir, "--output=/tmp/x")).toThrow(UsageError);
  });
});

describe("localFiles", () => {
  test("the file list matches git: counts, patches, renames, binary", () => {
    const r = branchRepo();
    const files = localFiles(r.dir, r.mergeBase, r.head);
    const blob = (path: string) => git(r.dir, "rev-parse", `${r.head}:${path}`).trim();
    expect(files).toEqual([
      {
        filename: "CLAUDE.md",
        additions: 1,
        deletions: 1,
        patch: gitPatch(r.dir, r.mergeBase, r.head, "CLAUDE.md"),
        sha: blob("CLAUDE.md"),
      },
      { filename: "img.png", additions: 0, deletions: 0, sha: blob("img.png") },
      { filename: "src/a.ts", additions: 2, deletions: 1, patch: gitPatch(r.dir, r.mergeBase, r.head, "src/a.ts"), sha: blob("src/a.ts") },
      { filename: "src/b.ts", additions: 1, deletions: 0, patch: gitPatch(r.dir, r.mergeBase, r.head, "src/b.ts"), sha: blob("src/b.ts") },
      { filename: "src/new.ts", additions: 0, deletions: 0, previous_filename: "src/old.ts", sha: blob("src/new.ts") },
    ]);
    expect("patch" in files[1]).toBe(false);
    expect("patch" in files[4]).toBe(false);
    expect(files[2].patch).toStartWith("@@ -1,3 +1,4 @@");
    expect(files[2].patch).not.toEndWith("\n");
  });

  test("a removed file has its patch and no sha; a renamed and edited file keeps both names", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "gone.ts": "a\nb\n", "moved.ts": "1\n2\n3\n4\n5\n6\n7\n8\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat/z");
    git(dir, "rm", "-q", "gone.ts");
    git(dir, "mv", "moved.ts", "place.ts");
    const head = commit(dir, { "place.ts": "1\n2\n3\n4\n5\n6\n7\n8\n9\n" }, "remove and move");
    const files = localFiles(dir, base, head);
    expect(files.map((f) => f.filename)).toEqual(["gone.ts", "place.ts"]);
    expect(files[0]).toEqual({ filename: "gone.ts", additions: 0, deletions: 2, patch: "@@ -1,2 +0,0 @@\n-a\n-b" });
    expect(files[1]).toMatchObject({ filename: "place.ts", previous_filename: "moved.ts", additions: 1, deletions: 0 });
    expect(files[1].patch).toStartWith("@@ ");
  });

  test("a patch keeps the no-newline marker and ends without a newline", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "n.txt": "one\ntwo" }, "base");
    git(dir, "switch", "-q", "-c", "feat/n");
    const head = commit(dir, { "n.txt": "one\nthree" }, "edit");
    const [file] = localFiles(dir, base, head);
    expect(file.patch).toBe(gitPatch(dir, base, head, "n.txt"));
    expect(file.patch).toEndWith("\\ No newline at end of file");
  });

  test("a developer's diff settings do not change the patches", () => {
    const r = branchRepo();
    const plain = localFiles(r.dir, r.mergeBase, r.head);
    git(r.dir, "config", "diff.noprefix", "true");
    git(r.dir, "config", "diff.context", "1");
    git(r.dir, "config", "color.diff", "always");
    git(r.dir, "config", "diff.algorithm", "histogram");
    expect(localFiles(r.dir, r.mergeBase, r.head)).toEqual(plain);
  });

  test("names with spaces and non-ASCII characters survive", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "a b/ñandú.md": "x\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat/u");
    const head = commit(dir, { "a b/ñandú.md": "y\n" }, "edit");
    expect(localFiles(dir, base, head).map((f) => [f.filename, f.additions, f.deletions])).toEqual([["a b/ñandú.md", 1, 1]]);
  });
});

describe("splitPatches", () => {
  test("one entry per section, in order; a section without a hunk has no patch", () => {
    const diff = [
      "diff --git a/x b/x",
      "index 1..2 100644",
      "--- a/x",
      "+++ b/x",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/i.png b/i.png",
      "index 3..4 100644",
      "Binary files a/i.png and b/i.png differ",
      "",
    ].join("\n");
    expect(splitPatches(diff)).toEqual([
      { header: "diff --git a/x b/x", patch: "@@ -1 +1 @@\n-a\n+b" },
      { header: "diff --git a/i.png b/i.png", patch: undefined },
    ]);
  });
});

describe("localInstructions", () => {
  test("instructions come from the merge-base, never the head", () => {
    const r = branchRepo();
    const warnings: string[] = [];
    const instr = localInstructions(r.dir, r.mergeBase, (l) => warnings.push(l));
    expect(instr).toEqual({ baseSha: r.mergeBase, files: [{ path: "CLAUDE.md", content: "RULES-FROM-BASE\n", truncated: false }] });
    expect(warnings).toEqual([]);
  });

  test("the old focus path is read with the deprecation warning, and a long file is cut with the warning", () => {
    const dir = emptyRepo();
    const long = `${"x".repeat(MAX_INSTRUCTION_BYTES)}é and more`;
    const base = commit(dir, { ".github/claude-review.md": "focus\n", "AGENTS.md": long }, "base");
    const warnings: string[] = [];
    const instr = localInstructions(dir, base, (l) => warnings.push(l));
    expect(instr.files.map((f) => [f.path, f.truncated])).toEqual([
      [".github/claude-review.md", false],
      ["AGENTS.md", true],
    ]);
    expect(Buffer.byteLength(instr.files[1].content)).toBe(MAX_INSTRUCTION_BYTES);
    expect(warnings).toEqual([
      ".github/claude-review.md is deprecated; rename it to .github/wachiman.md.",
      "AGENTS.md at the base commit is over 64 KB: cut.",
    ]);
  });

  test("a directory at an instruction path is not an instruction file", () => {
    const dir = emptyRepo();
    const base = commit(dir, { "CLAUDE.md/inner.md": "not a file\n" }, "base");
    expect(localInstructions(dir, base, () => {}).files).toEqual([]);
  });

  test("a local review says when the base has no .wachiman.yml, and stays quiet for an empty or commented file", () => {
    const dirOf = (files: Record<string, string>) => {
      const dir = emptyRepo();
      return { dir, base: commit(dir, files, "base") };
    };
    const run = (dir: string, sha: string) => {
      const warned: string[] = [];
      localReviewPolicy(dir, sha, "the merge-base", (l) => warned.push(l));
      return warned;
    };
    const none = dirOf({ "a.txt": "x\n" });
    expect(run(none.dir, none.base)).toEqual([missingSettingsNotice(`the merge-base ${none.base.slice(0, 7)}`)]);
    // A command that is not a review (`wachiman ask`) asks for no notice.
    const quiet: string[] = [];
    localReviewPolicy(none.dir, none.base, "the merge-base", (l) => quiet.push(l), spawnGit, undefined, false);
    expect(quiet).toEqual([]);
    const empty = dirOf({ ".wachiman.yml": "" });
    expect(run(empty.dir, empty.base)).toEqual([]);
    const comments = dirOf({ ".wachiman.yml": "# nothing yet\n" });
    expect(run(comments.dir, comments.base)).toEqual([]);
    // A read that fails is not a missing file.
    const failing: string[] = [];
    localReviewPolicy(
      none.dir,
      none.base,
      "the merge-base",
      (l) => failing.push(l),
      spawnGit,
      () => {
        throw new Error("ls-tree failed");
      },
    );
    expect(failing).toEqual([]);
  });

  test("one listing of the tree serves every instruction file and the settings file, with the same answers", () => {
    const dir = emptyRepo();
    const long = `${"x".repeat(MAX_INSTRUCTION_BYTES)}é and more`;
    const base = commit(
      dir,
      {
        ".github/claude-review.md": "focus\n",
        "AGENTS.md": long,
        "CLAUDE.md/inner.md": "a directory, not a file\n",
        ".wachiman.yml": "effort: high\n",
      },
      "base",
    );
    const calls: string[][] = [];
    const counting: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    const read = blobReader(dir, base, counting);
    const separate: string[] = [];
    const shared: string[] = [];
    expect(localInstructions(dir, base, (l) => shared.push(l), counting, read)).toEqual(
      localInstructions(dir, base, (l) => separate.push(l)),
    );
    expect(shared).toEqual(separate);
    expect(localRepoSettings(dir, base, counting, read)).toEqual(localRepoSettings(dir, base));
    expect(read(".wachiman.yml")?.toString()).toBe("effort: high\n");
    expect(read("CLAUDE.md")).toBeNull();
    expect(read("not-listed.txt")).toBeNull();
    // Three instruction paths, the old focus path and the settings file: one `ls-tree`, plus the one for the unlisted path.
    expect(calls.filter((c) => c[0] === "ls-tree").length).toBe(2);
  });

  test("a tree this clone does not have fails every read, as separate listings did", () => {
    const r = branchRepo();
    const read = blobReader(r.dir, "0".repeat(40));
    expect(() => read("CLAUDE.md")).toThrow();
    expect(() => read(".wachiman.yml")).toThrow();
    expect(() => localInstructions(r.dir, "0".repeat(40), () => {})).toThrow();
  });
});

describe("tarCommand", () => {
  test("is plain tar on POSIX systems", () => {
    expect(tarCommand("linux", {}, () => true)).toBe("tar");
    expect(tarCommand("darwin", { SystemRoot: "C:\\Windows" }, () => true)).toBe("tar");
  });

  // GNU tar from Git for Windows reads `C:\x.tar` as a file on a host named `C`; the system's bsdtar does not.
  test("on Windows it is the system's own tar.exe, found through SystemRoot in any case", () => {
    const seen: string[] = [];
    const exists = (path: string) => (seen.push(path), true);
    expect(tarCommand("win32", { SYSTEMROOT: "D:\\Win" }, exists)).toBe(join("D:\\Win", "System32", "tar.exe"));
    expect(seen).toEqual([join("D:\\Win", "System32", "tar.exe")]);
  });

  test("on Windows it falls back to tar on PATH when the system's is missing or SystemRoot is unset", () => {
    expect(tarCommand("win32", { SystemRoot: "C:\\Windows" }, () => false)).toBe("tar");
    expect(tarCommand("win32", {}, () => true)).toBe("tar");
  });
});

describe("snapshotHead", () => {
  test("the snapshot holds the committed head, not the working tree, and git grep works in it", () => {
    const r = branchRepo();
    writeFileSync(join(r.dir, "src/a.ts"), `${A_HEAD}export const uncommitted = true;\n`);
    const snapshot = snapshotHead(r.dir, r.head);
    snapshots.push(snapshot.dir);
    expect(snapshot.dir).toBe(realpathSync(snapshot.dir));
    expect(readFileSync(join(snapshot.dir, "src/a.ts"), "utf8")).toBe(A_HEAD);
    const grep = spawnGit(["grep", "-n", "-F", "-e", "export const d = 4;", "--", "*.ts"], { cwd: snapshot.dir, timeoutMs: 5000 });
    expect(grep.status).toBe(0);
    expect(grep.stdout).toBe("src/a.ts:4:export const d = 4;\n");
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.extra).toEqual([]);
    expect(existsSync(`${snapshot.dir}.tar`)).toBe(false);
    removeSnapshot(snapshot.dir);
    expect(existsSync(snapshot.dir)).toBe(false);
  });

  test("core.autocrlf=true (the Git for Windows default) does not put CRLF into the snapshot", () => {
    const r = branchRepo();
    git(r.dir, "config", "core.autocrlf", "true");
    const snapshot = snapshotHead(r.dir, r.head);
    snapshots.push(snapshot.dir);
    expect(readFileSync(join(snapshot.dir, "src/a.ts"), "utf8")).toBe(A_HEAD);
  });

  test("a text=auto attribute with core.eol=crlf does not put CRLF into the snapshot either", () => {
    const r = branchRepo();
    commit(r.dir, { ".gitattributes": "* text=auto\n" }, "text=auto");
    git(r.dir, "config", "core.eol", "crlf");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const snapshot = snapshotHead(r.dir, head);
    snapshots.push(snapshot.dir);
    expect(readFileSync(join(snapshot.dir, "src/a.ts"), "utf8")).toBe(A_HEAD);
  });

  test("export-ignore makes the snapshot differ from ls-tree, and that is a warning", () => {
    const r = branchRepo();
    commit(r.dir, { ".gitattributes": "secret.txt export-ignore\n", "secret.txt": "kept out\n" }, "export-ignore");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const snapshot = snapshotHead(r.dir, head);
    snapshots.push(snapshot.dir);
    expect(snapshot.missing).toEqual(["secret.txt"]);
    const warnings: string[] = [];
    const built = buildLocalInput({ repoDir: r.dir, paths: [], log: () => {}, warn: (l) => warnings.push(l) });
    snapshots.push(built.snapshotDir);
    expect(warnings).toContain(
      "The snapshot lacks 1 file(s) that the head commit has (export-ignore in .gitattributes, or a submodule): secret.txt",
    );
  });

  /** Every file under `dir` with its size and mtime: a change anywhere shows. */
  const stateOf = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(`${p}:${statSync(p).size}:${statSync(p).mtimeMs}`);
      }
    };
    walk(join(dir, ".git"));
    return out.sort();
  };

  test("the snapshot borrows the clone's objects through alternates and writes nothing to the clone", () => {
    const r = branchRepo();
    const beforeStatus = git(r.dir, "status", "--porcelain");
    const beforeState = stateOf(r.dir);
    const snapshot = snapshotHead(r.dir, r.head);
    snapshots.push(snapshot.dir);
    const alternates = readFileSync(join(snapshot.dir, ".git", "objects", "info", "alternates"), "utf8");
    expect(alternates.endsWith("\n")).toBe(true);
    expect(realpathSync(alternates.trim())).toBe(realpathSync(join(r.dir, ".git", "objects")));
    const grep = spawnGit(["grep", "-n", "-F", "-e", "export const d = 4;"], { cwd: snapshot.dir, timeoutMs: 5000 });
    expect(grep.stdout).toBe("src/a.ts:4:export const d = 4;\n");
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.extra).toEqual([]);
    // The file state first: `git status` itself may refresh the index.
    expect(stateOf(r.dir)).toEqual(beforeState);
    expect(git(r.dir, "status", "--porcelain")).toBe(beforeStatus);
  });

  test("a linked worktree borrows the objects of the main repository", () => {
    const r = branchRepo();
    const linked = `${mkdtempSync(join(tmpdir(), "wachiman-linked-"))}/wt`;
    git(r.dir, "worktree", "add", "-q", "--detach", linked, r.head);
    try {
      const snapshot = snapshotHead(linked, r.head);
      snapshots.push(snapshot.dir);
      const alternates = readFileSync(join(snapshot.dir, ".git", "objects", "info", "alternates"), "utf8").trim();
      expect(realpathSync(alternates)).toBe(realpathSync(join(r.dir, ".git", "objects")));
      const grep = spawnGit(["grep", "-n", "-F", "-e", "export const d = 4;"], { cwd: snapshot.dir, timeoutMs: 5000 });
      expect(grep.stdout).toBe("src/a.ts:4:export const d = 4;\n");
      expect(snapshot.missing).toEqual([]);
      expect(snapshot.extra).toEqual([]);
    } finally {
      rmSync(dirname(linked), { recursive: true, force: true });
    }
  });

  test("an export-ignore path and a submodule gitlink are missing, not extra, and not in the snapshot's index", () => {
    const r = branchRepo();
    commit(r.dir, { ".gitattributes": "secret.txt export-ignore\n", "secret.txt": "kept out\n" }, "export-ignore");
    git(r.dir, "update-index", "--add", "--cacheinfo", `160000,${r.mergeBase},sub`);
    git(r.dir, "commit", "-q", "-m", "gitlink");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const snapshot = snapshotHead(r.dir, head);
    snapshots.push(snapshot.dir);
    expect([...snapshot.missing].sort()).toEqual(["secret.txt", "sub"]);
    expect(snapshot.extra).toEqual([]);
    const listed = git(snapshot.dir, "ls-files").split("\n");
    expect(listed).not.toContain("secret.txt");
    expect(listed).not.toContain("sub");
    expect(listed).toContain("src/a.ts");
  });

  test("a file on disk that the head does not have is extra", () => {
    const r = branchRepo();
    // The fake runner lets `tar` run for real but adds a stray file right after it.
    const fake: GitRunner = (args, opts) => {
      const out = spawnGit(args, opts);
      if (args[0] === "init") writeFileSync(join(opts.cwd, "stray.txt"), "x\n");
      return out;
    };
    const snapshot = snapshotHead(r.dir, r.head, fake);
    snapshots.push(snapshot.dir);
    expect(snapshot.extra).toEqual(["stray.txt"]);
  });

  test("snapshotTimeoutMs is 60 s plus 3 ms per file", () => {
    expect(snapshotTimeoutMs(0)).toBe(60_000);
    expect(snapshotTimeoutMs(31_900)).toBe(155_700);
  });

  test("a timed-out step is reported with its name, the file count and what to do, and nothing is left behind", () => {
    withPrivateTmp(() => {
      const r = branchRepo();
      const fake: GitRunner = (args, opts) =>
        args.includes("archive") ? { status: null, stdout: "", timedOut: true, error: "spawnSync git ETIMEDOUT" } : spawnGit(args, opts);
      let message = "";
      try {
        snapshotHead(r.dir, r.head, fake);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('Snapshot step "git archive" timed out after 60 s on a head of 5 files.');
      expect(message).toContain("retry when it is less loaded");
      expect(message).toContain(tmpdir());
      expect(readdirSync(tmpdir()).filter((n) => n.startsWith("wachiman-snapshot-"))).toEqual([]);
    });
  });

  test("when read-tree fails the snapshot falls back to hashing the files and is the same", () => {
    const r = branchRepo();
    const fake: GitRunner = (args, opts) =>
      args[0] === "read-tree" ? { status: 128, stdout: "", stderr: "missing tree" } : spawnGit(args, opts);
    const snapshot = snapshotHead(r.dir, r.head, fake);
    snapshots.push(snapshot.dir);
    expect(existsSync(join(snapshot.dir, ".git", "objects", "info", "alternates"))).toBe(false);
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.extra).toEqual([]);
    expect(git(snapshot.dir, "ls-files")).toContain("src/a.ts");
  });
});

describe("the rewritten-assertion rule in buildLocalInput (repository-settings opt-in rule)", () => {
  const ON = "review:\n  rewritten_assertions: true\n";
  const repoWith = (base: string | undefined, head: string | undefined) => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "a\n", ...(base !== undefined ? { ".wachiman.yml": base } : {}) }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "b\n", ...(head !== undefined ? { ".wachiman.yml": head } : {}) }, "change");
    return dir;
  };
  const build = (dir: string) => {
    const built = buildLocalInput({ repoDir: dir, paths: [], log: () => {}, warn: () => {} });
    snapshots.push(built.snapshotDir);
    return built.input;
  };

  test("on by default (v2.0.0); only the merge-base turns it off, and the branch's own copy never does either way", () => {
    const OFF = "review:\n  rewritten_assertions: false\n";
    expect(build(repoWith(undefined, undefined)).rewrittenAssertions).toBe(true);
    expect(build(repoWith(ON, undefined)).rewrittenAssertions).toBe(true);
    expect(build(repoWith(ON, "effort: high\n")).rewrittenAssertions).toBe(true);
    expect(build(repoWith(undefined, OFF)).rewrittenAssertions).toBe(true);
    expect(build(repoWith(ON, OFF)).rewrittenAssertions).toBe(true);
    expect(build(repoWith(OFF, undefined))).not.toHaveProperty("rewrittenAssertions");
    expect(build(repoWith(OFF, ON))).not.toHaveProperty("rewrittenAssertions");
  });
});

describe("the comment rule in buildLocalInput (repository-settings opt-in rule)", () => {
  const ON = "review:\n  comments_point_to_docs: true\n";
  const OFF = "review:\n  comments_point_to_docs: false\n";
  const repoWith = (base: string | undefined, head: string | undefined) => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "a\n", ...(base !== undefined ? { ".wachiman.yml": base } : {}) }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "b\n", ...(head !== undefined ? { ".wachiman.yml": head } : {}) }, "change");
    return dir;
  };
  const build = (dir: string) => {
    const warnings: string[] = [];
    const built = buildLocalInput({ repoDir: dir, paths: [], log: () => {}, warn: (l) => warnings.push(l) });
    snapshots.push(built.snapshotDir);
    return { input: built.input, warnings };
  };

  test("on at the merge-base: the input says so, and still validates against the schema", () => {
    const { input, warnings } = build(repoWith(ON, undefined));
    expect(input.commentsPointToDocs).toBe(true);
    expect(warnings).toEqual([]);
    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/formats/review-input.v1.schema.json"), "utf8"));
    const { headDir: _, ...onDisk } = input;
    expect(validate(schema, JSON.parse(JSON.stringify(onDisk)))).toEqual([]);
  });

  test("absent, false, and a file with other keys leave the input without the field", () => {
    expect(build(repoWith(undefined, undefined)).input).not.toHaveProperty("commentsPointToDocs");
    expect(build(repoWith(OFF, undefined)).input).not.toHaveProperty("commentsPointToDocs");
    expect(build(repoWith("effort: high\n", undefined)).input).not.toHaveProperty("commentsPointToDocs");
  });

  test("the branch's own copy is never applied: turning it on does not activate it, turning it off does not escape it", () => {
    expect(build(repoWith(undefined, ON)).input).not.toHaveProperty("commentsPointToDocs");
    expect(build(repoWith(OFF, ON)).input).not.toHaveProperty("commentsPointToDocs");
    expect(build(repoWith(ON, OFF)).input.commentsPointToDocs).toBe(true);
    expect(build(repoWith(ON, undefined)).input.commentsPointToDocs).toBe(true);
  });

  test("sibling_conventions is on by default (v2.0.0): only the merge-base turns it off, and the branch's own copy never does", () => {
    const off = "review:\n  sibling_conventions: false\n";
    expect(build(repoWith(undefined, undefined)).input.siblingConventions).toBe(true);
    expect(build(repoWith(ON, undefined)).input.siblingConventions).toBe(true);
    expect(build(repoWith(undefined, off)).input.siblingConventions).toBe(true);
    expect(build(repoWith(off, undefined)).input).not.toHaveProperty("siblingConventions");
    expect(build(repoWith(off, "review:\n  sibling_conventions: true\n")).input).not.toHaveProperty("siblingConventions");
  });

  test("an invalid value is ignored with one warning and the rule stays off", () => {
    const { input, warnings } = build(repoWith("review:\n  comments_point_to_docs: yes please\n", undefined));
    expect(input).not.toHaveProperty("commentsPointToDocs");
    expect(warnings).toEqual([
      expect.stringContaining('review.comments_point_to_docs must be true or false, got "yes please"; using false'),
    ]);
  });
});

describe("path rules in buildLocalInput", () => {
  const RULES = 'paths:\n  - match: "src/billing/**"\n    severity: critical\n    reason: charges customers\n';
  const repoWith = (base: string | undefined, head: string | undefined) => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "a\n", ...(base !== undefined ? { ".wachiman.yml": base } : {}) }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "b\n", ...(head !== undefined ? { ".wachiman.yml": head } : {}) }, "change");
    return dir;
  };
  const build = (dir: string) => {
    const warnings: string[] = [];
    const built = buildLocalInput({ repoDir: dir, paths: [], log: () => {}, warn: (l) => warnings.push(l) });
    snapshots.push(built.snapshotDir);
    return { input: built.input, warnings };
  };

  test("review.adr_dir at the merge-base reaches the input, and a head that moves it does not", () => {
    const set = "review:\n  adr_dir: docs/decisions\n";
    const { input, warnings } = build(repoWith(set, "review:\n  adr_dir: elsewhere\n"));
    expect(input.adrDirs).toEqual(["docs/decisions"]);
    expect(warnings).toEqual([]);
    expect(build(repoWith(undefined, set)).input.adrDirs).toBeUndefined();
    expect(build(repoWith("review:\n  adr_dir: docs/adr\n", undefined)).input.adrDirs).toBeUndefined();
    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/formats/review-input.v1.schema.json"), "utf8"));
    const { headDir: _, ...onDisk } = input;
    expect(validate(schema, JSON.parse(JSON.stringify(onDisk)))).toEqual([]);
  });

  test("the rules at the merge-base reach the input", () => {
    const { input, warnings } = build(repoWith(RULES, undefined));
    expect(input.pathRules).toEqual([{ match: "src/billing/**", severity: "critical", reason: "charges customers" }]);
    expect(warnings).toEqual([]);
    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/formats/review-input.v1.schema.json"), "utf8"));
    const { headDir: _, ...onDisk } = input;
    expect(validate(schema, JSON.parse(JSON.stringify(onDisk)))).toEqual([]);
  });

  test("the branch's own copy is never applied: it can neither add nor drop a rule", () => {
    // An edit of only the effort changes no rule, so nothing is added to the base's.
    const same = build(repoWith(RULES, `effort: high\n${RULES}`)).input;
    expect(same.pathRules).toEqual([{ match: "src/billing/**", severity: "critical", reason: "charges customers" }]);
    expect(same).not.toHaveProperty("pathPolicyChanged");
    // Rules the branch adds are not applied; the edit is flagged and the settings file is critical.
    const added = build(repoWith(undefined, RULES)).input;
    expect(added.pathRules).toEqual([POLICY_EDIT_RULE]);
    expect(added.pathPolicyChanged).toBe(true);
    // Rules the branch drops stay applied, after the settings file's own rule.
    const dropped = build(repoWith(RULES, "effort: high\n")).input;
    expect(dropped.pathRules).toEqual([{ match: "src/billing/**", severity: "critical", reason: "charges customers" }, POLICY_EDIT_RULE]);
    expect(dropped.pathPolicyChanged).toBe(true);
  });

  test("a branch that edits paths is flagged, however the head copy fails or changes", () => {
    const base = { ".wachiman.yml": RULES };
    // Lowered to medium, unparseable, deleted: each differs from the base's rules.
    for (const head of [RULES.replace("critical", "medium"), "paths: [unclosed\n  - : :\n", undefined]) {
      const dir = emptyRepo();
      commit(dir, { "src/a.ts": "a\n", ...base }, "base");
      git(dir, "switch", "-q", "-c", "feat/x");
      if (head === undefined) git(dir, "rm", "-q", ".wachiman.yml");
      commit(dir, { "src/a.ts": "b\n", ...(head !== undefined ? { ".wachiman.yml": head } : {}) }, "change");
      const { input } = build(dir);
      expect(input.pathPolicyChanged).toBe(true);
      expect(input.pathRules?.[0]).toEqual({ match: "src/billing/**", severity: "critical", reason: "charges customers" });
      expect(input.pathRules?.at(-1)).toEqual(POLICY_EDIT_RULE);
      const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/formats/review-input.v1.schema.json"), "utf8"));
      const { headDir: _, ...onDisk } = input;
      expect(validate(schema, JSON.parse(JSON.stringify(onDisk)))).toEqual([]);
    }
  });

  test("a broken file at the merge-base is ignored with one warning", () => {
    const { input, warnings } = build(repoWith('paths:\n  - match: "a"\n    severity: urgent\n    reason: r\n', undefined));
    expect(input).not.toHaveProperty("pathRules");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('paths[0].severity must be one of critical, high, medium, got "urgent"');
    expect(warnings[0]).toContain("the merge-base");
  });

  test("no file and no paths leave the input without the field", () => {
    expect(build(repoWith(undefined, undefined)).input).not.toHaveProperty("pathRules");
    expect(build(repoWith("effort: high\n", undefined)).input).not.toHaveProperty("pathRules");
  });
});

describe("buildLocalInput", () => {
  test("the change, the scope and the cleanup", () => {
    const r = branchRepo();
    const logs: string[] = [];
    const { input, snapshotDir, refs } = buildLocalInput({
      repoDir: r.dir,
      paths: ["src", "nope"],
      log: (l) => logs.push(l),
      warn: () => {},
    });
    snapshots.push(snapshotDir);
    expect(refs.mergeBase).toBe(r.mergeBase);
    expect(input.format).toBe("wachiman.review-input/1");
    expect(input.change).toEqual({
      kind: "branch",
      describe: `branch \`feat/x\` of ${basename(r.dir)} against main (merge-base ${r.mergeBase.slice(0, 7)})`,
      repository: { name: basename(r.dir) },
      base: { sha: r.mergeBase, ref: "main" },
      head: { sha: r.head, ref: "feat/x" },
      title: "feat/x",
      description: r.subjects.join("\n"),
      author: "t",
    });
    expect(input.change.identifier).toBeUndefined();
    expect(input.scope).toEqual(["src"]);
    expect(logs).toContain("Not paths in this change, ignored: nope");
    expect(input.headDir).toBe(snapshotDir);
    expect(input.instructions.baseSha).toBe(r.mergeBase);
    expect(input.files.map((f) => f.filename)).toEqual(["CLAUDE.md", "img.png", "src/a.ts", "src/b.ts", "src/new.ts"]);
    expect(input).not.toHaveProperty("since");
    expect(input).not.toHaveProperty("conversation");
    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/formats/review-input.v1.schema.json"), "utf8"));
    const { headDir: _, ...onDisk } = input;
    expect(validate(schema, JSON.parse(JSON.stringify(onDisk)))).toEqual([]);
    removeSnapshot(snapshotDir);
    expect(existsSync(snapshotDir)).toBe(false);
  });

  test("refs the caller already resolved give the same input and are not resolved again", () => {
    const r = branchRepo();
    const calls: string[][] = [];
    const counting: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    const refs = resolveRefs(r.dir, undefined);
    const fresh = buildLocalInput({ repoDir: r.dir, paths: [], log: () => {}, warn: () => {} });
    const reused = buildLocalInput({ repoDir: r.dir, paths: [], log: () => {}, warn: () => {}, git: counting, refs });
    snapshots.push(fresh.snapshotDir, reused.snapshotDir);
    expect(reused.refs).toEqual(fresh.refs);
    const { headDir: a, ...freshInput } = fresh.input;
    const { headDir: b, ...reusedInput } = reused.input;
    expect(reusedInput).toEqual(freshInput);
    expect(calls.filter((c) => c[0] === "merge-base" || c[0] === "symbolic-ref")).toEqual([]);
  });

  test("a refused HEAD leaves no snapshot behind", () => {
    // Other test files create snapshots in the shared temp dir at the same time. A private TMPDIR makes the count exact.
    withPrivateTmp(() => {
      const r = branchRepo();
      git(r.dir, "switch", "-q", "--detach", "feat/x");
      expect(() => buildLocalInput({ repoDir: r.dir, paths: [], log: () => {}, warn: () => {} })).toThrow(UsageError);
      expect(readdirSync(tmpdir()).filter((n) => n.startsWith("wachiman-snapshot-"))).toEqual([]);
    });
  });
});

describe("the commit and from modes", () => {
  const sha7 = (v: string) => v.slice(0, 7);
  const sha = (dir: string, rev: string) => git(dir, "rev-parse", rev).trim();
  const EMPTY_TREE = git(process.cwd(), "hash-object", "-t", "tree", "/dev/null").trim();

  test("a commit: its first parent is the start, depth 1, the branch name only when HEAD is on it", () => {
    const r = branchRepo();
    const parent = sha(r.dir, "HEAD~1");
    expect(resolveRefs(r.dir, undefined, undefined, 50, { commit: "HEAD" })).toEqual({
      baseRef: sha7(parent),
      baseSha: parent,
      mergeBase: parent,
      headRef: "feat/x",
      headSha: r.head,
      depth: 1,
      mode: { kind: "commit", rev: r.head, merge: false },
    });
    const older = resolveRefs(r.dir, undefined, undefined, 50, { commit: parent });
    expect(older.headRef).toBe(sha7(parent));
    expect(older.mergeBase).toBe(r.mergeBase);
  });

  test("a root commit starts at the empty tree; a merge commit at its first parent", () => {
    const r = branchRepo();
    const root = resolveRefs(r.dir, undefined, undefined, 50, { commit: r.mergeBase });
    expect(root.mergeBase).toBe(EMPTY_TREE);
    expect(root.depth).toBe(1);
    git(r.dir, "switch", "-q", "main");
    git(r.dir, "merge", "-q", "--no-ff", "-m", "merge", "feat/x");
    const merge = resolveRefs(r.dir, undefined, undefined, 50, { commit: "HEAD" });
    expect(merge.mergeBase).toBe(r.mainTip);
    expect(merge.mode).toEqual({ kind: "commit", rev: sha(r.dir, "HEAD"), merge: true });
  });

  test("--from: the range is <rev>^..HEAD, checked against the depth", () => {
    const r = branchRepo();
    const first = sha(r.dir, "HEAD~1");
    const refs = resolveRefs(r.dir, undefined, undefined, 50, { from: first });
    expect(refs).toMatchObject({
      mergeBase: r.mergeBase,
      headSha: r.head,
      headRef: "feat/x",
      depth: 2,
      mode: { kind: "from", rev: first },
    });
    expect(() => resolveRefs(r.dir, undefined, undefined, 1, { from: first })).toThrow(/is 2 commits, more than the maximum depth of 1/);
    expect(resolveRefs(r.dir, undefined, undefined, 50, { from: r.mergeBase }).mergeBase).toBe(EMPTY_TREE);
    expect(() => resolveRefs(r.dir, undefined, undefined, 50, { from: r.mainTip })).toThrow(UsageError);
  });

  test("the files and instructions of a one-commit review come from the start commit", () => {
    const r = branchRepo();
    const built = buildLocalInput({ repoDir: r.dir, commit: "HEAD", paths: [], log: () => {}, warn: () => {} });
    try {
      expect(built.input.files.map((f) => f.filename)).toEqual(["CLAUDE.md", "img.png", "src/new.ts"]);
      expect(built.input.change.base.sha).toBe(sha(r.dir, "HEAD~1"));
      expect(built.input.change.head).toEqual({ sha: r.head, ref: "feat/x" });
      expect(built.input.change.kind).toBe("branch");
      expect(built.input.change.description).toBe("rename old, change the image and the rules");
      expect(built.input.instructions.baseSha).toBe(sha(r.dir, "HEAD~1"));
      expect(JSON.stringify(built.input.instructions.files)).toContain("RULES-FROM-BASE");
    } finally {
      removeSnapshot(built.snapshotDir);
    }
  });

  test("a root commit has no instructions and every file as added", () => {
    const r = branchRepo();
    const built = buildLocalInput({ repoDir: r.dir, commit: r.mergeBase, paths: [], log: () => {}, warn: () => {} });
    try {
      expect(built.input.files.map((f) => f.filename)).toEqual(["CLAUDE.md", "img.png", "src/a.ts", "src/old.ts"]);
      expect(built.input.instructions.files).toEqual([]);
    } finally {
      removeSnapshot(built.snapshotDir);
    }
  });
});

describe("localMemory", () => {
  const INDEX = "# Memory\n\n| Glob | File |\n| --- | --- |\n| `src/**` | `src.md` |\n";

  test("memory comes from the merge-base: an entry the branch adds or changes has no effect", () => {
    const dir = emptyRepo();
    const base = commit(dir, { ".wachiman/memory/index.md": INDEX, ".wachiman/memory/src.md": "BASE RULES\n", "src/a.ts": "a\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(
      dir,
      {
        ".wachiman/memory/index.md": `${INDEX}\nHEAD ADDITION\n`,
        ".wachiman/memory/src.md": "HEAD RULES\n",
        ".wachiman/memory/extra.md": "NEW\n",
        "src/a.ts": "b\n",
      },
      "change memory and code",
    );
    const source = localMemorySource(dir, base);
    expect(source.list().sort()).toEqual(["index.md", "src.md"]);
    expect(source.read("src.md")).toBe("BASE RULES\n");
    expect(source.read("index.md")).toBe(INDEX);
    const load = localMemory(dir, base, ["src/a.ts"], () => {})!;
    expect(load.revision).toBe(base);
    expect(load.files).toEqual([
      { path: ".wachiman/memory/index.md", lines: 5 },
      { path: ".wachiman/memory/src.md", lines: 1 },
    ]);
  });

  test("a repository with no memory folder, or a commit that is not in the clone, has no memory", () => {
    const r = branchRepo();
    expect(localMemory(r.dir, r.mergeBase, ["src/a.ts"], () => {})).toBeUndefined();
    expect(localMemory(r.dir, "f".repeat(40), ["src/a.ts"], () => {})).toBeUndefined();
  });

  test("a memory file over the read limit loads its start and warns", () => {
    const dir = emptyRepo();
    const base = commit(dir, { ".wachiman/memory/index.md": "line\n".repeat(20_000) }, "base");
    const warned: string[] = [];
    const load = localMemory(dir, base, [], (l) => warned.push(l))!;
    expect(load.files[0].lines).toBeLessThan(20_000);
    expect(warned.join("\n")).toContain("index.md is longer than 64 KB");
  });

  test("memory settings come from .wachiman.yml at the merge-base", () => {
    const dir = emptyRepo();
    const base = commit(
      dir,
      { ".wachiman/memory/index.md": "one\ntwo\nthree\n", ".wachiman.yml": "memory:\n  max_loaded_lines: 2\n" },
      "base",
    );
    const load = localMemory(dir, base, [], () => {})!;
    expect(load.files).toEqual([{ path: ".wachiman/memory/index.md", lines: 2, truncated: true }]);
    expect(load.overBudget).toBe(true);
  });
});

describe("localMemory with personal memory", () => {
  const INDEX = "# Memory\n\n";
  const entryText = (id: string, rule: string) =>
    `### ${id} ${rule}\n\n- kind: convention\n- scope: src/**\n- rule: ${rule}\n- why: because\n- evidence:\n  - 2026-11-18 instruction, branch x\n- added: 2026-11-18\n`;
  const withOrigin = (url: string) => {
    const dir = emptyRepo();
    const base = commit(dir, { "src/a.ts": "a\n" }, "base");
    git(dir, "remote", "add", "origin", url);
    return { dir, base };
  };
  /** Writes an entry into the personal folder of `dir` under `home`, with a correct id. */
  const idOf = (rule: string) => entryId({ kind: "convention", scope: "src/**", rule, why: "because" });
  const writePersonal = (home: string, dir: string, ...rules: string[]) => {
    const folder = personalMemoryDir(home, dir)!;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.md"), INDEX + rules.map((r) => entryText(idOf(r), r)).join("\n"));
    return rules.map(idOf);
  };
  const home = () => mkdtempSync(join(tmpdir(), "wachiman-lg-home-"));

  test("AC16: a laptop review of the repository loads its personal memory; a review of another repository does not", () => {
    const h = home();
    const mine = withOrigin("https://github.com/acme/widgets.git");
    const other = withOrigin("https://github.com/acme/gadgets.git");
    const [id] = writePersonal(h, mine.dir, "Prefer named exports.");
    const load = localMemory(mine.dir, mine.base, ["src/a.ts"], () => {}, spawnGit, personalSourceFor(h, mine.dir))!;
    expect(load.personalEntries).toEqual([id]);
    expect(load.entries.map((e) => e.rule)).toEqual(["Prefer named exports."]);
    expect(localMemory(other.dir, other.base, ["src/a.ts"], () => {}, spawnGit, personalSourceFor(h, other.dir))).toBeUndefined();
    rmSync(h, { recursive: true, force: true });
  });

  test("a worktree of the same clone shares it, and a clone with no origin has none", () => {
    const h = home();
    const mine = withOrigin("git@github.com:acme/widgets.git");
    writePersonal(h, mine.dir, "Prefer named exports.");
    const wt = join(mkdtempSync(join(tmpdir(), "wachiman-lg-wt-")), "wt");
    git(mine.dir, "worktree", "add", "-q", "-b", "other", wt);
    expect(personalSourceFor(h, wt)).toBeDefined();
    const bare = emptyRepo();
    commit(bare, { "a.txt": "x\n" }, "base");
    expect(personalSourceFor(h, bare)).toBeUndefined();
    rmSync(h, { recursive: true, force: true });
  });

  test("committed memory is loaded first and wins a duplicate id", () => {
    const h = home();
    const dir = emptyRepo();
    const base = commit(dir, { "src/a.ts": "a\n", ".wachiman/memory/index.md": INDEX + entryText(idOf("Same."), "Same.") }, "base");
    git(dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    writePersonal(h, dir, "Same.", "Only mine.");
    const load = localMemory(dir, base, ["src/a.ts"], () => {}, spawnGit, personalSourceFor(h, dir))!;
    expect(load.entries.map((e) => [e.rule, e.personal === true])).toEqual([
      ["Same.", false],
      ["Only mine.", true],
    ]);
    rmSync(h, { recursive: true, force: true });
  });
});

describe("the own prompt in buildLocalInput (AC10)", () => {
  const SETTING = "prompt:\n  file: docs/review-task.md\n  runs: beside\n";
  const repoWith = (base: Record<string, string>, head: Record<string, string> = {}) => {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": "a\n", ...base }, "base");
    const mergeBase = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "b\n", ...head }, "change");
    return { dir, mergeBase };
  };
  const build = (dir: string, prompt?: string, runs: "beside" | "instead" = "beside") => {
    const built = buildLocalInput({
      repoDir: dir,
      paths: [],
      log: () => {},
      warn: () => {},
      ...(prompt ? { prompt: { file: prompt, runs } } : {}),
    });
    snapshots.push(built.snapshotDir);
    return built.input;
  };

  test("off: no setting and no flag leaves the input as it was", () => {
    expect(build(repoWith({}).dir)).not.toHaveProperty("ownPrompt");
  });

  test("the flag's role reaches the input", () => {
    const { dir } = repoWith({ "task.md": "A task.\n" });
    expect(build(dir, "task.md", "instead").ownPrompt).toMatchObject({
      file: "task.md",
      runs: "instead",
      readFrom: { kind: "working-tree" },
    });
  });

  test("the setting is read at the merge base, and the branch's copy of the file is never used", () => {
    const { dir, mergeBase } = repoWith(
      { ".wachiman.yml": SETTING, "docs/review-task.md": "The base task.\n" },
      { "docs/review-task.md": "The branch rewrote the task.\n" },
    );
    expect(build(dir).ownPrompt).toEqual({
      file: "docs/review-task.md",
      runs: "beside",
      text: "The base task.\n",
      readFrom: { kind: "commit", sha: mergeBase },
    });
  });

  test("a branch that adds the setting does not turn the prompt on", () => {
    const { dir } = repoWith({}, { ".wachiman.yml": SETTING, "docs/review-task.md": "x\n" });
    expect(build(dir)).not.toHaveProperty("ownPrompt");
  });

  test("the flag reads the working tree as it is, and wins over the setting", () => {
    const { dir } = repoWith({ ".wachiman.yml": SETTING, "docs/review-task.md": "The base task.\n" });
    writeFileSync(join(dir, "other.md"), "An uncommitted task.\n");
    expect(build(dir, "other.md").ownPrompt).toEqual({
      file: "other.md",
      runs: "beside",
      text: "An uncommitted task.\n",
      readFrom: { kind: "working-tree" },
    });
  });

  test("the flag's file is read even where the setting's file is missing", () => {
    const { dir } = repoWith({ ".wachiman.yml": SETTING });
    writeFileSync(join(dir, "other.md"), "A task.\n");
    expect(build(dir, "other.md").ownPrompt?.text).toBe("A task.\n");
  });

  test.each([
    ["missing at the merge base", {}, "was not found at commit"],
    ["empty", { "docs/review-task.md": "\n" }, "is empty"],
    ["over 64 KB", { "docs/review-task.md": "a".repeat(64 * 1024 + 1) }, "over 64 KB"],
  ])("a setting whose file is %s stops the run with a usage error", (_name, files, message) => {
    const { dir } = repoWith({ ".wachiman.yml": SETTING, ...files });
    expect(() => build(dir)).toThrow(UsageError);
    expect(() => build(dir)).toThrow(message);
  });

  test("a flag whose file is missing stops the run with a usage error", () => {
    const { dir } = repoWith({});
    expect(() => build(dir, "nope.md")).toThrow("nope.md was not found in the working tree");
  });
});

describe("eval seams in buildLocalInput and localMemory", () => {
  test("instructionsOverride replaces the base-commit instructions and keeps baseSha", () => {
    const r = branchRepo();
    const none = buildLocalInput({ repoDir: r.dir, paths: [], log: () => {}, warn: () => {}, instructionsOverride: "none" });
    snapshots.push(none.snapshotDir);
    expect(none.input.instructions).toEqual({ baseSha: r.mergeBase, files: [] });

    const custom = buildLocalInput({
      repoDir: r.dir,
      paths: [],
      log: () => {},
      warn: () => {},
      instructionsOverride: { files: [{ path: "CLAUDE.md", content: "EVAL RULE\n", truncated: false }] },
    });
    snapshots.push(custom.snapshotDir);
    expect(custom.input.instructions).toEqual({
      baseSha: r.mergeBase,
      files: [{ path: "CLAUDE.md", content: "EVAL RULE\n", truncated: false }],
    });
  });

  test("settingsOverride applies the given RepoSettings as the base policy instead of the merge-base file", () => {
    const dir = emptyRepo();
    commit(
      dir,
      { ".wachiman.yml": 'paths:\n  - match: "src/**"\n    severity: medium\n    reason: BASE_RULE\n', "src/a.ts": "a\n" },
      "base",
    );
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "b\n" }, "change");
    const settings = parseRepoSettings('paths:\n  - match: "src/**"\n    severity: high\n    reason: OVERRIDE_RULE\n');
    const overridden = buildLocalInput({ repoDir: dir, paths: [], log: () => {}, warn: () => {}, settingsOverride: settings });
    snapshots.push(overridden.snapshotDir);
    expect(overridden.input.pathRules).toEqual(settings.paths);
    const original = buildLocalInput({ repoDir: dir, paths: [], log: () => {}, warn: () => {} });
    snapshots.push(original.snapshotDir);
    expect(original.input.pathRules?.[0]?.reason).toBe("BASE_RULE");
  });

  test("localMemory loads an explicit repoSource instead of the repository's base commit", () => {
    const r = branchRepo();
    const source = {
      list: () => ["index.md"],
      read: (name: string) =>
        name === "index.md"
          ? "# Memory\n\n### 4c1e9a2 Custom rule\n\n- kind: convention\n- scope: src/**\n- rule: Custom rule.\n- why: because\n- evidence:\n  - 2026-11-18 operator instruction, branch x\n- added: 2026-11-18\n"
          : null,
      settings: () => undefined,
    };
    const load = localMemory(r.dir, r.mergeBase, ["src/a.ts"], () => {}, undefined, undefined, source);
    expect(load?.entries.map((entry) => entry.rule)).toEqual(["Custom rule."]);
    expect(load?.files[0]?.path).toBe(".wachiman/memory/index.md");
  });
});
