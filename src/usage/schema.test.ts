import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./generated/store.generated.js";

const names = (db: Database, type: string) =>
  (
    db
      .query(
        "select name from sqlite_master where type = ? and name not like 'sqlite_%' and name not like '\\_\\_%' escape '\\' order by name",
      )
      .all(type) as { name: string }[]
  ).map((r) => r.name);

describe("the migrated schema (spec, Schema)", () => {
  test("it has the seven tables and the indexes of the spec", () => {
    const db = new Database(":memory:");
    migrate(db);
    expect(names(db, "table")).toEqual(["calls", "machines", "meta", "projects", "run_files", "run_findings", "runs"]);
    expect(names(db, "index").filter((n) => !n.startsWith("sqlite_autoindex"))).toEqual(["calls_run", "runs_head", "runs_project_started"]);
  });

  test("no column carries a check on a list of names (AC12 and decision 11)", () => {
    const db = new Database(":memory:");
    migrate(db);
    const checks = (db.query("select sql from sqlite_master where type = 'table'").all() as { sql: string }[]).flatMap(
      (r) => r.sql.match(/check\s*\([^)]*\)/gi) ?? [],
    );
    expect(checks).toEqual(["check (one = 1)"]);
  });

  test("a second machine row is refused", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.run("insert into machines (id, created_at) values ('a', 'now')");
    expect(() => db.run("insert into machines (id, created_at) values ('b', 'now')")).toThrow();
  });
});
