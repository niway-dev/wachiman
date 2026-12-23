import { describe, expect, test } from "bun:test";
import { describeCall } from "./call-message";

const base = { label: "batch 1/2", isError: false, terminalReason: "success", turns: 3, costUsd: 0.314, durationMs: 42_100 };

describe("describeCall", () => {
  test("a finished call says how long it ran and what it cost", () => {
    expect(describeCall(base)).toBe("✅ batch 1/2: finished in 3 turns, 42.1 s, $0.31.");
  });

  test("one turn is singular", () => {
    expect(describeCall({ ...base, turns: 1 })).toContain("in 1 turn,");
  });

  test("no credit names the cause, quotes the API and says what to do", () => {
    const line = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      turns: 1,
      costUsd: 0,
      durationMs: 306,
      providerError: "billing",
      errorText: "Credit balance is too low",
    });
    expect(line).toBe(
      '❌ batch 1/2: the Anthropic API refused the call: the account has no credit. Top up, then re-run this job. API said: "Credit balance is too low"',
    );
  });

  test("a rejected key points at the secret", () => {
    const line = describeCall({ ...base, isError: true, terminalReason: "error", providerError: "auth", errorText: "invalid x-api-key" });
    expect(line).toContain("the API key was rejected. Check the ANTHROPIC_API_KEY secret.");
  });

  test("a refused call on a subscription token never points at the API key secret", () => {
    const base2 = { ...base, isError: true, terminalReason: "error", credential: "oauth-token" as const };
    for (const providerError of ["auth", "billing", "rate_limit"] as const) {
      const line = describeCall({ ...base2, providerError, errorText: "x" });
      expect(line).not.toContain("ANTHROPIC_API_KEY");
      expect(line).not.toContain("key was rejected");
    }
    expect(describeCall({ ...base2, providerError: "auth" })).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(describeCall({ ...base2, providerError: "billing" })).toContain("usage limit");
  });

  test("a finished call on a subscription shows its dollars as an estimate", () => {
    expect(describeCall({ ...base, credential: "oauth-token" })).toBe(
      "✅ batch 1/2: finished in 3 turns, 42.1 s, $0.31 (API-price estimate).",
    );
    expect(describeCall({ ...base, credential: "api-key" })).toBe(describeCall(base));
  });

  test("a rate limit says it is temporary", () => {
    const line = describeCall({ ...base, isError: true, terminalReason: "error", providerError: "rate_limit", errorText: "429" });
    expect(line).toStartWith("⏳ batch 1/2: the Anthropic API rate-limited the call.");
  });

  test("an unclassified error keeps the text and the turn count", () => {
    const line = describeCall({ ...base, isError: true, terminalReason: "error", providerError: "other", errorText: "boom" });
    expect(line).toBe('❌ batch 1/2: the call failed after 3 turns. Error: "boom"');
  });

  test("a refused call on a local CLI subscription names the provider and never ANTHROPIC_API_KEY", () => {
    const ocAuth = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "auth",
      credential: "subscription",
      provider: "opencode",
      errorText: "401",
    });
    expect(ocAuth).toContain("OpenCode refused");
    expect(ocAuth).toContain("opencode auth login");
    expect(ocAuth).not.toContain("ANTHROPIC_API_KEY");
  });

  test("api-key refusals name the provider's API and its secret", () => {
    const refused = (provider: string | undefined, providerError: "billing" | "auth" | "rate_limit") =>
      describeCall({ ...base, isError: true, terminalReason: "error", providerError, provider, errorText: "denied" });
    expect(refused("opencode", "billing")).toContain("the OpenCode API refused the call: the account has no credit.");
    expect(refused("opencode", "auth")).toContain("Check the OPENCODE_API_KEY secret.");
    expect(refused("opencode", "rate_limit")).toStartWith("⏳ batch 1/2: the OpenCode API rate-limited the call.");
    expect(refused("codex", "billing")).toContain("the OpenAI API refused the call: the account has no credit.");
    expect(refused("codex", "auth")).toContain("Check the OPENAI_API_KEY secret.");
    expect(refused("codex", "rate_limit")).toStartWith("⏳ batch 1/2: the OpenAI API rate-limited the call.");
    for (const provider of ["claude-code", undefined]) {
      expect(refused(provider, "billing")).toContain("the Anthropic API refused the call: the account has no credit.");
      expect(refused(provider, "auth")).toContain("Check the ANTHROPIC_API_KEY secret.");
      expect(refused(provider, "rate_limit")).toStartWith("⏳ batch 1/2: the Anthropic API rate-limited the call.");
    }
  });

  test("OpenCode CI refusals name the matching credential and never Claude's secrets", () => {
    const oauth = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "auth",
      credential: "oauth-token",
      provider: "opencode",
      errorText: "401",
    });
    expect(oauth).toContain("OpenCode refused");
    expect(oauth).toContain("OPENCODE_AUTH_JSON");
    expect(oauth).toContain("opencode auth export --standalone opencode");
    expect(oauth).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(oauth).not.toContain("ANTHROPIC_API_KEY");

    const billing = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "billing",
      credential: "oauth-token",
      provider: "opencode",
    });
    expect(billing).toContain("OpenCode refused");
    expect(billing).toContain("OPENCODE_AUTH_JSON");
    expect(billing).toContain("OPENCODE_API_KEY");
    expect(billing).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");

    const apiKey = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "auth",
      credential: "api-key",
      provider: "opencode",
      errorText: "401",
    });
    expect(apiKey).toContain("the OpenCode API refused the call");
    expect(apiKey).toContain("OPENCODE_API_KEY");
    expect(apiKey).not.toContain("ANTHROPIC_API_KEY");

    const rate = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "rate_limit",
      credential: "oauth-token",
      provider: "opencode",
    });
    expect(rate).toContain("OpenCode rate-limited");
    expect(rate).not.toContain("Claude rate-limited");
  });

  test("budget, turn and time limits are named", () => {
    expect(describeCall({ ...base, isError: true, terminalReason: "budget" })).toBe(
      "💸 batch 1/2: stopped at its budget after 3 turns, $0.31.",
    );
    expect(describeCall({ ...base, isError: true, terminalReason: "turns" })).toBe(
      "⏹️ batch 1/2: hit the turn limit after 3 turns, $0.31.",
    );
    expect(describeCall({ ...base, isError: true, terminalReason: "timeout" })).toBe(
      "⏱️ batch 1/2: killed at the time limit after 42.1 s.",
    );
  });

  test("the error text is kept on one line and cut", () => {
    const line = describeCall({
      ...base,
      isError: true,
      terminalReason: "error",
      providerError: "other",
      errorText: `a\nb ${"x".repeat(500)}`,
    });
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(400);
  });
});
