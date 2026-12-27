import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sl-deps-fake-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test("WACHIMAN_EXP_SECOND_LOOK_DEPS defers dependency dirs out of pass 1 and supplies them to the combined second look", async () => {
  const headDir = makeRepo({
    "app/sensor.py": "import pyatmo\ndef read_temp(client):\n    val = client.temperature()\n    return val is not None\n",
    "AGENTS.md": RULES,
  });
  const localRepoDir = makeRepo({
    ".venv/lib/python3.12/site-packages/pyatmo/__init__.py": "def temperature():\n    return False  # returns False when missing\n",
    ".venv/lib/python3.12/site-packages/pyatmo-9.2.1.dist-info/METADATA": "Name: pyatmo\nVersion: 9.2.1\n",
  });
  const expectedDepDir = realpathSync(join(localRepoDir, ".venv/lib/python3.12/site-packages/pyatmo"));

  const calls: { prompt: string; addDirs: string[] }[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      calls.push({ prompt: requestPromptText(r), addDirs: [...(r.addDirs ?? [])] });
      if (calls.length === 1) {
        const out: ReviewOutput = {
          files_reviewed: ["app/sensor.py"],
          files_skipped: [],
          findings: [],
          thread_replies: [],
          summary: "pass 1",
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
      }
      return {
        costUsd: 0.12,
        turns: 2,
        durationMs: 1,
        terminalReason: "success",
        isError: false,
        raw: {},
        structuredOutput: {
          findings: [
            {
              path: "app/sensor.py",
              line: 4,
              severity: "fix",
              topic: "bug",
              confidence: "high",
              title: "pyatmo returns False, not None, when temperature is absent",
              body: "pyatmo/__init__.py:2 returns False on missing data, so `val is not None` treats absent readings as valid.",
            },
          ],
          summary: "1 dep bug",
        },
      } as ProviderResult;
    },
  };

  const base = structuredClone(fixture);
  base.files = [
    {
      filename: "app/sensor.py",
      status: "modified",
      additions: 3,
      deletions: 0,
      patch: "@@ -1,0 +1,4 @@\n+import pyatmo\n+def read_temp(client):\n+    val = client.temperature()\n+    return val is not None",
    },
  ];
  base.instructions = { ...base.instructions, files: [{ path: "AGENTS.md", content: RULES, truncated: false }] };
  const input: ReviewInput = { ...base, headDir };

  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_SECOND_LOOK_DEPS: "1",
  };
  const opts = {
    ...reviewOptionsOf(explicitConfig(env), 5),
    readDeps: { localRepoDir, goModCache: "/nonexistent" },
  };
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  const result = await reviewChange(input, opts, deps);

  expect(calls).toHaveLength(2);
  // Pass 1 must NOT carry the dependency note or read-only dir (deferred to second look).
  expect(calls[0]!.prompt).not.toContain("Read-only source of external packages");
  expect(calls[0]!.addDirs).not.toContain(expectedDepDir);

  // Pass 2 gets state exits + pinned dependency verification + the read-only pyatmo dir.
  expect(calls[1]!.prompt).toContain("Check every state machine and its exits");
  expect(calls[1]!.prompt).toContain("Verify external dependency contracts");
  expect(calls[1]!.prompt).toContain(expectedDepDir);
  expect(calls[1]!.addDirs).toContain(expectedDepDir);

  const finding = result.findings.find((f) => f.title.includes("pyatmo returns False"));
  expect(finding).toBeDefined();
  expect(finding?.sources?.some((s) => s.call === "second-look")).toBe(true);
});

test("high-risk PR without dependency changes gets state exits in pass 2, but omits dependency section and dirs", async () => {
  const body = Array.from({ length: 24 }, (_, i) => `  const s${i} = ${i};`).join("\n");
  const headDir = makeRepo({
    "src/auth/guard.ts": `import { z } from "zod";\nexport function guard(x: string) {\n${body}\n  return x.length > 0;\n}\n`,
    "AGENTS.md": RULES,
  });
  const localRepoDir = makeRepo({
    "node_modules/zod/package.json": '{"name":"zod","version":"3.23.0"}',
    "node_modules/zod/index.js": "export const z = {};",
  });

  const calls: { prompt: string; addDirs: string[] }[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      calls.push({ prompt: requestPromptText(r), addDirs: [...(r.addDirs ?? [])] });
      const out =
        calls.length === 1
          ? { files_reviewed: ["src/auth/guard.ts"], files_skipped: [], findings: [], thread_replies: [], summary: "ok" }
          : { findings: [], summary: "ok" };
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

  const base = structuredClone(fixture);
  // Patch modifies body only, does NOT add or bump `zod`.
  base.files = [
    {
      filename: "src/auth/guard.ts",
      status: "modified",
      additions: 24,
      deletions: 0,
      patch: `@@ -2,1 +2,25 @@\n export function guard(x: string) {\n${body
        .split("\n")
        .map((l) => `+${l}`)
        .join("\n")}\n   return x.length > 0;`,
    },
  ];
  base.instructions = { ...base.instructions, files: [{ path: "AGENTS.md", content: RULES, truncated: false }] };
  const input: ReviewInput = { ...base, headDir };

  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_SECOND_LOOK_DEPS: "1",
  };
  const opts = {
    ...reviewOptionsOf(explicitConfig(env), 5),
    readDeps: { localRepoDir, goModCache: "/nonexistent" },
  };
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  await reviewChange(input, opts, deps);

  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toContain("Check every state machine and its exits");
  expect(calls[1]!.prompt).not.toContain("Verify external dependency contracts");
  expect(calls[1]!.addDirs.some((d) => d.includes("zod"))).toBe(false);
});

test("4-line PR adding a new call to an already-imported external lib triggers pass 2 with read-only source, while a lockfile-only Cargo.lock bump also triggers without dumping the lockfile", async () => {
  const headDir = makeRepo({
    "app/sensor.py": "import pyatmo\n\ndef read_temp(c):\n    return pyatmo.get_temperature(c)\n",
    "Cargo.lock": '[[package]]\nname = "opendal"\nversion = "0.51.0"\n',
    "AGENTS.md": RULES,
  });
  const localRepoDir = makeRepo({
    ".venv/lib/python3.12/site-packages/pyatmo/__init__.py": "def get_temperature(c):\n    return False\n",
  });

  const calls: { prompt: string; addDirs: string[] }[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    preflight() {},
    modelLabel: () => "Fake Model 1",
    leaksSecret: () => false,
    async run(r: ProviderRequest): Promise<ProviderResult> {
      calls.push({ prompt: requestPromptText(r), addDirs: [...(r.addDirs ?? [])] });
      const out =
        calls.length === 1
          ? { files_reviewed: ["app/sensor.py"], files_skipped: [], findings: [], thread_replies: [], summary: "ok" }
          : { findings: [], summary: "ok" };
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

  const base = structuredClone(fixture);
  // Note: `import pyatmo` is NOT in the diff; only the new call line is added, plus a Cargo.lock entry excluded by DEFAULT_EXCLUDE.
  base.files = [
    {
      filename: "app/sensor.py",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -3,1 +3,2 @@\n def read_temp(c):\n+    return pyatmo.get_temperature(c)",
    },
    {
      filename: "Cargo.lock",
      status: "modified",
      additions: 3,
      deletions: 0,
      patch: '@@ -1,0 +1,3 @@\n+[[package]]\n+name = "opendal"\n+version = "0.51.0"',
    },
  ];
  base.instructions = { ...base.instructions, files: [{ path: "AGENTS.md", content: RULES, truncated: false }] };
  const input: ReviewInput = { ...base, headDir };

  const env = {
    WACHIMAN_EXP_PROMPT: "v2",
    WACHIMAN_EXP_ONE_READER: "code-first",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_EXP_SECOND_LOOK_DEPS: "1",
  };
  const opts = {
    ...reviewOptionsOf(explicitConfig(env), 5),
    readDeps: { localRepoDir, goModCache: "/nonexistent" },
  };
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
  await reviewChange(input, opts, deps);

  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toContain("Verify external dependency contracts");
  expect(calls[1]!.prompt).toContain("pyatmo");
  expect(calls[1]!.prompt).toContain("opendal");
  // Cargo.lock stays excluded from the diff sent to the model.
  expect(calls[1]!.prompt).not.toContain('name = "opendal"');
  expect(calls[1]!.addDirs.some((d) => d.includes("pyatmo"))).toBe(true);
});
