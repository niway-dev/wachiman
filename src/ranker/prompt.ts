/**
 * The frozen Jev prompt. `prompt-nf1.json` is the benchmark's `nf1` prompt, copied byte for byte: a test
 * pins its sha256, so a change is a new version (a new file and a new name here), never an edit.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PROMPT_VERSION = "nf1" as const;
export const RANKER_MODEL = "jev-1.14.0";
/** Path of the frozen prompt file, for the hash test. */
export const PROMPT_PATH = join(import.meta.dir, "prompt-nf1.json");

export interface RankerPrompt {
  version: string;
  model: string;
  questions: Record<string, unknown>;
}

export const loadPrompt = (): RankerPrompt => JSON.parse(readFileSync(PROMPT_PATH, "utf8")) as RankerPrompt;

export const promptSha256 = (): string => createHash("sha256").update(readFileSync(PROMPT_PATH)).digest("hex");

/** USD per million input tokens. Output is free. A model not listed here is not priced (and not called). */
export const JEV_PRICES: Record<string, { input: number; output: number }> = {
  "jev-1.14.0": { input: 0.042, output: 0 },
};

/** The dollar cost of input tokens at a model's listed price, or `undefined` for a model with no price. */
export function jevCostUsd(model: string, inputTokens: number, outputTokens = 0): number | undefined {
  const price = JEV_PRICES[model];
  return price ? (inputTokens * price.input + outputTokens * price.output) / 1e6 : undefined;
}
