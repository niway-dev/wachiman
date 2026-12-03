import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "./generated/store.generated.js";
import { CREDENTIALS, OPERATIONS, TARGET_KINDS } from "./constants.ts";
import { applyLine, isBadRow, markStale, openDatabase, openOrReplaceDamaged, pruneOld } from "./database.ts";
import { line, NOW, run } from "./fixtures.ts";

const memory = () => {
  const db = new Database(":memory:");
  db.run("pragma foreign_keys = on");
  migrate(db);
  return db;
};
const count = (db: Database, table: string) => (db.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
const row = <T>(db: Database, sql: string, ...args: string[]) => db.query(sql).get(...args) as T;
const HOUR = 3_600_000;
const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs);

describe("applyLine: an upsert by id that only moves forward", () => {
  test("a line inserts its machine, project, run and call; the same line again changes nothing", () => {
    const db = memory();
    applyLine(db, line());
    const before = JSON.stringify(db.query("select * from calls").all());
    applyLine(db, line());
    expect([count(db, "machines"), count(db, "projects"), count(db, "runs"), count(db, "calls")]).toEqual([1, 1, 1, 1]);
    expect(JSON.stringify(db.query("select * from calls").all())).toBe(before);
  });

  test("a call line whose run line was never written still creates the run", () => {
    const db = memory();
    applyLine(db, line({ call: { id: "c-9", state: "complete", cost_usd: 0.5, cost_known: 1 } }));
    expect(row<{ state: string }>(db, "select state from runs where id = 'r-1'").state).toBe("pending");
    expect(row<{ cost_usd: number }>(db, "select cost_usd from runs where id = 'r-1'").cost_usd).toBe(0.5);
  });

  test("a row never moves back: pending does not replace failed or complete, failed does not replace complete", () => {
    const db = memory();
    applyLine(db, line({ run: { state: "complete", stop: "done" }, call: { state: "complete", cost_usd: 1, cost_known: 1 } }));
    applyLine(db, line({ run: { state: "pending" }, call: { state: "pending" } }));
    applyLine(db, line({ run: { state: "failed" }, call: { state: "failed", cost_usd: null, cost_known: 0 } }));
    expect(db.query("select state, stop from runs").get()).toEqual({ state: "complete", stop: "done" });
    expect(db.query("select state, cost_usd from calls").get()).toEqual({ state: "complete", cost_usd: 1 });
  });

  test("a pending line does not replace a failed row, as a late heartbeat must not undo a stale mark", () => {
    const db = memory();
    applyLine(db, line({ run: { state: "failed" }, call: { state: "failed", cost_usd: null, cost_known: 0 } }));
    applyLine(db, line({ run: { state: "pending", stop: "late" }, call: { state: "pending", turns: 9 } }));
    expect(db.query("select state, stop from runs").get()).toEqual({ state: "failed", stop: null });
    expect(db.query("select state, turns from calls").get()).toEqual({ state: "failed", turns: null });
  });

  test("a project already stored under another id takes the run, and its upload id is kept", () => {
    const db = memory();
    applyLine(db, line());
    const kept = row<{ upload_id: string }>(db, "select upload_id from projects").upload_id;
    applyLine(db, line({ project: { id: "p-other", upload_id: "u-spilled" }, run: { id: "r-2" }, call: { id: "c-2", run_id: "r-2" } }));
    expect(count(db, "projects")).toBe(1);
    expect(db.query("select project_id from runs order by id").all()).toEqual([{ project_id: "p-1" }, { project_id: "p-1" }]);
    expect(row<{ upload_id: string }>(db, "select upload_id from projects").upload_id).toBe(kept);
  });

  test("a project that is new gets a fresh upload id, never the one in the line", () => {
    const db = memory();
    applyLine(db, line({ project: { upload_id: "u-from-the-line" } }));
    expect(row<{ upload_id: string }>(db, "select upload_id from projects").upload_id).not.toBe("u-from-the-line");
  });

  test("a machine already stored takes the run whatever id the line carries", () => {
    const db = memory();
    applyLine(db, line());
    applyLine(db, line({ machine: { id: "m-other" }, run: { id: "r-2" }, call: { id: "c-2", run_id: "r-2" } }));
    expect(count(db, "machines")).toBe(1);
    expect(db.query("select machine_id from runs order by id").all()).toEqual([{ machine_id: "m-1" }, { machine_id: "m-1" }]);
  });

  test("run totals are recomputed from the calls: known cost summed, unknown calls counted", () => {
    const db = memory();
    applyLine(db, line({ call: { id: "c-1", seq: 1, state: "complete", cost_usd: 0.25, cost_known: 1 } }));
    applyLine(db, line({ call: { id: "c-2", seq: 2, state: "complete", cost_usd: 0.5, cost_known: 1 } }));
    applyLine(db, line({ call: { id: "c-3", seq: 3, state: "failed", cost_usd: null, cost_known: 0 } }));
    applyLine(db, line({ call: { id: "c-2", seq: 2, state: "complete", cost_usd: 0.5, cost_known: 1 } }));
    expect(db.query("select cost_usd, unknown_cost_calls from runs").get()).toEqual({ cost_usd: 0.75, unknown_cost_calls: 1 });
  });

  test("a line with a missing required column throws and leaves nothing behind", () => {
    const db = memory();
    const bad = line();
    delete (bad.run as Partial<typeof bad.run>).wachiman_version;
    expect(() => applyLine(db, bad)).toThrow();
    expect([count(db, "machines"), count(db, "projects"), count(db, "runs")]).toEqual([0, 0, 0]);
  });

  test("file rows and finding counts replace the earlier ones with the run", () => {
    const db = memory();
    const withFiles = (path: string) => ({
      ...line({ run: { state: "complete" }, call: null }),
      files: [{ path, lines_added: 1, lines_removed: 0, reviewed: 1 }],
      findings: [{ severity: "fix", topic: "bug", count: 2 }],
    });
    applyLine(db, withFiles("a.ts"));
    applyLine(db, withFiles("a.ts"));
    expect(db.query("select path from run_files").all()).toEqual([{ path: "a.ts" }]);
    expect(db.query("select severity, topic, count from run_findings").all()).toEqual([{ severity: "fix", topic: "bug", count: 2 }]);
  });
});

describe("AC17: every name the engine can use survives a write and a read", () => {
  test("operations, credentials and target kinds", () => {
    const db = memory();
    OPERATIONS.forEach((operation, i) => applyLine(db, line({ call: { id: `c-${i}`, seq: i, operation } })));
    CREDENTIALS.forEach((credential, i) => applyLine(db, line({ run: { id: `rc-${i}`, credential }, call: null })));
    TARGET_KINDS.forEach((target_kind, i) => applyLine(db, line({ run: { id: `rt-${i}`, target_kind }, call: null })));
    expect(
      db
        .query("select operation from calls order by seq")
        .all()
        .map((r) => (r as { operation: string }).operation),
    ).toEqual([...OPERATIONS]);
    expect(
      db
        .query("select credential from runs where id like 'rc-%' order by id")
        .all()
        .map((r) => (r as { credential: string }).credential),
    ).toEqual([...CREDENTIALS]);
    expect(
      db
        .query("select target_kind from runs where id like 'rt-%' order by id")
        .all()
        .map((r) => (r as { target_kind: string }).target_kind),
    ).toEqual([...TARGET_KINDS]);
  });
});

describe("isBadRow", () => {
  test("an error that says the database is locked is never the row's fault, with or without a code", () => {
    expect(isBadRow(new Error("database is locked"))).toBe(false);
    expect(isBadRow(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBe(false);
    expect(isBadRow(new TypeError("missing parameter"))).toBe(true);
  });
});

describe("openDatabase durability", () => {
  test("a WAL database commits with synchronous NORMAL", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-sync-"));
    const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 100 });
    try {
      expect(db.query("pragma journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(db.query("pragma synchronous").get()).toEqual({ synchronous: 1 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("markStale (AC4 second half, AC16)", () => {
  const deadPid = 2 ** 22 + 12345;
  const seed = (db: Database, over: Parameters<typeof run>[0], callId = "c-1") =>
    applyLine(db, line({ run: over, call: { id: callId, run_id: over?.id ?? "r-1" } }));

  test("a pending run whose process is gone becomes failed, with its pending calls failed and unknown", () => {
    const db = memory();
    seed(db, { pid: deadPid });
    markStale(db, at(1000), (pid) => pid !== deadPid);
    expect(db.query("select state, cost_usd, unknown_cost_calls from runs").get()).toEqual({
      state: "failed",
      cost_usd: 0,
      unknown_cost_calls: 1,
    });
    expect(db.query("select state, cost_usd, cost_known from calls").get()).toEqual({ state: "failed", cost_usd: null, cost_known: 0 });
  });

  test("a run in a live process with a fresh heartbeat stays pending", () => {
    const db = memory();
    seed(db, { pid: process.pid });
    markStale(db, at(5 * HOUR), () => true);
    expect(row<{ state: string }>(db, "select state from runs").state).toBe("pending");
    expect(row<{ state: string }>(db, "select state from calls").state).toBe("pending");
  });

  test("with nothing to mark it takes no write lock, so another writer does not delay it", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-mark-"));
    const path = join(dir, "usage.sqlite");
    const db = openDatabase(path, { busyTimeoutMs: 0 });
    seed(db, { pid: process.pid });
    const writer = new Database(path);
    writer.run("begin immediate");
    try {
      markStale(db, at(1000), () => true);
      expect(row<{ state: string }>(db, "select state from runs").state).toBe("pending");
    } finally {
      writer.run("rollback");
      writer.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a heartbeat over six hours old fails the run even when the pid is alive", () => {
    const db = memory();
    seed(db, { heartbeat_at: NOW });
    markStale(db, at(6 * HOUR + 1000), () => true);
    expect(row<{ state: string }>(db, "select state from runs").state).toBe("failed");
  });

  test("a pending call that arrives under a run already marked failed is failed by the next mark", () => {
    const db = memory();
    applyLine(db, line({ run: { id: "r-1", state: "failed" }, call: { id: "c-1", run_id: "r-1", state: "pending" } }));
    markStale(db, at(1000), () => true);
    expect(db.query("select state, cost_known from calls").get()).toEqual({ state: "failed", cost_known: 0 });
    expect(db.query("select unknown_cost_calls from runs").get()).toEqual({ unknown_cost_calls: 1 });
  });

  test("a complete run is left alone", () => {
    const db = memory();
    seed(db, { state: "complete", pid: deadPid });
    markStale(db, at(7 * HOUR), () => false);
    expect(row<{ state: string }>(db, "select state from runs").state).toBe("complete");
  });

  test("a completion that arrives for a failed row wins and corrects the totals", () => {
    const db = memory();
    seed(db, { pid: deadPid });
    markStale(db, at(1000), () => false);
    applyLine(db, line({ run: { state: "complete", stop: "done" }, call: { state: "complete", cost_usd: 0.4, cost_known: 1, turns: 3 } }));
    expect(db.query("select state, stop, cost_usd, unknown_cost_calls from runs").get()).toEqual({
      state: "complete",
      stop: "done",
      cost_usd: 0.4,
      unknown_cost_calls: 0,
    });
    expect(db.query("select state, turns from calls").get()).toEqual({ state: "complete", turns: 3 });
  });
});

describe("pruneOld (AC11 prune part, AC15)", () => {
  const old = (id: string, startedAt: string) =>
    applyLine(db0, line({ run: { id, started_at: startedAt, state: "complete" }, call: { id: `c-${id}`, run_id: id } }));
  let db0: Database;

  test("a run older than the retention goes with its calls, files and findings; project and machine stay", () => {
    db0 = memory();
    applyLine(db0, {
      ...line({ run: { id: "old", started_at: "2025-01-01T00:00:00.000Z", state: "complete" }, call: { id: "c-old", run_id: "old" } }),
      files: [{ path: "a", lines_added: 1, lines_removed: 1, reviewed: 1 }],
      findings: [{ severity: "fix", topic: "bug", count: 1 }],
    });
    old("recent", "2026-11-30T00:00:00.000Z");
    pruneOld(db0, at(0), 365);
    expect(db0.query("select id from runs").all()).toEqual([{ id: "recent" }]);
    expect([
      count(db0, "calls"),
      count(db0, "run_files"),
      count(db0, "run_findings"),
      count(db0, "projects"),
      count(db0, "machines"),
    ]).toEqual([1, 0, 0, 1, 1]);
  });

  test("it runs at most once a day", () => {
    db0 = memory();
    pruneOld(db0, at(0), 365);
    old("old", "2025-01-01T00:00:00.000Z");
    pruneOld(db0, at(23 * HOUR), 365);
    expect(count(db0, "runs")).toBe(1);
    pruneOld(db0, at(25 * HOUR), 365);
    expect(count(db0, "runs")).toBe(0);
    expect(row<{ value: string }>(db0, "select value from meta where key = 'last_prune_at'").value).toBe(at(25 * HOUR).toISOString());
  });

  test("0 keeps every run forever", () => {
    db0 = memory();
    old("old", "2000-01-01T00:00:00.000Z");
    pruneOld(db0, at(0), 0);
    expect(count(db0, "runs")).toBe(1);
  });

  test("the retention counts days: a run 10 days old survives 30 days and goes at 5", () => {
    db0 = memory();
    old("ten", new Date(Date.parse(NOW) - 10 * 24 * HOUR).toISOString());
    pruneOld(db0, at(0), 30);
    expect(count(db0, "runs")).toBe(1);
    pruneOld(db0, at(25 * HOUR), 5);
    expect(count(db0, "runs")).toBe(0);
  });
});

describe("openOrReplaceDamaged", () => {
  const damaged = Object.assign(new Error("file is not a database"), { code: "SQLITE_NOTADB" });

  test("a file that is still the one that failed is moved aside and the open runs again", () => {
    const dir = mkdtempSync(join(tmpdir(), "wachiman-damaged-"));
    const path = join(dir, "usage.sqlite");
    writeFileSync(path, "not a database".repeat(20));
    const renamed: string[] = [];
    const db = openOrReplaceDamaged(
      path,
      () => openDatabase(path, { busyTimeoutMs: 100 }),
      () => new Date(NOW),
      (to) => renamed.push(to),
    );
    db.close();
    expect(renamed).toEqual([`${path}.damaged-2026-12-02`]);
    expect(readFileSync(renamed[0] as string, "utf8")).toContain("not a database");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a file another process has already replaced is not moved: its fresh database is opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "wachiman-damaged-"));
    const path = join(dir, "usage.sqlite");
    writeFileSync(path, "not a database".repeat(20));
    let opens = 0;
    const renamed: string[] = [];
    const db = openOrReplaceDamaged(
      path,
      () => {
        if (opens++ > 0) return openDatabase(path, { busyTimeoutMs: 100 });
        renameSync(path, `${path}.damaged-by-the-other`);
        openDatabase(path, { busyTimeoutMs: 100 }).close();
        throw damaged;
      },
      () => new Date(NOW),
      (to) => renamed.push(to),
    );
    expect(renamed).toEqual([]);
    expect(db.query("select count(*) as n from meta").get()).toEqual({ n: 0 });
    db.close();
    expect(readdirSync(dir)).toContain("usage.sqlite");
    expect(readdirSync(dir).filter((n) => n.includes("damaged-2026"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});
