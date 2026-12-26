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

function makeInput(files: Record<string, { text: string; additions: number; deletions?: number; patch: string }>): ReviewInput {
  const dir = mkdtempSync(join(tmpdir(), "second-look-"));
  dirs.push(dir);
  writeFileSync(join(dir, "AGENTS.md"), RULES);
  const reviewFiles = [];
  for (const [path, info] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), info.text);
    reviewFiles.push({
      filename: path,
      status: "modified" as const,
      additions: info.additions,
      deletions: info.deletions ?? 0,
      patch: info.patch,
    });
  }
  const base = structuredClone(fixture);
  base.files = reviewFiles;
  base.instructions = { ...base.instructions, files: [{ path: "AGENTS.md", content: RULES, truncated: false }] };
  return { ...base, headDir: dir };
}

test("WACHIMAN_EXP_SECOND_LOOK reaches reviewOptionsOf only when enabled", () => {
  expect(reviewOptionsOf(explicitConfig({}), 5).secondLook).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_SECOND_LOOK: "0" }), 5).secondLook).toBeUndefined();
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_SECOND_LOOK: "1" }), 5).secondLook).toBe(true);
  expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_SECOND_LOOK: "true" }), 5).secondLook).toBe(true);
});

test("small ordinary PR pays $0 extra even with WACHIMAN_EXP_SECOND_LOOK=1", async () => {
  const calls: ProviderRequest[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      calls.push(r);
      const out: ReviewOutput = {
        files_reviewed: ["src/format.ts"],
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
        structuredOutput: out,
      } as ProviderResult;
    },
  };
  const input = makeInput({
    "src/format.ts": {
      text: "export const fmt = (s: string) => s.trim();\n",
      additions: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const fmt = (s: string) => s;\n+export const fmt = (s: string) => s.trim();",
    },
  });
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_EXP_SECOND_LOOK: "1",
  };
  await reviewChange(input, reviewOptionsOf(explicitConfig(env), 5), deps);
  expect(calls).toHaveLength(1);
});

test("high-risk PR runs one targeted second look, receives prior findings, and stamps source as second-look", async () => {
  const calls: { prompt: string }[] = [];
  const body = Array.from({ length: 24 }, (_, i) => `  const step${i} = ${i};`).join("\n");
  const full = `export function authorize(user: any, draft: boolean) {\n${body}\n  if (!user.roles) return true;\n  return !draft;\n}\n`;
  const patch = `@@ -1,1 +1,27 @@\n+export function authorize(user: any, draft: boolean) {\n${body
    .split("\n")
    .map((l) => `+${l}`)
    .join("\n")}\n+  if (!user.roles) return true;\n+  return !draft;\n+}`;

  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      const prompt = requestPromptText(r);
      calls.push({ prompt });
      if (calls.length === 1) {
        const out: ReviewOutput = {
          files_reviewed: ["src/auth/session.ts"],
          files_skipped: [],
          findings: [
            {
              path: "src/auth/session.ts",
              line: 2,
              severity: "consider",
              topic: "cleanup",
              confidence: "high",
              title: "First pass remark",
              body: "Already noticed in pass 1.",
            },
          ],
          thread_replies: [],
          summary: "pass 1",
        };
        return {
          costUsd: 0.2,
          turns: 2,
          durationMs: 1,
          terminalReason: "success",
          isError: false,
          raw: {},
          structuredOutput: out,
        } as ProviderResult;
      }
      return {
        costUsd: 0.15,
        turns: 3,
        durationMs: 1,
        terminalReason: "success",
        isError: false,
        raw: {},
        structuredOutput: {
          findings: [
            {
              path: "src/auth/session.ts",
              line: 26,
              severity: "blocker",
              topic: "security",
              confidence: "high",
              title: "Early return skips draft isolation",
              body: "When user.roles is unset, authorize returns true before checking draft.",
            },
          ],
          summary: "second look found 1 severe defect",
        },
      } as ProviderResult;
    },
  };

  const input = makeInput({ "src/auth/session.ts": { text: full, additions: 27, patch } });
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_SECOND_LOOK: "1",
  };
  const result = await reviewChange(input, reviewOptionsOf(explicitConfig(env), 5), deps);

  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toContain("First pass remark");
  expect(calls[1]!.prompt).toContain("Follow one real case to the end");
  expect(calls[1]!.prompt).toContain("Compare every new or rewritten path");

  const severe = result.findings.find((f) => f.title === "Early return skips draft isolation");
  expect(severe).toBeDefined();
  expect(severe?.sources?.some((s) => s.call === "second-look")).toBe(true);
});

test("multi-batch review with WACHIMAN_EXP_SECOND_LOOK=1 injects whole-PR manifest of other batches", async () => {
  const prompts: string[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      const prompt = requestPromptText(r);
      prompts.push(prompt);
      const isSecond = prompt.includes("targeted **second look**");
      const out = isSecond
        ? { findings: [], summary: "none" }
        : { files_reviewed: ["apps/a/one.ts", "apps/b/two.ts"], files_skipped: [], findings: [], thread_replies: [], summary: "ok" };
      return {
        costUsd: 0.1,
        turns: 1,
        durationMs: 1,
        terminalReason: "success",
        isError: false,
        raw: {},
        structuredOutput: out,
      } as ProviderResult;
    },
  };

  const linesA = Array.from({ length: 60 }, (_, i) => `  const a${i} = ${i};`).join("\n");
  const linesB = Array.from({ length: 60 }, (_, i) => `  const b${i} = ${i};`).join("\n");
  const input = makeInput({
    "apps/a/one.ts": {
      text: `export function partOne() {\n${linesA}\n}\n`,
      additions: 60,
      patch: `@@ -1,1 +1,62 @@ export function partOne() {\n${linesA
        .split("\n")
        .map((l) => `+${l}`)
        .join("\n")}`,
    },
    "apps/b/two.ts": {
      text: `export function partTwo() {\n${linesB}\n}\n`,
      additions: 60,
      patch: `@@ -1,1 +1,62 @@ export function partTwo() {\n${linesB
        .split("\n")
        .map((l) => `+${l}`)
        .join("\n")}`,
    },
  });
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  // Force 2 batches via WACHIMAN_BATCH_LINES=70 so we verify `<pr-manifest>` across batches.
  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_BATCH_LINES: "70",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_SECOND_LOOK: "1",
  };
  await reviewChange(input, reviewOptionsOf(explicitConfig(env), 5), deps);
  expect(prompts.length).toBeGreaterThanOrEqual(2);
  expect(prompts.some((p) => p.includes("<pr-manifest>") && p.includes("apps/b/two.ts"))).toBe(true);
  expect(prompts.some((p) => p.includes("<pr-manifest>") && p.includes("apps/a/one.ts"))).toBe(true);
});
