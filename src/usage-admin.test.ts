import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, emptyRepo, git, removeTempRepos } from "../test/support/temp-repo";
import { REVIEW_RESULT_V2 } from "./formats";
import { historyRoot, repositoryKey, writeRun } from "./history/store";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "./history/types";
import { Database } from "bun:sqlite";
import { parseHistoryArgs } from "./history/command";
import { runForget } from "./usage-admin";
import { openUsageRun } from "./local-usage";

const cli = join(import.meta.dir, "cli.ts");
const NOTICE = "Wachiman now keeps a local log of what each run costs, on this machine only. Nothing is sent. See docs/usage-log.md.";
const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "wachiman-usage-cli-"));
  temps.push(d);
  return d;
};
const run = (args: string[], dir: string) => {
  const out = Bun.spawnSync([process.execPath, cli, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", WACHIMAN_HOME: dir },
  });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
};
const repo = () => {
  const d = emptyRepo("wachiman-usage-cli-");
  commit(d, { "a.txt": "a" }, "first");
  git(d, "remote", "add", "origin", "https://github.com/o/shop.git");
  return d;
};
const historyRun = (key: string, name: string): HistoryRun =>
  ({
    format: HISTORY_RUN_FORMAT,
    savedAt: "2026-11-01T10:00:00.000Z",
    engine: { version: "1.0.0" },
    repository: { key, name, keyedBy: "remote", path: "/x" },
    result: {
      format: REVIEW_RESULT_V2,
      change: { kind: "branch", head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) } },
      coverage: { reviewed: [], expected: [], skipped: [] },
      findings: [],
    },
    tracking: [],
    settled: [],
    unknown: 0,
    unknownIds: [],
  }) as unknown as HistoryRun;
const count = (dir: string, table: string) => {
  const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
  try {
    return (db.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
};

describe("wachiman usage import", () => {
  test("prints a short count on stdout, the notice on stderr, and a second run imports nothing", () => {
    const dir = home();
    writeRun(historyRoot(dir), historyRun("shop-12345678", "shop"));
    const first = run(["usage", "import"], dir);
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("Imported 1 run from history; 0 were already in the log.\n");
    expect(first.stderr).toBe(`${NOTICE}\n`);
    const second = run(["usage", "import"], dir);
    expect(second.stdout).toBe("Imported 0 runs from history; 1 was already in the log.\n");
    expect(second.stderr).toBe("");
    expect(count(dir, "runs")).toBe(1);
  });

  test("a record that cannot be mapped is named on stderr and counted, and the exit code stays 0", () => {
    const dir = home();
    const bad = historyRun("shop-12345678", "shop");
    (bad.result as unknown as { findings: unknown[] }).findings = [null];
    writeRun(historyRoot(dir), bad);
    const good = historyRun("shop-12345678", "shop");
    good.savedAt = "2026-11-02T10:00:00.000Z";
    writeRun(historyRoot(dir), good);
    const out = run(["usage", "import"], dir);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(
      "Imported 1 run from history; 0 were already in the log; 1 record could not be mapped and was skipped (named above).\n",
    );
    expect(out.stderr).toContain("skipped");
  });

  test("a run recorded live and saved with its id is not imported again (#372)", async () => {
    const dir = home();
    const r = repo();
    const usage = await openUsageRun({ WACHIMAN_HOME: dir }, () => {}, undefined, r);
    usage.begin({
      repoDir: r,
      configDir: r,
      command: "local",
      targetKind: "branch",
      headSha: "a".repeat(40),
      wachimanVersion: "1.0.0",
      provider: "claude-code",
      credential: "subscription",
    });
    const id = usage.runId()!;
    usage.end({ state: "complete", stop: "complete", findings: 0 });
    usage.close();
    const saved = historyRun(repositoryKey(r).key, "shop");
    writeRun(historyRoot(dir), { ...saved, usageRunId: id });
    const out = run(["usage", "import"], dir);
    expect(out.stdout).toBe("Imported 0 runs from history; 1 was already in the log.\n");
    expect(count(dir, "runs")).toBe(1);
  });

  test("an unknown subcommand is a usage error, and --help is the page", () => {
    const dir = home();
    expect(run(["usage", "nope"], dir).code).toBe(2);
    expect(run(["usage"], dir).code).toBe(2);
    const help = run(["usage", "import", "--help"], dir);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("wachiman usage import");
  });
});

describe("wachiman usage repair", () => {
  test("says there is nothing to repair on a clean log, and on a machine with no log", () => {
    const dir = home();
    const none = run(["usage", "repair"], dir);
    expect([none.code, none.stdout]).toEqual([0, "Nothing to repair: no imported run has a live twin.\n"]);
    writeRun(historyRoot(dir), historyRun("shop-12345678", "shop"));
    run(["usage", "import"], dir);
    expect(run(["usage", "repair"], dir).stdout).toBe("Nothing to repair: no imported run has a live twin.\n");
    expect(count(dir, "runs")).toBe(1);
  });

  test("deletes the imported twin of a live row, says how many and how much spend, and keeps the live row", () => {
    const dir = home();
    writeRun(historyRoot(dir), historyRun("shop-12345678", "shop"));
    run(["usage", "import"], dir);
    const db = new Database(join(dir, "usage.sqlite"));
    // The live row of that run: the file's head, no findings, $0, started when the import says (savedAt minus no duration).
    const project = db.query("select id from projects").get() as { id: string };
    const machine = db.query("select id from machines").get() as { id: string };
    db.run(
      `insert into runs (id, project_id, machine_id, command, target_kind, head_sha, wachiman_version, provider, credential, state, findings, cost_usd, started_at, imported)
       values ('live-1', ?, ?, 'local', 'branch', ?, '1.0.0', 'claude-code', 'subscription', 'complete', 0, 0, '2026-11-01T10:00:00.050Z', 0)`,
      [project.id, machine.id, "a".repeat(40)],
    );
    db.close();
    expect(count(dir, "runs")).toBe(2);
    const out = run(["usage", "repair"], dir);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(
      "Deleted 1 imported run that the log already held from the live recording ($0.00 of spend no longer counted twice). Live runs and run files were not touched.\n",
    );
    expect(count(dir, "runs")).toBe(1);
    const check = new Database(join(dir, "usage.sqlite"), { readonly: true });
    expect(check.query("select id, imported from runs").all()).toEqual([{ id: "live-1", imported: 0 }]);
    check.close();
    expect(readdirSync(join(historyRoot(dir), "shop-12345678", "runs"))).toHaveLength(1);
  });

  test("takes no argument, and --help is its page", () => {
    const dir = home();
    expect(run(["usage", "repair", "now"], dir).code).toBe(2);
    const help = run(["usage", "repair", "--help"], dir);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("wachiman usage repair");
  });
});

describe("wachiman history --forget with the usage log", () => {
  test("deletes the repository's usage rows and its run files, and names a damaged database", () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    writeRun(historyRoot(dir), historyRun("other-87654321", "other"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    expect(count(dir, "runs")).toBe(2);
    writeFileSync(join(dir, "usage.sqlite.damaged-2026-12-01"), "x");
    const out = run(["history", "--forget", "--repo-dir", r], dir);
    expect(out.code).toBe(0);
    expect(count(dir, "runs")).toBe(1);
    expect(out.stdout).toContain("usage.sqlite.damaged-2026-12-01");
    expect(existsSync(join(dir, "usage.sqlite.damaged-2026-12-01"))).toBe(true);
    expect(readdirSync(historyRoot(dir))).toEqual(["other-87654321"]);
    const all = run(["history", "--forget", "--all"], dir);
    expect(all.code).toBe(0);
    expect(count(dir, "runs")).toBe(0);
  });

  test('prints no "Nothing to remove." after reporting usage rows it removed', () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    rmSync(historyRoot(dir), { recursive: true, force: true });
    const out = run(["history", "--forget", "--repo-dir", r], dir);
    expect(out.stdout).toContain("removed 1 usage run");
    expect(out.stdout).not.toContain("Nothing to remove.");
  });

  test('still says "Nothing to remove." when the only usage line names a damaged database', () => {
    const dir = home();
    const r = repo();
    writeFileSync(join(dir, "usage.sqlite.damaged-2026-12-01"), "x");
    const out = run(["history", "--forget", "--repo-dir", r], dir);
    expect(out.stdout).toContain("usage.sqlite.damaged-2026-12-01");
    expect(out.stdout).toContain("Nothing to remove.");
  });

  test("never creates usage.sqlite", () => {
    const dir = home();
    const r = repo();
    expect(run(["history", "--forget", "--repo-dir", r], dir).code).toBe(0);
    expect(run(["history", "--forget", "--all"], dir).code).toBe(0);
    expect(existsSync(join(dir, "usage.sqlite"))).toBe(false);
  });

  test("a database that cannot be opened exits 1 and leaves the run files", () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    writeFileSync(join(dir, "usage.sqlite"), "this is not a database file at all, just text".repeat(50));
    const out = run(["history", "--forget", "--repo-dir", r], dir);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("usage");
    expect(readdirSync(historyRoot(dir))).toEqual([key]);
  });
});

describe("wachiman usage import while a forget is unfinished", () => {
  const mark = (dir: string, pending: object) => {
    const db = new Database(join(dir, "usage.sqlite"));
    db.run("create table if not exists meta (key text primary key, value text not null)");
    db.run("insert or replace into meta (key, value) values ('forget_in_progress', ?)", [JSON.stringify(pending)]);
    db.close();
  };

  test("exits 1 and names the forget to run again", () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    mark(dir, { all: false, repos: [{ key, path: "/work/shop" }] });
    const out = run(["usage", "import"], dir);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("did not finish");
    expect(out.stderr).toContain("wachiman history --forget --repo-dir /work/shop");
    expect(out.stderr).toContain("wachiman history --forget --all");
    expect(out.stdout).not.toContain("Imported");
    mark(dir, { pid: 1, at: "x" });
    expect(run(["usage", "import"], dir).stderr).toContain("wachiman history --forget --all");
    mark(dir, { all: true, repos: [] });
    const all = run(["usage", "import"], dir);
    expect(all.code).toBe(1);
    expect(all.stderr).toContain("wachiman history --forget --all");
    expect(all.stderr).not.toContain("--repo-dir");
    mark(dir, { all: false, repos: [{ key, path: "/work/my shop" }] });
    expect(run(["usage", "import"], dir).stderr).toContain("wachiman history --forget --repo-dir '/work/my shop'");
    mark(dir, { all: false, repos: [{ key, path: "" }] });
    expect(run(["usage", "import"], dir).stderr).toContain(`\`wachiman history --forget\` in ${key}`);
  });

  test("a marker left by a failed forget blocks import until a forget succeeds", () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    mark(dir, { all: false, repos: [{ key, path: "/work/shop" }] });
    expect(run(["usage", "import"], dir).code).toBe(1);
    expect(run(["usage", "import"], dir).code).toBe(1);
    expect(run(["history", "--forget", "--repo-dir", r], dir).code).toBe(0);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
  });

  test("a finished forget leaves no marker, so import works again", () => {
    const dir = home();
    const r = repo();
    writeRun(historyRoot(dir), historyRun(repositoryKey(r).key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    expect(run(["history", "--forget", "--repo-dir", r], dir).code).toBe(0);
    writeRun(historyRoot(dir), historyRun(repositoryKey(r).key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
  });
});

describe("runForget when it cannot finish", () => {
  const setup = () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    expect(run(["usage", "import"], dir).code).toBe(0);
    const args = parseHistoryArgs(["--forget"]);
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (l: string) => err.push(l) };
    return { dir, r, key, args, err, io };
  };

  const nonRoot = process.getuid?.() === 0 ? test.skip : test;

  nonRoot("run files that cannot be deleted leave the marker, say so, and import stays refused until a forget succeeds", async () => {
    const { dir, r, key, args, err, io } = setup();
    chmodSync(historyRoot(dir), 0o555);
    try {
      expect(await runForget(args, r, { WACHIMAN_HOME: dir }, io)).toBe(1);
    } finally {
      chmodSync(historyRoot(dir), 0o755);
    }
    expect(err.join("\n")).toContain("still on disk");
    expect(err.join("\n")).toContain("wachiman usage import");
    expect(err.join("\n")).toContain(`wachiman history --forget --repo-dir ${r}`);
    expect(readdirSync(historyRoot(dir))).toEqual([key]);
    expect(run(["usage", "import"], dir).code).toBe(1);
    expect(await runForget(args, r, { WACHIMAN_HOME: dir }, io)).toBe(0);
    expect(run(["usage", "import"], dir).code).toBe(0);
  });

  nonRoot("run files that cannot be deleted, with no usage log yet, say import can still bring them back", async () => {
    const dir = home();
    const r = repo();
    const { key } = repositoryKey(r);
    writeRun(historyRoot(dir), historyRun(key, "shop"));
    const err: string[] = [];
    chmodSync(historyRoot(dir), 0o555);
    try {
      const io = { stdout: () => {}, stderr: (l: string) => err.push(l) };
      expect(await runForget(parseHistoryArgs(["--forget"]), r, { WACHIMAN_HOME: dir }, io)).toBe(1);
    } finally {
      chmodSync(historyRoot(dir), 0o755);
    }
    expect(existsSync(join(dir, "usage.sqlite"))).toBe(false);
    expect(err.join("\n")).toContain("can still import them");
    expect(err.join("\n")).not.toContain("is refused");
  });

  test("a marker that cannot be cleared says the run files are gone but import stays refused", async () => {
    const { dir, r, args, err, io } = setup();
    const path = "./usage/admin.ts";
    const admin = await import(path);
    const failing = async () => ({
      ...admin,
      finishForget: () => {
        throw new Error("disk full");
      },
    });
    expect(await runForget(args, r, { WACHIMAN_HOME: dir }, io, failing)).toBe(1);
    expect(err.join("\n")).toContain("disk full");
    expect(err.join("\n")).toContain("wachiman history --forget");
    expect(run(["usage", "import"], dir).code).toBe(1);
    expect(await runForget(args, r, { WACHIMAN_HOME: dir }, io)).toBe(0);
    expect(run(["usage", "import"], dir).code).toBe(0);
  });
});
