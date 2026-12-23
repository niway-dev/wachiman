import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { reviewChange, reviewOptionsOf, type CoreDeps, type ReviewInput, type ReviewOptions, type ReviewOutput } from "../engine";
import { escalationNote, toResultV1 } from "../formats";
import { providerLine } from "../sinks/common";
import type { HunkLedgerEntry } from "../hunk-ledger";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "../providers/types";
import type { PathRule } from "../repo-settings";
import { validate } from "../../test/support/json-schema";
import { PR_SPECIALIST_CAP } from "./gate";
import type { LeadTask, SpecialistAnswer } from "./prompts";

// The adaptive squad through the whole review core, against a fake provider: which tier the gate picks, what the
// lead and the specialists are asked, what lands in the result, and that nothing a squad call does fails the review.

type Step = (request: ProviderRequest) => Partial<ProviderResult>;

/** Answers by what the call is: the lead and a specialist have their own schema, everything else is a patrol call. */
class SquadProvider implements ProviderAdapter {
  readonly requests: ProviderRequest[] = [];
  constructor(
    private readonly handlers: { patrol: Step; lead?: Step; specialist?: Step },
    readonly onlyPatrol = false,
    readonly name = "fake",
  ) {}
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const kind = squadKind(request);
    const step = kind === "lead" ? this.handlers.lead : kind === "specialist" ? this.handlers.specialist : this.handlers.patrol;
    if (!step) throw new Error(`the fake provider has no ${kind} answer`);
    return { costUsd: 0.1, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
  count(kind: "patrol" | "lead" | "specialist") {
    return this.requests.filter((r) => squadKind(r) === kind).length;
  }
  of(kind: "patrol" | "lead" | "specialist") {
    return this.requests.filter((r) => squadKind(r) === kind);
  }
}

function squadKind(request: ProviderRequest): "patrol" | "lead" | "specialist" {
  const props = Object.keys((request.outputSchema as { properties?: object } | undefined)?.properties ?? {});
  if (props.includes("escalate")) return "lead";
  if (props.includes("verdict") && props.includes("steps")) return "specialist";
  return "patrol";
}

const ROOT = join(import.meta.dir, "../..");
const resultSchema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

interface FileSpec {
  filename: string;
  patch: string;
  /** What the head holds at that path. */
  text: string;
}

/** Two source files with one hunk each (H1 in src/a.ts, H2 in src/b.ts), plus one the diff never touches. */
const SOURCES: FileSpec[] = [
  {
    filename: "src/a.ts",
    patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;",
    text: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  },
  {
    filename: "src/b.ts",
    patch: "@@ -1,1 +1,2 @@\n export const d = 4;\n+export const e = 5;",
    text: "export const d = 4;\nexport const e = 5;\n",
  },
];

const headDirs: string[] = [];
afterAll(() => {
  for (const d of headDirs) rmSync(d, { recursive: true, force: true });
});

function input(files: FileSpec[] = SOURCES, over: Partial<ReviewInput> = {}): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "adaptive-head-"));
  headDirs.push(headDir);
  const base = structuredClone(branchFixture);
  const template = base.files.find((f: { filename: string }) => f.filename === "src/a.ts");
  for (const f of files) {
    const dir = join(headDir, f.filename.split("/").slice(0, -1).join("/"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(headDir, f.filename), f.text);
  }
  // A file the pull request does not change: a specialist may still cite it.
  mkdirSync(join(headDir, "lib"), { recursive: true });
  writeFileSync(join(headDir, "lib/untouched.ts"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
  base.files = files.map((f) => ({
    ...structuredClone(template),
    filename: f.filename,
    patch: f.patch,
    additions: f.patch.split("\n").filter((l) => l.startsWith("+")).length,
    deletions: 0,
  }));
  return { ...base, headDir, ...over };
}

function coreDeps(provider: ProviderAdapter) {
  const warnings: string[] = [];
  const logs: string[] = [];
  const deps: CoreDeps = {
    provider,
    log: (l: string) => void logs.push(l),
    warn: (l: string) => void warnings.push(l),
    lineCounter: undefined,
    sleep: () => {},
    rateLimitBackoffMs: 0,
    git: undefined,
    now: undefined,
    costs: undefined,
    engineVersion: undefined,
  };
  return { deps, warnings, logs };
}

const options = (env: Record<string, string> = {}, over: Partial<ReviewOptions> = {}): ReviewOptions => ({
  ...reviewOptionsOf(loadConfig({ WACHIMAN_VERIFY: "0", ...env }), 5),
  ...over,
});

/** The files a call is asked to review: the annotated diff's own headings, which every prompt version carries. */
const partFiles = (prompt: string) => [...prompt.slice(prompt.lastIndexOf("<diff>")).matchAll(/^### (\S+)$/gm)].map((m) => m[1]);

const hunkIdsOf = (prompt: string) => [...prompt.matchAll(/^- (H\d+): /gm)].map((m) => m[1]);

const trivial = (hunk: string): HunkLedgerEntry => ({
  hunk,
  claims: [{ claim: "A plain addition.", disposition: "trivial", evidence: [], why: "", if_true_severity: "", missing_evidence: "" }],
});

/** A patrol answer that accounts for the files of its own part and, as the default prompt asks, calls every hunk of it trivial unless `over` says otherwise. */
const patrolAnswer =
  (over: Partial<ReviewOutput> = {}): Step =>
  (request) => ({
    structuredOutput: {
      files_reviewed: partFiles(requestPromptText(request)),
      files_skipped: [],
      findings: [],
      thread_replies: [],
      summary: "ok",
      hunk_ledger: hunkIdsOf(requestPromptText(request)).map(trivial),
      ...over,
    } satisfies ReviewOutput,
  });

const UNPROVEN_CLAIM = "c may be read before it is set.";
const unprovenLedger = (): HunkLedgerEntry[] => [
  {
    hunk: "H1",
    claims: [
      {
        claim: UNPROVEN_CLAIM,
        disposition: "unproven",
        evidence: [],
        why: "the caller runs before init.",
        if_true_severity: "blocker",
        missing_evidence: "Whether init always runs first.",
      },
    ],
  },
  trivial("H2"),
];

const task = (over: Partial<LeadTask> = {}): LeadTask => ({
  start: "src/a.ts:2",
  other_side: "src/b.ts:1",
  question: "Is c read before init sets it?",
  hypothesis: "1. init at b.ts:1, 2. read at a.ts:3",
  playbook: "between",
  open_also: [],
  ...over,
});

const leadAnswer =
  (tasks: LeadTask[], reason = "worth a look"): Step =>
  () => ({ structuredOutput: { escalate: tasks.length > 0, reason, tasks } });

const breaks = (over: Partial<SpecialistAnswer> = {}): SpecialistAnswer => ({
  verdict: "breaks",
  severity: "fix",
  title: "c is read before init sets it",
  location: "src/b.ts:2",
  steps: ["src/b.ts:1 init runs second", "src/a.ts:3 reads c first"],
  summary: "The read at a.ts:3 happens before init at b.ts:1.",
  ...over,
});

const specialistAnswer =
  (answer: SpecialistAnswer = breaks()): Step =>
  () => ({ structuredOutput: answer });

const CRITICAL: PathRule[] = [{ match: "src/a.ts", severity: "critical", reason: "payments live here" }];

describe("the adaptive squad is on by default, off with the switch, and skipped when K9 units are selected", () => {
  test("patrol carries the lead limit; the switch, its older name and the unit selection take it away", () => {
    expect(options().lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_MODE: "detective" }).lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_MODE: "patrol-v2" }).lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_ADAPTIVE_SQUAD: "0" }).lead).toBeUndefined();
    expect(options({ WACHIMAN_ADAPTIVE_SQUAD: "false" }).lead).toBeUndefined();
    expect(options({ WACHIMAN_EXP_LEAD: "false" }).lead).toBeUndefined();
    expect(options({ WACHIMAN_LEAD_MAX_TASKS: "2" }).lead).toEqual({ maxTasks: 2 });
    expect(options({ WACHIMAN_EXP_PROMPT: "v1" }).lead).toEqual({ maxTasks: 3 });
  });

  test("units chosen with WACHIMAN_LENSES already run K9 calls on every batch, so the squad does not start", () => {
    expect(options({ WACHIMAN_LENSES: "all" }).lead).toBeUndefined();
    expect(options({ WACHIMAN_LENSES: "settle" }).lead).toBeUndefined();
    expect(options({ WACHIMAN_LENSES: "none" }).lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_LENSES: "" }).lead).toEqual({ maxTasks: 3 });
  });

  test("WACHIMAN_EXP_SQUAD_WITH_LENSES=1 keeps the squad beside the K9 units", () => {
    expect(options({ WACHIMAN_LENSES: "all", WACHIMAN_EXP_SQUAD_WITH_LENSES: "1" }).lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_LENSES: "all", WACHIMAN_EXP_SQUAD_WITH_LENSES: "true" }).lead).toEqual({ maxTasks: 3 });
    expect(options({ WACHIMAN_LENSES: "all", WACHIMAN_EXP_SQUAD_WITH_LENSES: "0" }).lead).toBeUndefined();
  });

  test("the rollback prompt has no hunk ledger, so the squad runs without claims and does not crash", async () => {
    const provider = new SquadProvider({ patrol: patrolAnswer({ hunk_ledger: undefined }), lead: leadAnswer([], "nothing to ask") });
    const result = await reviewChange(
      input(SOURCES, { pathRules: CRITICAL }),
      options({ WACHIMAN_EXP_PROMPT: "v1" }),
      coreDeps(provider).deps,
    );
    expect(result.hunkLedger).toBeUndefined();
    expect(provider.count("lead")).toBe(1);
    expect(provider.count("specialist")).toBe(0);
    expect(result.escalation).toMatchObject({ tier: "exhaustive", escalated: false });
  });
});

describe("light: a change with nothing structural to ask runs no squad call", () => {
  test("a docs-only change makes one patrol call, no lead and no specialist, and the result says light", async () => {
    const provider = new SquadProvider({ patrol: patrolAnswer() });
    const files: FileSpec[] = [
      { filename: "docs/guide.md", patch: "@@ -1,1 +1,2 @@\n # Guide\n+More words.", text: "# Guide\nMore words.\n" },
    ];
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input(files), options(), deps);
    expect(provider.count("patrol")).toBe(1);
    expect(provider.count("lead")).toBe(0);
    expect(provider.count("specialist")).toBe(0);
    expect(result.escalation).toMatchObject({ tier: "light", maxSpecialists: 0 });
    expect(result.escalation?.escalated).toBeUndefined();
    expect(providerLine(result)).not.toContain("Squad:");
    expect(logs.some((l) => l.startsWith("adaptive squad: tier=light"))).toBe(true);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("a small code change with no signal is light too, with the hunk ledger on", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: [trivial("H1"), trivial("H2")] }),
    });
    const result = await reviewChange(input(), options(), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(result.escalation).toMatchObject({ tier: "light" });
  });
});

describe("standard: a claim the hunk ledger could not prove sends the lead, and a specialist can confirm it", () => {
  test("the lead sees the doubt, the specialist walks the playbook, and its finding is stamped squad:specialist", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: leadAnswer([task()]),
      specialist: specialistAnswer(),
    });
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input(), options(), deps);

    expect(provider.count("lead")).toBe(1);
    expect(provider.count("specialist")).toBe(1);
    const leadPrompt = requestPromptText(provider.of("lead")[0]);
    expect(leadPrompt).toContain(UNPROVEN_CLAIM);
    expect(leadPrompt).toContain("at the standard level");
    const specialistPrompt = requestPromptText(provider.of("specialist")[0]);
    expect(specialistPrompt).toContain("Playbook `between`");

    const found = result.findings.find((f) => f.title.includes("init sets it"));
    expect(found).toBeDefined();
    expect(found?.sources).toEqual([{ call: "squad:specialist", provider: "fake", model: expect.any(String) }]);
    expect(result.escalation).toMatchObject({ tier: "standard", escalated: true, specialists: 1, breaks: 1, playbooks: ["between"] });
    expect(result.escalation?.signals.join(" ")).toContain("unproven");
    expect(logs.some((l) => l.includes("adaptive squad: tier=standard"))).toBe(true);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    expect("escalation" in toResultV1(result)).toBe(false);
    expect(escalationNote(result.escalation)).toBe("standard, 1 specialist, 1 break");
    expect(providerLine(result)).toContain(" · Squad: standard, 1 specialist, 1 break");
  });

  describe("with the verifier on", () => {
    const verifying = (over: Partial<ReviewOptions> = {}) =>
      options({}, { verify: { model: "fake", budgetUsd: 1, minSeverity: "consider" }, ...over });
    const patrolFinding = {
      path: "src/a.ts",
      line: 2,
      severity: "fix" as const,
      topic: "bug" as const,
      confidence: "high" as const,
      title: "b is wrong",
      body: "b should be 3.",
    };
    const idsIn = (request: ProviderRequest) => [...new Set([...requestPromptText(request).matchAll(/\bc\d+\b/g)].map((m) => m[0]))];
    /** The verifier has no kind of its own in `SquadProvider`: its schema asks for verdicts. */
    const isVerifier = (request: ProviderRequest) => JSON.stringify(request.outputSchema ?? {}).includes('"verdicts"');
    const patrolOrVerifier =
      (findings: ReviewOutput["findings"]): Step =>
      (request) =>
        isVerifier(request)
          ? {
              costUsd: 0.05,
              structuredOutput: {
                verdicts: idsIn(request).map((id) => ({
                  id,
                  verdict: "supported",
                  reason: "read it",
                  checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }],
                  origin: "introduced",
                })),
              },
            }
          : patrolAnswer({ findings, hunk_ledger: unprovenLedger() })(request);

    test("patrol's findings are verified while the squad reads, and a squad that adds nothing makes no second call", async () => {
      const provider = new SquadProvider({ patrol: patrolOrVerifier([patrolFinding]), lead: leadAnswer([]) });
      const result = await reviewChange(input(), verifying(), coreDeps(provider).deps);
      const order = provider.requests.map((r) => (isVerifier(r) ? "verifier" : squadKind(r)));
      expect(order.filter((k) => k === "verifier")).toHaveLength(1);
      expect(result.verification).toMatchObject({ status: "verified" });
      expect(result.findings.find((f) => f.title === "b is wrong")?.verification?.status).toBe("supported");
      expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    });

    test("the verifier's first call starts before the lead has answered", async () => {
      let leadDone = false;
      let verifierStartedFirst = false;
      const provider = new SquadProvider({
        patrol: (request) => {
          if (isVerifier(request)) verifierStartedFirst = !leadDone;
          return patrolOrVerifier([patrolFinding])(request);
        },
        lead: leadAnswer([]),
      });
      const run = provider.run.bind(provider);
      provider.run = async (request) => {
        const answer = await run(request);
        if (squadKind(request) === "lead") {
          await new Promise((resolve) => setTimeout(resolve, 20));
          leadDone = true;
        }
        return answer;
      };
      await reviewChange(input(), verifying(), coreDeps(provider).deps);
      expect(verifierStartedFirst).toBe(true);
    });

    test("only what the squad adds is verified afterwards, and the two calls make one record", async () => {
      const provider = new SquadProvider({
        patrol: patrolOrVerifier([patrolFinding]),
        lead: leadAnswer([task()]),
        specialist: specialistAnswer(),
      });
      const result = await reviewChange(input(), verifying(), coreDeps(provider).deps);
      const verifiers = provider.requests.filter(isVerifier).map(requestPromptText);
      expect(verifiers).toHaveLength(2);
      expect(verifiers[0]).toContain("b is wrong");
      expect(verifiers[0]).not.toContain("init sets it");
      expect(verifiers[1]).toContain("init sets it");
      expect(verifiers[1]).not.toContain("b is wrong");
      expect(result.verification?.entries.map((e) => e.id)).toEqual(["c1", "c2"]);
      expect(result.verification).toMatchObject({ status: "verified" });
      expect(result.verification?.costUsd).toBeCloseTo(0.1, 9);
      // One patrol call, the lead, one specialist and the two verifier calls.
      expect(result.execution.costUsdEstimate).toBeCloseTo(0.1 * 3 + 0.05 * 2, 9);
      expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    });

    test("a light change verifies after patrol, once, as before", async () => {
      const provider = new SquadProvider({
        patrol: (request) =>
          isVerifier(request)
            ? patrolOrVerifier([])(request)
            : patrolAnswer({ findings: [patrolFinding], hunk_ledger: [trivial("H1"), trivial("H2")] })(request),
      });
      const result = await reviewChange(input(), verifying(), coreDeps(provider).deps);
      expect(result.escalation?.tier).toBe("light");
      expect(provider.requests.filter(isVerifier)).toHaveLength(1);
    });
  });

  test("a specialist that cites a file the pull request did not change still lands, anchored outside the diff", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: leadAnswer([task({ other_side: "lib/untouched.ts:7" })]),
      specialist: specialistAnswer(breaks({ location: "lib/untouched.ts:7", title: "The reader of untouched.ts sees a stale value" })),
    });
    const result = await reviewChange(input(), options(), coreDeps(provider).deps);
    const outside = result.findings.find((f) => f.path === "lib/untouched.ts");
    expect(outside).toMatchObject({ line: 7, anchor: "outside" });
    expect(outside?.sources?.[0]?.call).toBe("squad:specialist");
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("the result splits the squad's spend into the lead and the specialists, and the two add up to the squad's cost", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: () => ({ structuredOutput: { escalate: true, reason: "worth a look", tasks: [task()] }, costUsd: 0.2 }),
      specialist: () => ({ structuredOutput: breaks(), costUsd: 0.3 }),
    });
    const result = await reviewChange(input(), options(), coreDeps(provider).deps);
    const e = result.escalation;
    expect(e?.leadCostUsd).toBeCloseTo(0.2, 9);
    expect(e?.specialistsCostUsd).toBeCloseTo(0.3, 9);
    expect((e?.leadCostUsd ?? 0) + (e?.specialistsCostUsd ?? 0)).toBeCloseTo(e?.costUsd ?? -1, 9);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("a lead that gave no usable answer, or whose call died, is the whole squad's cost, and a light change records no split", async () => {
    const unusable = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: () => ({ costUsd: 0.4, isError: true, terminalReason: "error" }),
    });
    const e = (await reviewChange(input(), options(), coreDeps(unusable).deps)).escalation;
    expect(e?.leadCostUsd).toBeCloseTo(0.4, 9);
    expect(e?.specialistsCostUsd).toBe(0);
    expect(e?.costUsd).toBeCloseTo(0.4, 9);
    const died = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: () => {
        throw new Error("the lead call crashed");
      },
    });
    const gone = (await reviewChange(input(), options(), coreDeps(died).deps)).escalation;
    expect(gone?.leadCostUsd).toBeGreaterThan(0);
    expect(gone?.specialistsCostUsd).toBe(0);
    expect(gone?.costUsd).toBeCloseTo(gone?.leadCostUsd ?? -1, 9);
    const light = new SquadProvider({ patrol: patrolAnswer() });
    const files: FileSpec[] = [
      { filename: "docs/guide.md", patch: "@@ -1,1 +1,2 @@\n # Guide\n+More words.", text: "# Guide\nMore words.\n" },
    ];
    const docs = (await reviewChange(input(files), options(), coreDeps(light).deps)).escalation;
    expect(docs).not.toHaveProperty("leadCostUsd");
    expect(docs).not.toHaveProperty("specialistsCostUsd");
  });

  test("a lead that finds nothing to ask costs one call and starts no specialist", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: leadAnswer([], "the doubt is answered by the guard on line 1"),
    });
    const { deps, logs } = coreDeps(provider);
    const result = await reviewChange(input(), options(), deps);
    expect(provider.count("specialist")).toBe(0);
    expect(result.escalation).toMatchObject({ tier: "standard", escalated: false });
    expect(logs.some((l) => l.includes("escalated=no"))).toBe(true);
  });
});

describe("exhaustive: a rule the repository wrote, or a graph fact, asks for the full look", () => {
  const tasks = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      task({
        start: i % 2 ? "src/b.ts:2" : "src/a.ts:2",
        question: `Question ${i + 1}?`,
        playbook: (["between", "outside", "twice", "settle", "custom"] as const)[i % 5],
      }),
    );

  test("a critical path rule gives exhaustive, the instruction to name every distinct risk, and at most three specialists", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer(),
      lead: leadAnswer(tasks(5)),
      specialist: specialistAnswer(breaks({ verdict: "safe", title: "Safe", summary: "The guard holds." })),
    });
    const { deps, warnings } = coreDeps(provider);
    const result = await reviewChange(input(SOURCES, { pathRules: CRITICAL }), options(), deps);

    expect(PR_SPECIALIST_CAP).toBe(3);
    expect(provider.count("lead")).toBe(1);
    expect(provider.count("specialist")).toBe(3);
    expect(requestPromptText(provider.of("lead")[0])).toContain("Patrol chose an exhaustive review");
    const playbooks = provider.of("specialist").map((r) => requestPromptText(r));
    expect(playbooks.some((p) => p.includes("Playbook `between`"))).toBe(true);
    expect(playbooks.some((p) => p.includes("Playbook `outside`"))).toBe(true);
    expect(playbooks.some((p) => p.includes("Playbook `twice`"))).toBe(true);
    expect(result.escalation).toMatchObject({ tier: "exhaustive", maxSpecialists: 3, specialists: 3, safe: 3, breaks: 0 });
    expect(result.escalation?.playbooks).toEqual(["between", "outside", "twice"]);
    expect(result.escalation?.signals.join(" ")).toContain("payments live here");
    expect(warnings.some((w) => w.includes("only the first 3 run"))).toBe(true);
    expect(validate(resultSchema, JSON.parse(JSON.stringify(result)))).toEqual([]);
  });

  test("a medium path rule does not reach exhaustive", async () => {
    const provider = new SquadProvider({ patrol: patrolAnswer() });
    const result = await reviewChange(
      input(SOURCES, { pathRules: [{ match: "src/a.ts", severity: "medium", reason: "watch it" }] }),
      options(),
      coreDeps(provider).deps,
    );
    expect(result.escalation?.tier).toBe("light");
    expect(provider.requests).toHaveLength(1);
  });

  test("the cap is the pull request's: many batches still make one lead call and three specialists at most", async () => {
    const files: FileSpec[] = [
      ...SOURCES,
      {
        filename: "src/c.ts",
        patch: "@@ -1,1 +1,2 @@\n export const f = 6;\n+export const g = 7;",
        text: "export const f = 6;\nexport const g = 7;\n",
      },
      {
        filename: "src/d.ts",
        patch: "@@ -1,1 +1,2 @@\n export const h = 8;\n+export const i = 9;",
        text: "export const h = 8;\nexport const i = 9;\n",
      },
    ];
    const provider = new SquadProvider({
      patrol: patrolAnswer(),
      lead: leadAnswer(tasks(5)),
      specialist: specialistAnswer(breaks({ verdict: "cannot_tell", title: "Unclear", summary: "Could not tell." })),
    });
    const result = await reviewChange(input(files, { pathRules: CRITICAL }), options({}, { batchLines: 1 }), coreDeps(provider).deps);
    expect(provider.count("patrol")).toBeGreaterThan(1);
    expect(provider.count("lead")).toBe(1);
    expect(provider.count("specialist")).toBe(3);
    expect(result.escalation).toMatchObject({ tier: "exhaustive", specialists: 3, cannotTell: 3 });
  });

  test("the squad's spend comes out of the review's budget, and a budget with no room for it skips the squad", async () => {
    const roomy = new SquadProvider({ patrol: patrolAnswer(), lead: leadAnswer(tasks(2)), specialist: specialistAnswer() });
    const done = await reviewChange(input(SOURCES, { pathRules: CRITICAL }), options({}, { totalBudgetUsd: 3 }), coreDeps(roomy).deps);
    expect(done.execution.costUsdEstimate).toBeLessThanOrEqual(3);
    expect(done.escalation?.costUsd).toBeCloseTo(0.3, 5);

    const tight = new SquadProvider({ patrol: patrolAnswer(), lead: leadAnswer(tasks(2)), specialist: specialistAnswer() });
    const { deps, logs } = coreDeps(tight);
    const skipped = await reviewChange(
      input(SOURCES, { pathRules: CRITICAL }),
      options({}, { totalBudgetUsd: 0.12, batchBudgetUsd: 0.12 }),
      deps,
    );
    expect(tight.count("lead")).toBe(0);
    expect(tight.count("specialist")).toBe(0);
    expect(skipped.escalation?.tier).toBe("exhaustive");
    expect(logs.some((l) => l.includes("no room"))).toBe(true);
  });
});

describe("scope", () => {
  test("a finding in a changed file the scoped review left out is dropped; one in the scoped file stays", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer(),
      lead: leadAnswer([task({ start: "src/b.ts:2" }), task({ start: "src/b.ts:1", question: "Other?" })]),
      specialist: (request) =>
        requestPromptText(request).includes("Other?")
          ? { structuredOutput: breaks({ location: "src/a.ts:2", title: "Out of scope" }) }
          : { structuredOutput: breaks({ location: "src/b.ts:2", title: "In scope" }) },
    });
    const result = await reviewChange(
      input(SOURCES, { pathRules: [{ match: "src/b.ts", severity: "high", reason: "scoped" }], scope: ["src/b.ts"] }),
      options(),
      coreDeps(provider).deps,
    );
    expect(provider.count("specialist")).toBe(2);
    expect(result.findings.map((f) => f.title)).toEqual(["In scope"]);
  });
});

describe("opting out and failing safe", () => {
  test.each([
    ["WACHIMAN_ADAPTIVE_SQUAD", "0"],
    ["WACHIMAN_ADAPTIVE_SQUAD", "false"],
    ["WACHIMAN_EXP_LEAD", "0"],
  ])("%s=%s makes no lead call even where the gate would have asked, and the result has no escalation", async (name, value) => {
    const provider = new SquadProvider({ patrol: patrolAnswer(), lead: leadAnswer([task()]), specialist: specialistAnswer() });
    const result = await reviewChange(input(SOURCES, { pathRules: CRITICAL }), options({ [name]: value }), coreDeps(provider).deps);
    expect(provider.requests).toHaveLength(1);
    expect(provider.count("lead")).toBe(0);
    expect("escalation" in result).toBe(false);
  });

  test("a lead call that fails never fails the review: the patrol findings stay and the result says why", async () => {
    const provider = new SquadProvider({
      patrol: patrolAnswer({
        findings: [
          { path: "src/a.ts", line: 2, severity: "fix", topic: "bug", confidence: "high", title: "b is wrong", body: "It should be 3." },
        ],
      }),
      lead: () => {
        throw new Error("the lead's process died");
      },
    });
    const { deps, warnings } = coreDeps(provider);
    const result = await reviewChange(input(SOURCES, { pathRules: CRITICAL }), options(), deps);
    expect(result.findings.map((f) => f.title)).toContain("b is wrong");
    expect(result.escalation?.tier).toBe("exhaustive");
    expect(result.escalation?.escalated).not.toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });

  test("a specialist that fails costs only its own answer: the others still land", async () => {
    let n = 0;
    const provider = new SquadProvider({
      patrol: patrolAnswer(),
      lead: leadAnswer([task(), task({ start: "src/b.ts:2", question: "Second?" })]),
      specialist: () => {
        n += 1;
        if (n === 1) throw new Error("the specialist's process died");
        return { structuredOutput: breaks() };
      },
    });
    const result = await reviewChange(input(SOURCES, { pathRules: CRITICAL }), options(), coreDeps(provider).deps);
    expect(provider.count("specialist")).toBe(2);
    expect(result.findings.filter((f) => f.sources?.[0]?.call === "squad:specialist")).toHaveLength(1);
    expect(result.escalation).toMatchObject({ tier: "exhaustive", escalated: true, specialists: 1, breaks: 1 });
  });
});

describe("cross-provider squad specialists", () => {
  const failingPatrol: Step = () => {
    throw new Error("the specialist provider must only receive specialist calls");
  };
  const specialistOnly = (specialist: Step, name = "deepseek") => new SquadProvider({ patrol: failingPatrol, specialist }, false, name);
  const fallbackUsage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
  const primaryWithSpecialist = (specialist: Step) =>
    new SquadProvider({
      patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
      lead: leadAnswer([task()]),
      specialist,
    });

  test("runs the specialist call on the configured provider, logs its model and stamps its source", async () => {
    const primary = new SquadProvider({ patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }), lead: leadAnswer([task()]) });
    const secondary = specialistOnly(specialistAnswer(breaks()));
    const { deps } = coreDeps(primary);
    const costs: NonNullable<CoreDeps["costs"]> = [];
    deps.costs = costs;
    deps.squadSpecialist = { provider: secondary, model: "deepseek-v4.1-flash" };
    const result = await reviewChange(input(), options(), deps);
    expect(primary.count("specialist")).toBe(0);
    expect(secondary.count("specialist")).toBe(1);
    const found = result.findings.find((f) => f.sources?.some((s) => s.call === "squad:specialist"));
    expect(found?.sources).toEqual([{ call: "squad:specialist", provider: "deepseek", model: "deepseek-v4.1-flash" }]);
    expect(costs.find((c) => c.label === "squad specialist 1")?.model).toBe("deepseek-v4.1-flash");
  });

  test.each([
    [
      "an error result",
      () => ({ isError: true, terminalReason: "error", errorText: "down", costUsd: 0.05, turns: 1, usage: fallbackUsage }),
    ],
    [
      "missing structured output",
      () => ({ isError: false, terminalReason: "success" as const, costUsd: 0.05, turns: 1, usage: fallbackUsage }),
    ],
  ])("a secondary specialist with %s falls back once to primary, summing cost, usage and turns", async (_name, step) => {
    const primary = primaryWithSpecialist(() => ({
      structuredOutput: breaks({ title: "primary answered" }),
      costUsd: 0.1,
      turns: 2,
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    }));
    const secondary = specialistOnly(step as Step);
    const { deps, warnings } = coreDeps(primary);
    const costs: NonNullable<CoreDeps["costs"]> = [];
    deps.costs = costs;
    deps.squadSpecialist = { provider: secondary, model: "deepseek-v4.1-flash" };
    const result = await reviewChange(input(), options(), deps);
    expect(secondary.count("specialist")).toBe(1);
    expect(primary.count("specialist")).toBe(1);
    const secondaryRequest = secondary.of("specialist")[0];
    const fallbackRequest = primary.of("specialist")[0];
    expect(fallbackRequest.maxBudgetUsd).toBeCloseTo((secondaryRequest.maxBudgetUsd ?? 0) - 0.05);
    expect(result.findings.find((f) => f.title === "primary answered")?.sources).toEqual([
      { call: "squad:specialist", provider: "fake", model: options().model },
    ]);
    expect(result.escalation?.costUsd).toBeCloseTo(0.25);
    expect(result.execution.usage).toMatchObject({ input: 110, output: 12 });
    expect(costs.filter((c) => c.label === "squad specialist 1").map((c) => c.model)).toEqual(["deepseek-v4.1-flash", options().model]);
    expect(warnings.some((w) => w.includes("falling back to fake"))).toBe(true);
  });

  test("never falls back when the secondary specialist stopped on budget", async () => {
    const primary = new SquadProvider({ patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }), lead: leadAnswer([task()]) });
    const secondary = specialistOnly(() => ({ isError: false, terminalReason: "budget", costUsd: 0.05 }));
    const { deps, warnings } = coreDeps(primary);
    deps.squadSpecialist = { provider: secondary, model: "deepseek-v4.1-flash" };
    const result = await reviewChange(input(), options(), deps);
    expect(secondary.count("specialist")).toBe(1);
    expect(primary.count("specialist")).toBe(0);
    expect(result.findings.filter((f) => f.sources?.some((s) => s.call === "squad:specialist"))).toHaveLength(0);
    expect(warnings.some((w) => w.includes("falling back"))).toBe(false);
  });

  test("a secondary specialist that throws is charged its full budget and is not retried", async () => {
    const primary = new SquadProvider({ patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }), lead: leadAnswer([task()]) });
    const secondary = specialistOnly(() => {
      throw new Error("the specialist process died");
    });
    const { deps, warnings } = coreDeps(primary);
    deps.squadSpecialist = { provider: secondary, model: "deepseek-v4.1-flash" };
    const result = await reviewChange(input(), options(), deps);
    expect(secondary.count("specialist")).toBe(1);
    expect(primary.count("specialist")).toBe(0);
    expect(result.findings.filter((f) => f.sources?.some((s) => s.call === "squad:specialist"))).toHaveLength(0);
    expect(warnings.some((w) => w.includes("no budget left to fall back"))).toBe(true);
  });

  test("skips the fallback when the failed cost leaves less than the minimum batch budget", async () => {
    const primary = primaryWithSpecialist(specialistAnswer());
    const secondary = specialistOnly(() => ({ isError: true, terminalReason: "error", errorText: "down", costUsd: 0.08 }));
    const { deps, warnings } = coreDeps(primary);
    deps.squadSpecialist = { provider: secondary, model: "deepseek-v4.1-flash" };
    const result = await reviewChange(input(), options({}, { totalBudgetUsd: 0.31 }), deps);
    expect(secondary.count("specialist")).toBe(1);
    expect(primary.count("specialist")).toBe(0);
    expect(warnings.some((w) => w.includes("no budget left to fall back"))).toBe(true);
    expect(result.escalation?.specialists).toBe(0);
  });
});

describe("squad call turn caps", () => {
  test("Codex lead and specialist calls use WACHIMAN_MAX_TURNS instead of the 10/18 Claude caps", async () => {
    const provider = new SquadProvider(
      {
        patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
        lead: leadAnswer([task()]),
        specialist: specialistAnswer(),
      },
      false,
      "codex",
    );
    await reviewChange(input(), options({ WACHIMAN_MAX_TURNS: "80" }), coreDeps(provider).deps);
    expect(provider.of("lead")[0]!.maxTurns).toBe(80);
    expect(provider.of("specialist")[0]!.maxTurns).toBe(80);
  });

  test("Codex specialist calls on a secondary provider use its WACHIMAN_MAX_TURNS, and fall back to a Codex primary with it", async () => {
    const primary = new SquadProvider(
      {
        patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
        lead: leadAnswer([task()]),
        specialist: specialistAnswer(),
      },
      false,
      "codex",
    );
    const secondary = new SquadProvider(
      {
        patrol: () => {
          throw new Error("the specialist provider must only receive specialist calls");
        },
        specialist: () => ({ isError: true, terminalReason: "error", errorText: "down", costUsd: 0.02 }),
      },
      false,
      "antigravity",
    );
    const { deps } = coreDeps(primary);
    deps.squadSpecialist = { provider: secondary, model: "gemini-4-neon" };
    await reviewChange(input(), options({ WACHIMAN_MAX_TURNS: "80" }), deps);
    expect(primary.of("lead")[0]!.maxTurns).toBe(80);
    expect(secondary.of("specialist")[0]!.maxTurns).toBe(18);
    expect(primary.of("specialist")[0]!.maxTurns).toBe(80);
  });

  test("non-Codex lead and specialist calls keep the squad's 10 and 18 turn limits", async () => {
    const provider = new SquadProvider(
      {
        patrol: patrolAnswer({ hunk_ledger: unprovenLedger() }),
        lead: leadAnswer([task()]),
        specialist: specialistAnswer(),
      },
      false,
      "claude-code",
    );
    await reviewChange(input(), options({ WACHIMAN_MAX_TURNS: "80" }), coreDeps(provider).deps);
    expect(provider.of("lead")[0]!.maxTurns).toBe(10);
    expect(provider.of("specialist")[0]!.maxTurns).toBe(18);
  });
});
