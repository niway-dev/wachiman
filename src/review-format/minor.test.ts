// Views are built by hand, as in `fit.test.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildReview } from "../engine";
import type { FindingRanker } from "../formats";
import { renderReviewBody } from "./render";
import { buildView, refusedView, type FindingRow, type ViewInput } from "./view";
import { SHA, makeView, row } from "./fixtures/views";
import { scenarios } from "./fixtures/scenarios";

const consider = (n: number, over: Partial<FindingRow> = {}, name = "Main") =>
  Array.from({ length: n }, (_, i) =>
    row({
      severity: "consider",
      priority: "could",
      tier: "Nit",
      title: `${name} ${i + 1}`,
      path: `src/${name.toLowerCase()}${i}.ts`,
      displayPath: `${name.toLowerCase()}${i}.ts`,
      location: `${name.toLowerCase()}${i}.ts:${i + 1}`,
      line: i + 1,
      ...over,
    }),
  );
const minorRows = (n: number, over: Partial<FindingRow> = {}) =>
  consider(
    n,
    { inlineThread: false, outsideDiff: false, body: "First paragraph of the model.\n\nSecond paragraph, left out.", ...over },
    "Minor",
  );

const body = (view = makeView()) => renderReviewBody(view);

describe("the Probably minor sub-section of To consider", () => {
  test("in the normal body, where no other row is numbered, the minor rows carry no number either", () => {
    const text = body(makeView({ findings: { consider: consider(2) }, minor: minorRows(2) }));
    const section = text.slice(text.indexOf("Probably minor (2)"));
    expect(section).toContain("Minor 1");
    expect(section).not.toMatch(/^\*\*\d+\. /m);
  });

  test("it follows the main rows as a collapsed section, numbered after them in the 422 body", () => {
    const view = refusedView(makeView({ findings: { consider: consider(2) }, minor: minorRows(2) }));
    const text = body(view);
    expect(text).toContain("### To consider (4)");
    expect(text).toMatch(/<details><summary>Probably minor \(2\)<\/summary>/);
    const section = text.slice(text.indexOf("Probably minor (2)"));
    expect(section).toContain("**3. ");
    expect(section).toContain("**4. ");
    expect(text.slice(0, text.indexOf("Probably minor"))).toMatch(/\| 1 \|[^\n]*Main 1/);
    expect(text.slice(0, text.indexOf("Probably minor"))).toMatch(/\| 2 \|[^\n]*Main 2/);
    const withInfo = body(
      refusedView(
        makeView({
          findings: { consider: consider(2), info: [row({ severity: "info", priority: "fyi", title: "An info" })] },
          minor: minorRows(2),
        }),
      ),
    );
    expect(withInfo).toMatch(/\| 5 \|[^\n]*An info/);
  });

  test("a row shows number, location, title, the priority line with Track record, and the first paragraph only", () => {
    const text = body(makeView({ findings: { consider: consider(1) }, minor: minorRows(1) }));
    const section = text.slice(text.indexOf("Probably minor (1)"));
    expect(section).toContain("minor0.ts:1");
    expect(section).toContain("Minor 1");
    expect(section).toContain("**Could** ·");
    expect(section).toContain("Track record: no record yet · seed");
    expect(section).toContain("First paragraph of the model.");
    expect(section).not.toContain("Second paragraph");
  });

  test("a Should or Must keeps its word there: the ranker changes no priority", () => {
    const text = body(makeView({ findings: { consider: consider(1) }, minor: minorRows(1, { priority: "should" }) }));
    expect(text.slice(text.indexOf("Probably minor"))).toContain("**Should** ·");
  });

  test("in the word arm a row shows the tier word and no priority gloss", () => {
    const text = body(
      makeView({ arm: "word", findings: { consider: consider(1) }, minor: minorRows(1, { tier: "Nit", priority: "should" }) }),
    );
    const section = text.slice(text.indexOf("Probably minor (1)"));
    expect(section).toContain("**Nit** · Track record: no record yet · seed");
    expect(section).not.toContain("Should");
  });

  test("the eight-row collapse counts only the main rows, and the heading counts minor rows too", () => {
    const eight = body(makeView({ findings: { consider: consider(8) }, minor: minorRows(5) }));
    expect(eight).toContain("### To consider (13)");
    const nine = body(makeView({ findings: { consider: consider(9) }, minor: minorRows(1) }));
    expect(nine).toContain("<summary>To consider (10)</summary>");
  });

  test("only minor rows: the section stands under a To consider heading that counts them, as the glance line does", () => {
    const text = body(makeView({ findings: { consider: [] }, minor: minorRows(2) }));
    expect(text).toContain("### To consider (2)");
    expect(text).not.toContain("To consider (0)");
    expect(text).toContain("Probably minor (2)");
  });

  test("the glance count still adds every finding, minor ones included", () => {
    const text = body(makeView({ findings: { consider: consider(2) }, minor: minorRows(3) }));
    expect(text).toContain("5 to consider");
  });

  test("the 422 body lists them in the section with the same paragraph and does not repeat them in the details", () => {
    const view = refusedView(
      makeView({ findings: { consider: consider(1, { body: "main body" }) }, minor: minorRows(2, { body: "Only this.\n\nNot this." }) }),
    );
    const text = body(view);
    expect(text).toContain("<summary>Details of each finding (1)</summary>");
    expect(text.match(/Only this\./g)).toHaveLength(2);
    expect(text).not.toContain("Not this.");
    const details = text.slice(text.indexOf("Details of each finding"));
    expect(details).not.toContain("Minor 1");
  });

  test("a minor row has no thread, so no details entry in the normal body either", () => {
    const text = body(makeView({ findings: { consider: consider(1) }, minor: minorRows(1) }));
    expect(text).not.toContain("Details of findings with no thread");
  });
});

describe("size fitting of Probably minor (AC12)", () => {
  const long = Array.from({ length: 80 }, () => "word").join(" ");
  const view = () =>
    makeView({
      findings: { consider: consider(3, { body: long }) },
      minor: minorRows(6, { body: `${long}\n\nmore`, priority: "should" }),
    });
  const whole = body(view()).length;
  const lines = (text: string) => text.slice(text.indexOf("Probably minor"));

  test("first the rows lose their paragraph and Track record and become one line each", () => {
    let found = "";
    for (let limit = whole - 1; limit > 0 && !found; limit--) {
      const text = renderReviewBody(view(), limit);
      if (text.length <= limit && text.includes("Probably minor (6)") && !text.includes("Track record")) found = text;
    }
    expect(found).not.toBe("");
    const section = lines(found);
    for (let i = 1; i <= 6; i++) expect(section).toContain(`Minor ${i}`);
    expect(section).toContain("Should");
    expect(section).not.toContain("word word");
    for (let i = 1; i <= 3; i++) expect(found).toContain(`Main ${i}`);
    expect(found).toMatch(/^- \[?`?minor0\.ts:1.* · Minor 1 · Should$/m);
  });

  test("then they shrink to a count that names the result JSON, before any main row is touched", () => {
    let found = "";
    for (let limit = whole - 1; limit > 0 && !found; limit--) {
      const text = renderReviewBody(view(), limit);
      if (text.length <= limit && !text.includes("Minor 1") && text.includes("Main 3")) found = text;
    }
    expect(found).not.toBe("");
    expect(found).toMatch(/6 more probably minor[^\n]*result JSON/);
    for (let i = 1; i <= 3; i++) expect(found).toContain(`Main ${i}`);
  });

  test("in the 422 body the one-line rows keep their numbers, after the main rows", () => {
    const refused = () => refusedView(view());
    const full = body(refused()).length;
    let found = "";
    for (let limit = full - 1; limit > 0 && !found; limit--) {
      const text = renderReviewBody(refused(), limit);
      if (text.length <= limit && text.includes("Probably minor (6)") && !text.includes("Track record")) found = text;
    }
    expect(found).not.toBe("");
    expect(found).toMatch(/^- 4\. \[?`?minor0\.ts:1.* · Minor 1 · Should$/m);
    expect(found).toMatch(/^- 9\. \[?`?minor5\.ts:6.* · Minor 6 · Should$/m);
  });

  test("a body that already fits is left whole", () => {
    const text = renderReviewBody(view(), whole);
    expect(text).toBe(body(view()));
    expect(text).toContain("Track record");
  });
});

describe("the ranker off: output is today's (AC3 byte-identity)", () => {
  const input = (): ViewInput =>
    Object.values(scenarios).find((i) => i.output.findings.some((f) => f.severity === "consider")) as ViewInput;

  test("buildView adds no minor field and lists the Consider rows in the order the model wrote", () => {
    const i = input();
    const view = buildView(i);
    expect("minor" in view).toBe(false);
    const written = i.output.findings.filter((f) => f.severity === "consider").map((f) => f.title);
    expect(view.findings.consider.map((r) => r.title)).toEqual(written);
  });

  test("every scenario renders to the golden written before this layer, with or without an empty minor list", () => {
    for (const [name, i] of Object.entries(scenarios)) {
      const golden = readFileSync(join(import.meta.dir, "fixtures", `${name}.md`), "utf8");
      const view = buildView(i);
      expect(renderReviewBody(view, 60_000)).toBe(golden);
      expect(renderReviewBody({ ...view, minor: [] }, 60_000)).toBe(golden);
    }
  });

  test("an empty minor list renders as a view without one at the size limits that cut the body", () => {
    const view = buildView(input());
    for (const limit of [4000, 2500]) {
      expect(renderReviewBody({ ...view, minor: [] }, limit)).toBe(renderReviewBody(view, limit));
    }
    expect(renderReviewBody(view)).not.toContain("Probably minor");
  });
});

describe("buildView with the ranker's section", () => {
  const ranker = (behaves: number, importance: number, section: FindingRanker["section"]): FindingRanker => ({
    name: "jev",
    model: "jev-1",
    prompt: "nf1",
    rule: "r2",
    behaves,
    importance,
    section,
  });
  const f = (title: string, extra: Record<string, unknown>) => ({
    path: "src/a.ts",
    line: 3,
    severity: "consider" as const,
    topic: "bug" as const,
    confidence: "medium" as const,
    title,
    body: "a body",
    anchor: "diff" as const,
    ...extra,
  });
  const make = (findings: ReturnType<typeof f>[]): ViewInput =>
    ({
      output: { files_reviewed: ["src/a.ts"], files_skipped: [], findings, thread_replies: [], summary: "" },
      files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
      headSha: SHA,
      since: null,
      scoped: false,
      footer: { costLine: "<sub>m</sub>", markers: [] },
    }) as unknown as ViewInput;

  test("main rows come in the rule's order, unscored ones last, and the minor ones go to their own list with no thread", () => {
    const view = buildView(
      make([
        f("unscored", {}),
        f("low", { ranker: ranker(1, 1, "minor") }),
        f("mid", { ranker: ranker(3, 3, "main") }),
        f("top", { ranker: ranker(4, 4, "main") }),
      ]),
    );
    expect(view.findings.consider.map((r) => r.title)).toEqual(["top", "mid", "unscored"]);
    expect(view.minor?.map((r) => r.title)).toEqual(["low"]);
    expect(view.minor?.[0]).toMatchObject({ inlineThread: false, outsideDiff: false });
  });

  test("a minor finding on a diff line has no thread and is not outside the diff, while a main one on that line has a thread", () => {
    const view = buildView(make([f("low", { ranker: ranker(1, 1, "minor") }), f("kept", { ranker: ranker(4, 4, "main") })]));
    expect(view.minor).toHaveLength(1);
    expect(view.minor?.[0]).toMatchObject({ title: "low", line: 3, inlineThread: false, outsideDiff: false });
    expect(view.findings.consider[0]).toMatchObject({ title: "kept", inlineThread: true, outsideDiff: false });
  });

  test("buildReview opens no inline comment for a minor finding on a diff line and counts it in the body", () => {
    const { output, files } = make([f("low", { ranker: ranker(1, 1, "minor") }), f("kept", { ranker: ranker(4, 4, "main") })]);
    const built = buildReview({
      output,
      files: files.map((x) => ({ ...x, patch: "@@ -0,0 +1,5 @@\n+a\n+b\n+c\n+d\n+e" })),
      headSha: SHA,
      since: null,
      scoped: false,
      costUsd: 0,
      modelLabel: "m",
    });
    expect(built.comments).toHaveLength(1);
    expect(built.comments[0]?.body).toContain("kept");
    expect(built.state?.findings.by_placement).toMatchObject({ inline: 1, outside_diff: 0, body: 1 });
  });

  test("the section comes from the stored field, not from a threshold the renderer knows", () => {
    const view = buildView(make([f("a", { ranker: ranker(4, 4, "minor") }), f("b", { ranker: ranker(0, 0, "main") })]));
    expect(view.minor?.map((r) => r.title)).toEqual(["a"]);
    expect(view.findings.consider.map((r) => r.title)).toEqual(["b"]);
  });

  test("a ranked review with every finding main has no minor list", () => {
    const view = buildView(make([f("a", { ranker: ranker(4, 4, "main") })]));
    expect(view.minor ?? []).toEqual([]);
  });
});
