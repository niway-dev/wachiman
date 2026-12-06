import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { loadConfig } from "./config";
import { GO_DIFF, GO_FILES, writeRepo } from "./context-graph/testing";
import { GhError, review, type Deps, type GhFn, type ReviewOutput } from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const STORE = "pkg/store/store.go";
const RUNNER = "pkg/runner/runner.go";
const patchOf = (diff: string) => diff.slice(diff.indexOf("@@"));
const prFiles = [
  { filename: STORE, additions: 1, deletions: 1, patch: patchOf(GO_DIFF) },
  {
    filename: RUNNER,
    additions: 1,
    deletions: 1,
    patch: "@@ -5,3 +5,3 @@ func Run\n func Run(ks *store.Store, out string) string {\n-\treturn out\n+\treturn ks.Redact(out)\n }",
  },
  { filename: "pkg/rzz.go", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n package pkg\n-var z = 1\n+var z = 2" },
];

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  auth = undefined;
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  readonly graphFiles: (string | null)[] = [];
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const file = `${request.addDirs![0]}/context-graph.json`;
    this.graphFiles.push(existsSync(file) ? readFileSync(file, "utf8") : null);
    const output: ReviewOutput = {
      files_reviewed: [STORE, RUNNER, "pkg/rzz.go"],
      files_skipped: [],
      findings: [],
      thread_replies: [],
      summary: "",
    };
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput: output };
  }
}

function headRepo() {
  const repo = writeRepo(GO_FILES);
  roots.push(repo.root);
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo.root });
  git("init", "-q");
  git("add", "-A");
  return repo.root;
}

const BASE = "b".repeat(40);
const fakeGh = (): GhFn => (args) => {
  const line = args.join(" ");
  if (line.match(/contents\/(.+)\?ref=/)) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
  if (line.startsWith("api repos/o/r/pulls/7 ")) return BASE;
  if (line.startsWith("pr view"))
    return JSON.stringify({ headRefOid: "head1234567", baseRefName: "main", title: "t", body: "b", author: { login: "u" } });
  if (line.includes("/pulls/7/files")) return prFiles.map((f) => JSON.stringify(f)).join("\n");
  if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
  if (line.includes("-X POST repos/o/r/pulls/7/reviews")) return "{}";
  throw new Error(`unexpected gh call: ${line}`);
};

async function run(env: Record<string, string>) {
  const provider = new FakeProvider();
  const logs: string[] = [];
  const deps: Deps = {
    gh: fakeGh(),
    provider,
    config: loadConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_CONTEXT_LSP: "off", WACHIMAN_BATCH_LINES: "3", WACHIMAN_BUDGET_USD: "50", ...env }),
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`warn: ${line}`),
    repoDir: headRepo(),
  };
  await review(deps, "o/r", 7, []);
  return { provider, logs };
}

describe("the context graph through the engine, against a fake provider", () => {
  test("auto in a pull request review starts no language server and says so", async () => {
    const { logs } = await run({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_CONTEXT_LSP: "auto" });
    expect(logs.find((l) => l.startsWith("context graph:"))).toContain("lsp off (auto: not a local review)");
  });

  test("on: logs one line, and every batch's prompt starts with the same outline", async () => {
    const { provider, logs } = await run({ WACHIMAN_CONTEXT_GRAPH: "1" });
    const lines = logs.filter((l) => l.startsWith("context graph:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^context graph: \d+ symbol\(s\), index \d+ ms \(\d+ files\), graph \d+ ms, lsp off, \d+ bytes$/);
    expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    const close = "</context-graph>";
    const prefixes = provider.requests.map((r) => {
      const prompt = requestPromptText(r);
      expect(prompt).toContain("<context-graph");
      return prompt.slice(0, prompt.indexOf(close) + close.length);
    });
    expect(new Set(prefixes).size).toBe(1);
    expect(prefixes[0]).toContain("Redact");
    for (const text of provider.graphFiles) expect(JSON.parse(text!)).toMatchObject({ head: "head1234567", pr: "#7", lsp: "off" });
  });

  test("detective mode: the K9 prompts carry the same outline as a prefix, and none without the switch", async () => {
    const close = "</context-graph>";
    const on = await run({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_MODE: "detective" });
    const k9 = on.provider.requests.filter((r) => requestPromptText(r).includes("## Your only task"));
    expect(k9.length).toBeGreaterThanOrEqual(2);
    const prefixes = k9.map((r) => {
      const prompt = requestPromptText(r);
      return prompt.slice(0, prompt.indexOf(close) + close.length);
    });
    for (const r of k9) expect(requestPromptText(r)).toContain("<context-graph");
    expect(new Set(prefixes).size).toBe(1);
    expect(prefixes[0]).toContain("Redact");
    const off = await run({ WACHIMAN_MODE: "detective", WACHIMAN_CONTEXT_GRAPH: "0" });
    const k9Off = off.provider.requests.filter((r) => requestPromptText(r).includes("## Your only task"));
    expect(k9Off.length).toBeGreaterThanOrEqual(2);
    for (const r of k9Off) expect(requestPromptText(r)).not.toContain("<context-graph");
  });

  test("batching: the graph keeps a changed method with its caller, the switch off keeps the old grouping", async () => {
    const filesOf = (r: ProviderRequest) => {
      const prompt = requestPromptText(r);
      return [STORE, RUNNER, "pkg/rzz.go"].filter((f) => prompt.slice(prompt.indexOf("<diff>")).includes(f));
    };
    const off = await run({ WACHIMAN_BATCH_LINES: "4", WACHIMAN_CONTEXT_GRAPH: "0" });
    expect(off.provider.requests.map(filesOf).sort()).toEqual([[RUNNER, "pkg/rzz.go"], [STORE]].sort());
    const on = await run({ WACHIMAN_BATCH_LINES: "4", WACHIMAN_CONTEXT_GRAPH: "1" });
    expect(on.provider.requests.map(filesOf).sort()).toEqual([[STORE, RUNNER], ["pkg/rzz.go"]].sort());
  });

  test("off: no graph line and no block, whatever else is set", async () => {
    const { provider, logs } = await run({ WACHIMAN_CONTEXT_GRAPH: "0", WACHIMAN_CONTEXT_GRAPH_BYTES: "4096" });
    expect(logs.some((l) => l.startsWith("context graph:"))).toBe(false);
    for (const r of provider.requests) expect(r.prompt).not.toContain("<context-graph");
    expect(provider.graphFiles.every((f) => f === null)).toBe(true);
  });

  test("a failure is one skipped line and the review goes on without the block", async () => {
    const logs: string[] = [];
    const provider = new FakeProvider();
    const deps: Deps = {
      gh: fakeGh(),
      provider,
      config: loadConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_CONTEXT_GRAPH: "1" }),
      log: (l) => logs.push(l),
      warn: () => {},
      repoDir: headRepo(),
      git: () => {
        throw new Error("git is gone");
      },
    };
    await review(deps, "o/r", 7, []);
    expect(logs.some((l) => l.startsWith("context graph: skipped: git ls-files failed"))).toBe(true);
    expect(provider.requests.length).toBeGreaterThanOrEqual(1);
    for (const r of provider.requests) expect(r.prompt).not.toContain("<context-graph");
  });

  test("WACHIMAN_DUMP_PROMPTS writes every prompt sent, one file per call", async () => {
    const dir = `${headRepo()}-dump`;
    roots.push(dir);
    const { provider } = await run({ WACHIMAN_DUMP_PROMPTS: dir, WACHIMAN_CONTEXT_GRAPH: "1" });
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(provider.requests.length);
    expect(files.every((f) => /^batch-\d+-\d+\.\d+\.txt$/.test(f))).toBe(true);
    const dumped = files.map((f) => readFileSync(`${dir}/${f}`, "utf8")).sort();
    expect(dumped).toEqual(provider.requests.map((r) => requestPromptText(r)).sort());
  });
});
