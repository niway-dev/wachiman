/** The names the usage log stores. No schema column lists them (spec "Schema"); every writer and reader uses these. */
import { OPERATIONS, type Operation } from "../cost.ts";
import { PROVIDER_AUTHS, type ProviderAuth } from "../providers/types.ts";

export { OPERATIONS, type Operation };

/** What paid for a run: the provider's auth, or `unknown` for a run imported from a history file. */
export const CREDENTIALS = [...PROVIDER_AUTHS, "unknown"] as const;
export type Credential = ProviderAuth | "unknown";

export const COMMANDS = ["local", "loop", "ask"] as const;
export type Command = (typeof COMMANDS)[number];

export const TARGET_KINDS = ["branch", "commit", "range", "working-tree", "pull-request"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

/** The state of a run and of a call, in the order a row moves through them: `pending` to `failed` to `complete`. */
export const RUN_STATES = ["pending", "failed", "complete"] as const;
export type RunState = (typeof RUN_STATES)[number];

/** How far along a state is. A write replaces a stored row only from a state at least this far along. */
export const stateRank = (state: RunState) => RUN_STATES.indexOf(state);
