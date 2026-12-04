import { describe, expect, test } from "bun:test";
import { jevCostUsd, loadPrompt, promptSha256, PROMPT_VERSION, RANKER_MODEL } from "./prompt";

describe("the frozen prompt", () => {
  test("nf1 is byte-identical to the benchmark's prompts.json", () => {
    expect(promptSha256()).toBe("cd116ec08e906dbbf51314d41cf9b7b3f551c9dd799655a81523c0cf55716720");
  });

  test("carries its version and model, and the two questions", () => {
    const p = loadPrompt();
    expect(p.version).toBe(PROMPT_VERSION);
    expect(p.model).toBe(RANKER_MODEL);
    expect(Object.keys(p.questions)).toEqual(["behaves", "importance"]);
  });
});

describe("price table", () => {
  test("jev-1.14.0 is $0.042 per million input tokens, output free", () => {
    expect(jevCostUsd("jev-1.14.0", 1_000_000)).toBeCloseTo(0.042, 10);
    expect(jevCostUsd("jev-1.14.0", 0, 5_000_000)).toBe(0);
  });
  test("an unlisted model has no price", () => {
    expect(jevCostUsd("jev-9", 1)).toBeUndefined();
  });
});
