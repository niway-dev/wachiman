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
  const dir = mkdtempSync(join(tmpdir(), "enclosing-switch-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries({
    "src/add.ts": SOURCE,
    "src/add.test.ts": 'import { add } from "./add";\nadd(1, 2);\nadd(3, 4);\n',
    "AGENTS.md": RULES,
  })) {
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
    { filename: "src/add.test.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1,0 +2 @@\n+add(1, 2);" },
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
        files_reviewed: ["src/add.ts", "src/add.test.ts"],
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

test("WACHIMAN_EXP_ENCLOSING_CODE comes from the operator environment and reaches the review options", () => {
  expect(reviewOptionsOf(explicitConfig({}), 5).enclosingCode).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_ENCLOSING_CODE: "0" }), 5).enclosingCode).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_ENCLOSING_CODE: "1" }), 5).enclosingCode).toBe(true);
});

test("off, the prompt is unchanged; on, it gains the code around the production change and nothing else", async () => {
  const FINDER = { WACHIMAN_EXP_PROMPT: "v2", WACHIMAN_EXP_ONE_READER: "finder" };
  const off = await prompt(FINDER);
  expect(await prompt({ ...FINDER, WACHIMAN_EXP_ENCLOSING_CODE: "false" })).toBe(off);
  expect(off).not.toContain("Code around the changes");

  const on = await prompt({ ...FINDER, WACHIMAN_EXP_ENCLOSING_CODE: "1" });
  expect(on).toContain("    1  export function add(a: number, b: number) {\n  ...\n    3    return sum;\n    4  }");
  // The section sits right before the diff; without it the prompt is the one the switch leaves alone.
  const start = on.indexOf("## Code around the changes");
  const end = on.indexOf("</enclosing-code>") + "</enclosing-code>\n\n".length;
  expect(on.slice(0, start) + on.slice(end)).toBe(off);
  // Production code only: the changed test is in the diff and not in the section.
  expect(on.slice(start, end)).not.toContain("add.test.ts");
});
