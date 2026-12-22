import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { spawnGit, type GitRunner } from "../evidence";
import { credentialsPath, writeCredentials } from "../ledger-read/credentials";
import { parseLedgerArgs, runLedger } from "../ledger-read/command";
import { parseLocalArgs, runLocal } from "../local";
import { parseAskArgs, runAsk } from "../local-ask";
import type { ProviderAdapter } from "../providers/types";
import { branchRepo, removeTempRepos } from "../../test/support/temp-repo";
import { readSyncConfig, syncConfigPath, writeSyncConfig } from "./config";
import { resolveCurrentCheckout } from "./db";
import { pushUsage, type PushDeps } from "./push";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix = "wachiman-ledger-push-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const tempHome = () => join(tempDir(), ".wachiman");
const TOKEN = "sync-SECRET-0123456789abcdef";
const URL_ = "https://ledger.example.test";
const NOW = new Date("2026-11-12T12:00:00Z");
const AT = "2026-11-12T10:00:00.000Z";
const SECRET_PATH = "/home/alice/private-project/src/secret-file.ts";
const SECRET_BRANCH = "feature/secret-branch-do-not-send";
const SECRET_SHA = "3333333333333333333333333333333333333333";
const SECRET_FINDING = "FINDING_TEXT_SECRET_456";
const CURRENT_KEY = "shop-12345678";
const CURRENT_ORIGIN = "git@github.com:acme/shop.git";

interface FixtureOptions {
  runs?: number;
  monorepoChild?: boolean;
}
function fixture({ runs = 1, monorepoChild = false }: FixtureOptions = {}) {
  const home = tempHome();
  const dbPath = join(home, "usage.sqlite");
  writeCredentials(home, { url: URL_, token: TOKEN });
  const db = new Database(dbPath);
  db.run(readFileSync(join(import.meta.dir, "..", "usage", "schema", "schema.sql"), "utf8"));
  db.run("insert into machines (id, created_at) values ('m-1', ?)", [AT]);
  db.run("insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-1', ?, ?, 'shop', 'u-1', 0, ?)", [
    CURRENT_KEY,
    SECRET_PATH,
    AT,
  ]);
  // docs/features/spend-report.md#decisions
  db.run(
    "insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-other', 'personal-87654321', '', 'personal', 'u-2', 1, ?)",
    [AT],
  );
  if (monorepoChild) {
    db.run(
      "insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-1-sub', ?, 'packages/api', 'shop', 'u-3', 0, ?)",
      [CURRENT_KEY, AT],
    );
  }
  const addRun = (id: string, project: string, state: string) => {
    db.run(
      `insert into runs (id, project_id, machine_id, command, target_kind, branch, head_sha, wachiman_version, provider, credential,
                         state, stop, cost_usd, started_at, ended_at)
       values (?, ?, 'm-1', 'local', 'branch', ?, ?, '2.0.0-beta.5', 'claude-code', 'subscription', ?, 'complete', 0.42, ?, ?)`,
      [id, project, SECRET_BRANCH, SECRET_SHA, state, AT, AT],
    );
    db.run(
      `insert into calls (id, run_id, seq, operation, label, model, state, turns, duration_ms, input_tokens, output_tokens,
                          cache_read_tokens, cache_write_tokens, cost_usd, cost_known, terminal_reason, started_at, ended_at)
       values (?, ?, 1, 'review', 'batch 1/1', 'claude-opus-5-5', 'complete', 3, 1000, 100, 20, 0, 0, 0.42, 1, 'completed', ?, ?)`,
      [`c-${id}`, id, AT, AT],
    );
    db.run("insert into run_findings (run_id, severity, topic, count) values (?, 'fix', ?, 1)", [id, SECRET_FINDING]);
    db.run("insert into run_files (run_id, path, reviewed) values (?, ?, 1)", [id, SECRET_PATH]);
  };
  for (let i = 1; i <= runs; i++) addRun(`r-${i}`, "p-1", "complete");
  addRun("r-failed", "p-1", "failed");
  addRun("r-pending", "p-1", "pending");
  addRun("r-other", "p-other", "complete");
  if (monorepoChild) addRun("r-sub", "p-1-sub", "complete");
  db.run("update runs set state = 'pending', stop = null where id = 'r-pending'");
  db.close();
  return { home, dbPath };
}

function query(home: string, sql: string, ...params: (string | number | null)[]) {
  const db = new Database(join(home, "usage.sqlite"), { readonly: true });
  try {
    return db.query(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

interface SeenRequest {
  url: string;
  init: RequestInit | undefined;
  body:
    | {
        schema: number;
        machine: { id: string; label?: string };
        runs: { id: string; project: { key: string; name: string; repository: string }; calls?: unknown[] }[];
      }
    | undefined;
}
function fakeFetch(respond: (request: SeenRequest, call: number) => Response | Promise<Response>) {
  const requests: SeenRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const arg = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const request = { url: arg, init, body };
    requests.push(request);
    return respond(request, requests.length);
  }) as typeof fetch;
  return { fn, requests };
}
const ok = (accepted: string[], updated: string[] = [], duplicate: string[] = []) =>
  new Response(JSON.stringify({ account: "acct-1", accepted, updated, duplicate }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const deps = (
  fetchFn: PushDeps["fetch"],
  slept: number[] = [],
  checkout: { repoKey: string; origin?: string } = { repoKey: CURRENT_KEY, origin: CURRENT_ORIGIN },
): PushDeps => ({
  fetch: fetchFn,
  now: () => NOW,
  sleep: async (ms) => {
    slept.push(ms);
  },
  currentCheckout: () => checkout,
});

function fakeGitFor(commonDir: string | null, origin?: string): GitRunner {
  return (args) => {
    const key = args.join(" ");
    if (key === "rev-parse --git-common-dir") {
      return commonDir === null
        ? { status: 128, stdout: "", stderr: "not a git repository" }
        : { status: 0, stdout: `${commonDir}\n`, stderr: "" };
    }
    if (key === "remote get-url origin") {
      return origin === undefined
        ? { status: 2, stdout: "", stderr: "error: No such remote 'origin'" }
        : { status: 0, stdout: `${origin}\n`, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected git args: ${key}` };
  };
}

describe("ledger push", () => {
  test("uploads finished runs for the current repository only, sends the allowlisted body, and marks confirmed runs and calls once", async () => {
    const { home } = fixture();
    const ids = ["r-1", "r-failed"];
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result).toMatchObject({ dryRun: false, repository: "acme/shop", account: "acct-1", batches: 1, runs: 2, confirmed: 2 });
    expect(f.requests).toHaveLength(1);
    const [req] = f.requests;
    expect(req!.url).toBe(`${URL_}/v1/ingest`);
    expect(req!.init?.method).toBe("POST");
    expect(req!.init?.redirect).toBe("error");
    expect(new Headers(req!.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(req!.init?.headers).get("content-type")).toBe("application/json");
    expect(req!.body!.schema).toBe(1);
    expect(req!.body!.machine).toEqual({ id: "m-1" });
    expect(req!.body!.runs.map((r) => r.id)).toEqual(ids);
    expect(req!.body!.runs.every((r) => r.project.repository === "acme/shop")).toBe(true);
    const text = JSON.stringify(req!.body);
    expect(text).toContain("acme/shop");
    expect(text).not.toContain("personal");
    expect(text).not.toContain("r-other");
    for (const secret of [SECRET_PATH, SECRET_BRANCH, SECRET_SHA, SECRET_FINDING, TOKEN]) expect(text).not.toContain(secret);
    expect(query(home, "select id, uploaded_at from runs where uploaded_at is not null order by id")).toEqual([
      { id: "r-1", uploaded_at: NOW.toISOString() },
      { id: "r-failed", uploaded_at: NOW.toISOString() },
    ]);
    expect(query(home, "select id, uploaded_at from calls where uploaded_at is not null order by id")).toEqual([
      { id: "c-r-1", uploaded_at: NOW.toISOString() },
      { id: "c-r-failed", uploaded_at: NOW.toISOString() },
    ]);
    expect(query(home, "select uploaded_at from runs where id = 'r-other'")[0]!.uploaded_at).toBeNull();
    const second = await pushUsage(
      home,
      {},
      {},
      deps(async () => ok([])),
    );
    expect(second.batches).toBe(0);
    expect(second.runs).toBe(0);
  });

  test("includes all project roots of the current repository while leaving other repositories untouched", async () => {
    const { home } = fixture({ monorepoChild: true });
    writeSyncConfig(home, { machineLabel: "laptop-alice" });
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result.runs).toBe(3);
    expect(f.requests[0]!.body!.machine).toEqual({ id: "m-1", label: "laptop-alice" });
    expect(f.requests[0]!.body!.runs.map((r) => r.id).sort()).toEqual(["r-1", "r-failed", "r-sub"]);
  });

  test("refuses locally with UsageError before any network call when origin is missing, non-GitHub, or SCP-spoofed", async () => {
    const { home } = fixture();
    const dir = tempDir("wachiman-git-sync-");
    for (const origin of [undefined, "https://gitlab.com/acme/shop.git", "mirror.example:git@github.com:acme/shop.git"]) {
      const f = fakeFetch(() => ok([]));
      const pushDeps: PushDeps = {
        fetch: f.fn,
        now: () => NOW,
        sleep: async () => {},
        currentCheckout: () => resolveCurrentCheckout(dir, fakeGitFor(dir, origin)),
      };
      await expect(pushUsage(home, {}, {}, pushDeps)).rejects.toBeInstanceOf(UsageError);
      await expect(pushUsage(home, {}, { dryRun: true }, pushDeps)).rejects.toBeInstanceOf(UsageError);
      expect(f.requests).toHaveLength(0);
    }
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("refuses locally with UsageError before any network call when cwd is not a git repository", async () => {
    const { home } = fixture();
    const nonGitDir = tempDir("wachiman-not-git-");
    const f = fakeFetch(() => ok([]));
    const pushDeps: PushDeps = {
      fetch: f.fn,
      now: () => NOW,
      sleep: async () => {},
      currentCheckout: () => resolveCurrentCheckout(nonGitDir, fakeGitFor(null)),
    };
    await expect(pushUsage(home, {}, {}, pushDeps)).rejects.toBeInstanceOf(UsageError);
    await expect(pushUsage(home, {}, { dryRun: true }, pushDeps)).rejects.toBeInstanceOf(UsageError);
    expect(f.requests).toHaveLength(0);
  });

  test("push with --machine overrides stored machineLabel for one push without modifying sync.json", async () => {
    const { home } = fixture();
    writeSyncConfig(home, { machineLabel: "stored-label" });
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, { machine: "override-label" }, deps(f.fn));
    expect(result.confirmed).toBe(2);
    expect(f.requests[0]!.body!.machine).toEqual({ id: "m-1", label: "override-label" });
    expect(readSyncConfig(home)).toEqual({ machineLabel: "stored-label" });
  });

  test("returns zero batches and makes no request when the current repository has no finished runs", async () => {
    const { home } = fixture();
    const f = fakeFetch(() => ok([]));
    const out: string[] = [];
    const otherCheckout = { repoKey: "unseen-99999999", origin: "https://github.com/acme/other.git" };
    const code = await runLedger(
      { action: "push" },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: () => {}, push: deps(f.fn, [], otherCheckout) },
    );
    expect(code).toBe(0);
    expect(f.requests).toHaveLength(0);
    expect(out.join("")).toContain("Nothing to push: no finished local runs for acme/other.");
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("reports skipped runs explicitly when every pending run for the current repository fails payload validation", async () => {
    const { home } = fixture({ runs: 0 });
    const db = new Database(join(home, "usage.sqlite"));
    db.run("delete from runs where project_id = 'p-1'");
    db.run(
      `insert into runs (id, project_id, machine_id, command, target_kind, wachiman_version, provider, credential,
                         state, stop, cost_usd, started_at, ended_at)
       values ('bad id/path', 'p-1', 'm-1', 'local', 'branch', '2.0.0-beta.5', 'claude-code', 'subscription', 'complete', 'complete', 0.1, ?, ?)`,
      [AT, AT],
    );
    db.close();
    const f = fakeFetch(() => ok([]));
    const out: string[] = [];
    const code = await runLedger(
      { action: "push" },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: () => {}, push: deps(f.fn) },
    );
    expect(code).toBe(0);
    expect(f.requests).toHaveLength(0);
    expect(out.join("")).toContain("1 finished local run for acme/shop skipped");
  });

  test("only ids confirmed by the answer are marked, and the rest are sent again", async () => {
    const { home } = fixture();
    const first = fakeFetch(() => ok(["r-1"]));
    await pushUsage(home, {}, {}, deps(first.fn));
    expect(first.requests[0]!.body!.runs.map((r) => r.id)).toEqual(["r-1", "r-failed"]);
    expect(query(home, "select id from runs where uploaded_at is not null")).toEqual([{ id: "r-1" }]);
    expect(query(home, "select id from calls where uploaded_at is not null")).toEqual([{ id: "c-r-1" }]);
    const second = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    await pushUsage(home, {}, {}, deps(second.fn));
    expect(second.requests.map((r) => r.body!.runs.map((x) => x.id))).toEqual([["r-failed"]]);
  });

  test("calls past the 200-call cap are reported and never marked uploaded", async () => {
    const { home } = fixture();
    const db = new Database(join(home, "usage.sqlite"));
    for (let i = 2; i <= 205; i++)
      db.run(
        `insert into calls (id, run_id, seq, operation, label, model, state, turns, duration_ms, input_tokens, output_tokens,
                            cache_read_tokens, cache_write_tokens, cost_usd, cost_known, terminal_reason, started_at, ended_at)
         values (?, 'r-1', ?, 'review', 'b', 'm', 'complete', 1, 1, 1, 1, 0, 0, 0.01, 1, 'completed', ?, ?)`,
        [`c-extra-${i}`, i, AT, AT],
      );
    db.close();
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result.droppedCalls).toBe(5);
    const sent = f.requests[0]!.body!.runs.find((r) => r.id === "r-1")!;
    expect(sent.calls).toHaveLength(200);
    expect(query(home, "select count(*) as n from calls where run_id = 'r-1' and uploaded_at is not null")[0]!.n).toBe(200);
    expect(query(home, "select count(*) as n from calls where run_id = 'r-1' and uploaded_at is null")[0]!.n).toBe(5);
  });

  test("DO_NOT_TRACK stops explicit pushes unless dry-run", async () => {
    const { home } = fixture();
    const f = fakeFetch(() => ok(["r-1", "r-failed"]));
    await expect(pushUsage(home, { DO_NOT_TRACK: "1" }, {}, deps(f.fn))).rejects.toBeInstanceOf(UsageError);
    expect(f.requests).toHaveLength(0);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
    const dry = await pushUsage(home, { DO_NOT_TRACK: "1" }, { dryRun: true }, deps(f.fn));
    expect(dry).toMatchObject({ dryRun: true, repository: "acme/shop", runs: 2 });
    expect(f.requests).toHaveLength(0);
  });

  test("chunks more than 50 runs into batches of at most 50", async () => {
    const { home } = fixture({ runs: 51 });
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result.batches).toBe(2);
    expect(result.runs).toBe(52);
    expect(f.requests.map((r) => r.body!.runs.length)).toEqual([50, 2]);
  });

  test("dry run counts without credentials, network or watermarks", async () => {
    const home = tempHome();
    const { home: seededHome } = fixture();
    const f = fakeFetch(() => ok([]));
    const seeded = await pushUsage(seededHome, {}, { dryRun: true }, deps(f.fn));
    expect(seeded).toMatchObject({ dryRun: true, repository: "acme/shop", batches: 1, runs: 2, calls: 2, confirmed: 0 });
    expect(f.requests).toHaveLength(0);
    expect(query(seededHome, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
    const bare = await pushUsage(home, {}, { dryRun: true }, deps(f.fn));
    expect(bare).toMatchObject({ dryRun: true, repository: "acme/shop", batches: 0, runs: 0 });
  });

  test("403 not_linked names the repository and instructs the user to link and approve it without marking rows", async () => {
    const { home } = fixture();
    const f = fakeFetch(
      () =>
        new Response(JSON.stringify({ reason: "not_linked", detail: "repo not approved" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    );
    const error = (await pushUsage(home, {}, {}, deps(f.fn)).catch((e) => e)) as Error;
    expect(error.message).toMatch(/403 not_linked/);
    expect(error.message).toContain("acme/shop");
    expect(error.message).toMatch(/link and approve/i);
    expect(error.message).not.toMatch(/read-only/i);
    expect(error.message).not.toContain(TOKEN);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
    expect(query(home, "select count(*) as n from calls where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("403 forbidden (read-only token) and generic 403 stay distinct from not_linked without leaking the token", async () => {
    for (const [body, mustMatch] of [
      [{ reason: "forbidden", detail: "read-only" }, /403 forbidden.*read-only.*sync-scoped/i],
      [{ reason: TOKEN, detail: TOKEN }, /403\): check that your sync token/i],
      ["plain text", /403\): check that your sync token.*linked and approved/i],
    ] as const) {
      const { home } = fixture();
      const f = fakeFetch(() =>
        typeof body === "string"
          ? new Response(body, { status: 403, headers: { "content-type": "text/plain" } })
          : new Response(JSON.stringify(body), { status: 403, headers: { "content-type": "application/json" } }),
      );
      const error = (await pushUsage(home, {}, {}, deps(f.fn)).catch((e) => e)) as Error;
      expect(error.message).toMatch(mustMatch);
      expect(error.message).not.toMatch(/not_linked/);
      expect(error.message).not.toContain(TOKEN);
      expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
      expect(query(home, "select count(*) as n from calls where uploaded_at is not null")[0]!.n).toBe(0);
    }
  });

  test("401 unauthorized and redirect errors never include the token and leave rows unmarked", async () => {
    const { home } = fixture();
    const f401 = fakeFetch(
      () =>
        new Response(JSON.stringify({ reason: "unauthorized", detail: "bad" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );
    const err401 = (await pushUsage(home, {}, {}, deps(f401.fn)).catch((e) => e)) as Error;
    expect(err401.message).toMatch(/401|sync token/);
    expect(err401.message).not.toContain(TOKEN);
    const fRedirect = fakeFetch(() => {
      throw new TypeError("fetch failed: redirect mode is set to error");
    });
    const errRedirect = (await pushUsage(home, {}, {}, deps(fRedirect.fn)).catch((e) => e)) as Error;
    expect(errRedirect.message).toMatch(/redirected/);
    expect(errRedirect.message).not.toContain(TOKEN);
    const f302 = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }));
    const err302 = (await pushUsage(home, {}, {}, deps(f302.fn)).catch((e) => e)) as Error;
    expect(err302.message).toMatch(/redirected/);
    expect(err302.message).not.toContain(TOKEN);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
    expect(query(home, "select count(*) as n from calls where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("429 and 503 wait for Retry-After and retry the same batch without losing the rows", async () => {
    const { home } = fixture();
    const slept: number[] = [];
    const responses = [
      new Response(null, { status: 429, headers: { "retry-after": "1" } }),
      new Response(null, { status: 503, headers: { "retry-after": "2" } }),
      ok(["r-1", "r-failed"]),
    ];
    const f = fakeFetch(() => responses.shift()!);
    const result = await pushUsage(home, {}, {}, deps(f.fn, slept));
    expect(slept).toEqual([1000, 2000]);
    expect(f.requests).toHaveLength(3);
    expect(result.runs).toBe(2);
    expect(query(home, "select count(*) as n from runs where uploaded_at is null and id in ('r-1','r-failed')")[0]!.n).toBe(0);
  });

  test("an exhausted 503 leaves every row unmarked for the next run", async () => {
    const { home } = fixture();
    const f = fakeFetch(() => new Response(null, { status: 503, headers: { "retry-after": "0" } }));
    const error = (await pushUsage(home, {}, {}, deps(f.fn)).catch((e) => e)) as Error;
    expect(error.message).toMatch(/busy/);
    expect(f.requests).toHaveLength(3);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("without a connected ledger a push to send fails without network", async () => {
    const { home } = fixture();
    rmSync(credentialsPath(home));
    const f = fakeFetch(() => ok([]));
    await expect(pushUsage(home, {}, {}, deps(f.fn))).rejects.toBeInstanceOf(UsageError);
    expect(f.requests).toHaveLength(0);
  });
});

describe("CLI push, sync-config and no auto-sync", () => {
  test("argument parsing accepts on-demand push and sync-config flags and rejects removed auto and sweep flags", () => {
    expect(parseLedgerArgs(["push", "--dry-run", "--machine", "laptop-1"])).toEqual({
      action: "push",
      dryRun: true,
      machine: "laptop-1",
    });
    expect(parseLedgerArgs(["sync-config", "--machine=laptop-1", "--status"])).toEqual({
      action: "sync-config",
      machine: "laptop-1",
      status: true,
    });
    expect(() => parseLedgerArgs(["push", "--all"])).toThrow(UsageError);
    expect(() => parseLedgerArgs(["push", "--machine"])).toThrow(UsageError);
    for (const removed of [
      ["sync-config", "--auto", "on"],
      ["sync-config", "--auto", "off"],
      ["sync-config", "--all-projects"],
      ["sync-config", "--per-project"],
      ["sync-config", "--enable-project"],
      ["sync-config", "--disable-project"],
    ]) {
      expect(() => parseLedgerArgs(removed)).toThrow(UsageError);
    }
  });

  test("ledger push --dry-run prints repository and counts through runLedger with no request", async () => {
    const { home } = fixture();
    const out: string[] = [];
    const err: string[] = [];
    const f = fakeFetch(() => ok([]));
    const code = await runLedger(
      { action: "push", dryRun: true },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: (t) => err.push(t), push: deps(f.fn) },
    );
    expect(code).toBe(0);
    expect(out.join("")).toContain("Dry run");
    expect(out.join("")).toContain("acme/shop");
    expect(out.join("")).toContain("2 runs");
    expect(out.join("")).toContain("2 calls");
    expect(err).toEqual([]);
    expect(f.requests).toHaveLength(0);
    await expect(
      runLedger(
        { action: "push", machine: "bad label" },
        { WACHIMAN_HOME: home },
        { stdout: () => {}, stderr: () => {}, push: deps(f.fn) },
      ),
    ).rejects.toBeInstanceOf(UsageError);
  });

  test("sync-config writes sync.json at 0600 with machineLabel only", async () => {
    const { home } = fixture();
    const out: string[] = [];
    const code = await runLedger(
      { action: "sync-config", machine: "laptop-1", status: true },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: () => {} },
    );
    expect(code).toBe(0);
    expect(statSync(syncConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8"))).toEqual({ machineLabel: "laptop-1" });
    expect(readSyncConfig(home)).toEqual({ machineLabel: "laptop-1" });
    expect(out.join("")).toContain("on-demand");
    expect(out.join("")).toContain("laptop-1");
  });

  test("local, loop and ask source files have no ledger-sync hook", () => {
    for (const rel of ["../local.ts", "../local-ask.ts", "../local-usage.ts", "../loop/command.ts"]) {
      const source = readFileSync(join(import.meta.dir, rel), "utf8");
      expect(source).not.toMatch(/ledger-sync|autoSync|triggerAutoSync/);
    }
  });

  test("running local and ask never contacts the ledger even with credentials and legacy auto:true sync.json", async () => {
    const repo = branchRepo();
    expect(spawnGit(["remote", "add", "origin", CURRENT_ORIGIN], { cwd: repo.dir, timeoutMs: 5000 }).status).toBe(0);
    const home = tempHome();
    const hits: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        hits.push(`${req.method} ${new URL(req.url).pathname}`);
        const body = (await req.json().catch(() => ({ runs: [] }))) as { runs?: { id: string }[] };
        return ok((body.runs ?? []).map((r) => r.id));
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      writeCredentials(home, { url, token: TOKEN });
      writeSyncConfig(home, {});
      writeFileSync(syncConfigPath(home), JSON.stringify({ mode: "all", auto: true, machineLabel: "laptop-1" }));
      const provider: ProviderAdapter = {
        name: "claude-code",
        auth: "subscription",
        preflight: () => {},
        modelLabel: () => "Claude Sonnet 5.5",
        leaksSecret: () => false,
        run: async (request) => {
          const schema = request.outputSchema as { properties?: Record<string, unknown> } | undefined;
          const isAsk = Boolean(schema?.properties?.sections);
          return {
            structuredOutput: isAsk
              ? { sections: [{ title: "Summary", body: "Change summary.", refs: [] }], not_answered: "" }
              : { files_reviewed: ["src/a.ts"], files_skipped: [], findings: [], contracts: [], thread_replies: [], summary: "clean" },
            costUsd: 0.01,
            costKnown: true,
            model: "claude-sonnet-5-5",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            turns: 1,
            durationMs: 10,
            terminalReason: "success",
            isError: false,
            raw: {},
          };
        },
      };
      const fakeSpawn: NonNullable<Parameters<typeof runLocal>[4]>["spawn"] = (_binary, args) =>
        args[0] === "--version"
          ? { status: 0, stdout: "2.1.304\n", stderr: "" }
          : { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), stderr: "" };
      const env = { WACHIMAN_HOME: home, WACHIMAN_TELEMETRY: "0", WACHIMAN_CONTEXT_GRAPH: "0" };
      const localCode = await runLocal(
        parseLocalArgs(["--base", "main", "--no-verify"]),
        repo.dir,
        env,
        { stdout: () => {}, stderr: () => {}, engineVersion: "2.0.0-test" },
        { getProvider: () => provider, spawn: fakeSpawn },
      );
      expect(localCode).toBe(0);
      const askCode = await runAsk(
        parseAskArgs(["--base", "main", "what", "changed?"]),
        repo.dir,
        env,
        { stdout: () => {}, stderr: () => {}, engineVersion: "2.0.0-test" },
        { getProvider: () => provider, spawn: fakeSpawn },
      );
      expect(askCode).toBe(0);
      expect(hits).toEqual([]);
      expect(query(home, "select count(*) as n from runs where state = 'complete'")[0]!.n).toBe(2);
      expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
      const pushed = await pushUsage(
        home,
        env,
        {},
        {
          fetch: (input, init) => fetch(input, init),
          now: () => NOW,
          sleep: async () => {},
          currentCheckout: () => resolveCurrentCheckout(repo.dir),
        },
      );
      expect(pushed).toMatchObject({ repository: "acme/shop", runs: 2, batches: 1, confirmed: 2 });
      expect(hits).toEqual(["POST /v1/ingest"]);
      expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});
