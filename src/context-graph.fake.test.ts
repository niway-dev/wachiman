import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { GO_DIFF, GO_FILES, writeRepo } from "./context-graph/testing";
import { GhError, review, type Deps, type GhFn, type ReviewOutput } from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { explicitConfig } from "./test-config";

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

function headRepo(extra: Record<string, string> = {}) {
  const repo = writeRepo({ ...GO_FILES, ...extra });
  roots.push(repo.root);
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo.root });
  git("init", "-q");
  git("add", "-A");
  return repo.root;
}

const BASE = "b".repeat(40);
const fakeGh =
  (files = prFiles): GhFn =>
  (args) => {
    const line = args.join(" ");
    if (line.match(/contents\/(.+)\?ref=/)) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
    if (line.startsWith("api repos/o/r/pulls/7 ")) return BASE;
    if (line.startsWith("pr view"))
      return JSON.stringify({ headRefOid: "head1234567", baseRefName: "main", title: "t", body: "b", author: { login: "u" } });
    if (line.includes("/pulls/7/files")) return files.map((f) => JSON.stringify(f)).join("\n");
    if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
    if (line.includes("-X POST repos/o/r/pulls/7/reviews")) return "{}";
    throw new Error(`unexpected gh call: ${line}`);
  };

async function run(env: Record<string, string>, over: { files?: typeof prFiles; repo?: Record<string, string> } = {}) {
  const provider = new FakeProvider();
  const logs: string[] = [];
  const deps: Deps = {
    gh: fakeGh(over.files),
    provider,
    config: explicitConfig({
      WACHIMAN_VERIFY: "0",
      WACHIMAN_CONTEXT_LSP: "off",
      WACHIMAN_BATCH_LINES: "3",
      WACHIMAN_BUDGET_USD: "50",
      ...env,
    }),
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`warn: ${line}`),
    repoDir: headRepo(over.repo),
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

  test("the K9 units: their prompts carry the same outline as a prefix, and none without the switch", async () => {
    const close = "</context-graph>";
    const on = await run({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_LENSES: "all" });
    const k9 = on.provider.requests.filter((r) => requestPromptText(r).includes("## Your only task"));
    expect(k9.length).toBeGreaterThanOrEqual(2);
    const prefixes = k9.map((r) => {
      const prompt = requestPromptText(r);
      return prompt.slice(0, prompt.indexOf(close) + close.length);
    });
    for (const r of k9) expect(requestPromptText(r)).toContain("<context-graph");
    expect(new Set(prefixes).size).toBe(1);
    expect(prefixes[0]).toContain("Redact");
    const off = await run({ WACHIMAN_LENSES: "all" });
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

  test("the adaptive squad reads the graph: a changed method that forgets its receiver's lock makes the tier exhaustive and direct-dispatches a between specialist", async () => {
    const { provider, logs } = await run({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_ADAPTIVE_SQUAD: "1" });
    const tier = logs.find((l) => l.startsWith("adaptive squad: tier="));
    expect(tier).toContain("tier=exhaustive");
    expect(tier).toMatch(/lock/i);
    // FakeProvider returns no open contracts and no unproven claims, so the pinned unheld-lock danger
    // bypasses the Lead call ($0 routing) and directly dispatches a `between` specialist.
    expect(logs.some((l) => l.includes("direct dispatch") && l.includes("skipped lead"))).toBe(true);
    expect(provider.requests.some((r) => requestPromptText(r).includes("## Your task: lead detective"))).toBe(false);
    expect(
      provider.requests.some(
        (r) => requestPromptText(r).includes("## Your task: specialist") && requestPromptText(r).includes("Playbook `between`"),
      ),
    ).toBe(true);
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
      config: explicitConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_CONTEXT_GRAPH: "1" }),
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

describe("the verifier and the context graph, against a fake provider", () => {
  /** A reviewer that finds one `fix` and one `consider` in the store file, and a verifier that records what it was sent. */
  class FindingProvider extends FakeProvider {
    override async run(request: ProviderRequest): Promise<ProviderResult> {
      const result = await super.run(request);
      const findings = requestPromptText(request).includes(`<file-diff path="${STORE}">`)
        ? []
        : [
            { path: STORE, line: 3, severity: "fix", topic: "bug", confidence: "high", title: "fix one", body: "b" },
            { path: STORE, line: 4, severity: "consider", topic: "bug", confidence: "high", title: "nit one", body: "b" },
          ];
      return { ...result, structuredOutput: { ...(result.structuredOutput as ReviewOutput), findings } };
    }
  }
  class RecordingVerifier extends FakeProvider {
    override async run(request: ProviderRequest): Promise<ProviderResult> {
      this.requests.push(request);
      const file = `${request.addDirs![0]}/context-graph.json`;
      this.graphFiles.push(existsSync(file) ? readFileSync(file, "utf8") : null);
      const ids = [...requestPromptText(request).matchAll(/<candidate id="(c\d+)"/g)].map((m) => m[1]);
      const verdicts = ids.map((id) => ({ id, verdict: "inconclusive", reason: "cannot tell", checked: [] }));
      return { costUsd: 0.1, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput: { verdicts } };
    }
  }

  async function verified(env: Record<string, string | undefined>) {
    const provider = new FindingProvider();
    const verifier = new RecordingVerifier();
    const logs: string[] = [];
    const deps: Deps = {
      gh: fakeGh(),
      provider,
      verifier,
      config: explicitConfig({
        WACHIMAN_VERIFY: "1",
        WACHIMAN_CONTEXT_LSP: "off",
        WACHIMAN_BATCH_LINES: "100",
        WACHIMAN_BUDGET_USD: "50",
        ...env,
      }),
      log: (line) => logs.push(line),
      warn: (line) => logs.push(`warn: ${line}`),
      repoDir: headRepo(),
    };
    await review(deps, "o/r", 7, []);
    return { provider, verifier, logs };
  }

  test("with the graph on, the verifier is sent the same block the reviewer got, and context-graph.json sits in its directory", async () => {
    const { provider, verifier } = await verified({ WACHIMAN_CONTEXT_GRAPH: "1" });
    expect(verifier.requests).toHaveLength(1);
    const prompt = requestPromptText(verifier.requests[0]);
    const block = (text: string) =>
      text.slice(text.indexOf("\n<context-graph ") + 1, text.indexOf("\n</context-graph>") + "\n</context-graph>".length);
    expect(block(prompt)).toContain("Redact");
    expect(block(prompt)).toBe(block(requestPromptText(provider.requests[0])));
    expect(prompt).toContain("Consult it first");
    expect(prompt.indexOf("</diff>")).toBeLessThan(prompt.indexOf("<context-graph"));
    expect(JSON.parse(verifier.graphFiles[0]!)).toMatchObject({ head: "head1234567", pr: "#7", lsp: "off" });
  });

  test("by default (the graph is on), the verifier gets the reviewer's block too", async () => {
    // `explicitConfig` pins the graph off; this test is about the default, so the pin is lifted.
    const { provider, verifier } = await verified({ WACHIMAN_CONTEXT_GRAPH: undefined });
    const block = (text: string) => text.slice(text.indexOf("\n<context-graph ") + 1, text.indexOf("\n</context-graph>"));
    expect(block(requestPromptText(verifier.requests[0]))).toContain("Redact");
    expect(block(requestPromptText(verifier.requests[0]))).toBe(block(requestPromptText(provider.requests[0])));
    expect(verifier.graphFiles[0]).not.toBeNull();
  });

  test("with the graph off, the verifier prompt carries no graph and no file is written", async () => {
    const { verifier } = await verified({ WACHIMAN_CONTEXT_GRAPH: "0" });
    expect(verifier.requests).toHaveLength(1);
    expect(verifier.requests[0].prompt).not.toContain("context-graph");
    expect(verifier.graphFiles).toEqual([null]);
  });

  test("risk-gated verification skips high-confidence consider nits by default; WACHIMAN_VERIFY_RISK_GATE=0 verifies all and WACHIMAN_VERIFY_MIN_SEVERITY=fix sends only fixes", async () => {
    const gated = await verified({});
    expect([...requestPromptText(gated.verifier.requests[0]).matchAll(/<candidate id="(c\d+)"/g)]).toHaveLength(1);
    expect(requestPromptText(gated.verifier.requests[0])).toContain("fix one");
    expect(requestPromptText(gated.verifier.requests[0])).not.toContain("nit one");
    const all = await verified({ WACHIMAN_VERIFY_RISK_GATE: "0" });
    expect([...requestPromptText(all.verifier.requests[0]).matchAll(/<candidate id="(c\d+)"/g)]).toHaveLength(2);
    const only = await verified({ WACHIMAN_VERIFY_MIN_SEVERITY: "fix" });
    const prompt = requestPromptText(only.verifier.requests[0]);
    expect([...prompt.matchAll(/<candidate id="(c\d+)"/g)]).toHaveLength(1);
    expect(prompt).toContain("fix one");
    expect(prompt).not.toContain("nit one");
  });
});

describe("the plain-call <evidence> and the files the outline genuinely covers", () => {
  const PY = "tool.py";
  const pyFiles = [
    ...prFiles,
    { filename: PY, additions: 1, deletions: 0, patch: "@@ -1,2 +1,3 @@\n import os\n+scrub_secrets(os.environ)\n x = 1" },
  ];
  const pyRepo = {
    [PY]: "import os\nscrub_secrets(os.environ)\nx = 1\n",
    "other.py": "def scrub_secrets(env):\n    return env\n\nscrub_secrets({})\n",
  };
  const prompts = async (env: Record<string, string>) => {
    const { provider } = await run({ WACHIMAN_BATCH_LINES: "1000", ...env }, { files: pyFiles, repo: pyRepo });
    return provider.requests.map((r) => requestPromptText(r)).join("\n=====\n");
  };

  test("graph off: every file keeps its full evidence, Go and Python alike", async () => {
    const text = await prompts({ WACHIMAN_CONTEXT_GRAPH: "0" });
    expect(text).toContain("## Redact (written ks.Redact)");
    expect(text).toContain("## scrub_secrets");
  });

  test("a Go file the outline carries leaves its plain calls out of <evidence>; a Python file keeps its full evidence", async () => {
    const text = await prompts({ WACHIMAN_CONTEXT_GRAPH: "1" });
    expect(text).toContain("<context-graph");
    expect(text).not.toContain("## Redact (written ks.Redact)");
    expect(text).toContain("## scrub_secrets");
  });

  test("a budget that cuts the used bodies gives the Go file its plain-call evidence back", async () => {
    const text = await prompts({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_CONTEXT_GRAPH_BYTES: "800" });
    expect(text).toContain("dropped tests, callers, receiver fields, used bodies");
    expect(text).toContain("## Redact (written ks.Redact)");
    expect(text).toContain("## scrub_secrets");
  });

  test("a budget that drops a Go file's symbols and uses gives it its plain-call evidence back", async () => {
    const text = await prompts({ WACHIMAN_CONTEXT_GRAPH: "1", WACHIMAN_CONTEXT_GRAPH_BYTES: "400" });
    const graph = text.slice(text.indexOf("<context-graph"), text.indexOf("</context-graph>"));
    expect(graph).not.toContain("  uses:");
    expect(text).toContain("## Redact (written ks.Redact)");
  });
});
