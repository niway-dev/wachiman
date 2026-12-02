import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { asMigrationStorage } from "./sqlite-storage.ts";

const tables = (db: Database) =>
  (db.query("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((r) => r.name);

describe("asMigrationStorage: the shape Reylo's embedded runner expects over a bun:sqlite database", () => {
  test("a migration that opens with pragma runs every statement, not only the first", () => {
    const db = new Database(":memory:");
    asMigrationStorage(db).sql.exec("pragma foreign_keys = off;\ncreate table a (x text);\ncreate table b (y text);\n");
    expect(tables(db)).toEqual(["a", "b"]);
  });

  test("a migration that opens with select runs every statement too", () => {
    const db = new Database(":memory:");
    asMigrationStorage(db).sql.exec("select 1;\ncreate table a (x text);\n");
    expect(tables(db)).toEqual(["a"]);
  });

  test("the runner's own single select and pragma return their rows", () => {
    const db = new Database(":memory:");
    const { sql } = asMigrationStorage(db);
    sql.exec("create table t (name text primary key, n integer)");
    sql.exec("insert into t (name, n) values (?, ?)", "one", 1);
    expect(sql.exec("select name, n from t order by name").toArray()).toEqual([{ name: "one", n: 1 }]);
    expect(sql.exec("pragma foreign_key_check;").toArray()).toEqual([]);
  });

  test("transactionSync rolls the closure back when it throws", () => {
    const db = new Database(":memory:");
    const storage = asMigrationStorage(db);
    expect(() =>
      storage.transactionSync(() => {
        storage.sql.exec("create table gone (x text)");
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(tables(db)).toEqual([]);
  });
});
