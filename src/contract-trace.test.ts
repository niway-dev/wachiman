import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tracePrompts } from "../test/contract-trace-batch";
import { reviewOptionsOf } from "./engine";
import { CONTRACT_TRACE_FLOW_V2, CONTRACT_TRACE_TASK_V2, FLOW_QUESTIONS_V2, flowQuestionsV2, reviewTaskV2 } from "./prompt-v2";
import { explicitConfig } from "./test-config";

const FIXTURES = join(import.meta.dir, "..", "test", "fixtures");
const OFF = readFileSync(join(FIXTURES, "contract-trace-off.txt"), "utf8");
const ON = readFileSync(join(FIXTURES, "contract-trace-on.txt"), "utf8");
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

describe("contract trace prompts", () => {
  test("switched off: the batch prompts of both layouts keep every byte (frozen before the layer)", () => {
    const text = tracePrompts(false);
    expect(text).toBe(OFF);
    expect(text).toContain("## Hunk ledger");
    expect(text).not.toContain(CONTRACT_TRACE_FLOW_V2);
    expect(text).not.toContain(CONTRACT_TRACE_TASK_V2);
  });

  test("switched on: the pinned prompts of both layouts", () => {
    expect(tracePrompts(true)).toBe(ON);
  });

  test("on: the rules reach Patrol v2 in the one-string prompt and in the split suffix, once each, and nowhere else", () => {
    const sections = ON.split("\n=====\n");
    expect(sections).toHaveLength(6);
    for (const section of sections) {
      const label = section.slice(0, section.indexOf("\n"));
      const wanted = label === "ordinary v2:" || label === "split v2 suffix:" ? 1 : 0;
      expect({ label, flow: section.split(CONTRACT_TRACE_FLOW_V2).length - 1 }).toEqual({ label, flow: wanted });
      expect({ label, task: section.split(CONTRACT_TRACE_TASK_V2).length - 1 }).toEqual({ label, task: wanted });
    }
  });

  test("on: only the three rules are added; every other byte of Patrol v2 stays", () => {
    const off = OFF.split("\n=====\n");
    const on = ON.split("\n=====\n");
    expect(on.map((s, i) => (s === off[i] ? "same" : "changed"))).toEqual(["same", "same", "same", "changed", "same", "changed"]);
    for (const i of [3, 5]) {
      const stripped = on[i].replace(`\n${CONTRACT_TRACE_FLOW_V2}`, "").replace(`\n\n${CONTRACT_TRACE_TASK_V2}`, "");
      expect(stripped).toBe(off[i]);
    }
  });

  test("on: the rules sit after the gap kinds and as item 5 of the flow questions", () => {
    const task = reviewTaskV2(false, true);
    expect(task.endsWith(`\n\n${CONTRACT_TRACE_TASK_V2}`)).toBe(true);
    expect(task.indexOf("- Redaction")).toBeLessThan(task.indexOf(CONTRACT_TRACE_TASK_V2));
    const flow = flowQuestionsV2(true);
    expect(flow.indexOf("4. For every new async call")).toBeLessThan(flow.indexOf(CONTRACT_TRACE_FLOW_V2));
    expect(flow.indexOf(CONTRACT_TRACE_FLOW_V2)).toBeLessThan(flow.indexOf("An entry has"));
    expect(flowQuestionsV2()).toBe(FLOW_QUESTIONS_V2);
    expect(reviewTaskV2(true)).toBe(reviewTaskV2(true, false));
  });

  test("the rules name their three subjects, cite both ends and keep to 150 words", () => {
    expect(CONTRACT_TRACE_FLOW_V2).toMatch(/mutation, adapter, bridge call, config field or parser stage/);
    expect(CONTRACT_TRACE_FLOW_V2).toMatch(/writer .* reader, and cite both ends/);
    expect(CONTRACT_TRACE_TASK_V2).toContain("`as any`, `as unknown as`");
    expect(CONTRACT_TRACE_TASK_V2).toMatch(/real declaration/);
    expect(CONTRACT_TRACE_TASK_V2).toMatch(/Anchor a finding on the code line, not on a document/);
    expect(CONTRACT_TRACE_TASK_V2).toMatch(/sibling callers .* in its body/);
    expect(words(CONTRACT_TRACE_FLOW_V2) + words(CONTRACT_TRACE_TASK_V2)).toBeLessThanOrEqual(150);
  });

  test("each rule asks for a reachable failure before it reports", () => {
    expect(CONTRACT_TRACE_FLOW_V2).toMatch(/Report a break only if you can name an input that reaches it/);
    const [mock, anchor] = CONTRACT_TRACE_TASK_V2.split(". Anchor");
    expect(mock).toMatch(/only if a real call would fail/);
    expect(anchor).toMatch(/only if its failure is reachable/);
  });
});

describe("WACHIMAN_EXP_CONTRACT_TRACE reaches the prompt", () => {
  const optionsOf = (env: Record<string, string>) => reviewOptionsOf(explicitConfig(env), 3, "default", true);

  test("on only for 1 and true", () => {
    expect(optionsOf({ WACHIMAN_EXP_CONTRACT_TRACE: "1" }).contractTrace).toBe(true);
    expect(optionsOf({ WACHIMAN_EXP_CONTRACT_TRACE: "true" }).contractTrace).toBe(true);
    for (const off of [undefined, "", "0", "false", "yes", "TRUE"]) {
      expect(optionsOf(off === undefined ? {} : { WACHIMAN_EXP_CONTRACT_TRACE: off })).not.toHaveProperty("contractTrace");
    }
  });
});
