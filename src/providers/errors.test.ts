import { describe, expect, test } from "bun:test";
import { classifyProviderError } from "./errors";

const CREDIT =
  'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';

// Captured from a live run: the whole `result` of a refused call (Claude Code 2.1.304, 2026-11-04).
const CREDIT_LIVE = "Credit balance is too low";

describe("classifyProviderError", () => {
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
