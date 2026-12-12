import { describe, expect, test } from "bun:test";
import type { ContextGraph, SymbolFact } from "../context-graph/build";
import { fileKind, type ReviewFile } from "../engine";
import { buildDirectTaskPlan } from "./direct";
import { scopedDiffForTask, type SquadFraming } from "./prompts";
import { runLeadSquad } from "./run";

const file = (filename: string, added: string[]): ReviewFile => ({
  filename,
  additions: added.length,
  deletions: 0,
  patch: `@@ -1,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}`,
});

const sym = (over: Partial<SymbolFact>): SymbolFact =>
  ({
    file: "src/version_refresh.go",
    startLine: 297,
    endLine: 322,
    name: "RetryVersionMoves",
    kind: "method",
    container: "Manager",
    signature: "func (m *Manager) RetryVersionMoves()",
    changedLines: [319],
    wholesale: false,
    provenance: "ast",
    receiver: null,
    uses: [],
    usesOmitted: 0,
    ambiguous: [],
    callers: { total: 0, shown: [], commonName: null },
    tests: [],
    hop2: [],
    stateWriters: [],
    siblingCallers: [],
    ...over,
  }) as SymbolFact;

const graphOf = (...symbols: SymbolFact[]): ContextGraph => ({
  head: null,
  pr: null,
  symbols,
  symbolsOmitted: 0,
  omittedFiles: [],
  removed: [],
  notes: [],
});

describe("buildDirectTaskPlan", () => {
  test("pins guard-asymmetric sibling callers as settle tasks and bypasses Lead when no open contracts exist", () => {
    const graph = graphOf(
      sym({
        siblingCallers: [
          {
            callee: "completeVersionMove",
            file: "src/version_refresh.go",
            line: 109,
            enclosingName: "refreshStaleChat",
            contextLines: ["if m.HasLiveChatController(id) {", "  m.completeVersionMove(id)"],
            guardAsymmetry: true,
          },
        ],
      }),
    );
    const plan = buildDirectTaskPlan({
      tier: "exhaustive",
      files: [file("src/version_refresh.go", ["m.completeVersionMove(id)"])],
      graph,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 3,
    });
    expect(plan.bypassLead).toBe(true);
    expect(plan.pinned).toHaveLength(1);
    expect(plan.tasks[0]).toMatchObject({
      playbook: "settle",
      start: "src/version_refresh.go:319",
      other_side: "src/version_refresh.go:109",
    });
  });

  test("synthesizes a spec task for parser/regex code without bypassing the intelligent Lead", () => {
    const plan = buildDirectTaskPlan({
      tier: "standard",
      files: [file("src/composerLinks.ts", ["const INLINE = /`[^`\\n]+`/g;"])],
      graph: undefined,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 2,
    });
    expect(plan.bypassLead).toBe(false);
    expect(plan.pinned).toHaveLength(0);
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0]!.playbook).toBe("spec");
    expect(plan.tasks[0]!.start).toBe("src/composerLinks.ts:1");
  });

  test("synthesizes a between task for await followed by destructive call without bypassing the intelligent Lead", () => {
    const plan = buildDirectTaskPlan({
      tier: "standard",
      files: [
        file("src/environmentActions.ts", [
          "const host = await currentHost(opened);",
          "await unpairFromServer(host);",
          "await removeHost(host.id);",
        ]),
      ],
      graph: undefined,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 2,
    });
    expect(plan.bypassLead).toBe(false);
    expect(plan.pinned).toHaveLength(0);
    expect(plan.tasks[0]).toMatchObject({
      playbook: "between",
      start: "src/environmentActions.ts:1",
      other_side: "src/environmentActions.ts:3",
    });
  });

  test("async-gap task cites the destructive call after await and keeps line numbers accurate after ++ lines", () => {
    const plan = buildDirectTaskPlan({
      tier: "standard",
      files: [file("src/order.ts", ["++counter;", "deleteBefore(a);", "const host = await currentHost(opened);", "clearAfter(host.id);"])],
      graph: undefined,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 2,
    });
    expect(plan.tasks[0]).toMatchObject({
      playbook: "between",
      start: "src/order.ts:3",
      other_side: "src/order.ts:4",
    });

    // Added `++i;` before a regex must not shift `firstAddedLine` off by one.
    const regexPlan = buildDirectTaskPlan({
      tier: "standard",
      files: [file("src/parse.ts", ["++i;", "const m = s.match(/foo/);"])],
      graph: undefined,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 2,
    });
    expect(regexPlan.tasks[0]!.start).toBe("src/parse.ts:2");
  });

  test("pins unheld receiver lock on a shared mutated field and bypasses Lead when no open contracts exist", () => {
    const graph = graphOf(
      sym({
        receiver: {
          name: "Manager",
          kind: "struct",
          file: "src/version_refresh.go",
          startLine: 10,
          endLine: 20,
          fields: [
            {
              name: "mu",
              typeText: "sync.Mutex",
              line: 11,
              lock: {
                heldBy: [{ method: "Update", line: 40 }],
                changedHolds: null,
                changedUses: ["pending"],
                provenance: "ast",
              },
            },
          ],
          fieldsOmitted: 0,
          provenance: "ast",
        },
      }),
    );
    const plan = buildDirectTaskPlan({
      tier: "exhaustive",
      files: [file("src/version_refresh.go", ["m.pending[id] = true"])],
      graph,
      contracts: [],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 3,
    });
    expect(plan.bypassLead).toBe(true);
    expect(plan.pinned).toHaveLength(1);
    expect(plan.tasks[0]).toMatchObject({
      playbook: "between",
      start: "src/version_refresh.go:319",
      other_side: "src/version_refresh.go:40",
    });
  });

  test("keeps Lead active when open contracts or severe unproven claims exist, while still pinning guard asymmetry", () => {
    const graph = graphOf(
      sym({
        siblingCallers: [
          {
            callee: "completeVersionMove",
            file: "src/version_refresh.go",
            line: 109,
            enclosingName: "refreshStaleChat",
            contextLines: ["if m.HasLiveChatController(id) {", "  m.completeVersionMove(id)"],
            guardAsymmetry: true,
          },
        ],
      }),
    );
    const plan = buildDirectTaskPlan({
      tier: "exhaustive",
      files: [file("src/version_refresh.go", ["m.completeVersionMove(id)"])],
      graph,
      contracts: [{ action: "move", location: "src/version_refresh.go:319", status: "open", evidence: [] }],
      unproven: [],
      kindOf: fileKind,
      maxTasks: 3,
    });
    expect(plan.bypassLead).toBe(false);
    expect(plan.pinned).toHaveLength(1);
  });
});

describe("scopedDiffForTask and direct dispatch in runLeadSquad", () => {
  test("scopes specialist diff to task files instead of sending unrelated files", () => {
    const framing: SquadFraming = {
      describe: "PR #1",
      headSha: "abc",
      everyFile: "- src/a.ts\n- src/b.ts\n- src/huge.ts",
      diff: "FULL DIFF WITH HUGE UNRELATED FILE",
      fileDiffs: new Map([
        ["src/a.ts", "### src/a.ts\n1 +const a = 1;"],
        ["src/b.ts", "### src/b.ts\n2 +const b = 2;"],
        ["src/huge.ts", "### src/huge.ts\n" + "x".repeat(30_000)],
      ]),
      dir: "/run",
    };
    const scoped = scopedDiffForTask(framing, {
      start: "src/a.ts:1",
      other_side: "src/b.ts:2",
      question: "q",
      hypothesis: "h",
      playbook: "between",
      open_also: [],
    });
    expect(scoped).toContain("src/a.ts");
    expect(scoped).toContain("src/b.ts");
    expect(scoped).not.toContain("src/huge.ts");
  });

  test("bypasses Lead LLM call completely ($0 routing) when bypassLead is true", async () => {
    const labels: string[] = [];
    const res = await runLeadSquad({
      tier: "standard",
      signals: ["parser or pattern code in src/a.ts"],
      framing: {
        describe: "PR #1",
        headSha: "abc",
        everyFile: "- src/a.ts",
        diff: "### src/a.ts",
        dir: "/run",
      },
      findings: [],
      contracts: [],
      headDir: "/head",
      lineCounter: (p) => (p === "src/a.ts" ? 20 : null),
      budgetUsd: 3,
      callBudgetUsd: 1,
      minCallUsd: 0.05,
      maxTasks: 2,
      bypassLead: true,
      directTasks: [
        {
          start: "src/a.ts:5",
          other_side: "src/a.ts:5",
          question: "Check double backtick handling",
          hypothesis: "Regex stops at single backtick",
          playbook: "spec",
          open_also: [],
        },
      ],
      source: { provider: "fake", model: "fake-model" },
      log: () => {},
      warn: () => {},
      call: async (req) => {
        labels.push(req.label);
        return {
          ok: true,
          value: {
            structuredOutput: {
              verdict: "breaks",
              severity: "fix",
              title: "Double backtick breaks inline code",
              location: "src/a.ts:5",
              steps: ["src/a.ts:5 matches single backtick inside double backtick"],
              summary: "Violates CommonMark §6.1.",
            },
            costUsd: 0.12,
            turns: 4,
            durationMs: 100,
            terminalReason: "success",
            isError: false,
            raw: {},
            usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          },
        };
      },
    });
    expect(labels).toEqual(["specialist 1"]);
    expect(res.calls).toBe(1);
    expect(res.breaks).toBe(1);
    expect(res.findings[0]!.title).toBe("Double backtick breaks inline code");
  });
});
