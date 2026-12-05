import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpPrompt, sanitizeLabel } from "./prompt-dump";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-dump-"));
  made.push(dir);
  return dir;
};

describe("dumpPrompt", () => {
  test("writes <label>.<n>.txt, numbering a repeated label", () => {
    const dir = join(tmp(), "nested", "prompts");
    expect(dumpPrompt(dir, "batch 1/2", "first")).toBeUndefined();
    expect(dumpPrompt(dir, "batch 1/2", "second")).toBeUndefined();
    expect(dumpPrompt(dir, "batch 2/2 K9 flow", "other")).toBeUndefined();
    expect(readdirSync(dir).sort()).toEqual(["batch-1-2.1.txt", "batch-1-2.2.txt", "batch-2-2-K9-flow.1.txt"]);
    expect(readFileSync(join(dir, "batch-1-2.2.txt"), "utf8")).toBe("second");
  });

  test("a label cannot leave the directory", () => {
    expect(sanitizeLabel("../../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeLabel("")).toBe("prompt");
    expect(sanitizeLabel("a".repeat(200)).length).toBeLessThanOrEqual(80);
  });

  test("an unwritable directory is reported, not thrown", () => {
    const dir = tmp();
    const blocked = join(dir, "file");
    writeFileSync(blocked, "x");
    expect(dumpPrompt(join(blocked, "sub"), "batch", "text")).toMatch(/could not write/);
  });
});
