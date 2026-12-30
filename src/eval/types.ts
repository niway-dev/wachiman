import type { ProviderName } from "../config";
import type { OwnPromptRole } from "../own-prompt";
import type { Effort } from "../providers/types";

export const EVAL_CASES_FORMAT = "wachiman.eval-cases/1";
export const EVAL_ARMS_FORMAT = "wachiman.eval-arms/1";
export const EVAL_RUN_RESULT_FORMAT = "wachiman.eval-run/1";

export interface EvalBug {
  id: string;
  description: string;
  files?: string[];
  minSeverity?: "fix" | "blocker";
}

export type EvalSplit = "dev" | "holdout";

export interface EvalCase {
  id: string;
  kind: "bug" | "healthy";
  head: string;
  base?: string;
  fixCommit?: string;
  pr?: string | number;
  split: EvalSplit;
  bugs?: EvalBug[];
  note?: string;
}

export interface EvalSuite {
  format: typeof EVAL_CASES_FORMAT;
  cases: EvalCase[];
}

export type ArmMemoryMode = "base" | "off" | "working-tree";
export type ArmInstructionsMode = "base" | "none" | "working-tree" | { file: string };
export type ArmSettingsMode = "base" | "working-tree" | { file: string };

export interface ArmSpec {
  name: string;
  provider: ProviderName;
  model?: string;
  effort?: Effort;
  verify?: boolean;
  verifierProvider?: ProviderName;
  verifierModel?: string;
  memory?: ArmMemoryMode;
  instructions?: ArmInstructionsMode;
  settings?: ArmSettingsMode;
  prompt?: { file: string; runs: OwnPromptRole };
}

export interface ArmList {
  format: typeof EVAL_ARMS_FORMAT;
  arms: ArmSpec[];
}

export type CellStatus = "pending" | "complete" | "not_measured" | "failed";

export interface EvalFinding {
  path: string;
  line: number;
  severity: string;
  topic: string;
  title: string;
  body: string;
}
