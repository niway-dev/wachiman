/**
 * A database made by an earlier release must open with this build: the migrations added since run on
 * it and keep every row. Each fixture in `test/fixtures/usage/` is a database frozen at one schema by
 * `scripts/usage-schema-fixture.ts`; each new migration adds one (the guard below).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastMigration } from "../../scripts/usage-schema-fixture.ts";
import { openDatabase } from "./database.ts";

const root = join(import.meta.dir, "..", "..");
const fixtures = join(root, "test", "fixtures", "usage");
const lock = readFileSync(join(import.meta.dir, "schema", "reylo.lock"), "utf8");
const lockNames = [...lock.matchAll(/^\s*- name: (\S+\.sql)\s*$/gm)].map((m) => m[1]!);
const files = readdirSync(fixtures)
  .filter((n) => /^schema-.+\.sqlite$/.test(n))
  .sort();

const scratch = mkdtempSync(join(tmpdir(), "wachiman-usage-upgrade-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Snapshot = { counts: Record<string, number>; cost: number; callCost: number; runs: unknown[] };

function snapshot(db: Database): Snapshot {
  const tables = (
    db.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__reylo_migrations'").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
  const counts = Object.fromEntries(tables.map((t) => [t, (db.query(`select count(*) n from "${t}"`).get() as { n: number }).n]));
  const sum = (sql: string) => (db.query(sql).get() as { s: number | null }).s ?? 0;
  return {
    counts,
    cost: sum("select sum(cost_usd) s from runs"),
    callCost: sum("select sum(cost_usd) s from calls"),
    runs: db.query("select id, project_id, state, cost_usd, imported from runs order by id").all(),
  };
}

describe("a usage database from an earlier schema upgrades to this one", () => {
  test("the newest migration in reylo.lock has a fixture (after locking a migration, run `bun scripts/usage-schema-fixture.ts`)", () => {
    expect(files).toContain(`schema-${lastMigration(lock)}.sqlite`);
  });

  for (const name of files) {
    test(`${name}: every row survives, the migrations match the lock, and the file is sound`, () => {
      const copy = join(scratch, name);
      copyFileSync(join(fixtures, name), copy);
      const before = new Database(copy, { readonly: true });
      const was = snapshot(before);
      before.close();
      expect(was.counts.runs).toBeGreaterThan(0);

      const db = openDatabase(copy, { busyTimeoutMs: 2000 });
      try {
        const now = snapshot(db);
        // A later migration may add tables or columns, never drop rows.
        for (const [table, n] of Object.entries(was.counts)) expect({ table, n: now.counts[table] }).toEqual({ table, n });
        expect(now.cost).toBe(was.cost);
        expect(now.callCost).toBe(was.callCost);
        expect(now.runs).toEqual(was.runs);
        const ran = (db.query("select name from __reylo_migrations order by applied_at, rowid").all() as { name: string }[]).map(
          (r) => r.name,
        );
        expect(ran).toEqual(lockNames);
        expect(db.query("pragma integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(db.query("pragma foreign_key_check").all()).toEqual([]);
      } finally {
        db.close();
      }
    });
  }
});
