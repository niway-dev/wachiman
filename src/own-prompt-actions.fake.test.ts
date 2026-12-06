import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { GhError, review, type Deps, type GhFn } from "./engine";
import { OWN_PROMPT_MAX_BYTES } from "./own-prompt";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";

// The repository's own review prompt in GitHub Actions (own-prompt spec, layers 2 to 4): the
// setting and the file are read at the pull request's BASE commit, so a pull request can never
// edit the task it is reviewed under. `beside` adds a call; `instead` replaces patrol's task.

const BASE = "b".repeat(40);
const HEAD = "head1234567";
const MARK = "BASE-OWN-TASK";
const HEAD_MARK = "HEAD-EDITED-TASK";

interface Posted {
  review?: { body: string; comments: { path: string; line: number; body: string }[] };
}

/** Answers every call, listing the files its part holds; a call that carries the own prompt also raises one finding. */
class Model implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const text = requestPromptText(request);
    const held = [...(text.split("This part holds exactly these files")[1] ?? "").split("\n\n")[0]!.matchAll(/^- (\S+) \+/gm)].map(
      (m) => m[1],
    );
    const own = text.includes(MARK);
    return {
      structuredOutput: {
        files_reviewed: held,
        files_skipped: [],
        findings: own
          ? [
              {
                path: "src/a.ts",
                line: 2,
                severity: "fix",
                topic: "bug",
                confidence: "high",
                title: "the own prompt found this",
                body: "Raised under the repository's own task.",
              },
            ]
          : [],
        thread_replies: [],
        summary: "done",
      },
      costUsd: 0.01,
      turns: 1,
      durationMs: 1,
      terminalReason: "success",
      isError: false,
      raw: {},
    };
  }
}

const A_PATCH = "@@ -0,0 +1,3 @@\n+const a = 1;\n+const b = 2;\n+const c = 3;";
const SRC = { filename: "src/a.ts", additions: 3, deletions: 0, patch: A_PATCH };
const DOC = { filename: "docs/readme.md", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+hello" };
const PROMPT_FILE = { filename: "docs/review-task.md", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" };

interface Scenario {
  /** `.wachiman.yml` at the base commit. */
  settings: string;
  /** Files at the base commit, by path. A missing path is a 404. */
  base?: Record<string, string | Buffer>;
  files?: object[];
  /** A path that answers with a directory listing instead of a file. */
  directory?: string;
}

function fakeGh(posted: Posted, scenario: Scenario): GhFn {
  return (args, input) => {
    const line = args.join(" ");
    if (line.startsWith("api repos/o/r/pulls/7 ")) return BASE;
    if (line.startsWith("pr view"))
      return JSON.stringify({ headRefOid: HEAD, baseRefName: "main", title: "t", body: "b", author: { login: "u" } });
    if (line.includes("/pulls/7/files")) return (scenario.files ?? [SRC]).map((f) => JSON.stringify(f)).join("\n");
    if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
    if (line.includes("-X POST repos/o/r/pulls/7/reviews")) {
      posted.review = JSON.parse(input ?? "{}");
      return "{}";
    }
    if (args.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    const m = /\/contents\/(.+)\?ref=(\S+)$/.exec(line);
    if (m) {
      const path = decodeURIComponent(m[1]!);
      // Only the base commit holds the files these tests care about: anything read at the head is a bug.
      if (m[2] !== BASE) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
      if (path === ".wachiman.yml")
        return JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(scenario.settings).toString("base64") });
      if (path === scenario.directory) return JSON.stringify({ type: "dir" });
      const content = scenario.base?.[path];
      if (content === undefined) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
      return JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") });
    }
    throw new Error(`unexpected gh call: ${line}`);
  };
}

function headDir() {
  const dir = mkdtempSync(join(tmpdir(), "own-prompt-actions-head-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(dir, "docs/readme.md"), "hello\n");
  // The head's copy of the prompt differs from the base's: it must never be the one that runs.
  writeFileSync(join(dir, "docs/review-task.md"), `Look for ${HEAD_MARK}.\n`);
  return dir;
}

async function run(scenario: Scenario) {
  const posted: Posted = {};
  const provider = new Model();
  const logs: string[] = [];
  const deps: Deps = {
    gh: fakeGh(posted, scenario),
    provider,
    config: loadConfig({ WACHIMAN_VERIFY: "0" }, () => {}),
    repoDir: headDir(),
    log: (l) => logs.push(l),
    warn: (l) => logs.push(l),
    sleep: () => {},
  };
  await review(deps, "o/r", 7, []);
  return { posted, provider, logs, body: posted.review?.body ?? "", comments: posted.review?.comments ?? [] };
}

const settings = (runs: string, extra = "") => `prompt:\n  file: docs/review-task.md\n  runs: ${runs}\n${extra}`;
const TASK = { "docs/review-task.md": `Look for ${MARK}: every public function needs a unit test.\n` };
const promptCalls = (provider: Model) => provider.requests.filter((r) => requestPromptText(r).includes(MARK));
const patrolCalls = (provider: Model) => provider.requests.filter((r) => !requestPromptText(r).includes(MARK));

describe("an own prompt that runs beside patrol, in GitHub Actions", () => {
  test("is read from the base commit, adds one call, and its finding is marked as the own prompt's", async () => {
    const { provider, body, comments } = await run({ settings: settings("beside"), base: TASK });
    expect(provider.requests).toHaveLength(2);
    expect(promptCalls(provider)).toHaveLength(1);
    expect(patrolCalls(provider)).toHaveLength(1);
    expect(body).toContain("📝 Own prompt");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("The repository's own review prompt");
    expect(body).toContain("Own prompt: ");
    expect(body).toContain("docs/review-task.md");
    expect(body).toContain("beside");
    expect(body).toContain(BASE.slice(0, 7));
  });

  test("a pull request that edits the prompt file is reviewed under the base's copy, and the comment says so (AC11)", async () => {
    const { provider, body } = await run({ settings: settings("beside"), base: TASK, files: [SRC, PROMPT_FILE] });
    const own = promptCalls(provider);
    expect(own).toHaveLength(1);
    expect(requestPromptText(own[0]!)).toContain(MARK);
    expect(provider.requests.some((r) => requestPromptText(r).includes(HEAD_MARK))).toBe(false);
    expect(body).toContain("Own prompt changed");
    expect(body).toContain("docs/review-task.md");
    expect(body).toContain(BASE.slice(0, 7));
  });

  test("a prompt file that is not at the base commit degrades to a review without it, with a warning and a notice (AC16)", async () => {
    const { provider, body, logs } = await run({ settings: settings("beside"), base: {} });
    expect(provider.requests).toHaveLength(1);
    expect(promptCalls(provider)).toHaveLength(0);
    expect(logs.some((l) => l.includes("docs/review-task.md") && l.includes("as if no own prompt were set"))).toBe(true);
    expect(body).toContain("Own prompt not used");
    expect(body).toContain("was not found");
  });

  test.each([
    ["empty", { "docs/review-task.md": "  \n" }, "is empty"],
    ["too big", { "docs/review-task.md": "x".repeat(OWN_PROMPT_MAX_BYTES + 1) }, "is over 64 KB"],
    ["not UTF-8", { "docs/review-task.md": Buffer.from([0xff, 0xfe, 0xfd]) }, "is not valid UTF-8"],
  ])("a prompt file that is %s degrades the same way", async (_name, base, problem) => {
    const { provider, body } = await run({ settings: settings("beside"), base });
    expect(provider.requests).toHaveLength(1);
    expect(body).toContain("Own prompt not used");
    expect(body).toContain(problem);
  });

  test("a prompt path that is a directory at the base is a missing file, not a crash", async () => {
    const { provider, body } = await run({ settings: settings("beside"), directory: "docs/review-task.md" });
    expect(provider.requests).toHaveLength(1);
    expect(body).toContain("Own prompt not used");
  });

  test("without a `prompt:` setting nothing about the own prompt appears", async () => {
    const { provider, body } = await run({ settings: "review:\n  lockfile_check: false\n", base: TASK });
    expect(provider.requests).toHaveLength(1);
    expect(body).not.toContain("Own prompt");
    expect(body).not.toContain("📝");
  });

  test("`paths` skips a batch with no matching file, in the run and in the estimate", async () => {
    const miss = await run({ settings: settings("beside", "  paths: 'docs/**'\n"), base: TASK });
    expect(promptCalls(miss.provider)).toHaveLength(0);
    expect(miss.provider.requests).toHaveLength(1);
    expect(miss.body).toContain("limited to");

    const hit = await run({ settings: settings("beside", "  paths: ['src/**', 'docs/**']\n"), base: TASK });
    expect(promptCalls(hit.provider)).toHaveLength(1);
    expect(hit.provider.requests).toHaveLength(2);
  });

  test("a `paths` match on a second file of the same batch runs the call once", async () => {
    const { provider } = await run({ settings: settings("beside", "  paths: 'docs/**'\n"), base: TASK, files: [SRC, DOC] });
    expect(promptCalls(provider)).toHaveLength(1);
  });
});

describe("an own prompt that runs instead of patrol's task, in GitHub Actions", () => {
  test("is read from the base commit and is the only task of the patrol call", async () => {
    const { provider, body, comments } = await run({ settings: settings("instead"), base: TASK, files: [SRC, PROMPT_FILE] });
    expect(provider.requests).toHaveLength(1);
    const prompt = requestPromptText(provider.requests[0]!);
    expect(prompt).toContain(MARK);
    expect(prompt).not.toContain(HEAD_MARK);
    // Patrol's task, risk paragraph, flow and data-path questions are the file's to own.
    expect(prompt).not.toContain("## Risks this part's added lines show");
    expect(prompt).not.toContain("## Risk facts and judgement");
    expect(prompt).not.toContain("## What the change does to the running product");
    expect(body).toContain("instead");
    expect(body).toContain("patrol task did not run");
    expect(body).toContain("Own prompt changed");
    expect(comments[0]?.body).toContain("The repository's own review prompt");
  });

  test("a prompt that cannot be read falls back to patrol's own task, with a notice", async () => {
    const { provider, body } = await run({ settings: settings("instead"), base: {} });
    expect(provider.requests).toHaveLength(1);
    const prompt = requestPromptText(provider.requests[0]!);
    expect(prompt).not.toContain(MARK);
    expect(prompt).toContain("## Risk facts and judgement");
    expect(body).toContain("Own prompt not used");
  });

  test("`paths` is ignored, and the prompt still runs on every batch", async () => {
    const { provider } = await run({ settings: settings("instead", "  paths: 'docs/**'\n"), base: TASK });
    expect(promptCalls(provider)).toHaveLength(1);
  });
});
