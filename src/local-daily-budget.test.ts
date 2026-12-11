import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ReviewOutput } from "./engine";
import { parseLocalArgs, runLocal } from "./local";
import { spentTodayUsd } from "./local-usage";
import { PINNED_ENV } from "./test-config";
import { todaySpendUsd, utcDayStart } from "./usage/today";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";

// docs/features/spend-limits.md: WACHIMAN_LOCAL_DAILY_BUDGET_USD caps what `wachiman local` may spend per UTC day, read from the usage log.

const NOON = new Date("2026-12-05T12:00:00Z");

const made: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A usage log with the columns the daily read uses; `rows` are [started_at, cost_usd, command]. */
function usageLog(rows: [string, number | null, string?][]): Record<string, string> {
  const home = tmp("wachiman-usage-home-");
  mkdirSync(join(home, ".wachiman"), { recursive: true });
  const db = new Database(join(home, ".wachiman", "usage.sqlite"));
  db.run("create table runs (id text, started_at text not null, cost_usd real, command text)");
  rows.forEach(([at, cost, command], i) =>
    db.run("insert into runs (id, started_at, cost_usd, command) values (?, ?, ?, ?)", [`r${i}`, at, cost, command ?? "local"]),
  );
  db.close();
  return { HOME: home, WACHIMAN_HOME: join(home, ".wachiman") };
}

describe("todaySpendUsd", () => {
  test("sums the cost of the runs that started since 00:00 UTC, over every repository", () => {
    const env = usageLog([
      ["2026-12-04T23:59:59.999Z", 9],
      ["2026-12-05T00:00:00.000Z", 1.25],
      ["2026-12-05T11:00:00.000Z", 0.75],
      ["2026-12-05T11:30:00.000Z", null],
    ]);
    expect(todaySpendUsd(env, NOON)).toBe(2);
  });

  test("counts every command that spends on this machine, not only `local`: the cap is the machine's day, and `loop` and `ask` are never refused by it", () => {
    const env = usageLog([
      ["2026-12-05T01:00:00.000Z", 1, "local"],
      ["2026-12-05T02:00:00.000Z", 2, "loop"],
      ["2026-12-05T03:00:00.000Z", 4, "ask"],
    ]);
    expect(todaySpendUsd(env, NOON)).toBe(7);
  });

  test("no log yet is nothing spent, and a log that cannot be read is unknown", () => {
    expect(todaySpendUsd({ WACHIMAN_HOME: join(tmp("wachiman-empty-"), "none") }, NOON)).toBe(0);
    const broken = tmp("wachiman-broken-");
    writeFileSync(join(broken, "usage.sqlite"), "this is not a database");
    expect(todaySpendUsd({ WACHIMAN_HOME: broken }, NOON)).toBeUndefined();
  });

  test("the day starts at 00:00 UTC", () => {
    expect(utcDayStart(new Date("2026-12-05T23:59:59Z"))).toBe("2026-12-05T00:00:00.000Z");
    expect(utcDayStart(new Date("2026-12-06T00:00:00Z"))).toBe("2026-12-06T00:00:00.000Z");
  });

  test("spentTodayUsd reads the log and never throws", async () => {
    expect(await spentTodayUsd(usageLog([["2026-12-05T01:00:00.000Z", 3]]), NOON)).toBe(3);
    const broken = tmp("wachiman-broken-");
    writeFileSync(join(broken, "usage.sqlite"), "this is not a database");
    expect(await spentTodayUsd({ WACHIMAN_HOME: broken }, NOON)).toBeUndefined();
  });
});

describe("wachiman local with WACHIMAN_LOCAL_DAILY_BUDGET_USD", () => {
  function branchRepo(): string {
    const dir = tmp("wachiman-daily-repo-");
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feat/x");
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    git("add", ".");
    git("commit", "-q", "-m", "change");
    return dir;
  }

  class Provider implements ProviderAdapter {
    readonly name = "claude-code";
    readonly requests: ProviderRequest[] = [];
    preflight() {}
    modelLabel() {
      return "Fake";
    }
    leaksSecret() {
      return false;
    }
    async run(request: ProviderRequest): Promise<ProviderResult> {
      this.requests.push(request);
      const files = [...(requestPromptText(request).split("This part holds")[1] ?? "").matchAll(/^- (\S+) \+/gm)].map((m) => m[1]!);
      const structuredOutput: ReviewOutput = {
        files_reviewed: files,
        files_skipped: [],
        findings: [],
        thread_replies: [],
        summary: "ok",
      };
      return { costUsd: 0.05, turns: 1, durationMs: 5, terminalReason: "success", isError: false, raw: {}, structuredOutput };
    }
  }

  const okSpawn = () => ({ status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), stderr: "", error: undefined });

  async function run(extra: Record<string, string>, spent: number | undefined, onRead?: () => void) {
    const repoDir = branchRepo();
    const home = tmp("wachiman-daily-home-");
    const env = { HOME: home, WACHIMAN_HOME: join(home, ".wachiman"), WACHIMAN_TELEMETRY: "0", ...PINNED_ENV, ...extra };
    const err: string[] = [];
    const provider = new Provider();
    const code = await runLocal(
      parseLocalArgs(["--base", "main"]),
      repoDir,
      env,
      { stdout: () => {}, stderr: (l: string) => err.push(l), engineVersion: "test" },
      {
        spawn: okSpawn,
        getProvider: () => provider,
        spentToday: async () => {
          onRead?.();
          return spent;
        },
      },
    );
    return { code, provider, stderr: err.join("\n") };
  }

  test("unset: no limit, and the usage log is not even read", async () => {
    let read = false;
    const r = await run({}, 99, () => {
      read = true;
    });
    expect(r.code).toBe(0);
    expect(read).toBe(false);
    expect(r.provider.requests.length).toBeGreaterThan(0);
  }, 30_000);

  test("spent at or over the budget: exit 3 before any call", async () => {
    for (const spent of [5, 7.4]) {
      const r = await run({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: "5" }, spent);
      expect(r.code).toBe(3);
      expect(r.provider.requests).toHaveLength(0);
      expect(r.stderr).toContain("WACHIMAN_LOCAL_DAILY_BUDGET_USD");
    }
  }, 30_000);

  test("under the budget: the review runs", async () => {
    const r = await run({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: "5" }, 1.5);
    expect(r.code).toBe(0);
    expect(r.provider.requests.length).toBeGreaterThan(0);
    expect(r.stderr).toContain("1.50");
  }, 30_000);

  test("a log that cannot be read warns and reviews anyway", async () => {
    const r = await run({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: "5" }, undefined);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("WACHIMAN_LOCAL_DAILY_BUDGET_USD");
    expect(r.provider.requests.length).toBeGreaterThan(0);
  }, 30_000);
});
