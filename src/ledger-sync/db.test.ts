import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsage } from "./db";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "wachiman-ledger-db-"));
  temps.push(home);
  const db = new Database(join(home, "usage.sqlite"));
  db.run(readFileSync(join(import.meta.dir, "..", "usage", "schema", "schema.sql"), "utf8"));
  db.run("insert into machines (id, created_at) values ('m-1', '2026-11-12T10:00:00.000Z')");
  db.run(
    "insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-1', 'shop-12345678', '/repo', 'shop', 'u-1', 0, '2026-11-12T10:00:00.000Z')",
  );
  const addRun = (id: string, command: string) =>
    db.run(
      `insert into runs (id, project_id, machine_id, command, target_kind, wachiman_version, provider, credential, state, stop, cost_usd, started_at, ended_at)
       values (?, 'p-1', 'm-1', ?, 'branch', '2.0.0', 'claude-code', 'subscription', 'complete', 'complete', 0.25, '2026-11-12T10:00:00.000Z', '2026-11-12T10:01:00.000Z')`,
      [id, command],
    );
  addRun("r-local", "local");
  addRun("r-eval", "eval");
  addRun("r-loop", "loop");
  db.close();
  return home;
}

describe("readUsage", () => {
  test("never returns eval rows (they stay local and are never queued for ledger sync)", async () => {
    const home = fixture();
    const loaded = await readUsage(home, { repoKey: "shop-12345678", origin: "git@github.com:acme/shop.git" });
    expect(loaded.machineId).toBe("m-1");
    expect(loaded.runs.map((entry) => entry.run.id)).toEqual(["r-local", "r-loop"]);
    expect(loaded.runs.every((entry) => entry.run.command !== "eval")).toBe(true);
  });
});
