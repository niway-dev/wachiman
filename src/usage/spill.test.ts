import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "./generated/store.generated.js";
import { line, NOW } from "./fixtures.ts";
import { appendSpill, importSpill, newProcessState, spillDir, spillFile } from "./spill.ts";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-spill-"));
  temps.push(dir);
  return dir;
};
const memory = () => {
  const db = new Database(":memory:");
  db.run("pragma foreign_keys = on");
  migrate(db);
  return db;
};
const count = (db: Database, table: string) => (db.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
const mode = (path: string) => statSync(path).mode & 0o777;
const NOW_DATE = new Date(NOW);
const alive = (pids: number[]) => (pid: number) => pids.includes(pid);
const UUID = "11111111-1111-4111-8111-111111111111";
const ago = (path: string, ms: number) => utimesSync(path, new Date(NOW_DATE.getTime() - ms), new Date(NOW_DATE.getTime() - ms));
const text = (...lines: unknown[]) => `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`;

describe("appendSpill", () => {
  test("one file per process, a line per row, the directory 0700 and the file 0600", () => {
    const dir = home();
    const state = newProcessState(4242);
    appendSpill(dir, state, line());
    appendSpill(dir, state, line({ call: { id: "c-2" } }));
    expect(spillFile(dir, state)).toMatch(/usage-spill\/4242-[0-9a-f-]{36}\.jsonl$/);
    expect(readFileSync(spillFile(dir, state), "utf8").trim().split("\n")).toHaveLength(2);
    expect(mode(spillDir(dir))).toBe(0o700);
    expect(mode(spillFile(dir, state))).toBe(0o600);
  });
});

describe("importSpill (AC5, second half)", () => {
  test("a process imports its own file once and deletes it; the same file imported again leaves one row", () => {
    const dir = home();
    const state = newProcessState(4242);
    const db = memory();
    appendSpill(dir, state, line());
    const first = readFileSync(spillFile(dir, state), "utf8");
    expect(importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([4242]) })).toBe(1);
    expect(existsSync(spillFile(dir, state))).toBe(false);
    expect([count(db, "runs"), count(db, "calls")]).toEqual([1, 1]);
    writeFileSync(spillFile(dir, state), first);
    importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([4242]) });
    expect([count(db, "runs"), count(db, "calls")]).toEqual([1, 1]);
  });

  test("a call line whose run line is in another file still creates the run, in either order", () => {
    const dir = home();
    const state = newProcessState(1);
    const db = memory();
    appendSpill(dir, state, line({ call: null }));
    writeFileSync(
      join(spillDir(dir), `77-${UUID}.jsonl`),
      text(line({ run: { state: "complete" }, call: { id: "c-9", state: "complete", cost_usd: 1, cost_known: 1 } })),
    );
    importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([1]) });
    expect(db.query("select state from runs").all()).toEqual([{ state: "complete" }]);
    expect(count(db, "calls")).toBe(1);
  });

  test("an unreadable line goes to rejected.jsonl and the rest of the file imports", () => {
    const dir = home();
    const state = newProcessState(1);
    const db = memory();
    appendSpill(dir, state, line());
    const broken = '{"machine":{"id":"m-1"},"proj';
    const missing = JSON.stringify({ ...line({ run: { id: "r-bad" } }), run: { id: "r-bad", state: "pending" } });
    writeFileSync(spillFile(dir, state), `${broken}\n${missing}\n${JSON.stringify(line({ run: { id: "r-ok" }, call: null }))}\n`);
    importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([1]) });
    expect(db.query("select id from runs").all()).toEqual([{ id: "r-ok" }]);
    expect(readFileSync(join(spillDir(dir), "rejected.jsonl"), "utf8")).toBe(`${broken}\n${missing}\n`);
    expect(existsSync(spillFile(dir, state))).toBe(false);
    expect(mode(join(spillDir(dir), "rejected.jsonl"))).toBe(0o600);
  });

  test("another process's file: imported when its pid is gone, left alone when it is alive and recent, imported when over a day old", () => {
    const dir = home();
    const state = newProcessState(1);
    const db = memory();
    const dead = join(spillDir(dir), `500-${UUID}.jsonl`);
    const live = join(spillDir(dir), `600-${UUID}.jsonl`);
    const old = join(spillDir(dir), `700-${UUID}.jsonl`);
    appendSpill(dir, state, line({ call: null })); // creates the directory
    rmSync(spillFile(dir, state));
    writeFileSync(dead, text(line({ run: { id: "r-dead" }, call: null })));
    writeFileSync(live, text(line({ run: { id: "r-live" }, call: null })));
    writeFileSync(old, text(line({ run: { id: "r-old" }, call: null })));
    ago(old, 25 * 3_600_000);
    importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([1, 600, 700]) });
    expect(db.query("select id from runs order by id").all()).toEqual([{ id: "r-dead" }, { id: "r-old" }]);
    expect(readdirSync(spillDir(dir))).toEqual([`600-${UUID}.jsonl`]);
  });

  test("a .importing file left by a dead importer is imported after ten minutes, not before", () => {
    const dir = home();
    const state = newProcessState(1);
    const db = memory();
    appendSpill(dir, state, line({ call: null }));
    rmSync(spillFile(dir, state));
    const stale = join(spillDir(dir), `500-${UUID}.jsonl.importing`);
    const fresh = join(spillDir(dir), `501-${UUID}.jsonl.importing`);
    writeFileSync(stale, text(line({ run: { id: "r-stale" }, call: null })));
    writeFileSync(fresh, text(line({ run: { id: "r-fresh" }, call: null })));
    ago(stale, 11 * 60_000);
    ago(fresh, 2 * 60_000);
    importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([]) });
    expect(db.query("select id from runs").all()).toEqual([{ id: "r-stale" }]);
    expect(readdirSync(spillDir(dir))).toEqual([`501-${UUID}.jsonl.importing`]);
  });

  test("two importers: when the rename fails the file is skipped, not imported twice", () => {
    const dir = home();
    const state = newProcessState(1);
    const db = memory();
    appendSpill(dir, state, line({ call: null }));
    rmSync(spillFile(dir, state));
    const other = join(spillDir(dir), `500-${UUID}.jsonl`);
    writeFileSync(other, text(line({ run: { id: "r-1" }, call: null })));
    expect(importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([]) })).toBe(1);
    expect(importSpill(db, dir, state, { now: NOW_DATE, isAlive: alive([]) })).toBe(0);
    expect(count(db, "runs")).toBe(1);
  });
});
