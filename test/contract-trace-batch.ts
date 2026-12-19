import { buildBatchPrompt, buildBatchSharedPrefix, buildBatchTaskSuffix, type ReviewContext, type ReviewFile } from "../src/engine";

/**
 * A batch whose added lines show what the contract-trace rule is about: a new mutation, an adapter, a bridge call, a config
 * field and a test that casts a mock. The prompts of this batch are frozen with the switch off
 * (`test/fixtures/contract-trace-off.txt`) and pinned with it on (`test/fixtures/contract-trace-on.txt`).
 */
export const TRACE_FILES: ReviewFile[] = [
  {
    filename: "src/store/cart.ts",
    additions: 9,
    deletions: 0,
    patch:
      '@@ -1,2 +1,11 @@\n x\n+export async function addItem(cart: Cart, id: string) {\n+  const next = { ...cart, items: [...cart.items, id] };\n+  await window.shopAPI.saveCart(next);\n+  return next;\n+}\n+export const adapter = (raw: RawCart): Cart => ({ items: raw.lines.map((l) => l.sku) });\n+export const config = { maxItems: Number(process.env.MAX_ITEMS) };\n+function parse(line: string) {\n+  return line.split(",");\n+}',
  },
  {
    filename: "src/store/cart.test.ts",
    additions: 3,
    deletions: 0,
    patch:
      '@@ -1,2 +1,5 @@\n x\n+const api = { saveCart: vi.fn() } as unknown as ShopApi;\n+const cart = {} as any;\n+test("adds", () => expect(addItem(cart, "a")).resolves.toBeDefined());',
  },
];

const BASE: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/store/cart.ts +9 −0\n- src/store/cart.test.ts +3 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 1 };

/**
 * The batch prompts in both layouts (one string, and the shared prefix with the task suffix) for the pre-2.0 prompt and Patrol v2.
 * `on` sets the context flag of `WACHIMAN_EXP_CONTRACT_TRACE`.
 */
export function tracePrompts(on: boolean): string {
  const out: string[] = [];
  for (const expPrompt of [undefined, "v2" as const]) {
    const ctx: ReviewContext = {
      ...BASE,
      ...(expPrompt ? { expPrompt, patrolV2: true as const } : {}),
      ...(on ? ({ contractTrace: true } as const) : {}),
    };
    out.push(`ordinary ${expPrompt ?? "v1"}:\n${buildBatchPrompt(ctx, TRACE_FILES, false, PART, "/tmp/d", ctx.instructions)}`);
    out.push(`split ${expPrompt ?? "v1"} prefix:\n${buildBatchSharedPrefix(ctx, TRACE_FILES, "")}`);
    out.push(`split ${expPrompt ?? "v1"} suffix:\n${buildBatchTaskSuffix(ctx, TRACE_FILES, false, PART, "/tmp/d")}`);
  }
  return out.join("\n=====\n");
}
