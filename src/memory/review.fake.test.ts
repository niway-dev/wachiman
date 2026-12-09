import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewChange, reviewOptionsOf, type CoreDeps, type ReviewInput, type ReviewOptions, type ReviewOutput } from "../engine";
import { toResultV1 } from "../formats";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "../providers/types";
import { validate } from "../../test/support/json-schema";
import { parseRepoSettings } from "../repo-settings";
import { newCandidate, renderEntry } from "./candidates";
import { entryId } from "./entries";
import { loadMemory, type MemorySource } from "./load";
import { explicitConfig } from "../test-config";

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const structuredOutput: ReviewOutput = {
      files_reviewed: ["src/a.ts"],
      files_skipped: [],
      findings: [],
      thread_replies: [],
      summary: "Looks fine.",
    };
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput };
  }
}

const ROOT = join(import.meta.dir, "..", "..");
const resultSchema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

function branchInput(): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "memory-head-"));
  mkdirSync(join(headDir, "src"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\nexport const e = 5;\n");
  return { ...structuredClone(branchFixture), headDir };
}

const deps = (provider: FakeProvider): CoreDeps => ({
  provider,
  log: () => {},
  warn: () => {},
  lineCounter: undefined,
  sleep: () => {},
  rateLimitBackoffMs: 0,
  git: undefined,
  now: undefined,
  costs: undefined,
  engineVersion: undefined,
});
const options = (over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  ...reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "0" }), 5),
  ...over,
});

const INDEX = "# Memory\n\n| Glob | File |\n| --- | --- |\n| `src/**` | `src.md` |\n";
const source = (files: Record<string, string>, settings?: string): MemorySource => ({
  list: () => Object.keys(files),
  read: (n) => files[n] ?? null,
  settings: () => (settings === undefined ? undefined : parseRepoSettings(settings)),
});
const REV = "b".repeat(40);

describe("a review with repository memory (layer 1: loaded, selected, budgeted, recorded)", () => {
  test("with no memory the result has no memory field and validates against the schema", async () => {
    const provider = new FakeProvider();
    const result = await reviewChange(branchInput(), options(), deps(provider));
    expect("memory" in result).toBe(false);
    expect(result.summary).toBe("Looks fine.");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("loaded memory changes neither the prompt nor the summary, and the record names the revision and the files", async () => {
    const plain = new FakeProvider();
    const plainResult = await reviewChange(branchInput(), options(), deps(plain));
    const withMemory = new FakeProvider();
    const memory = loadMemory(source({ "index.md": INDEX, "src.md": "rule\n" }), REV, ["src/a.ts"], () => {})!;
    const result = await reviewChange(branchInput(), options({ memory }), deps(withMemory));

    const prompts = (p: FakeProvider) =>
      p.requests.map((r) =>
        requestPromptText(r)
          .replace(/memory-head-\w+/g, "H")
          .replace(/wachiman-review-\w+/g, "R"),
      );
    expect(prompts(withMemory)).toEqual(prompts(plain));
    expect(result.summary).toBe(plainResult.summary);
    expect(result.memory).toEqual({
      revision: REV,
      files: [
        { path: ".wachiman/memory/index.md", lines: 5 },
        { path: ".wachiman/memory/src.md", lines: 1 },
      ],
      leftOut: [],
      overBudget: false,
      indexOverBudget: false,
      budget: { maxIndexLines: 150, maxLoadedLines: 400, loadedLines: 6 },
      conventions: { loaded: 0, inScope: 0 },
    });
    expect(result.memory).not.toHaveProperty("entries");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    expect("memory" in toResultV1(result)).toBe(false);
  });

  test("over budget, the summary says so and names the files left out; the record says it too", async () => {
    const big = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const memory = loadMemory(
      source({ "index.md": INDEX, "src.md": big }, "memory:\n  max_loaded_lines: 20\n"),
      REV,
      ["src/a.ts"],
      () => {},
    )!;
    const result = await reviewChange(branchInput(), options({ memory }), deps(new FakeProvider()));
    expect(result.memory?.overBudget).toBe(true);
    expect(result.memory?.leftOut).toEqual([".wachiman/memory/src.md"]);
    expect(result.summary).toStartWith("Looks fine.\n\n");
    expect(result.summary).toContain("Memory over budget");
    expect(result.summary).toContain(".wachiman/memory/src.md");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });
});

describe("conventions reach the prompt only in scope of the reviewed files (AC1, AC2)", () => {
  const entryText = (scope: string, rule: string) =>
    renderEntry(
      newCandidate(
        { kind: "convention", scope, rule, why: "Because." },
        { date: "2026-12-01", source: "instruction", pr: 1, agent: false },
        "2026-12-01",
      ),
    );
  const memoryOf = (...scopes: string[]) =>
    loadMemory(
      source({ "index.md": `# Memory\n\n${scopes.map((s) => entryText(s, `Rule for ${s}`)).join("\n")}` }),
      REV,
      ["src/a.ts"],
      () => {},
    )!;

  test("the prompt carries the convention the reviewed files reach, the record and the summary say n of m", async () => {
    const provider = new FakeProvider();
    const result = await reviewChange(branchInput(), options({ memory: memoryOf("src/**", "docs/**") }), deps(provider));
    const prompt = provider.requests.map((r) => r.prompt).join("\n");
    expect(prompt).toContain("Rule for src/**");
    expect(prompt).not.toContain("Rule for docs/**");
    expect(result.memory?.conventions).toEqual({ loaded: 2, inScope: 1 });
    expect(result.summary).toContain("ℹ️ **Memory**: 1 of 2 conventions in scope for the reviewed files.");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("with every convention in scope the summary says nothing about scope and the record still counts", async () => {
    const provider = new FakeProvider();
    const result = await reviewChange(branchInput(), options({ memory: memoryOf("src/**", "**") }), deps(provider));
    expect(result.memory?.conventions).toEqual({ loaded: 2, inScope: 2 });
    expect(result.summary).toBe("Looks fine.");
  });

  test("no convention in scope renders no learned-conventions section", async () => {
    const provider = new FakeProvider();
    await reviewChange(branchInput(), options({ memory: memoryOf("docs/**") }), deps(provider));
    expect(provider.requests.map((r) => r.prompt).join("\n")).not.toContain("Learned conventions");
  });
});

describe("invariants reach the patrol and K9 prompts in scope and change nothing without them", () => {
  const entryText = (kind: "convention" | "invariant", scope: string, rule: string) => {
    const fields = { kind, scope, rule, why: "Because.", ...(kind === "invariant" ? { holdsWhile: "src/a.ts" } : {}) };
    return `### ${entryId(fields)} ${rule}\n\n- kind: ${kind}\n- scope: ${scope}\n- rule: ${rule}\n- why: Because.\n${kind === "invariant" ? "- holds while: src/a.ts\n" : ""}- evidence:\n  - 2026-12-01 instruction\n- added: 2026-12-01\n`;
  };
  const memoryOf = (...texts: string[]) =>
    loadMemory(source({ "index.md": `# Memory\n\n${texts.join("\n")}` }), REV, ["src/a.ts"], () => {})!;
  const isK9 = (r: ProviderRequest) => requestPromptText(r).includes("## Your only task:");
  const HEADING = '## Repository invariants (violations are bugs, severity "fix" or higher)';

  test("the in-scope invariant is in the patrol prompt and in every K9 prompt; an out-of-scope one is in none", async () => {
    const provider = new FakeProvider();
    const memory = memoryOf(
      entryText("invariant", "src/**", "Call releaseLock() after takeLock()."),
      entryText("invariant", "docs/**", "Never mention docsOnlyRule."),
    );
    await reviewChange(branchInput(), options({ memory, lenses: "all" }), deps(provider));
    const prompts = provider.requests.map((r) => requestPromptText(r));
    const k9 = prompts.filter((p) => p.includes("## Your only task:"));
    const patrol = prompts.filter((p) => !p.includes("## Your only task:"));
    expect(patrol).toHaveLength(1);
    expect(k9.length).toBeGreaterThan(0);
    for (const prompt of [...patrol, ...k9]) {
      expect(prompt).toContain(HEADING);
      expect(prompt).toContain("Call releaseLock() after takeLock().");
      expect(prompt).not.toContain("docsOnlyRule");
    }
    expect(provider.requests.filter(isK9).length).toBe(k9.length);
  });

  test("no invariant in scope emits no section, and the prompt is byte-identical to a review with no memory", async () => {
    const plain = new FakeProvider();
    await reviewChange(branchInput(), options({ lenses: "all" }), deps(plain));
    const scoped = new FakeProvider();
    const memory = memoryOf(entryText("invariant", "docs/**", "Never mention docsOnlyRule."));
    await reviewChange(branchInput(), options({ memory, lenses: "all" }), deps(scoped));
    const norm = (p: FakeProvider) =>
      p.requests
        .map((r) =>
          requestPromptText(r)
            .replace(/memory-head-\w+/g, "H")
            .replace(/wachiman-review-\w+/g, "R"),
        )
        .sort();
    expect(norm(scoped)).toEqual(norm(plain));
    expect(norm(scoped).join("\n")).not.toContain("Repository invariants");
  });

  test("an invariant does not count as a convention in the record or the summary", async () => {
    const provider = new FakeProvider();
    const memory = memoryOf(
      entryText("invariant", "src/**", "Call releaseLock() after takeLock()."),
      entryText("convention", "docs/**", "Docs rule."),
    );
    const result = await reviewChange(branchInput(), options({ memory }), deps(provider));
    expect(result.memory?.conventions).toEqual({ loaded: 1, inScope: 0 });
    expect(provider.requests.map((r) => requestPromptText(r)).join("\n")).toContain(HEADING);
  });

  test("an invariant never mutes a finding: no matching call is made and the finding is posted", async () => {
    const provider = new FakeProvider();
    const noisy = {
      async run(request: ProviderRequest) {
        const base = await provider.run(request);
        return {
          ...base,
          structuredOutput: {
            ...(base.structuredOutput as ReviewOutput),
            findings: [
              {
                path: "src/a.ts",
                line: 1,
                severity: "consider",
                topic: "bug",
                title: "Lock leaks",
                body: "takeLock() is never released.",
                confidence: "high",
              },
            ],
          },
        };
      },
    };
    const wrapped = Object.assign(Object.create(provider), noisy) as FakeProvider;
    const memory = memoryOf(entryText("invariant", "src/**", "Call releaseLock() after takeLock()."));
    const result = await reviewChange(branchInput(), options({ memory }), deps(wrapped));
    expect(result.muted ?? []).toEqual([]);
    expect(result.findings.map((f) => f.title)).toEqual(["Lock leaks"]);
    // One review call; an exception would have added a matching call.
    expect(provider.requests.length).toBe(1);
  });
  test("the record and the summary count invariants on their own, and only when the memory holds one", async () => {
    const provider = new FakeProvider();
    const memory = memoryOf(
      entryText("invariant", "src/**", "Call releaseLock() after takeLock()."),
      entryText("invariant", "docs/**", "Never mention docsOnlyRule."),
    );
    const result = await reviewChange(branchInput(), options({ memory }), deps(provider));
    expect(result.memory?.invariants).toEqual({ loaded: 2, inScope: 1 });
    expect(result.summary).toContain("1 of 2 invariants in scope for the reviewed files.");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);

    const none = await reviewChange(
      branchInput(),
      options({ memory: memoryOf(entryText("convention", "src/**", "Docs rule.")) }),
      deps(new FakeProvider()),
    );
    expect(none.memory).toBeDefined();
    expect("invariants" in (none.memory ?? {})).toBe(false);
  });

  test("an own prompt, instead of patrol or beside it, receives the in-scope invariants too", async () => {
    const own = (runs: "instead" | "beside") => ({
      file: "docs/review.md",
      runs,
      text: "Look for broken locking.",
      readFrom: { kind: "working-tree" } as never,
    });
    for (const runs of ["instead", "beside"] as const) {
      const provider = new FakeProvider();
      const memory = memoryOf(entryText("invariant", "src/**", "Call releaseLock() after takeLock()."));
      await reviewChange({ ...branchInput(), ownPrompt: own(runs) }, options({ memory }), deps(provider));
      const prompts = provider.requests.map((r) => requestPromptText(r));
      const ownCalls = prompts.filter((p) => p.includes("Look for broken locking."));
      expect(ownCalls.length).toBeGreaterThan(0);
      for (const prompt of ownCalls) {
        expect(prompt).toContain(HEADING);
        expect(prompt).toContain("Call releaseLock() after takeLock().");
      }
    }
  });
});
