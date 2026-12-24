import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reviewChange, reviewOptionsOf, type CoreDeps, type ReviewInput, type ReviewOutput } from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { explicitConfig } from "./test-config";

const ROOT = join(import.meta.dir, "..");
const fixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RULES =
  "# P\n\n## Web\n\n`apps/web/` uses React and keeps every component under two hundred lines, styled with the shared tokens only, and tested from the outside through what a person sees and clicks on the page.\n\n## Core\n\nNever skip a check.\n";
const SOURCE = "export function add(a: number, b: number) {\n  const sum = a + b;\n  return sum;\n}\n";

function input(): ReviewInput {
  const dir = mkdtempSync(join(tmpdir(), "preload-switch-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ "src/add.ts": SOURCE, "AGENTS.md": RULES })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const base = structuredClone(fixture);
  base.files = [
    {
      filename: "src/add.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -2 +2 @@\n-  const sum = a - b;\n+  const sum = a + b;",
    },
  ];
  base.instructions = { ...base.instructions, files: [{ path: "AGENTS.md", content: RULES, truncated: false }] };
  return { ...base, headDir: dir };
}

async function prompt(env: Record<string, string>) {
  let request: ProviderRequest | undefined;
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1 via Fake CLI 0.1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      request = r;
      const structuredOutput: ReviewOutput = {
        files_reviewed: ["src/add.ts"],
        files_skipped: [],
        findings: [],
        thread_replies: [],
        summary: "ok",
      };
      return {
        costUsd: 0.1,
        turns: 1,
        durationMs: 1,
        terminalReason: "success",
        isError: false,
        raw: {},
        structuredOutput,
      } as ProviderResult;
    },
  };
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  await reviewChange(input(), reviewOptionsOf(explicitConfig(env), 5), deps);
  // The run directory is a fresh temp path on every call.
  return requestPromptText(request!).replace(/\S*wachiman-review-\w+/g, "RUN");
}

test("WACHIMAN_EXP_PRELOAD comes from the operator environment and reaches the review options", () => {
  expect(reviewOptionsOf(explicitConfig({}), 5).preload).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_PRELOAD: "0" }), 5).preload).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_PRELOAD: "1" }), 5).preload).toBe(true);
});

test("off, the prompt is unchanged; on, it carries the code around the change and prunes the instructions", async () => {
  const off = await prompt({});
  expect(await prompt({ WACHIMAN_EXP_PRELOAD: "false" })).toBe(off);
  expect(off).not.toContain("Code around the changes");
  expect(off).toContain("`apps/web/` uses React");

  const on = await prompt({ WACHIMAN_EXP_PRELOAD: "1" });
  expect(on).toContain("## Code around the changes");
  expect(on).toContain("    1  export function add(a: number, b: number) {\n  ...\n    3    return sum;\n    4  }");
  expect(on).not.toContain("`apps/web/` uses React");
  expect(on).toContain('"Web". Read them in AGENTS.md');
  expect(on.indexOf("## Code around the changes")).toBeLessThan(on.indexOf("<diff>"));
  expect(on.indexOf("## Repository instructions")).toBeLessThan(on.indexOf("## Code around the changes"));
});
