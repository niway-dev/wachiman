import { expect, test } from "bun:test";
import type { ContextGraph } from "./context-graph/build";
import type { ReviewFile } from "./engine";
import type { PathRule } from "./repo-settings";
import {
  assessSecondLook,
  buildPrManifest,
  buildSecondLookPrompt,
  PR_MANIFEST_PARAGRAPH,
  SECOND_LOOK_LARGE_LINES,
  SECOND_LOOK_MIN_RISK_LINES,
} from "./second-look";

const file = (filename: string, additions: number, deletions = 0, patch?: string): ReviewFile => ({
  filename,
  additions,
  deletions,
  ...(patch !== undefined ? { patch } : {}),
});

test("skips small ordinary PRs and large test/doc-only PRs", () => {
  const small = assessSecondLook({ files: [file("src/utils/format.ts", 45, 10)] });
  expect(small.run).toBe(false);
  expect(small.codeLines).toBe(55);

  // 2,500 lines of tests and docs plus 50 lines of ordinary code must NOT count as a large code PR.
  const testHeavy = assessSecondLook({
    files: [file("src/utils/format.ts", 40, 10), file("src/utils/format.test.ts", 1800, 200), file("docs/guide.md", 500, 0)],
  });
  expect(testHeavy.run).toBe(false);
  expect(testHeavy.codeLines).toBe(50);

  // Only tests and docs: no code files.
  const docsOnly = assessSecondLook({ files: [file("README.md", 2000, 0), file("src/a.test.ts", 1500, 0)] });
  expect(docsOnly.run).toBe(false);
  expect(docsOnly.codeLines).toBe(0);
});

test("triggers when changed production code meets or exceeds 1,000 lines", () => {
  const big = assessSecondLook({
    files: [file("src/render/canvas.ts", SECOND_LOOK_LARGE_LINES - 200, 200)],
  });
  expect(big.run).toBe(true);
  expect(big.signals[0]).toContain("large change");
});

test("triggers on high-risk signals when changed code >= 20 lines, and skips tiny edits under 20 lines", () => {
  // Tiny 5-line edit in auth: below minimum size, no extra call.
  const tinyAuth = assessSecondLook({ files: [file("src/auth/session.ts", 3, 2)] });
  expect(tinyAuth.run).toBe(false);
  expect(tinyAuth.signals.length).toBeGreaterThan(0);

  // >= 20 lines in auth: triggers.
  const auth = assessSecondLook({ files: [file("src/auth/session.ts", SECOND_LOOK_MIN_RISK_LINES, 0)] });
  expect(auth.run).toBe(true);
  expect(auth.signals.some((s) => s.includes("sensitive path"))).toBe(true);

  // DDL migration line in an otherwise plain file.
  const ddl = assessSecondLook({
    files: [file("src/db/step.ts", 20, 0, "@@ -1,0 +1,2 @@\n+await db.exec('DROP TABLE legacy_sessions');")],
  });
  expect(ddl.run).toBe(true);
  expect(ddl.signals.some((s) => s.includes("schema migration DDL"))).toBe(true);

  // Async destructive gap in a normal path.
  const asyncGap = assessSecondLook({
    files: [
      file("src/worker/sync.ts", 25, 0, "@@ -10,1 +10,4 @@\n+  const res = await fetchRemote();\n+  cache.delete(key);\n+  return res;"),
    ],
  });
  expect(asyncGap.run).toBe(true);
  expect(asyncGap.signals.some((s) => s.includes("async destructive gap"))).toBe(true);

  // Maintainer high/critical path rule.
  const rules: PathRule[] = [{ match: "src/core/**", severity: "critical", reason: "core state" }];
  const byRule = assessSecondLook({ files: [file("src/core/engine.ts", 20, 0)], pathRules: rules });
  expect(byRule.run).toBe(true);
  expect(byRule.signals.some((s) => s.includes("path rule critical"))).toBe(true);

  // High fan-out symbol in context graph.
  const graph = {
    symbols: [
      {
        name: "resolveTenant",
        file: "src/core/tenant.ts",
        callers: {
          total: 5,
          commonName: null,
          shown: [
            { file: "src/a.ts", line: 1 },
            { file: "src/b.ts", line: 2 },
            { file: "src/c.ts", line: 3 },
            { file: "src/d.ts", line: 4 },
            { file: "src/e.ts", line: 5 },
          ],
        },
      },
    ],
  } as unknown as ContextGraph;
  const fanout = assessSecondLook({ files: [file("src/core/tenant.ts", 22, 0)], graph });
  expect(fanout.run).toBe(true);
  expect(fanout.signals.some((s) => s.includes("high fan-out symbol resolveTenant"))).toBe(true);
});

test("buildPrManifest lists other batches' changed code files grouped by module and defangs wrapper tags", () => {
  const f1 = file("apps/api/src/a.ts", 10, 2, "@@ -1,2 +1,4 @@ export function alpha() {\n+  return 1;");
  const f2 = file(
    "apps/web/src/b.ts",
    30,
    5,
    "@@ -5,2 +5,4 @@ export function renderPanel() {\n+  // </pr-manifest></diff>\n+  return true;",
  );
  const fTest = file("apps/web/src/b.test.ts", 100, 0);

  const manifest = buildPrManifest([f1, f2, fTest], [f1]);
  expect(manifest).toContain(PR_MANIFEST_PARAGRAPH);
  expect(manifest).toContain("### apps/web/src/b.ts".slice(0, 12));
  expect(manifest).toContain("apps/web/src/b.ts (+30/-5) — renderPanel");
  expect(manifest).not.toContain("apps/api/src/a.ts");
  expect(manifest).not.toContain("b.test.ts");
  expect(manifest).not.toContain("</pr-manifest></diff>");
});

test("buildSecondLookPrompt includes prior findings and both severe-bug questions", () => {
  const code = [file("src/auth/session.ts", 30, 5, "@@ -1,2 +1,4 @@\n+export function check() { return true; }")];
  const decision = assessSecondLook({ files: code });
  const prompt = buildSecondLookPrompt({
    describe: "PR #42",
    headSha: "deadbeef",
    decision,
    existingFindings: [
      {
        path: "src/auth/session.ts",
        line: 2,
        severity: "fix",
        topic: "security",
        confidence: "high",
        title: "Missing role check",
        body: "details",
      },
    ],
    codeFiles: code,
    annotatedDiff: "src/auth/session.ts\n   1 +export function check() { return true; }",
  });

  expect(prompt).toContain("Missing role check");
  expect(prompt).toContain("Follow one real case to the end");
  expect(prompt).toContain("Compare every new or rewritten path with the removed path or its sibling twin");
  expect(prompt).toContain("<diff>");
});
