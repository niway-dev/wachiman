import { loadConfig, type EngineConfig } from "./config";

/**
 * Every default that changed in v2 (ADR 0078), pinned to the value the engine tests were written against, so a test of
 * one mechanism (the room gate, a resume, a verifier call) is not moved by an unrelated default. The defaults themselves
 * are tested in `config.test.ts`; a test that wants one of these on passes it in `env`.
 */
export const PINNED_ENV: Record<string, string> = {
  WACHIMAN_VERIFY: "0",
  WACHIMAN_MEMORY_PROPOSALS: "0",
  WACHIMAN_CONTEXT_GRAPH: "0",
  WACHIMAN_EXP_PROMPT: "v1",
  WACHIMAN_BUDGET_USD: "3",
  WACHIMAN_AUTO_BUDGET_USD: "6",
  WACHIMAN_BATCH_BUDGET_USD: "0.75",
  WACHIMAN_MAX_DAILY_RUNS: "0",
};

/** `loadConfig` with the v2 defaults pinned; `env` wins over the pins. */
export function explicitConfig(env: Record<string, string | undefined> = {}, warn?: (text: string) => void): EngineConfig {
  return loadConfig({ ...PINNED_ENV, ...env }, warn);
}
