/** The Run details line: with the ranker on, one line is added; with it off, nothing in the comment or the local report moves (AC3). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildReview, githubReview, readAutoCost, type ReviewResult } from "../engine";
import { REVIEW_RESULT_V2, type RunRanker } from "../formats";
import { parseModel } from "../precision";
import { renderMarkdown } from "../sinks/markdown";
import { renderTerminal } from "../sinks/terminal";
import { annotateUnverified } from "../verify";
import { rankerRunLine } from "./line";

const run = (over: Partial<RunRanker> = {}): RunRanker => ({
  status: "ran",
  calls: 2,
  unscored: 0,
  inputTokens: 3200,
  usd: 0.0001,
  ...over,
});
const STATUSES: RunRanker[] = [
  run(),
  run({ status: "partial", unscored: 1 }),
  run({ status: "failed" }),
  run({ status: "failed", calls: 0, inputTokens: 0, usd: 0 }),
  run({ status: "none", calls: 0, inputTokens: 0, usd: 0 }),
  run({ status: "no-key", calls: 0, inputTokens: 0, usd: 0 }),
  run({ costEstimated: true }),
];

const input = (ranker?: RunRanker) => ({
  output: { files_reviewed: ["a.ts"], files_skipped: [], findings: [], thread_replies: [], summary: "s" },
  files: [{ filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" }],
  headSha: "abc1234def",
  since: null,
  scoped: false,
  costUsd: 0.5,
  modelLabel: "Claude Sonnet 5.5 via Claude Code 2.1.304",
  automatic: true,
  ...(ranker ? { ranker } : {}),
});

const baseResult = (): ReviewResult => {
  const v1 = JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/formats/review-result.example.json"), "utf8"));
  const verified = annotateUnverified(v1.findings);
  return {
    ...v1,
    format: REVIEW_RESULT_V2,
    findings: v1.findings.map((f: { anchor: "diff" | "outside" }, i: number) => ({ ...verified[i], anchor: f.anchor })),
  };
};

describe("the comment", () => {
  const off = buildReview(input()).body;

  test("without a ranker record the body has no ranker line", () => {
    expect(off).not.toContain("Ranker:");
  });

  test("with one, the only difference is one <sub> line before the cost line; the cost readers still work", () => {
    for (const r of STATUSES) {
      const on = buildReview(input(r)).body;
      const line = `<sub>${rankerRunLine(r)}</sub>\n\n`;
      expect(on.split(line)).toHaveLength(2);
      expect(on.replace(line, "")).toBe(off);
      expect(on.indexOf(line)).toBeLessThan(on.indexOf("<sub>Claude Sonnet"));
      expect(readAutoCost(on)).toBe(0.5);
      expect(parseModel(on)).toBe(parseModel(off));
    }
  });

  test("githubReview passes execution.ranker through", () => {
    const plain = baseResult();
    const ranked: ReviewResult = { ...plain, execution: { ...plain.execution, ranker: run() } };
    const github = {
      since: null,
      rebased: false,
      scoped: false,
      mention: "/wachiman",
      automatic: false,
      instructionChanges: { files: [], baseSha: "b".repeat(40) },
    };
    expect(githubReview(plain, github).body).not.toContain("Ranker:");
    expect(githubReview(ranked, github).body).toContain(`<sub>${rankerRunLine(run())}</sub>`);
  });
});

describe("the local report", () => {
  const plain = baseResult();
  const renders = {
    terminal: (r: ReviewResult) => renderTerminal(r, { agentPrompt: false }),
    markdown: (r: ReviewResult) => renderMarkdown(r),
  };

  for (const [name, render] of Object.entries(renders)) {
    test(`${name}: one line when the ranker was on, nothing when it was off`, () => {
      const off = render(plain);
      expect(off).not.toContain("Ranker:");
      for (const r of STATUSES) {
        const on = render({ ...plain, execution: { ...plain.execution, ranker: r } });
        const line = rankerRunLine(r);
        expect(on.split("\n").filter((l) => l.startsWith("Ranker:"))).toEqual([line]);
        expect(on.replace(name === "markdown" ? `${line}\n\n` : `${line}\n`, "")).toBe(off);
      }
    });
  }
});
