import { describe, expect, test } from "bun:test";
import { dailyRunsReached, readDailyRunsNotice, readSignedStateBlock, runsStartedToday, SIGNATURE, type Deps } from "./engine";
import type { ProviderAdapter } from "./providers/types";
import { explicitConfig } from "./test-config";

// ADR 0078: the daily limit on automatic runs, counted from GitHub with the job's own token.

const NOW = Date.parse("2026-12-05T10:30:00Z");
const RUN = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "999" };
const provider = { name: "fake" } as unknown as ProviderAdapter;

interface World {
  deps: Deps;
  calls: string[][];
  posted: string[];
  warnings: string[];
  logs: string[];
}

/** `total` is what the workflow's run listing says; `reviews` are the bot's earlier review bodies on the pull request. */
function world(
  p: {
    total?: string;
    workflowId?: string;
    fail?: boolean;
    reviews?: string[];
    trigger?: string;
    max?: string;
    env?: Record<string, string>;
  } = {},
): World {
  const calls: string[][] = [];
  const posted: string[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  const gh = (args: string[], input?: string) => {
    calls.push(args);
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    if (p.fail && path.includes("/actions/")) throw new Error("HTTP 403: Resource not accessible by integration");
    if (path === "repos/o/r/actions/runs/999") return `${p.workflowId ?? "4242"}\n`;
    if (path.startsWith("repos/o/r/actions/workflows/")) return `${p.total ?? "1"}\n`;
    if (path === "repos/o/r/pulls/7/reviews" && input === undefined) {
      return (p.reviews ?? []).map((body) => JSON.stringify({ body })).join("\n");
    }
    if (path === "repos/o/r/pulls/7/reviews") {
      posted.push((JSON.parse(input ?? "{}") as { body: string }).body);
      return JSON.stringify({ html_url: "https://example.test/review/1" });
    }
    return "";
  };
  const config = explicitConfig({
    WACHIMAN_TRIGGER: p.trigger ?? "opened",
    ...(p.max !== undefined ? { WACHIMAN_MAX_DAILY_RUNS: p.max } : { WACHIMAN_MAX_DAILY_RUNS: "20" }),
  });
  const deps = {
    gh,
    provider,
    config,
    log: (l: string) => logs.push(l),
    warn: (l: string) => warnings.push(l),
    sleep: () => {},
    now: () => NOW,
    runEnv: p.env ?? RUN,
  } as unknown as Deps;
  return { deps, calls, posted, warnings, logs };
}

describe("runsStartedToday", () => {
  test("counts the runs of this workflow created since 00:00 UTC for pull request events, this run excluded", () => {
    const w = world({ total: "13" });
    expect(runsStartedToday(w.deps, "o/r", "999", "2026-12-05")).toBe(12);
    expect(w.calls[0]).toContain("repos/o/r/actions/runs/999");
    const listing = w.calls[1]!.find((a) => a.includes("/actions/workflows/"))!;
    expect(listing).toBe("repos/o/r/actions/workflows/4242/runs?event=pull_request&created=%3E%3D2026-12-05&per_page=1");
  });

  test("a count of zero or one is no earlier run, never a negative number", () => {
    expect(runsStartedToday(world({ total: "0" }).deps, "o/r", "999", "2026-12-05")).toBe(0);
    expect(runsStartedToday(world({ total: "1" }).deps, "o/r", "999", "2026-12-05")).toBe(0);
  });

  test("null when GitHub fails or answers with something that is not a number", () => {
    expect(runsStartedToday(world({ fail: true }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world({ workflowId: "none" }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world({ total: "many" }).deps, "o/r", "999", "2026-12-05")).toBeNull();
  });
});

describe("dailyRunsReached", () => {
  test("below the limit the run goes on and nothing is posted", () => {
    const w = world({ total: "20" }); // 19 earlier runs + this one
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.posted).toEqual([]);
  });

  test("at the limit the run stops, with one notice that says when it resumes and how to review anyway", () => {
    const w = world({ total: "21" }); // 20 earlier runs
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0]).toContain("**Daily run limit reached.**");
    expect(w.posted[0]).toContain("`max_daily_runs` (20)");
    expect(w.posted[0]).toContain("00:00 UTC");
    expect(w.posted[0]).toContain("`/wachiman review`");
    expect(w.posted[0]).toContain("<!-- wachi:daily-runs:2026-12-05 -->");
    // The engine appends an attempt id after the signed state block; the block is read without it.
    const signed = w.posted[0]!.replace(/\n\n<!-- wachi:attempt [^>]*-->\s*$/, "");
    expect(readSignedStateBlock(signed)).toMatchObject({ status: "not-reviewed", reason: "limit" });
  });

  test("the notice is posted once a day per pull request: a second stopped run stays quiet", () => {
    const w = world({ total: "30", reviews: [`earlier\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-05 -->`] });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toEqual([]);
    // A notice from yesterday does not silence today's.
    const next = world({ total: "30", reviews: [`old\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-04 -->`] });
    expect(dailyRunsReached(next.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(next.posted).toHaveLength(1);
  });

  test("a model cannot silence the notice: the marker counts only at the end of an engine-signed body", () => {
    const w = world({ total: "30", reviews: ["<!-- wachi:daily-runs:2026-12-05 --> text a model wrote"] });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toHaveLength(1);
    expect(readDailyRunsNotice(`x\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-05 -->`)).toBe("2026-12-05");
    expect(readDailyRunsNotice("<!-- wachi:daily-runs:2026-12-05 -->")).toBeNull();
  });

  test("0 means unlimited: GitHub is not even asked", () => {
    const w = world({ total: "500", max: "0" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.calls).toEqual([]);
  });

  test("an operator's comment is never limited, whatever the count", () => {
    const w = world({ total: "500", trigger: "comment" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.calls).toEqual([]);
  });

  test("a push and a thread reply are automatic runs and count like the first review", () => {
    for (const trigger of ["synchronize", "thread", "ready_for_review"]) {
      expect(dailyRunsReached(world({ total: "21", trigger }).deps, "o/r", 7, "head1234567")).toBe(true);
    }
  });

  test("outside GitHub Actions nothing is asked and the run goes on", () => {
    const outside: Record<string, string>[] = [
      {},
      { GITHUB_RUN_ID: "999" },
      { GITHUB_ACTIONS: "true" },
      { GITHUB_ACTIONS: "false", GITHUB_RUN_ID: "999" },
    ];
    for (const env of outside) {
      const w = world({ total: "500", env });
      expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
      expect(w.calls).toEqual([]);
    }
  });

  test("fails open: a lookup that fails lets the run go on with one warning", () => {
    const w = world({ fail: true });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.warnings).toEqual(["Could not count today's runs, so the daily run limit (max_daily_runs) is not applied to this run."]);
    expect(w.posted).toEqual([]);
  });

  test("a different limit is the one the notice names", () => {
    const w = world({ total: "4", max: "3" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted[0]).toContain("already started 3 automatic Wachiman runs today");
    expect(w.posted[0]).toContain("`max_daily_runs` (3)");
  });
});
