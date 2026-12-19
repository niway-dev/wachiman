import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildBatchPrompt,
  buildBatchSharedPrefix,
  buildBatchTaskSuffix,
  reviewChange,
  reviewOptionsOf,
  type CoreDeps,
  type ReviewInput,
  type ReviewOutput,
} from "../engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "../providers/types";
import { explicitConfig } from "../test-config";
import { EXPERIMENTAL_QUESTIONS, QUESTIONS, renderDataPathQuestions, selectQuestions } from "./index";

const ROOT = join(import.meta.dir, "..", "..");
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const file = (filename: string, ...added: string[]) => ({
  filename,
  additions: added.length,
  deletions: 0,
  patch: `@@ -0,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}`,
});

const PKCE = file(
  "src/auth/oauth.ts",
  "export async function exchange(req: Request, session: Session) {",
  "  const verifier = req.query.code_verifier;",
  "  if (verifier) await checkPkce(session.challenge, verifier);",
  "  return issueToken(session.userId);",
  "}",
);
const LOOP = file(
  "src/sync/export.ts",
  "export async function exportAll(ids: string[], db: Db) {",
  "  for (const id of ids) {",
  "    const row = await db.query(`select * from items where id = ${id}`);",
  "  }",
  "}",
);
const PLAIN = file("src/a.ts", "export const a = 1;");

describe("the selection, switched on and off", () => {
  test("the two questions are registered apart from the registered ones and keep their order", () => {
    expect(QUESTIONS).toHaveLength(11);
    expect(EXPERIMENTAL_QUESTIONS.map((q) => q.id)).toEqual(["auth-trust-boundary", "per-item-work"]);
    for (const q of EXPERIMENTAL_QUESTIONS) expect(QUESTIONS.map((r) => r.id)).not.toContain(q.id);
  });

  test("off, a batch that shows both patterns selects neither; on, it selects both, after the registered ones", () => {
    expect(selectQuestions([PKCE, LOOP]).map((q) => q.id)).not.toContain("auth-trust-boundary");
    expect(selectQuestions([PKCE, LOOP]).map((q) => q.id)).not.toContain("per-item-work");
    expect(selectQuestions([PKCE, LOOP], false)).toEqual(selectQuestions([PKCE, LOOP]));
    const on = selectQuestions([LOOP, PKCE], true).map((q) => q.id);
    expect(on.slice(-2)).toEqual(["auth-trust-boundary", "per-item-work"]);
  });

  test("on, a batch with no pattern selects nothing and its section is empty", () => {
    expect(selectQuestions([PLAIN, file("README.md", "for each id, query the database")], true)).toEqual([]);
    expect(renderDataPathQuestions(selectQuestions([PLAIN], true))).toBe("");
  });

  test("on, the section carries the title and the text of each selected question once", () => {
    const text = renderDataPathQuestions(selectQuestions([PKCE], true));
    expect(text).toContain("### Optional proof, leftover credentials and request-supplied identity");
    expect(text.match(/### /g)).toHaveLength(1);
  });
});

describe("the switch, through the review core", () => {
  function head(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "questions-switch-"));
    dirs.push(dir);
    for (const [path, text] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    const run = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
    run("init", "-q");
    run("add", "-A");
    run("commit", "-q", "-m", "head");
    return dir;
  }

  function reviewInput(): ReviewInput {
    const base = structuredClone(branchFixture);
    const a = base.files.find((f: { filename: string }) => f.filename === "src/a.ts");
    base.files = [{ ...structuredClone(a), ...PKCE }];
    return {
      ...base,
      headDir: head({
        "src/auth/oauth.ts": `${PKCE.patch
          .split("\n")
          .slice(1)
          .map((l) => l.slice(1))
          .join("\n")}\n`,
      }),
    };
  }

  class Script implements ProviderAdapter {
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
      return {
        costUsd: 0.1,
        turns: 1,
        durationMs: 1,
        terminalReason: "success",
        isError: false,
        raw: {},
        structuredOutput: {
          files_reviewed: ["src/auth/oauth.ts"],
          files_skipped: [],
          findings: [],
          thread_replies: [],
          summary: "ok",
        } satisfies ReviewOutput,
      } as ProviderResult;
    }
  }

  async function run(env: Record<string, string>) {
    const provider = new Script();
    const logs: string[] = [];
    const deps: CoreDeps = { provider, log: (l) => void logs.push(l), warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
    await reviewChange(reviewInput(), reviewOptionsOf(explicitConfig(env), 5), deps);
    return { prompt: requestPromptText(provider.requests[0]!), logs };
  }

  test("WACHIMAN_EXP_QUESTIONS is read like the other experiment switches, from the operator environment only", () => {
    expect(reviewOptionsOf(explicitConfig({}), 5).dataPathQuestions).toBeUndefined();
    expect(reviewOptionsOf(explicitConfig({ WACHIMAN_EXP_QUESTIONS: "1" }), 5).dataPathQuestions).toBe(true);
  });

  test("a context with the switch on selects the questions in every prompt builder, one without it does not", () => {
    const ctx = {
      describe: "pull request #7 in o/r",
      headSha: "abc1234",
      headDir: "/tmp/head",
      since: null,
      paths: [],
      dropped: 0,
      everyFile: "- src/auth/oauth.ts",
      meta: { title: "t", body: "b" },
      instructions: "",
    };
    const part = { index: 1, total: 1 };
    const marker = "Optional proof, leftover credentials";
    for (const expPrompt of [undefined, "v2" as const]) {
      const base = { ...ctx, ...(expPrompt ? { expPrompt, patrolV2: true as const } : {}) };
      const on = { ...base, dataPathQuestions: true as const };
      expect(buildBatchPrompt(base, [PKCE], false, part, "/tmp/d", "")).not.toContain(marker);
      expect(buildBatchPrompt(on, [PKCE], false, part, "/tmp/d", "")).toContain(marker);
      expect(buildBatchTaskSuffix(base, [PKCE], false, part, "/tmp/d")).not.toContain(marker);
      expect(buildBatchTaskSuffix(on, [PKCE], false, part, "/tmp/d")).toContain(marker);
      expect(buildBatchSharedPrefix(on, [PKCE], "")).not.toContain(marker);
    }
  });

  test("off, the batch prompt has no trust-boundary section; on, it has one", async () => {
    const off = await run({});
    expect(off.prompt).not.toContain("Optional proof, leftover credentials");
    expect(off.logs.join("\n")).not.toContain("auth-trust-boundary");
    const on = await run({ WACHIMAN_EXP_QUESTIONS: "1" });
    expect(on.prompt).toContain("### Optional proof, leftover credentials and request-supplied identity");
    expect(on.logs.join("\n")).toContain("auth-trust-boundary");
    expect(on.prompt).toContain("Risks this part's added lines show");
  });
});
