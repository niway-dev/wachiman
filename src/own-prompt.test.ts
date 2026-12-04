import { describe, expect, test } from "bun:test";
import { UsageError } from "./config";
import { loadOwnPrompt, OWN_PROMPT_MAX_BYTES } from "./own-prompt";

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
