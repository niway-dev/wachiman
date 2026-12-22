/**
 * Telling apart why a provider call came back as an error, from the text the CLI printed.
 *
 * `billing` and `auth` mean the reviewer's own account cannot make the call (no credit, a spend
 * limit, a revoked key): the pull request is not at fault and retrying cannot help. `rate_limit`
 * is temporary. Anything else may be a real bug and keeps failing the job.
 */

export type ProviderErrorClass = "billing" | "auth" | "rate_limit" | "other";

/**
 * The patterns, checked in this order; the first class with a match wins. All are matched
 * case-insensitively.
 *
 * Only the no-credit message is confirmed against a live run (`errors.test.ts`, `CREDIT_LIVE`); the
 * rest is from memory of Anthropic's API and Claude Code. When a real message is classified wrongly,
 * add it to the tests as a live fixture, then adjust the lists here. A bare
 * status code must not match random numbers, so each one needs an "API Error" / "HTTP" / "status"
 * prefix; the error type names (`authentication_error`, `rate_limit_error`) are matched as they are.
 *
 * No bare word such as "billing": `result` can hold the model's own last message, and a review of
 * billing code that then fails for a real bug must stay `other`, not pass as a missing-credit notice.
 */
const PATTERNS: { class: Exclude<ProviderErrorClass, "other">; patterns: RegExp[] }[] = [
  {
    class: "billing",
    patterns: [
      /credit balance/i, // "Your credit balance is too low to access the Anthropic API."
      /spend limit/i,
      /(?<!free[\s_-])usage limit/i,
      /usage_limit_reached/i,
      /purchase credits/i,
    ],
  },
  {
    class: "auth",
    patterns: [
      /authentication_error/i,
      /invalid x-api-key/i,
      /invalid api key/i,
      /invalid_api_key/i,
      /invalid credential/i,
      /permission_error/i,
      // A signed-out `claude` on a subscription: "Not logged in · Please run /login".
      /not logged in/i,
      /please run \/login/i,
      /refresh_token_reused/i,
      /refresh_token_revoked/i,
      /token_expired/i,
      /access token could not be refreshed/i,
      /\b(?:api error|http|status(?: code)?)\W{0,3}(?:401|403)\b/i,
    ],
  },
  {
    class: "rate_limit",
    patterns: [
      /provider\.free-limit/i,
      /free[\s_-]?usage[\s_-]?limit/i,
      /rate_limit_error/i,
      /\brate[-_ ]limit\b/i,
      /rate limit/i,
      /too many requests/i,
      /overloaded_error/i,
      /\boverloaded\b/i,
      /\b(?:api error|http|status(?: code)?)\W{0,3}(?:429|529)\b/i,
    ],
  },
  // Checked after `rate_limit` so per-minute 429 texts such as "HTTP 429 Too Many Requests: Quota exceeded ... per minute" stay retryable `rate_limit`.
  {
    class: "billing",
    patterns: [/quota exceeded/i],
  },
];

export function classifyProviderError(text: string): ProviderErrorClass {
  for (const group of PATTERNS) {
    if (group.patterns.some((p) => p.test(text))) return group.class;
  }
  return "other";
}
