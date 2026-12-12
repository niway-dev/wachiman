import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_RESULT_V2 } from "../formats";
import { historyRoot, writeRun } from "../history/store";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "../history/types";
import { finishForget, forgetUsage, ForgetRunning, importHistory } from "./admin.ts";
import { openDatabase, applyLine } from "./database.ts";
import { line } from "./fixtures.ts";
import { importSpill, newProcessState, spillDir } from "./spill.ts";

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
    expect(first).toEqual({ imported: 2, skipped: 0, invalid: 0, interrupted: false });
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
    expect(second).toEqual({ imported: 0, skipped: 2, invalid: 0, interrupted: false });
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

  test("a record that cannot be mapped is skipped, counted and named; the one after it still imports, and so does every later import", () => {
    const dir = home();
    const root = historyRoot(dir);
    const bad = writeRun(root, historyRun("2026-11-01T10:00:00.000Z", "shop-12345678", { findings: [null] }));
    writeRun(root, historyRun("2026-11-02T10:00:00.000Z"));
    const warnings: string[] = [];
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: (l) => warnings.push(l), now: NOW })).toEqual({
      imported: 1,
      skipped: 0,
      invalid: 1,
      interrupted: false,
    });
    expect(warnings.some((w) => w.includes(bad))).toBe(true);
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toEqual({
      imported: 0,
      skipped: 1,
      invalid: 1,
      interrupted: false,
    });
  });

  test("with no history it creates a database and imports nothing", () => {
    const dir = home();
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toEqual({
      imported: 0,
      skipped: 0,
      invalid: 0,
      interrupted: false,
    });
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

  test("applies every spill file, so the other repository's lines reach the database and the forgotten one's do not, and removes rejected.jsonl", () => {
    const dir = home();
    mkdirSync(spillDir(dir), { recursive: true });
    const row = (repo: string, id: string) =>
      JSON.stringify(
        line({
          project: { id: `p-${id}`, repo_key: repo, upload_id: `u-${id}` },
          run: { id: `r-${id}`, project_id: `p-${id}`, state: "complete" },
          call: null,
        }),
      );
    writeFileSync(join(spillDir(dir), "1-00000000-0000-0000-0000-000000000001.jsonl"), `${row("shop-12345678", "m")}\n`);
    writeFileSync(
      join(spillDir(dir), "2-00000000-0000-0000-0000-000000000002.jsonl"),
      `${row("shop-12345678", "m2")}\n${row("other-87654321", "o")}\n`,
    );
    writeFileSync(join(spillDir(dir), "rejected.jsonl"), "x\n");
    const out = forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(out.spillFiles).toBe(2);
    expect(readdirSync(spillDir(dir))).toEqual([]);
    expect(query(dir, "select id from runs")).toEqual([{ id: "r-o" }]);
  });
});

describe("forget against live writers and importers", () => {
  const A = "1-00000000-0000-0000-0000-000000000001";
  const spillLine = (repo: string, id: string) =>
    JSON.stringify(
      line({
        project: { id: `p-${id}`, repo_key: repo, upload_id: `u-${id}` },
        run: { id: `r-${id}`, project_id: `p-${id}`, state: "complete" },
        call: null,
      }),
    );

  test("a line appended to a spill file after forget began is kept, with the other repository's lines", () => {
    const dir = home();
    seed(dir, "keep-11111111", "", "k");
    mkdirSync(spillDir(dir), { recursive: true });
    const file = join(spillDir(dir), `${A}.jsonl`);
    writeFileSync(file, `${spillLine("shop-12345678", "m")}\n${spillLine("other-87654321", "o")}\n`);
    const late = spillLine("other-87654321", "late");
    // Usage log record, "Forget".
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678", { afterClaim: (plain) => appendFileSync(plain, `${late}\n`) });
    const stored = new Set<string>();
    const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
    for (const r of db.query("select id from runs").all() as { id: string }[]) stored.add(r.id);
    db.close();
    const left = existsSync(spillDir(dir))
      ? readdirSync(spillDir(dir)).flatMap((n) => readFileSync(join(spillDir(dir), n), "utf8").split("\n"))
      : [];
    expect(stored.has("r-o") || left.includes(spillLine("other-87654321", "o"))).toBe(true);
    expect(stored.has("r-late") || left.includes(late)).toBe(true);
    expect(stored.has("r-m")).toBe(false);
  });

  test("an importer that read its claimed file before forget cannot bring the forgotten project back", () => {
    const dir = home();
    seed(dir, "keep-11111111", "", "k");
    mkdirSync(spillDir(dir), { recursive: true });
    const claimed = join(spillDir(dir), `${A}.jsonl.00000000-0000-0000-0000-0000000000aa.importing`);
    writeFileSync(claimed, `${spillLine("shop-12345678", "m")}\n`);
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(claimed, old, old);
    const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 500 });
    let paused = false;
    importSpill(db, dir, newProcessState(), {
      now: new Date("2026-12-02T10:00:00Z"),
      isAlive: () => false,
      beforeLine: () => {
        if (paused) return;
        paused = true;
        forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
      },
    });
    db.close();
    expect(query(dir, "select repo_key from projects order by repo_key")).toEqual([{ repo_key: "keep-11111111" }]);
    expect(existsSync(claimed)).toBe(false);
  });

  test("an importer that was paused after one file does not apply a second file once forget ran", () => {
    const dir = home();
    seed(dir, "keep-11111111", "", "k");
    mkdirSync(spillDir(dir), { recursive: true });
    const old = new Date("2026-01-01T00:00:00Z");
    const first = join(spillDir(dir), `${A}.jsonl.00000000-0000-0000-0000-0000000000aa.importing`);
    const second = join(spillDir(dir), `2-00000000-0000-0000-0000-000000000002.jsonl.00000000-0000-0000-0000-0000000000bb.importing`);
    writeFileSync(first, `${spillLine("shop-12345678", "m1")}\n`);
    writeFileSync(second, `${spillLine("shop-12345678", "m")}\n`);
    utimesSync(first, old, old);
    utimesSync(second, old, old);
    const db = openDatabase(join(dir, "usage.sqlite"), { busyTimeoutMs: 500 });
    let lines = 0;
    importSpill(db, dir, newProcessState(), {
      now: new Date("2026-12-02T10:00:00Z"),
      isAlive: () => false,
      beforeLine: () => {
        if (lines++ > 0) return;
        forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
        for (const file of [first, second]) {
          writeFileSync(file, `${spillLine("shop-12345678", "m")}\n`);
          utimesSync(file, old, old);
        }
      },
    });
    db.close();
    expect(query(dir, "select repo_key from projects order by repo_key")).toEqual([{ repo_key: "keep-11111111" }]);
  });

  test("an import paused after it read the history cannot undo a forget that ran meanwhile", () => {
    const dir = home();
    const root = historyRoot(dir);
    writeRun(root, historyRun("2026-11-01T10:00:00.000Z"));
    writeRun(root, historyRun("2026-11-02T10:00:00.000Z"));
    let paused = false;
    const result = importHistory(
      { WACHIMAN_HOME: dir },
      {
        warn: () => {},
        now: NOW,
        beforeApply: () => {
          if (paused) return;
          paused = true;
          forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
        },
      },
    );
    expect(query(dir, "select count(*) as n from runs")).toEqual([{ n: 0 }]);
    expect(result).toMatchObject({ imported: 0, interrupted: true });
  });
});

describe("an import that starts while forget is deleting run files", () => {
  const seeded = () => {
    const dir = home();
    writeRun(historyRoot(dir), historyRun("2026-11-01T10:00:00.000Z"));
    importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW });
    return dir;
  };

  test("cannot bring the forgotten project back (forget paused after its row delete)", () => {
    const dir = seeded();
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(() => importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toThrow(ForgetRunning);
    expect(query(dir, "select count(*) as n from projects")).toEqual([{ n: 0 }]);
    expect(query(dir, "select count(*) as n from runs")).toEqual([{ n: 0 }]);
  });

  test("is allowed again once forget finished, and the marker row is gone", () => {
    const dir = seeded();
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    finishForget({ WACHIMAN_HOME: dir }, "shop-12345678");
    const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
    expect(db.query("select count(*) as n from meta where key = 'forget_in_progress'").get()).toEqual({ n: 0 });
    db.close();
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toMatchObject({ imported: 1 });
  });

  test("a marker left by a failed forget blocks import until a forget succeeds", () => {
    const dir = seeded();
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678", { repoPath: "/work/shop" });
    const blocked = () => {
      try {
        importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW });
      } catch (error) {
        return error;
      }
    };
    expect(blocked()).toMatchObject({ pending: { all: false, repos: [{ key: "shop-12345678", path: "/work/shop" }] } });
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(blocked()).toBeInstanceOf(ForgetRunning);
    finishForget({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(blocked()).toBeUndefined();
  });

  test.each([
    ["an old pid marker", JSON.stringify({ pid: 1, at: "x" })],
    ["a marker with no scope", JSON.stringify({ all: false, repos: [] })],
    ["a marker with a bare key", JSON.stringify({ all: false, repos: ["shop-12345678"] })],
    ["a marker that is not JSON", "garbage"],
  ])("%s blocks as --all", (_name, value) => {
    const dir = seeded();
    const db = new Database(join(dir, "usage.sqlite"));
    db.run("insert or replace into meta (key, value) values ('forget_in_progress', ?)", [value]);
    db.close();
    try {
      importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW });
      throw new Error("import was not blocked");
    } catch (error) {
      expect(error).toMatchObject({ pending: { all: true, repos: [] } });
    }
  });

  test("forget reports whether it set a marker", () => {
    const dir = seeded();
    expect(forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678")).toMatchObject({ markerSet: true });
    expect(forgetUsage({ WACHIMAN_HOME: home() }, "shop-12345678")).toMatchObject({ markerSet: false });
  });

  test("a finished forget of another repository does not clear what an unfinished one left", () => {
    const dir = seeded();
    forgetUsage({ WACHIMAN_HOME: dir }, "shop-12345678");
    forgetUsage({ WACHIMAN_HOME: dir }, "other-87654321");
    finishForget({ WACHIMAN_HOME: dir }, "other-87654321");
    expect(() => importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toThrow(ForgetRunning);
    finishForget({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toMatchObject({ imported: 1 });
  });

  test("an unfinished --all is only cleared by a finished --all", () => {
    const dir = seeded();
    forgetUsage({ WACHIMAN_HOME: dir }, undefined);
    finishForget({ WACHIMAN_HOME: dir }, "shop-12345678");
    expect(() => importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toThrow(ForgetRunning);
    finishForget({ WACHIMAN_HOME: dir }, undefined);
    expect(importHistory({ WACHIMAN_HOME: dir }, { warn: () => {}, now: NOW })).toMatchObject({ imported: 1 });
  });

  test("a marker that appears after the start check stops the import inside the line's transaction", () => {
    const dir = home();
    writeRun(historyRoot(dir), historyRun("2026-11-01T10:00:00.000Z"));
    const result = importHistory(
      { WACHIMAN_HOME: dir },
      {
        warn: () => {},
        now: NOW,
        beforeApply: () => {
          const db = new Database(join(dir, "usage.sqlite"));
          db.run("insert into meta (key, value) values ('forget_in_progress', ?)", [JSON.stringify({ all: true, repos: [] })]);
          db.close();
        },
      },
    );
    expect(result).toMatchObject({ imported: 0, interrupted: true });
    expect(query(dir, "select count(*) as n from runs")).toEqual([{ n: 0 }]);
  });
});
