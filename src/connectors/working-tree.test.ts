import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  symlinkSync,
  mkdirSync,
  statSync,
  chmodSync,
  unlinkSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { emptyRepo, commit, git, removeTempRepos } from "../../test/support/temp-repo";
import { commentableLines, annotateDiff } from "../engine";
import { addedLinesOf } from "../evidence";
import { POLICY_EDIT_RULE } from "../repo-settings";
import { readSnapshotFile, snapshotWorkingTree, workingTreeInput } from "./working-tree";
afterAll(removeTempRepos);
function fixture() {
  const dir = emptyRepo();
  writeFileSync(join(dir, "a.ts"), "base\n");
  commit(dir, {}, "base");
  writeFileSync(join(dir, "a.ts"), "staged\n");
  git(dir, "add", "a.ts");
  writeFileSync(join(dir, "a.ts"), "unstaged\n");
  writeFileSync(join(dir, "untracked.ts"), "secret\n");
  return dir;
}
function capture(dir: string, mode: "staged" | "all", extra = {}) {
  return workingTreeInput({
    repoDir: dir,
    mode,
    paths: [],
    log: () => {},
    warn: () => {},
    ...extra,
  });
}
test("staged and all freeze tracked bytes without changing the real index or objects", () => {
  const dir = fixture();
  const index = readFileSync(join(dir, ".git/index"));
  const objectBytes = () =>
    JSON.stringify(
      readdirSync(join(dir, ".git/objects"), { recursive: true }).map((name) => {
        const path = join(dir, ".git/objects", String(name));
        return [name, statSync(path).isFile() ? readFileSync(path).toString("hex") : null];
      }),
    );
  const objects = objectBytes();
  for (const mode of ["staged", "all"] as const) {
    const built = capture(dir, mode);
    try {
      expect(readFileSync(join(built.input.headDir, "a.ts"), "utf8")).toBe(mode === "staged" ? "staged\n" : "unstaged\n");
      expect(existsSync(join(built.input.headDir, "untracked.ts"))).toBe(false);
      expect(built.input.change.kind).toBe("working-tree");
      expect(built.input.files.map((f) => f.filename)).toEqual(["a.ts"]);
      expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("unstaged\n");
      expect(readFileSync(join(dir, "untracked.ts"), "utf8")).toBe("secret\n");
      writeFileSync(join(dir, "a.ts"), "later\n");
      expect(readFileSync(join(built.input.headDir, "a.ts"), "utf8")).not.toBe("later\n");
    } finally {
      built.release();
    }
    writeFileSync(join(dir, "a.ts"), "unstaged\n");
  }
  expect(readFileSync(join(dir, ".git/index")).equals(index)).toBe(true);
  expect(objectBytes()).toBe(objects);
});
test("rejects an index or tracked-content race", () => {
  const dir = fixture();
  expect(() =>
    capture(dir, "all", {
      afterCapture: () => writeFileSync(join(dir, "a.ts"), "raced\n"),
    }),
  ).toThrow(/changed.*retry/i);
  expect(() => capture(dir, "staged", { afterCapture: () => git(dir, "add", "a.ts") })).toThrow(/changed.*retry/i);
});
for (const mode of ["staged", "all"] as const) {
  test(`${mode} builds its temporary tree from captured index bytes during a replace-and-restore race`, () => {
    const dir = fixture();
    const index = join(dir, ".git/index");
    const before = readFileSync(index);
    // Prepare a valid replacement that adds a path outside the original tracked set.
    git(dir, "add", "a.ts", "untracked.ts");
    const replacement = readFileSync(index);
    writeFileSync(index, before);
    const expectedTree = mode === "staged" ? git(dir, "write-tree").trim() : gitWorkingTree(dir);
    let replaced = false;
    let restored = false;
    let tree = "";
    try {
      // The final identity check must still reject the source mutation. Independently,
      // the temporary Git commands must never consume the replacement index bytes.
      expect(() =>
        capture(dir, mode, {
          spawn: ((...args: Parameters<typeof spawnSync>) => {
            const command = args[1] as string[];
            if (replaced && !restored && command.includes("ls-files")) {
              writeFileSync(index, before);
              restored = true;
            }
            const result = spawnSync(...args);
            if (!replaced && command.includes("init")) {
              writeFileSync(index, replacement);
              replaced = true;
            }
            if (command.includes("write-tree")) tree = result.stdout!.toString().trim();
            return result;
          }) as typeof spawnSync,
        }),
      ).toThrow(/changed.*retry/i);
      expect(replaced && restored).toBe(true);
      expect(tree).toBe(expectedTree);
      expect(readFileSync(index)).toEqual(before);
    } finally {
      writeFileSync(index, before);
    }
  });
}
test("rejects unborn and split indexes explicitly", () => {
  expect(() => capture(emptyRepo(), "all")).toThrow(/HEAD/);
  const dir = fixture();
  git(dir, "update-index", "--split-index");
  expect(() => capture(dir, "staged")).toThrow(/split.index/i);
});
test("symlinks become link text and parent links are never traversed", () => {
  const dir = fixture();
  symlinkSync("/etc/passwd", join(dir, "link"));
  git(dir, "add", "link");
  const b = capture(dir, "all");
  try {
    expect(readFileSync(join(b.input.headDir, "link"), "utf8")).toBe("/etc/passwd");
  } finally {
    b.release();
  }
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested/file"), "x");
  git(dir, "add", "nested/file");
  git(dir, "commit", "-qm", "nested");
  git(dir, "rm", "-rf", "nested");
  symlinkSync("/etc", join(dir, "nested")); // a tracked parent replaced by a link
  git(dir, "reset", "HEAD", "nested/file");
  expect(() => capture(dir, "all")).toThrow(/symlink|directory/i);
});
test("configured filters, hooks, fsmonitor and external diff are never executed", () => {
  const dir = fixture();
  const marker = join(dir, "EXECUTED");
  const command = `touch '${marker}'`;
  writeFileSync(join(dir, ".gitattributes"), "* filter=evil diff=evil\n");
  git(dir, "add", ".gitattributes");
  git(dir, "config", "filter.evil.clean", command);
  git(dir, "config", "filter.evil.smudge", command);
  git(dir, "config", "diff.evil.command", command);
  git(dir, "config", "core.fsmonitor", command);
  git(dir, "config", "core.hooksPath", dir);
  writeFileSync(join(dir, "post-index-change"), "#!/bin/sh\n" + command);
  chmodSync(join(dir, "post-index-change"), 0o755);
  for (const mode of ["staged", "all"] as const) {
    const b = capture(dir, mode);
    b.release();
    expect(existsSync(marker)).toBe(false);
  }
});
test("index conflicts are refused without changing the conflict index", () => {
  const dir = fixture();
  git(dir, "reset", "--hard", "HEAD");
  git(dir, "checkout", "-b", "other");
  writeFileSync(join(dir, "a.ts"), "other\n");
  commit(dir, {}, "other");
  git(dir, "checkout", "main");
  writeFileSync(join(dir, "a.ts"), "main\n");
  commit(dir, {}, "main");
  try {
    git(dir, "merge", "other");
  } catch {}
  const before = readFileSync(join(dir, ".git/index"));
  expect(() => capture(dir, "all")).toThrow(/unmerged/);
  expect(readFileSync(join(dir, ".git/index")).equals(before)).toBe(true);
});
test("tracked deletions, binary bytes and staged additions are captured; ignored and untracked stay out", () => {
  const dir = fixture();
  writeFileSync(join(dir, "binary"), Buffer.from([0, 255, 10]));
  git(dir, "add", "binary");
  writeFileSync(join(dir, ".gitignore"), "ignored\n");
  writeFileSync(join(dir, "ignored"), "private");
  git(dir, "rm", "-f", "a.ts");
  const b = capture(dir, "all");
  try {
    expect(existsSync(join(b.input.headDir, "a.ts"))).toBe(false);
    expect(readFileSync(join(b.input.headDir, "binary"))).toEqual(Buffer.from([0, 255, 10]));
    expect(b.input.files.map((f) => f.filename)).toEqual(["a.ts", "binary"]);
  } finally {
    b.release();
  }
});

test("history matches working-tree findings and never asks ancestry about ephemeral trees, even in a later committed run", async () => {
  const { saveRun } = await import("../history");
  const { readRuns, repositoryKey } = await import("../history/store");
  const { spawnGit } = await import("../evidence");
  const dir = fixture();
  const root = join(dir, ".history");
  let tick = 0;
  const ancestry: string[][] = [];
  const runner: typeof spawnGit = (args, opts) => {
    if (args[0] === "merge-base") {
      ancestry.push(args);
      throw new Error("Tree ancestry must not run");
    }
    return spawnGit(args, opts);
  };
  const template = JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/formats/review-result.v2.example.json"), "utf8"));
  function save(findings: boolean, committed = false) {
    const b = capture(dir, "all");
    try {
      const result = {
        ...template,
        change: committed
          ? { ...b.input.change, kind: "branch", head: { sha: b.input.change.base.sha }, workingTree: undefined }
          : b.input.change,
        findings: findings ? [{ ...template.findings[0], path: "a.ts", line: 1, title: "same finding" }] : [],
        coverage: { ...template.coverage, expected: ["a.ts"], reviewed: ["a.ts"] },
      };
      return saveRun({
        root,
        repoDir: dir,
        input: b.input,
        result,
        engineVersion: "test",
        days: 30,
        warn: () => {},
        git: runner,
        now: () => new Date(Date.UTC(2026, 10, 10, 0, 0, tick++)),
      });
    } finally {
      b.release();
    }
  }
  expect(save(true).byIndex.get(0)?.status).toBe("new");
  expect(save(true).byIndex.get(0)?.status).toBe("open");
  expect(save(false, true).unknown).toBe(1);
  expect(ancestry).toEqual([]);
  const runs = readRuns(root, repositoryKey(dir).key, () => {});
  expect(runs[0].result.change.kind).toBe("working-tree");
  expect(runs[0].result.change.workingTree?.mode).toBe("all");
});

/** Runs `fn` with a linked worktree of `dir` holding an edit to a.ts, and removes the worktree after. */
function withLinkedWorktree(dir: string, fn: (linked: string) => void) {
  const linked = dir + "-linked";
  git(dir, "worktree", "add", "-b", "linked", linked);
  try {
    writeFileSync(join(linked, "a.ts"), "linked edit\n");
    fn(linked);
  } finally {
    git(dir, "worktree", "remove", "--force", linked);
  }
}
test("linked worktrees use their own index, and paths scope only the selected local changes", () => {
  const dir = fixture();
  git(dir, "reset", "--hard", "HEAD");
  withLinkedWorktree(dir, (linked) => {
    const b = workingTreeInput({ repoDir: linked, mode: "all", paths: ["a.ts"], log: () => {}, warn: () => {} });
    try {
      expect(b.input.scope).toEqual(["a.ts"]);
      expect(readFileSync(join(b.input.headDir, "a.ts"), "utf8")).toBe("linked edit\n");
      expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("base\n");
      expect(b.input.change.repository.name).toBe(basename(dir));
      expect(b.input.change.describe).toBe(`the working tree of ${basename(dir)}`);
    } finally {
      b.release();
    }
  });
});
test("linked worktree uses origin remote name in repository.name and describe", () => {
  const dir = fixture();
  git(dir, "reset", "--hard", "HEAD");
  git(dir, "remote", "add", "origin", "https://github.com/acme/outlayr.git");
  withLinkedWorktree(dir, (linked) => {
    const b = workingTreeInput({ repoDir: linked, mode: "all", paths: [], log: () => {}, warn: () => {} });
    try {
      expect(b.input.change.repository.name).toBe("outlayr");
      expect(b.input.change.describe).toBe("the working tree of outlayr");
    } finally {
      b.release();
    }
  });
});
test("gitlinks and sparse/skip-worktree entries are refused without executing submodules", () => {
  const dir = fixture();
  git(dir, "update-index", "--skip-worktree", "a.ts");
  expect(() => capture(dir, "all")).toThrow(/sparse|skip-worktree/);
  git(dir, "update-index", "--no-skip-worktree", "a.ts");
  const head = git(dir, "rev-parse", "HEAD").trim();
  git(dir, "update-index", "--add", "--cacheinfo", "160000", head, "module");
  expect(() => capture(dir, "all")).toThrow(/gitlink/);
});

test("all freezes every tracked identity before reading content, so a later file cannot slip into the snapshot", () => {
  const dir = fixture();
  writeFileSync(join(dir, "z.ts"), "initial\n");
  git(dir, "add", "z.ts");
  expect(() => capture(dir, "all", { afterManifest: () => writeFileSync(join(dir, "z.ts"), "changed before content read\n") })).toThrow(
    /changed.*retry/i,
  );
});

// Compare against Git's own add semantics, with all oracle writes isolated too.
function gitWorkingTree(dir: string) {
  const scratch = emptyRepo();
  const index = join(scratch, ".git/index");
  const run = (input: string | undefined, ownIndex: boolean, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd: dir,
      input,
      env: {
        ...process.env,
        ...(ownIndex && {
          GIT_INDEX_FILE: index,
          GIT_OBJECT_DIRECTORY: join(scratch, ".git/objects"),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(dir, ".git/objects"),
        }),
      },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    return ownIndex ? r.stdout.trim() : r.stdout;
  };
  // Rebuild the scratch index from the entries alone instead of copying the index file. A copy keeps
  // the recorded stat data and gets a fresh mtime, so Git's racy-timestamp check no longer fires and
  // `add -u` trusts "same size and same whole-second mtime" to skip re-hashing an edited file.
  run(run(undefined, false, "ls-files", "--stage", "-z"), true, "update-index", "-z", "--index-info");
  run(undefined, true, "add", "-u");
  return run(undefined, true, "write-tree");
}

function capturedTree(dir: string) {
  const b = capture(dir, "all");
  try {
    return b.input.change.head.sha;
  } finally {
    b.release();
  }
}

for (const fileMode of [false, true]) {
  for (const symlinks of [false, true]) {
    test(`all matches Git with core.fileMode=${fileMode}, core.symlinks=${symlinks}`, () => {
      const dir = emptyRepo();
      git(dir, "config", "core.fileMode", "true");
      git(dir, "config", "core.symlinks", "true");
      writeFileSync(join(dir, "executable"), "base\n", { mode: 0o755 });
      writeFileSync(join(dir, "regular"), "base\n");
      symlinkSync("old-target", join(dir, "link"));
      commit(dir, {}, "base modes");
      git(dir, "config", "core.fileMode", String(fileMode));
      git(dir, "config", "core.symlinks", String(symlinks));
      chmodSync(join(dir, "executable"), 0o644);
      chmodSync(join(dir, "regular"), 0o755);
      unlinkSync(join(dir, "link"));
      writeFileSync(join(dir, "link"), "old-target");
      const objects = () => readdirSync(join(dir, ".git/objects"), { recursive: true }).sort();
      const beforeObjects = objects();
      const beforeIndex = readFileSync(join(dir, ".git/index"));
      const check = () => {
        const expected = gitWorkingTree(dir);
        expect(capturedTree(dir)).toBe(expected);
        if (!symlinks) {
          const b = capture(dir, "all");
          try {
            expect(b.input.change.head.sha).toBe(expected);
            expect(readFileSync(join(b.input.headDir, "link"), "utf8")).toBe(readFileSync(join(dir, "link"), "utf8"));
          } finally {
            b.release();
          }
        }
        expect(readFileSync(join(dir, ".git/index"))).toEqual(beforeIndex);
        expect(objects()).toEqual(beforeObjects);
        expect(statSync(join(dir, "executable")).mode & 0o777).toBe(0o644);
        expect(statSync(join(dir, "regular")).mode & 0o777).toBe(0o755);
      };
      check(); // Mode/type-only differences, including an unchanged emulated link.
      writeFileSync(join(dir, "executable"), "edited\n");
      writeFileSync(join(dir, "regular"), "edited\n");
      writeFileSync(join(dir, "link"), "new-target");
      check(); // Ignored metadata must not hide content edits.
    });
    test(`all keeps real symlink replacements with core.fileMode=${fileMode}, core.symlinks=${symlinks}`, () => {
      const dir = emptyRepo();
      commit(dir, { regular: "base\n" }, "regular file");
      git(dir, "config", "core.fileMode", String(fileMode));
      git(dir, "config", "core.symlinks", String(symlinks));
      unlinkSync(join(dir, "regular"));
      symlinkSync("missing-target", join(dir, "regular"));
      const expected = gitWorkingTree(dir);
      expect(capturedTree(dir)).toBe(expected);
    });
  }
}

test("all sees a same-size edit that keeps the indexed mtime, which Git's stat shortcut would skip", () => {
  const dir = emptyRepo();
  // Git then compares only size and whole-second mtime, so equal values below mean "unchanged" to it.
  git(dir, "config", "core.checkStat", "minimal");
  git(dir, "config", "core.trustCtime", "false");
  const file = join(dir, "same-size");
  const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 3600_000); // Old enough that no racy-timestamp rule applies.
  writeFileSync(file, "old-value\n");
  utimesSync(file, past, past);
  commit(dir, {}, "same size");
  writeFileSync(file, "new-value\n"); // Same inode, same size, same mtime: the index entry still matches.
  utimesSync(file, past, past);
  const expected = gitWorkingTree(dir);
  expect(expected).not.toBe(git(dir, "rev-parse", "HEAD^{tree}").trim());
  expect(capturedTree(dir)).toBe(expected);
});

test("all uses the owner executable bit, like Git, when file modes are trusted", () => {
  const dir = emptyRepo();
  git(dir, "config", "core.fileMode", "true");
  commit(dir, { regular: "base\n" }, "regular file");
  chmodSync(join(dir, "regular"), 0o655); // Group/other execute bits alone do not make a Git executable.
  const b = capture(dir, "all");
  try {
    expect(b.input.change.head.sha).toBe(gitWorkingTree(dir));
    expect(b.input.files).toEqual([]);
  } finally {
    b.release();
  }
});

for (const mode of ["staged", "all"] as const) {
  for (const toLink of [true, false]) {
    test(`${mode} captures complete ${toLink ? "file-to-link" : "link-to-file"} evidence`, () => {
      const dir = emptyRepo();
      const path = join(dir, "a.ts");
      const regular = "first\nsecond\n";
      const link = "missing-target";
      if (toLink) writeFileSync(path, regular);
      else symlinkSync(link, path);
      commit(dir, {}, "base type");
      unlinkSync(path);
      if (toLink) symlinkSync(link, path);
      else writeFileSync(path, regular);
      if (mode === "staged") git(dir, "add", "a.ts");
      const b = capture(dir, mode);
      try {
        expect(b.input.files).toHaveLength(1);
        const file = b.input.files[0];
        expect(file.filename).toBe("a.ts");
        expect(file.additions).toBe(toLink ? 1 : 2);
        expect(file.deletions).toBe(toLink ? 2 : 1);
        expect(addedLinesOf(file.patch)).toEqual(toLink ? [link] : ["first", "second"]);
        expect(file.patch).toContain(toLink ? "-first\n-second" : "-missing-target");
        expect([...commentableLines(file.patch!)]).toEqual(toLink ? [1] : [1, 2]);
        expect(annotateDiff([file])).toContain(toLink ? "    1 +missing-target" : "    2 +second");
        expect(readFileSync(join(b.input.headDir, "a.ts"), "utf8")).toBe(toLink ? link : regular);
        expect(git(b.input.headDir, "grep", "-n", "--", toLink ? link : "second")).toBe(
          `a.ts:${toLink ? 1 : 2}:${toLink ? link : "second"}\n`,
        );
      } finally {
        b.release();
      }
    });
  }
}

test("encoded working files preserve raw staged, all and portable/base evidence bytes", () => {
  const dir = emptyRepo();
  writeFileSync(join(dir, ".gitattributes"), "*.ts working-tree-encoding=UTF-16 ident\n");
  const encoded = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
  const base = "baseEvidence\n$Id$\n";
  writeFileSync(join(dir, "a.ts"), encoded(base));
  commit(dir, {}, "encoded base");
  const head = "headEvidence\n$Id$\n";
  writeFileSync(join(dir, "a.ts"), encoded(head));
  git(dir, "add", "a.ts");
  expect(git(dir, "show", ":a.ts")).toBe(head);
  for (const mode of ["staged", "all"] as const) {
    const b = capture(dir, mode);
    try {
      const expected = mode === "staged" ? Buffer.from(head) : encoded(head);
      expect(readFileSync(join(b.input.headDir, "a.ts"))).toEqual(expected);
      expect(spawnSync("git", ["show", ":a.ts"], { cwd: b.input.headDir }).stdout).toEqual(expected);
      if (mode === "staged") expect(git(b.input.headDir, "grep", "-n", "-F", "headEvidence")).toBe("a.ts:1:headEvidence\n");
    } finally {
      b.release();
    }
  }
  for (const [tree, expected] of [
    ["HEAD^{tree}", base],
    [git(dir, "write-tree").trim(), head],
  ]) {
    const b = snapshotWorkingTree(dir, tree);
    try {
      expect(readFileSync(join(b.dir, "a.ts"), "utf8")).toBe(expected);
      expect(git(b.dir, "show", ":a.ts")).toBe(expected);
      expect(git(b.dir, "grep", "-n", "-F", expected.split("\n")[0])).toBe(`a.ts:1:${expected.split("\n")[0]}\n`);
    } finally {
      rmSync(b.dir, { recursive: true, force: true });
    }
  }
});

test("all captures a tracked file replaced by a directory as deletion without descending", () => {
  const dir = emptyRepo();
  commit(dir, { "a.ts": "base\n" }, "tracked file");
  unlinkSync(join(dir, "a.ts"));
  mkdirSync(join(dir, "a.ts"));
  writeFileSync(join(dir, "a.ts/untracked.ts"), "private child\n");
  symlinkSync("/etc/passwd", join(dir, "a.ts/outside"));
  const index = readFileSync(join(dir, ".git/index"));
  const expected = gitWorkingTree(dir);
  const b = capture(dir, "all");
  try {
    expect(b.input.change.head.sha).toBe(expected);
    expect(b.input.files).toHaveLength(1);
    expect(b.input.files[0]).toMatchObject({ filename: "a.ts", additions: 0, deletions: 1 });
    expect(b.input.files[0].patch).toContain("-base");
    expect(existsSync(join(b.input.headDir, "a.ts"))).toBe(false);
    expect(readFileSync(join(dir, ".git/index"))).toEqual(index);
    expect(readFileSync(join(dir, "a.ts/untracked.ts"), "utf8")).toBe("private child\n");
  } finally {
    b.release();
  }
});

test("working-tree input carries the path rules committed at HEAD, not the working copy's", () => {
  const dir = emptyRepo();
  const rules = (severity: string) => `paths:\n  - match: "a.ts"\n    severity: ${severity}\n    reason: why\n`;
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": rules("high") }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), rules("medium"));
  writeFileSync(join(dir, "a.ts"), "edited\n");
  const warnings: string[] = [];
  const b = capture(dir, "all", { warn: (l: string) => warnings.push(l) });
  try {
    // The working copy lowered the rule; the rule applied is still HEAD's (the edit is flagged apart).
    expect(b.input.pathRules?.[0]).toEqual({ match: "a.ts", severity: "high", reason: "why" });
    expect(warnings).toEqual([]);
  } finally {
    b.release();
  }
});

test("working-tree input carries the rewritten-assertion rule committed at HEAD, not the working copy's", () => {
  const on = "review:\n  rewritten_assertions: true\n";
  const dir = emptyRepo();
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": on }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), "review:\n  rewritten_assertions: false\n");
  writeFileSync(join(dir, "a.ts"), "edited\n");
  const b = capture(dir, "all");
  try {
    expect(b.input.rewrittenAssertions).toBe(true);
  } finally {
    b.release();
  }
  const other = emptyRepo();
  commit(other, { "a.ts": "base\n" }, "base");
  writeFileSync(join(other, ".wachiman.yml"), on);
  writeFileSync(join(other, "a.ts"), "edited\n");
  const c = capture(other, "all");
  try {
    expect(c.input).not.toHaveProperty("rewrittenAssertions");
  } finally {
    c.release();
  }
});

test("working-tree input carries sibling_conventions committed at HEAD, not the working copy's", () => {
  const on = "review:\n  sibling_conventions: true\n";
  const dir = emptyRepo();
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": on }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), "review:\n  sibling_conventions: false\n");
  writeFileSync(join(dir, "a.ts"), "edited\n");
  const b = capture(dir, "all");
  try {
    expect(b.input.siblingConventions).toBe(true);
  } finally {
    b.release();
  }
  const other = emptyRepo();
  commit(other, { "a.ts": "base\n" }, "base");
  writeFileSync(join(other, ".wachiman.yml"), on);
  writeFileSync(join(other, "a.ts"), "edited\n");
  const c = capture(other, "all");
  try {
    expect(c.input).not.toHaveProperty("siblingConventions");
  } finally {
    c.release();
  }
});

test("working-tree input carries the comment rule committed at HEAD, not the working copy's", () => {
  const on = "review:\n  comments_point_to_docs: true\n";
  const dir = emptyRepo();
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": on }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), "review:\n  comments_point_to_docs: false\n");
  writeFileSync(join(dir, "a.ts"), "edited\n");
  const b = capture(dir, "all");
  try {
    expect(b.input.commentsPointToDocs).toBe(true);
  } finally {
    b.release();
  }
  const other = emptyRepo();
  commit(other, { "a.ts": "base\n" }, "base");
  writeFileSync(join(other, ".wachiman.yml"), on);
  writeFileSync(join(other, "a.ts"), "edited\n");
  const c = capture(other, "all");
  try {
    expect(c.input).not.toHaveProperty("commentsPointToDocs");
  } finally {
    c.release();
  }
});

test("working-tree input has no pathRules field when HEAD's file has no paths", () => {
  const b = capture(fixture(), "all");
  try {
    expect(b.input).not.toHaveProperty("pathRules");
  } finally {
    b.release();
  }
});

test("working-tree input flags an edit of the path rules and keeps HEAD's rules applied", () => {
  const dir = emptyRepo();
  const rules = (severity: string) => `paths:\n  - match: "a.ts"\n    severity: ${severity}\n    reason: why\n`;
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": rules("high") }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), rules("medium"));
  const b = capture(dir, "all");
  try {
    expect(b.input.pathPolicyChanged).toBe(true);
    expect(b.input.pathRules).toEqual([{ match: "a.ts", severity: "high", reason: "why" }, POLICY_EDIT_RULE]);
  } finally {
    b.release();
  }
});

test("working-tree input does not flag an edit of only the effort", () => {
  const dir = emptyRepo();
  const rules = 'paths:\n  - match: "a.ts"\n    severity: high\n    reason: why\n';
  commit(dir, { "a.ts": "base\n", ".wachiman.yml": rules }, "base");
  writeFileSync(join(dir, ".wachiman.yml"), `effort: high\n${rules}`);
  const b = capture(dir, "all");
  try {
    expect(b.input).not.toHaveProperty("pathPolicyChanged");
    expect(b.input.pathRules).toEqual([{ match: "a.ts", severity: "high", reason: "why" }]);
  } finally {
    b.release();
  }
});

test("a settings path that is a directory in the snapshot reads as absent", () => {
  const dir = emptyRepo();
  mkdirSync(join(dir, ".wachiman.yml"));
  expect(readSnapshotFile(join(dir, ".wachiman.yml"))).toBeNull();
  expect(readSnapshotFile(join(dir, "missing.yml"))).toBeNull();
  writeFileSync(join(dir, "ok.yml"), "x\n");
  expect(readSnapshotFile(join(dir, "ok.yml"))?.toString()).toBe("x\n");
});
