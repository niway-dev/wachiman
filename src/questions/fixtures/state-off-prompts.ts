import { buildBatchPrompt, buildBatchSharedPrefix, buildBatchTaskSuffix, type ReviewContext } from "../../engine";
import { STATE_PATTERN_FILES } from "./state-pattern-files";

const CTX: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/jobs/sync.ts +6 −0\n- src/api/users.ts +2 −1\n- src/ui/Panel.tsx +6 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 1 };

/** Every batch prompt layout for the state-pattern batch, with `extra` merged into the context. */
export function statePrompts(extra: Partial<ReviewContext> = {}): string {
  const out: string[] = [];
  for (const expPrompt of [undefined, "v2" as const]) {
    const ctx: ReviewContext = { ...CTX, ...(expPrompt ? { expPrompt, patrolV2: true as const } : {}), ...extra };
    out.push(`ordinary ${expPrompt ?? "v1"}:\n${buildBatchPrompt(ctx, STATE_PATTERN_FILES, false, PART, "/tmp/d", ctx.instructions)}`);
    out.push(`split ${expPrompt ?? "v1"} prefix:\n${buildBatchSharedPrefix(ctx, STATE_PATTERN_FILES, "")}`);
    out.push(`split ${expPrompt ?? "v1"} suffix:\n${buildBatchTaskSuffix(ctx, STATE_PATTERN_FILES, false, PART, "/tmp/d")}`);
  }
  return out.join("\n=====\n");
}
