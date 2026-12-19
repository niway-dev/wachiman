import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildBatchPrompt, buildBatchSharedPrefix, buildBatchTaskSuffix, type ReviewContext, type ReviewFile } from "../engine";

/**
 * The prompts of batches that show the trust-boundary and per-item-work patterns, with the switch off: recorded before
 * the two questions existed (`test/fixtures/data-path-questions-off.txt`) and never regenerated. A batch with
 * these patterns must not gain a question until `WACHIMAN_EXP_QUESTIONS` is on.
 */
const FIXTURE = join(import.meta.dir, "..", "..", "test", "fixtures", "data-path-questions-off.txt");

const FILES: ReviewFile[] = [
  {
    filename: "src/auth/login.ts",
    additions: 6,
    deletions: 0,
    patch:
      "@@ -1,2 +1,8 @@\n x\n+export async function exchange(req: Request, session: Session) {\n+  const verifier = req.query.code_verifier;\n+  if (verifier) await checkPkce(session.challenge, verifier);\n+  const token = await issueToken(session.userId);\n+  session.refreshToken = token.refresh;\n+  return token;\n+}",
  },
  {
    filename: "src/sync/export.ts",
    additions: 5,
    deletions: 0,
    patch:
      "@@ -1,2 +1,7 @@\n x\n+export async function exportAll(ids: string[], db: Db) {\n+  for (const id of ids) {\n+    const row = await db.query(`select * from items where id = ${id}`);\n+    await fs.promises.writeFile(`out/${id}.json`, JSON.stringify(row));\n+  }\n+}",
  },
];

const CTX: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/auth/login.ts +6 −0\n- src/sync/export.ts +5 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 1 };

function prompts(): string {
  const out: string[] = [];
  for (const expPrompt of [undefined, "v2" as const]) {
    const ctx: ReviewContext = { ...CTX, ...(expPrompt ? { expPrompt, patrolV2: true as const } : {}) };
    out.push(`ordinary ${expPrompt ?? "v1"}:\n${buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions)}`);
    out.push(`split ${expPrompt ?? "v1"} prefix:\n${buildBatchSharedPrefix(ctx, FILES, "")}`);
    out.push(`split ${expPrompt ?? "v1"} suffix:\n${buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d")}`);
  }
  return out.join("\n=====\n");
}

test("data-path questions switched off: a batch with the trust-boundary and per-item patterns keeps every byte (frozen before the layer)", () => {
  const text = prompts();
  if (!existsSync(FIXTURE) || process.env.WACHI_UPDATE_GOLDEN === "1") writeFileSync(FIXTURE, text);
  expect(text).toBe(readFileSync(FIXTURE, "utf8"));
  expect(text).toContain("## Hunk ledger");
});
