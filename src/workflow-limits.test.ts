import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, ONE_READER_DEFAULTS, resolveModelDefaults } from "./config";

// The reusable workflows leave the batch limits and the turn cap unset unless the caller sets them. Passing the engine's
// ordinary defaults as values would make them explicit, and an explicit limit wins over the Claude Opus one-reader default
// (docs/features/patrol.md, "One reader").

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
const WORKFLOWS = ["review", "review-platform", "wachiman-platform"].map((name) => `.github/workflows/${name}.yml`);
const LIMITS = ["batch_budget_usd", "batch_lines", "batch_chars", "max_turns"];

/** The lines `NAME: value` of a workflow, trimmed. */
const envLines = (text: string, name: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${name}: `));

describe("the limits a workflow passes", () => {
  for (const path of WORKFLOWS) {
    const text = read(path);
    test(`${path}: a limit nobody set reaches the engine as unset`, () => {
      const parsed = Bun.YAML.parse(text) as Record<string, { workflow_call: { inputs: Record<string, { default: unknown }> } }>;
      const inputs = (parsed.on ?? parsed.true)!.workflow_call.inputs;
      for (const name of LIMITS) {
        expect(inputs[name]?.default, name).toBe(0);
        const env = `WACHIMAN_${name.toUpperCase()}`;
        const unset = `${env}: \${{ inputs.${name} != 0 && inputs.${name} || '' }}`;
        // A thread reply is not a review: it keeps the ordinary turn cap.
        const reply = `${env}: \${{ inputs.${name} != 0 && inputs.${name} || 40 }}`;
        expect(envLines(text, env), name).toEqual(name === "max_turns" ? [unset, reply, unset] : [unset, unset]);
      }
    });

    test(`${path}: the call timeout stays explicit, inside the job's 30 minutes`, () => {
      const env = "WACHIMAN_CALL_TIMEOUT_S";
      expect(envLines(text, env)).toEqual(Array(3).fill(`${env}: \${{ inputs.call_timeout_s }}`));
    });
  }

  test("the copied workflow pins no batch limit", () => {
    expect(read("templates/caller-workflow.yml")).not.toMatch(/^ *WACHIMAN_BATCH_(LINES|CHARS|BUDGET_USD):/m);
  });

  test("with the workflow's empty values and its timeout, Opus gets the raised limits and Sonnet the ordinary ones", () => {
    const passed = {
      WACHIMAN_BATCH_BUDGET_USD: "",
      WACHIMAN_BATCH_LINES: "",
      WACHIMAN_BATCH_CHARS: "",
      WACHIMAN_MAX_TURNS: "",
      WACHIMAN_CALL_TIMEOUT_S: "900",
    };
    expect(resolveModelDefaults(loadConfig({ ...passed, WACHIMAN_MODEL: "claude-opus-5-5" }))).toMatchObject({
      ...ONE_READER_DEFAULTS,
      expFinder: true,
      adaptiveSquad: false,
      callTimeoutS: 900,
    });
    expect(resolveModelDefaults(loadConfig({ ...passed, WACHIMAN_MODEL: "claude-sonnet-5-5" }))).toMatchObject({
      batchLines: 1000,
      batchChars: 140000,
      batchBudgetUsd: 1.5,
      maxTurns: 40,
      expFinder: false,
      adaptiveSquad: true,
      callTimeoutS: 900,
    });
  });
});
