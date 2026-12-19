import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tracePrompts } from "../test/contract-trace-batch";

const OFF = join(import.meta.dir, "..", "test", "fixtures", "contract-trace-off.txt");

test("contract trace switched off: the batch prompts of both layouts keep every byte (frozen before the layer)", () => {
  const text = tracePrompts(false);
  expect(text).toBe(readFileSync(OFF, "utf8"));
  expect(text).toContain("## Hunk ledger");
});
