import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalRefs } from "./connectors/local-git";
import type { ReviewInput, ReviewResult } from "./engine";
import { runProvider } from "./engine";
import { openUsageRun, prefetchedGit, runEndOf, runStartOf } from "./local-usage";
import type { UsageStore } from "./usage/types.ts";

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const refs = (mode?: LocalRefs["mode"]): LocalRefs => ({
  baseRef: "main",
  baseSha: "b".repeat(40),
  mergeBase: "m".repeat(40),
  headRef: "feat",
  headSha: "h".repeat(40),
  depth: 3,
  ...(mode ? { mode } : {}),
});

const input = (kind: "branch" | "working-tree" = "branch") =>
  ({
    change: { kind, base: { sha: "m".repeat(40), ref: "main" }, head: { sha: "h".repeat(40), ref: "feat" } },
    files: [
      { filename: "src/a.ts", additions: 5, deletions: 1 },
      { filename: "src/b.ts", additions: 2, deletions: 0 },
      { filename: "img.png", additions: 0, deletions: 0 },
    ],
  }) as unknown as ReviewInput;

const provider = { name: "claude-code", auth: "subscription" } as const;
const config = { model: "claude-sonnet-5-5", effort: "high" };

describe("runStartOf", () => {
  const base = { command: "local" as const, repoDir: "/r", config, provider, engineVersion: "1.2.3" };
  test("maps the change and the size facts", () => {
    expect(runStartOf({ ...base, input: input(), refs: refs() })).toMatchObject({
      repoDir: "/r",
      configDir: "/r",
      command: "local",
      targetKind: "branch",
      baseSha: "m".repeat(40),
      headSha: "h".repeat(40),
      branch: "feat",
      commits: 3,
      filesChanged: 3,
      linesAdded: 7,
      linesRemoved: 1,
      wachimanVersion: "1.2.3",
      provider: "claude-code",
      model: "claude-sonnet-5-5",
      effort: "high",
      credential: "subscription",
    });
  });
  test("splits a branch review by how the refs were named, and a working tree is its own kind", () => {
    const kind = (i: ReviewInput, r?: LocalRefs) => runStartOf({ ...base, input: i, refs: r }).targetKind;
    expect(kind(input(), refs({ kind: "commit", rev: "x", merge: false }))).toBe("commit");
    expect(kind(input(), refs({ kind: "from", rev: "x" }))).toBe("range");
    expect(kind(input("working-tree"), refs())).toBe("working-tree");
    expect(kind(input())).toBe("branch");
  });
  test("carries the loop round, and no commit count without refs", () => {
    const start = runStartOf({ ...base, command: "loop", round: 2, input: input() });
    expect(start).toMatchObject({ command: "loop", round: 2 });
    expect(start.commits).toBeUndefined();
  });
  test("a provider with no auth runs on an API key, as the cost lines say", () => {
    expect(runStartOf({ ...base, provider: { name: "codex" }, input: input() }).credential).toBe("api-key");
  });
});

describe("runEndOf", () => {
  const result = {
    execution: { stop: "budget" },
    coverage: { expected: ["src/a.ts", "src/b.ts"], reviewed: ["src/a.ts"], skipped: [{ path: "src/b.ts", reason: "binary" }] },
    findings: [
      { severity: "important", topic: "bug", path: "src/a.ts", title: "SECRET TITLE", body: "SECRET BODY" },
      { severity: "important", topic: "bug", path: "src/a.ts", title: "t", body: "b" },
      { severity: "nit", topic: "style", path: "src/a.ts", title: "t", body: "b" },
    ],
  } as unknown as ReviewResult;
  test("counts files and findings and keeps no finding text", () => {
    const end = runEndOf(result, input(), 0);
    expect(end).toMatchObject({ state: "complete", stop: "budget", findings: 3, filesReviewed: 1, filesSkipped: 1 });
    expect(end.files).toEqual([
      { path: "src/a.ts", lines_added: 5, lines_removed: 1, reviewed: 1 },
      { path: "src/b.ts", lines_added: 2, lines_removed: 0, reviewed: 0 },
    ]);
    expect(end.findingCounts).toEqual([
      { severity: "important", topic: "bug", count: 2 },
      { severity: "nit", topic: "style", count: 1 },
    ]);
    expect(JSON.stringify(end)).not.toContain("SECRET");
  });
  test("a review that exits non-zero is a failed run", () => {
    expect(runEndOf(result, input(), 1).state).toBe("failed");
  });
});

describe("openUsageRun", () => {
  const start = () => runStartOf({ command: "local", repoDir: gitRepo(), config, provider, engineVersion: "1", input: input() });
  function gitRepo() {
    const dir = temp("wachiman-usage-repo-");
    execFileSync("git", ["init", "-q", dir]);
    return dir;
  }

  test("records the run and its calls in the home's usage.sqlite", async () => {
    const home = temp("wachiman-usage-home-");
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {});
    const recorder = usage.begin(start());
    const id = recorder!.beginCall({ operation: "review", label: "batch 1/1", model: "m" });
    recorder!.endCall(id, {
      operation: "review",
      label: "batch 1/1",
      model: "m",
      turns: 2,
      durationMs: 9,
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      costUsd: 0.25,
      terminalReason: "success",
    });
    usage.end({ state: "complete", stop: "complete" });
    usage.close();
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT command, state, cost_usd FROM runs").all()).toEqual([{ command: "local", state: "complete", cost_usd: 0.25 }]);
    expect(db.query("SELECT state, turns, input_tokens FROM calls").all()).toEqual([{ state: "complete", turns: 2, input_tokens: 1 }]);
    db.close();
  });

  test("runId is the id of the row the run was recorded under, and undefined before the run begins", async () => {
    const home = temp("wachiman-usage-home-");
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {});
    expect(usage.runId()).toBeUndefined();
    usage.begin(start());
    const id = usage.runId();
    expect(id).toBeString();
    usage.end({ state: "complete", stop: "complete" });
    usage.close();
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT id FROM runs").all()).toEqual([{ id }]);
    db.close();
  });

  test("with the review's folder, the project is identified from git calls started at the open", async () => {
    const home = temp("wachiman-usage-home-");
    const repoDir = gitRepo();
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", "https://github.com/o/shop.git"]);
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {}, undefined, repoDir);
    execFileSync("git", ["-C", repoDir, "remote", "remove", "origin"]);
    usage.begin({ ...start(), repoDir, configDir: repoDir });
    usage.close();
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT name FROM projects").all()).toEqual([{ name: "shop" }]);
    db.close();
  });

  test("the prefetched runner answers only its own calls in its own folder, and runs the rest", async () => {
    const repoDir = gitRepo();
    const other = gitRepo();
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", "https://github.com/o/shop.git"]);
    execFileSync("git", ["-C", other, "remote", "add", "origin", "https://github.com/o/other.git"]);
    const git = await prefetchedGit(repoDir);
    execFileSync("git", ["-C", repoDir, "remote", "set-url", "origin", "https://github.com/o/moved.git"]);
    const url = (cwd: string) => git(["remote", "get-url", "origin"], { cwd, timeoutMs: 2000 }).stdout.trim();
    expect(url(repoDir)).toBe("https://github.com/o/shop.git");
    expect(url(other)).toBe("https://github.com/o/other.git");
    expect(git(["rev-parse", "--is-inside-work-tree"], { cwd: repoDir, timeoutMs: 2000 }).stdout.trim()).toBe("true");
  });

  test("a prefetch that could not run falls back to running git then", async () => {
    const later = join(temp("wachiman-usage-later-"), "repo");
    const git = await prefetchedGit(later);
    execFileSync("git", ["init", "-q", later]);
    execFileSync("git", ["-C", later, "remote", "add", "origin", "https://github.com/o/later.git"]);
    const answer = git(["remote", "get-url", "origin"], { cwd: later, timeoutMs: 2000 });
    expect({ status: answer.status, url: answer.stdout.trim() }).toEqual({ status: 0, url: "https://github.com/o/later.git" });
  });

  test("a run that was begun and never ended is closed as failed", async () => {
    const home = temp("wachiman-usage-home-");
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {});
    usage.begin(start());
    usage.close();
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT state, stop FROM runs").all()).toEqual([{ state: "failed", stop: "error" }]);
    db.close();
  });

  test("a store that cannot load prints one warning and records nothing", async () => {
    const warnings: string[] = [];
    const usage = await openUsageRun(
      {},
      (line) => warnings.push(line),
      async () => {
        throw new Error("no sqlite");
      },
    );
    expect(usage.begin(start())).toBeUndefined();
    usage.end({});
    usage.close();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("no sqlite");
  });
});

describe("what reaches the usage log from a failure", () => {
  test("a provider error's text, which can quote code, never reaches the database files (AC12)", async () => {
    const home = temp("wachiman-usage-home-");
    const repo = temp("wachiman-usage-repo-");
    execFileSync("git", ["init", "-q", repo]);
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {});
    const recorder = usage.begin(runStartOf({ command: "local", repoDir: repo, config, provider, engineVersion: "1", input: input() }));
    const thrower = {
      name: "claude-code",
      auth: "subscription",
      preflight() {},
      modelLabel: () => "x",
      leaksSecret: () => false,
      run: async () => {
        throw new Error("claude failed: const PRIVATE_SOURCE = 4471;");
      },
    } as const;
    await expect(
      runProvider(
        { provider: thrower, log: () => {}, warn: () => {}, usage: recorder },
        { model: "m", maxTurns: 1, callTimeoutS: 1, trigger: undefined },
        repo,
        { operation: "review", label: "batch 1/1" },
        "p",
        repo,
        1,
      ),
    ).rejects.toThrow("PRIVATE_SOURCE");
    usage.end({ state: "failed", stop: "error" });
    usage.close();
    const bytes = ["usage.sqlite", "usage.sqlite-wal"]
      .map((name) => join(home, name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path).toString("latin1"))
      .join("");
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).not.toContain("PRIVATE_SOURCE");
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT state, terminal_reason, cost_known FROM calls").all()).toEqual([
      { state: "failed", terminal_reason: "no result", cost_known: 0 },
    ]);
    db.close();
  });
});

describe("a store that throws from every method", () => {
  const broken = () => {
    const closed: string[] = [];
    const ended: string[] = [];
    const fail = () => {
      throw new Error("store down");
    };
    const store: UsageStore = {
      beginRun: fail,
      beginCall: fail,
      endCall: fail,
      endRun: () => (ended.push("endRun"), fail()),
      close: () => (closed.push("close"), fail()),
    };
    return { closed, ended, load: async () => ({ openUsageStore: () => store }) };
  };
  const start = () => runStartOf({ command: "local", repoDir: "/r", config, provider, engineVersion: "1", input: input() });

  test("begin, end and close return normally, print at most one warning, and the store is closed", async () => {
    const { closed, load } = broken();
    const warnings: string[] = [];
    const usage = await openUsageRun({}, (line) => warnings.push(line), load);
    expect(() => usage.begin(start())).not.toThrow();
    expect(() =>
      usage.end(
        runEndOf(
          { execution: { stop: "complete" }, coverage: { expected: [], reviewed: [], skipped: [] }, findings: [] } as never,
          input(),
          0,
        ),
      ),
    ).not.toThrow();
    expect(() => usage.close()).not.toThrow();
    expect(closed).toEqual(["close"]);
    expect(warnings.length).toBeLessThanOrEqual(1);
  });

  test("a recorder from a begun run that throws on every call never throws into the engine's path", async () => {
    const { load } = broken();
    const usage = await openUsageRun({}, () => {}, load);
    const recorder = usage.begin(start());
    expect(() => {
      const id = recorder?.beginCall({ operation: "review", label: "l", model: "m" });
      recorder?.endCall(id ?? "x", {
        operation: "review",
        label: "l",
        model: "m",
        turns: 0,
        durationMs: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0,
        terminalReason: "success",
      });
    }).not.toThrow();
  });

  test("a failure of begin leaves the run unbegun, so the final close does not try to end it", async () => {
    const { ended, load } = broken();
    const usage = await openUsageRun({}, () => {}, load);
    expect(usage.begin(start())).toBeUndefined();
    usage.close();
    expect(ended).toEqual([]);
  });
});

describe("the terminal reason the recorder stores", () => {
  const cost = (terminalReason: string) => ({
    operation: "review" as const,
    label: "batch 1/1",
    model: "m",
    turns: 1,
    durationMs: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0.1,
    terminalReason,
  });

  test("a value the adapters know is stored as given, and any other text is stored as error", async () => {
    const home = temp("wachiman-usage-home-");
    const repo = temp("wachiman-usage-repo-");
    execFileSync("git", ["init", "-q", repo]);
    const usage = await openUsageRun({ WACHIMAN_HOME: home }, () => {});
    const recorder = usage.begin(runStartOf({ command: "local", repoDir: repo, config, provider, engineVersion: "1", input: input() }))!;
    for (const reason of ["budget", "const PRIVATE_SOURCE = 4471;", "ran", "failed", "partial"]) {
      recorder.endCall(recorder.beginCall({ operation: "review", label: "l", model: "m" }), cost(reason));
    }
    usage.end({ state: "complete", stop: "complete" });
    usage.close();
    const db = new Database(join(home, "usage.sqlite"), { readonly: true });
    expect(db.query("SELECT terminal_reason FROM calls ORDER BY seq").all()).toEqual([
      { terminal_reason: "budget" },
      { terminal_reason: "error" },
      { terminal_reason: "success" },
      { terminal_reason: "error" },
      { terminal_reason: "partial" },
    ]);
    db.close();
  });
});
