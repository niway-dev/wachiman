import { describe, expect, test } from "bun:test";
import type { Finding } from "./engine";
import type { ResultVerificationV2, VerificationEntryV2 } from "./formats";
import type { VerifiedFinding } from "./verify";
import { joinRecords, keepCurrent, unverifiedBy } from "./verify-overlap";

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 1,
  severity: "fix",
  topic: "bug",
  confidence: "high",
  title: "one",
  body: "text",
  ...over,
});
const entry = (id: string, f: Finding, over: Partial<VerificationEntryV2> = {}): VerificationEntryV2 => ({
  id,
  path: f.path,
  line: f.line,
  title: f.title,
  topic: f.topic,
  severity: f.severity,
  status: "supported",
  origin: "introduced",
  reason: "read",
  checked: [],
  outcome: "kept",
  ...over,
});
const record = (entries: VerificationEntryV2[], over: Partial<ResultVerificationV2> = {}): ResultVerificationV2 => ({
  status: "verified",
  model: "m",
  effort: "low",
  costUsd: 0.1,
  entries,
  dropped: 0,
  inconclusive: 0,
  ...over,
});

describe("the verifier's early call against the final list", () => {
  const kept = finding();
  const replaced = finding({ line: 5, title: "two" });
  const better = finding({ line: 5, title: "two, proved", severity: "blocker" });

  test("a finding whose text did not change is not verified again, even with one more source", () => {
    const withSource = { ...kept, sources: [{ call: "squad:specialist" as const, provider: "p", model: "m" }] };
    expect(unverifiedBy([kept, replaced], [withSource, better])).toEqual([better]);
  });

  test("a finding the squad replaced leaves the early result, with its verdict, and the counts follow", () => {
    const sources = [{ call: "squad:specialist" as const, provider: "p", model: "m" }];
    const early = {
      findings: [kept, replaced] as VerifiedFinding[],
      record: record([entry("c1", kept), entry("c2", replaced, { status: "inconclusive" })], { inconclusive: 1 }),
    };
    const now = keepCurrent([kept, replaced], early, [{ ...kept, sources }, better]);
    expect(now.findings.map((f) => f.title)).toEqual(["one"]);
    expect(now.findings[0]!.sources).toEqual(sources);
    expect(now.record.entries.map((e) => e.id)).toEqual(["c1"]);
    expect(now.record.inconclusive).toBe(0);
  });
});

describe("two verifier calls make one record", () => {
  const a = record([entry("c1", finding())]);
  test("costs and entries add up, and equal statuses stay", () => {
    const joined = joinRecords(a, record([entry("c2", finding({ title: "x" }), { outcome: "dropped" })], { costUsd: 0.2 }));
    expect(joined).toMatchObject({ status: "verified", dropped: 1 });
    expect(joined.costUsd).toBeCloseTo(0.3, 9);
    expect(joined.entries).toHaveLength(2);
  });
  test("a call with nothing to verify does not change the other's status; a failed one makes it partial", () => {
    expect(joinRecords(a, record([], { status: "nothing" })).status).toBe("verified");
    expect(joinRecords(record([], { status: "nothing" }), a).status).toBe("verified");
    expect(joinRecords(a, record([], { status: "failed", stop: { kind: "error", detail: "x" } }))).toMatchObject({
      status: "partial",
      stop: { kind: "error" },
    });
  });
});
