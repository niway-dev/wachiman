import { describe, expect, test } from "bun:test";
import { dailyRunsReached, readDailyRunsNotice, readSignedStateBlock, runsStartedToday, SIGNATURE, type Deps } from "./engine";
import type { ProviderAdapter } from "./providers/types";
import { explicitConfig } from "./test-config";

// The daily run limit (docs/features/spend-limits.md): on automatic runs, counted from GitHub with the job's own token.

const NOW = Date.parse("2026-12-05T10:30:00Z");
const RUN = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "999" };
const provider = { name: "fake" } as unknown as ProviderAdapter;

interface RunRow {
  id: number;
  conclusion: string | null;
}

interface World {
  deps: Deps;
  calls: string[][];
  posted: string[];
  warnings: string[];
  logs: string[];
}

/** `count` prior completed runs plus the current run (id 999), formatted as JSON lines like `gh api --paginate --jq`. */
function completedRuns(count: number, extra: RunRow[] = []): RunRow[] {
  const rows: RunRow[] = Array.from({ length: count }, (_, i) => ({ id: 1000 + i, conclusion: "success" }));
  rows.push({ id: 999, conclusion: null });
  return [...rows, ...extra];
}

function world(
  p: {
    runs?: RunRow[];
    rawRuns?: string;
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
    if (path.startsWith("repos/o/r/actions/workflows/")) {
      if (p.rawRuns !== undefined) return p.rawRuns;
      const rows = p.runs ?? [{ id: 999, conclusion: null }];
      return rows.map((row) => JSON.stringify(row)).join("\n");
    }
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
  test("counts today's pull request runs of this workflow, excluding this run and skipped/cancelled/stale runs", () => {
    const w = world({
      runs: completedRuns(12, [
        { id: 2001, conclusion: "skipped" },
        { id: 2002, conclusion: "cancelled" },
        { id: 2003, conclusion: "stale" },
        { id: 2004, conclusion: null },
        { id: 2005, conclusion: "failure" },
      ]),
    });
    expect(runsStartedToday(w.deps, "o/r", "999", "2026-12-05")).toBe(14);
    expect(w.calls[0]).toContain("repos/o/r/actions/runs/999");
    expect(w.calls[1]).toContain("--paginate");
    const listing = w.calls[1]!.find((a) => a.includes("/actions/workflows/"))!;
    expect(listing).toBe(
      "repos/o/r/actions/workflows/4242/runs?event=pull_request&created=%3E%3D2026-12-05&per_page=100&exclude_pull_requests=true",
    );
  });

  test("deduplicates run IDs seen across pagination boundaries", () => {
    const w = world({
      runs: [
        { id: 999, conclusion: null },
        { id: 1001, conclusion: "success" },
        { id: 1001, conclusion: "success" },
        { id: 1002, conclusion: "success" },
      ],
    });
    expect(runsStartedToday(w.deps, "o/r", "999", "2026-12-05")).toBe(2);
  });

  test("empty listing or only the current run is zero earlier runs", () => {
    expect(runsStartedToday(world({ runs: [] }).deps, "o/r", "999", "2026-12-05")).toBe(0);
    expect(runsStartedToday(world({ runs: [{ id: 999, conclusion: null }] }).deps, "o/r", "999", "2026-12-05")).toBe(0);
  });

  test("null when GitHub fails or answers with malformed data", () => {
    expect(runsStartedToday(world({ fail: true }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world({ workflowId: "none" }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world({ rawRuns: "not-json\n" }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world({ rawRuns: '{"id":"bad","conclusion":"success"}\n' }).deps, "o/r", "999", "2026-12-05")).toBeNull();
    expect(runsStartedToday(world().deps, "o/r", "not-a-number", "2026-12-05")).toBeNull();
  });
});

describe("dailyRunsReached", () => {
  test("below the limit the run goes on and nothing is posted, even when many runs were skipped or cancelled", () => {
    const w = world({
      runs: completedRuns(19, [
        { id: 3001, conclusion: "skipped" },
        { id: 3002, conclusion: "skipped" },
        { id: 3003, conclusion: "cancelled" },
      ]),
    });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.posted).toEqual([]);
  });

  test("at the limit the run stops, with one notice that names the configured limit (not an inflated run count), when it resumes, and how to review anyway", () => {
    const w = world({ runs: completedRuns(35) });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0]).toContain("**Daily run limit reached.**");
    expect(w.posted[0]).toContain("daily limit of 20 automatic Wachiman runs today (UTC) (`max_daily_runs`)");
    expect(w.posted[0]!.split("\n\n")[0]).not.toContain("35");
    expect(w.posted[0]).toContain("00:00 UTC");
    expect(w.posted[0]).toContain("`/wachiman review`");
    expect(w.posted[0]).toContain("<!-- wachi:daily-runs:2026-12-05 -->");
    const signed = w.posted[0]!.replace(/\n\n<!-- wachi:attempt [^>]*-->\s*$/, "");
    expect(readSignedStateBlock(signed)).toMatchObject({ status: "not-reviewed", reason: "limit" });
  });

  test("the notice is posted once a day per pull request: a second stopped run stays quiet", () => {
    const w = world({ runs: completedRuns(30), reviews: [`earlier\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-05 -->`] });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toEqual([]);
    const next = world({ runs: completedRuns(30), reviews: [`old\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-04 -->`] });
    expect(dailyRunsReached(next.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(next.posted).toHaveLength(1);
  });

  test("a model cannot silence the notice: the marker counts only at the end of an engine-signed body", () => {
    const w = world({ runs: completedRuns(30), reviews: ["<!-- wachi:daily-runs:2026-12-05 --> text a model wrote"] });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted).toHaveLength(1);
    expect(readDailyRunsNotice(`x\n\n${SIGNATURE.review}\n\n<!-- wachi:daily-runs:2026-12-05 -->`)).toBe("2026-12-05");
    expect(readDailyRunsNotice("<!-- wachi:daily-runs:2026-12-05 -->")).toBeNull();
  });

  test("0 means unlimited: GitHub is not even asked", () => {
    const w = world({ runs: completedRuns(500), max: "0" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.calls).toEqual([]);
  });

  test("an operator's comment is never limited, whatever the count", () => {
    const w = world({ runs: completedRuns(500), trigger: "comment" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(false);
    expect(w.calls).toEqual([]);
  });

  test("a push and a ready-for-review are limited like the first review", () => {
    for (const trigger of ["synchronize", "ready_for_review"]) {
      expect(dailyRunsReached(world({ runs: completedRuns(20), trigger }).deps, "o/r", 7, "head1234567")).toBe(true);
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
      const w = world({ runs: completedRuns(500), env });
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
    const w = world({ runs: completedRuns(7), max: "3" });
    expect(dailyRunsReached(w.deps, "o/r", 7, "head1234567")).toBe(true);
    expect(w.posted[0]).toContain("daily limit of 3 automatic Wachiman runs today (UTC) (`max_daily_runs`)");
    expect(w.posted[0]!.split("\n\n")[0]).not.toContain("7");
  });
});
