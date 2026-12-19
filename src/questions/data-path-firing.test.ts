import { describe, expect, test } from "bun:test";
import { QUESTION as authTrustBoundary } from "./auth-trust-boundary";
import { OBLIGATION_QUESTIONS } from "./index";
import { CI, DOCS, UI, type CorpusFile } from "./fixtures/non-data-path-files";
import { QUESTION as perItemWork } from "./per-item-work";

/**
 * The firing signal of docs/features/review-questions.md: a question that fires on more than 20% of the files of a
 * UI, documentation or CI pull request is tightened. The corpus is files of those kinds; each question must fire
 * on fewer than 20% of them, per kind and in all.
 */
const rate = (question: { applies(lines: string[], filename: string): boolean }, files: CorpusFile[]) =>
  files.filter((f) => question.applies(f.added, f.filename)).length / files.length;

describe("firing on UI, documentation and CI files", () => {
  const kinds: [string, CorpusFile[]][] = [
    ["UI", UI],
    ["docs", DOCS],
    ["CI", CI],
    ["all", [...UI, ...DOCS, ...CI]],
  ];
  for (const question of [authTrustBoundary, perItemWork, ...OBLIGATION_QUESTIONS]) {
    for (const [kind, files] of kinds) {
      test(`${question.id} fires on under 20% of the ${files.length} ${kind} files`, () => {
        expect(rate(question, files)).toBeLessThan(0.2);
      });
    }
  }

  // Most docs, CI and style files are rejected by their extension before any pattern runs, so the tests above
  // cannot see what the patterns do with their text. Read the same lines as if every file were source code.
  const asSource = (files: CorpusFile[]): CorpusFile[] => files.map((f) => ({ filename: "src/corpus.ts", added: f.added }));
  for (const question of [authTrustBoundary, perItemWork, ...OBLIGATION_QUESTIONS]) {
    for (const [kind, files] of kinds) {
      test(`${question.id} fires on under 20% of the ${kind} files even when their text is read as source`, () => {
        expect(rate(question, asSource(files))).toBeLessThan(0.2);
      });
    }
  }

  test("the corpus is large enough for the rate to mean something", () => {
    expect(UI.length).toBeGreaterThanOrEqual(10);
    expect(DOCS.length).toBeGreaterThanOrEqual(10);
    expect(CI.length).toBeGreaterThanOrEqual(10);
  });
});
