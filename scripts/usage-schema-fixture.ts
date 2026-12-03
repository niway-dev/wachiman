#!/usr/bin/env bun
// When and why to run it: CONTRIBUTING.md, "Pull requests" (the usage log schema).
//   bun scripts/usage-schema-fixture.ts
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const DATABASE = "../src/usage/database.ts";
const FIXTURES = "../src/usage/fixtures.ts";
type Db = { run(sql: string, params?: unknown[]): void; close(): void };
type Line = Record<string, unknown>;
type DatabaseModule = { openDatabase(path: string, options: { busyTimeoutMs: number }): Db; applyLine(db: Db, line: Line): void };
type FixturesModule = { line(over: Record<string, unknown>): Line };

const root = join(import.meta.dir, "..");
const dir = join(root, "test", "fixtures", "usage");

export function lastMigration(lockText: string): string {
  const names = [...lockText.matchAll(/^\s*- name: (\S+)\.sql\s*$/gm)].map((m) => m[1]!);
  if (names.length === 0) throw new Error("no migration in reylo.lock");
  return names.at(-1)!;
}

if (import.meta.main) {
  const name = lastMigration(readFileSync(join(root, "src", "usage", "schema", "reylo.lock"), "utf8"));
  const path = join(dir, `schema-${name}.sqlite`);
  if (existsSync(path)) {
    console.log(`${path} already exists; a fixture is never regenerated.`);
    process.exit(0);
  }
  mkdirSync(dir, { recursive: true });
  const { applyLine, openDatabase } = (await import(DATABASE)) as DatabaseModule;
  const { line } = (await import(FIXTURES)) as FixturesModule;
  const db = openDatabase(path, { busyTimeoutMs: 2000 });
  let done = false;
  try {
    const at = "2026-12-02T10:00:00.000Z";
    applyLine(db, {
      ...line({
        run: { id: "r-1", state: "complete", ended_at: at, cost_usd: 0 },
        call: { id: "c-1", state: "complete", cost_usd: 0.5, cost_known: 1, input_tokens: 1200, output_tokens: 300 },
      }),
      files: [
        { path: "src/a.ts", lines_added: 3, lines_removed: 1, reviewed: 1 },
        { path: "src/b.ts", lines_added: null, lines_removed: null, reviewed: 0 },
      ],
      findings: [{ severity: "Fix", topic: "correctness", count: 2 }],
    });
    applyLine(
      db,
      line({
        run: { id: "r-1", state: "complete", ended_at: at },
        call: { id: "c-2", seq: 2, operation: "verify", state: "complete", cost_usd: 0.25, cost_known: 1 },
      }),
    );
    applyLine(db, {
      ...line({
        run: { id: "r-2", state: "complete", ended_at: at, cost_usd: 1.75, imported: 1, command: "local" },
        call: null,
        project: { id: "p-2", repo_key: "api-87654321", name: "api", upload_id: "u-2" },
      }),
      findings: [{ severity: "Consider", topic: "docs", count: 1 }],
    });
    applyLine(
      db,
      line({
        run: { id: "r-3", state: "failed", ended_at: at, stop: "error" },
        call: { id: "c-3", state: "failed", cost_usd: null, cost_known: 0 },
      }),
    );
    db.run("insert into meta (key, value) values ('notice_shown_at', ?)", [at]);
    db.run("pragma journal_mode = delete");
    db.run("vacuum");
    done = true;
  } finally {
    db.close();
    // A half-written fixture would block the next run, which never regenerates one.
    if (!done) rmSync(path, { force: true });
  }
  for (const extra of ["-wal", "-shm"]) rmSync(`${path}${extra}`, { force: true });
  console.log(`wrote ${path}`);
}
