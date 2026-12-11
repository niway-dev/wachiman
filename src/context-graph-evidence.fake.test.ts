import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { loadConfig } from "./config";
import { writeRepo } from "./context-graph/testing";
import { defaultEvidenceIo, type GitRunner } from "./evidence";
import { GhError, review, type Deps, type GhFn, type ReviewOutput } from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";

/**
 * With the context graph on, a file tree-sitter parses (TypeScript, Go) leaves its plain calls to `<context-graph>` and keeps only
 * its channel strings in `<evidence>`; a file with no grammar (Python, Rust) keeps the full evidence. With the graph off or skipped
 * every file keeps it (docs/features/context-graph.md, amended 2026-12-06).
 */
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const REPO: Record<string, string> = {
  "src/app.ts": 'export function run() {\n  tsHelper(1);\n  ipcRenderer.send("copy:done");\n  return 1;\n}\n',
  "pkg/main.go": "package pkg\n\nfunc Run() int {\n\tgoHelper(2)\n\treturn 1\n}\n",
  "job.py": "def run():\n    py_helper(3)\n    return 1\n",
  "job.rs": "fn run() -> i32 {\n    rs_helper(4);\n    1\n}\n",
  // Not part of the change: each one calls the same names, so the search has sites to list.
  "src/other.ts": 'export const other = () => {\n  tsHelper(9);\n  ipcMain.on("copy:done", () => 1);\n};\n',
  "pkg/other.go": "package pkg\n\nfunc Other() int {\n\tgoHelper(9)\n\treturn 2\n}\n",
  "other.py": "def other():\n    py_helper(9)\n    return 2\n",
  "other.rs": "fn other() -> i32 {\n    rs_helper(9);\n    2\n}\n",
};
const PATCHES: Record<string, string> = {
  "src/app.ts": '@@ -1,3 +1,5 @@\n export function run() {\n+  tsHelper(1);\n+  ipcRenderer.send("copy:done");\n   return 1;\n }',
  "pkg/main.go": "@@ -3,3 +3,4 @@\n func Run() int {\n+\tgoHelper(2)\n \treturn 1\n }",
  "job.py": "@@ -1,2 +1,3 @@\n def run():\n+    py_helper(3)\n     return 1",
  "job.rs": "@@ -1,3 +1,4 @@\n fn run() -> i32 {\n+    rs_helper(4);\n     1\n }",
};
const CHANGED = Object.keys(PATCHES);
const prFiles = CHANGED.map((filename) => ({ filename, additions: 2, deletions: 0, patch: PATCHES[filename] }));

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
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const output: ReviewOutput = { files_reviewed: CHANGED, files_skipped: [], findings: [], thread_replies: [], summary: "" };
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput: output };
  }
}

function headRepo() {
  const repo = writeRepo(REPO);
  roots.push(repo.root);
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo.root });
  git("init", "-q");
  git("add", "-A");
  return repo.root;
}

const fakeGh = (): GhFn => (args) => {
  const line = args.join(" ");
  if (line.match(/contents\/(.+)\?ref=/)) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
  if (line.startsWith("api repos/o/r/pulls/7 ")) return "b".repeat(40);
  if (line.startsWith("pr view"))
    return JSON.stringify({ headRefOid: "head1234567", baseRefName: "main", title: "t", body: "b", author: { login: "u" } });
  if (line.includes("/pulls/7/files")) return prFiles.map((f) => JSON.stringify(f)).join("\n");
  if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
  if (line.includes("-X POST repos/o/r/pulls/7/reviews")) return "{}";
  throw new Error(`unexpected gh call: ${line}`);
};

/** The `<evidence>` block of a request's prompt, or "" when it has none. */
const evidenceOf = (request: ProviderRequest) => {
  const prompt = requestPromptText(request);
  const start = prompt.indexOf("<evidence");
  return start < 0 ? "" : prompt.slice(start, prompt.indexOf("</evidence>", start));
};

async function run(env: Record<string, string>, git?: GitRunner) {
  const provider = new FakeProvider();
  const logs: string[] = [];
  const deps: Deps = {
    gh: fakeGh(),
    provider,
    // The v1 prompt carries the reading task of the context graph (engine.ts); the default v2 prompt words it on its own.
    config: loadConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_EXP_PROMPT: "v1", WACHIMAN_CONTEXT_LSP: "off", WACHIMAN_BUDGET_USD: "50", ...env }),
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`warn: ${line}`),
    repoDir: headRepo(),
    ...(git ? { git } : {}),
  };
  await review(deps, "o/r", 7, []);
  const prompts = provider.requests.map((r) => requestPromptText(r));
  return { provider, logs, prompts, evidence: provider.requests.map(evidenceOf).join("\n") };
}

const sections = (evidence: string) => [...evidence.matchAll(/^## (\S+?):? /gm)].map((m) => m[1]);

describe("the context graph and the evidence step, against a fake provider", () => {
  test("on (the default): TypeScript and Go keep only their channel strings, Python and Rust keep the full evidence", async () => {
    const { prompts, evidence, logs } = await run({});
    expect(logs.some((l) => l.startsWith("context graph:") && !l.includes("skipped"))).toBe(true);
    for (const prompt of prompts) expect(prompt).toContain("<context-graph");
    const names = sections(evidence);
    expect(names).toEqual(expect.arrayContaining(["py_helper", "rs_helper", "copy:done"]));
    expect(names).not.toContain("tsHelper");
    expect(names).not.toContain("goHelper");
    expect(evidence).toContain("src/other.ts");
  });

  test("off: every file keeps the full evidence", async () => {
    const { prompts, evidence } = await run({ WACHIMAN_CONTEXT_GRAPH: "0" });
    for (const prompt of prompts) expect(prompt).not.toContain("<context-graph");
    expect(sections(evidence)).toEqual(expect.arrayContaining(["tsHelper", "goHelper", "py_helper", "rs_helper", "copy:done"]));
  });

  test("skipped (the graph could not be built): every file keeps the full evidence", async () => {
    const git: GitRunner = (args, opts) => {
      if (args[0] === "ls-files") throw new Error("git is gone");
      return defaultEvidenceIo.git(args, opts);
    };
    const { prompts, evidence, logs } = await run({}, git);
    expect(logs.some((l) => l.startsWith("context graph: skipped:"))).toBe(true);
    for (const prompt of prompts) expect(prompt).not.toContain("<context-graph");
    expect(sections(evidence)).toEqual(expect.arrayContaining(["tsHelper", "goHelper", "py_helper", "rs_helper", "copy:done"]));
  });

  test("the prompt reads the graph first with the graph on, and keeps the full-file wording with it off", async () => {
    const on = await run({});
    for (const prompt of on.prompts) {
      expect(prompt).toContain("Read with offset and limit");
      expect(prompt).not.toContain("read that file in full");
    }
    const off = await run({ WACHIMAN_CONTEXT_GRAPH: "0" });
    for (const prompt of off.prompts) {
      expect(prompt).toContain("read that file in full");
      expect(prompt).not.toContain("offset and limit");
    }
  });
});
