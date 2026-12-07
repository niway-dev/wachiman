/** The ranker inside `reviewChange`: after the review, over a fake Jev fetch, never failing the review (AC3, AC8 wiring, AC17). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  reviewChange,
  type CallRecorder,
  reviewOptionsOf,
  type CoreDeps,
  type ReviewInput,
  type ReviewOptions,
  type ReviewOutput,
} from "../engine";
import type { CallCost } from "../cost";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "../providers/types";
import { validate } from "../../test/support/json-schema";
import { explicitConfig } from "../test-config";

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  calls = 0;
  constructor(private readonly output: ReviewOutput) {}
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(_request: ProviderRequest): Promise<ProviderResult> {
    this.calls++;
    return { costUsd: 0.01, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput: this.output };
  }
}

const finding = (over: Record<string, unknown>) => ({
  path: "src/a.ts",
  line: 2,
  severity: "consider" as const,
  topic: "bug" as const,
  confidence: "medium" as const,
  title: "t",
  body: "b",
  ...over,
});

const ROOT = join(import.meta.dir, "..", "..");
const schema = JSON.parse(readFileSync(join(ROOT, "docs/formats/review-result.v2.schema.json"), "utf8"));
const fixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));
const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function input(): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "ranker-core-"));
  made.push(headDir);
  mkdirSync(join(headDir, "src"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\n");
  return { ...structuredClone(fixture), headDir };
}

const KEY = "tsk-secret-key-123";
const answer = (b: number, i: number) =>
  new Response(JSON.stringify({ answers: { behaves: { score: b }, importance: { score: i } }, usage: { input_tokens: 1000 } }));
const asFetch = (f: (init: RequestInit) => Promise<Response>) => ((_u: string, init: RequestInit) => f(init)) as unknown as typeof fetch;

const FINDINGS = [
  finding({ title: "minor one", line: 1 }),
  finding({ title: "real one", path: "src/b.ts", line: 1 }),
  finding({ title: "a fix", severity: "fix", confidence: "high" }),
];
const reviewed = FakeProviderOutput();
function FakeProviderOutput() {
  return {
    files_reviewed: ["src/a.ts", "src/b.ts"],
    files_skipped: [],
    findings: FINDINGS,
    thread_replies: [],
    summary: "s",
  } as ReviewOutput;
}

async function run(opts: { on: boolean; ranker?: CoreDeps["ranker"]; costs?: CallCost[]; usage?: CallRecorder }) {
  const provider = new FakeProvider(reviewed);
  const logs: string[] = [];
  const warnings: string[] = [];
  const deps: CoreDeps = {
    provider,
    log: (l) => void logs.push(l),
    warn: (l) => void warnings.push(l),
    sleep: () => {},
    rateLimitBackoffMs: 0,
    ...(opts.costs ? { costs: opts.costs } : {}),
    ...(opts.usage ? { usage: opts.usage } : {}),
    ...(opts.ranker ? { ranker: opts.ranker } : {}),
  };
  const options: ReviewOptions = {
    ...reviewOptionsOf(explicitConfig({ WACHIMAN_VERIFY: "0", ...(opts.on ? { WACHIMAN_RANKER: "jev" } : {}) }), 5),
  };
  const result = await reviewChange(input(), options, deps);
  return { result, logs, warnings, provider };
}

const titleOf = (init: RequestInit) => /Title: (.*)/.exec(JSON.parse(init.body as string).state)![1]!;

describe("reviewChange with the ranker", () => {
  test("off: no ranker field anywhere, no call and no file read", async () => {
    let calls = 0;
    let reads = 0;
    const { result } = await run({
      on: false,
      ranker: { key: KEY, fetch: asFetch(async () => (calls++, answer(4, 4))), read: () => (reads++, "") },
    });
    expect(calls).toBe(0);
    expect(reads).toBe(0);
    expect("ranker" in result.execution).toBe(false);
    expect(result.findings.some((f) => "ranker" in f)).toBe(false);
  });

  test("on with a key: eligible Consider findings are scored, the others stay as they were, and the result validates", async () => {
    const asked: string[] = [];
    const { result } = await run({
      on: true,
      ranker: {
        key: KEY,
        read: () => "line\n",
        fetch: asFetch(async (init) => {
          asked.push(titleOf(init));
          return titleOf(init) === "minor one" ? answer(1, 1) : answer(4, 4);
        }),
      },
    });
    expect(asked.sort()).toEqual(["minor one", "real one"]);
    const by = Object.fromEntries(result.findings.map((f) => [f.title, f]));
    expect(by["minor one"]!.ranker).toMatchObject({
      name: "jev",
      behaves: 1,
      importance: 1,
      section: "minor",
      rule: "r2",
      prompt: "nf1",
      model: "jev-1.14.0",
    });
    expect(by["real one"]!.ranker!.section).toBe("main");
    expect(by["a fix"]!.ranker).toBeUndefined();
    expect(result.execution.ranker).toMatchObject({ status: "ran", calls: 2, unscored: 0, inputTokens: 2000 });
    expect(validate(schema, JSON.parse(JSON.stringify(result)))).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  test("Jev is one cost row, billed to the run, and is not a model call in execution.calls", async () => {
    const costs: CallCost[] = [];
    const { result } = await run({ on: true, costs, ranker: { key: KEY, read: () => "line\n", fetch: asFetch(async () => answer(4, 4)) } });
    const rank = costs.filter((c) => c.operation === "rank");
    expect(rank).toHaveLength(1);
    expect(rank[0]).toMatchObject({ model: "jev-1.14.0", auth: "api-key", turns: 2, costUsd: result.execution.ranker!.usd });
    expect(result.execution.calls).toBe(costs.length - 1);
    expect(result.execution.calls).toBe(1);
    expect(result.execution.costUsdEstimate).toBeCloseTo(0.01 + result.execution.ranker!.usd, 8);
  });

  test("on without a key: status no-key, findings as they would be without the ranker", async () => {
    const off = await run({ on: false });
    const { result } = await run({ on: true, ranker: { key: undefined, fetch: asFetch(async () => answer(0, 0)), read: () => "" } });
    expect(result.execution.ranker).toMatchObject({ status: "no-key", calls: 0 });
    expect(result.findings).toEqual(off.result.findings);
  });

  test("every call failing never fails the review: same findings, status failed", async () => {
    const off = await run({ on: false });
    const { result, provider } = await run({
      on: true,
      ranker: { key: KEY, read: () => "x\n", fetch: asFetch(async () => new Response("down", { status: 503 })) },
    });
    expect(provider.calls).toBe(off.provider.calls);
    expect(result.findings).toEqual(off.result.findings);
    expect(result.execution.stop).toBe("complete");
    expect(result.execution.ranker).toMatchObject({ status: "failed", unscored: 2, costEstimated: true });
    expect(result.execution.notices).toEqual(off.result.execution.notices);
  });

  test("a fetch that throws, or a reader that throws, leaves the review as it was", async () => {
    const off = await run({ on: false });
    for (const ranker of [
      { key: KEY, read: () => "x\n", fetch: asFetch(async () => Promise.reject(new Error("socket hang up"))) },
      {
        key: KEY,
        read: (): string => {
          throw new Error("reader exploded");
        },
        fetch: asFetch(async () => answer(4, 4)),
      },
    ]) {
      const { result } = await run({ on: true, ranker });
      expect(result.findings).toEqual(off.result.findings);
      expect(result.execution.ranker!.status).toBe("failed");
    }
  });

  test("a call that never answers is cut by the step cap and the review continues as partial", async () => {
    // The first signal asked for is the step's: the hanging call fires it once the other finding has been answered.
    const signals: AbortController[] = [];
    const answered = Promise.withResolvers<void>();
    const { result } = await run({
      on: true,
      ranker: {
        key: KEY,
        read: () => "x\n",
        client: {
          timeoutSignal: () => {
            const c = new AbortController();
            signals.push(c);
            return c.signal;
          },
        },
        fetch: asFetch(async (init) => {
          if (titleOf(init) !== "minor one") {
            answered.resolve();
            return answer(4, 4);
          }
          await answered.promise;
          signals[0]!.abort();
          // Settles only if the step cap's signal reached this call: otherwise the test times out.
          return new Promise<Response>((_res, rej) => {
            if (init.signal!.aborted) rej(new Error("aborted"));
            else init.signal!.addEventListener("abort", () => rej(new Error("aborted")));
          });
        }),
      },
    });
    expect(result.execution.ranker).toMatchObject({ status: "partial", unscored: 1 });
    expect(result.findings.find((f) => f.title === "minor one")!.ranker).toBeUndefined();
    expect(result.findings.find((f) => f.title === "real one")!.ranker).toBeDefined();
  });

  test("the usage recorder gets the Jev row too, so the usage log does not undercount", async () => {
    const begun: { operation: string; label: string; model: string }[] = [];
    const ended: { id: string; cost: CallCost }[] = [];
    const usage: CallRecorder = {
      beginCall: (start) => (begun.push(start), `c${begun.length}`),
      endCall: (id, cost) => void ended.push({ id, cost }),
    };
    const { result } = await run({ on: true, usage, ranker: { key: KEY, read: () => "line\n", fetch: asFetch(async () => answer(4, 4)) } });
    const rank = ended.filter((e) => e.cost.operation === "rank");
    expect(rank).toHaveLength(1);
    expect(rank[0]!.cost).toMatchObject({ model: "jev-1.14.0", auth: "api-key", costUsd: result.execution.ranker!.usd });
    expect(begun.filter((b) => b.operation === "rank")).toEqual([{ operation: "rank", label: "2 findings", model: "jev-1.14.0" }]);
    expect(ended.map((e) => e.id).sort()).toEqual(begun.map((_b, i) => `c${i + 1}`));
  });
});
