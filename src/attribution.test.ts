import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attributionLogLine,
  buildCandidateTraces,
  buildEvidenceTrace,
  buildVerificationReconciliation,
  classifyObligationDispositions,
  reconcileVerification,
  stageLabelsOf,
} from "./attribution";
import { reviewChange, reviewOptionsOf, type CoreDeps, type ReviewInput, type ReviewOutput } from "./engine";
import { emptyEvidence } from "./evidence";
import { toResultV1, type ResultVerificationV2 } from "./formats";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "./providers/types";
import { buildStateBlock, decodeStateBlock, encodeStateBlock, noFindings } from "./review-state";
import { explicitConfig } from "./test-config";
import { validate } from "../test/support/json-schema";

const ROOT = join(import.meta.dir, "..");
const resultSchemaV2 = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

class ScriptedProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly script: ((req: ProviderRequest) => Partial<ProviderResult>)[]) {}
  preflight() {}
  modelLabel() {
    return "Fake Sonnet via Fake CLI 1.0";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error(`unexpected request #${this.requests.length}`);
    return { costUsd: 0.01, turns: 1, durationMs: 5, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

describe("W1 attribution helpers", () => {
  test("stageLabelsOf returns deduplicated stage calls or unknown", () => {
    expect(stageLabelsOf(undefined)).toEqual(["unknown"]);
    expect(stageLabelsOf([])).toEqual(["unknown"]);
    expect(
      stageLabelsOf([
        { call: "patrol-v2", provider: "claude", model: "sonnet" },
        { call: "patrol-v2", provider: "claude", model: "sonnet" },
        { call: "squad:specialist", provider: "claude", model: "sonnet" },
      ]),
    ).toEqual(["patrol-v2", "squad:specialist"]);
  });

  test("reconcileVerification repairs drifted dropped/inconclusive counts from entries", () => {
    const drifted: ResultVerificationV2 = {
      status: "verified",
      model: "claude-sonnet",
      effort: "high",
      costUsd: 0.02,
      dropped: 0, // intentionally stale vs entries
      inconclusive: 0,
      entries: [
        {
          id: "c1",
          path: "src/a.ts",
          line: 10,
          title: "first",
          topic: "bug",
          severity: "fix",
          status: "refuted",
          origin: "unknown",
          reason: "guarded",
          checked: [{ snapshot: "head", path: "src/a.ts", line: 10 }],
          disproof: { snapshot: "head", path: "src/a.ts", line: 9 },
          outcome: "dropped",
          sources: [{ call: "patrol-v2" }],
        },
        {
          id: "c2",
          path: "src/a.ts",
          line: 20,
          title: "second",
          topic: "bug",
          severity: "fix",
          status: "inconclusive",
          origin: "unknown",
          reason: "unclear",
          checked: [{ snapshot: "head", path: "src/a.ts", line: 20 }],
          outcome: "degraded",
          sources: [{ call: "squad:specialist" }],
        },
      ],
    };
    const reconciled = reconcileVerification(drifted)!;
    expect(reconciled.dropped).toBe(1);
    expect(reconciled.inconclusive).toBe(1);

    const check = buildVerificationReconciliation(reconciled, []);
    expect(check).toEqual({
      checked: 2,
      droppedFromEntries: 1,
      droppedReported: 1,
      inconclusiveFromEntries: 1,
      inconclusiveReported: 1,
      publishedCandidates: 0,
      consistent: true,
    });
  });

  test("buildCandidateTraces preserves originating stage for dropped, muted, and published candidates", () => {
    const verification: ResultVerificationV2 = {
      status: "verified",
      model: "claude-sonnet",
      effort: "high",
      costUsd: 0.02,
      dropped: 1,
      inconclusive: 0,
      entries: [
        {
          id: "c1",
          path: "src/a.ts",
          line: 5,
          title: "dropped defect",
          topic: "bug",
          severity: "fix",
          status: "refuted",
          origin: "unknown",
          reason: "false",
          checked: [{ snapshot: "head", path: "src/a.ts", line: 5 }],
          outcome: "dropped",
          sources: [{ call: "patrol-v2" }],
        },
        {
          id: "c2",
          path: "src/b.ts",
          line: 8,
          title: "muted nit",
          topic: "cleanup",
          severity: "consider",
          status: "supported",
          origin: "introduced",
          reason: "true",
          checked: [{ snapshot: "head", path: "src/b.ts", line: 8 }],
          outcome: "kept",
          sources: [{ call: "patrol-v2" }],
        },
        {
          id: "c3",
          path: "src/c.ts",
          line: 12,
          title: "published break",
          topic: "bug",
          severity: "blocker",
          status: "supported",
          origin: "introduced",
          reason: "real",
          checked: [{ snapshot: "head", path: "src/c.ts", line: 12 }],
          outcome: "kept",
          sources: [{ call: "squad:specialist" }],
        },
      ],
    };
    const traces = buildCandidateTraces({
      verification,
      published: [
        {
          path: "src/c.ts",
          line: 12,
          severity: "blocker",
          topic: "bug",
          confidence: "high",
          title: "published break",
          body: "secret private snippet",
          origin: "introduced",
          tier: "Important",
          sources: [{ call: "squad:specialist" }],
          verification: { candidateId: "c3", status: "supported", reason: "real", checked: [] },
        },
      ],
      muted: [{ path: "src/b.ts", line: 8, severity: "consider", topic: "cleanup", title: "muted nit", entry: "e1", reason: "known" }],
    });
    expect(traces).toEqual([
      {
        id: "c1",
        stages: ["patrol-v2"],
        severity: "fix",
        topic: "bug",
        verificationStatus: "refuted",
        verificationOutcome: "dropped",
        publicationDisposition: "dropped_refuted",
      },
      {
        id: "c2",
        stages: ["patrol-v2"],
        severity: "consider",
        topic: "cleanup",
        verificationStatus: "supported",
        verificationOutcome: "kept",
        publicationDisposition: "muted",
      },
      {
        id: "c3",
        stages: ["squad:specialist"],
        severity: "blocker",
        topic: "bug",
        verificationStatus: "supported",
        verificationOutcome: "kept",
        publicationDisposition: "published",
      },
    ]);

    // Post-verdict deduplicated candidate (kept by verifier, neither published nor muted) -> "deduped"
    const dedupedTraces = buildCandidateTraces({
      verification: {
        ...verification,
        entries: [verification.entries[2]!],
      },
      published: [],
      muted: [],
    });
    expect(dedupedTraces[0]!.publicationDisposition).toBe("deduped");
  });

  test("classifyObligationDispositions maps findings, open/closed contracts, unproven claims, and unresolved", () => {
    const out = classifyObligationDispositions(
      "batch 1/1",
      [
        {
          questionId: "secret-redaction",
          obligationId: "secret-redaction:traversal",
          locations: ["src/scrub.py"],
          keywords: ["dict", "key"],
        },
        {
          questionId: "secret-redaction",
          obligationId: "secret-redaction:representation",
          locations: ["src/scrub.py"],
          keywords: ["percent", "regex"],
        },
        {
          questionId: "secret-redaction",
          obligationId: "secret-redaction:hook-reachability",
          locations: ["src/scrub.py"],
          keywords: ["hook", "before_send"],
        },
      ],
      {
        findings: [{ path: "src/scrub.py", title: "Dict keys are left unmasked", body: "Scrubber copies keys directly." }],
        contracts: [
          {
            action: "before_send hook registration",
            location: "src/scrub.py:50",
            status: "open",
            evidence: ["src/scrub.py:50"],
            open_question: "Does hook receive nested dicts?",
          },
        ],
        hunk_ledger: [],
      },
    );
    expect(out.map((o) => [o.obligationId, o.patrolDisposition])).toEqual([
      ["secret-redaction:traversal", "finding"],
      ["secret-redaction:representation", "unresolved"],
      ["secret-redaction:hook-reachability", "contract_open"],
    ]);

    // Regression: a contract citing only the parent questionId must not cross-settle a sibling obligation,
    // and short/substring tokens like `key`/`set` must not match unrelated words like `offset`/`setting`.
    const isolated = classifyObligationDispositions(
      "batch 1/1",
      [
        {
          questionId: "secret-redaction",
          obligationId: "secret-redaction:traversal",
          locations: ["src/scrub.py"],
          keywords: ["dict", "keys", "set", "key"],
        },
        {
          questionId: "secret-redaction",
          obligationId: "secret-redaction:representation",
          locations: ["src/scrub.py"],
          keywords: ["percent", "regex", "%2b"],
        },
      ],
      {
        findings: [{ path: "src/scrub.py", title: "Offset setting reset", body: "Keyboard shortcut reset." }],
        contracts: [
          {
            action: "secret-redaction traversal check",
            location: "src/scrub.py:10",
            status: "closed",
            evidence: ["src/scrub.py:10"],
          },
        ],
        hunk_ledger: [],
      },
    );
    expect(isolated.map((o) => [o.obligationId, o.patrolDisposition])).toEqual([
      ["secret-redaction:traversal", "unresolved"],
      ["secret-redaction:representation", "unresolved"],
    ]);

    // Regression: built-in question ids without explicit keywords use curated domain keywords + file locations
    // (e.g., "scrub"/"mask" settles secret-redaction; an unrelated finding mentioning "success" in another file does not settle log-error-return-success).
    const builtIn = classifyObligationDispositions(
      "batch 1/1",
      [
        { questionId: "secret-redaction", obligationId: "secret-redaction", locations: ["src/scrub.py"] },
        { questionId: "log-error-return-success", obligationId: "log-error-return-success", locations: ["src/worker.ts"] },
      ],
      {
        findings: [
          { path: "src/scrub.py", title: "Scrubber leaves tokens unmasked", body: "Masking skips nested keys." },
          { path: "src/other.ts", title: "Returns success message with wrong casing", body: "Formatting nit." },
        ],
        contracts: [],
        hunk_ledger: [],
      },
    );
    expect(builtIn.map((o) => [o.obligationId, o.patrolDisposition])).toEqual([
      ["secret-redaction", "finding"],
      ["log-error-return-success", "unresolved"],
    ]);
  });

  test("the experimental questions have curated keywords: a finding that names the risk settles the obligation, an unrelated one does not", () => {
    const traced = classifyObligationDispositions(
      "batch 1/1",
      [
        { questionId: "auth-trust-boundary", obligationId: "auth-trust-boundary", locations: ["src/auth/oauth.ts"] },
        { questionId: "per-item-work", obligationId: "per-item-work", locations: ["src/sync/export.ts"] },
      ],
      {
        findings: [
          { path: "src/auth/oauth.ts", title: "PKCE verifier is optional", body: "A request without a verifier skips the check." },
          { path: "src/sync/export.ts", title: "Typo in a variable name", body: "Rename it." },
        ],
        contracts: [],
        hunk_ledger: [],
      },
    );
    expect(traced.map((o) => [o.obligationId, o.patrolDisposition])).toEqual([
      ["auth-trust-boundary", "finding"],
      ["per-item-work", "unresolved"],
    ]);
  });

  test("attributionLogLine is privacy-safe: never leaks paths, titles, or code snippets", () => {
    const doc = emptyEvidence(["src/private/secret_handler.ts"], "No symbols to search.");
    const emptyTrace = buildEvidenceTrace("batch 1/1", { symbols: [], omitted: [] }, doc, { collected: false });
    expect(emptyTrace.truncatedByCap).toBe(false);
    const evidence = buildEvidenceTrace("batch 1/1", { symbols: [], omitted: ["secretHelper"] }, doc, { collected: true });
    expect(evidence.truncatedByCap).toBe(true);
    const line = attributionLogLine({
      triggers: ["secret-redaction"],
      obligations: [
        {
          batch: "batch 1/1",
          questionId: "secret-redaction",
          obligationId: "secret-redaction:representation",
          patrolDisposition: "finding",
        },
      ],
      evidence: [evidence],
      squadTasks: [{ index: 1, playbook: "settle", source: "direct", routingReason: "direct_dispatch", verdict: "safe" }],
      candidates: [
        {
          id: "c1",
          stages: ["patrol-v2"],
          severity: "fix",
          topic: "security",
          verificationStatus: "refuted",
          verificationOutcome: "dropped",
          publicationDisposition: "dropped_refuted",
        },
      ],
      verificationReconciliation: {
        checked: 1,
        droppedFromEntries: 1,
        droppedReported: 1,
        inconclusiveFromEntries: 0,
        inconclusiveReported: 0,
        publishedCandidates: 0,
        consistent: true,
      },
    });
    expect(line.startsWith("wachiman-trace ")).toBe(true);
    expect(line).not.toContain("secret_handler.ts");
    expect(line).not.toContain("secretHelper");
    const parsed = JSON.parse(line.slice("wachiman-trace ".length));
    expect(parsed.verificationReconciliation.droppedFromEntries).toBe(1);
    expect(parsed.candidates[0].stages).toEqual(["patrol-v2"]);
  });

  test("ReviewStateBlock round-trips reconciled verification counts and rejects invalid counts", () => {
    const block = buildStateBlock(
      { status: "complete", findings: noFindings(), verification: { checked: 2, dropped: 1, inconclusive: 0 } },
      { engine: "2.0.0", head: "abc1234", attempt: "11111111-1111-4111-8111-111111111111" },
      0,
    );
    expect(block.verification).toEqual({ checked: 2, dropped: 1, inconclusive: 0 });
    const encoded = encodeStateBlock(block).match(/^<!-- wachi:state ([A-Za-z0-9_-]+) -->$/)![1]!;
    expect(decodeStateBlock(encoded)?.verification).toEqual({ checked: 2, dropped: 1, inconclusive: 0 });

    const invalid = Buffer.from(JSON.stringify({ ...block, verification: { checked: 1, dropped: 1, inconclusive: 1 } }), "utf8").toString(
      "base64url",
    );
    expect(decodeStateBlock(invalid)).toBeNull();
  });
});

describe("W1 end-to-end reviewChange attribution", () => {
  test("records stage origin on dropped and surviving verifier candidates, emits wachiman-trace, validates /2 schema, and strips from /1", async () => {
    const headDir = mkdtempSync(join(tmpdir(), "w1-attr-head-"));
    mkdirSync(join(headDir, "src"));
    writeFileSync(join(headDir, "src/a.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n");

    const base = structuredClone(branchFixture) as ReviewInput;
    const fileA = base.files.find((f) => f.filename === "src/a.ts")!;
    const input: ReviewInput = { ...base, files: [fileA], headDir };

    const patrolOutput: ReviewOutput = {
      files_reviewed: ["src/a.ts"],
      files_skipped: [],
      findings: [
        { path: "src/a.ts", line: 2, severity: "fix", topic: "bug", confidence: "high", title: "real issue", body: "concrete failure" },
        { path: "src/a.ts", line: 3, severity: "fix", topic: "bug", confidence: "high", title: "false alarm", body: "disproved by line 1" },
      ],
      contracts: [],
      thread_replies: [],
      summary: "checked",
      hunk_ledger: [
        {
          hunk: "H1",
          claims: [
            {
              claim: "real issue",
              disposition: "finding",
              evidence: ["src/a.ts:2"],
              why: "breaks",
              if_true_severity: "",
              missing_evidence: "",
            },
          ],
        },
      ],
    };

    const provider = new ScriptedProvider([
      () => ({ structuredOutput: patrolOutput }),
      () => ({
        structuredOutput: {
          verdicts: [
            {
              id: "c1",
              verdict: "supported",
              reason: "confirmed on head",
              checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
            },
            {
              id: "c2",
              verdict: "refuted",
              reason: "guarded by line 1",
              checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }],
              disproof: { snapshot: "head", path: "src/a.ts", line: 1 },
            },
          ],
        },
      }),
    ]);

    const logs: string[] = [];
    const deps: CoreDeps = {
      provider,
      log: (l) => void logs.push(l),
      warn: () => {},
      sleep: () => {},
      rateLimitBackoffMs: 0,
    };
    const opts = {
      ...reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "1", WACHIMAN_ADAPTIVE_SQUAD: "0" }), 5),
      expPrompt: "v2" as const,
      patrolV2: true as const,
    };

    const result = await reviewChange(input, opts, deps);
    expect(validate(resultSchemaV2, result)).toEqual([]);
    expect(result.verification?.dropped).toBe(1);
    expect(result.verification?.entries.find((e) => e.id === "c2")?.sources?.[0]?.call).toBe("patrol-v2");
    expect(result.attribution?.verificationReconciliation).toEqual({
      checked: 2,
      droppedFromEntries: 1,
      droppedReported: 1,
      inconclusiveFromEntries: 0,
      inconclusiveReported: 0,
      publishedCandidates: 1,
      consistent: true,
    });
    expect(result.attribution?.candidates).toEqual([
      {
        id: "c1",
        stages: ["patrol-v2"],
        severity: "fix",
        topic: "bug",
        verificationStatus: "supported",
        verificationOutcome: "kept",
        publicationDisposition: "published",
      },
      {
        id: "c2",
        stages: ["patrol-v2"],
        severity: "fix",
        topic: "bug",
        verificationStatus: "refuted",
        verificationOutcome: "dropped",
        publicationDisposition: "dropped_refuted",
      },
    ]);

    const traceLine = logs.find((l) => l.startsWith("wachiman-trace "));
    expect(traceLine).toBeDefined();
    expect(traceLine).not.toContain("real issue");
    expect(traceLine).not.toContain("src/a.ts");

    const v1 = toResultV1(result);
    expect("attribution" in v1).toBe(false);
  });
});
