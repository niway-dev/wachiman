import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { applyLine, openDatabase } from "./database.ts";
import { line, NOW } from "./fixtures.ts";
import { newProcessState, spillDir } from "./spill.ts";
import { spawnGit, type GitRunner } from "../evidence.ts";
import { NOTICE } from "./notice.ts";
import { openUsageStore, type RunStart } from "./store.ts";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-usage-home-"));
  temps.push(dir);
  return dir;
};
const repo = () => {
  const dir = emptyRepo("wachiman-usage-store-");
  commit(dir, { "a.txt": "a" }, "first");
  git(dir, "remote", "add", "origin", "https://github.com/o/shop.git");
  return dir;
};
const start = (repoDir: string, over: Partial<RunStart> = {}): RunStart => ({
  repoDir,
  configDir: repoDir,
  command: "local",
  targetKind: "branch",
  wachimanVersion: "1.0.0",
  provider: "claude-code",
  credential: "subscription",
  ...over,
});
const cost = (over: Partial<Parameters<ReturnType<typeof openUsageStore>["endCall"]>[1]> = {}) => ({
  operation: "review" as const,
  label: "batch 1/1",
  model: "m",
  turns: 2,
  durationMs: 10,
  usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  costUsd: 0.25,
  terminalReason: "done",
  ...over,
});
const read = (dir: string, sql: string) => {
  const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
  try {
    return db.query(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
};
/** `warnings` leaves the first-run notice out, which the tests of its own read from `all`. */
const open = (dir: string, env: Record<string, string> = {}, extra: Parameters<typeof openUsageStore>[1] = {}) => {
  const all: string[] = [];
  const warnings: string[] = [];
  const store = openUsageStore(
    { WACHIMAN_HOME: dir, ...env },
    {
      warn: (t) => {
        all.push(t);
        if (t !== NOTICE) warnings.push(t);
      },
      state: newProcessState(),
      ...extra,
    },
  );
  return { store, all, warnings };
};
const script = join(import.meta.dir, "record-process.ts");
const spawn = (dir: string, args: Record<string, unknown>, env: Record<string, string> = {}) =>
  Bun.spawn([process.execPath, script, JSON.stringify(args)], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", WACHIMAN_HOME: dir, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
const finish = async (proc: ReturnType<typeof spawn>) => {
  const raw = await new Response(proc.stderr).text();
  const result = { code: await proc.exited, out: await new Response(proc.stdout).text(), err: raw.replace(`${NOTICE}\n`, "") };
  // `raw` keeps the notice; it stays out of `toEqual`.
  return Object.defineProperty(result, "raw", { value: raw, enumerable: false }) as typeof result;
};
const spillFiles = (dir: string) => (existsSync(spillDir(dir)) ? readdirSync(spillDir(dir)).filter((n) => n !== "rejected.jsonl") : []);

describe("recording a run", () => {
  test("a run, its call and its totals reach the database, which is 0600, WAL and has the machine and project once", () => {
    const dir = home();
    const { store, warnings } = open(dir);
    const run = store.beginRun(start(repo(), { round: 2, command: "loop" }));
    const call = store.beginCall(run, { operation: "review", label: "batch 1/1" });
    expect(read(dir, "select state from runs")).toEqual([{ state: "pending" }]);
    store.endCall(call, cost());
    store.endRun(run, {
      stop: "done",
      riskLevel: "low",
      findings: 0,
      filesReviewed: 3,
      files: [{ path: "a.ts", lines_added: 1, lines_removed: 0, reviewed: 1 }],
    });
    store.close();
    expect(warnings).toEqual([]);
    expect(
      read(dir, "select state, command, round, cost_usd, unknown_cost_calls, stop, files_reviewed, wachiman_version, credential from runs"),
    ).toEqual([
      {
        state: "complete",
        command: "loop",
        round: 2,
        cost_usd: 0.25,
        unknown_cost_calls: 0,
        stop: "done",
        files_reviewed: 3,
        wachiman_version: "1.0.0",
        credential: "subscription",
      },
    ]);
    expect(
      read(
        dir,
        "select state, seq, turns, duration_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_known, terminal_reason from calls",
      ),
    ).toEqual([
      {
        state: "complete",
        seq: 1,
        turns: 2,
        duration_ms: 10,
        input_tokens: 1,
        output_tokens: 2,
        cache_read_tokens: 3,
        cache_write_tokens: 4,
        cost_usd: 0.25,
        cost_known: 1,
        terminal_reason: "done",
      },
    ]);
    expect(read(dir, "select count(*) as n from machines")).toEqual([{ n: 1 }]);
    expect(read(dir, "select count(*) as n from projects")).toEqual([{ n: 1 }]);
    expect(read(dir, "select count(*) as n from run_files")).toEqual([{ n: 1 }]);
    expect(statSync(join(dir, "usage.sqlite")).mode & 0o777).toBe(0o600);
    expect(read(dir, "pragma journal_mode")).toEqual([{ journal_mode: "wal" }]);
  });

  test("a call with an unknown cost has no cost and counts toward the run's unknown calls, and the run keeps its known spend", () => {
    const dir = home();
    const { store } = open(dir);
    const run = store.beginRun(start(repo()));
    store.endCall(store.beginCall(run, { operation: "review" }), cost({ costUsd: 0.5 }));
    store.endCall(store.beginCall(run, { operation: "verify" }), cost({ costUsd: 9, costKnown: false, terminalReason: "timeout" }));
    store.endRun(run, {});
    store.close();
    expect(read(dir, "select state, cost_usd, cost_known, terminal_reason from calls order by seq")).toEqual([
      { state: "complete", cost_usd: 0.5, cost_known: 1, terminal_reason: "done" },
      { state: "complete", cost_usd: null, cost_known: 0, terminal_reason: "timeout" },
    ]);
    expect(read(dir, "select cost_usd, unknown_cost_calls from runs")).toEqual([{ cost_usd: 0.5, unknown_cost_calls: 1 }]);
  });

  test("a call that threw is failed with an unknown cost", () => {
    const dir = home();
    const { store } = open(dir);
    const run = store.beginRun(start(repo()));
    store.endCall(store.beginCall(run, { operation: "review" }), cost({ terminalReason: "error", costUsd: 3 }), "failed");
    store.endRun(run, { state: "failed", stop: "error" });
    store.close();
    expect(read(dir, "select state, cost_usd, cost_known from calls")).toEqual([{ state: "failed", cost_usd: null, cost_known: 0 }]);
    expect(read(dir, "select state, unknown_cost_calls from runs")).toEqual([{ state: "failed", unknown_cost_calls: 1 }]);
  });
});

describe("the project of a folder is resolved once per store", () => {
  test("a second run in the same folder is recorded without asking git again", () => {
    const dir = home();
    const r = repo();
    const { store } = open(dir);
    store.endRun(store.beginRun(start(r)), {});
    rmSync(join(r, ".git"), { recursive: true });
    store.endRun(store.beginRun(start(r)), {});
    store.close();
    expect(read(dir, "select count(*) as n from runs")).toEqual([{ n: 2 }]);
    expect(read(dir, "select count(*) as n from projects")).toEqual([{ n: 1 }]);
  });
});

describe("an unresolved project is not remembered", () => {
  test("a folder that was not a repository at the first run is resolved at the next", () => {
    const dir = home();
    const folder = mkdtempSync(join(tmpdir(), "wachiman-usage-plain-"));
    temps.push(folder);
    const { store, warnings } = open(dir);
    store.endRun(store.beginRun(start(folder)), {});
    expect(warnings).toHaveLength(1);
    git(folder, "init", "-q");
    git(folder, "remote", "add", "origin", "https://github.com/o/shop.git");
    store.endRun(store.beginRun(start(folder)), {});
    store.close();
    expect(read(dir, "select count(*) as n from runs")).toEqual([{ n: 1 }]);
  });
});

describe("runs that never finished (AC4, AC16)", () => {
  test("a process killed during a call leaves a pending run and call that the next open turns to failed", async () => {
    const dir = home();
    const r = repo();
    expect(await finish(spawn(dir, { repoDir: r, calls: 2, die: true }))).toEqual({ code: 0, out: "", err: "" });
    expect(read(dir, "select state from runs")).toEqual([{ state: "pending" }]);
    const { store } = open(dir);
    store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "failed" }]);
    expect(read(dir, "select state, cost_usd, cost_known from calls order by seq")).toEqual([
      { state: "complete", cost_usd: 0.25, cost_known: 1 },
      { state: "failed", cost_usd: null, cost_known: 0 },
    ]);
    expect(read(dir, "select cost_usd, unknown_cost_calls from runs")).toEqual([{ cost_usd: 0.25, unknown_cost_calls: 1 }]);
  });

  test("a run in a live process with a fresh heartbeat stays pending when another open happens", () => {
    const dir = home();
    const { store } = open(dir);
    store.endCall(store.beginCall(store.beginRun(start(repo())), { operation: "review" }), cost());
    open(dir).store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "pending" }]);
    store.close();
  });

  test("a run whose heartbeat is over six hours old is failed even though its pid is alive", () => {
    const dir = home();
    const first = open(dir, {}, { now: () => new Date(NOW) });
    first.store.beginCall(first.store.beginRun(start(repo())), { operation: "review" });
    open(dir, {}, { now: () => new Date(Date.parse(NOW) + 6 * 3_600_000 + 1000) }).store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "failed" }]);
    first.store.close();
  });

  test("a stale run completed late ends complete with its real figures", () => {
    const dir = home();
    const first = open(dir);
    const run = first.store.beginRun(start(repo()));
    const call = first.store.beginCall(run, { operation: "review" });
    open(dir, {}, { isAlive: () => false }).store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "failed" }]);
    first.store.endCall(call, cost());
    first.store.endRun(run, { stop: "done" });
    first.store.close();
    expect(read(dir, "select state, stop, cost_usd, unknown_cost_calls from runs")).toEqual([
      { state: "complete", stop: "done", cost_usd: 0.25, unknown_cost_calls: 0 },
    ]);
    expect(read(dir, "select state, cost_known from calls")).toEqual([{ state: "complete", cost_known: 1 }]);
  });
});

describe("deferred clean-up (deferTidy)", () => {
  const leftPending = (dir: string) => {
    const first = open(dir);
    first.store.beginCall(first.store.beginRun(start(repo())), { operation: "review" });
    return first;
  };

  test("stale runs are failed on the next turn of the event loop, not before the open returns", async () => {
    const dir = home();
    const first = leftPending(dir);
    const { store } = open(dir, {}, { isAlive: () => false, deferTidy: true });
    expect(read(dir, "select state from runs")).toEqual([{ state: "pending" }]);
    await Bun.sleep(5);
    expect(read(dir, "select state from runs")).toEqual([{ state: "failed" }]);
    store.close();
    first.store.close();
  });

  test("a clean-up that has not run yet runs at close", () => {
    const dir = home();
    const first = leftPending(dir);
    open(dir, {}, { isAlive: () => false, deferTidy: true }).store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "failed" }]);
    first.store.close();
  });

  test("the clean-up never fails the run of its own store", async () => {
    const dir = home();
    const { store } = open(dir, {}, { deferTidy: true });
    store.beginCall(store.beginRun(start(repo())), { operation: "review" });
    await Bun.sleep(5);
    expect(read(dir, "select state from runs")).toEqual([{ state: "pending" }]);
    store.close();
  });
});

describe("the git runner the caller passes", () => {
  test("identifies the project with the caller's runner", () => {
    const dir = home();
    const asked: string[] = [];
    const git: GitRunner = (args, opts) => {
      asked.push(args.join(" "));
      return spawnGit(args, opts);
    };
    const { store } = open(dir, {}, { git });
    store.beginRun(start(repo()));
    store.close();
    expect(asked).toEqual(["rev-parse --git-common-dir --show-toplevel", "remote get-url origin"]);
    expect(read(dir, "select name from projects")).toEqual([{ name: "shop" }]);
  });
});

describe("pruning on open (AC11 prune part, AC15)", () => {
  const seed = (dir: string) => {
    const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 2000 });
    applyLine(
      db,
      line({ run: { id: "old", started_at: "2020-01-01T00:00:00.000Z", state: "complete" }, call: { id: "c-old", run_id: "old" } }),
    );
    applyLine(db, line({ run: { id: "new", started_at: new Date().toISOString(), state: "complete" }, call: null }));
    db.close();
  };

  test("the default keeps 365 days", () => {
    const dir = home();
    seed(dir);
    open(dir).store.close();
    expect(read(dir, "select id from runs")).toEqual([{ id: "new" }]);
    expect(read(dir, "select count(*) as n from calls")).toEqual([{ n: 0 }]);
  });

  test("WACHIMAN_USAGE_DAYS=0 keeps everything", () => {
    const dir = home();
    seed(dir);
    open(dir, { WACHIMAN_USAGE_DAYS: "0" }).store.close();
    expect(read(dir, "select count(*) as n from runs")).toEqual([{ n: 2 }]);
  });

  test("an invalid WACHIMAN_USAGE_DAYS warns once, keeps 365 and never stops the run", () => {
    const dir = home();
    seed(dir);
    const { store, warnings } = open(dir, { WACHIMAN_USAGE_DAYS: "soon" });
    store.close();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('WACHIMAN_USAGE_DAYS must be 0 (keep forever) or a whole number of days, got "soon"');
    expect(read(dir, "select id from runs")).toEqual([{ id: "new" }]);
  });
});

describe("when the write fails (AC5)", () => {
  test("usage.sqlite unusable while the home is writable: the row is spilled, one warning on stderr, nothing on stdout, and the next run with a working database imports it", async () => {
    const dir = home();
    const r = repo();
    mkdirSync(join(dir, "usage.sqlite"));
    const broken = await finish(spawn(dir, { repoDir: r, calls: 2 }));
    expect(broken.code).toBe(0);
    expect(broken.out).toBe("REVIEW OUTPUT\n");
    expect(broken.err.trim().split("\n")).toHaveLength(1);
    expect(broken.err).toContain("usage-spill");
    expect(spillFiles(dir)).toHaveLength(1);

    rmSync(join(dir, "usage.sqlite"), { recursive: true });
    const healthy = await finish(spawn(dir, { repoDir: r }));
    expect(healthy).toEqual({ code: 0, out: "REVIEW OUTPUT\n", err: "" });
    expect(spillFiles(dir)).toEqual([]);
    expect(read(dir, "select state from runs order by started_at").length).toBe(2);
    expect(read(dir, "select count(*) as n from calls")).toEqual([{ n: 3 }]);
    expect(read(dir, "select count(*) as n from projects")).toEqual([{ n: 1 }]);
  });

  test("the review output and exit code are the same with a working database and with an unusable one", async () => {
    const r = repo();
    const good = home();
    const bad = home();
    mkdirSync(join(bad, "usage.sqlite"));
    const a = await finish(spawn(good, { repoDir: r }));
    const b = await finish(spawn(bad, { repoDir: r }));
    expect([b.code, b.out]).toEqual([a.code, a.out]);
  });

  test("the whole home unwritable: no spill, one warning, the review unaffected", async () => {
    const dir = home();
    writeFileSync(join(dir, "blocker"), "a file where the home should be");
    const result = await finish(spawn(join(dir, "blocker", "home"), { repoDir: repo(), calls: 2 }));
    expect(result.code).toBe(0);
    expect(result.out).toBe("REVIEW OUTPUT\n");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    expect(result.err).toContain("could not keep the record");
    expect(readdirSync(dir)).toEqual(["blocker"]);
  });

  test("after the first lock timeout the process stops waiting and spills every later row", () => {
    const dir = home();
    const state = newProcessState();
    const busyTimeoutMs = 300;
    const { store, warnings } = open(dir, {}, { busyTimeoutMs, state });
    const holder = new Database(join(dir, "usage.sqlite"));
    holder.run("begin exclusive");
    const r = repo();
    const t0 = performance.now();
    const run = store.beginRun(start(r));
    const first = performance.now() - t0;
    const t1 = performance.now();
    const call = store.beginCall(run, { operation: "review" });
    store.endCall(call, cost());
    store.endRun(run, { stop: "done" });
    const later = performance.now() - t1;
    store.close();
    holder.run("rollback");
    holder.close();
    expect(first).toBeGreaterThanOrEqual(250);
    expect(later).toBeLessThan(busyTimeoutMs / 2);
    expect(state.spillOnly).toBe(true);
    expect(warnings).toHaveLength(1);
    const lines = readFileSync(join(spillDir(dir), spillFiles(dir)[0] as string), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(4);
    open(dir, {}, { isAlive: () => false }).store.close();
    expect(read(dir, "select state, stop, cost_usd from runs")).toEqual([{ state: "complete", stop: "done", cost_usd: 0.25 }]);
  });

  test("a damaged database is renamed aside, a new one is created, and one warning names the renamed file", () => {
    const dir = home();
    writeFileSync(join(dir, "usage.sqlite"), "this is not a database, it is a long enough text to be read as a header".repeat(5));
    const { store, warnings } = open(dir);
    store.endCall(store.beginCall(store.beginRun(start(repo())), { operation: "review" }), cost());
    store.close();
    const aside = readdirSync(dir).filter((n) => n.startsWith("usage.sqlite.damaged-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0] as string), "utf8")).toContain("this is not a database");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(aside[0] as string);
    expect(read(dir, "select count(*) as n from runs")).toEqual([{ n: 1 }]);
  });
});

describe("two processes at once (AC6)", () => {
  test("both end with their rows stored, in the database, with no warning", async () => {
    const dir = home();
    const r = repo();
    const procs = [
      spawn(dir, { repoDir: r, calls: 4, pauseMs: 5 }),
      spawn(dir, { repoDir: r, calls: 4, pauseMs: 5 }),
      spawn(dir, { repoDir: r, calls: 4, pauseMs: 5 }),
    ];
    const results = await Promise.all(procs.map(finish));
    expect(results.map((x) => x.code)).toEqual([0, 0, 0]);
    expect(results.map((x) => x.err)).toEqual(["", "", ""]);
    open(dir).store.close();
    expect(read(dir, "select state from runs")).toEqual([{ state: "complete" }, { state: "complete" }, { state: "complete" }]);
    expect(read(dir, "select count(*) as n from calls where state = 'complete'")).toEqual([{ n: 12 }]);
    expect(read(dir, "select count(*) as n from machines")).toEqual([{ n: 1 }]);
    expect(read(dir, "select count(*) as n from projects")).toEqual([{ n: 1 }]);
    expect(spillFiles(dir)).toEqual([]);
  });
});

describe("a stuck lock costs a review at most the busy timeout (spec, 'A lock that does not clear')", () => {
  const BUSY = 400;
  const cases: [string, string, boolean][] = [
    ["a new database in the default journal mode", "select 1", false],
    ["a new database in WAL mode", "pragma journal_mode = wal", false],
    ["a migrated database", "select 1", true],
  ];
  for (const [name, prepare, migrated] of cases) {
    test(`${name}, held by another process: the whole review waits less than twice the timeout and every row is kept`, async () => {
      const dir = home();
      const path = join(dir, "usage.sqlite");
      if (migrated) open(dir, {}, { busyTimeoutMs: BUSY }).store.close();
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.run(process.argv[2]); db.run("begin exclusive"); console.log("locked"); await Bun.sleep(30000);',
          path,
          prepare,
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      await proc.stdout.getReader().read();
      try {
        const r = repo();
        const started = performance.now();
        const { store, warnings } = open(dir, {}, { busyTimeoutMs: BUSY });
        const run = store.beginRun(start(r));
        store.endCall(store.beginCall(run, { operation: "review" }), cost());
        store.endRun(run, {});
        store.close();
        expect(performance.now() - started).toBeLessThan(BUSY * 2);
        expect(warnings).toHaveLength(1);
        expect(
          readFileSync(join(spillDir(dir), spillFiles(dir)[0] as string), "utf8")
            .trim()
            .split("\n"),
        ).toHaveLength(4);
      } finally {
        proc.kill();
        await proc.exited;
      }
    });
  }
});

describe("one deadline covers every step of the open (spec, 'A lock that does not clear')", () => {
  const BUSY = 300;
  const seedForeignSpill = (dir: string) => {
    mkdirSync(spillDir(dir), { recursive: true });
    writeFileSync(
      join(spillDir(dir), `999999-${"2".repeat(8)}-2222-4222-8222-222222222222.jsonl`),
      `${JSON.stringify(line({ run: { id: "r-foreign" } }))}\n`,
    );
  };

  test("a lock taken after the migrations, while the spill import runs, ends the open within the timeout and leaves the file", () => {
    const dir = home();
    open(dir, {}, { busyTimeoutMs: BUSY }).store.close();
    seedForeignSpill(dir);
    const holder = new Database(join(dir, "usage.sqlite"));
    const r = repo();
    const started = performance.now();
    const { store, warnings } = open(
      dir,
      {},
      {
        busyTimeoutMs: BUSY,
        isAlive: () => {
          holder.run("begin exclusive");
          return false;
        },
      },
    );
    const run = store.beginRun(start(r));
    store.endRun(run, {});
    store.close();
    const elapsed = performance.now() - started;
    holder.run("rollback");
    holder.close();
    expect(elapsed).toBeLessThan(BUSY * 2);
    expect(warnings).toHaveLength(1);
    expect(spillFiles(dir).filter((n) => n.endsWith(".importing"))).toHaveLength(1);
    expect(read(dir, "select count(*) as n from runs")).toEqual([{ n: 0 }]);
  });

  test("steps still to come once the deadline has passed are left for the next open", () => {
    const dir = home();
    const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 2000 });
    applyLine(db, line({ run: { id: "old", started_at: "2020-01-01T00:00:00.000Z", state: "complete" }, call: null }));
    applyLine(db, line({ run: { id: "p", state: "pending", started_at: new Date().toISOString() }, call: null }));
    db.close();
    const slow = open(
      dir,
      {},
      {
        busyTimeoutMs: 100,
        isAlive: () => {
          Bun.sleepSync(150);
          return true;
        },
      },
    );
    slow.store.close();
    expect(read(dir, "select id from runs order by id")).toEqual([{ id: "old" }, { id: "p" }]);
    open(dir, {}, { isAlive: () => true }).store.close();
    expect(read(dir, "select id from runs")).toEqual([{ id: "p" }]);
  });
});

describe("the first-run notice (AC14)", () => {
  test("says what the plan words it", () => {
    expect(NOTICE).toBe(
      "Wachiman now keeps a local log of what each run costs, on this machine only. Nothing is sent. See docs/usage-log.md.",
    );
  });

  test("is passed to the warning channel once, when the database is first created, and is stored in meta", () => {
    const dir = home();
    const first = open(dir);
    first.store.close();
    expect(first.all).toEqual([NOTICE]);
    expect(read(dir, "select key from meta where key = 'notice_shown_at'")).toHaveLength(1);
    const second = open(dir);
    second.store.close();
    expect(second.all).toEqual([]);
  });

  test("is not repeated by a second store in the same process", () => {
    const dir = home();
    const state = newProcessState();
    const a = open(dir, {}, { state });
    a.store.close();
    const b = open(dir, {}, { state });
    b.store.close();
    expect(a.all.filter((w) => w === NOTICE)).toHaveLength(1);
    expect(b.all).toEqual([]);
  });

  test("goes to standard error of a process, never to standard output", async () => {
    const dir = home();
    const out = await finish(spawn(dir, { repoDir: repo(), calls: 1 }));
    expect(out.out).toBe("REVIEW OUTPUT\n");
    expect((out as typeof out & { raw: string }).raw).toBe(`${NOTICE}\n`);
  });

  test("a held write lock costs the whole review no more than the busy timeout, and the notice waits for a later open", async () => {
    const BUSY = 400;
    const dir = home();
    const path = join(dir, "usage.sqlite");
    open(dir, {}, { busyTimeoutMs: BUSY }).store.close();
    const db = new Database(path);
    db.run("delete from meta where key = 'notice_shown_at'");
    db.close();
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.run("begin immediate"); console.log("locked"); await Bun.sleep(30000);',
        path,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    await proc.stdout.getReader().read();
    try {
      const r = repo();
      const started = performance.now();
      const { store, all } = open(dir, { WACHIMAN_USAGE_DAYS: "0" }, { busyTimeoutMs: BUSY });
      const run = store.beginRun(start(r));
      store.endCall(store.beginCall(run, { operation: "review" }), cost());
      store.endRun(run, {});
      store.close();
      expect(performance.now() - started).toBeLessThan(BUSY * 1.5);
      expect(all).not.toContain(NOTICE);
      expect(spillFiles(dir)).toHaveLength(1);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});
