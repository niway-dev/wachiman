/**
 * A readable line for each provider call in the job log, printed next to the JSON line that
 * scripts parse. The JSON stays the contract; this line is for the person reading the log.
 */

import { isEstimate } from "./cost";
import type { ProviderErrorClass } from "./providers/errors";
import type { ProviderAuth } from "./providers/types";

export interface CallSummary {
  /** Which call: `batch 1/2`, `threads`, `question`. */
  label: string;
  isError: boolean;
  terminalReason: string;
  turns: number;
  costUsd: number;
  durationMs: number;
  providerError?: ProviderErrorClass;
  errorText?: string;
  /** What paid for the call; absent means `api-key`. */
  credential?: ProviderAuth;
  /** Which provider ran the call (`claude-code`, `codex`, `antigravity`, `opencode`). */
  provider?: string;
}

const MAX_TEXT = 300;

function quoted(text: string | undefined) {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return `"${flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat}"`;
}

const turnsText = (n: number) => `${n} turn${n === 1 ? "" : "s"}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const dollars = (usd: number) => `$${usd.toFixed(2)}`;

/** The messages for a call refused on a subscription token: its credential is not an API key, so nothing here names one. */
function describeTokenRefusal(head: string, providerError: ProviderErrorClass | undefined, api: string): string | undefined {
  switch (providerError) {
    case "auth":
      return `❌ ${head}: Claude refused the call: the subscription token was rejected. Check the CLAUDE_CODE_OAUTH_TOKEN secret (a token lasts a year; make a new one with \`claude setup-token\`).${api}`;
    case "billing":
      return `❌ ${head}: Claude refused the call: the subscription's usage limit or plan access stopped it. Wait for the limit to reset, then re-run this job; the review does not fall back to an API key.${api}`;
    case "rate_limit":
      return `⏳ ${head}: Claude rate-limited the call. This is usually temporary.${api}`;
    default:
      return undefined;
  }
}

/** The messages for a call refused on a signed-in local CLI subscription (not an API key). */
function describeSubscriptionRefusal(
  head: string,
  provider: string | undefined,
  providerError: ProviderErrorClass | undefined,
  api: string,
): string | undefined {
  if (provider === "opencode-free") {
    switch (providerError) {
      case "auth":
        return `❌ ${head}: OpenCode Free refused the call: the free model request was rejected (opencode-free uses no login). Check that the model is in OpenCode's current free catalog.${api}`;
      case "billing":
        return `❌ ${head}: OpenCode Free refused the call: the free tier's usage limit stopped it. Wait for the quota to reset, then re-run.${api}`;
      case "rate_limit":
        return `⏳ ${head}: OpenCode Free rate-limited the call. Wait for the free-tier quota or burst limit to reset, then re-run.${api}`;
      default:
        return undefined;
    }
  }
  const loginHint =
    provider === "opencode"
      ? "Run `opencode auth login`."
      : provider === "codex"
        ? "Run `codex login`."
        : provider === "antigravity"
          ? "Sign in with `agy`."
          : "Re-authenticate your CLI sign-in.";
  const label =
    provider === "opencode" ? "OpenCode" : provider === "codex" ? "Codex" : provider === "antigravity" ? "Antigravity" : "Claude";
  switch (providerError) {
    case "auth":
      return `❌ ${head}: ${label} refused the call: your subscription sign-in was rejected. ${loginHint}${api}`;
    case "billing":
      return `❌ ${head}: ${label} refused the call: the subscription's usage limit or plan access stopped it. Wait for the limit to reset, then re-run.${api}`;
    case "rate_limit":
      return `⏳ ${head}: ${label} rate-limited the call. This is usually temporary.${api}`;
    default:
      return undefined;
  }
}

/** The messages for an OpenCode CI subscription call refused on `OPENCODE_AUTH_JSON`; API-key refusals share `apiKeyLabels`. */
function describeOpencodeOauthRefusal(head: string, providerError: ProviderErrorClass | undefined, api: string): string | undefined {
  switch (providerError) {
    case "auth":
      return `❌ ${head}: OpenCode refused the call: the subscription credentials in OPENCODE_AUTH_JSON were rejected. Replace the OPENCODE_AUTH_JSON secret (\`opencode auth export --standalone opencode\`).${api}`;
    case "billing":
      return `❌ ${head}: OpenCode refused the call on the OPENCODE_AUTH_JSON subscription: the subscription's usage limit or plan access stopped it. Wait for the limit to reset, then re-run this job; the review does not fall back to OPENCODE_API_KEY.${api}`;
    case "rate_limit":
      return `⏳ ${head}: OpenCode rate-limited the call on the OPENCODE_AUTH_JSON subscription. This is usually temporary.${api}`;
    default:
      return undefined;
  }
}

export function describeCall(call: CallSummary): string {
  const head = call.label;
  const estimate = isEstimate(call.credential);
  if (!call.isError && call.terminalReason === "success")
    return `✅ ${head}: finished in ${turnsText(call.turns)}, ${seconds(call.durationMs)}, ${dollars(call.costUsd)}${estimate ? " (API-price estimate)" : ""}.`;
  if (call.terminalReason === "budget")
    return `💸 ${head}: stopped at its budget after ${turnsText(call.turns)}, ${dollars(call.costUsd)}${estimate ? " (API-price estimate)" : ""}.`;
  if (call.terminalReason === "turns")
    return `⏹️ ${head}: hit the turn limit after ${turnsText(call.turns)}, ${dollars(call.costUsd)}${estimate ? " (API-price estimate)" : ""}.`;
  if (call.terminalReason === "timeout") return `⏱️ ${head}: killed at the time limit after ${seconds(call.durationMs)}.`;

  const said = quoted(call.errorText);
  const api = said ? ` API said: ${said}` : "";
  if (call.provider === "opencode" && call.credential === "oauth-token") {
    const line = describeOpencodeOauthRefusal(head, call.providerError, api);
    if (line) return line;
  }
  if (call.credential === "oauth-token") {
    const line = describeTokenRefusal(head, call.providerError, api);
    if (line) return line;
  }
  if (call.credential === "subscription") {
    const line = describeSubscriptionRefusal(head, call.provider, call.providerError, api);
    if (line) return line;
  }
  const labels = apiKeyLabels(call.provider);
  switch (call.providerError) {
    case "billing":
      return `❌ ${head}: ${labels.service} refused the call: the account has no credit. Top up, then re-run this job.${api}`;
    case "auth":
      return `❌ ${head}: ${labels.service} refused the call: the API key was rejected. Check the ${labels.envVar} secret.${api}`;
    case "rate_limit":
      return `⏳ ${head}: ${labels.service} rate-limited the call. This is usually temporary.${api}`;
    default:
      return `❌ ${head}: the call failed after ${turnsText(call.turns)}.${said ? ` Error: ${said}` : ""}`;
  }
}

/** The API and secret named when an API-key call is refused. */
function apiKeyLabels(provider: string | undefined): { service: string; envVar: string } {
  if (provider === "opencode") return { service: "the OpenCode API", envVar: "OPENCODE_API_KEY" };
  if (provider === "codex") return { service: "the OpenAI API", envVar: "OPENAI_API_KEY" };
  return { service: "the Anthropic API", envVar: "ANTHROPIC_API_KEY" };
}
