import { expect, test } from "bun:test";
import { checkHunkLedger, enumerateHunks, renderHunkList } from "../../src/hunk-ledger";
import { buildPatrolV2Section } from "../../src/hunk-ledger-prompt";
import { createStubProvider, parseBatchFiles, parseHunkIds, stableEvidence } from "./stub";

const hunks = enumerateHunks([
  { filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@ function a() {\n+x\n@@ -10 +11,0 @@\n-y" },
  { filename: "src/b.ts", patch: "@@ -5 +5 @@\n-old\n+new" },
]);
const partFiles = "This part holds exactly these files, and their diff is at the end of this prompt:";
const fileLines = "- src/a.ts +1 −1\n- src/b.ts +1 −1";

test("the stub's ledger covers every hunk the engine listed", async () => {
  const stub = createStubProvider();
  const prompt = `${partFiles}\n${fileLines}\n\n${buildPatrolV2Section(renderHunkList(hunks))}`;
  expect(parseHunkIds(prompt)).toEqual({ hasSection: true, ids: ["H1", "H2", "H3"] });

  const { structuredOutput } = await stub.provider.run({ prompt });
  const check = checkHunkLedger(
    structuredOutput.hunk_ledger,
    hunks,
    () => null,
    (line) => {
      throw new Error(line);
    },
  );
  expect(check.missingHunks).toEqual([]);
  expect(check.coveredIds.length).toBe(hunks.length);
  expect(check.downgradedSafe).toBe(0);
  expect(stub.getMismatches()).toBe(0);
});

test("a hunk ledger section whose hunk lines cannot be read is a mismatch", async () => {
  const stub = createStubProvider();
  const prompt = `${partFiles}\n${fileLines}\n\n${buildPatrolV2Section("* hunk 1 in src/a.ts")}`;
  const { structuredOutput } = await stub.provider.run({ prompt });
  expect(structuredOutput).not.toHaveProperty("hunk_ledger");
  expect(stub.getMismatches()).toBe(1);
});

test("a prompt from an engine without a hunk ledger gets no ledger and no mismatch", async () => {
  const stub = createStubProvider();
  const { structuredOutput } = await stub.provider.run({ prompt: `${partFiles}\n${fileLines}\n\nReview them.` });
  expect(structuredOutput).not.toHaveProperty("hunk_ledger");
  expect(structuredOutput.files_reviewed).toEqual(["src/a.ts", "src/b.ts"]);
  expect(stub.getMismatches()).toBe(0);
});

test("the batch's files are read from its own list, without the notes after the counts", () => {
  const list = [
    "- src/a.ts +1 −1 (renamed from src/old.ts) (not reached by the previous review: whole diff)",
    "- src/b.ts +2 −0 — path rule fix (src/**): money",
  ].join("\n");
  const prompt = `Every file the review covers, for orientation (0 more were left out):\n${fileLines}\n- src/c.ts +1 −0\n\n${partFiles}\n${list}\n\nEach diff line`;
  expect(parseBatchFiles(prompt)).toEqual(["src/a.ts", "src/b.ts"]);
});

test("a single part that points back to the review's file list is read from that list", () => {
  const prompt = `Every file the review covers, for orientation (0 more were left out):\n${fileLines}\n\nRules.\n\nThis part holds every file listed above, and their diff is at the end of this prompt.\n\nEach diff line`;
  expect(parseBatchFiles(prompt)).toEqual(["src/a.ts", "src/b.ts"]);
});

test("a prompt with no file list is a mismatch, and an empty one is not", async () => {
  const stub = createStubProvider();
  await stub.provider.run({ prompt: "" });
  expect(stub.getMismatches()).toBe(0);
  await stub.provider.run({ prompt: "These are the files: src/a.ts" });
  expect(stub.getMismatches()).toBe(1);
});

test("the run dir is replaced in the recorded prompt", async () => {
  const stub = createStubProvider();
  await stub.provider.run({ prompt: "Read /tmp/wachiman-review-Ab12/pr.json" });
  expect(stub.prompts).toEqual(["Read <run-dir>/pr.json"]);
  expect(stub.evidences).toEqual([]);
});

test("stable evidence drops the wall clock and the time box notes", () => {
  const doc = { caps: { wall_clock_ms: 12, max: 1 }, notes: ["the time box was reached", "kept"] };
  expect(JSON.parse(stableEvidence(JSON.stringify(doc)))).toEqual({ caps: { max: 1 }, notes: ["kept"] });
  expect(stableEvidence("not json")).toBe("not json");
});
