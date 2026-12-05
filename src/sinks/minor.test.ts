/** The local report shows "Probably minor" after the main findings (spec 2026-12-04, AC4 and AC12 local half). */
import { describe, expect, test } from "bun:test";
import type { ReviewResult } from "../engine";
import { REVIEW_RESULT_V2 } from "../formats";
import { renderMarkdown } from "./markdown";
import { renderTerminal } from "./terminal";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { annotateUnverified } from "../verify";

const base = (): ReviewResult => {
  const v1 = JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/formats/review-result.example.json"), "utf8"));
  const verified = annotateUnverified(v1.findings);
  return {
    ...v1,
    format: REVIEW_RESULT_V2,
    findings: v1.findings.map((f: { anchor: "diff" | "outside" }, i: number) => ({ ...verified[i], anchor: f.anchor })),
  };
};
const ranker = (behaves: number, importance: number, section: "main" | "minor") => ({
  name: "jev" as const,
  model: "jev-1",
  prompt: "nf1" as const,
  rule: "r2" as const,
  behaves,
  importance,
  section,
});
const make = (): ReviewResult => {
  const r = base();
  const f = (title: string, body: string, rk?: ReturnType<typeof ranker>) => ({
    ...r.findings[0]!,
    severity: "consider" as const,
    title,
    body,
    ...(rk ? { ranker: rk } : {}),
  });
  r.findings = [
    f("Low one", "Low body.\n\nLow second paragraph.", ranker(1, 1, "minor")),
    f("Mid one", "Mid body.", ranker(3, 3, "main")),
    f("Top one", "Top body.", ranker(4, 4, "main")),
  ];
  return r;
};

describe("local report with the ranker's section", () => {
  test("markdown: main findings in the rule's order, then a Probably minor group with the full body", () => {
    const md = renderMarkdown(make(), {});
    expect(md.indexOf("Top one")).toBeLessThan(md.indexOf("Mid one"));
    expect(md.indexOf("Mid one")).toBeLessThan(md.indexOf("## Probably minor (1)"));
    expect(md.indexOf("## Probably minor (1)")).toBeLessThan(md.indexOf("Low one"));
    expect(md).toContain("Low second paragraph.");
  });

  test("terminal: the same group", () => {
    const text = renderTerminal(make(), { agentPrompt: false });
    expect(text.indexOf("Top one")).toBeLessThan(text.indexOf("Mid one"));
    expect(text).toContain("Probably minor (1)");
    expect(text.indexOf("Probably minor (1)")).toBeLessThan(text.indexOf("Low one"));
  });

  test("with no ranker field the report has no such group and keeps the order", () => {
    const r = make();
    for (const f of r.findings) delete (f as { ranker?: unknown }).ranker;
    const md = renderMarkdown(r, {});
    expect(md).not.toContain("Probably minor");
    expect(md.indexOf("Low one")).toBeLessThan(md.indexOf("Mid one"));
  });
});
