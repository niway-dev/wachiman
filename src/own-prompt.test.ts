import { describe, expect, test } from "bun:test";
import { UsageError } from "./config";
import { loadOwnPrompt, OWN_PROMPT_MAX_BYTES, ownPromptNote } from "./own-prompt";

const setting = { file: "docs/review-task.md", runs: "beside" as const };
const source = { kind: "commit" as const, sha: "abcdef1234567890" };

describe("loadOwnPrompt (AC10)", () => {
  test("a file with text gives the prompt, with where it was read from", () => {
    const prompt = loadOwnPrompt(setting, source, () => Buffer.from("Look for missing tests.\n"));
    expect(prompt).toEqual({ ...setting, text: "Look for missing tests.\n", readFrom: source });
  });

  test("a missing file is a usage error that names the file and where it was looked for", () => {
    expect(() => loadOwnPrompt(setting, source, () => null)).toThrow(UsageError);
    expect(() => loadOwnPrompt(setting, source, () => null)).toThrow("docs/review-task.md was not found at commit abcdef1");
    expect(() => loadOwnPrompt(setting, { kind: "working-tree" }, () => null)).toThrow("not found in the working tree");
  });

  test("at a commit a missing file says a link or folder there fails too, so the user does not hunt for a missing file", () => {
    expect(() => loadOwnPrompt(setting, source, () => null)).toThrow("or is not a regular file there");
  });

  test.each([
    ["UTF-16 text", Buffer.from("\ufeffLook for missing tests.\n", "utf16le")],
    ["bytes that are not UTF-8", Buffer.from([0x4c, 0x6f, 0xff, 0xfe, 0x6b])],
  ])("%s is a usage error, because a task read through replacement characters is a different task", (_name, bytes) => {
    expect(() => loadOwnPrompt(setting, source, () => bytes)).toThrow("is not valid UTF-8 text");
  });

  test.each([
    ["empty", ""],
    ["only blanks", " \n\t\n"],
  ])("a file that is %s is a usage error", (_name, text) => {
    expect(() => loadOwnPrompt(setting, source, () => Buffer.from(text))).toThrow("is empty");
  });

  test("a file over 64 KB is an error, never a cut; exactly 64 KB is accepted", () => {
    const over = Buffer.alloc(OWN_PROMPT_MAX_BYTES + 1, "a");
    expect(() => loadOwnPrompt(setting, source, () => over)).toThrow(UsageError);
    expect(() => loadOwnPrompt(setting, source, () => over)).toThrow("over 64 KB");
    const exact = Buffer.alloc(OWN_PROMPT_MAX_BYTES, "a");
    expect(loadOwnPrompt(setting, source, () => exact).text).toHaveLength(OWN_PROMPT_MAX_BYTES);
  });

  test("a read that throws is a usage error naming the file", () => {
    const failing = () => {
      throw new Error("EISDIR");
    };
    expect(() => loadOwnPrompt(setting, source, failing)).toThrow("docs/review-task.md could not be read: EISDIR");
  });
});

describe("ownPromptNote (AC17)", () => {
  const record = { file: "t.md", runs: "beside" as const, from: "working tree", batches: 2 };

  test("a prompt that ran on some batches says it ran beside patrol and where it did not run", () => {
    expect(ownPromptNote({ ...record, skipped: 1 })).toContain("ran beside patrol; it did not run on 1 of 2 batches");
  });

  test("a prompt that ran on no batch does not say it ran beside patrol", () => {
    const note = ownPromptNote({ ...record, skipped: 2 });
    expect(note).not.toContain("ran beside");
    expect(note).toBe("t.md (working tree), did not run on any batch (no room for the extra call, or the batch did not start)");
  });

  test("a scoped prompt says where it was limited, and the batches it did not run on are not counted as skipped", () => {
    const note = ownPromptNote({ ...record, batches: 3, paths: ["docs/**"], outOfScope: 2 });
    expect(note).toContain("ran beside patrol");
    expect(note).toContain("limited to docs/**");
    expect(note).toContain("did not run on 2 batches with no such file");
    expect(note).not.toContain("of 3 batches");
  });

  test("a scope that matched no batch says it did not run on any", () => {
    const note = ownPromptNote({ ...record, batches: 2, paths: ["docs/**", "*.sql"], outOfScope: 2 });
    expect(note).toContain("did not run on any batch");
    expect(note).toContain("docs/**, *.sql");
    expect(note).not.toContain("ran beside");
  });

  test("a scoped prompt that lost room on its one matching batch says both", () => {
    const note = ownPromptNote({ ...record, batches: 3, paths: ["docs/**"], outOfScope: 2, skipped: 1 });
    expect(note).toContain("did not run on any batch (no room");
    expect(note).toContain("limited to docs/**");
  });
});
