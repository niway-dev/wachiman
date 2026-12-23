/**
 * The boundary between the engine and the agent CLI that does the reading.
 *
 * One interface, one method. Filtering, risk, batches, retries, coverage, budgets, posting and
 * threads stay in the engine and call only `run`. Hardening (what the agent may read or run, what
 * it inherits from the environment) belongs to the adapter and is documented per adapter in
 * `docs/providers/`.
 *
 * Non-goal: a plugin system. Each adapter brings its own sandbox story, its own structured-output
 * path and its own cost accounting. The shape was drawn from Claude Code and held for Codex
 * (docs/features/providers.md); if a third adapter does not fit, redraw it.
 */

import type { TokenUsage } from "../cost";
import type { ProviderErrorClass } from "./errors";

/**
 * Reasoning effort levels, in the vocabulary both CLIs share. The consumer picks one its provider
 * and model accept (Codex may refuse `xhigh` or `max` for some models); nothing translates it.
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
/** Explicit on purpose: Claude Code's own default moved from medium to high in 2.1.94 and may move again. */
export const DEFAULT_EFFORT: Effort = "high";

/**
 * Default cap on the agent's turns per call (`WACHIMAN_MAX_TURNS`). Wachiman's batches take
 * 5–12 turns and an external agent's whole-PR reviews took 19–46, so 40 never cuts a normal batch;
 * it only stops a run that is looping.
 */
export const DEFAULT_MAX_TURNS = 40;
/** Default wall-clock limit on one provider call, in seconds (`WACHIMAN_CALL_TIMEOUT_S`). */
export const DEFAULT_CALL_TIMEOUT_S = 900;

/**
 * Tool names the engine may ask for. Each adapter maps them to its own names. `webfetch` is read-only
 * network access, granted only by `wachiman local --allow-web-fetch` (SECURITY.md, docs/local-review.md);
 * an adapter without it refuses the request rather than dropping the grant.
 */
export type NeutralTool = "read" | "glob" | "grep" | "webfetch";

export interface ProviderRequestBase {
  /** The directory the agent works in: the checked-out head of the pull request. */
  cwd: string;
  /** Extra directories the agent may read (the scratch folder holding `pr.json`, `threads.json`). */
  addDirs: string[];
  allowedTools: NeutralTool[];
  /** The most this call may spend, in USD. A soft cap: a provider may overshoot it. */
  maxBudgetUsd: number;
  /**
   * The most agent turns this call may take. Claude Code passes it as `--max-turns`; Codex has no
   * such flag, so that adapter counts observed `command_execution` items and stops after this many
   * commands (the `maxTurns + 1`-th is cancelled). Omit it for no cap.
   */
  maxTurns?: number;
  /**
   * After this many turns the adapter stops the reading and asks the same session for its answer, so a call that wanders
   * still returns what it learned. Only the OpenCode adapter supports it; the others ignore it. Omit it for no such stop.
   */
  answerAfterTurns?: number;
  /**
   * How many copies of this call run at once; the first good answer wins and the others are stopped
   * (`WACHIMAN_RACE`). Only the OpenCode adapter supports it; the others run one. Default 1.
   */
  copies?: number;
  /**
   * Whether a structured answer that fits the schema is also complete. An adapter that stops or races calls prefers an
   * answer that passes; one that does not is still returned when there is no better one.
   */
  accept?: (answer: unknown) => boolean;
  /**
   * Wall-clock limit for this call, in milliseconds. The adapter kills the CLI when it passes and
   * returns `terminalReason: "timeout"`. Omit it to use the adapter's own default.
   */
  timeoutMs?: number;
  /** JSON schema for the structured answer. Omit it to get free text in `text`. */
  outputSchema?: object;
  /**
   * `wachiman local --exec` only, for the `repro` K9 unit: the bounded shell-command rules the call may run
   * (`Bash(bun test:*)`, ...). Unset, always, for every other call: the agent has no shell. An adapter that
   * cannot bound a shell ignores it and keeps its read-only sandbox.
   */
  execTools?: readonly string[];
  /** Send the prompt through stdin instead of an argument (a large diff would exceed argv limits). */
  promptViaStdin: boolean;
}

/** Legacy single-string prompt representation. Mutually exclusive with `SplitPromptRequest`. */
export interface LegacyPromptRequest {
  /** The full prompt text. */
  prompt: string;
  systemPrompt?: never;
  sharedPrefix?: never;
  taskSuffix?: never;
}

/**
 * Split prompt representation: static system instructions plus a batch-shared user prefix and
 * per-call task suffix. The adapter inserts its absolute repo and scratch locators after
 * `sharedPrefix` and before `taskSuffix`. Mutually exclusive with `LegacyPromptRequest`.
 */
export interface SplitPromptRequest {
  prompt?: never;
  /** Static system instructions for the provider's system prompt channel (no per-call paths or timestamps). */
  systemPrompt: string;
  /** Batch-shared context placed first in the user prompt, byte-identical across calls of the same batch. */
  sharedPrefix: string;
  /** Per-call task, locators, scratch paths, evidence and instructions placed after the adapter locator block. */
  taskSuffix: string;
}

export type ProviderRequest = ProviderRequestBase & (LegacyPromptRequest | SplitPromptRequest);

export function isSplitPromptRequest(request: ProviderRequest): request is ProviderRequestBase & SplitPromptRequest {
  return request.prompt === undefined;
}

/** Returns the user-side prompt text of either request form (for tests and inspection helpers). */
export function requestPromptText(request: ProviderRequest): string {
  return isSplitPromptRequest(request) ? `${request.sharedPrefix}\n\n${request.taskSuffix}` : request.prompt;
}

export interface ProviderResult {
  /** The answer parsed against `outputSchema`, when one was given and the call succeeded. */
  structuredOutput?: unknown;
  /** The free-text answer. */
  text?: string;
  costUsd: number;
  /**
   * False when the call ended without a completed cost report (killed on the time limit, no
   * completed usage event), so `costUsd` is not a measurement. The engine then counts the call at
   * the request's `maxBudgetUsd` cap in the footer and the ceiling, and marks it unknown. Default true.
   */
  costKnown?: boolean;
  /** The model the call ran on. Omit when unknown. */
  model?: string;
  /** Tokens the call used; omit (or leave fields 0) when the provider does not report them. */
  usage?: TokenUsage;
  turns: number;
  durationMs: number;
  /**
   * `success`; `budget` (the spend cap ended the call); `turns` (the turn cap ended it);
   * `timeout` (the wall-clock limit killed it); or `error`. A provider may add more.
   */
  terminalReason: string;
  isError: boolean;
  /**
   * When `isError`: the text the CLI gave as the reason (Claude Code puts the API's message in its
   * result) plus the tail of stderr. Model-independent but untrusted text: neutralise before posting.
   */
  errorText?: string;
  /**
   * Why a generic error (`terminalReason: "error"`) happened, from `errorText`. Unset for success,
   * budget, turn and time limits.
   */
  providerError?: ProviderErrorClass;
  /** The provider's own result, kept for debugging. Never posted. */
  raw: unknown;
}

/**
 * What pays for a call: `api-key` (a Console key, billed per token), `oauth-token` (a Claude Code
 * token made with `claude setup-token`, the CI route on a subscription: docs/features/providers.md) or `subscription`
 * (the developer's own sign-in, the local mode: docs/features/local-review.md). The last two report a dollar figure that
 * is an API-price equivalent, not a charge.
 */
export const PROVIDER_AUTHS = ["api-key", "oauth-token", "subscription"] as const;
export type ProviderAuth = (typeof PROVIDER_AUTHS)[number];

export interface ProviderAdapter {
  /** The value of `WACHIMAN_PROVIDER` that selects it. */
  readonly name: string;
  /** What pays for the calls. Absent means `api-key`. */
  readonly auth?: ProviderAuth;
  /** Throws when the call would fail anyway: missing binary, settings file or credential. */
  preflight(): void;
  /**
   * Changes the reasoning effort of every later call. Optional: a local run with `effort: auto` reads the
   * diff before it knows the effort, so the adapter built first is told afterwards (src/adaptive-effort.ts).
   */
  setEffort?(effort: Effort): void;
  /** For the review footer, e.g. "Claude Sonnet 5.5 via Claude Code 2.1.304". */
  modelLabel(): string;
  /**
   * True when any text contains a credential of this provider (the exact key in the environment
   * or anything shaped like one). The engine throws and posts nothing.
   */
  leaksSecret(texts: string[]): boolean;
  /**
   * Runs one call to completion without blocking the process: the engine keeps several calls in
   * flight at once (the batches of one review). Rejects when the call produced no result at all.
   */
  run(request: ProviderRequest): Promise<ProviderResult>;
}
