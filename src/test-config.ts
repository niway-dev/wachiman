import { loadConfig, type EngineConfig } from "./config";

/** The v2 defaults (docs/research/2026-12-12-repository-settings-record.md, and the adaptive squad) set back to the 1.x values the engine tests were written against. */
export const PINNED_ENV: Record<string, string> = {
  WACHIMAN_VERIFY: "0",
  WACHIMAN_MEMORY_PROPOSALS: "0",
  WACHIMAN_CONTEXT_GRAPH: "0",
  WACHIMAN_EXP_PROMPT: "v1",
  WACHIMAN_ADAPTIVE_SQUAD: "0",
  WACHIMAN_BUDGET_USD: "3",
  WACHIMAN_AUTO_BUDGET_USD: "6",
  WACHIMAN_BATCH_BUDGET_USD: "0.75",
  WACHIMAN_MAX_DAILY_RUNS: "0",
};

/** `loadConfig` with the v2 defaults pinned; `env` wins over the pins. */
export function explicitConfig(env: Record<string, string | undefined> = {}, warn?: (text: string) => void): EngineConfig {
  return loadConfig({ ...PINNED_ENV, ...env }, warn);
}
