import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./config";
import {
  REVIEW_INPUT_FORMAT,
  REVIEW_RESULT_V1,
  REVIEW_RESULT_V2,
  assertReviewInputFormat,
  escalationNote,
  readReviewResultFormat,
  toResultV1,
  type ReviewInput,
  type ReviewResultV1,
  type ReviewResultV2,
} from "./formats";
import { buildRiskMap } from "./risk";
import { checkKeywords, validate } from "../test/support/json-schema";

// docs/architecture.md ("One ReviewResult feeds every sink"): the review input and result are public, versioned JSON formats.

const ROOT = join(import.meta.dir, "..");
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const inputSchema = json("docs/formats/review-input.v1.schema.json");
const resultSchema = json("docs/formats/review-result.v1.schema.json");
const resultSchemaV2 = json("docs/formats/review-result.v2.schema.json");
const fixtures = {
  pullRequest: json("test/fixtures/formats/review-input.pull-request.json") as Omit<ReviewInput, "headDir">,
  branch: json("test/fixtures/formats/review-input.branch.json") as Omit<ReviewInput, "headDir">,
  result: json("test/fixtures/formats/review-result.example.json") as ReviewResultV1,
  resultV2: json("test/fixtures/formats/review-result.v2.example.json") as ReviewResultV2,
  resultV2AsV1: json("test/fixtures/formats/review-result.v2-as-v1.example.json") as ReviewResultV1,
};

/** What a connector holds in memory: the file's content plus the head directory. */
const inMemory = (input: Omit<ReviewInput, "headDir">): ReviewInput => ({ ...input, headDir: "/tmp/head" });
const withoutHeadDir = ({ headDir: _, ...rest }: ReviewInput) => rest;

describe("review formats", () => {
  test("each fixture validates against its schema", () => {
    expect(validate(inputSchema, fixtures.pullRequest)).toEqual([]);
    expect(validate(inputSchema, fixtures.branch)).toEqual([]);
    expect(validate(resultSchema, fixtures.result)).toEqual([]);
    // Negative controls: a later version, and the in-memory headDir written to a file.
    expect(validate(inputSchema, { ...fixtures.pullRequest, format: "wachiman.review-input/2" })).toEqual([
      '$.format: expected "wachiman.review-input/1"',
    ]);
    expect(validate(inputSchema, inMemory(fixtures.branch))).toEqual(['$: unexpected property "headDir"']);
  });

  test("the formats survive a JSON round trip, headDir excepted", () => {
    for (const input of [inMemory(fixtures.pullRequest), inMemory(fixtures.branch)]) {
      const file = withoutHeadDir(input);
      expect(JSON.parse(JSON.stringify(file))).toEqual(file);
      expect(validate(inputSchema, JSON.parse(JSON.stringify(file)))).toEqual([]);
    }
    expect(JSON.parse(JSON.stringify(fixtures.result))).toEqual(fixtures.result);
  });

  test("the core refuses an unknown format with a usage error", () => {
    expect(() => assertReviewInputFormat({ format: "wachiman.review-input/3" })).toThrow(UsageError);
    expect(() => assertReviewInputFormat({ format: "wachiman.review-input/3" })).toThrow(REVIEW_INPUT_FORMAT);
    expect(() => assertReviewInputFormat({})).toThrow(UsageError);
    expect(() => assertReviewInputFormat(inMemory(fixtures.branch))).not.toThrow();
  });

  test("the schemas use only keywords the validator checks", () => {
    expect(() => checkKeywords(inputSchema)).not.toThrow();
    expect(() => checkKeywords(resultSchema)).not.toThrow();
    expect(() => checkKeywords(resultSchemaV2)).not.toThrow();
    expect(() => checkKeywords({ type: "object", properties: { a: { pattern: "x" } } })).toThrow('"pattern"');
    expect(validate({ type: "string", minLength: 1 }, "")).toHaveLength(1);
    expect(validate({ type: "string", minLength: 1 }, "x")).toEqual([]);
  });
});

describe("review result /2", () => {
  const clone = () => structuredClone(fixtures.resultV2);

  test("the /2 fixture validates against the /2 schema, and the schema is closed where the types spec says", () => {
    expect(validate(resultSchemaV2, fixtures.resultV2)).toEqual([]);
    expect(JSON.parse(JSON.stringify(fixtures.resultV2))).toEqual(fixtures.resultV2);
    // Negative controls: a root key nobody declared, a finding without origin, a citation at line 0,
    // a citation in no snapshot, a verification status that is not a status, an account path.
    expect(validate(resultSchemaV2, { ...clone(), configDir: "/home/me/.claude" })).toEqual(['$: unexpected property "configDir"']);
    const noOrigin = clone();
    delete (noOrigin.findings[0] as Partial<(typeof noOrigin.findings)[0]>).origin;
    expect(validate(resultSchemaV2, noOrigin)).toEqual(['$.findings[0]: missing required "origin"']);
    const lineZero = clone();
    lineZero.findings[0].verification.checked[0].line = 0;
    expect(validate(resultSchemaV2, lineZero)).toEqual(["$.findings[0].verification.checked[0].line: 0 is below 1"]);
    const withMember = clone();
    const cited = withMember.findings[0].verification.checked[0] as Record<string, unknown>;
    cited.member = "desktop-app";
    expect(validate(resultSchemaV2, withMember)).toEqual(['$.findings[0].verification.checked[0]: "member" requires "sha"']);
    delete cited.member;
    cited.sha = "3f2a9c1".padEnd(40, "0");
    expect(validate(resultSchemaV2, withMember)).toEqual(['$.findings[0].verification.checked[0]: "sha" requires "member"']);
    cited.member = "desktop-app";
    expect(validate(resultSchemaV2, withMember)).toEqual([]);
    const noSnapshot = clone();
    (noSnapshot.findings[0].verification.checked[0] as { snapshot: string }).snapshot = "tree";
    expect(validate(resultSchemaV2, noSnapshot)).toEqual([
      '$.findings[0].verification.checked[0].snapshot: "tree" is not one of ["base","head"]',
    ]);
    const unreached = clone();
    (unreached.findings[0].verification as { unreached: unknown }).unreached = "yes";
    expect(validate(resultSchemaV2, unreached)).toHaveLength(1);
    const badStatus = clone();
    (badStatus.findings[0].verification as { status: string }).status = "confirmed";
    expect(validate(resultSchemaV2, badStatus)).toHaveLength(1);
    const path = clone();
    (path.provider.account as Record<string, unknown>).configDir = "/home/me/.claude-work";
    expect(validate(resultSchemaV2, path)).toEqual(['$.provider.account: unexpected property "configDir"']);
    // A /1 document is not a /2 document and the other way round.
    expect(validate(resultSchemaV2, fixtures.result).length).toBeGreaterThan(0);
    expect(validate(resultSchema, fixtures.resultV2).length).toBeGreaterThan(0);
  });

  test("toResultV1 gives the hand-written /1 fixture, validates against the /1 schema and leaves no /2 key behind", () => {
    const before = JSON.stringify(fixtures.resultV2);
    const v1 = toResultV1(fixtures.resultV2);
    expect(v1).toEqual(fixtures.resultV2AsV1);
    expect(v1.format).toBe(REVIEW_RESULT_V1);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(v1)))).toEqual([]);
    const text = JSON.stringify(v1);
    for (const key of ["verification", "origin", "originReason", "originEvidence", "tier", "account", "candidateId", "fidelity"]) {
      expect(text, key).not.toContain(`"${key}"`);
    }
    // Pure: the input is untouched, and the surviving findings are all still there.
    expect(JSON.stringify(fixtures.resultV2)).toBe(before);
    expect(v1.findings.map((f) => f.title)).toEqual(fixtures.resultV2.findings.map((f) => f.title));
  });

  test("a /2 result with priority, rank and arm validates, an old one without them still does, and /1 carries none (AC4)", () => {
    const old = clone();
    expect(JSON.stringify(old)).not.toContain('"priority"');
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(old)))).toEqual([]);
    const fresh = clone();
    fresh.arm = "priority";
    fresh.findings = fresh.findings.map((f) => ({ ...f, priority: "should" as const, rank: 70 }));
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(fresh)))).toEqual([]);
    // A fixture file with the new fields, written by hand, is the contract's own example.
    expect(validate(resultSchemaV2, json("test/fixtures/formats/review-result.v2.priority.example.json"))).toEqual([]);
    // Negative controls: a word the engine does not know, a rank outside 0-100, an arm that is not an arm.
    const word = clone();
    (word.findings[0] as { priority: string }).priority = "urgent";
    expect(validate(resultSchemaV2, word).length).toBeGreaterThan(0);
    const rank = clone();
    (rank.findings[0] as { rank: number }).rank = 101;
    expect(validate(resultSchemaV2, rank).length).toBeGreaterThan(0);
    const arm = clone();
    (arm as { arm: string }).arm = "both";
    expect(validate(resultSchemaV2, arm).length).toBeGreaterThan(0);
    // The /1 downgrade drops all three, and the closed /1 root accepts what is left.
    const v1 = toResultV1(fresh);
    const text = JSON.stringify(v1);
    for (const key of ["priority", "rank", "arm", "tier"]) expect(text, key).not.toContain(`"${key}"`);
    expect(validate(resultSchema, JSON.parse(text))).toEqual([]);
  });

  test("a finding's sources are in /2 and validate against its schema, and /1 never carries them", () => {
    const withSources = clone();
    withSources.findings[0] = { ...withSources.findings[0], sources: [{ call: "patrol", provider: "p", model: "m" }, { call: "engine" }] };
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(withSources)))).toEqual([]);
    const bad = clone();
    (bad.findings[0] as { sources: unknown }).sources = [{ provider: "p" }];
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(bad))).length).toBeGreaterThan(0);
    const text = JSON.stringify(toResultV1(withSources));
    expect(text).not.toContain('"sources"');
    expect(validate(resultSchema, JSON.parse(text))).toEqual([]);
  });

  test("a /2 result carries fidelity for a pull request review, validated by the schema, and /1 never does", () => {
    const withFidelity = clone();
    expect(withFidelity.fidelity?.grade).toBe("B");
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(withFidelity)))).toEqual([]);
    // The field is optional: a local review has none.
    const local = clone();
    delete local.fidelity;
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(local)))).toEqual([]);
    // Negative controls: a grade that is not a grade, and a claim status the engine does not know.
    const badGrade = clone();
    (badGrade.fidelity as { grade: string }).grade = "A+";
    expect(validate(resultSchemaV2, badGrade).length).toBeGreaterThan(0);
    const badStatus = clone();
    (badStatus.fidelity!.claims[0] as { status: string }).status = "proven";
    expect(validate(resultSchemaV2, badStatus).length).toBeGreaterThan(0);
    // docs/features/review-core.md, contract "Result `/2` has a `/1` downgrade": /1 has no place for it, and the downgrade drops it.
    const v1 = toResultV1(withFidelity);
    expect(v1).not.toHaveProperty("fidelity");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(v1)))).toEqual([]);
  });

  test("the optional ranker fields validate when present and when absent, and a bad one does not", () => {
    const base = clone();
    expect(base.execution).not.toHaveProperty("ranker");
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(base)))).toEqual([]);
    const withRanker = clone();
    withRanker.execution.ranker = { status: "partial", calls: 3, unscored: 1, inputTokens: 4800, usd: 0.0002 };
    withRanker.findings[0]!.ranker = {
      name: "jev",
      model: "jev-1.14.0",
      prompt: "nf1",
      rule: "r2",
      behaves: 3.2,
      importance: 2.5,
      section: "minor",
    };
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(withRanker)))).toEqual([]);
    const estimated = clone();
    estimated.execution.ranker = { ...withRanker.execution.ranker!, costEstimated: true };
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(estimated)))).toEqual([]);
    const badEstimate = clone();
    badEstimate.execution.ranker = { ...withRanker.execution.ranker!, costEstimated: "yes" as unknown as boolean };
    expect(validate(resultSchemaV2, badEstimate).length).toBeGreaterThan(0);
    expect(JSON.stringify(toResultV1(estimated))).not.toContain("costEstimated");
    for (const status of ["none", "ran", "partial", "failed", "no-key"] as const) {
      const r = clone();
      r.execution.ranker = { status, calls: 0, unscored: 0, inputTokens: 0, usd: 0 };
      expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(r)))).toEqual([]);
    }
    const future = clone();
    future.findings[0]!.ranker = { ...withRanker.findings[0]!.ranker!, name: "other" as "jev", prompt: "nf2" as "nf1", rule: "r3" as "r2" };
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(future)))).toEqual([]);
    const extra = clone();
    extra.findings[0]!.ranker = { ...withRanker.findings[0]!.ranker!, extra: 1 } as never;
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(extra))).length).toBeGreaterThan(0);
    const off = clone();
    (off.execution as { ranker?: unknown }).ranker = { status: "off", calls: 0, unscored: 0, inputTokens: 0, usd: 0 };
    expect(validate(resultSchemaV2, off).length).toBeGreaterThan(0);
    const badSection = clone();
    badSection.findings[0]!.ranker = { ...withRanker.findings[0]!.ranker!, section: "hidden" as "minor" };
    expect(validate(resultSchemaV2, badSection).length).toBeGreaterThan(0);
    const noRoot = clone();
    (noRoot as { ranker?: unknown }).ranker = { status: "ran" };
    expect(validate(resultSchemaV2, noRoot)).toEqual(['$: unexpected property "ranker"']);
    const v1 = toResultV1(withRanker);
    expect(v1.execution).not.toHaveProperty("ranker");
    expect(v1.findings.every((f) => !("ranker" in f))).toBe(true);
    expect(JSON.stringify(v1)).not.toContain("jev-1.14.0");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(v1)))).toEqual([]);
  });

  test("a risk map with a rule-matched file validates against the /2 schema, and an unknown marker does not", () => {
    const riskMap = buildRiskMap({
      files: [{ path: "src/billing/a.ts", changedLines: 5 }],
      facts: [],
      judgement: [],
      unreadFiles: 0,
      lineExists: () => true,
      pathRules: [{ match: "src/billing/**", severity: "critical", reason: "money" }],
    });
    expect(riskMap.pathReasons[0]).toMatchObject({ path: "src/billing/a.ts", rule: true });
    const withRule = { ...clone(), riskMap };
    expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(withRule)))).toEqual([]);
    const badMarker = JSON.parse(JSON.stringify(withRule));
    badMarker.riskMap.pathReasons[0].rule = false;
    expect(validate(resultSchemaV2, badMarker).length).toBeGreaterThan(0);
    badMarker.riskMap.pathReasons[0].rule = true;
    badMarker.riskMap.pathReasons[0].other = 1;
    expect(validate(resultSchemaV2, badMarker).length).toBeGreaterThan(0);
  });

  describe("a distributed-repo run (docs/features/distributed-repo.md)", () => {
    const distributed = () => json("test/fixtures/formats/review-result.v2.distributed.example.json") as ReviewResultV2;

    test("the example validates, and the fields are optional: every other /2 fixture still does", () => {
      const result = distributed();
      expect(result.siblings?.map((s) => [s.member, s.status])).toEqual([
        ["desktop-app", "read"],
        ["brand-assets", "not-cloned"],
      ]);
      expect(result.privateContext).toEqual({ members: ["desktop-app"] });
      expect(result.siblings![0]!.sourceOfTruthOf).toEqual(["brand-palette"]);
      expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(result)))).toEqual([]);
      for (const key of [
        "siblings",
        "workspaceContractsApplied",
        "noWorkspaceContractApplied",
        "privateContext",
        "removedSiblingReferences",
      ]) {
        expect(JSON.stringify(fixtures.resultV2), key).not.toContain(`"${key}"`);
      }
      expect(validate(resultSchemaV2, fixtures.resultV2)).toEqual([]);
    });

    test("a run that applied no contract validates, and so does one with a per-user override as the rule's source", () => {
      const none = distributed();
      none.workspaceContractsApplied = [];
      none.noWorkspaceContractApplied = true;
      none.siblings = [];
      delete none.privateContext;
      expect(validate(resultSchemaV2, JSON.parse(JSON.stringify(none)))).toEqual([]);
      const override = distributed();
      override.siblings![0]!.ruleSource = "user-file";
      expect(validate(resultSchemaV2, override)).toEqual([]);
    });

    test("negative controls: a status, a visibility or a rule source nobody declared, a path, a short commit in a reference, a line 0", () => {
      const status = distributed();
      (status.siblings![0] as { status: string }).status = "skipped";
      expect(validate(resultSchemaV2, status).length).toBeGreaterThan(0);
      const visibility = distributed();
      (visibility.siblings![0] as { visibility: string }).visibility = "internal";
      expect(validate(resultSchemaV2, visibility).length).toBeGreaterThan(0);
      const source = distributed();
      (source.siblings![0] as { ruleSource: string }).ruleSource = "flag";
      expect(validate(resultSchemaV2, source).length).toBeGreaterThan(0);
      // The snapshot's directory is for this run only and never part of the result.
      const dir = distributed();
      (dir.siblings![0] as unknown as { dir: string }).dir = "/tmp/snapshot";
      expect(validate(resultSchemaV2, dir)).toEqual(['$.siblings[0]: unexpected property "dir"']);
      const members = distributed();
      (members.privateContext as unknown as { members: string }).members = "desktop-app";
      expect(validate(resultSchemaV2, members).length).toBeGreaterThan(0);
      const short = distributed();
      short.findings[0]!.references![0]!.sha = "3f2a9c1";
      expect(validate(resultSchemaV2, short).length).toBeGreaterThan(0);
      const zero = distributed();
      zero.findings[0]!.references![0]!.line = 0;
      expect(validate(resultSchemaV2, zero).length).toBeGreaterThan(0);
      expect(validate(resultSchemaV2, { ...distributed(), noWorkspaceContractApplied: false }).length).toBeGreaterThan(0);
    });

    test("/1 has no place for it: the downgrade refuses, because it would drop the private-context label", () => {
      expect(() => toResultV1(distributed())).toThrow(UsageError);
      expect(() => toResultV1(distributed())).toThrow(/distributed-repo/);
      // Without the fields it downgrades as before.
      expect(() => toResultV1(clone())).not.toThrow();
    });
  });

  test("a /2 result without verification downgrades with no added notice", () => {
    const off = clone();
    delete off.verification;
    off.findings = off.findings.map((f) => ({
      ...f,
      origin: "unknown" as const,
      tier: f.severity === "fix" ? "Important" : "Nit",
      verification: { status: "unverified" as const, reason: "", checked: [] },
    }));
    const v1 = toResultV1(off);
    expect(v1.execution.notices).toEqual([]);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(v1)))).toEqual([]);
  });

  test("a working-tree result cannot be downgraded: a tree id must not pass for a commit", () => {
    const tree = clone();
    (tree.change as { kind: string }).kind = "working-tree";
    expect(() => toResultV1(tree)).toThrow(UsageError);
    expect(() => toResultV1(tree)).toThrow("working-tree");
  });

  test("the reader accepts /1 and /2 and refuses any other version with a usage error", () => {
    expect(readReviewResultFormat(fixtures.result)).toBe(REVIEW_RESULT_V1);
    expect(readReviewResultFormat(fixtures.resultV2)).toBe(REVIEW_RESULT_V2);
    expect(() => readReviewResultFormat({ ...fixtures.result, format: "wachiman.review-result/3" })).toThrow(UsageError);
    expect(() => readReviewResultFormat({})).toThrow(REVIEW_RESULT_V2);
  });
});

test("working-tree /2 schemas require explicit metadata and /1 stays committed-only", () => {
  const schema = json("docs/formats/review-input.v2.schema.json");
  checkKeywords(schema);
  const change = {
    ...fixtures.branch.change,
    kind: "working-tree",
    workingTree: {
      mode: "all",
      baseCommit: "a".repeat(40),
      tree: "b".repeat(40),
    },
  };
  const input = {
    ...fixtures.branch,
    format: "wachiman.review-input/2",
    change,
  };
  expect(() => assertReviewInputFormat(input)).not.toThrow();
  expect(validate(schema, input)).toEqual([]);
  expect(validate(inputSchema, input).length).toBeGreaterThan(0);
  expect(
    validate(schema, {
      ...input,
      change: { ...change, workingTree: undefined },
    }).length,
  ).toBeGreaterThan(0);
  expect(validate(resultSchemaV2, { ...fixtures.resultV2, change })).toEqual([]);
  expect(validate(resultSchema, { ...fixtures.result, change }).length).toBeGreaterThan(0);
});

describe("escalationNote", () => {
  const base = { reason: "r", signals: ["s"], maxSpecialists: 3 };

  test("is empty for light and for no record", () => {
    expect(escalationNote(undefined)).toBe("");
    expect(escalationNote({ ...base, tier: "light", maxSpecialists: 0 })).toBe("");
  });

  test("counts the specialists that answered and the breaks they found", () => {
    expect(escalationNote({ ...base, tier: "exhaustive", specialists: 3, breaks: 1 })).toBe("exhaustive, 3 specialists, 1 break");
    expect(escalationNote({ ...base, tier: "standard", specialists: 1, breaks: 0 })).toBe("standard, 1 specialist, 0 breaks");
  });

  test("says how the squad ended and what it cost when no specialist answered", () => {
    expect(
      escalationNote({ ...base, tier: "exhaustive", escalated: false, specialists: 0, costUsd: 0.75, status: "the lead call failed" }),
    ).toBe("exhaustive, the lead call failed, $0.75");
    expect(
      escalationNote({ ...base, tier: "exhaustive", specialists: 0, costUsd: 0.4, status: "no specialist gave a usable answer" }),
    ).toBe("exhaustive, no specialist gave a usable answer, $0.40");
  });

  test("says the squad did not run when the record has no status", () => {
    expect(escalationNote({ ...base, tier: "standard" })).toBe("standard, the squad did not run");
  });
});
