import { describe, expect, test } from "bun:test";
import { DEFAULT_JEV_URL, scoreStates, stepStatus } from "./jev";

const KEY = "tsk-secret-key-123";
const ok = (b: number, i: number, tokens: number) =>
  new Response(
    JSON.stringify({ answers: { behaves: { score: b }, importance: { score: i } }, usage: { input_tokens: tokens, output_tokens: 3 } }),
  );
const asFetch = (f: (url: string, init: RequestInit) => Promise<Response>) =>
  ((u: string, init: RequestInit) => f(u, init)) as unknown as typeof fetch;

describe("scoreStates", () => {
  test("posts state, model and questions with a bearer key, and sums usage", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const step = await scoreStates(["s1", "s2"], {
      key: KEY,
      fetch: asFetch(async (url, init) => (seen.push({ url, init }), ok(3, 2, 1000))),
    });
    expect(seen[0]!.url).toBe(DEFAULT_JEV_URL);
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(seen[0]!.init.body as string);
    expect(Object.keys(body).sort()).toEqual(["model", "questions", "state"]);
    expect(body.model).toBe("jev-1.14.0");
    expect(step.scores).toEqual([
      { behaves: 3, importance: 2 },
      { behaves: 3, importance: 2 },
    ]);
    expect(step.calls).toBe(2);
    expect(step.inputTokens).toBe(2000);
    expect(step.usd).toBeCloseTo(0.000084, 9);
    expect(stepStatus(step)).toBe("ran");
  });

  test("one failed call leaves only that finding unscored", async () => {
    const step = await scoreStates(["a", "b", "c"], {
      key: KEY,
      fetch: asFetch(async (_u, init) =>
        JSON.parse(init.body as string).state === "b" ? new Response("no", { status: 500 }) : ok(1, 1, 10),
      ),
    });
    expect(step.scores.map((s) => s !== undefined)).toEqual([true, false, true]);
    expect(step.calls).toBe(3);
    expect(step.inputTokens).toBe(20);
    expect(step.unscored).toBe(1);
    expect(stepStatus(step)).toBe("partial");
  });

  test("every call failing is status failed and does not throw", async () => {
    const step = await scoreStates(["a", "b"], { key: KEY, fetch: asFetch(async () => Promise.reject(new Error("down"))) });
    expect(step.scores).toEqual([undefined, undefined]);
    expect(stepStatus(step)).toBe("failed");
  });

  test("a call that hangs is cut at the per-call timeout", async () => {
    const hang = asFetch((_u, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted")))));
    const t0 = Date.now();
    const step = await scoreStates(["a"], { key: KEY, fetch: hang, callTimeoutMs: 30 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(step.scores).toEqual([undefined]);
  });

  test("the step cap stops calls that have not started", async () => {
    const slow = asFetch((_u, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted")))));
    const step = await scoreStates(["a", "b", "c", "d", "e"], {
      key: KEY,
      fetch: slow,
      concurrency: 1,
      callTimeoutMs: 1000,
      stepCapMs: 30,
    });
    expect(step.calls).toBeLessThan(5);
    expect(step.scores.every((s) => s === undefined)).toBe(true);
    expect(step.unscored).toBe(5);
  });

  test("findings still waiting at the cap are unscored and the status is partial", async () => {
    let n = 0;
    const f = asFetch((_u, init) =>
      ++n === 1
        ? Promise.resolve(ok(2, 2, 5))
        : new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted")))),
    );
    const step = await scoreStates(["a", "b", "c"], { key: KEY, fetch: f, concurrency: 1, callTimeoutMs: 1000, stepCapMs: 40 });
    expect(step.unscored).toBe(2);
    expect(stepStatus(step)).toBe("partial");
  });

  test("never runs more than the concurrency at once", async () => {
    let live = 0;
    let peak = 0;
    await scoreStates(
      Array.from({ length: 10 }, (_, i) => `s${i}`),
      {
        key: KEY,
        concurrency: 4,
        fetch: asFetch(async () => {
          peak = Math.max(peak, ++live);
          await Bun.sleep(5);
          live--;
          return ok(1, 1, 1);
        }),
      },
    );
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  test("the key is absent from every error message, even one a runtime put it in", async () => {
    const step = await scoreStates(["a", "b"], {
      key: KEY,
      fetch: asFetch(async () => Promise.reject(new Error(`connect failed with Authorization: Bearer ${KEY}`))),
    });
    expect(step.errors).toHaveLength(2);
    expect(JSON.stringify(step)).not.toContain(KEY);
  });

  test("an answer without both scores counts as a failure", async () => {
    const step = await scoreStates(["a"], {
      key: KEY,
      fetch: asFetch(async () => new Response(JSON.stringify({ answers: { behaves: { score: 2 } } }))),
    });
    expect(step.scores).toEqual([undefined]);
  });

  test("no eligible findings: no call and status none", async () => {
    const step = await scoreStates([], { key: KEY, fetch: asFetch(async () => ok(1, 1, 1)) });
    expect(step.calls).toBe(0);
    expect(stepStatus(step)).toBe("none");
  });

  test("an address that is not https makes no call and the status is failed", async () => {
    for (const url of ["http://api.example.com/v1", "ftp://x/y", "not a url", "http://localhost.evil.com/x"]) {
      let calls = 0;
      const step = await scoreStates(["a", "b"], { key: KEY, url, fetch: asFetch(async () => (calls++, ok(1, 1, 1))) });
      expect(calls).toBe(0);
      expect(step.calls).toBe(0);
      expect(step.unscored).toBe(2);
      expect(stepStatus(step)).toBe("failed");
      expect(JSON.stringify(step)).not.toContain(KEY);
    }
  });

  test("plain http is accepted only for localhost and 127.0.0.1", async () => {
    for (const url of ["http://localhost:8787/v1/systemone", "http://127.0.0.1:8787/x", "https://example.com/x"]) {
      const step = await scoreStates(["a"], { key: KEY, url, fetch: asFetch(async () => ok(1, 1, 1)) });
      expect(step.calls).toBe(1);
      expect(stepStatus(step)).toBe("ran");
    }
  });
});
