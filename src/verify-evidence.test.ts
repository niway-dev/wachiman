import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBatchPrompt,
  buildBatchSharedPrefix,
  buildBatchTaskSuffix,
  type Finding,
  type ReviewContext,
  type ReviewFile,
} from "./engine";
import { enumerateHunks, renderHunkList } from "./hunk-ledger";
import { buildPatrolV2Section } from "./hunk-ledger-prompt";
import { buildVerifyPrompt, selectCandidates } from "./verify";

const FIXTURE = join(import.meta.dir, "..", "test", "fixtures", "verify-evidence-off.txt");

const FILES: ReviewFile[] = [
  { filename: "src/a.ts", additions: 3, deletions: 0, patch: "@@ -1,2 +1,5 @@\n x\n+const v = load(input);\n+save(v);\n+return v;" },
  { filename: "src/b.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+export const b = 1;" },
];

const CTX: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/a.ts +3 −0\n- src/b.ts +1 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 2 };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A head with the files the findings cite, so the verifier prompt's snippets are real. */
function headWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-evidence-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    Bun.spawnSync(["mkdir", "-p", join(full, "..")]);
    writeFileSync(full, text);
  }
  return dir;
}

const lines = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");

/** Every prompt this layer's switch can reach, in the released layouts. Recorded before the layer and never regenerated. */
function prompts(): string {
  const out: string[] = [];
  for (const expPrompt of [undefined, "v2" as const]) {
    const ctx: ReviewContext = { ...CTX, ...(expPrompt ? { expPrompt, patrolV2: true as const } : {}) };
    out.push(`ordinary ${expPrompt ?? "v1"}:\n${buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions)}`);
    out.push(`split ${expPrompt ?? "v1"} prefix:\n${buildBatchSharedPrefix(ctx, FILES, "")}`);
    out.push(`split ${expPrompt ?? "v1"} suffix:\n${buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d")}`);
  }
  out.push(`ledger section:\n${buildPatrolV2Section(renderHunkList(enumerateHunks(FILES)))}`);
  const headDir = headWith({ "src/a.ts": lines(40, "a"), "src/b.ts": lines(5, "b") });
  const findings: Finding[] = [
    {
      path: "src/a.ts",
      line: 20,
      severity: "fix",
      topic: "question",
      confidence: "low",
      title: "Could the key be missing?",
      body: "Could this be a problem? The key may be missing. It would matter when the cache is cold. The review could not verify: src/b.ts and the loader. Can you confirm?",
    },
    {
      path: "src/b.ts",
      line: 2,
      severity: "fix",
      topic: "bug",
      confidence: "high",
      title: "Off by one",
      body: "The index is one too far.",
    },
  ];
  const candidates = selectCandidates(findings);
  out.push(`verifier:\n${buildVerifyPrompt({ describe: CTX.describe, headSha: "abc1234def5678", headDir, candidates, files: FILES })}`);
  return out.join("\n=====\n").replaceAll(headDir, "<head>");
}

describe("verify evidence switched off", () => {
  test("the batch prompts, the ledger section and the verifier prompt keep every byte (frozen before the layer)", () => {
    const text = prompts();
    if (!existsSync(FIXTURE) || process.env.WACHI_UPDATE_GOLDEN === "1") writeFileSync(FIXTURE, text);
    expect(text).toBe(readFileSync(FIXTURE, "utf8"));
    expect(text).toContain("## Hunk ledger");
    expect(text).toContain('<candidate id="c1"');
  });
});
