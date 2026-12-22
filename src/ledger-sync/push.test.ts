import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { repositoryKey } from "../history/store";
import { credentialsPath, writeCredentials } from "../ledger-read/credentials";
import { parseLedgerArgs, runLedger } from "../ledger-read/command";
import { readSyncConfig, syncConfigPath } from "./config";
import { autoSyncAfterRun, pushUsage, setProjectSend, type PushDeps } from "./push";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-ledger-push-"));
  temps.push(dir);
  return join(dir, ".wachiman");
};
const TOKEN = "sync-SECRET-0123456789abcdef";
const URL_ = "https://ledger.example.test";
const NOW = new Date("2026-11-12T12:00:00Z");
const AT = "2026-11-12T10:00:00.000Z";
const SECRET_PATH = "/home/alice/private-project/src/secret-file.ts";
const SECRET_BRANCH = "feature/secret-branch-do-not-send";
const SECRET_SHA = "3333333333333333333333333333333333333333";
const SECRET_FINDING = "FINDING_TEXT_SECRET_456";

interface FixtureOptions {
  runs?: number;
  send?: boolean;
  auto?: boolean;
}
function fixture({ runs = 1, send = true, auto = false }: FixtureOptions = {}) {
  const home = tempHome();
  const dbPath = join(home, "usage.sqlite");
  writeCredentials(home, { url: URL_, token: TOKEN });
  const db = new Database(dbPath);
  db.run(readFileSync(join(import.meta.dir, "..", "usage", "schema", "schema.sql"), "utf8"));
  db.run("insert into machines (id, created_at) values ('m-1', ?)", [AT]);
  db.run(
    "insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-1', 'shop-12345678', ?, 'shop', 'u-1', ?, ?)",
    [SECRET_PATH, send ? 1 : 0, AT],
  );
  db.run(
    "insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-2', 'disabled-87654321', '', 'disabled', 'u-2', 0, ?)",
    [AT],
  );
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
  addRun("r-disabled", "p-2", "complete");
  db.run("update runs set state = 'pending', stop = null where id = 'r-pending'");
  if (auto) {
    const { writeSyncConfig } = require("./config") as typeof import("./config");
    writeSyncConfig(home, { mode: "per-project", auto: true });
  }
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
  body: { schema: number; machine: { id: string; label?: string }; runs: { id: string; calls?: unknown[] }[] } | undefined;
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
const deps = (fetchFn: PushDeps["fetch"], slept: number[] = []): PushDeps => ({
  fetch: fetchFn,
  now: () => NOW,
  sleep: async (ms) => {
    slept.push(ms);
  },
  originForProject: () => "git@github.com:acme/shop.git",
});

describe("ledger push", () => {
  test("uploads finished enabled runs, sends the allowlisted body, and marks confirmed runs and calls once", async () => {
    const { home } = fixture();
    const ids = ["r-1", "r-failed"];
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result).toMatchObject({ dryRun: false, account: "acct-1", batches: 1, projects: 1, runs: 2, confirmed: 2 });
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
    const text = JSON.stringify(req!.body);
    expect(text).toContain("acme/shop");
    for (const secret of [SECRET_PATH, SECRET_BRANCH, SECRET_SHA, SECRET_FINDING, TOKEN]) expect(text).not.toContain(secret);
    expect(query(home, "select id, uploaded_at from runs where uploaded_at is not null order by id")).toEqual([
      { id: "r-1", uploaded_at: NOW.toISOString() },
      { id: "r-failed", uploaded_at: NOW.toISOString() },
    ]);
    expect(query(home, "select id, uploaded_at from calls where uploaded_at is not null order by id")).toEqual([
      { id: "c-r-1", uploaded_at: NOW.toISOString() },
      { id: "c-r-failed", uploaded_at: NOW.toISOString() },
    ]);
    const second = await pushUsage(
      home,
      {},
      {},
      deps(async () => ok([])),
    );
    expect(second.batches).toBe(0);
    expect(second.runs).toBe(0);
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
    expect(dry).toMatchObject({ dryRun: true, runs: 2 });
    expect(f.requests).toHaveLength(0);
  });

  test("a push with a time budget stops before sleeping past it and leaves rows unmarked", async () => {
    const { home } = fixture();
    const slept: number[] = [];
    const f = fakeFetch(() => new Response(null, { status: 429, headers: { "retry-after": "300" } }));
    const error = (await pushUsage(home, {}, { deadlineMs: 1000 }, deps(f.fn, slept)).catch((e) => e)) as Error;
    expect(error.message).toMatch(/time budget/);
    expect(slept).toEqual([]);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
  });

  test("chunks more than 50 runs into batches of at most 50", async () => {
    const { home } = fixture({ runs: 51 });
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, {}, deps(f.fn));
    expect(result.batches).toBe(2);
    expect(result.runs).toBe(52);
    expect(f.requests.map((r) => r.body!.runs.length)).toEqual([50, 2]);
  });

  test("--all sends every project and a stored machine label is included", async () => {
    const { home } = fixture({ send: false });
    const { writeSyncConfig } = await import("./config");
    writeSyncConfig(home, { mode: "per-project", auto: false, machineLabel: "laptop-alice" });
    const none = await pushUsage(
      home,
      {},
      { dryRun: true },
      deps(async () => ok([])),
    );
    expect(none.runs).toBe(0);
    const f = fakeFetch((req) => ok(req.body!.runs.map((r) => r.id)));
    const result = await pushUsage(home, {}, { all: true }, deps(f.fn));
    expect(result.runs).toBe(3);
    expect(result.projects).toBe(2);
    expect(f.requests[0]!.body!.machine).toEqual({ id: "m-1", label: "laptop-alice" });
    expect(f.requests[0]!.body!.runs.map((r) => r.id).sort()).toEqual(["r-1", "r-disabled", "r-failed"]);
  });

  test("dry run counts without credentials, network or watermarks", async () => {
    const home = tempHome();
    const { home: seededHome } = fixture();
    const f = fakeFetch(() => ok([]));
    const seeded = await pushUsage(seededHome, {}, { dryRun: true }, deps(f.fn));
    expect(seeded).toMatchObject({ dryRun: true, batches: 1, runs: 2, calls: 2, confirmed: 0 });
    expect(f.requests).toHaveLength(0);
    expect(query(seededHome, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
    const bare = await pushUsage(home, {}, { dryRun: true }, deps(f.fn));
    expect(bare).toMatchObject({ dryRun: true, batches: 0, runs: 0 });
  });

  test("401, 403 read-only token and redirect errors never include the token and leave rows unmarked", async () => {
    for (const [status, body, pattern] of [
      [401, { reason: "unauthorized", detail: "bad" }, /401|sync token/],
      [403, { reason: "forbidden", detail: "read-only" }, /403|read-only/],
    ] as const) {
      const { home } = fixture();
      const f = fakeFetch(() => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
      const error = (await pushUsage(home, {}, {}, deps(f.fn)).catch((e) => e)) as Error;
      expect(error.message).toMatch(pattern);
      expect(error.message).not.toContain(TOKEN);
      expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(0);
      expect(query(home, "select count(*) as n from calls where uploaded_at is not null")[0]!.n).toBe(0);
    }
    const { home } = fixture();
    const f = fakeFetch(() => {
      throw new TypeError("fetch failed: redirect mode is set to error");
    });
    const error = (await pushUsage(home, {}, {}, deps(f.fn)).catch((e) => e)).message as string;
    expect(error).toMatch(/redirected/);
    expect(error).not.toContain(TOKEN);
    const f302 = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }));
    expect(((await pushUsage(home, {}, {}, deps(f302.fn)).catch((e) => e)) as Error).message).toMatch(/redirected/);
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

describe("CLI push, sync-config and auto sync", () => {
  test("argument parsing accepts push and sync-config flags", () => {
    expect(parseLedgerArgs(["push", "--all", "--dry-run", "--machine", "laptop-1"])).toEqual({
      action: "push",
      all: true,
      dryRun: true,
      machine: "laptop-1",
    });
    expect(parseLedgerArgs(["sync-config", "--all-projects", "--auto", "on", "--machine=laptop-1", "--status"])).toEqual({
      action: "sync-config",
      allProjects: true,
      auto: true,
      machine: "laptop-1",
      status: true,
    });
    expect(() => parseLedgerArgs(["push", "--machine"])).toThrow(UsageError);
    expect(() => parseLedgerArgs(["sync-config", "--auto", "maybe"])).toThrow(UsageError);
    expect(() => parseLedgerArgs(["sync-config", "--all-projects", "--per-project"])).toThrow(UsageError);
  });

  test("ledger push --dry-run prints counts through runLedger with no request", async () => {
    const { home } = fixture();
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLedger(
      { action: "push", dryRun: true },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
    );
    expect(code).toBe(0);
    expect(out.join("")).toContain("Dry run");
    expect(out.join("")).toContain("2 runs");
    expect(out.join("")).toContain("2 calls");
    expect(err).toEqual([]);
    await expect(
      runLedger({ action: "push", machine: "bad label" }, { WACHIMAN_HOME: home }, { stdout: () => {}, stderr: () => {} }),
    ).rejects.toBeInstanceOf(UsageError);
  });

  test("sync-config writes sync.json at 0600 and toggles projects.send for the current repository", async () => {
    const { home } = fixture();
    const key = repositoryKey(process.cwd()).key;
    const db = new Database(join(home, "usage.sqlite"));
    db.run("insert into projects (id, repo_key, root, name, upload_id, send, created_at) values ('p-cur', ?, '', 'cur', 'u-cur', 0, ?)", [
      key,
      AT,
    ]);
    db.close();
    const out: string[] = [];
    const code = await runLedger(
      { action: "sync-config", auto: true, allProjects: false, machine: "laptop-1", status: true },
      { WACHIMAN_HOME: home },
      { stdout: (t) => out.push(t), stderr: () => {} },
    );
    expect(code).toBe(0);
    expect(statSync(syncConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8"))).toEqual({ mode: "per-project", auto: true, machineLabel: "laptop-1" });
    expect(readSyncConfig(home)).toEqual({ mode: "per-project", auto: true, machineLabel: "laptop-1" });
    expect(out.join("")).toContain("auto on");
    expect(out.join("")).toContain("laptop-1");
    await runLedger({ action: "sync-config", enableProject: true }, { WACHIMAN_HOME: home }, { stdout: () => {}, stderr: () => {} });
    expect(query(home, "select send from projects where id = 'p-cur'")[0]!.send).toBe(1);
    await runLedger({ action: "sync-config", disableProject: true }, { WACHIMAN_HOME: home }, { stdout: () => {}, stderr: () => {} });
    expect(query(home, "select send from projects where id = 'p-cur'")[0]!.send).toBe(0);
    await runLedger({ action: "sync-config", allProjects: true }, { WACHIMAN_HOME: home }, { stdout: () => {}, stderr: () => {} });
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8")).mode).toBe("all");
    // --all-projects selects all projects in mode all without rewriting per-project send flags.
    expect(query(home, "select send from projects where id = 'p-cur'")[0]!.send).toBe(0);
    expect(query(home, "select count(*) as n from projects where send = 1")[0]!.n).toBe(1);
  });

  test("a failed project toggle does not persist the sync config changes", async () => {
    const { home } = fixture();
    await expect(
      runLedger(
        { action: "sync-config", auto: true, enableProject: true },
        { WACHIMAN_HOME: home },
        { stdout: () => {}, stderr: () => {} },
      ),
    ).rejects.toThrow(/no project/);
    expect(existsSync(syncConfigPath(home))).toBe(false);
    expect(readSyncConfig(home)).toEqual({ mode: "per-project", auto: false });
  });

  test("auto sync runs only when opted in with credentials outside CI and DO_NOT_TRACK", async () => {
    const { home } = fixture({ auto: true });
    const warn: string[] = [];
    let requests = 0;
    const f = fakeFetch((req) => {
      requests++;
      return ok(req.body!.runs.map((r) => r.id));
    });
    await autoSyncAfterRun({ WACHIMAN_HOME: home, CI: "true" }, (l) => warn.push(l), deps(f.fn));
    await autoSyncAfterRun({ WACHIMAN_HOME: home, GITHUB_ACTIONS: "true" }, (l) => warn.push(l), deps(f.fn));
    await autoSyncAfterRun({ WACHIMAN_HOME: home, DO_NOT_TRACK: "1" }, (l) => warn.push(l), deps(f.fn));
    expect(requests).toBe(0);
    expect(warn).toEqual([]);
    await autoSyncAfterRun({ WACHIMAN_HOME: home }, (l) => warn.push(l), deps(f.fn));
    expect(requests).toBe(1);
    expect(query(home, "select count(*) as n from runs where uploaded_at is not null")[0]!.n).toBe(2);
    const off = fixture({ auto: false });
    const f2 = fakeFetch(() => ok([]));
    await autoSyncAfterRun({ WACHIMAN_HOME: off.home }, (l) => warn.push(l), deps(f2.fn));
    expect(f2.requests).toHaveLength(0);
  });

  test("auto sync can drop a run backlog without holding the run past its budget, logging once", async () => {
    const { home } = fixture({ auto: true });
    const warn: string[] = [];
    const slept: number[] = [];
    const f = fakeFetch(() => new Response(null, { status: 503, headers: { "retry-after": "300" } }));
    await expect(autoSyncAfterRun({ WACHIMAN_HOME: home }, (l) => warn.push(l), deps(f.fn, slept))).resolves.toBeUndefined();
    expect(slept).toEqual([]);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/time budget/);
    expect(warn[0]).not.toContain(TOKEN);
  });

  test("auto sync logs one line on failure and never throws", async () => {
    const { home } = fixture({ auto: true });
    const warn: string[] = [];
    const failing = fakeFetch(() => new Response(null, { status: 403 }));
    await expect(autoSyncAfterRun({ WACHIMAN_HOME: home }, (l) => warn.push(l), deps(failing.fn))).resolves.toBeUndefined();
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/auto-sync failed/);
    expect(warn[0]).not.toContain(TOKEN);
    expect(existsSync(credentialsPath(home))).toBe(true);
  });

  test("setProjectSend returns 0 when no project row matches", async () => {
    const home = tempHome();
    await expect(setProjectSend(home, "missing-key", true)).resolves.toBe(0);
  });
});
