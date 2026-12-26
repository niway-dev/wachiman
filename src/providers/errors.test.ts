import { describe, expect, test } from "bun:test";
import { classifyProviderError } from "./errors";

const CREDIT =
  'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';

// Captured from a live run: the whole `result` of a refused call (Claude Code 2.1.304, 2026-11-04).
const CREDIT_LIVE = "Credit balance is too low";

// Captured in live Claude Code reviews (https://github.com/niway-dev/wachiman/issues/547).
const WEEKLY_LIMIT_LIVE = "You've hit your weekly limit · resets 5am (UTC)";

describe("classifyProviderError", () => {
  test("the live weekly subscription refusal is billing", () => {
    expect(classifyProviderError(WEEKLY_LIMIT_LIVE)).toBe("billing");
  });

  test.each([
    // Claude Code changelog and binary, not live captures.
    "You've hit your session limit",
    "You've hit your limit",
    "You've hit your Opus limit",
    // Claude Code binary, not live captures.
    "You've hit your monthly limit",
    "You've reached your Fable limit",
    "You've reached your Fable limit for this week. Switch models?",
    // Constructed from the binary's "Sonnet limit" label, plus a synthetic two-word model.
    "You've hit your Sonnet limit",
    "You’ve reached your Future Pro limit",
    "stderr follows\n  Error: You've hit your weekly limit",
    "  API Error: You’ve reached your Fable limit",
    // agy 1.6.4 binary, not live captures.
    "Model quota reached",
    "You have exhausted your capacity on this model",
    // Synthetic combinations: a long quota reset takes precedence over the status.
    "RESOURCE_EXHAUSTED (code 429): Quota exceeded. Your quota resets in 2 hours",
    "RESOURCE_EXHAUSTED: quota will reset in 1 day",
    "RESOURCE_EXHAUSTED (code 429): quota resets in 3h15m",
    "RESOURCE_EXHAUSTED (code 429): Model quota reached",
    "RESOURCE_EXHAUSTED (code 429):\nYour quota resets in 2 hours",
    "RESOURCE_EXHAUSTED\nstatus ERROR\nYour quota will reset in 1 day",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric ... per day",
    "RESOURCE_EXHAUSTED: Quota exceeded for requests per week",
    "RESOURCE_EXHAUSTED: Quota exceeded for requests per month",
    "RESOURCE_EXHAUSTED: daily quota exceeded",
    "RESOURCE_EXHAUSTED: weekly quota exceeded",
    "RESOURCE_EXHAUSTED: monthly quota exceeded",
  ])("account refusal: %s", (text) => {
    expect(classifyProviderError(text)).toBe("billing");
  });

  test.each([
    "You've hit your fast limit", // Claude Code binary cooldown warning.
    "You've hit your own custom application limit",
    "the function has a limit",
    "session limit is 30 minutes",
    "quota check is missing",
    "The quota resets in 2 hours according to the test",
    "Reject unauthenticated requests",
    "- Unauthenticated: returns 200 instead of 401",
    "unauthenticated: example",
    'the banner says "You\'ve reached your upload limit"',
    "You've hit your fast-mode limit",
    "You've hit your free-tier limit",
    "You've hit your rate-based limit",
  ])("review prose: %s", (text) => {
    expect(classifyProviderError(text)).toBe("other");
  });

  test("the live no-credit message is billing", () => {
    expect(classifyProviderError(CREDIT_LIVE)).toBe("billing");
  });

  test("the realistic no-credit message is billing", () => {
    expect(classifyProviderError(CREDIT)).toBe("billing");
  });

  test.each([
    "You have reached your usage limit",
    "Your workspace hit its spend limit for this month",
    "Purchase credits to continue",
    "Quota exceeded for account",
    "usage_limit_reached",
  ])("billing: %s", (text) => {
    expect(classifyProviderError(text)).toBe("billing");
  });

  test.each([
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    "Invalid API key · Please run /login",
    "401 Invalid credential",
    "Invalid credential",
    'API Error: 403 {"error":{"type":"permission_error","message":"nope"}}',
    "request failed with status 401",
    "HTTP 403 Forbidden",
    // The exact text of a signed-out `claude -p` (subscription probe of 2026-11-03).
    "Not logged in · Please run /login",
    // agy 1.6.4 binary status with synthetic detail.
    "UNAUTHENTICATED: sign in again",
    "status ERROR\nUNAUTHENTICATED: sign in again",
    "invalid_api_key",
    "refresh_token_reused",
    "refresh_token_revoked",
    "token_expired",
    "Your access token could not be refreshed",
  ])("auth: %s", (text) => {
    expect(classifyProviderError(text)).toBe("auth");
  });

  test.each([
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    // agy 1.6.4 binary statuses, not live captures.
    "MODEL_CAPACITY_EXHAUSTED",
    "RESOURCE_EXHAUSTED",
    // Synthetic retryable messages.
    "RESOURCE_EXHAUSTED (code 429): Quota exceeded per minute",
    "RESOURCE_EXHAUSTED (code 429): quota resets in 30 seconds",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric ... per second",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric ... per minute",
    "RESOURCE_EXHAUSTED: try again. The test quota resets in 2 hours",
    "RESOURCE_EXHAUSTED " + "x".repeat(256) + " quota resets in 2 hours",
    "You've hit your free-usage limit",
    "You've hit your rate-limit",
    "last status: 429 Too Many Requests",
    "You've hit your free usage limit",
    "You've hit your rate limit",
    "You've reached your API rate limit",
    "Rate limit reached for requests",
    "FreeUsageLimitError: Free usage limit reached",
    "Free usage limit exceeded for today",
    '{"error":{"type":"overloaded_error","message":"Overloaded"}}',
    "API Error: 529 overloaded",
    "Too Many Requests",
    "provider rate_limit triggered",
    "provider.rate-limit",
    "rate-limit",
    "HTTP 429 Too Many Requests: Quota exceeded for quota metric per minute",
    "Quota exceeded: rate limit reached",
  ])("rate_limit: %s", (text) => {
    expect(classifyProviderError(text)).toBe("rate_limit");
  });

  test("repeated statuses in 200 kB of text do not cause a quadratic scan", () => {
    const text = "RESOURCE_EXHAUSTED: ".repeat(10_000);
    expect(classifyProviderError(text)).toBe("rate_limit");
  }, 1000);

  test("is case-insensitive", () => {
    expect(classifyProviderError("CREDIT BALANCE IS TOO LOW")).toBe("billing");
  });

  test("anything else, including a bare number inside other text, is other", () => {
    expect(classifyProviderError("Unexpected end of JSON input")).toBe("other");
    expect(classifyProviderError("")).toBe("other");
    expect(classifyProviderError("processed 4012 files in 4290 ms, line 4031 of 401")).toBe("other");
    expect(classifyProviderError("API Error: 500 internal server error")).toBe("other");
    expect(classifyProviderError("The billing webhook handler drops the refund event")).toBe("other");
  });
});
