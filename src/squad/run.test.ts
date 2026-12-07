import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEVERITY } from "../engine";
import { strictSchema } from "../providers/codex";
import type { ProviderResult } from "../providers/types";
import {
  LEAD_MAX_TURNS,
  LEAD_SCHEMA,
  MAX_TASKS,
  SPECIALIST_SCHEMA,
  SPECIALIST_SEVERITIES,
  buildLeadPrompt,
  buildSpecialistPrompt,
  squadPrefix,
  type LeadTask,
  type SpecialistAnswer,
} from "./prompts";
import { runLeadSquad, type LeadSquadInput, type SquadCall } from "./run";

let headDir: string;
beforeAll(() => {
  headDir = mkdtempSync(join(tmpdir(), "squad-head-"));
  mkdirSync(join(headDir, "src"));
  writeFileSync(join(headDir, "src/changed.ts"), "a\nb\nc\nd\ne\n");
  // Not in the diff: the squad may still cite it.
  writeFileSync(join(headDir, "src/untouched.ts"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
});
afterAll(() => {
  rmSync(headDir, { recursive: true, force: true });
});

const task = (over: Partial<LeadTask> = {}): LeadTask => ({
  start: "src/changed.ts:2",
  other_side: "src/untouched.ts:7",
  question: "Does the reader still see the old value?",
  hypothesis: "1. write at changed.ts:2, 2. read at untouched.ts:7 before the flush",
  open_also: [],
  ...over,
});

const answer = (over: Partial<SpecialistAnswer> = {}): SpecialistAnswer => ({
  verdict: "breaks",
  severity: "fix",
  title: "The reader sees a stale value",
  location: "src/untouched.ts:7",
  steps: ["src/changed.ts:2 writes the value", "src/untouched.ts:7 reads it before the flush"],
  summary: "The read at line 7 happens before the write at line 2 is flushed.",
  ...over,
});

const result = (structuredOutput: unknown, over: Partial<ProviderResult> = {}): ProviderResult => ({
  structuredOutput,
  costUsd: 0.1,
  turns: 3,
  durationMs: 1,
  terminalReason: "success",
  isError: false,
  raw: {},
  usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 },
  ...over,
});

/** A scripted squad: the lead's answer, then one answer per specialist in the order the squad starts them. */
function scripted(lead: unknown, specialists: unknown[]) {
  const requests: Parameters<SquadCall>[0][] = [];
  const call: SquadCall = async (request) => {
    requests.push(request);
    if (request.label === "lead") return { ok: true, value: result(lead) };
    const i = Number(request.label.replace("specialist ", "")) - 1;
    const given = specialists[i];
    if (given instanceof Error) return { ok: false, error: given.message, costUsd: request.budgetUsd };
    return { ok: true, value: result(given) };
  };
  return { call, requests };
}

function run(call: SquadCall, over: Partial<LeadSquadInput> = {}) {
  const logs: string[] = [];
  const warnings: string[] = [];
  const input: LeadSquadInput = {
    signals: ["open contract: the new retry (src/changed.ts:2)"],
    framing: {
      describe: "pull request #7 in o/r",
      headSha: "abc123",
      everyFile: "- src/changed.ts +5 −0",
      graph: "<context-graph>\nrows\n</context-graph>\n",
      diff: "### src/changed.ts",
      dir: "/run",
    },
    findings: [],
    contracts: [],
    headDir,
    budgetUsd: 3,
    callBudgetUsd: 0.75,
    minCallUsd: 0.05,
    maxTasks: 3,
    reviewedFiles: new Set(["src/changed.ts", "src/untouched.ts"]),
    changedFiles: new Set(["src/changed.ts"]),
    call,
    source: { provider: "fake", model: "fake-model" },
    log: (l) => void logs.push(l),
    warn: (l) => void warnings.push(l),
    ...over,
  };
  return runLeadSquad(input).then((r) => ({ ...r, logs, warnings }));
}

describe("the lead squad", () => {
  test("a lead that does not escalate starts no specialist", async () => {
    const { call, requests } = scripted({ escalate: false, reason: "patrol covered the risky paths", tasks: [] }, []);
    const r = await run(call);
    expect(requests.map((q) => q.label)).toEqual(["lead"]);
    expect(r.findings).toEqual([]);
    expect(r.escalated).toBe(false);
    expect(r.calls).toBe(1);
    expect(r.costUsd).toBeCloseTo(0.1);
    expect(r.logs).toEqual([expect.stringContaining("escalated=no")]);
  });

  test("a lead that escalates with no task starts no specialist", async () => {
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: [] }, []);
    expect((await run(call)).escalated).toBe(false);
    expect(requests).toHaveLength(1);
  });

  test("a lead that names tasks while saying it does not escalate is believed", async () => {
    const { call, requests } = scripted({ escalate: false, reason: "r", tasks: [task()] }, []);
    await run(call);
    expect(requests).toHaveLength(1);
  });

  test("the lead is called once, with its own turn limit and the Layer-1 signals in its prompt", async () => {
    const { call, requests } = scripted({ escalate: false, reason: "r", tasks: [] }, []);
    await run(call, {
      signals: ["unheld lock: Get does not hold `mu`"],
      findings: [{ path: "src/a.ts", line: 4, severity: "fix", title: "Leaks the handle" }],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.maxTurns).toBe(LEAD_MAX_TURNS);
    expect(requests[0]!.maxTurns).toBe(10);
    expect(requests[0]!.schema).toBe(LEAD_SCHEMA);
    expect(requests[0]!.prompt).toContain("unheld lock: Get does not hold `mu`");
    expect(requests[0]!.prompt).toContain("src/a.ts:4 [fix] Leaks the handle");
  });

  test("five tasks are cut to three specialists", async () => {
    const five = Array.from({ length: 5 }, (_, i) => task({ question: `question ${i + 1}` }));
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: five }, [
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
    ]);
    const r = await run(call);
    expect(MAX_TASKS).toBe(3);
    expect(requests.map((q) => q.label)).toEqual(["lead", "specialist 1", "specialist 2", "specialist 3"]);
    expect(requests.slice(1).map((q) => q.prompt.includes("question 4") || q.prompt.includes("question 5"))).toEqual([false, false, false]);
    expect(r.specialists).toBe(3);
    expect(r.warnings.join("\n")).toContain("named 5 tasks; only the first 3 run");
  });

  test("the configured limit lowers the cut and cannot raise it past three", async () => {
    const five = Array.from({ length: 5 }, () => task());
    const two = scripted({ escalate: true, reason: "r", tasks: five }, [answer({ verdict: "safe" }), answer({ verdict: "safe" })]);
    expect((await run(two.call, { maxTasks: 2 })).specialists).toBe(2);
    const many = scripted({ escalate: true, reason: "r", tasks: five }, [
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
    ]);
    expect((await run(many.call, { maxTasks: 9 })).specialists).toBe(3);
    expect(two.requests[0]!.prompt).toMatch(/up to\s+2 specialists/);
  });

  test("a task that starts at a file the head does not have is dropped, and a valid one after it still runs", async () => {
    const { call, requests } = scripted(
      { escalate: true, reason: "r", tasks: [task({ start: "src/ghost.ts:3" }), task({ start: `${headDir}/src/changed.ts:1` })] },
      [answer({ verdict: "safe" })],
    );
    const r = await run(call);
    expect(requests.map((q) => q.label)).toEqual(["lead", "specialist 1"]);
    expect(r.warnings.join("\n")).toContain('its start "src/ghost.ts:3" is not a file at the head');
  });

  test("a task that cannot start anywhere starts no specialist", async () => {
    const { call, requests } = scripted(
      { escalate: true, reason: "r", tasks: [task({ start: "../etc/passwd:1" }), task({ start: "" })] },
      [],
    );
    const r = await run(call);
    expect(requests).toHaveLength(1);
    expect(r.escalated).toBe(false);
    expect(r.status).toBe("no valid task");
  });

  test('"safe" and "cannot_tell" add no finding', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task(), task()] }, [
      answer({ verdict: "safe", steps: [] }),
      answer({ verdict: "cannot_tell", steps: [] }),
    ]);
    const r = await run(call);
    expect(r.findings).toEqual([]);
    expect([r.breaks, r.safe, r.cannotTell]).toEqual([0, 1, 1]);
    expect(r.escalated).toBe(true);
  });

  test('"breaks" at a line of a file the diff did not touch is kept, stamped with the specialist as its source', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer()]);
    const r = await run(call);
    expect(r.findings).toEqual([
      {
        path: "src/untouched.ts",
        line: 7,
        severity: "fix",
        topic: "bug",
        confidence: "high",
        title: "The reader sees a stale value",
        body: expect.stringContaining("The read at line 7 happens before the write"),
        sources: [{ call: "squad:specialist", provider: "fake", model: "fake-model" }],
      },
    ]);
    expect(r.findings[0]!.body).toContain(
      "How it breaks:\n1. src/changed.ts:2 writes the value\n2. src/untouched.ts:7 reads it before the flush",
    );
    expect(r.findings[0]!.body).toContain("Question asked: Does the reader still see the old value?");
  });

  test("a location with the checkout's directory in front of it is made relative", async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer({ location: `${headDir}/src/changed.ts:4` })]);
    expect((await run(call)).findings.map((f) => `${f.path}:${f.line}`)).toEqual(["src/changed.ts:4"]);
  });

  test('"breaks" at a location spelled with "./" or a backslash is kept under the path the engine uses', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer({ location: "./src\\untouched.ts:7" })]);
    const r = await run(call);
    expect(r.findings.map((f) => f.path)).toEqual(["src/untouched.ts"]);
  });

  test('"breaks" at a line of a file too large to count is dropped with a warning', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer()]);
    const r = await run(call, { lineCounter: () => Number.MAX_SAFE_INTEGER });
    expect(r.findings).toEqual([]);
    expect(r.breaks).toBe(0);
    expect(r.warnings.join("\n")).toContain('"breaks" at "src/untouched.ts:7", which is not a line of the head');
  });

  test('"breaks" at a file the change touches but the review leaves out of its scope is dropped with a warning', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer()]);
    const r = await run(call, {
      changedFiles: new Set(["src/changed.ts", "src/untouched.ts"]),
      reviewedFiles: new Set(["src/changed.ts"]),
    });
    expect(r.findings).toEqual([]);
    expect(r.breaks).toBe(0);
    expect(r.warnings.join("\n")).toContain("the change touches that this review excludes or leaves out of its scope");
  });

  test('"breaks" at a path that does not exist is dropped with a warning', async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer({ location: "src/ghost.ts:7" })]);
    const r = await run(call);
    expect(r.findings).toEqual([]);
    expect(r.breaks).toBe(0);
    expect(r.warnings.join("\n")).toContain('said "breaks" at "src/ghost.ts:7", which is not a line of the head');
  });

  test('"breaks" at a line past the end of the file, at line 0 or with no line is dropped', async () => {
    for (const location of ["src/changed.ts:6", "src/changed.ts:0", "src/changed.ts", "src/escape/../../x.ts:1", ""]) {
      const { call } = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer({ location })]);
      const r = await run(call);
      expect(r.findings).toEqual([]);
      expect(r.warnings.join("\n")).toContain("which is not a line of the head");
    }
  });

  test("an unknown severity becomes consider, and an empty title falls back to the question", async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task({ question: "Is X still true?" })] }, [
      { ...answer({ title: "  " }), severity: "urgent" },
    ]);
    const r = await run(call);
    expect(r.findings[0]!.severity).toBe("consider");
    expect(r.findings[0]!.title).toBe("Is X still true?");
  });

  test("a specialist that fails, or answers with the wrong shape, is dropped and the others stand", async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task(), task(), task()] }, [
      new Error("spawn failed"),
      { verdict: "maybe" },
      answer(),
    ]);
    const r = await run(call);
    expect(r.findings).toHaveLength(1);
    expect(r.warnings.join("\n")).toContain("specialist 1 failed and is dropped: spawn failed");
    expect(r.warnings.join("\n")).toContain("specialist 2 returned no usable output");
    // The failed call counts at its cap, as every failed call does.
    expect(r.costUsd).toBeCloseTo(0.1 + 0.75 + 0.1 + 0.1);
  });

  test("a failed lead drops the squad, keeps its cap as the cost, and starts no specialist", async () => {
    const requests: string[] = [];
    const call: SquadCall = async (q) => {
      requests.push(q.label);
      return { ok: false, error: "no result", costUsd: q.budgetUsd };
    };
    const r = await run(call);
    expect(requests).toEqual(["lead"]);
    expect(r.costUsd).toBe(0.75);
    expect(r.status).toBe("the lead call failed");
    expect(r.warnings.join("\n")).toContain("lead call failed");
  });

  test("a lead that ends on its budget, or on an error, gives no answer", async () => {
    for (const over of [{ terminalReason: "budget" }, { isError: true, terminalReason: "error" }]) {
      const call: SquadCall = async () => ({ ok: true, value: result({ escalate: true, reason: "r", tasks: [task()] }, over) });
      const r = await run(call);
      expect(r.escalated).toBe(false);
      expect(r.status).toBe("the lead gave no usable answer");
    }
  });

  test("a task of the wrong shape is dropped and the rest are kept", async () => {
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: [{ start: "src/changed.ts:1" }, task()] }, [
      answer({ verdict: "safe" }),
    ]);
    const r = await run(call);
    expect(requests).toHaveLength(2);
    expect(r.warnings.join("\n")).toContain("a task of the wrong shape was dropped");
  });

  test("cost, turns, usage and calls add up across the lead and the specialists", async () => {
    const { call } = scripted({ escalate: true, reason: "r", tasks: [task(), task()] }, [answer({ verdict: "safe" }), answer()]);
    const r = await run(call);
    expect(r.costUsd).toBeCloseTo(0.3);
    expect(r.turns).toBe(9);
    expect(r.calls).toBe(3);
    expect(r.usage).toEqual({ input: 300, output: 30, cacheRead: 150, cacheWrite: 0 });
    expect(r.logs.at(-1)).toMatch(
      /^lead squad: signals=\[open contract.*\], escalated=yes \(2 specialists\), 1 breaks \/ 1 safe, \$0\.30$/,
    );
  });

  test("the specialists share what the lead left, at most one call's cap each", async () => {
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: [task(), task(), task()] }, [
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
    ]);
    await run(call, { budgetUsd: 1.0, callBudgetUsd: 0.75 });
    // The lead was allowed 0.75 and spent 0.10: 0.90 left for three.
    expect(requests[0]!.budgetUsd).toBe(0.75);
    expect(requests.slice(1).map((q) => q.budgetUsd)).toEqual([0.3, 0.3, 0.3].map((n) => expect.closeTo(n, 5)));
    const roomy = scripted({ escalate: true, reason: "r", tasks: [task()] }, [answer({ verdict: "safe" })]);
    await run(roomy.call, { budgetUsd: 5 });
    expect(roomy.requests[1]!.budgetUsd).toBe(0.75);
  });

  test("with room for fewer specialists than tasks, only those run", async () => {
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: [task(), task(), task()] }, [
      answer({ verdict: "safe" }),
      answer({ verdict: "safe" }),
    ]);
    const r = await run(call, { budgetUsd: 0.3, callBudgetUsd: 0.2, minCallUsd: 0.1 });
    // 0.2 for the lead, which spends 0.1 of it: room for two calls of 0.1.
    expect(requests.map((q) => q.label)).toEqual(["lead", "specialist 1", "specialist 2"]);
    expect(r.warnings.join("\n")).toContain("room for 2 of 3 specialist(s)");
  });

  test("with no room even for the lead, nothing is called", async () => {
    const { call, requests } = scripted({ escalate: false, reason: "r", tasks: [] }, []);
    const r = await run(call, { budgetUsd: 0.04 });
    expect(requests).toEqual([]);
    expect(r.status).toBe("not run: budget spent");
    expect(r.calls).toBe(0);
  });

  test("with no room left after the lead, no specialist is called", async () => {
    const { call, requests } = scripted({ escalate: true, reason: "r", tasks: [task()] }, []);
    const r = await run(call, { budgetUsd: 0.12, minCallUsd: 0.05 });
    expect(requests.map((q) => q.label)).toEqual(["lead"]);
    expect(r.status).toBe("not run: budget spent");
  });
});

describe("the squad's schemas and prompts", () => {
  const checkStrict = (schema: unknown, at = "schema") => {
    if (schema === null || typeof schema !== "object") return;
    const s = schema as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
      additionalProperties?: boolean;
      items?: unknown;
    };
    if (s.type === "object") {
      expect(s.additionalProperties, `${at} additionalProperties`).toBe(false);
      expect([...(s.required ?? [])].sort(), `${at} required`).toEqual(Object.keys(s.properties ?? {}).sort());
      for (const [name, child] of Object.entries(s.properties ?? {})) checkStrict(child, `${at}.${name}`);
    }
    if (s.type === "array") checkStrict(s.items, `${at}[]`);
  };

  test("both schemas are strict: no extra properties, every property required, at every depth", () => {
    checkStrict(LEAD_SCHEMA, "lead");
    checkStrict(SPECIALIST_SCHEMA, "specialist");
    // Codex's adapter only adds the risk arrays: a schema that is already strict goes through it unchanged.
    expect(strictSchema(LEAD_SCHEMA)).toBe(LEAD_SCHEMA);
    expect(strictSchema(SPECIALIST_SCHEMA)).toBe(SPECIALIST_SCHEMA);
  });

  test("the lead's schema asks for both ends of a task and caps them at three", () => {
    expect(LEAD_SCHEMA.required).toEqual(["escalate", "reason", "tasks"]);
    expect(LEAD_SCHEMA.properties.tasks.maxItems).toBe(3);
    expect(LEAD_SCHEMA.properties.tasks.items.required).toEqual(["start", "other_side", "question", "hypothesis", "open_also"]);
  });

  test("the specialist's verdicts are breaks, safe and cannot_tell, and its severities are the engine's", () => {
    expect(SPECIALIST_SCHEMA.properties.verdict.enum).toEqual(["breaks", "safe", "cannot_tell"]);
    expect<string[]>([...SPECIALIST_SEVERITIES]).toEqual(Object.keys(SEVERITY));
  });

  const framing = {
    describe: "pull request #7 in o/r",
    headSha: "abc123",
    everyFile: "- a.ts +1 −0",
    graph: "<context-graph>\nrows\n</context-graph>\n",
    diff: "### a.ts",
    dir: "/run",
  };

  test("the lead and the specialists open with the same prefix, which carries the context graph", () => {
    const prefix = squadPrefix(framing);
    expect(prefix).toContain("<context-graph>\nrows\n</context-graph>");
    expect(buildLeadPrompt({ ...framing, signals: ["s"], findings: [], contracts: [], maxTasks: 3 }).startsWith(prefix)).toBe(true);
    expect(buildSpecialistPrompt({ ...framing, task: task() }).startsWith(prefix)).toBe(true);
    // A different task changes nothing before the task.
    expect(buildSpecialistPrompt({ ...framing, task: task({ question: "other?" }) }).startsWith(prefix)).toBe(true);
  });

  test("without a graph the prefix has no graph block", () => {
    const { graph: _graph, ...bare } = framing;
    expect(squadPrefix(bare)).not.toContain("context-graph");
  });

  test("the lead's prompt carries the signals, patrol's findings and contracts, and the negative calibration", () => {
    const prompt = buildLeadPrompt({
      ...framing,
      signals: ["unheld lock: Get does not hold `mu`", "open contract: the retry (a.ts:3)"],
      findings: [{ path: "a.ts", line: 3, severity: "fix", title: "multi\nline title" }],
      contracts: [{ action: "the retry", location: "a.ts:3", status: "open", evidence: ["a.ts:3"], open_question: "who stops it?" }],
      maxTasks: 3,
    });
    expect(prompt).toContain("- unheld lock: Get does not hold `mu`");
    expect(prompt).toContain("- a.ts:3 [fix] multi line title");
    expect(prompt).toContain("- [open] the retry (a.ts:3): who stops it?");
    expect(prompt).toContain("`escalate: false`");
    expect(prompt).toContain("`tasks: []`");
    expect(prompt).toContain("Never\nreturn more than 3 tasks");
  });

  test("the specialist's prompt carries its question and the three verdicts", () => {
    const prompt = buildSpecialistPrompt({ ...framing, task: task({ open_also: ["src/x.ts", "src/y.ts"] }) });
    expect(prompt).toContain("- start: src/changed.ts:2");
    expect(prompt).toContain("- other side: src/untouched.ts:7");
    expect(prompt).toContain("- also open: src/x.ts, src/y.ts");
    for (const verdict of ['"breaks"', '"safe"', '"cannot_tell"']) expect(prompt).toContain(verdict);
  });
});
