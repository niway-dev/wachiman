import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "../history/types";
import { repositoryKey, writeRun } from "../history/store";
import { filterRuns, flatten, group, parseStatusArgs, runStatus, toRow, type StatusArgs } from "./command";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-11-10T12:00:00Z");
const args = (over: Partial<StatusArgs> = {}): StatusArgs => ({
  json: false,
  allRepos: false,
  by: "day",
  source: "all",
  refresh: false,
  ...over,
});

/** Illustrative run: only the fields `status` reads are filled in. */
function run(
  repository: ReturnType<typeof repositoryKey>,
  savedAt: string,
  cost: number,
  model: string,
  profile: string,
  credential?: string,
): HistoryRun {
  return {
    format: HISTORY_RUN_FORMAT,
    savedAt,
    engine: { version: "1.10.0" },
    repository,
    ...(credential ? { credential } : {}),
    result: {
      format: profile === "work" ? "wachiman.review-result/2" : "wachiman.review-result/1",
      change: { head: { sha: "a".repeat(40), ref: "feat/x" }, title: "feat/x" },
      provider: {
        label: "L",
        model,
        effort: "high",
        profile: profile === "work" ? "default" : profile,
        ...(profile === "work" ? { account: { name: "work", kind: "managed", rung: "flag" } } : {}),
      },
      execution: { costUsdEstimate: cost, usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
      coverage: { expected: [], reviewed: [], skipped: [] },
      findings: [],
    },
    tracking: [],
    settled: [],
    unknown: 0,
    unknownIds: [],
  } as unknown as HistoryRun;
}

function seeded() {
  const home = mkdtempSync(join(tmpdir(), "wachiman-status-home-"));
  temps.push(home);
  const repo = emptyRepo();
  git(repo, "remote", "add", "origin", "https://github.com/o/alpha.git");
  const key = repositoryKey(repo);
  const root = join(home, "history");
  writeRun(root, run(key, "2026-11-10T08:00:00.000Z", 0.5, "claude-sonnet-5-5", "isolated"));
  writeRun(root, run(key, "2026-11-10T09:00:00.000Z", 0.25, "claude-haiku-5-5", "isolated"));
  writeRun(root, run(key, "2026-11-01T09:00:00.000Z", 1, "claude-sonnet-5-5", "work"));
  return { home, repo, env: { WACHIMAN_HOME: home } as Record<string, string | undefined> };
}

const capture = () => {
  const out: string[] = [];
  return { out, io: { stdout: (t: string) => out.push(t), stderr: () => {}, now: () => NOW, version: "1.10.0" } };
};

describe("parseStatusArgs", () => {
  test("filters and grouping, in both spellings", () => {
    expect(parseStatusArgs(["--since=7d", "--model", "sonnet", "--by", "model", "--json"])).toEqual(
      args({ sinceDays: 7, model: "sonnet", by: "model", json: true }),
    );
  });
  test("rejects a bad value, an unknown option and a conflicting pair", () => {
    expect(() => parseStatusArgs(["--since", "week"])).toThrow(UsageError);
    expect(() => parseStatusArgs(["--by", "hour"])).toThrow(UsageError);
    expect(() => parseStatusArgs(["--nope"])).toThrow(UsageError);
    expect(() => parseStatusArgs(["--repo", "a", "--all-repos"])).toThrow(UsageError);
  });
  test("help", () => expect(parseStatusArgs(["--help"])).toEqual({ help: true }));
});

describe("filter and group", () => {
  const key = { key: "k", name: "alpha", keyedBy: "remote", path: "/p" } as const;
  const runs = [
    flatten(run(key, "2026-11-10T08:00:00.000Z", 0.5, "claude-sonnet-5-5", "isolated")),
    flatten(run(key, "2026-11-10T09:00:00.000Z", 0.25, "claude-haiku-5-5", "isolated")),
    flatten(run(key, "2026-11-01T09:00:00.000Z", 1, "claude-sonnet-5-5", "work")),
  ];
  test("--since keeps the last days only", () => expect(filterRuns(runs, args({ sinceDays: 2 }), NOW)).toHaveLength(2));
  test("--model matches a substring, --profile an exact name", () => {
    expect(filterRuns(runs, args({ model: "haiku" }), NOW)).toHaveLength(1);
    expect(filterRuns(runs, args({ profile: "work" }), NOW)).toHaveLength(1);
  });
  test("by day sums cost per day, newest first", () => {
    expect(group(runs, "day")).toEqual([
      { key: "2026-11-10", runs: 2, costUsdEstimate: 0.75 },
      { key: "2026-11-01", runs: 1, costUsdEstimate: 1 },
    ]);
  });
  test("by model orders by cost and names the effort", () => {
    expect(group(runs, "model").map((g) => g.key)).toEqual(["claude-sonnet-5-5 (high)", "claude-haiku-5-5 (high)"]);
  });
  test("api-key history rows stay billed; old rows default to subscription", () => {
    const apiRun = flatten(run(key, "2026-11-10T08:00:00.000Z", 0.5, "opencode-go/deepseek-v4.1-flash", "isolated", "api-key"));
    const oldRun = flatten(run(key, "2026-11-10T09:00:00.000Z", 0.25, "claude-sonnet-5-5", "isolated"));
    expect(apiRun.credential).toBe("api-key");
    expect(oldRun.credential).toBe("subscription");
    expect(toRow(apiRun).calls[0]?.auth).toBe("api-key");
    expect(toRow(oldRun).calls[0]?.auth).toBe("subscription");
  });
});

describe("runStatus", () => {
  test("an api-key history run is reported as billed, not estimated", () => {
    const home = mkdtempSync(join(tmpdir(), "wachiman-status-api-key-"));
    temps.push(home);
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/alpha.git");
    const key = repositoryKey(repo);
    writeRun(join(home, "history"), run(key, "2026-11-10T08:00:00.000Z", 0.4, "opencode-go/deepseek-v4.1-flash", "isolated", "api-key"));
    const text = capture();
    runStatus(args(), repo, { WACHIMAN_HOME: home }, text.io);
    expect(text.out.join("")).toContain("1 run, $0.40 billed (API key)");
    expect(text.out.join("")).not.toContain("$0.40 estimated");
    const json = capture();
    runStatus(args({ json: true }), repo, { WACHIMAN_HOME: home }, json.io);
    expect(JSON.parse(json.out.join("")).runs[0]).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash",
      credential: "api-key",
    });
  });
  test("a mixed credential is reported as unknown rather than subscription estimated", () => {
    const home = mkdtempSync(join(tmpdir(), "wachiman-status-mixed-"));
    temps.push(home);
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/alpha.git");
    const key = repositoryKey(repo);
    writeRun(join(home, "history"), run(key, "2026-11-10T08:00:00.000Z", 0.25, "opencode-go/deepseek-v4.1-flash", "isolated", "mixed"));
    const text = capture();
    runStatus(args(), repo, { WACHIMAN_HOME: home }, text.io);
    expect(text.out.join("")).toContain("1 run, $0.25 unknown credential");
    expect(text.out.join("")).not.toContain("estimated");
  });
  test("text says what it covers and totals the cost", () => {
    const { repo, env } = seeded();
    const { out, io } = capture();
    expect(runStatus(args(), repo, env, io)).toBe(0);
    const text = out.join("");
    expect(text).toContain("Local runs only");
    expect(text).toContain("3 runs, $1.75 estimated");
    expect(text).toContain("2026-11-10");
  });
  test("--json lists every run with its attributes", () => {
    const { repo, env } = seeded();
    const { out, io } = capture();
    runStatus(args({ json: true, profile: "isolated" }), repo, env, io);
    const doc = JSON.parse(out.join(""));
    expect(doc.format).toBe("wachiman.status/1");
    expect(doc.totals).toEqual({ runs: 2, costUsdEstimate: 0.75 });
    expect(doc.runs[0]).toMatchObject({
      repository: "alpha",
      model: "claude-sonnet-5-5",
      effort: "high",
      profile: "isolated",
      change: "feat/x",
      findings: 0,
    });
  });
  test("no history yet points to --history and doctor; no match says so", () => {
    const home = mkdtempSync(join(tmpdir(), "wachiman-status-empty-"));
    temps.push(home);
    const { out, io } = capture();
    expect(runStatus(args(), emptyRepo(), { WACHIMAN_HOME: home }, io)).toBe(0);
    expect(out.join("")).toContain("wachiman local --history");
    const seed = seeded();
    const second = capture();
    runStatus(args({ model: "opus" }), seed.repo, seed.env, second.io);
    expect(second.out.join("")).toContain("No run matches the filters (3 kept before filtering)");
  });
});

describe("status review regressions", () => {
  test("named account wins over execution profile; old results retain their mode", () => {
    const repository = { key: "alpha-123", name: "alpha", keyedBy: "remote", path: "/p" } as const;
    const named = flatten(run(repository, NOW.toISOString(), 1, "sonnet", "work"));
    const old = flatten(run(repository, NOW.toISOString(), 2, "sonnet", "isolated"));
    expect(named.profile).toBe("work");
    expect(group([named, old], "profile").map((g) => g.key)).toEqual(["isolated", "work"]);
  });
  test.each([0, 7, 30])("retention follows the configured %s days", (days) => {
    const seed = seeded();
    const { out, io } = capture();
    runStatus(args({ json: true }), seed.repo, { ...seed.env, WACHIMAN_HISTORY_DAYS: String(days) }, io);
    expect(JSON.parse(out.join("")).retentionDays).toBe(days);
  });
  test("repository scopes keep identical names separate and reject ambiguous names", () => {
    const seed = seeded();
    const other = emptyRepo();
    git(other, "remote", "add", "origin", "https://github.com/another/alpha.git");
    const key = repositoryKey(other);
    writeRun(join(seed.home, "history"), run(key, "2026-11-10T10:00:00.000Z", 2, "sonnet", "isolated"));
    const all = capture();
    runStatus(args({ json: true, allRepos: true, by: "repo" }), seed.repo, seed.env, all.io);
    const doc = JSON.parse(all.out.join(""));
    expect(doc.filters.scope).toBe("all-repos");
    expect(doc.totals.runs).toBe(4);
    expect(doc.groups).toHaveLength(2);
    expect(doc.groups.map((g) => g.key)).toContain(key.key);
    const selected = capture();
    runStatus(args({ json: true, repo: key.key }), other, seed.env, selected.io);
    expect(JSON.parse(selected.out.join(""))).toMatchObject({
      filters: { scope: "repo", repo: key.key },
      totals: { runs: 1, costUsdEstimate: 2 },
    });
    expect(() => runStatus(args({ repo: "alpha" }), seed.repo, seed.env, capture().io)).toThrow("ambiguous");
    const local = capture();
    runStatus(args({ json: true }), seed.repo, seed.env, local.io);
    expect(JSON.parse(local.out.join(""))).toMatchObject({ filters: { scope: "this-repo" }, totals: { runs: 3 } });
  });
});
