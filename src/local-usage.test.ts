import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalRefs } from "./connectors/local-git";
import type { ReviewInput, ReviewResult } from "./engine";
import { openUsageRun, runEndOf, runStartOf } from "./local-usage";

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
  test("an unknown credential is recorded as unknown", () => {
    expect(runStartOf({ ...base, provider: { name: "claude-code" }, input: input() }).credential).toBe("unknown");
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
