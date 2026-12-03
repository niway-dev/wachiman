// The fixtures and when to add one: CONTRIBUTING.md, "Pull requests" (the usage log schema).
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

/** Every row of every table, by the columns the table had in the fixture; a migration may add columns but not change a stored value. */
type Snapshot = Record<string, { columns: string[]; rows: unknown[] }>;

function snapshot(db: Database, shape?: Snapshot): Snapshot {
  const tables = shape
    ? Object.keys(shape)
    : (
        db
          .query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__reylo_migrations'")
          .all() as {
          name: string;
        }[]
      ).map((r) => r.name);
  return Object.fromEntries(
    tables.map((t) => {
      const columns = shape?.[t]?.columns ?? (db.query(`pragma table_info("${t}")`).all() as { name: string }[]).map((c) => c.name);
      const list = columns.map((c) => `"${c}"`).join(", ");
      return [t, { columns, rows: db.query(`select ${list} from "${t}" order by ${list}`).all() }];
    }),
  );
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
      expect(
        Object.entries(was)
          .filter(([, t]) => t.rows.length === 0)
          .map(([n]) => n),
      ).toEqual([]);

      const db = openDatabase(copy, { busyTimeoutMs: 2000 });
      try {
        expect(snapshot(db, was)).toEqual(was);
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
