/** The ranker step over a fake Jev server: what it sets on findings and on `execution.ranker` (AC3, AC5, AC8 wiring). */
import { describe, expect, test } from "bun:test";
import type { Finding } from "../engine";
import type { FindingRanker, Origin } from "../formats";
import { rankerRunLine } from "./line";
import { runRankerStep, type RankerStepDeps } from "./step";

const KEY = "tsk-secret-key-123";
const answer = (b: number, i: number, tokens = 1000) =>
  new Response(JSON.stringify({ answers: { behaves: { score: b }, importance: { score: i } }, usage: { input_tokens: tokens } }));
const asFetch = (f: (url: string, init: RequestInit) => Promise<Response>) =>
  ((u: string, init: RequestInit) => f(u, init)) as unknown as typeof fetch;

type F = {
  path: string;
  line: number;
  severity: Finding["severity"];
  topic: Finding["topic"];
  title: string;
  body: string;
  origin: Origin;
  ranker?: FindingRanker;
};
const finding = (
  over: Partial<{ severity: Finding["severity"]; topic: Finding["topic"]; origin: Origin; title: string; path: string }> = {},
): F => ({
  path: "src/a.ts",
  line: 2,
  severity: "consider" as const,
  topic: "bug" as const,
  title: "T",
  body: "B",
  origin: "introduced" as const,
  ...over,
});

const deps = (over: Partial<RankerStepDeps> = {}): RankerStepDeps => ({
  key: KEY,
  fetch: asFetch(async () => answer(3, 3)),
  read: () => "l1\nl2\nl3\n",
  log: () => {},
  ...over,
});

describe("runRankerStep", () => {
  test("a scored finding carries its scores, rule, prompt version, model, name and section; the run records calls, tokens and dollars", async () => {
    const out = await runRankerStep([finding()], deps());
    expect(out.findings[0]!.ranker).toEqual({
      name: "jev",
      model: "jev-1.14.0",
      prompt: "nf1",
      rule: "r2",
      behaves: 3,
      importance: 3,
      section: "main",
    });
    expect(out.run).toMatchObject({ status: "ran", calls: 1, unscored: 0, inputTokens: 1000 });
    expect(out.run!.usd).toBeCloseTo(0.000042, 9);
    expect(out.run!.costEstimated).toBeUndefined();
  });

  test("the section is minor exactly below the threshold on behaves + importance", async () => {
    const low = await runRankerStep([finding()], deps({ fetch: asFetch(async () => answer(2, 3)) }));
    expect(low.findings[0]!.ranker!.section).toBe("minor");
    const at = await runRankerStep([finding()], deps({ fetch: asFetch(async () => answer(2.5, 2.6)) }));
    expect(at.findings[0]!.ranker!.section).toBe("main");
  });

  test("AC5: only eligible Consider findings are sent, and the others come back untouched and in place", async () => {
    const sent: string[] = [];
    const list: F[] = [
      finding({ severity: "blocker", title: "blocker" }),
      finding({ severity: "fix", title: "fix" }),
      finding({ severity: "info", title: "info" }),
      finding({ origin: "pre-existing", title: "pre" }),
      finding({ topic: "security", title: "sec" }),
      finding({ title: "eligible" }),
    ];
    const out = await runRankerStep(
      list,
      deps({
        fetch: asFetch(async (_u, init) => (sent.push(JSON.parse(init.body as string).state), answer(0, 0))),
      }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Title: eligible");
    expect(out.findings.map((f) => f.title)).toEqual(list.map((f) => f.title));
    expect(out.findings.slice(0, 5).every((f, i) => f === list[i] && !("ranker" in f))).toBe(true);
    expect(out.findings[5]!.ranker!.section).toBe("minor");
  });

  test("no key: no call, status no-key, findings untouched", async () => {
    let calls = 0;
    const list = [finding()];
    const out = await runRankerStep(list, deps({ key: undefined, fetch: asFetch(async () => (calls++, answer(1, 1))) }));
    expect(calls).toBe(0);
    expect(out.run).toEqual({ status: "no-key", calls: 0, unscored: 1, inputTokens: 0, usd: 0 });
    expect(out.findings).toEqual(list);
  });

  test("a refused URL: no call, status failed, whatever the findings", async () => {
    let calls = 0;
    const out = await runRankerStep([], deps({ url: "http://example.com/x", fetch: asFetch(async () => (calls++, answer(1, 1))) }));
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "failed", calls: 0 });
  });

  test("no key, or a refused URL: no file is read through git, and the record is what it was", async () => {
    for (const over of [{ key: undefined }, { url: "http://example.com/x" }] as const) {
      let reads = 0;
      const out = await runRankerStep([finding(), finding({ title: "U" })], deps({ ...over, read: () => (reads++, "x\n") }));
      expect(reads).toBe(0);
      expect(out.run).toMatchObject({ status: "key" in over ? "no-key" : "failed", calls: 0, unscored: 2 });
    }
  });

  test("reads that outlast the step cap stop: the remaining findings are not read, not sent and stay unscored", async () => {
    let reads = 0;
    let calls = 0;
    const lines: string[] = [];
    const out = await runRankerStep(
      [finding(), finding({ title: "U" })],
      deps({
        read: () => (reads++, "x\n"),
        fetch: asFetch(async () => (calls++, answer(1, 1))),
        log: (l) => void lines.push(l),
        client: { stepCapMs: 0 },
      }),
    );
    expect(reads).toBe(0);
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "failed", calls: 0, unscored: 2 });
    expect(lines.join("\n")).toContain("step cap");
    expect(lines.join("\n")).not.toContain("git failed");
  });

  test("reads that use up the whole step cap start no call and bill nothing", async () => {
    let t = 0;
    let calls = 0;
    const lines: string[] = [];
    const out = await runRankerStep(
      [finding(), finding({ title: "U" })],
      deps({
        now: () => t,
        read: () => ((t += 50), "x\n"),
        fetch: asFetch(async () => (calls++, answer(1, 1))),
        log: (l) => void lines.push(l),
        client: { stepCapMs: 100 },
      }),
    );
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "failed", calls: 0, unscored: 2, inputTokens: 0, usd: 0 });
    expect(lines.join("\n")).toContain("step cap reached");
  });

  test("the step cap is one deadline: findings past it are not read, and a cap the reads used up starts no call", async () => {
    let t = 0;
    let reads = 0;
    let calls = 0;
    const out = await runRankerStep(
      [finding(), finding({ title: "U" }), finding({ title: "V" })],
      deps({
        now: () => t,
        read: () => (reads++, (t += 60), "x\n"),
        fetch: asFetch(async () => (calls++, answer(1, 1))),
        client: { stepCapMs: 100 },
      }),
    );
    // Two reads fit (at 0 and 60); the third would start at 120, past the cap, so nothing is left for calls.
    expect(reads).toBe(2);
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "failed", calls: 0, unscored: 3 });
  });

  test("calls get the cap that the reads left", async () => {
    let t = 0;
    const asked: number[] = [];
    await runRankerStep(
      [finding(), finding({ title: "U" })],
      deps({
        now: () => t,
        read: () => ((t += 60), "x\n"),
        client: { stepCapMs: 150, timeoutSignal: (ms: number) => (asked.push(ms), new AbortController().signal) },
      }),
    );
    expect(asked[0]).toBe(30);
  });

  test("no eligible finding: status none and no call", async () => {
    let calls = 0;
    const list = [finding({ severity: "fix" })];
    const out = await runRankerStep(list, deps({ fetch: asFetch(async () => (calls++, answer(1, 1))) }));
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "none", calls: 0, unscored: 0 });
    expect(out.findings).toEqual(list);
  });

  test("one failed call leaves that finding unscored: partial", async () => {
    const out = await runRankerStep(
      [finding({ title: "a" }), finding({ title: "b" })],
      deps({
        fetch: asFetch(async (_u, init) =>
          JSON.parse(init.body as string).state.includes("Title: b") ? new Response("no", { status: 500 }) : answer(4, 4),
        ),
      }),
    );
    expect(out.run).toMatchObject({ status: "partial", calls: 2, unscored: 1 });
    expect(out.findings[0]!.ranker).toBeDefined();
    expect(out.findings[1]!.ranker).toBeUndefined();
  });

  test("every call failing: status failed, findings untouched, estimated tokens and cost", async () => {
    const list = [finding()];
    const out = await runRankerStep(list, deps({ fetch: asFetch(async () => new Response("no", { status: 503 })) }));
    expect(out.run).toMatchObject({ status: "failed", calls: 1, unscored: 1, costEstimated: true });
    expect(out.run!.inputTokens).toBeGreaterThan(0);
    expect(out.run!.usd).toBeGreaterThan(0);
    expect(out.findings).toEqual(list);
  });

  test("a throw anywhere in the step never escapes: the review stays as it is, the status is failed", async () => {
    const list = [finding()];
    const logs: string[] = [];
    const out = await runRankerStep(
      list,
      deps({
        read: () => {
          throw new Error("boom");
        },
        log: (l) => logs.push(l),
      }),
    );
    expect(out.findings).toEqual(list);
    expect(out.run).toMatchObject({ status: "failed", unscored: 1 });
    expect(logs.join("\n")).toContain("boom");
  });

  test("a git failure reading the code: that finding is not sent and stays unscored", async () => {
    const { GitReadError } = await import("./state");
    let calls = 0;
    const out = await runRankerStep(
      [finding()],
      deps({
        read: () => {
          throw new GitReadError("git failed");
        },
        fetch: asFetch(async () => (calls++, answer(1, 1))),
      }),
    );
    expect(calls).toBe(0);
    expect(out.run).toMatchObject({ status: "failed", calls: 0, unscored: 1 });
  });

  test("the key never reaches a log line, the findings or the run record, whether a call or a read throws it", async () => {
    for (const over of [
      { fetch: asFetch(async () => Promise.reject(new Error(`connect failed, Authorization: Bearer ${KEY}`))) },
      {
        read: (): string => {
          throw new Error(`boom ${KEY}`);
        },
      },
    ]) {
      const logs: string[] = [];
      const out = await runRankerStep([finding()], deps({ ...over, log: (l) => logs.push(l) }));
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.join("\n")).toContain("[key]");
      expect(JSON.stringify(out)).not.toContain(KEY);
      expect(logs.join("\n")).not.toContain(KEY);
    }
  });
});

describe("rankerRunLine", () => {
  test("one line per status, with no key and no newline", () => {
    const base = { calls: 0, unscored: 0, inputTokens: 0, usd: 0 };
    expect(rankerRunLine({ ...base, status: "no-key" })).toBe(
      "Ranker: on, but TYPESAFE_API_KEY is not set, so findings keep the model's order",
    );
    expect(rankerRunLine({ ...base, status: "none" })).toBe("Ranker: no Consider finding was eligible, no call made");
    expect(rankerRunLine({ ...base, status: "failed" })).toBe("Ranker: failed, no call made, findings keep the model's order");
    expect(rankerRunLine({ status: "ran", calls: 3, unscored: 0, inputTokens: 4800, usd: 0.0002 })).toBe(
      "Ranker: ran, 3 calls, 4.8k input tokens, $0.0002 billed by TypeSafe",
    );
    expect(rankerRunLine({ status: "partial", calls: 3, unscored: 1, inputTokens: 100, usd: 0.000004, costEstimated: true })).toBe(
      "Ranker: partial, 1 finding unscored, 3 calls, 100 input tokens, about $0.0000 billed by TypeSafe (estimated)",
    );
  });
});
