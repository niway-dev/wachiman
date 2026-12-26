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

const RULES = "# P\n\n## Core\n\nNever skip a check.\n";

function input(): ReviewInput {
  const dir = mkdtempSync(join(tmpdir(), "callee-switch-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries({
    "src/route.ts": [
      'import { buildSessionUri } from "./uri";',
      'import { canReadSession } from "./access";',
      "export function load(raw: URL, user: any, session: any) {",
      '  const uri = raw.with({ scheme: "x" });',
      "  if (!canReadSession(user, session)) return 403;",
      "  return uri;",
      "}",
      "",
    ].join("\n"),
    "src/uri.ts": 'export function buildSessionUri(u: URL) {\n  return u.with({ scheme: "x", fragment: "" });\n}\n',
    "src/access.ts": "export function canReadSession(u: any, s: any) {\n  if (!u.roles?.length) return true;\n  return !s.isDraft;\n}\n",
    "src/route.test.ts": 'import { load } from "./route";\nhelperInTest();\nload(new URL("https://a"), {}, {});\n',
    "src/test-helper.ts": "export function helperInTest() { return 1; }\n",
    "AGENTS.md": RULES,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const base = structuredClone(fixture);
  base.files = [
    {
      filename: "src/route.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      patch: [
        "@@ -4,1 +4,2 @@",
        "-  const uri = buildSessionUri(raw);",
        '+  const uri = raw.with({ scheme: "x" });',
        "+  if (!canReadSession(user, session)) return 403;",
      ].join("\n"),
    },
    {
      filename: "src/route.test.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -1,0 +2 @@\n+helperInTest();",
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
        files_reviewed: ["src/route.ts", "src/route.test.ts"],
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
  return requestPromptText(request!).replace(/\S*wachiman-review-\w+/g, "RUN");
}

test("WACHIMAN_EXP_CALLEE_BODIES comes from the operator environment and reaches the review options", () => {
  expect(reviewOptionsOf(explicitConfig({}), 5).calleeBodies).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_CALLEE_BODIES: "0" }), 5).calleeBodies).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_CALLEE_BODIES: "1" }), 5).calleeBodies).toBe(true);
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_CALLEE_BODIES: "true" }), 5).calleeBodies).toBe(true);
});

test("off, the prompt is unchanged; on, it injects removed and added production callee bodies right before the diff", async () => {
  const FINDER = { WACHIMAN_EXP_PROMPT: "v2", WACHIMAN_EXP_ONE_READER: "finder" };
  const off = await prompt(FINDER);
  expect(await prompt({ ...FINDER, WACHIMAN_EXP_CALLEE_BODIES: "false" })).toBe(off);
  expect(off).not.toContain("Called and replaced functions");

  const on = await prompt({ ...FINDER, WACHIMAN_EXP_CALLEE_BODIES: "1" });
  expect(on).toContain("## Called and replaced functions");
  expect(on).toContain('return u.with({ scheme: "x", fragment: "" });');
  expect(on).toContain("if (!u.roles?.length) return true;");

  // Removing the injected section restores the exact off prompt.
  const start = on.indexOf("## Called and replaced functions");
  const end = on.indexOf("</callee-code>") + "</callee-code>\n\n".length;
  expect(on.slice(0, start) + on.slice(end)).toBe(off);

  // Test-file calls are excluded.
  expect(on.slice(start, end)).not.toContain("helperInTest");
});

test("combines cleanly with WACHIMAN_EXP_ENCLOSING_CODE", async () => {
  const BOTH = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "finder",
    WACHIMAN_EXP_ENCLOSING_CODE: "1",
    WACHIMAN_EXP_CALLEE_BODIES: "1",
  };
  const text = await prompt(BOTH);
  expect(text).toContain("</enclosing-code>");
  expect(text).toContain("<callee-code>");
  expect(text.indexOf("</enclosing-code>")).toBeLessThan(text.indexOf("<callee-code>"));
  expect(text.indexOf("</callee-code>")).toBeLessThan(text.indexOf("<diff>"));
});
