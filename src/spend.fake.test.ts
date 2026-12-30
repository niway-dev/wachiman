import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GhError,
  LedgerStopped,
  SpendLimitReached,
  SIGNATURE,
  answer,
  comment,
  limitFooter,
  marker,
  readAutoCost,
  readLimitNotice,
  readSignedStateBlock,
  review,
  reviewMetricsOf,
  threadReplies,
  type Deps,
  type GhFn,
  type RawThread,
  type ReviewOutput,
  LEDGER_BYPASSED_FOOTER,
  LEDGER_FORCED_FOOTER,
  LEDGER_NOT_COUNTED_NOTE,
} from "./engine";
import type { CallCost } from "./cost";
import { parseModel } from "./precision";
import { readCurlConfig } from "./fixtures/curl-config";
import { JOB_KEY_PATTERN, engineJobKey, readReceipt, type CurlFn } from "./ledger";
import type { ProviderAdapter, ProviderAuth, ProviderRequest, ProviderResult } from "./providers/types";
import { explicitConfig } from "./test-config";

// The engine reserves from the spend ledger before a run and settles after it. The ledger is a
// fake `curl`; the model is a fake provider. Both write to one event log, so the tests can assert
// the order of the calls.
//
// No golden prompts here: this feature changes no prompt (the ledger only decides the budget),
// and the prompts a fake run sends are already pinned by `ceiling.fake` and `threads.fake`.
// Recording a third copy would pin the same bytes again and add a fixture to keep in sync.

const HEAD = "head1234567";
const FILE = { filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" };
const LEDGER = "https://ledger.test";
const HOSTED = "https://ledger.wachiman-api.dev";
const DAY = "2026-11-06";
const WEEK = "2026-11-02";

const out = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  files_reviewed: ["a.ts"],
  files_skipped: [],
  findings: [],
  contracts: [],
  thread_replies: [],
  summary: "ok",
  ...over,
});

type Step = (request: ProviderRequest) => Partial<ProviderResult>;

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  auth: ProviderAuth | undefined;
  constructor(
    private readonly script: Step[],
    private readonly events: string[],
  ) {}
  preflight() {}
  modelLabel() {
    return "Fake Model";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.events.push("model");
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error("the fake provider has no answer left");
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

interface LedgerOpts {
  /** The answer to `/v1/reserve`; default grants what was wanted. */
  reserve?: (wanted: number) => { status: number; body: unknown; raw?: boolean };
  /** Make the id-token request fail: `true` is GitHub's endpoint answering 403, a number is that status. */
  noToken?: boolean | number;
  /** After the reserve, every `gh` call whose arguments contain this text fails with a 502. */
  failAfterReserve?: string;
  /** Make every curl call fail at the network level. */
  down?: boolean;
  /** Reserve works, then the ledger goes away: settle fails at the network level. */
  downAfterReserve?: boolean;
  /** `/v1/record` answers 503. */
  recordFails?: boolean;
}

/** A fake `curl` for GitHub's token endpoint and the ledger; `events` and the bodies sent are what it saw. */
function fakeLedger(events: string[], opts: LedgerOpts = {}) {
  const reserves: Record<string, unknown>[] = [];
  const settles: Record<string, unknown>[] = [];
  const records: Record<string, unknown>[] = [];
  const urls: string[] = [];
  let reserved = false;
  const curl: CurlFn = (args, stdin) => {
    urls.push(args[args.length - 1]!);
    if (opts.down) return { status: 7, stdout: "", stderr: "could not connect" };
    const url = args[args.length - 1]!;
    // The engine keeps every secret and payload out of argv: a call that carries one there is a defect.
    expect(args.join("\n")).not.toMatch(/Bearer|wantedUsd|reservationId|spentUsd/);
    const sent = readCurlConfig(stdin).data;
    const data = sent === undefined ? undefined : (JSON.parse(sent) as Record<string, unknown>);
    const reply = (status: number, body: unknown) => ({ status: 0, stdout: `${JSON.stringify(body)}\n${status}`, stderr: "" });
    if (url.startsWith("https://tokens.test/")) {
      events.push("token");
      return opts.noToken ? reply(typeof opts.noToken === "number" ? opts.noToken : 403, {}) : reply(200, { value: "jwt" });
    }
    if (url === `${LEDGER}/v1/reserve` || url === `${HOSTED}/v1/reserve`) {
      events.push("reserve");
      reserves.push(data!);
      const wanted = data!.wantedUsd as number;
      const answered = opts.reserve?.(wanted) ?? {
        status: 200,
        body: {
          reservationId: "res-1",
          grantedUsd: wanted,
          accountLeftUsd: 10,
          repositoryLeftUsd: null,
          day: DAY,
          week: WEEK,
          weekLeftUsd: null,
        },
      };
      reserved = answered.status === 200;
      // `raw` sends the body as is (a firewall page, an empty body) instead of as JSON.
      return answered.raw
        ? { status: 0, stdout: `${String(answered.body)}\n${answered.status}`, stderr: "" }
        : reply(answered.status, answered.body);
    }
    if (url === `${LEDGER}/v1/settle`) {
      events.push("settle");
      settles.push(data!);
      if (opts.downAfterReserve && reserved) return { status: 28, stdout: "", stderr: "timed out" };
      return reply(200, {
        receipt: { account: "acme", repository: "o/r", run_id: "1", usd: data!.spentUsd, day: DAY },
        signature: "c2lnbmF0dXJl",
      });
    }
    if (url === `${LEDGER}/v1/record`) {
      events.push("record");
      records.push(data!);
      if (opts.recordFails) return reply(503, {});
      return reply(200, { id: "rec-1", day: DAY, week: WEEK });
    }
    throw new Error(`unexpected curl call: ${args.join(" ")}`);
  };
  return { curl, reserves, settles, records, urls };
}

const TOKEN_ENV = {
  GITHUB_ACTIONS: "true",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://tokens.test/token?api=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
};

interface Opts {
  env?: Record<string, string>;
  reviews?: string[];
  script?: Step[];
  ledger?: LedgerOpts;
  threads?: RawThread[];
  /** Whether the head was already reviewed (the thread run needs it). */
  reviewedAt?: string;
  /** What pays for the model calls: unset is an API key. */
  auth?: ProviderAuth;
}

/** A pull request with one file; POSTed reviews, replies and comments are collected. */
function setup(opts: Opts = {}) {
  const events: string[] = [];
  const reviews = [...(opts.reviews ?? [])];
  if (opts.reviewedAt) reviews.push(`👮 review\n\n<sub>m · $0.20</sub>\n\n${SIGNATURE.review}\n\n${marker(opts.reviewedAt)}`);
  const posted: string[] = [];
  const replies: string[] = [];
  const comments: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "head-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join("\n"));
  const gh: GhFn = (args, input) => {
    const line = args.join(" ");
    if (line.includes("/contents/")) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
    if (line.startsWith("pr view") && line.includes("headRefOid,title")) {
      return JSON.stringify({ headRefOid: HEAD, title: "t", body: "b", author: { login: "u" } });
    }
    if (line.startsWith("pr view") && line.includes("headRefOid")) return JSON.stringify({ headRefOid: HEAD });
    if (line.startsWith("pr view")) return JSON.stringify({ title: "t", body: "b", author: { login: "u" }, files: [] });
    if (line.startsWith("pr diff")) return "diff";
    if (line.startsWith("pr comment")) {
      if ((input ?? "").includes("wachi:size-gate")) events.push("comment");
      comments.push(input ?? "");
      return "{}";
    }
    // The room gate lists the bot's comments to find its own earlier skip comment: there is none.
    if (line.includes("/issues/7/comments")) return "";
    if (line.includes("/pulls/7/files")) return JSON.stringify(FILE);
    if (line.includes("/pulls/7/reviews") && !args.includes("POST"))
      return reviews.map((body) => JSON.stringify({ body, submitted_at: "2026-11-06T00:00:00Z" })).join("\n");
    if (line.includes("/pulls/7/comments") && !args.includes("POST")) return "";
    if (line.includes("-X POST repos/o/r/pulls/7/reviews")) {
      const body = JSON.parse(input ?? "{}").body as string;
      posted.push(body);
      reviews.push(body);
      return "{}";
    }
    const reply = line.match(/-X POST repos\/o\/r\/pulls\/7\/comments\/\d+\/replies -f body=([\s\S]*)$/);
    if (reply) {
      replies.push(reply[1]!);
      return "{}";
    }
    if (line.startsWith("api repos/o/r/pulls/7 ")) return "b".repeat(40);
    if (line.startsWith("api graphql"))
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: opts.threads ?? [] } } } } });
    throw new Error(`unexpected gh call: ${line}`);
  };
  const fake = fakeLedger(events, opts.ledger);
  const provider = new FakeProvider(opts.script ?? [() => ({ costUsd: 0.1, structuredOutput: out() })], events);
  if (opts.auth) provider.auth = opts.auth;
  const logs: string[] = [];
  const costs: CallCost[] = [];
  const notes: string[] = [];
  const failing = opts.ledger?.failAfterReserve;
  const guarded: GhFn = (args, input) => {
    if (failing && events.includes("reserve") && args.join(" ").includes(failing))
      throw new GhError("gh: Bad Gateway (HTTP 502)", 502, "Bad Gateway");
    return gh(args, input);
  };
  const deps: Deps = {
    gh: guarded,
    provider,
    config: explicitConfig({ WACHIMAN_MODEL: "claude-sonnet-5-5", WACHIMAN_OPERATOR: "owner", ...opts.env }),
    repoDir: dir,
    curl: fake.curl,
    ledgerEnv: TOKEN_ENV,
    costs,
    ledgerNotes: notes,
    log: (line) => void logs.push(line),
    warn: () => {},
    sleep: () => {},
  };
  return { deps, provider, events, posted, replies, comments, logs, notes, costs, ...fake };
}

const ANSWER = { sections: [{ title: "Answer", body: "Because of the guard.", refs: [] }], not_answered: "" };
const WITH_LEDGER = { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "opened" };
const COMMENT = { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "comment" };

const CALL_KEYS = [
  "auth",
  "cache_read_tokens",
  "cache_write_tokens",
  "costKnown",
  "cost_usd",
  "duration_ms",
  "input_tokens",
  "label",
  "model",
  "operation",
  "output_tokens",
  "start_offset_ms",
  "terminal_reason",
  "turns",
];

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000 + 30_000).toISOString();

async function thrownBy(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

describe("review() with no ledger_url", () => {
  test("no curl call of any kind and no token request: the run is what it was before the ledger existed", async () => {
    const t = setup({ env: { WACHIMAN_TRIGGER: "opened" } });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.events).toEqual(["model"]);
    expect(t.urls).toEqual([]);
    expect(readReceipt(t.posted[0]!)).toBeNull();
    expect(t.posted[0]).not.toContain("Not counted");
    expect(t.notes).toEqual([]);
  });

  test("the same for a thread run and an answer", async () => {
    const thread = setup({
      env: { WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [() => ({ costUsd: 0.1, structuredOutput: THREAD_REPLY })],
    });
    await threadReplies(thread.deps, "o/r", 7, "owner");
    expect(thread.urls).toEqual([]);
    const asked = setup({ env: { WACHIMAN_TRIGGER: "comment" }, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(asked.deps, "o/r", 7, "why?");
    expect(asked.urls).toEqual([]);
    expect(asked.events).toEqual(["model"]);
  });
});

describe("a laptop with WACHIMAN_LEDGER_URL set (not GitHub Actions)", () => {
  /** The laptop reads its spend with this variable (docs/cli.md, `ledger`); the engine must not take it as a request to reserve. */
  const laptop = (opts: Parameters<typeof setup>[0]) => {
    const t = setup(opts);
    t.deps.ledgerEnv = {};
    const lines: string[] = [];
    t.deps.warn = (line) => void lines.push(line);
    return { t, lines };
  };

  test("a review runs, makes no ledger or token request, records nothing and says once that the ledger is skipped", async () => {
    const { t, lines } = laptop({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.events).toEqual(["model"]);
    expect(t.urls).toEqual([]);
    expect(readReceipt(t.posted[0]!)).toBeNull();
    expect(t.notes).toEqual([]);
    expect(lines.filter((l) => /not a GitHub Actions run/.test(l))).toHaveLength(1);
  });

  test("an answer and thread replies run the same way", async () => {
    const asked = laptop({ env: { ...COMMENT }, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(asked.t.deps, "o/r", 7, "why?");
    expect(asked.t.events).toEqual(["model"]);
    expect(asked.t.urls).toEqual([]);
    const thread = laptop({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [() => ({ costUsd: 0.1, structuredOutput: THREAD_REPLY })],
    });
    await threadReplies(thread.t.deps, "o/r", 7, "owner");
    expect(thread.t.events).toEqual(["model"]);
    expect(thread.t.urls).toEqual([]);
  });

  test("limit_bypass changes nothing outside Actions: still skipped, no 'bypassed' note", async () => {
    const { t } = laptop({ env: { ...WITH_LEDGER, WACHIMAN_LIMIT_BYPASS: "1" } });
    await review(t.deps, "o/r", 7, []);
    expect(t.urls).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  test("inside GitHub Actions with no OIDC variables the run still stops and names id-token: write", async () => {
    const t = setup({ env: WITH_LEDGER });
    t.deps.ledgerEnv = { GITHUB_ACTIONS: "true" };
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(/id-token: write/);
    expect(t.provider.requests).toHaveLength(0);
  });
});

describe("review() with the spend ledger", () => {
  test("a run reserves before its first model call with min(budget, ceiling room) and settles with the real cost; the footer carries the receipt before the cost line", async () => {
    const t = setup({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    expect(t.events).toEqual(["token", "reserve", "model", "token", "settle"]);
    expect(t.reserves[0]).toEqual({ wantedUsd: 3, trigger: "opened", forced: false, pr: 7, jobKey: engineJobKey() });
    expect(t.settles[0]!.reservationId).toBe("res-1");
    expect(t.settles[0]!.spentUsd).toBe(0.1);

    const body = t.posted[0]!;
    expect(readReceipt(body)?.receipt).toMatchObject({ account: "acme", usd: 0.1, day: DAY });
    const lines = body.split("\n\n");
    const receiptAt = lines.findIndex((l) => l.startsWith("<!-- wachi:receipt "));
    const costAt = lines.findIndex((l) => l.startsWith("<sub>") && !l.startsWith("<sub>Answer a finding"));
    expect(receiptAt).toBeGreaterThan(-1);
    expect(receiptAt + 1).toBe(costAt);
    expect(lines.slice(costAt + 1, costAt + 3)).toEqual([SIGNATURE.auto, SIGNATURE.review]);
    expect(readAutoCost(body)).toBeCloseTo(0.1, 10);
    expect(t.notes).toEqual([]);
  });

  test("the reserve asks for min(budget, what the ceiling leaves)", async () => {
    // $0.60 is left, enough for the one-batch estimate ($0.32), so the run goes on and asks for $0.60.
    const spent = `x\n\n<sub>m · $1.90</sub>\n\n${SIGNATURE.auto}\n\n${SIGNATURE.review}`;
    const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_AUTO_BUDGET_USD: "2.5" }, reviews: [spent] });
    await review(t.deps, "o/r", 7, []);
    expect(t.reserves[0]!.wantedUsd as number).toBeCloseTo(0.6, 10);
  });

  test("the repository's own daily and weekly budgets are sent as the caller's limits", async () => {
    const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_DAILY_BUDGET_USD: "1.5", WACHIMAN_WEEKLY_BUDGET_USD: "6" } });
    await review(t.deps, "o/r", 7, []);
    expect(t.reserves[0]).toMatchObject({ callerLimitUsd: 1.5, callerWeeklyLimitUsd: 6 });
    const unset = setup({ env: WITH_LEDGER });
    await review(unset.deps, "o/r", 7, []);
    expect(Object.keys(unset.reserves[0]!).sort()).toEqual(["forced", "jobKey", "pr", "trigger", "wantedUsd"]);
  });

  test("a grant smaller than wanted caps the run budget: $0.40 granted runs with $0.40", async () => {
    const t = setup({
      env: WITH_LEDGER,
      ledger: {
        reserve: () => ({
          status: 200,
          body: {
            reservationId: "res-1",
            grantedUsd: 0.4,
            accountLeftUsd: 0.4,
            repositoryLeftUsd: null,
            day: DAY,
            week: WEEK,
            weekLeftUsd: 0.4,
          },
        }),
      },
    });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.provider.requests[0]!.maxBudgetUsd).toBeCloseTo(0.4, 10);
  });

  test("the settle carries only the reservation, the amount, the calls and the review counts; each call has exactly the wachiman-cost fields that describe it", async () => {
    const t = setup({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    expect(Object.keys(t.settles[0]!).sort()).toEqual(["calls", "reservationId", "review", "spentUsd"]);
    const calls = t.settles[0]!.calls as Record<string, unknown>[];
    expect(calls).toHaveLength(t.costs.length);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(Object.keys(call).sort()).toEqual(CALL_KEYS);
    // Same names and values as the line the engine printed for the call, minus where it ran.
    const printed = t.logs
      .filter((l) => l.startsWith("wachiman-cost "))
      .map((l) => JSON.parse(l.slice("wachiman-cost ".length)) as Record<string, unknown>);
    expect(printed).toHaveLength(calls.length);
    printed.forEach((line, i) => {
      for (const key of ["repo", "pr", "trigger", "countedUsd"]) delete line[key];
      const { start_offset_ms: _, ...sent } = calls[i] as Record<string, unknown>;
      expect(sent).toEqual(line);
    });
    // Nothing of the pull request travels: not its title, body, a path, nor a credential.
    const sent = JSON.stringify([t.reserves, t.settles]);
    for (const secret of ['"t"', "src/a.ts", "a.ts", "jwt", "bearer", "row 1"]) expect(sent).not.toContain(secret);
  });

  test("a subscription-token run and an API-key run both settle with the auth of each call", async () => {
    const token = setup({ env: WITH_LEDGER, auth: "oauth-token" });
    await review(token.deps, "o/r", 7, []);
    expect((token.settles[0]!.calls as { auth: string }[]).map((c) => c.auth)).toEqual(token.costs.map(() => "oauth-token"));
    const key = setup({ env: WITH_LEDGER });
    await review(key.deps, "o/r", 7, []);
    expect((key.settles[0]!.calls as { auth: string }[]).map((c) => c.auth)).toEqual(key.costs.map(() => "api-key"));
  });

  test("a call whose cost is unknown settles as cost_usd null and costKnown false, counted at its cap in spentUsd", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => ({ costUsd: 0.5, costKnown: false, terminalReason: "timeout", isError: true }),
        () => ({ costUsd: 0.5, costKnown: false, terminalReason: "timeout", isError: true }),
      ],
    });
    await review(t.deps, "o/r", 7, []);
    const calls = t.settles[0]!.calls as { cost_usd: number | null; costKnown: boolean }[];
    expect(calls[0]).toMatchObject({ cost_usd: null, costKnown: false });
    expect(t.settles[0]!.spentUsd as number).toBeGreaterThan(0.4);
  });
});

describe("a grant below the estimate after the gate passed (AC14)", () => {
  // One file is estimated at $0.32. The ledger grants $0.30: the room gate passed on the budget ($3),
  // and the same comparison with the grant fails.
  const grants = (usd: number) => ({
    reserve: () => ({
      status: 200,
      body: {
        reservationId: "res-1",
        grantedUsd: usd,
        accountLeftUsd: usd,
        repositoryLeftUsd: null,
        day: DAY,
        week: WEEK,
        weekLeftUsd: usd,
      },
    }),
  });

  test("review makes no model call, settles $0.00 before it posts, and the comment names the grant and --force, not --budget", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: grants(0.3) });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(0);
    expect(t.events).toEqual(["token", "reserve", "token", "settle", "comment"]);
    expect(t.settles[0]).toMatchObject({ reservationId: "res-1", spentUsd: 0, calls: [] });
    expect(t.comments).toHaveLength(1);
    const body = t.comments[0]!;
    expect(body).toContain("this run has room for **$0.30**");
    expect(body).toContain("the spend ledger's grant is $0.30");
    expect(body).toContain("/wachiman review --force");
    expect(body).toContain("made no model call, so nothing was spent");
    expect(body).not.toContain("--budget");
    expect(t.notes.join(" ")).toContain("settle with $0.00");
    expect(t.posted).toHaveLength(0);
  });

  test("a comment post that fails still leaves the reservation settled at $0.00", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { ...grants(0.3), failAfterReserve: "pr comment" } });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(/502/);
    expect(t.provider.requests).toHaveLength(0);
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
    expect(t.settles[0]!.spentUsd).toBe(0);
  });

  test("a grant that covers the estimate runs as before", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: grants(0.32) });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.comments).toHaveLength(0);
  });
});

describe("a limit refuses the run", () => {
  const body = (reason: string, over: Record<string, unknown> = {}) => ({
    status: 402,
    body: { reason, accountSpentUsd: 6.12, accountLimitUsd: 6, day: DAY, week: WEEK, resetsAt: inHours(5 + 12 / 60), ...over },
  });
  const CASES = [
    {
      reason: "limit",
      period: "day",
      over: {},
      says: ["daily spend limit", "$6.12 of $6.00", "today", "(in 5 h 12 min)"],
      absent: ["in the workflow, change it there"],
      key: `limit:${DAY}`,
    },
    {
      reason: "weekly_limit",
      period: "week",
      over: { accountSpentUsd: 31.5, accountLimitUsd: 30, resetsAt: inHours(3 * 24 + 5) },
      says: ["weekly spend limit", "$31.50 of $30.00", "this week", "(in 3 d 5 h)"],
      absent: ["in the workflow, change it there"],
      key: `weekly_limit:${WEEK}`,
    },
    {
      reason: "repository_limit",
      period: "day",
      over: { period: "day" },
      says: ["own daily limit", "If the limit is `daily_budget_usd` in the workflow, change it there.", "(in 5 h 12 min)"],
      absent: ["$6.12", "$6.00", "the account has spent", "across its repositories"],
      key: `repository_limit:${DAY}`,
    },
    {
      reason: "repository_limit",
      period: "week",
      over: { period: "week", resetsAt: inHours(24 + 2) },
      says: ["own weekly limit", "If the limit is `weekly_budget_usd` in the workflow, change it there.", "(in 1 d 2 h)"],
      absent: ["$6.12", "$6.00", "the account has spent", "across its repositories", "today"],
      key: `repository_limit:${WEEK}`,
    },
  ];

  for (const c of CASES) {
    for (const mode of ["fail", "notice"] as const) {
      test(`${c.reason} (${c.period}) in ${mode} mode: one notice says the period, the amounts and the reset; no model call; the error carries the mode`, async () => {
        const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_LIMIT_MODE: mode }, ledger: { reserve: () => body(c.reason, c.over) } });
        const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
        expect(thrown).toBeInstanceOf(SpendLimitReached);
        expect((thrown as SpendLimitReached).mode).toBe(mode);
        expect((thrown as SpendLimitReached).refusal.reason).toBe(c.reason);
        expect(t.provider.requests).toHaveLength(0);
        expect(t.events).toEqual(["token", "reserve"]);
        expect(t.posted).toHaveLength(1);
        expect(t.posted[0]).toContain("**Spend limit reached.**");
        for (const text of c.says) expect(t.posted[0]).toContain(text);
        for (const text of c.absent ?? []) expect(t.posted[0]).not.toContain(text);
        expect(t.posted[0]).toContain("/wachiman review --force");
        expect(t.posted[0]).not.toMatch(/hard (maximum|limit|cap)/i);
        expect(readLimitNotice(t.posted[0]!.replace(/\n\n<!-- wachi:attempt id=[0-9a-f-]+ -->$/, ""))).toBe(c.key);
        // docs/features/pr-state.md: the notice says it is not a review and why, in a block before the attempt line.
        expect(readSignedStateBlock(t.posted[0]!)).toMatchObject({ status: "not-reviewed", reason: "limit", findings: { total: 0 } });
        expect(t.notes[0]).toContain("refused this run");

        // The same period, the notice is already on the pull request: still refused, nothing more posted.
        await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
        expect(t.posted).toHaveLength(1);
      });
    }
  }

  test("on a subscription token the figures are marked as estimates", async () => {
    const t = setup({ env: WITH_LEDGER, auth: "oauth-token", ledger: { reserve: () => body("limit") } });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(t.posted[0]).toContain("API-equivalent estimate, not a bill");
    const key = setup({ env: WITH_LEDGER, ledger: { reserve: () => body("limit") } });
    await expect(review(key.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(key.posted[0]).not.toContain("estimate");
  });

  test("on the hosted ledger the notice links the account and its settings; on another ledger it names no address", async () => {
    const hosted = setup({
      env: { ...WITH_LEDGER, WACHIMAN_LEDGER_URL: HOSTED },
      ledger: { reserve: () => body("weekly_limit") },
    });
    await expect(review(hosted.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(hosted.posted[0]).toContain("[Wachiman account](https://app.wachiman.dev/)");
    expect(hosted.posted[0]).toContain("(https://app.wachiman.dev/settings)");
    expect(hosted.posted[0]).toContain("not the balance of your model provider");
    expect(hosted.notes[0]).toContain("https://app.wachiman.dev/settings");
    const own = setup({ env: WITH_LEDGER, ledger: { reserve: () => body("weekly_limit") } });
    await expect(review(own.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(own.posted[0]).not.toContain("app.wachiman.dev");
    expect(own.posted[0]).toContain("the account's limits in your ledger");
  });

  test("a refusal that names no amounts still says which limit and when it resets", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { reserve: () => ({ status: 402, body: { reason: "weekly_limit" } }) } });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(t.posted[0]).toContain("weekly spend limit is reached");
    expect(t.posted[0]).toMatch(/resets at \*\*\d{4}-\d{2}-\d{2} 00:00 UTC/);
  });

  test("in a dry run the notice is logged by postReview, not posted", async () => {
    const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_DRY_RUN: "1" }, ledger: { reserve: () => body("limit") } });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(SpendLimitReached);
    expect(t.posted).toHaveLength(0);
    expect(t.logs.some((l) => l.includes("Spend limit reached"))).toBe(true);
  });

  test("the limit footer is read only at the signed footer position", () => {
    const footer = limitFooter("weekly_limit", WEEK);
    const text = `Notice\n\n${SIGNATURE.review}\n\n${footer}`;
    expect(readLimitNotice(text)).toBe(`weekly_limit:${WEEK}`);
    expect(readLimitNotice(`${text}\n\n<!-- wachi:attempt id=11111111-1111-1111-1111-111111111111 -->`)).toBe(`weekly_limit:${WEEK}`);
    expect(readLimitNotice(footer)).toBeNull();
    expect(readLimitNotice(`${text}\n\nmore text`)).toBeNull();
  });
});

describe("configuration errors are not outages", () => {
  for (const unavailable of ["run", "stop"]) {
    test(`not_linked, unauthorized and a missing OIDC permission stop the run before any model call with ledger_unavailable: ${unavailable}`, async () => {
      const env = { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: unavailable };
      const unlinked = setup({ env, ledger: { reserve: () => ({ status: 403, body: { reason: "not_linked" } }) } });
      expect(await thrownBy(() => review(unlinked.deps, "o/r", 7, []))).toBeInstanceOf(LedgerStopped);
      expect(unlinked.notes[0]).toContain("not linked");
      expect(unlinked.provider.requests).toHaveLength(0);
      expect(unlinked.posted).toHaveLength(0);

      const refused = setup({ env, ledger: { reserve: () => ({ status: 401, body: { reason: "unauthorized" } }) } });
      await expect(review(refused.deps, "o/r", 7, [])).rejects.toThrow(/did not accept this job's identity token/);
      expect(refused.provider.requests).toHaveLength(0);

      const noPermission = setup({ env });
      noPermission.deps.ledgerEnv = { GITHUB_ACTIONS: "true" };
      await expect(review(noPermission.deps, "o/r", 7, [])).rejects.toThrow(/wachiman-platform\.yml.*id-token: write/);
      expect(noPermission.provider.requests).toHaveLength(0);
      expect(noPermission.urls).toEqual([]);
      expect(noPermission.posted).toHaveLength(0);
    });
  }
});

describe("an unreachable ledger", () => {
  for (const unavailable of ["run", "stop"]) {
    test(`a 403 HTML page from a firewall is an unreachable ledger, not "not linked" (ledger_unavailable: ${unavailable})`, async () => {
      const env = { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: unavailable };
      const t = setup({
        env,
        ledger: { reserve: () => ({ status: 403, body: "<html>Just a moment...</html>", raw: true }), recordFails: true },
      });
      if (unavailable === "stop") {
        const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
        expect(thrown).toBeInstanceOf(LedgerStopped);
        expect((thrown as Error).message).toContain("could not be reached");
        expect((thrown as Error).message).toContain("answered HTTP 403 with a page that did not come from the ledger");
        expect((thrown as Error).message).not.toContain("not linked");
        expect(t.provider.requests).toHaveLength(0);
        expect(t.posted).toHaveLength(0);
      } else {
        const warned: string[] = [];
        t.deps.warn = (line) => void warned.push(line);
        await review(t.deps, "o/r", 7, []);
        expect(t.provider.requests.length).toBeGreaterThan(0);
        expect(warned.join("\n")).toContain("answered HTTP 403 with a page that did not come from the ledger");
        expect(t.notes.join("\n")).not.toContain("not linked");
      }
    });
  }

  for (const unavailable of ["run", "stop"]) {
    test(`a 402 with a reason this client does not know stops the review, ledger_unavailable: ${unavailable}`, async () => {
      const t = setup({
        env: { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: unavailable },
        ledger: { reserve: () => ({ status: 402, body: { reason: "suspended" } }) },
      });
      const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
      expect(thrown).toBeInstanceOf(LedgerStopped);
      expect((thrown as Error).message).toContain("(reason: suspended)");
      expect(t.provider.requests).toHaveLength(0);
      expect(t.posted).toHaveLength(0);
    });
  }

  test("a 401 with an empty body is unreachable, not unauthorized", async () => {
    const t = setup({
      env: { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: "stop" },
      ledger: { reserve: () => ({ status: 401, body: "", raw: true }) },
    });
    const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
    expect(thrown).toBeInstanceOf(LedgerStopped);
    expect((thrown as Error).message).toContain("could not be reached");
    expect((thrown as Error).message).not.toContain("identity token");
  });

  test("ledger_unavailable run (the default): the review runs under its normal budgets, says it was not counted, and records the run", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { down: true } });
    // The ledger is down for every call, the record at the end included: nothing reaches it.
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.provider.requests[0]!.maxBudgetUsd).toBeGreaterThan(0.5);
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toContain(LEDGER_NOT_COUNTED_NOTE);
    expect(readReceipt(t.posted[0]!)).toBeNull();
    expect(readAutoCost(t.posted[0]!)).toBeCloseTo(0.1, 10);
    // The note sits right before the cost line, so the footer still reads.
    const lines = t.posted[0]!.split("\n\n");
    expect(lines[lines.findIndex((l) => l === LEDGER_NOT_COUNTED_NOTE) + 1]!.startsWith("<sub>")).toBe(true);
    // Down for good: the record failed too, and the summary says so.
    expect(t.notes.join(" ")).toContain("not counted against the spend limit");
    expect(t.notes.join(" ")).toContain("not recorded");
  });

  test("when the ledger is back at the end, the run is recorded once with the allowed fields; the summary says recorded", async () => {
    const t = setup({ env: WITH_LEDGER });
    const real = t.deps.curl!;
    let reserves = 0;
    t.deps.curl = (args, stdin) => {
      if (args[args.length - 1]!.endsWith("/v1/reserve") && reserves++ === 0) return { status: 28, stdout: "", stderr: "timed out" };
      return real(args, stdin);
    };
    await review(t.deps, "o/r", 7, []);
    expect(t.events.filter((e) => e === "record")).toHaveLength(1);
    expect(t.events.filter((e) => e === "settle")).toHaveLength(0);
    expect(Object.keys(t.records[0]!).sort()).toEqual(["calls", "jobKey", "pr", "reason", "review", "spentUsd", "trigger"]);
    expect(t.records[0]).toMatchObject({ spentUsd: 0.1, trigger: "opened", pr: 7, reason: "unreserved", jobKey: engineJobKey() });
    expect(t.records[0]!.review).toMatchObject({ schema: 1, status: "complete" });
    for (const call of t.records[0]!.calls as Record<string, unknown>[]) expect(Object.keys(call).sort()).toEqual(CALL_KEYS);
    expect(t.notes.join(" ")).toContain("recorded afterwards");
    expect(t.posted[0]).toContain(LEDGER_NOT_COUNTED_NOTE);
  });

  test("a 5xx at reserve is an outage too; a record that fails does not fail the run", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { reserve: () => ({ status: 503, body: "down" }), recordFails: true } });
    await review(t.deps, "o/r", 7, []);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.events).toEqual(["token", "reserve", "model", "token", "record"]);
    expect(t.posted).toHaveLength(1);
    expect(t.notes.join(" ")).toContain("not recorded");
  });

  test("GitHub's token endpoint failing with a 5xx or 429 is an outage; a 403 is a configuration error that stops the run", async () => {
    for (const status of [500, 503, 429]) {
      const t = setup({ env: WITH_LEDGER, ledger: { noToken: status } });
      await review(t.deps, "o/r", 7, []);
      expect(t.provider.requests).toHaveLength(1);
      expect(t.posted[0]).toContain(LEDGER_NOT_COUNTED_NOTE);
    }
    const refused = setup({ env: WITH_LEDGER, ledger: { noToken: true } });
    await expect(review(refused.deps, "o/r", 7, [])).rejects.toThrow(/id-token: write/);
    expect(refused.provider.requests).toHaveLength(0);
    expect(refused.posted).toHaveLength(0);
  });

  test("ledger_unavailable stop: the run ends before any model call and posts nothing", async () => {
    const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: "stop" }, ledger: { down: true } });
    const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
    expect(thrown).toBeInstanceOf(LedgerStopped);
    expect((thrown as Error).message).toContain("ledger_unavailable");
    expect(t.provider.requests).toHaveLength(0);
    expect(t.posted).toHaveLength(0);
    expect(t.events).toEqual([]);
    expect(t.notes[0]).toContain("could not be reached");
  });

  test("unreachable at settle after a successful reserve: the result stands; the summary says the settlement was not delivered", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { downAfterReserve: true } });
    await review(t.deps, "o/r", 7, []);
    expect(t.posted).toHaveLength(1);
    expect(readReceipt(t.posted[0]!)).toBeNull();
    expect(t.posted[0]).not.toContain(LEDGER_NOT_COUNTED_NOTE);
    expect(readAutoCost(t.posted[0]!)).toBeCloseTo(0.1, 10);
    expect(t.events.filter((e) => e === "record")).toHaveLength(0);
    expect(t.notes.join(" ")).toContain("settlement was not delivered");
  });
});

describe("the operator's --force, a bypass and a failed run", () => {
  test("/wachiman review --force by the operator reserves with forced: true; the same words from an automatic trigger reserve with forced: false; a non-operator's --force does nothing", async () => {
    const operator = setup({ env: COMMENT });
    await comment(operator.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(operator.reserves[0]).toMatchObject({ forced: true, trigger: "comment" });

    const unset = setup({ env: { WACHIMAN_LEDGER_URL: LEDGER } });
    await comment(unset.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(unset.reserves[0]).toMatchObject({ forced: true, trigger: "cli" });

    const stranger = setup({ env: COMMENT });
    await comment(stranger.deps, "o/r", 7, "/wachiman review --force", "someone-else");
    expect(stranger.events).toEqual([]);

    const automatic = setup({ env: WITH_LEDGER });
    await comment(automatic.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(automatic.reserves[0]).toMatchObject({ forced: false, trigger: "opened" });

    const plain = setup({ env: COMMENT });
    await comment(plain.deps, "o/r", 7, "/wachiman review", "owner");
    expect(plain.reserves[0]).toMatchObject({ forced: false });
  });

  test("the operator's --force run says forced next to its receipt; a normal run does not, and an automatic run's cost still reads", async () => {
    const forced = setup({ env: COMMENT });
    await comment(forced.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(forced.posted[0]).toContain(LEDGER_FORCED_FOOTER);
    expect(readReceipt(forced.posted[0]!)).not.toBeNull();
    const plain = setup({ env: COMMENT });
    await comment(plain.deps, "o/r", 7, "/wachiman review", "owner");
    expect(plain.posted[0]).not.toContain(LEDGER_FORCED_FOOTER);
    const automatic = setup({ env: WITH_LEDGER });
    await review(automatic.deps, "o/r", 7, []);
    expect(automatic.posted[0]).not.toContain(LEDGER_FORCED_FOOTER);
    expect(readAutoCost(automatic.posted[0]!)).toBeCloseTo(0.1, 10);
  });

  test("--force is not taken as a path", async () => {
    const t = setup({ env: COMMENT });
    await comment(t.deps, "o/r", 7, "/wachiman review --force a.ts", "owner");
    expect(t.provider.requests).toHaveLength(1);
    expect(t.posted[0]).not.toContain(marker(HEAD));
    // The flag is not a path: it is read as the force flag, and nothing is logged as an ignored word.
    expect(t.reserves[0]).toMatchObject({ forced: true });
    expect(t.logs.join("\n")).not.toContain("Not paths in this pull request");
  });

  test("bypass makes no ledger call, logs ledger bypassed, and the footer says so", async () => {
    const t = setup({ env: { ...WITH_LEDGER, WACHIMAN_LIMIT_BYPASS: "true" } });
    await review(t.deps, "o/r", 7, []);
    expect(t.events).toEqual(["model"]);
    expect(t.urls).toEqual([]);
    expect(t.logs).toContain("ledger bypassed");
    expect(t.posted[0]).toContain(LEDGER_BYPASSED_FOOTER);
    expect(t.posted[0]).toContain("Spend limit bypassed for this repository");
    expect(readAutoCost(t.posted[0]!)).toBeCloseTo(0.1, 10);
  });

  test("a failed run (no batch output) still settles and its notice carries the receipt", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => ({ costUsd: 0.6, terminalReason: "budget", isError: true }),
        () => ({ costUsd: 0.4, terminalReason: "budget", isError: true }),
      ],
    });
    await review(t.deps, "o/r", 7, []);
    expect(t.events.filter((e) => e === "settle")).toHaveLength(1);
    expect(t.settles[0]!.spentUsd as number).toBeGreaterThan(0.5);
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toContain("ran out of its budget");
    expect(readReceipt(t.posted[0]!)).not.toBeNull();
    expect(readAutoCost(t.posted[0]!)).toBeGreaterThan(0.5);
  });

  test("a failed manual --force review keeps its receipt and forced footer, and does not count toward the ceiling", async () => {
    const t = setup({
      env: COMMENT,
      script: [
        () => ({ costUsd: 0.6, terminalReason: "budget", isError: true }),
        () => ({ costUsd: 0.4, terminalReason: "budget", isError: true }),
      ],
    });
    await comment(t.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toContain("ran out of its budget");
    expect(readReceipt(t.posted[0]!)).not.toBeNull();
    expect(t.posted[0]).toContain(LEDGER_FORCED_FOOTER);
    expect(readAutoCost(t.posted[0]!)).toBeNull();
  });

  test("a run that throws after a reservation still settles what its calls cost", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => {
          throw new Error("the model process died");
        },
      ],
    });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow();
    expect(t.events.filter((e) => e === "settle")).toHaveLength(1);
    expect(t.settles[0]!.calls as unknown[]).not.toHaveLength(0);
  });
});

const FINDING: RawThread["comments"]["nodes"][number] = {
  databaseId: 7,
  author: { login: "github-actions" },
  authorAssociation: "NONE",
  body: `🟠🐛 **Fix · bug: X**\n\nbody\n\n${SIGNATURE.finding}`,
};
const OWNER: RawThread["comments"]["nodes"][number] = {
  databaseId: 900,
  author: { login: "owner" },
  authorAssociation: "OWNER",
  body: "Fixed",
};
const THREAD: RawThread = { isResolved: false, path: "src/a.ts", line: 3, comments: { nodes: [FINDING, OWNER] } };
const THREAD_REPLY = { thread_replies: [{ comment_id: 7, status: "addressed", reply: "The guard runs first.", cites: ["src/a.ts:3"] }] };

describe("threadReplies and answer with the spend ledger", () => {
  test("threadReplies reserves, runs, settles with the call's cost; the first reply carries the receipt before the cost line", async () => {
    const t = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [() => ({ costUsd: 0.12, structuredOutput: THREAD_REPLY })],
    });
    await threadReplies(t.deps, "o/r", 7, "owner");
    expect(t.events).toEqual(["token", "reserve", "model", "token", "settle"]);
    expect(t.reserves[0]).toEqual({ wantedUsd: 0.25, trigger: "thread", forced: false, pr: 7, jobKey: engineJobKey() });
    expect(t.settles[0]!.spentUsd).toBe(0.12);
    expect(t.replies).toHaveLength(1);
    const lines = t.replies[0]!.split("\n\n");
    const receiptAt = lines.findIndex((l) => l.startsWith("<!-- wachi:receipt "));
    expect(receiptAt).toBeGreaterThan(-1);
    expect(lines[receiptAt + 1]!.startsWith("<sub>")).toBe(true);
    expect(readAutoCost(t.replies[0]!)).toBe(0.12);
  });

  test("answer reserves, runs, settles with the call's cost; the receipt line comes before the cost line", async () => {
    const t = setup({ env: COMMENT, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(t.deps, "o/r", 7, "why?");
    expect(t.events).toEqual(["token", "reserve", "model", "token", "settle"]);
    expect(t.reserves[0]).toEqual({ wantedUsd: 1, trigger: "comment", forced: false, pr: 7, jobKey: engineJobKey() });
    expect(t.settles[0]!.spentUsd).toBe(0.2);
    const lines = t.comments[0]!.split("\n\n");
    const receiptAt = lines.findIndex((l) => l.startsWith("<!-- wachi:receipt "));
    expect(receiptAt).toBeGreaterThan(-1);
    expect(lines[receiptAt + 1]!.startsWith("<sub>")).toBe(true);
  });

  test("a refused threadReplies posts the notice and runs nothing; an unreachable ledger lets it run and marks the first reply", async () => {
    const refused = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      ledger: { reserve: () => ({ status: 402, body: { reason: "limit", accountSpentUsd: 6, accountLimitUsd: 6, day: DAY } }) },
    });
    await expect(threadReplies(refused.deps, "o/r", 7, "owner")).rejects.toThrow(SpendLimitReached);
    expect(refused.provider.requests).toHaveLength(0);
    expect(refused.posted[0]).toContain("**Spend limit reached.**");

    const down = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      ledger: { down: true },
      script: [() => ({ costUsd: 0.12, structuredOutput: THREAD_REPLY })],
    });
    await threadReplies(down.deps, "o/r", 7, "owner");
    expect(down.replies[0]).toContain(LEDGER_NOT_COUNTED_NOTE);
    expect(readAutoCost(down.replies[0]!)).toBe(0.12);
  });
});

describe("a reservation never outlives a step that fails after it", () => {
  const settledEachReservation = (t: ReturnType<typeof setup>) => expect(t.settles.length).toBe(t.reserves.length);

  test("review: a gh failure while reading the base commit or its instructions leaves no unsettled reservation", async () => {
    for (const failAfterReserve of ["/contents/", "api repos/o/r/pulls/7 "]) {
      const t = setup({ env: WITH_LEDGER, ledger: { failAfterReserve } });
      try {
        await review(t.deps, "o/r", 7, []);
      } catch {
        // A failing read may fail the run; what matters is that nothing is left reserved.
      }
      settledEachReservation(t);
    }
  });

  test("review: a gh failure while posting, after the settle, keeps the settlement", async () => {
    const t = setup({ env: WITH_LEDGER, ledger: { failAfterReserve: "-X POST repos/o/r/pulls/7/reviews" } });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(/502/);
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
  });

  test("threadReplies: a gh failure while reading the pull request or writing its files leaves no unsettled reservation", async () => {
    const t = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [() => ({ costUsd: 0.1, structuredOutput: THREAD_REPLY })],
      ledger: { failAfterReserve: "title,body,author" },
    });
    try {
      await threadReplies(t.deps, "o/r", 7, "owner");
    } catch {
      // See above.
    }
    settledEachReservation(t);
  });

  test("answer: every read happens before the reserve, and a failing post still follows a settle", async () => {
    const t = setup({
      env: COMMENT,
      script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })],
      ledger: { failAfterReserve: "pr comment" },
    });
    await expect(answer(t.deps, "o/r", 7, "why?")).rejects.toThrow(/502/);
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
  });
});

describe("a provider that dies after the reserve still settles, in the thread and answer paths too", () => {
  const died = () => {
    throw new Error("the model process died");
  };

  test("threadReplies settles once, with what its calls cost", async () => {
    const t = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [died],
    });
    await expect(threadReplies(t.deps, "o/r", 7, "owner")).rejects.toThrow();
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
  });

  test("answer for the operator settles once and rethrows", async () => {
    const t = setup({ env: COMMENT, script: [died] });
    await expect(answer(t.deps, "o/r", 7, "why?")).rejects.toThrow(/died/);
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
  });

  test("answer for another asker settles once at the cap and still answers", async () => {
    const t = setup({ env: COMMENT, script: [died] });
    await answer(t.deps, "o/r", 7, "why?", { asker: "someone" });
    expect(t.reserves).toHaveLength(1);
    expect(t.settles).toHaveLength(1);
    expect(t.settles[0]!.spentUsd).toBe(1);
    expect(t.comments[0]).toContain("It still counts toward the question budget.");
  });

  test("answer and threadReplies refused by the ledger run nothing and settle nothing; a stopped ledger does the same", async () => {
    const refuse = { reserve: () => ({ status: 402, body: { reason: "limit", accountSpentUsd: 6, accountLimitUsd: 6, day: DAY } }) };
    const a = setup({ env: COMMENT, ledger: refuse });
    await expect(answer(a.deps, "o/r", 7, "why?")).rejects.toThrow(SpendLimitReached);
    expect(a.provider.requests).toHaveLength(0);
    expect(a.settles).toHaveLength(0);
    const wrong = { reserve: () => ({ status: 404, body: "Not Found" }) };
    const b = setup({ env: COMMENT, ledger: wrong });
    await expect(answer(b.deps, "o/r", 7, "why?")).rejects.toThrow(LedgerStopped);
    const c = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      ledger: wrong,
    });
    await expect(threadReplies(c.deps, "o/r", 7, "owner")).rejects.toThrow(LedgerStopped);
    expect(c.provider.requests).toHaveLength(0);
    expect(c.settles).toHaveLength(0);
  });
});

describe("an answer that is not the ledger's stops the run, whatever ledger_unavailable says", () => {
  const CASES: [number, unknown][] = [
    [404, "Not Found"],
    [405, ""],
    [400, {}],
    [301, ""],
    [200, "<html>"],
    [200, {}],
  ];
  for (const unavailable of ["run", "stop"]) {
    test(`reserve answered 404, 405, 400, 301 or a malformed 200 stops before any model call (ledger_unavailable: ${unavailable})`, async () => {
      for (const [status, body] of CASES) {
        const t = setup({
          env: { ...WITH_LEDGER, WACHIMAN_LEDGER_UNAVAILABLE: unavailable },
          ledger: { reserve: () => ({ status, body }) },
        });
        const thrown = await thrownBy(() => review(t.deps, "o/r", 7, []));
        expect(thrown).toBeInstanceOf(LedgerStopped);
        expect((thrown as Error).message).toContain("`ledger_url` does not look like the spend ledger");
        expect((thrown as Error).message).toContain(`HTTP ${status}`);
        expect(t.provider.requests).toHaveLength(0);
        expect(t.posted).toHaveLength(0);
        expect(t.notes[0]).toBe((thrown as Error).message);
      }
    });
  }

  test("a 429 and a 5xx are outages: the review runs uncounted", async () => {
    for (const status of [429, 500, 502, 504]) {
      const t = setup({ env: WITH_LEDGER, ledger: { reserve: () => ({ status, body: "busy" }) } });
      await review(t.deps, "o/r", 7, []);
      expect(t.provider.requests).toHaveLength(1);
      expect(t.posted[0]).toContain(LEDGER_NOT_COUNTED_NOTE);
    }
  });

  test("a grant that is negative stops the run as a malformed answer", async () => {
    const t = setup({
      env: WITH_LEDGER,
      ledger: {
        reserve: () => ({
          status: 200,
          body: { reservationId: "r", grantedUsd: -1, accountLeftUsd: 1, repositoryLeftUsd: null, day: DAY, week: WEEK, weekLeftUsd: null },
        }),
      },
    });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow(LedgerStopped);
    expect(t.provider.requests).toHaveLength(0);
  });
});

describe("a grant below the minimum a call needs", () => {
  const small = {
    reserve: () => ({
      status: 200,
      body: {
        reservationId: "res-1",
        grantedUsd: 0.01,
        accountLeftUsd: 0.01,
        repositoryLeftUsd: null,
        day: DAY,
        week: WEEK,
        weekLeftUsd: 0.01,
      },
    }),
  };
  const threadEnv = { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" };

  test("threadReplies makes no model call, settles with 0 and says so in the job summary", async () => {
    const t = setup({ env: threadEnv, reviewedAt: HEAD, threads: [THREAD], ledger: small });
    await threadReplies(t.deps, "o/r", 7, "owner");
    expect(t.provider.requests).toHaveLength(0);
    expect(t.events).toEqual(["token", "reserve", "token", "settle"]);
    expect(t.settles[0]).toMatchObject({ reservationId: "res-1", spentUsd: 0, calls: [] });
    expect(t.replies).toHaveLength(0);
    expect(t.notes.join(" ")).toContain("$0.01, below the $0.05 a call needs");
    expect(t.notes.join(" ")).toContain("settled with $0.00");
  });

  test("an answer makes no model call, settles with 0, tells the asker nothing was spent and says so in the job summary", async () => {
    const operator = setup({ env: COMMENT, ledger: small });
    await answer(operator.deps, "o/r", 7, "why?");
    expect(operator.provider.requests).toHaveLength(0);
    expect(operator.settles[0]).toMatchObject({ spentUsd: 0, calls: [] });
    expect(operator.comments).toHaveLength(1);
    expect(operator.comments[0]).toContain("Wachiman did not answer: the spend limit leaves too little room");
    expect(operator.comments[0]).toContain("Nothing was spent.");
    expect(operator.comments[0]).not.toContain("<sub>");
    expect(operator.notes.join(" ")).toContain("below the $0.05 a call needs");

    const other = setup({ env: COMMENT, ledger: small });
    await answer(other.deps, "o/r", 7, "why?", { asker: "someone" });
    expect(other.provider.requests).toHaveLength(0);
    expect(other.comments[0]).toContain(SIGNATURE.ask);
    // It is not an answer that cost anything: the question ceiling counts nothing for it.
    expect(readAutoCost(other.comments[0]!)).toBeNull();
  });

  test("a grant of exactly the minimum still runs the call", async () => {
    const t = setup({
      env: COMMENT,
      script: [() => ({ costUsd: 0.04, structuredOutput: ANSWER })],
      ledger: {
        reserve: () => ({
          status: 200,
          body: {
            reservationId: "res-1",
            grantedUsd: 0.05,
            accountLeftUsd: 1,
            repositoryLeftUsd: null,
            day: DAY,
            week: WEEK,
            weekLeftUsd: null,
          },
        }),
      },
    });
    await answer(t.deps, "o/r", 7, "why?");
    expect(t.provider.requests).toHaveLength(1);
    expect(t.provider.requests[0]!.maxBudgetUsd).toBeCloseTo(0.05, 10);
  });

  test("with no ledger there is no minimum to check", async () => {
    const t = setup({ env: { WACHIMAN_TRIGGER: "comment" }, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(t.deps, "o/r", 7, "why?");
    expect(t.provider.requests).toHaveLength(1);
  });
});

describe("the job summary on a subscription token says its dollars are estimates", () => {
  const small = {
    reserve: () => ({
      status: 200,
      body: {
        reservationId: "res-1",
        grantedUsd: 0.01,
        accountLeftUsd: 0.01,
        repositoryLeftUsd: null,
        day: DAY,
        week: WEEK,
        weekLeftUsd: 0.01,
      },
    }),
  };

  test("a settlement that was not delivered", async () => {
    const token = setup({ env: WITH_LEDGER, auth: "oauth-token", ledger: { downAfterReserve: true } });
    await review(token.deps, "o/r", 7, []);
    expect(token.notes.join(" ")).toContain("settlement was not delivered");
    expect(token.notes.join(" ")).toContain("Claude subscription: API-equivalent estimate, not a bill");
    const key = setup({ env: WITH_LEDGER, ledger: { downAfterReserve: true } });
    await review(key.deps, "o/r", 7, []);
    expect(key.notes.join(" ")).not.toContain("estimate");
  });

  test("a grant below the minimum", async () => {
    const env = { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "comment" };
    const token = setup({ env, auth: "subscription", ledger: small });
    await answer(token.deps, "o/r", 7, "why?");
    expect(token.notes.join(" ")).toContain("API-equivalent estimate, not a bill");
    const key = setup({ env, ledger: small });
    await answer(key.deps, "o/r", 7, "why?");
    expect(key.notes.join(" ")).not.toContain("estimate");
  });
});

describe("--force with no ledger", () => {
  test("is still a word that names no file, logged as ignored, exactly as before the ledger existed", async () => {
    const t = setup({ env: { WACHIMAN_TRIGGER: "comment" } });
    await comment(t.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(t.logs).toContain("Not paths in this pull request, ignored: --force");
    expect(t.urls).toEqual([]);
    expect(t.provider.requests).toHaveLength(1);
  });

  test("with a ledger it is the operator's flag and no longer a word", async () => {
    const t = setup({ env: COMMENT });
    await comment(t.deps, "o/r", 7, "/wachiman review --force", "owner");
    expect(t.logs.some((l) => l.includes("ignored"))).toBe(false);
    expect(t.reserves[0]).toMatchObject({ forced: true });
  });
});

describe("the ranker's cost (AC6)", () => {
  const consider = {
    path: "a.ts",
    line: 1,
    severity: "consider" as const,
    topic: "bug" as const,
    confidence: "medium" as const,
    title: "t",
    body: "b",
  };
  const jev = (tokens: number, ok = true) =>
    (async () =>
      ok
        ? new Response(JSON.stringify({ answers: { behaves: { score: 3 }, importance: { score: 3 } }, usage: { input_tokens: tokens } }))
        : new Response("no", { status: 500 })) as unknown as typeof fetch;
  const ranked = (fetchImpl: typeof fetch, key: string | null = "tsk-key") => {
    const t = setup({
      env: { ...WITH_LEDGER, WACHIMAN_RANKER: "jev", WACHIMAN_VERIFY: "0" },
      script: [() => ({ costUsd: 0.1, structuredOutput: out({ findings: [consider, { ...consider, line: 2, title: "u" }] }) })],
    });
    t.deps.ranker = { key: key ?? undefined, fetch: fetchImpl, read: () => "row 1\nrow 2\n" };
    return t;
  };
  const rows = (t: ReturnType<typeof setup>) =>
    (t.settles[0]!.calls as { operation: string; model: string; auth: string; input_tokens: number; cost_usd: number }[]).filter(
      (c) => c.operation === "rank",
    );

  test("the ledger gets exactly one rank row for the run, and spentUsd includes the Jev dollars", async () => {
    const t = ranked(jev(1000));
    await review(t.deps, "o/r", 7, []);
    const [row, ...more] = rows(t);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ operation: "rank", model: "jev-1.14.0", auth: "api-key", input_tokens: 2000, terminal_reason: "success" });
    const line = t.logs.find((l) => l.startsWith("wachiman-cost ") && l.includes('"rank"'))!;
    expect(JSON.parse(line.slice("wachiman-cost ".length))).toMatchObject({
      repo: "o/r",
      pr: 7,
      trigger: "opened",
      terminal_reason: "success",
    });
    expect(row!.cost_usd).toBeGreaterThan(0);
    expect(t.settles[0]!.spentUsd).toBeCloseTo(0.1 + row!.cost_usd, 5);
    expect(Object.keys((t.settles[0]!.calls as object[]).at(-1)!).sort()).toEqual(CALL_KEYS);
    expect(t.logs.filter((l) => l.startsWith("wachiman-cost "))).toHaveLength((t.settles[0]!.calls as object[]).length);
  });

  test("the comment's cost line carries the run total with the Jev dollars last, and the ceiling readers read it unchanged", async () => {
    const off = setup({ env: WITH_LEDGER });
    await review(off.deps, "o/r", 7, []);
    const t = ranked(jev(40_000_000));
    await review(t.deps, "o/r", 7, []);
    const body = t.posted[0]!;
    const total = 0.1 + rows(t)[0]!.cost_usd;
    expect(readAutoCost(body)).toBeCloseTo(Number(total.toFixed(2)), 10);
    expect(readAutoCost(body)).toBeGreaterThan(readAutoCost(off.posted[0]!)!);
    expect(body).toContain("<sub>Ranker: ran");
    expect(parseModel(body)).toBe(parseModel(off.posted[0]!));
  });

  test("failed calls are still counted at their estimated cost", async () => {
    const t = ranked(jev(0, false));
    await review(t.deps, "o/r", 7, []);
    const [row] = rows(t);
    expect(row!.input_tokens).toBeGreaterThan(0);
    expect(t.settles[0]!.spentUsd).toBeCloseTo(0.1 + row!.cost_usd, 5);
  });

  test("no key adds no row, and with a key the model-call rows are as many as without Jev", async () => {
    const t = ranked(jev(1000), null);
    await review(t.deps, "o/r", 7, []);
    expect(rows(t)).toEqual([]);
    expect(t.settles[0]!.spentUsd).toBe(0.1);
    const on = ranked(jev(1000));
    await review(on.deps, "o/r", 7, []);
    expect(on.costs.filter((c) => c.operation !== "rank")).toHaveLength(t.costs.length);
  });
});

describe("what a settled call says about itself", () => {
  test("each call carries its start as an offset from the reservation", async () => {
    const t = setup({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    const calls = t.settles[0]!.calls as { start_offset_ms: number }[];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(Number.isInteger(c.start_offset_ms)).toBe(true);
      expect(c.start_offset_ms).toBeGreaterThanOrEqual(0);
      expect(c.start_offset_ms).toBeLessThan(60_000);
    }
  });

  test("a call that threw sends no error text", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => {
          throw new Error("ENOENT /home/runner/work/secret.ts");
        },
      ],
    });
    await review(t.deps, "o/r", 7, []).catch(() => {});
    const reasons = (t.settles[0]!.calls as { terminal_reason: string }[]).map((c) => c.terminal_reason);
    expect(reasons.length).toBeGreaterThan(0);
    expect(new Set(reasons)).toEqual(new Set(["no result"]));
    expect(JSON.stringify(t.settles)).not.toContain("/home/runner");
  });
});

describe("the job key and the review metrics (ledger API v1 additions)", () => {
  const finding = (over: Partial<ReviewOutput["findings"][number]> = {}): ReviewOutput["findings"][number] => ({
    path: "a.ts",
    line: 1,
    severity: "fix",
    topic: "bug",
    confidence: "high",
    title: "Hardcoded credential in a.ts",
    body: "The password hunter2 is written in the file.",
    ...over,
  });
  const review1 = (t: ReturnType<typeof setup>) => t.settles[0]!.review as Record<string, unknown>;

  test("every reserve of one process carries the same job key, and it fits the contract's pattern", async () => {
    const a = setup({ env: WITH_LEDGER });
    await review(a.deps, "o/r", 7, []);
    const b = setup({ env: COMMENT, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(b.deps, "o/r", 7, "why?");
    expect(a.reserves[0]!.jobKey).toMatch(JOB_KEY_PATTERN);
    expect(b.reserves[0]!.jobKey).toBe(a.reserves[0]!.jobKey as string);
  });

  test("a review that finds nothing settles with a review of zero counts", async () => {
    const t = setup({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    expect(review1(t)).toMatchObject({
      schema: 1,
      status: "complete",
      findings: { blocker: 0, fix: 0, consider: 0, info: 0, muted: 0 },
    });
    expect(review1(t).engineVersion).toBeString();
    expect(review1(t).mode).toBe("patrol");
  });

  test("findings are counted by severity, and nothing of their text is sent", async () => {
    const found = out({
      findings: [
        finding({ severity: "fix" }),
        finding({ severity: "fix", line: 2 }),
        finding({ severity: "consider", line: 3 }),
        finding({ severity: "info", line: 4 }),
      ],
    });
    const t = setup({ env: WITH_LEDGER, script: [() => ({ costUsd: 0.1, structuredOutput: found })] });
    await review(t.deps, "o/r", 7, []);
    expect(review1(t).findings).toEqual({ blocker: 0, fix: 2, consider: 1, info: 1, muted: 0 });
    const sent = JSON.stringify(t.settles[0]);
    for (const leak of ["Hardcoded", "hunter2", "a.ts", "row 1"]) expect(sent).not.toContain(leak);
  });

  test("a review that did not cover every file settles as partial", async () => {
    const t = setup({ env: WITH_LEDGER, script: [() => ({ costUsd: 0.1, structuredOutput: out({ files_reviewed: [] }) })] });
    await review(t.deps, "o/r", 7, []);
    expect(review1(t).status).toBe("partial");
  });

  test("a run with no usable batch output settles without a review", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => ({ costUsd: 0.6, terminalReason: "budget", isError: true }),
        () => ({ costUsd: 0.4, terminalReason: "budget", isError: true }),
      ],
    });
    await review(t.deps, "o/r", 7, []);
    expect(t.settles).toHaveLength(1);
    expect(t.settles[0]).not.toHaveProperty("review");
  });

  test("a run that throws after the reservation settles without a review", async () => {
    const t = setup({
      env: WITH_LEDGER,
      script: [
        () => {
          throw new Error("died");
        },
      ],
    });
    await expect(review(t.deps, "o/r", 7, [])).rejects.toThrow();
    expect(t.settles).toHaveLength(1);
    expect(t.settles[0]).not.toHaveProperty("review");
  });

  test("a grant below the estimate settles at $0.00 without a review", async () => {
    const t = setup({
      env: WITH_LEDGER,
      ledger: {
        reserve: () => ({
          status: 200,
          body: {
            reservationId: "res-1",
            grantedUsd: 0.01,
            accountLeftUsd: 0.01,
            repositoryLeftUsd: null,
            day: DAY,
            week: WEEK,
            weekLeftUsd: 0.01,
          },
        }),
      },
    });
    await review(t.deps, "o/r", 7, []);
    expect(t.settles[0]).not.toHaveProperty("review");
  });

  test("an answer and thread replies send a job key but never a review", async () => {
    const asked = setup({ env: COMMENT, script: [() => ({ costUsd: 0.2, structuredOutput: ANSWER })] });
    await answer(asked.deps, "o/r", 7, "why?");
    expect(asked.reserves[0]).toHaveProperty("jobKey");
    expect(asked.settles[0]).not.toHaveProperty("review");
    const thread = setup({
      env: { WACHIMAN_LEDGER_URL: LEDGER, WACHIMAN_TRIGGER: "thread" },
      reviewedAt: HEAD,
      threads: [THREAD],
      script: [() => ({ costUsd: 0.1, structuredOutput: THREAD_REPLY })],
    });
    await threadReplies(thread.deps, "o/r", 7, "owner");
    expect(thread.reserves[0]).toHaveProperty("jobKey");
    expect(thread.settles[0]).not.toHaveProperty("review");
  });

  test("the receipt the ledger signs is read as before: the review field does not touch it", async () => {
    const t = setup({ env: WITH_LEDGER });
    await review(t.deps, "o/r", 7, []);
    expect(Object.keys(readReceipt(t.posted[0]!)!.receipt).sort()).toEqual(["account", "day", "repository", "run_id", "usd"]);
  });
});

describe("reviewMetricsOf", () => {
  const base = {
    engine: { version: "2.4.1" },
    provider: { label: "m", model: "m", effort: "high", profile: "default", mode: "patrol" },
    coverage: { expected: ["a.ts", "b.ts"], reviewed: ["a.ts", "b.ts"], skipped: [], unreviewable: [] },
    findings: [] as { severity: string }[],
  };
  const result = (over: Record<string, unknown> = {}) => ({ ...base, ...over }) as never;

  test("counts findings by severity and the muted ones", () => {
    const m = reviewMetricsOf(
      result({
        findings: [{ severity: "blocker" }, { severity: "fix" }, { severity: "fix" }, { severity: "consider" }, { severity: "info" }],
        muted: [{}, {}],
      }),
      false,
    );
    expect(m).toMatchObject({
      schema: 1,
      engineVersion: "2.4.1",
      mode: "patrol",
      effort: "high",
      status: "complete",
      findings: { blocker: 1, fix: 2, consider: 1, info: 1, muted: 2 },
    });
    expect(m.verifier ?? null).toBeNull();
    expect(m.squad ?? null).toBeNull();
  });

  test("status: scoped when paths were named, partial when a file is not reviewed", () => {
    expect(reviewMetricsOf(result(), true).status).toBe("scoped");
    expect(reviewMetricsOf(result({ coverage: { ...base.coverage, reviewed: ["a.ts"] } }), false).status).toBe("partial");
    expect(reviewMetricsOf(result({ coverage: { ...base.coverage, reviewed: ["a.ts"] } }), true).status).toBe("scoped");
  });

  test("the verifier's outcomes and the squad's tier are counted as mutually exclusive buckets, never described", () => {
    const m = reviewMetricsOf(
      result({
        verification: {
          status: "verified",
          dropped: 1,
          inconclusive: 3,
          entries: [
            { outcome: "kept", title: "secret title" },
            { outcome: "kept" },
            { outcome: "dropped" },
            { outcome: "degraded", claimed: "refuted" },
            { outcome: "degraded" },
            { outcome: "degraded" },
            { outcome: "moved" },
            { outcome: "moved" },
          ],
        },
        escalation: {
          tier: "exhaustive",
          reason: "touches src/auth.ts",
          signals: ["auth"],
          maxSpecialists: 3,
          escalated: true,
          specialists: 2,
        },
      }),
      false,
    );
    expect(m.verifier).toEqual({ kept: 2, dropped: 1, degraded: 1, moved: 2, inconclusive: 2 });
    expect(m.squad).toEqual({ tier: "exhaustive", specialists: 2, escalated: true });
    const json = JSON.stringify(m);
    for (const leak of ["secret title", "src/auth.ts", "auth"]) expect(json).not.toContain(leak);
  });

  test("a verifier that did not answer is null, and its unreached candidates are excluded from all five counts", () => {
    const unreached = [
      { outcome: "kept", unreached: true },
      { outcome: "degraded", claimed: "none", unreached: true },
    ];
    for (const status of ["nothing", "skipped", "failed"])
      expect(
        reviewMetricsOf(result({ verification: { status, dropped: 0, inconclusive: unreached.length, entries: unreached } }), false)
          .verifier,
      ).toBeNull();
    const partial = reviewMetricsOf(
      result({
        verification: {
          status: "partial",
          dropped: 0,
          inconclusive: 3,
          entries: [{ outcome: "kept" }, { outcome: "degraded" }, ...unreached],
        },
      }),
      false,
    );
    expect(partial.verifier).toEqual({ kept: 1, dropped: 0, degraded: 0, moved: 0, inconclusive: 1 });
  });

  test("a light change has a squad of its tier alone", () => {
    const m = reviewMetricsOf(result({ escalation: { tier: "light", reason: "r", signals: [], maxSpecialists: 0 } }), false);
    expect(m.squad).toEqual({ tier: "light" });
  });
});
