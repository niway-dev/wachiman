/** The names the usage log stores. No schema column lists them (usage log record, "Schema"); every writer and reader uses these. */
import { OPERATIONS, type Operation } from "../cost.ts";
import { PROVIDER_AUTHS, type ProviderAuth } from "../providers/types.ts";

export { OPERATIONS, type Operation };

export const CREDENTIALS = [...PROVIDER_AUTHS, "unknown"] as const;
export type Credential = ProviderAuth | "unknown";

export const COMMANDS = ["local", "loop", "ask", "seed", "eval"] as const;
export type Command = (typeof COMMANDS)[number];

export const TARGET_KINDS = ["branch", "commit", "range", "working-tree", "pull-request"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

/** Usage log record, "Runs that never finished". */
export const RUN_STATES = ["pending", "failed", "complete"] as const;
export type RunState = (typeof RUN_STATES)[number];

/** Usage log record, "Runs that never finished". */
export const stateRank = (state: RunState) => RUN_STATES.indexOf(state);
