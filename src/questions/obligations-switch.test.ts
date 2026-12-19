import { describe, expect, test } from "bun:test";
import { buildBatchPrompt, buildBatchSharedPrefix, buildBatchTaskSuffix, type ReviewContext, type ReviewFile } from "../engine";
import { LEDGER_CLAIMS_EXHAUST, LEDGER_SAFE_COUNTEREXAMPLE } from "../hunk-ledger-prompt";
import { QUESTION as errorChannelPreservation } from "./error-channel-preservation";

/**
 * `WACHIMAN_EXP_OBLIGATIONS` through the batch prompts. Off, the bytes are pinned by the frozen fixtures of the
 * other switches; here, a batch that shows an obligation question and a splittable registered one gains them only on.
 */
const FILES: ReviewFile[] = [
  {
    filename: "src/server/handler.ts",
    additions: 4,
    deletions: 0,
    patch:
      '@@ -1,2 +1,6 @@\n x\n+} catch (err) {\n+  span.recordException(err);\n+  throw new ServiceError("encode failed", { cause: err });\n+}',
  },
  {
    filename: "src/redact.ts",
    additions: 1,
    deletions: 0,
    patch: "@@ -1,2 +1,3 @@\n x\n+export const TOKEN_PAT = /(sk_test_)[A-Za-z0-9+/=]{20,}/;",
  },
];

const CTX: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/server/handler.ts +4 −0\n- src/redact.ts +1 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 1 };

function layouts(ctx: ReviewContext): { ordinary: string; split: string } {
  return {
    ordinary: buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions),
    split: `${buildBatchSharedPrefix(ctx, FILES, "")}\n${buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d")}`,
  };
}

describe("the obligations switch in the batch prompts", () => {
  for (const v2 of [false, true]) {
    const base: ReviewContext = { ...CTX, ...(v2 ? { expPrompt: "v2" as const, patrolV2: true as const } : {}) };
    const off = layouts(base);
    const on = layouts({ ...base, obligations: true });

    for (const layout of ["ordinary", "split"] as const) {
      test(`${v2 ? "Patrol v2" : "v1"}, ${layout}: off asks neither the obligation question nor the split checks`, () => {
        expect(off[layout]).not.toContain(errorChannelPreservation.title);
        expect(off[layout]).not.toContain("[secret-redaction:representation]");
        expect(off[layout]).not.toContain(LEDGER_CLAIMS_EXHAUST);
        expect(off[layout]).not.toContain("Active obligations");
      });

      test(`${v2 ? "Patrol v2" : "v1"}, ${layout}: on asks the obligation question and splits the registered one`, () => {
        expect(on[layout]).toContain(`### ${errorChannelPreservation.title}`);
        expect(on[layout]).toContain("[error-channel-preservation:observability-and-cleanup]");
        expect(on[layout]).toContain("[secret-redaction:representation]");
        expect(on[layout]).toContain("Boundary witness(es)");
        // The split task suffix carries no hunk ledger, on or off; only the ordinary Patrol v2 prompt does.
        if (v2 && layout === "ordinary") {
          expect(on[layout]).toContain(LEDGER_CLAIMS_EXHAUST);
          expect(on[layout]).toContain(LEDGER_SAFE_COUNTEREXAMPLE);
          expect(on[layout]).toContain("Active obligations triggered by this batch's diff");
        } else {
          expect(on[layout]).not.toContain(LEDGER_CLAIMS_EXHAUST);
        }
      });
    }
  }
});
