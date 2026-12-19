import { describe, expect, test } from "bun:test";
import type { ReviewFile } from "../engine";
import { EXPERIMENTAL_QUESTIONS, OBLIGATION_QUESTIONS, QUESTIONS, renderDataPathQuestions, selectQuestions } from "./index";

const file = (filename: string, ...added: string[]): ReviewFile => ({
  filename,
  additions: added.length,
  deletions: 0,
  patch: `@@ -0,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}`,
});

const ids = (files: ReviewFile[]) => selectQuestions(files).map((q) => q.id);

describe("the registry", () => {
  test("holds the seven questions once each, in a fixed order", () => {
    expect(QUESTIONS.map((q) => q.id)).toEqual([
      "destructive-step",
      "read-error-as-empty",
      "overlapping-calls",
      "bounded-wait",
      "stale-write-back",
      "secret-redaction",
      "log-error-return-success",
    ]);
  });

  test("every question has a title, at most 120 words of text, and no markdown heading", () => {
    for (const q of QUESTIONS) {
      expect(q.title.trim()).not.toBe("");
      expect(q.title).not.toContain("\n");
      expect(q.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
      expect(q.text).not.toMatch(/^#/m);
    }
  });
});

describe("selectQuestions", () => {
  test("selects nothing for a batch whose added lines show no pattern", () => {
    expect(ids([file("src/a.ts", "export const a = 1;"), file("README.md", "rm -rf build")])).toEqual([]);
    expect(ids([])).toEqual([]);
  });

  test("selects the question whose pattern a file's added lines show", () => {
    expect(ids([file("src/main/heal.ts", "  unlinkSync(source);")])).toEqual(["destructive-step"]);
  });

  test("a file with no patch selects nothing", () => {
    expect(ids([{ filename: "src/heal.ts", additions: 900, deletions: 0 }])).toEqual([]);
  });

  test("only added lines count: a removed or unchanged line never selects", () => {
    const f: ReviewFile = {
      filename: "src/main/heal.ts",
      additions: 1,
      deletions: 1,
      patch: "@@ -1,2 +1,2 @@\n-  unlinkSync(source);\n   unlinkSync(other);\n+  const x = 1;",
    };
    expect(ids([f])).toEqual([]);
  });

  test("lists a question once however many files show it, in registry order", () => {
    const heal = file("src/main/heal.ts", "  unlinkSync(source);");
    const wait = file("src/main/probe.ts", "const PROBE_TIMEOUT_MS = 2000;");
    const again = file("src/main/other.ts", "  rmSync(path);");
    expect(ids([wait, heal, again])).toEqual(["destructive-step", "bounded-wait"]);
    expect(ids([again, heal, wait])).toEqual(["destructive-step", "bounded-wait"]);
  });

  test("every question can be selected by a batch (the trigger is wired, not just exported)", () => {
    const shown: Record<string, ReviewFile> = {
      "destructive-step": file("src/main/a.ts", "  unlinkSync(source);"),
      "read-error-as-empty": file(
        "src/main/b.ts",
        "async function open() {",
        "  try {",
        "    return JSON.parse(await readFile(path, 'utf8'));",
        "  } catch {",
        "    return {};",
        "  }",
        "}",
        "async function save(x) { await writeFile(path, JSON.stringify(x)); }",
      ),
      "overlapping-calls": file("src/main/c.ts", "  const v = await load();", "  this.cache.set(key, v);"),
      "bounded-wait": file("src/main/d.ts", "const PROBE_TIMEOUT_MS = 2000;"),
      "stale-write-back": file("src/main/e.ts", "  await writeIdentity(dir, pendingName);"),
      "secret-redaction": file("src/main/f.py", "SECRETS = re.compile(r'(whsec_)[A-Za-z0-9+/=_-]{32,}')"),
      "log-error-return-success": file("src/main/f.ts", '  logger.error("init failed", err);', "  return true;"),
    };
    for (const [id, f] of Object.entries(shown)) expect(ids([f])).toContain(id);
  });
});

describe("renderDataPathQuestions", () => {
  test("is empty for no question and lists title and text for each selected one", () => {
    expect(renderDataPathQuestions([])).toBe("");
    const text = renderDataPathQuestions(QUESTIONS.slice(0, 2));
    expect(text.startsWith("\n\n## Risks this part's added lines show\n")).toBe(true);
    for (const q of QUESTIONS.slice(0, 2)) expect(text).toContain(`### ${q.title}\n\n${q.text}`);
    expect(text).not.toContain(QUESTIONS[2]!.title);
    expect(text).toContain("`contracts`");
    expect(text).toContain("finding");
  });
});

describe("the questions behind WACHIMAN_EXP_OBLIGATIONS", () => {
  const shown: Record<string, ReviewFile> = {
    "effective-configuration": file("src/main/g.ts", '  const effectiveMode = opts.mode ?? "fast";', "  config.mode = effectiveMode;"),
    "outcome-accounting": file("src/main/h.go", "  usedSlots--", "  return cfg.reject(ctx)"),
    "snapshot-freshness": file("src/main/i.go", '  if !run.AutoDeliver && run.Status != "cancelled" {', "    continue", "  }"),
    "error-channel-preservation": file(
      "src/main/j.ts",
      "  } catch (err) {",
      "    span.recordException(err);",
      '    throw new AppError("failed", { cause: err });',
      "  }",
    ),
  };

  test("are four, in a fixed order, apart from the registered and the experimental ones, and none escalates", () => {
    expect(OBLIGATION_QUESTIONS.map((q) => q.id)).toEqual([
      "effective-configuration",
      "outcome-accounting",
      "snapshot-freshness",
      "error-channel-preservation",
    ]);
    const others = [...QUESTIONS, ...EXPERIMENTAL_QUESTIONS].map((q) => q.id);
    for (const q of OBLIGATION_QUESTIONS) {
      expect(others).not.toContain(q.id);
      expect(q.escalates).toBe(false);
      expect(q.title).not.toContain("\n");
      expect(q.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
      expect(q.text).not.toMatch(/^#/m);
    }
  });

  test("off, none is selected even when its pattern is shown; on, each is, after the registered ones", () => {
    for (const [id, f] of Object.entries(shown)) {
      expect(ids([f])).not.toContain(id);
      expect(selectQuestions([f], true).map((q) => q.id)).not.toContain(id);
      expect(selectQuestions([f], false, true).map((q) => q.id)).toContain(id);
    }
    const both = selectQuestions(
      [shown["outcome-accounting"]!, file("src/main/f.py", "SECRETS = re.compile(r'(whsec_)[A-Za-z0-9+/=_-]{32,}')")],
      false,
      true,
    );
    expect(both.map((q) => q.id)).toEqual(["secret-redaction", "outcome-accounting"]);
  });
});
