import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toResultV1 } from "./formats";
import {
  githubReview,
  reviewChange,
  reviewOptionsOf,
  type CoreDeps,
  type Finding,
  type ReviewInput,
  type ReviewOptions,
  type ReviewOutput,
} from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { validate } from "../test/support/json-schema";
import { loadConfig } from "./config";
import { explicitConfig } from "./test-config";
import { VERIFY_COMMENT_RULE, VERIFY_MAX_TURNS } from "./verify";

// docs/features/verify.md and docs/research/2026-12-12-verify-record.md: the verifier through the review core, with a fake provider. One test per
// verifier acceptance check in docs/research/2026-12-12-cli-and-accounts-design-record.md ("Acceptance criteria it set").

class FakeProvider implements ProviderAdapter {
  readonly requests: ProviderRequest[] = [];
  constructor(
    private readonly script: ((request: ProviderRequest) => Partial<ProviderResult>)[],
    private readonly label = "Fake Model 1 via Fake CLI 0.1",
    readonly name = "fake",
  ) {}
  preflight() {}
  modelLabel() {
    return this.label;
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error("the fake provider has no answer left");
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

const out = (over: Partial<ReviewOutput>): ReviewOutput => ({
  files_reviewed: [],
  files_skipped: [],
  findings: [],
  thread_replies: [],
  summary: "",
  ...over,
});

const ROOT = join(import.meta.dir, "..");
const resultSchema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const resultV1Schema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v1.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

function branchInput(): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "verify-head-"));
  mkdirSync(join(headDir, "src"));
  mkdirSync(join(headDir, "assets"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\nexport const e = 5;\n");
  writeFileSync(join(headDir, "assets/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
  return { ...structuredClone(branchFixture), headDir };
}

/** A base snapshot that records how often it was made and released. */
function baseSnapshot() {
  const dir = mkdtempSync(join(tmpdir(), "verify-base-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "const a = 0;\nconst b = 2;\nconst c = 3;\n");
  const made = { acquired: 0, released: 0, dir };
  return { made, make: () => (made.acquired++, { dir, release: () => void made.released++ }) };
}

function deps(provider: FakeProvider, verifier?: FakeProvider, base?: CoreDeps["baseSnapshot"]) {
  const warnings: string[] = [];
  const logs: string[] = [];
  const d: CoreDeps = {
    provider,
    ...(verifier ? { verifier } : {}),
    ...(base ? { baseSnapshot: base } : {}),
    log: (l) => void logs.push(l),
    warn: (l) => void warnings.push(l),
    sleep: () => {},
    rateLimitBackoffMs: 0,
  };
  return { deps: d, warnings, logs };
}

const options = (over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  ...reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "1" }), 5),
  ...over,
});

const finding = (over: Partial<Finding>): Finding => ({
  path: "src/a.ts",
  line: 2,
  severity: "fix",
  topic: "bug",
  confidence: "high",
  title: "t",
  body: "b",
  ...over,
});

const three = [
  finding({ line: 2, title: "b is wrong", severity: "fix" }),
  finding({ line: 3, title: "c is wrong", severity: "fix" }),
  finding({ line: 1, title: "a is odd", severity: "fix", topic: "cleanup" }),
];

/** Five findings, one per outcome the slice must show. */
const five = [
  finding({ line: 1, title: "a is refuted" }),
  finding({ line: 2, title: "b has a bad disproof" }),
  finding({ line: 3, title: "c is old" }),
  finding({ line: 4, title: "d is minor" }),
  finding({ line: 5, title: "e got no verdict" }),
];

const asVerifier =
  (verdicts: unknown[], over: Partial<ProviderResult> = {}) =>
  () => ({ costUsd: 0.3, structuredOutput: { verdicts }, ...over });
const review = (result: Awaited<ReturnType<typeof reviewChange>>) =>
  githubReview(result, {
    since: null,
    rebased: false,
    scoped: false,
    mention: "/wachiman",
    automatic: false,
    instructionChanges: { files: [], baseSha: "b".repeat(40) },
  });

const batch =
  (findings: Finding[], costUsd = 0.2) =>
  () => ({
    costUsd,
    structuredOutput: out({ files_reviewed: ["src/a.ts"], findings, summary: "s" }),
  });

describe("the verifier through the review core", () => {
  describe("the comment rule (review.comments_point_to_docs)", () => {
    const comment = finding({ line: 4, title: "Comment (tautology): 2 comments to delete", severity: "consider", topic: "cleanup" });
    const verifierPrompt = async (findings: Finding[], over: Partial<ReviewInput>) => {
      const verifier = new FakeProvider([asVerifier([])]);
      await reviewChange({ ...branchInput(), ...over }, options(), deps(new FakeProvider([batch(findings)]), verifier).deps);
      expect(verifier.requests).toHaveLength(1);
      return requestPromptText(verifier.requests[0]);
    };

    test("the verifier is told of the rule when a candidate reports it", async () => {
      expect(await verifierPrompt([...three, comment, finding({ line: 5 })], { commentsPointToDocs: true })).toContain(VERIFY_COMMENT_RULE);
    });
    test("not told without a comment candidate, nor when the repository did not turn the rule on", async () => {
      expect(await verifierPrompt([...three, finding({ line: 5 })], { commentsPointToDocs: true })).not.toContain(VERIFY_COMMENT_RULE);
      expect(await verifierPrompt([...three, comment, finding({ line: 5 })], {})).not.toContain(VERIFY_COMMENT_RULE);
    });
  });

  test("five candidates: drops a proved refutation, degrades a bad one, marks pre-existing, moves a severity, leaves the unanswered inconclusive", async () => {
    const provider = new FakeProvider([batch(five)]);
    const verifier = new FakeProvider(
      [
        asVerifier([
          {
            id: "c1",
            verdict: "refuted",
            reason: "a is set on line 1",
            checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }],
            disproof: { snapshot: "head", path: "src/a.ts", line: 1 },
          },
          {
            id: "c2",
            verdict: "refuted",
            reason: "see the guard",
            checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
            disproof: { snapshot: "head", path: "src/a.ts", line: 99 },
          },
          {
            id: "c3",
            verdict: "supported",
            reason: "c is wrong",
            checked: [{ snapshot: "head", path: "src/a.ts", line: 3 }],
            origin: "pre-existing",
            originReason: "the same line is in the base",
            originEvidence: [{ snapshot: "base", path: "src/a.ts", line: 3 }],
          },
          {
            id: "c4",
            verdict: "supported",
            reason: "true but minor",
            checked: [{ snapshot: "head", path: "src/a.ts", line: 4 }],
            severity: "consider",
          },
        ]),
      ],
      "Fake Verifier 9 via Fake CLI 0.1",
    );
    const base = baseSnapshot();
    const { deps: d } = deps(provider, verifier, base.make);
    const result = await reviewChange(branchInput(), options(), d);

    expect(result.format).toBe("wachiman.review-result/2");
    // The proved refutation is gone; the bad one counts as doubt (low confidence, so a fix becomes a question).
    expect(result.findings.map((f) => [f.line, f.severity, f.topic, f.confidence, f.verification.status, f.origin, f.tier])).toEqual([
      [2, "fix", "question", "low", "inconclusive", "unknown", "Important"],
      [3, "fix", "bug", "high", "supported", "pre-existing", "Pre-existing"],
      [4, "consider", "bug", "high", "supported", "unknown", "Nit"],
      [5, "fix", "question", "low", "inconclusive", "unknown", "Important"],
    ]);
    expect(result.findings[0].verification).toMatchObject({ claimed: "refuted" });
    expect(result.findings[3].verification.reason).toStartWith("not verified:");
    expect(result.verification).toMatchObject({
      status: "partial",
      costUsd: 0.3,
      dropped: 1,
      inconclusive: 2,
      label: "Fake Verifier 9 via Fake CLI 0.1",
    });
    expect(result.verification?.entries.map((e) => [e.id, e.status, e.claimed, e.outcome, e.origin])).toEqual([
      ["c1", "refuted", undefined, "dropped", "unknown"],
      ["c2", "inconclusive", "refuted", "degraded", "unknown"],
      ["c3", "supported", undefined, "kept", "pre-existing"],
      ["c4", "supported", undefined, "moved", "unknown"],
      ["c5", "inconclusive", "none", "degraded", "unknown"],
    ]);

    // The verifier is its own call on its own adapter; it can read the head and the base; its cost is the review's.
    expect(provider.requests).toHaveLength(1);
    expect(verifier.requests).toHaveLength(1);
    expect(verifier.requests[0].allowedTools).toEqual(["read", "glob", "grep"]);
    expect(verifier.requests[0].addDirs).toContain(base.made.dir);
    expect(verifier.requests[0].prompt).toContain("read-only copy of the base commit");
    expect(verifier.requests[0].prompt).toContain('<candidate id="c1" severity="fix" topic="bug" confidence="high" at="src/a.ts:1">');
    expect(base.made).toMatchObject({ acquired: 1, released: 1 });
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.5);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    expect(validate(resultV1Schema, JSON.parse(JSON.stringify(toResultV1(result))))).toEqual([]);

    expect(review(result).body).not.toContain("a is refuted");
  });

  test("a verifier stop keeps the verdicts it returned and marks every other candidate not verified", async () => {
    const provider = new FakeProvider([batch(five)]);
    const verifier = new FakeProvider([
      asVerifier(
        [
          { id: "c1", verdict: "supported", reason: "yes", checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }] },
          { id: "c2", verdict: "supported", reason: "yes", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] },
        ],
        { terminalReason: "budget", isError: true },
      ),
    ]);
    const { deps: d } = deps(provider, verifier);
    const result = await reviewChange(branchInput(), options(), d);

    expect(result.verification).toMatchObject({ status: "partial", stop: { kind: "budget" }, dropped: 0, inconclusive: 3 });
    expect(result.verification?.entries.map((e) => [e.id, e.status])).toEqual([
      ["c1", "supported"],
      ["c2", "supported"],
      ["c3", "inconclusive"],
      ["c4", "inconclusive"],
      ["c5", "inconclusive"],
    ]);
    expect(result.verification?.entries.slice(2).every((e) => e.reason === "not verified: budget")).toBe(true);
    // A stop is not doubt: the unanswered findings keep their severity and confidence.
    expect(result.findings.map((f) => [f.severity, f.confidence])).toEqual(five.map(() => ["fix", "high"]));
    const body = review(result).body;
    expect(body).toContain("partly verified by Fake Model 1 via Fake CLI 0.1 (stopped: budget): 0 dropped, 3 inconclusive");
    expect(body).toContain("**Partly verified**");
  });

  test("a failed verifier call posts every finding unverified and says so", async () => {
    const provider = new FakeProvider([
      batch(three),
      () => ({ isError: true, terminalReason: "error", errorText: "overloaded", costUsd: 0.05 }),
    ]);
    const { deps: d, warnings } = deps(provider);
    const result = await reviewChange(branchInput(), options(), d);

    expect(result.findings.map((f) => [f.line, f.severity, f.confidence, f.verification.status])).toEqual([
      [2, "fix", "high", "inconclusive"],
      [3, "fix", "high", "inconclusive"],
      [1, "fix", "high", "inconclusive"],
    ]);
    expect(result.verification).toMatchObject({ status: "failed", dropped: 0, inconclusive: 3, costUsd: 0.05, stop: { kind: "error" } });
    expect(result.verification?.entries.every((e) => e.reason === "not verified: error")).toBe(true);
    expect(warnings.some((w) => w.includes("posted unverified"))).toBe(true);
    const body = review(result).body;
    expect(body).toContain("**Not verified**");
    expect(body).toContain("verification failed");
  });

  test("a rate-limit or billing stop is a quota stop", async () => {
    const provider = new FakeProvider([
      batch(three),
      () => ({ isError: true, terminalReason: "error", providerError: "rate_limit", errorText: "slow down", costUsd: 0 }),
    ]);
    const result = await reviewChange(branchInput(), options(), deps(provider).deps);
    expect(result.verification).toMatchObject({ status: "failed", stop: { kind: "quota" } });
  });

  test("an answer that is not a verdict list is failed, not salvaged", async () => {
    const provider = new FakeProvider([batch(three), () => ({ costUsd: 0.1, structuredOutput: { verdicts: "c1: supported" } })]);
    const result = await reviewChange(branchInput(), options(), deps(provider).deps);
    expect(result.verification?.status).toBe("failed");
    expect(result.findings).toHaveLength(3);
  });

  test("a schema-invalid envelope is not used, even when it carries a valid refutation", async () => {
    const provider = new FakeProvider([batch(three)]);
    const refutation = {
      id: "c1",
      verdict: "refuted",
      reason: "b is set on line 2",
      checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
      disproof: { snapshot: "head", path: "src/a.ts", line: 2 },
    };
    const verifier = new FakeProvider([
      () => ({ costUsd: 0.2, structuredOutput: { verdicts: [refutation], notes: "an extra field the schema forbids" } }),
    ]);
    const result = await reviewChange(branchInput(), options(), deps(provider, verifier).deps);
    expect(result.verification).toMatchObject({ status: "failed", dropped: 0, inconclusive: 3 });
    expect(result.findings).toHaveLength(3);
    // The same envelope without the violation does drop the finding.
    const clean = new FakeProvider([() => ({ costUsd: 0.2, structuredOutput: { verdicts: [refutation] } })]);
    expect((await reviewChange(branchInput(), options(), deps(new FakeProvider([batch(three)]), clean).deps)).verification?.dropped).toBe(
      1,
    );
    // A wrong enum inside one verdict also voids the whole envelope.
    const wrongEnum = new FakeProvider([
      () => ({ costUsd: 0.2, structuredOutput: { verdicts: [refutation, { id: "c2", verdict: "maybe", reason: "x", checked: [] }] } }),
    ]);
    const second = await reviewChange(branchInput(), options(), deps(new FakeProvider([batch(three)]), wrongEnum).deps);
    expect(second.verification).toMatchObject({ status: "failed", dropped: 0 });
    expect(second.findings).toHaveLength(3);
  });

  test("a verifier call that throws is counted at its cap and the review still posts", async () => {
    const provider = new FakeProvider([batch(three)]);
    const { deps: d } = deps(provider);
    const result = await reviewChange(branchInput(), options({ totalBudgetUsd: 2 }), d);
    expect(result.findings).toHaveLength(3);
    expect(result.verification?.status).toBe("failed");
    // The batches had 2 − 1 (the reserve); the verifier got what was left: 2 − 0.2.
    expect(result.verification?.costUsd).toBeCloseTo(1.8);
  });

  test("no budget left: skipped, findings posted unverified, no call", async () => {
    const provider = new FakeProvider([batch(three, 0.98)]);
    const verifier = new FakeProvider([asVerifier([])]);
    const { deps: d } = deps(provider, verifier);
    const result = await reviewChange(branchInput(), options({ totalBudgetUsd: 1 }), d);
    expect(verifier.requests).toHaveLength(0);
    expect(result.verification).toMatchObject({ status: "skipped", costUsd: 0, stop: { kind: "budget" } });
    expect(result.findings.every((f) => f.verification.status === "inconclusive")).toBe(true);
  });

  test("the base snapshot is made lazily, once, and released even when the call fails", async () => {
    const none = baseSnapshot();
    const noFindings = new FakeProvider([batch([finding({ severity: "info", topic: "docs" })])]);
    await reviewChange(branchInput(), options(), deps(noFindings, undefined, none.make).deps);
    expect(none.made.acquired).toBe(0);

    const failing = baseSnapshot();
    const provider = new FakeProvider([batch(three), () => ({ isError: true, terminalReason: "error", errorText: "boom" })]);
    await reviewChange(branchInput(), options(), deps(provider, undefined, failing.make).deps);
    expect(failing.made).toMatchObject({ acquired: 1, released: 1 });
  });

  test("the base snapshot is released when the verifier's temp directory cannot be made", async () => {
    const leaking = baseSnapshot();
    const provider = new FakeProvider([batch(three)]);
    const before = process.env.TMPDIR;
    // Acquiring the snapshot breaks the temp directory, so the next step (mkdtemp) throws.
    const make = () => {
      const snap = leaking.make();
      process.env.TMPDIR = join(snap.dir, "missing", "tmp");
      return snap;
    };
    try {
      await expect(reviewChange(branchInput(), options(), deps(provider, undefined, make).deps)).rejects.toThrow();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(leaking.made).toMatchObject({ acquired: 1, released: 1 });
  });

  test("a base snapshot that cannot be made warns and the review goes on without base evidence", async () => {
    const provider = new FakeProvider([batch(three)]);
    const verifier = new FakeProvider([
      asVerifier([
        {
          id: "c1",
          verdict: "supported",
          reason: "yes",
          checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
          origin: "pre-existing",
          originReason: "old",
          originEvidence: [{ snapshot: "base", path: "src/a.ts", line: 2 }],
        },
      ]),
    ]);
    const { deps: d, warnings } = deps(provider, verifier, () => {
      throw new Error("git is gone");
    });
    const result = await reviewChange(branchInput(), options(), d);
    expect(warnings.some((w) => w.includes("base snapshot could not be made"))).toBe(true);
    expect(verifier.requests[0].prompt).toContain("base snapshot is not available");
    // No base to cite: the pre-existing claim is not accepted.
    expect(result.findings[0]).toMatchObject({ origin: "unknown", tier: "Important" });
  });

  test("a disproof that leaves the snapshot through a symlink is not accepted", async () => {
    const input = branchInput();
    const outside = mkdtempSync(join(tmpdir(), "verify-outside-"));
    writeFileSync(join(outside, "secret.ts"), "x\n".repeat(50));
    symlinkSync(join(outside, "secret.ts"), join(input.headDir as string, "src/link.ts"));
    expect(existsSync(join(input.headDir as string, "src/link.ts"))).toBe(true);
    const provider = new FakeProvider([batch([finding({ line: 2 })])]);
    const verifier = new FakeProvider([
      asVerifier([
        {
          id: "c1",
          verdict: "refuted",
          reason: "guarded",
          checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
          disproof: { snapshot: "head", path: "src/link.ts", line: 10 },
        },
      ]),
    ]);
    const result = await reviewChange(input, options(), deps(provider, verifier).deps);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].verification).toMatchObject({ status: "inconclusive", claimed: "refuted" });
  });

  test("the reserve is taken before the batches: when they cannot run past it, the verifier still runs", async () => {
    // $1 in total: the reserve is half, $0.50. The first batch spends exactly that, so the second
    // is not reached, and the verifier gets what is left of the total.
    const twoFiles = branchInput();
    twoFiles.files.push({
      filename: "src/b.ts",
      additions: 2,
      deletions: 0,
      patch: "@@ -0,0 +1,2 @@\n+export const d = 4;\n+export const e = 5;",
    });
    const provider = new FakeProvider([batch([finding({})], 0.5)]);
    const verifier = new FakeProvider([
      asVerifier([{ id: "c1", verdict: "supported", reason: "yes", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] }], {
        costUsd: 0.1,
      }),
    ]);
    const { deps: d } = deps(provider, verifier);
    const result = await reviewChange(twoFiles, options({ totalBudgetUsd: 1, batchLines: 1 }), d);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].maxBudgetUsd).toBeCloseTo(0.5);
    expect(result.batches.map((b) => b.status)).toEqual(["reviewed", "not run: budget spent"]);
    expect(verifier.requests).toHaveLength(1);
    expect(verifier.requests[0].maxBudgetUsd).toBeCloseTo(0.5);
    expect(result.verification?.status).toBe("verified");
  });

  test("verifyMinSeverity fix: the nit is never sent, stays unverified, and the record counts only what was asked", async () => {
    const mixed = [
      finding({ line: 1, title: "a nit", severity: "consider" }),
      finding({ line: 2, title: "a fix", severity: "fix" }),
      finding({ line: 3, title: "a blocker", severity: "blocker" }),
    ];
    const provider = new FakeProvider([batch(mixed)]);
    const verifier = new FakeProvider([
      asVerifier([
        { id: "c1", verdict: "supported", reason: "holds", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] },
        { id: "c2", verdict: "supported", reason: "holds", checked: [{ snapshot: "head", path: "src/a.ts", line: 3 }] },
      ]),
    ]);
    const { deps: d } = deps(provider, verifier);
    const opts = options();
    const result = await reviewChange(branchInput(), { ...opts, verify: { ...opts.verify!, minSeverity: "fix" } }, d);
    const prompt = verifier.requests[0].prompt!;
    expect(prompt).toContain("a fix");
    expect(prompt).toContain("a blocker");
    expect(prompt).not.toContain("a nit");
    expect(prompt.match(/<candidate /g)).toHaveLength(2);
    expect(result.verification).toMatchObject({ status: "verified", dropped: 0, inconclusive: 0 });
    expect(result.verification?.entries.map((e) => [e.id, e.title, e.status])).toEqual([
      ["c1", "a fix", "supported"],
      ["c2", "a blocker", "supported"],
    ]);
    const nit = result.findings.find((f) => f.title === "a nit")!;
    expect(nit.verification).toMatchObject({ status: "unverified" });
    expect(result.findings.find((f) => f.title === "a fix")!.verification.status).toBe("supported");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("verifyMinSeverity blocker with only nits and fixes: no verifier call, no cost, every finding posted unverified", async () => {
    const provider = new FakeProvider([batch([finding({ title: "a fix" }), finding({ line: 3, title: "a nit", severity: "consider" })])]);
    const verifier = new FakeProvider([]);
    const { deps: d } = deps(provider, verifier);
    const opts = options();
    const result = await reviewChange(branchInput(), { ...opts, verify: { ...opts.verify!, minSeverity: "blocker" } }, d);
    expect(verifier.requests).toHaveLength(0);
    expect(result.verification).toMatchObject({ status: "nothing", costUsd: 0, entries: [] });
    expect(result.findings.map((f) => f.verification.status)).toEqual(["unverified", "unverified"]);
  });

  test("the verifier caps maxTurns at VERIFY_MAX_TURNS and honors a lower configured cap", async () => {
    const provider = new FakeProvider([batch([finding({})])]);
    const verifier = new FakeProvider([asVerifier([])]);
    await reviewChange(branchInput(), options({ maxTurns: 40 }), deps(provider, verifier).deps);
    expect(verifier.requests[0].maxTurns).toBe(VERIFY_MAX_TURNS);

    const provider2 = new FakeProvider([batch([finding({})])]);
    const verifier2 = new FakeProvider([asVerifier([])]);
    await reviewChange(branchInput(), options({ maxTurns: 8 }), deps(provider2, verifier2).deps);
    expect(verifier2.requests[0].maxTurns).toBe(8);
  });

  test("the config setting reaches the options, and without a graph the verifier prompt has none", async () => {
    expect(reviewOptionsOf(loadConfig({ WACHIMAN_VERIFY: "1", WACHIMAN_VERIFY_MIN_SEVERITY: "fix" }), 5).verify?.minSeverity).toBe("fix");
    expect(reviewOptionsOf(loadConfig({ WACHIMAN_VERIFY: "1" }), 5).verify?.minSeverity).toBe("consider");
    const provider = new FakeProvider([batch(three)]);
    const verifier = new FakeProvider([asVerifier([])]);
    const { deps: d } = deps(provider, verifier);
    await reviewChange(branchInput(), options(), d);
    expect(verifier.requests[0].prompt).not.toContain("context-graph");
  });

  test("no finding above info: no verifier call, no cost", async () => {
    const provider = new FakeProvider([batch([finding({ severity: "info", topic: "docs" })])]);
    const { deps: d } = deps(provider);
    const result = await reviewChange(branchInput(), options(), d);
    expect(provider.requests).toHaveLength(1);
    expect(result.verification).toMatchObject({ status: "nothing", costUsd: 0, entries: [] });
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.2);
    expect(review(result).body).not.toContain("verif");
  });

  test("a finding the verifier left inconclusive collapses with a question already on its line", async () => {
    const provider = new FakeProvider([
      batch([
        finding({ line: 2, title: "b is wrong" }),
        finding({ line: 2, title: "is b meant?", topic: "question", severity: "consider" }),
      ]),
    ]);
    const verifier = new FakeProvider([
      () => ({
        structuredOutput: {
          verdicts: [
            { id: "c1", verdict: "inconclusive", reason: "cannot tell", checked: [] },
            { id: "c2", verdict: "supported", reason: "yes", checked: [] },
          ],
        },
      }),
    ]);
    const { deps: d } = deps(provider, verifier);
    const result = await reviewChange(branchInput(), options(), d);
    expect(result.findings.map((f) => [f.line, f.topic, f.severity, f.title])).toEqual([[2, "question", "fix", "b is wrong"]]);
  });

  test("after the provider refused a batch, the verifier is not called and the record says why", async () => {
    const twoFiles = branchInput();
    twoFiles.files.push({
      filename: "src/b.ts",
      additions: 2,
      deletions: 0,
      patch: "@@ -0,0 +1,2 @@\n+export const d = 4;\n+export const e = 5;",
    });
    const credit = "API Error: 400 Your credit balance is too low to access the Anthropic API.";
    const provider = new FakeProvider([
      batch([finding({})]),
      () => ({ isError: true, terminalReason: "error", turns: 1, errorText: credit, providerError: "billing" }),
    ]);
    const verifier = new FakeProvider([]);
    const { deps: d } = deps(provider, verifier);
    const result = await reviewChange(twoFiles, options({ batchLines: 1 }), d);
    expect(verifier.requests).toHaveLength(0);
    expect(result.verification).toMatchObject({ status: "failed", costUsd: 0, stop: { kind: "error" } });
    expect(result.verification?.stop?.detail).toContain("credit balance");
    expect(result.findings).toHaveLength(1);
  });

  test("without its own adapter the record names the reviewer's model and effort, the ones that ran", async () => {
    const provider = new FakeProvider([
      batch([finding({})]),
      () => ({ structuredOutput: { verdicts: [{ id: "c1", verdict: "supported", reason: "yes", checked: [] }] } }),
    ]);
    const { deps: d } = deps(provider);
    const opts = options();
    const result = await reviewChange(branchInput(), opts, d);
    expect(result.verification).toMatchObject({ status: "verified", model: opts.model, effort: opts.effort });
  });

  test("when opted in: the reserve is taken out of the batches' budget", async () => {
    // $1 in total: the reserve is half, so the batch gets $0.50 instead of its usual $0.75.
    const provider = new FakeProvider([batch(three)]);
    const { deps: d } = deps(provider);
    const result = await reviewChange(branchInput(), reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "1" }), 1), d);
    expect(provider.requests[0].maxBudgetUsd).toBeCloseTo(0.5);
    expect(result.verification).toBeDefined();
  });

  test("with WACHIMAN_VERIFY=0: no reserve, no call, no verification block", async () => {
    const provider = new FakeProvider([batch(three)]);
    const { deps: d } = deps(provider);
    const result = await reviewChange(branchInput(), reviewOptionsOf(explicitConfig({}), 5), d);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].maxBudgetUsd).toBeCloseTo(0.75);
    expect(result.verification).toBeUndefined();
    expect(result.findings).toHaveLength(3);
    expect(result.findings.every((f) => f.verification.status === "unverified" && f.origin === "unknown")).toBe(true);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  describe("a cross-provider verifier", () => {
    const twoFiles = () => {
      const input = branchInput();
      input.files.push({
        filename: "src/b.ts",
        additions: 2,
        deletions: 0,
        patch: "@@ -0,0 +1,2 @@\n+export const d = 4;\n+export const e = 5;",
      });
      return input;
    };
    const credit = "API Error: 400 Your credit balance is too low to access the Anthropic API.";
    const refusedBatch = () => ({
      isError: true,
      terminalReason: "error" as const,
      turns: 1,
      errorText: credit,
      providerError: "billing" as const,
    });
    const verifyRequests = (provider: FakeProvider) =>
      provider.requests.filter((request) => JSON.stringify(request.outputSchema ?? {}).includes('"verdicts"'));
    const supported = (costUsd = 0.2, usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) => ({
      costUsd,
      usage,
      structuredOutput: {
        verdicts: [{ id: "c1", verdict: "supported", reason: "ok", checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }] }],
      },
    });

    test("still runs after the primary refused a batch and does not fall back to the refused primary", async () => {
      const provider = new FakeProvider([batch([finding({})]), refusedBatch]);
      const verifier = new FakeProvider(
        [() => ({ isError: true, terminalReason: "error", errorText: "down", costUsd: 0.05 })],
        "Other Verifier 1",
        "other",
      );
      const { deps: d, warnings } = deps(provider, verifier);
      const result = await reviewChange(twoFiles(), options({ batchLines: 1 }), d);
      expect(verifyRequests(provider)).toHaveLength(0);
      expect(verifier.requests).toHaveLength(1);
      expect(result.verification).toMatchObject({ status: "failed", label: "Other Verifier 1", costUsd: 0.05 });
      expect(warnings.some((w) => w.includes("falling back"))).toBe(false);
    });

    test("runs after a refusal when it answers", async () => {
      const provider = new FakeProvider([batch([finding({})]), refusedBatch]);
      const verifier = new FakeProvider([() => supported()], "Other Verifier 1", "other");
      const { deps: d } = deps(provider, verifier);
      const result = await reviewChange(twoFiles(), options({ batchLines: 1 }), d);
      expect(verifier.requests).toHaveLength(1);
      expect(result.verification).toMatchObject({ status: "verified", label: "Other Verifier 1", model: options().verify?.model });
    });

    test("fails back once to the primary provider, folding cost and usage and naming the answering adapter", async () => {
      const provider = new FakeProvider([
        batch([finding({})]),
        () =>
          supported(0.4, {
            input: 40,
            output: 4,
            cacheRead: 0,
            cacheWrite: 0,
          }),
      ]);
      const verifier = new FakeProvider(
        [
          () => ({
            isError: true,
            terminalReason: "error",
            errorText: "down",
            costUsd: 0.3,
            usage: { input: 30, output: 3, cacheRead: 0, cacheWrite: 0 },
          }),
        ],
        "Other Verifier 1",
        "other",
      );
      const { deps: d, warnings } = deps(provider, verifier);
      const opts = options();
      const result = await reviewChange(branchInput(), opts, d);
      expect(provider.requests).toHaveLength(2);
      expect(verifier.requests).toHaveLength(1);
      expect(provider.requests[1].maxBudgetUsd).toBeCloseTo(4.5);
      expect(verifyRequests(provider)).toHaveLength(1);
      expect(result.verification).toMatchObject({ status: "verified", model: opts.model, label: "Fake Model 1 via Fake CLI 0.1" });
      expect(result.verification?.costUsd).toBeCloseTo(0.7);
      expect(result.execution.costUsdEstimate).toBeCloseTo(0.9);
      expect(result.execution.usage.input).toBe(70);
      expect(result.execution.usage.output).toBe(7);
      expect(warnings.some((w) => w.includes("falling back to fake"))).toBe(true);
    });

    test("a cross-provider verifier stopping on turns without verdicts falls back to the primary", async () => {
      const provider = new FakeProvider([batch([finding({})]), () => supported()]);
      const verifier = new FakeProvider([() => ({ isError: true, terminalReason: "turns", costUsd: 0.2 })], "Other Verifier 1", "other");
      const { deps: d, warnings } = deps(provider, verifier);
      const result = await reviewChange(branchInput(), options(), d);
      expect(verifier.requests).toHaveLength(1);
      expect(provider.requests).toHaveLength(2);
      expect(verifyRequests(provider)).toHaveLength(1);
      expect(warnings.some((w) => w.includes("falling back to fake"))).toBe(true);
      expect(result.verification).toMatchObject({ status: "verified" });
    });

    test("a throwing verifier is charged its budget cap and fails open without a second call", async () => {
      const provider = new FakeProvider([batch([finding({})])]);
      const verifier = new FakeProvider(
        [
          () => {
            throw new Error("verifier process died");
          },
        ],
        "Other Verifier 1",
        "other",
      );
      const { deps: d, warnings } = deps(provider, verifier);
      const result = await reviewChange(branchInput(), options(), d);
      expect(provider.requests).toHaveLength(1);
      expect(verifyRequests(provider)).toHaveLength(0);
      expect(verifier.requests).toHaveLength(1);
      expect(warnings.some((w) => w.includes("no budget left to fall back"))).toBe(true);
      expect(result.verification).toMatchObject({ status: "failed", label: "Other Verifier 1" });
    });

    test("keeps partial verdicts on an error stop and does not fall back", async () => {
      const provider = new FakeProvider([batch(three)]);
      const verifier = new FakeProvider(
        [
          () => ({
            isError: true,
            terminalReason: "error",
            errorText: "dropped",
            costUsd: 0.25,
            structuredOutput: {
              verdicts: [{ id: "c1", verdict: "supported", reason: "ok", checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }] }],
            },
          }),
        ],
        "Other Verifier 1",
        "other",
      );
      const { deps: d, warnings } = deps(provider, verifier);
      const result = await reviewChange(branchInput(), options(), d);
      expect(provider.requests).toHaveLength(1);
      expect(verifier.requests).toHaveLength(1);
      expect(result.verification).toMatchObject({ status: "partial", stop: { kind: "error" }, label: "Other Verifier 1" });
      expect(result.verification?.entries.find((e) => e.id === "c1")?.status).toBe("supported");
      expect(warnings.some((w) => w.includes("falling back"))).toBe(false);
    });

    test("is not retried when the remaining budget is below the batch minimum", async () => {
      const provider = new FakeProvider([batch([finding({})])]);
      const verifier = new FakeProvider(
        [() => ({ isError: true, terminalReason: "error", errorText: "down", costUsd: 0.77 })],
        "Other Verifier 1",
        "other",
      );
      const { deps: d, warnings } = deps(provider, verifier);
      const result = await reviewChange(branchInput(), { ...options(), totalBudgetUsd: 1 }, d);
      expect(provider.requests).toHaveLength(1);
      expect(verifyRequests(provider)).toHaveLength(0);
      expect(verifier.requests).toHaveLength(1);
      expect(warnings.some((w) => w.includes("no budget left"))).toBe(true);
      expect(result.verification).toMatchObject({ status: "failed", label: "Other Verifier 1", stop: { kind: "error" } });
      expect(result.findings.every((f) => f.verification.status === "inconclusive")).toBe(true);
    });
  });
});
