import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildK9Prompt, K9_UNITS } from "./lenses";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** One fixed input, so a change to the words of a K9 prompt, by accident, fails here. */
const k9Input = (evidence: string, scope?: string) => ({
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  dir: "/tmp/run",
  everyFile: "- src/a.ts +2 −0",
  fileList: "- src/a.ts +2 −0",
  rules: "RULES\n",
  instructions: "\n## Repository instructions\nbe kind\n",
  evidence,
  diff: "1 | const a = 1;",
  unit: K9_UNITS[0],
  ...(scope ? { scope } : {}),
});

describe("buildK9Prompt", () => {
  test("its text does not change: the K9 prompt is the same as before the own prompt existed", () => {
    expect(sha(buildK9Prompt(k9Input("")))).toBe("8e80e5211f99b81edba7f1728f57246c215558195ca29551c72cd2ebecc62681");
    expect(sha(buildK9Prompt(k9Input("Evidence text.", "the changes since abc")))).toBe(
      "374117fedb87a33e763c6538915bdf4df2c4fc86dd12e52e8ff37fa34b188279",
    );
  });
});
