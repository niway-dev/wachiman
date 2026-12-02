import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_RESULT_V2 } from "../formats";
import { historyRoot, writeRun } from "../history/store";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "../history/types";
import { forgetUsage, importHistory } from "./admin.ts";
import { openDatabase, applyLine } from "./database.ts";
import { line } from "./fixtures.ts";
import { spillDir } from "./spill.ts";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-usage-admin-"));
  temps.push(dir);
  return dir;
};
const query = (dir: string, sql: string) => {
  const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
  try {
    return db.query(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

const historyRun = (savedAt: string, key = "shop-12345678", over: Record<string, unknown> = {}): HistoryRun =>
  ({
    format: HISTORY_RUN_FORMAT,
    savedAt,
    engine: { version: "1.2.3" },
    repository: { key, name: "shop", keyedBy: "remote", remote: "https://github.com/o/shop", path: "/x" },
    result: {
      format: REVIEW_RESULT_V2,
      change: { kind: "branch", head: { sha: "1a2b3c4d5e6f".padEnd(40, "0"), ref: "main" }, base: { sha: "b".repeat(40) } },
      provider: { label: "claude-code", model: "opus", effort: "high", profile: "default" },
      coverage: { reviewed: ["a.ts"], expected: ["a.ts", "b.ts"], skipped: [{ path: "b.ts", reason: "x" }] },
      findings: [
        { severity: "important", topic: "bug" },
        { severity: "important", topic: "bug" },
      ],
      execution: { costUsdEstimate: 0.5, durationMs: 1000, stop: "done" },
      ...over,
    },
    tracking: [],
    settled: [],
    unknown: 0,
    unknownIds: [],
  }) as unknown as HistoryRun;

const NOW = () => new Date("2026-12-02T10:00:00.000Z");

describe("usage import (AC10)", () => {
  test("inserts each run file once with imported = 1 and credential unknown, and a second run inserts nothing", () => {
    const dir = home();
    const root = historyRoot(dir);
    writeRun(root, historyRun("2026-11-01T10:00:00.000Z"));
    writeRun(root, historyRun("2026-11-02T10:00:00.000Z", "other-87654321"));
    const first = importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW });
    expect(first).toEqual({ imported: 2, skipped: 0 });
    const rows = query(
      dir,
      "select imported, credential, state, command, cost_usd, findings, files_reviewed, files_skipped, model, provider, head_sha, target_kind, started_at from runs order by started_at",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      imported: 1,
      credential: "unknown",
      state: "complete",
      cost_usd: 0.5,
      findings: 2,
      files_reviewed: 1,
      files_skipped: 1,
      model: "opus",
      target_kind: "branch",
    });
    expect(query(dir, "select count(*) as n from projects")).toEqual([{ n: 2 }]);
    expect(query(dir, "select count(*) as n from run_files")).toEqual([{ n: 4 }]);
    expect(query(dir, "select severity, topic, count from run_findings limit 1")).toEqual([
      { severity: "important", topic: "bug", count: 2 },
    ]);

    const second = importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW });
    expect(second).toEqual({ imported: 0, skipped: 2 });
    expect(query(dir, "select count(*) as n from runs")).toEqual([{ n: 2 }]);
  });

  test("a run file that lacks fields still imports, with those left empty", () => {
    const dir = home();
    writeRun(historyRoot(dir), historyRun("2026-11-01T10:00:00.000Z", "shop-12345678", { provider: undefined, execution: undefined }));
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW }).imported).toBe(1);
    expect(query(dir, "select model, effort, profile, cost_usd from runs")).toEqual([
      { model: null, effort: null, profile: null, cost_usd: 0 },
    ]);
  });

  test("with no history it creates a database and imports nothing", () => {
    const dir = home();
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toEqual({ imported: 0, skipped: 0 });
  });
});

const seed = (dir: string, repoKey: string, root: string, id: string) => {
  const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 500 });
  applyLine(db, {
    ...line({
      project: { id: `p-${id}`, repo_key: repoKey, root, upload_id: `u-${id}` },
      run: { id: `r-${id}`, project_id: `p-${id}`, state: "complete" },
      call: { id: `c-${id}`, run_id: `r-${id}` },
    }),
    files: [{ path: "a.ts", lines_added: 1, lines_removed: 0, reviewed: 1 }],
    findings: [{ severity: "important", topic: "bug", count: 1 }],
  });
  db.close();
};

describe("usage forget (AC11)", () => {
  test("deletes every project row of the repository, whatever its root, with runs, calls, files and findings, and keeps other repositories", () => {
    const dir = home();
    seed(dir, "shop-12345678", "", "1");
    seed(dir, "shop-12345678", "apps/web", "2");
    seed(dir, "other-87654321", "", "3");
    const out = forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(out.runs).toBe(2);
    expect(out.projects).toBe(2);
    expect(query(dir, "select repo_key from projects")).toEqual([{ repo_key: "other-87654321" }]);
    expect(query(dir, "select id from runs")).toEqual([{ id: "r-3" }]);
    for (const table of ["calls", "run_files", "run_findings"])
      expect(query(dir, `select count(*) as n from ${table}`)).toEqual([{ n: 1 }]);
  });

  test("--all (no key) deletes every usage row", () => {
    const dir = home();
    seed(dir, "shop-12345678", "", "1");
    seed(dir, "other-87654321", "", "3");
    forgetUsage({ WACHIMAN_HOME: dir }, undefined);
    for (const table of ["projects", "runs", "calls", "run_files", "run_findings"])
      expect(query(dir, `select count(*) as n from ${table}`)).toEqual([{ n: 0 }]);
  });

  test("does not create usage.sqlite when it does not exist", () => {
    const dir = home();
    expect(forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678")).toMatchObject({ runs: 0, projects: 0 });
    expect(forgetUsage({ WACHIMAN_HOME: dir }, undefined)).toMatchObject({ runs: 0, projects: 0 });
    expect(existsSync(join(dir, "usage.sqlite"))).toBe(false);
  });

  test("names a database set aside as damaged and does not delete it", () => {
    const dir = home();
    seed(dir, "shop-12345678", "", "1");
    const aside = join(dir, "usage.sqlite.damaged-2026-12-01");
    writeFileSync(aside, "junk");
    const out = forgetUsage({ WACHIMAN_HOME: dir }, undefined);
    expect(out.damaged).toEqual([aside]);
    expect(existsSync(aside)).toBe(true);
  });

  test("fails loudly when the database cannot be opened", () => {
    const dir = home();
    writeFileSync(join(dir, "usage.sqlite"), "this is not a database file at all, just text".repeat(50));
    expect(() => forgetUsage({ WACHIMAN_HOME: dir }, undefined)).toThrow();
    expect(readFileSync(join(dir, "usage.sqlite"), "utf8")).toContain("not a database");
    expect(readdirSync(dir).some((n) => n.includes("damaged"))).toBe(false);
  });

  test("removes spill lines of the repository, keeps the other repository's, and removes rejected.jsonl", () => {
    const dir = home();
    mkdirSync(spillDir(dir), { recursive: true });
    const mine = JSON.stringify(line({ project: { repo_key: "shop-12345678" } }));
    const theirs = JSON.stringify(line({ project: { repo_key: "other-87654321" } }));
    writeFileSync(join(spillDir(dir), "1-00000000-0000-0000-0000-000000000001.jsonl"), `${mine}\n`);
    writeFileSync(join(spillDir(dir), "2-00000000-0000-0000-0000-000000000002.jsonl"), `${mine}\n${theirs}\n`);
    writeFileSync(join(spillDir(dir), "rejected.jsonl"), "x\n");
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(readdirSync(spillDir(dir)).sort()).toEqual(["2-00000000-0000-0000-0000-000000000002.jsonl"]);
    expect(readFileSync(join(spillDir(dir), "2-00000000-0000-0000-0000-000000000002.jsonl"), "utf8")).toBe(`${theirs}\n`);
  });
});
