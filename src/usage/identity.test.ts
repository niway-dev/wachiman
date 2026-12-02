import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGit } from "../evidence.ts";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { migrate } from "./generated/store.generated.js";
import { describeMachine, ensureMachine, ensureProject, newId, projectIdentity } from "./identity.ts";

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

/** A repository with `origin` set to `url`, or none. */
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
  test("every git call that finds it is capped at two seconds", () => {
    const seen: (number | undefined)[] = [];
    projectIdentity(repo("https://github.com/o/shop.git"), ".", (args, opts) => {
      seen.push(opts?.timeoutMs);
      return spawnGit(args, opts);
    });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((ms) => ms !== undefined && ms <= 2000)).toBe(true);
  });
});
