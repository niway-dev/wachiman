import { describe, expect, test } from "bun:test";
import { UsageError } from "../config";
import {
  buildIngestBatches,
  extractGithubRepository,
  INGEST_SCHEMA,
  MAX_CALLS_PER_RUN,
  MAX_BODY_BYTES,
  MAX_RUNS_PER_BATCH,
  requireGithubRepository,
  toIngestRun,
  type CallSource,
  type ProjectSource,
  type RunForIngest,
} from "./payload";

const AT = "2026-11-12T10:00:00.000Z";
const project: ProjectSource = { id: "p-1", repo_key: "shop-12345678", name: "shop", origin: "git@github.com:acme/shop.git" };
const run: RunForIngest["run"] = {
  id: "run-1",
  project_id: "p-1",
  command: "local",
  target_kind: "branch",
  wachiman_version: "2.0.0-beta.5",
  effort: "high",
  state: "complete",
  stop: "complete",
  started_at: AT,
  ended_at: "2026-11-12T10:05:00.000Z",
  cost_usd: 0.42,
  credential: "subscription",
};
const call = (seq: number, over: Partial<CallSource> = {}): CallSource => ({
  id: `c-${seq}`,
  run_id: "run-1",
  seq,
  operation: "review",
  label: "batch 1/1",
  model: "claude-opus-5-5",
  turns: 3,
  duration_ms: 1200,
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 5,
  cache_write_tokens: 0,
  cost_usd: 0.42,
  cost_known: 1,
  terminal_reason: "success",
  ...over,
});
const input = (over: Partial<RunForIngest> = {}): RunForIngest => ({
  run,
  project,
  calls: [call(1)],
  findings: [{ severity: "fix", topic: "bug", count: 2 }],
  ...over,
});

describe("GitHub owner/repo extraction", () => {
  test("supports HTTPS, SSH and scp-like GitHub origins without credentials, including dot-prefixed repos", () => {
    expect(extractGithubRepository("https://github.com/acme/shop.git")).toBe("acme/shop");
    expect(extractGithubRepository("https://user:token@github.com/acme/shop")).toBe("acme/shop");
    expect(extractGithubRepository("ssh://git@github.com/acme/shop.git")).toBe("acme/shop");
    expect(extractGithubRepository("git@github.com:acme/shop.git")).toBe("acme/shop");
    expect(extractGithubRepository("https://github.com/acme/.github")).toBe("acme/.github");
    expect(extractGithubRepository("git@github.com:acme/.github.git")).toBe("acme/.github");
  });

  test("rejects other hosts, SCP host spoofing, extra path segments, dot segments and local paths", () => {
    expect(extractGithubRepository("https://gitlab.com/acme/shop.git")).toBeUndefined();
    expect(extractGithubRepository("mirror.example:git@github.com:acme/shop.git")).toBeUndefined();
    expect(extractGithubRepository("git@github.com:acme/shop/extra.git")).toBeUndefined();
    expect(extractGithubRepository("https://github.com/acme/.")).toBeUndefined();
    expect(extractGithubRepository("https://github.com/acme/..")).toBeUndefined();
    expect(extractGithubRepository("https://github.com/acme/.git")).toBeUndefined();
    expect(extractGithubRepository("/home/dev/shop")).toBeUndefined();
    expect(extractGithubRepository("https://github.com.evil.test/acme/shop")).toBeUndefined();
    expect(extractGithubRepository("")).toBeUndefined();
    expect(() => requireGithubRepository("mirror.example:git@github.com:acme/shop.git")).toThrow(UsageError);
  });
});

describe("allowlisted payload mapper", () => {
  test("maps a run, calls and finding counts with the exact wire shape", () => {
    const mapped = toIngestRun(
      input({
        findings: [
          { severity: "Fix", count: 2 },
          { severity: "consider", count: 1 },
          { severity: "unknown", count: 9 },
        ],
      }),
    )!;
    expect(mapped).toEqual({
      id: "run-1",
      project: { key: "shop-12345678", name: "shop", repository: "acme/shop" },
      command: "local",
      targetKind: "branch",
      pr: null,
      state: "complete",
      stop: "success",
      engineVersion: "2.0.0-beta.5",
      effort: "high",
      startedAt: AT,
      endedAt: "2026-11-12T10:05:00.000Z",
      spentUsd: 0.42,
      findings: { blocker: 0, fix: 2, consider: 1, info: 0, muted: 0 },
      calls: [
        {
          operation: "review",
          label: "batch 1/1",
          model: "claude-opus-5-5",
          turns: 3,
          duration_ms: 1200,
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 5,
          cache_write_tokens: 0,
          cost_usd: 0.42,
          costKnown: true,
          terminal_reason: "success",
          auth: "subscription",
        },
      ],
    });
  });

  test("clamps amounts and counts, keeps null costs and caps calls at 200", () => {
    const calls = Array.from({ length: MAX_CALLS_PER_RUN + 5 }, (_, i) =>
      call(i + 1, { cost_usd: i === 0 ? null : 0.5, cost_known: i === 0 ? 0 : 1 }),
    );
    const mapped = toIngestRun(
      input({
        run: { ...run, cost_usd: 5000, effort: "unsafe effort!", wachiman_version: "bad version with spaces" },
        calls,
        findings: [{ severity: "blocker", count: 200_000 }],
      }),
    )!;
    expect(mapped.calls).toHaveLength(MAX_CALLS_PER_RUN);
    expect(mapped.calls[0]).toMatchObject({ cost_usd: null, costKnown: false });
    expect(mapped.spentUsd).toBe(1000);
    expect(mapped.effort).toBeNull();
    expect(mapped.engineVersion).toBe("unknown");
    expect(mapped.findings.blocker).toBe(100_000);
  });

  test("skips pending runs and unsafe ids or keys, and throws UsageError when a project lacks a GitHub origin", () => {
    expect(toIngestRun(input({ run: { ...run, state: "pending" } }))).toBeUndefined();
    expect(toIngestRun(input({ run: { ...run, id: "bad id/path" } }))).toBeUndefined();
    expect(toIngestRun(input({ project: { ...project, repo_key: "bad key" } }))).toBeUndefined();
    expect(toIngestRun(input({ run: { ...run, started_at: "yesterday" } }))).toBeUndefined();
    expect(() => toIngestRun(input({ project: { id: "p-1", repo_key: "shop-12345678", name: "shop" } }))).toThrow(UsageError);
    expect(() => toIngestRun(input({ project: { ...project, origin: "https://gitlab.com/acme/shop.git" } }))).toThrow(UsageError);
    expect(() => toIngestRun(input({ project: { ...project, origin: "/home/dev/shop" } }))).toThrow(UsageError);
    expect(() =>
      buildIngestBatches({
        machine: { id: "m-1" },
        runs: [input(), input({ run: { ...run, id: "run-2" }, project: { ...project, origin: "https://gitlab.com/acme/shop.git" } })],
      }),
    ).toThrow(UsageError);
  });

  test("never leaks paths, branches, SHAs, finding text, emails, credentials or tokens", () => {
    const sentinels = {
      path: "/home/alice/secret-repository/src/private-file.ts",
      branch: "feature/secret-branch-do-not-send",
      base: "1111111111111111111111111111111111111111",
      head: "2222222222222222222222222222222222222222",
      finding: "FINDING_TEXT_SECRET_123",
      topic: "secret-topic-token",
      email: "alice@example.com",
      token: "ghp_SECRETSYNC0123456789",
      password: "hunter2-password",
      files: "src/secret-file.ts",
      prompt: "PROMPT_TEXT_NEVER_SENT",
    };
    const rawRun = {
      ...run,
      branch: sentinels.branch,
      base_sha: sentinels.base,
      head_sha: sentinels.head,
      model: "claude-opus-5-5",
      provider: "claude-code",
      profile: sentinels.email,
    };
    const rawProject = {
      ...project,
      root: sentinels.path,
      name: "shop",
      origin: `https://alice%40example.com:${sentinels.token}@github.com/acme/shop.git`,
    };
    const rawCall = {
      ...call(1),
      prompt: sentinels.prompt,
      error: sentinels.finding,
    };
    const rawFinding = {
      severity: "fix",
      topic: sentinels.topic,
      text: sentinels.finding,
      count: 1,
    };
    const raw = {
      run: rawRun,
      project: rawProject,
      calls: [rawCall],
      findings: [rawFinding],
    } as unknown as RunForIngest;
    const built = buildIngestBatches({
      machine: { id: "m-1" },
      label: "laptop-alice",
      runs: [raw, input({ run: { ...run, id: "run-2" } })],
    });
    expect(built.requests).toHaveLength(1);
    expect(built.runs).toBe(2);
    const text = JSON.stringify(built.requests);
    for (const sentinel of Object.values(sentinels)) expect(text).not.toContain(sentinel);
    const first = built.requests[0]!.runs[0]!;
    expect(first.project).toEqual({ key: "shop-12345678", name: "shop", repository: "acme/shop" });
    expect(Object.keys(first).sort()).toEqual(
      [
        "calls",
        "command",
        "effort",
        "endedAt",
        "engineVersion",
        "findings",
        "id",
        "pr",
        "project",
        "spentUsd",
        "startedAt",
        "state",
        "stop",
        "targetKind",
      ].sort(),
    );
    expect(Object.keys(first.calls[0]!).sort()).toEqual(
      [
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
        "terminal_reason",
        "turns",
      ].sort(),
    );
  });

  test("sends closed terminal reasons, never the stored text", () => {
    const reasons = ["no result: /home/dev/shop/a.ts", "ran", "failed", "segfault", "", null];
    const mapped = toIngestRun(input({ calls: reasons.map((terminal_reason, i) => call(i + 1, { terminal_reason })) }))!;
    expect(mapped.calls.map((c) => c.terminal_reason)).toEqual(["no result", "success", "error", "other", null, null]);
  });

  test("a rank call is api-key, and an unrecorded credential stays unknown", () => {
    const calls = [call(1), call(2, { operation: "rank" })];
    const auths = (credential: string | null) => toIngestRun(input({ run: { ...run, credential }, calls }))!.calls.map((c) => c.auth);
    expect(auths("subscription")).toEqual(["subscription", "api-key"]);
    expect(auths("unknown")).toEqual(["unknown", "api-key"]);
    expect(auths(null)).toEqual(["unknown", "api-key"]);
  });

  test("chunks runs into batches of at most 50", () => {
    const runs = Array.from({ length: MAX_RUNS_PER_BATCH + 1 }, (_, i) => input({ run: { ...run, id: `run-${i + 1}` } }));
    const built = buildIngestBatches({ machine: { id: "m-1" }, runs });
    expect(built.requests.map((r) => r.runs.length)).toEqual([50, 1]);
    expect(built.requests.every((r) => r.schema === INGEST_SCHEMA && r.machine.id === "m-1")).toBe(true);
    expect(built.runs).toBe(51);
  });

  test("chunks heavy runs by the 512 KiB body limit", () => {
    const long = "x".repeat(200);
    const calls = Array.from({ length: 200 }, (_, i) => call(i + 1, { operation: long, label: long, model: long }));
    const heavy = Array.from({ length: 4 }, (_, i) => input({ run: { ...run, id: `big-${i + 1}` }, calls, findings: [] }));
    const built = buildIngestBatches({ machine: { id: "m-1" }, runs: heavy });
    expect(built.requests.length).toBeGreaterThan(1);
    for (const request of built.requests)
      expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(built.requests.flatMap((r) => r.runs.map((x) => x.id)).sort()).toEqual(["big-1", "big-2", "big-3", "big-4"]);
  });

  test("rejects a single run over the body limit both alone and after a normal run", () => {
    const huge = "\uD800".repeat(200);
    const calls = Array.from({ length: 200 }, (_, i) => call(i + 1, { operation: huge, label: huge, model: huge, terminal_reason: huge }));
    const bad = input({ run: { ...run, id: "huge-1" }, calls, findings: [] });
    expect(() => buildIngestBatches({ machine: { id: "m-1" }, runs: [bad] })).toThrow(/exceeds/);
    expect(() => buildIngestBatches({ machine: { id: "m-1" }, runs: [input(), bad] })).toThrow(/exceeds/);
  });

  test("rejects an invalid machine id and drops an unsafely shaped machine label", () => {
    expect(() => buildIngestBatches({ machine: { id: "../bad" }, runs: [] })).toThrow();
    const built = buildIngestBatches({ machine: { id: "m-1" }, label: "bad label with spaces!", runs: [input()] });
    expect(built.requests[0]!.machine).toEqual({ id: "m-1" });
  });
});
