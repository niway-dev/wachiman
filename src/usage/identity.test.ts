import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGit } from "../evidence.ts";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { migrate } from "./generated/store.generated.js";
import { IDENTITY_CALLS, IDENTITY_CAP_MS } from "../local-usage.ts";
import { describeMachine, ensureMachine, ensureProject, GIT_CAP_MS, newId, projectIdentity } from "./identity.ts";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const memory = () => {
  const db = new Database(":memory:");
  migrate(db);
  return db;
};
const count = (db: Database, table: string) => (db.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
const NOW = "2026-12-02T10:00:00.000Z";

function repo(url?: string) {
  const dir = emptyRepo("wachiman-usage-id-");
  commit(dir, { "a.txt": "a" }, "first");
  if (url !== undefined) git(dir, "remote", "add", "origin", url);
  return dir;
}

describe("the machine row", () => {
  test("it is created once with a random id and the facts of this machine", () => {
    const db = memory();
    const first = ensureMachine(db, { id: newId(), created_at: NOW, ...describeMachine() });
    const second = ensureMachine(db, { id: newId(), created_at: NOW, ...describeMachine() });
    expect(second.id).toBe(first.id);
    expect(count(db, "machines")).toBe(1);
    expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.os).toBe(process.platform);
    expect(first.arch).toBe(process.arch);
    expect(first.memory_gb).toBeGreaterThan(0);
  });
});

describe("the project row (AC7)", () => {
  const resolve = (db: Database, dir: string, configDir = dir) => {
    const identity = projectIdentity(dir, configDir);
    return ensureProject(db, {
      id: newId(),
      repo_key: identity.repoKey,
      root: identity.root,
      name: identity.name,
      upload_id: newId(),
      created_at: NOW,
      group_name: null,
    });
  };

  test("two clones and a worktree of one remote are one project", () => {
    const db = memory();
    const a = repo("https://github.com/o/r.git");
    const b = repo("https://me:token@github.com/o/r");
    const worktree = join(mkdtempSync(join(tmpdir(), "wachiman-usage-wt-")), "wt");
    temps.push(join(worktree, ".."));
    git(a, "worktree", "add", "-q", "-b", "other", worktree);
    const ids = [resolve(db, a), resolve(db, b), resolve(db, worktree)].map((p) => p.id);
    expect(new Set(ids).size).toBe(1);
    expect(count(db, "projects")).toBe(1);
  });

  test("a .wachiman.yml in two folders of one repository is two projects, named for the repository", () => {
    const db = memory();
    const a = repo("https://github.com/o/shop.git");
    mkdirSync(join(a, "apps", "web"), { recursive: true });
    mkdirSync(join(a, "apps", "api"), { recursive: true });
    const web = resolve(db, a, join(a, "apps", "web"));
    const api = resolve(db, a, join(a, "apps", "api"));
    const top = resolve(db, a, a);
    expect([web.root, api.root, top.root]).toEqual(["apps/web", "apps/api", ""]);
    expect(new Set([web.id, api.id, top.id]).size).toBe(3);
    expect(top.name).toBe("shop");
    expect(count(db, "projects")).toBe(3);
  });

  test("a repository with no remote is one project, from every worktree", () => {
    const db = memory();
    const a = repo();
    const worktree = join(mkdtempSync(join(tmpdir(), "wachiman-usage-wt-")), "wt");
    temps.push(join(worktree, ".."));
    git(a, "worktree", "add", "-q", "-b", "other", worktree);
    expect(resolve(db, a).id).toBe(resolve(db, worktree).id);
    expect(count(db, "projects")).toBe(1);
  });

  test("the upload id is random and stays with the project", () => {
    const db = memory();
    const a = repo("https://github.com/o/r.git");
    const b = repo("https://github.com/o/other.git");
    const first = resolve(db, a);
    expect(resolve(db, a).upload_id).toBe(first.upload_id);
    expect(resolve(db, b).upload_id).not.toBe(first.upload_id);
    expect(first.upload_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the project identity and git", () => {
  const r = () => repo("https://github.com/o/shop.git");

  test("the git calls that find it share two seconds", () => {
    const seen: number[] = [];
    projectIdentity(r(), ".", (args, opts) => {
      seen.push(opts.timeoutMs);
      Bun.sleepSync(300);
      return spawnGit(args, opts);
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeLessThanOrEqual(2000);
    expect(seen[1]).toBeLessThanOrEqual((seen[0] as number) - 250);
  });

  test("a repository with a remote takes two git calls", () => {
    const calls: string[] = [];
    projectIdentity(r(), ".", (args, opts) => {
      calls.push(args.join(" "));
      return spawnGit(args, opts);
    });
    expect(calls).toEqual(["rev-parse --git-common-dir --show-toplevel", "remote get-url origin"]);
  });

  test("a bare repository, which has no top level, still resolves by the common directory", () => {
    const bare = emptyRepo("wachiman-usage-bare-");
    git(bare, "config", "core.bare", "true");
    expect(projectIdentity(bare, ".").repoKey).toMatch(/-[0-9a-f]{8}$/);
  });

  for (const [name, call] of [
    ["--git-common-dir and --show-toplevel", "rev-parse --git-common-dir --show-toplevel"],
    ["remote get-url", "remote get-url origin"],
  ] as const) {
    test(`a timeout on ${name} leaves the identity unresolved instead of falling back to another key or root`, () => {
      const dir = r();
      expect(() =>
        projectIdentity(dir, ".", (args, opts) =>
          args.join(" ") === call ? { status: null, stdout: "", timedOut: true, error: "timed out" } : spawnGit(args, opts),
        ),
      ).toThrow(/did not finish/);
    });
  }

  test("a git call that ran and answered no remote keeps the path key", () => {
    expect(projectIdentity(repo(), ".").repoKey).toMatch(/-[0-9a-f]{8}$/);
  });
});

describe("the calls the review starts early", () => {
  test("are the calls and the cap projectIdentity uses, so the prefetch never silently stops matching", () => {
    const dir = emptyRepo("wachiman-identity-prefetch-");
    git(dir, "remote", "add", "origin", "https://github.com/o/shop.git");
    const asked: string[] = [];
    projectIdentity(dir, dir, (args, opts) => {
      asked.push(args.join(" "));
      return spawnGit(args, opts);
    });
    expect(asked).toEqual(IDENTITY_CALLS.map((call) => call.join(" ")));
    expect(IDENTITY_CAP_MS).toBe(GIT_CAP_MS);
  });
});
