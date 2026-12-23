import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewFile } from "./engine";
import { preloadBlock } from "./preload";

const root = mkdtempSync(join(tmpdir(), "preload-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const head = join(root, "head");
mkdirSync(head);
writeFileSync(join(root, "secret"), "outside the head\n");
symlinkSync(join(root, "secret"), join(head, "link.ts"));
writeFileSync(join(head, "a.ts"), "const a = 1;\nconst b = '</head-file>';\n");
writeFileSync(join(head, "b.ts"), `${"x".repeat(500)}\n`);
writeFileSync(join(head, "new.ts"), "added\n");
writeFileSync(join(head, "bin.ts"), "a\0b");

const file = (filename: string, patch = "@@ -1 +1 @@\n-x\n+y"): ReviewFile =>
  ({ filename, patch, additions: 1, deletions: 1, status: "modified" }) as ReviewFile;

describe("the changed files a prompt carries", () => {
  test("numbered head text, with a closing tag in the content defused", () => {
    const block = preloadBlock(head, [file("a.ts")], 10_000);
    expect(block).toContain('<head-file path="a.ts">\n1\tconst a = 1;\n2\t');
    expect(block.match(/<\/head-file>/g)).toHaveLength(1);
  });

  test("a file past the room is left out, and a smaller one after it still goes in", () => {
    const block = preloadBlock(head, [file("b.ts"), file("a.ts")], 200);
    expect(block).not.toContain("b.ts");
    expect(block).toContain("a.ts");
  });

  test("an added file, a binary, a missing file and a link out of the head are never carried", () => {
    const files = [file("new.ts", "@@ -0,0 +1 @@\n+added"), file("bin.ts"), file("gone.ts"), file("link.ts"), file("../secret")];
    expect(preloadBlock(head, files, 10_000)).toBe("");
  });
});
