import { describe, expect, test } from "bun:test";
import { loadConfig as loadConfigWithDefaults } from "./config";
import { GhError, review, type Deps, type GhFn, type ReviewOutput } from "./engine";
import type { Contract } from "./contracts";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "./providers/types";

/** The batch model writes a contract that names a defect and dismisses it, and files no finding about it. */
class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  auth = undefined;
  constructor(private readonly output: ReviewOutput) {}
  preflight() {}
  modelLabel() {
    return "Fake Model";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput: this.output };
  }
}

const HEAD = "head1234567";
const FILE = { filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" };

const lapse: Contract = {
  action: "Two calls in flight: restoresInFlight map written by concurrent resume mutations",
  location: "a.ts:1",
  status: "closed",
  evidence: ["a.ts:1"],
  before_after: "The first to finish deletes the entry the second set, so a stager no longer waits. The window is brief.",
};

async function run(output: ReviewOutput, env: Record<string, string> = {}) {
  const posted: { body: string; comments?: { path: string; line: number; body: string }[] }[] = [];
  const gh: GhFn = (args, input) => {
    const line = args.join(" ");
    if (line.includes("/contents/")) throw new GhError("gh: Not Found (HTTP 404)", 404, "Not Found");
    if (line.startsWith("pr view")) return JSON.stringify({ headRefOid: HEAD, title: "t", body: "b", author: { login: "u" } });
    if (line.includes("/pulls/7/files")) return JSON.stringify(FILE);
    if (line.includes("/issues/7/comments")) return "";
    if (line.includes("/pulls/7/reviews") && !args.includes("POST")) return "";
    if (line.includes("/pulls/7/comments") && !args.includes("POST")) return "";
    if (line.includes("-X POST repos/o/r/pulls/7/reviews")) {
      posted.push(JSON.parse(input ?? "{}"));
      return "{}";
    }
    if (line.startsWith("api repos/o/r/pulls/7 ")) return "b".repeat(40);
    if (line.startsWith("api graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    throw new Error(`unexpected gh call: ${line}`);
  };
  const logs: string[] = [];
  const deps: Deps = {
    gh,
    provider: new FakeProvider(output),
    config: loadConfigWithDefaults({ WACHIMAN_VERIFY: "0", ...env }),
    log: (l) => void logs.push(l),
    warn: () => {},
    sleep: () => {},
  };
  await review(deps, "o/r", 7, []);
  return { posted, logs };
}

const out = (over: Partial<ReviewOutput>): ReviewOutput => ({
  files_reviewed: ["a.ts"],
  files_skipped: [],
  findings: [],
  contracts: [],
  thread_replies: [],
  summary: "ok",
  ...over,
});

describe("a contract that names a defect and sets it aside", () => {
  test("is posted as a question on the contract's line, and logged", async () => {
    const { posted, logs } = await run(out({ contracts: [lapse] }));
    const text = JSON.stringify(posted);
    expect(text).toContain("Is this failure acceptable?");
    expect(text).toContain("The window is brief.");
    expect(logs.some((l) => l.startsWith("Contract lapses: 1 contract(s)"))).toBe(true);
  });

  test("adds nothing when the reviewer filed a finding about the same thing", async () => {
    const finding = {
      path: "a.ts",
      line: 1,
      severity: "fix" as const,
      topic: "bug" as const,
      confidence: "high" as const,
      title: "restoresInFlight entry deleted by the wrong call",
      body: "The cleanup deletes the entry that the second resume set.",
    };
    const { posted, logs } = await run(out({ contracts: [lapse], findings: [finding] }));
    expect(JSON.stringify(posted)).not.toContain("Is this failure acceptable?");
    expect(logs.some((l) => l.startsWith("Contract lapses"))).toBe(false);
  });

  test("adds nothing for a closed contract that names no loss", async () => {
    const calm: Contract = { ...lapse, before_after: "Each call sets the entry and removes it when it finishes." };
    const { posted } = await run(out({ contracts: [calm] }));
    expect(JSON.stringify(posted)).not.toContain("Is this failure acceptable?");
  });
});
