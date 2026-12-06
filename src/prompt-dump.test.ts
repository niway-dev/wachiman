import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpPrompt, dumpSplitPrompt, sanitizeLabel } from "./prompt-dump";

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

describe("dumpSplitPrompt", () => {
  test("writes paired <label>.<n>.system.txt and <label>.<n>.user.txt under one call identifier", () => {
    const dir = join(tmp(), "split");
    expect(dumpSplitPrompt(dir, "batch 1/2", { system: "SYS-1", user: "USR-1" })).toBeUndefined();
    expect(dumpSplitPrompt(dir, "batch 1/2", { system: "SYS-2", user: "USR-2" })).toBeUndefined();
    expect(dumpSplitPrompt(dir, "batch 1/2 K9 between", { system: "SYS-K9", user: "USR-K9" })).toBeUndefined();

    expect(readdirSync(dir).sort()).toEqual([
      "batch-1-2-K9-between.1.system.txt",
      "batch-1-2-K9-between.1.user.txt",
      "batch-1-2.1.system.txt",
      "batch-1-2.1.user.txt",
      "batch-1-2.2.system.txt",
      "batch-1-2.2.user.txt",
    ]);
    expect(readFileSync(join(dir, "batch-1-2.1.system.txt"), "utf8")).toBe("SYS-1");
    expect(readFileSync(join(dir, "batch-1-2.1.user.txt"), "utf8")).toBe("USR-1");
    expect(readFileSync(join(dir, "batch-1-2.2.system.txt"), "utf8")).toBe("SYS-2");
    expect(readFileSync(join(dir, "batch-1-2.2.user.txt"), "utf8")).toBe("USR-2");
    expect(readFileSync(join(dir, "batch-1-2-K9-between.1.system.txt"), "utf8")).toBe("SYS-K9");
    expect(readFileSync(join(dir, "batch-1-2-K9-between.1.user.txt"), "utf8")).toBe("USR-K9");
  });

  test("concurrent calls with the same label claim distinct numeric slots without overwriting", async () => {
    const dir = join(tmp(), "concurrent");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        Promise.resolve().then(() => dumpSplitPrompt(dir, "batch 1/1", { system: `SYS-${i}`, user: `USR-${i}` })),
      ),
    );
    expect(results.every((r) => r === undefined)).toBe(true);
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(12);
    const seen = new Set<string>();
    for (let n = 1; n <= 6; n++) {
      const sys = readFileSync(join(dir, `batch-1-1.${n}.system.txt`), "utf8");
      const usr = readFileSync(join(dir, `batch-1-1.${n}.user.txt`), "utf8");
      expect(sys.replace("SYS-", "")).toBe(usr.replace("USR-", ""));
      seen.add(sys);
    }
    expect(seen.size).toBe(6);
  });

  test("an unwritable directory is reported, not thrown", () => {
    const dir = tmp();
    const blocked = join(dir, "file");
    writeFileSync(blocked, "x");
    expect(dumpSplitPrompt(join(blocked, "sub"), "batch", { system: "s", user: "u" })).toMatch(/could not write/);
  });
});
