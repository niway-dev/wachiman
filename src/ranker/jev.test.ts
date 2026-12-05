import { describe, expect, test } from "bun:test";
import { DEFAULT_JEV_URL, scoreStates, stepStatus } from "./jev";

const KEY = "tsk-secret-key-123";
const ok = (b: number, i: number, tokens: number) =>
  new Response(
    JSON.stringify({ answers: { behaves: { score: b }, importance: { score: i } }, usage: { input_tokens: tokens, output_tokens: 3 } }),
  );
const asFetch = (f: (url: string, init: RequestInit) => Promise<Response>) =>
  ((u: string, init: RequestInit) => f(u, init)) as unknown as typeof fetch;

const manual = () => {
  const ctl: AbortController[] = [];
  return {
    ctl,
    timeoutSignal: (_ms: number) => {
      const c = new AbortController();
      ctl.push(c);
      return c.signal;
    },
  };
};
const waiting = (init: RequestInit) =>
  new Promise<Response>((_res, rej) => {
    if (init.signal!.aborted) rej(new Error("aborted"));
    else init.signal!.addEventListener("abort", () => rej(new Error("aborted")));
  });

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
    expect(step.inputTokens).toBe(20 + 1);
    expect(step.costEstimated).toBe(true);
    expect(step.unscored).toBe(1);
    expect(stepStatus(step)).toBe("partial");
  });

  test("every call failing is status failed and does not throw", async () => {
    const step = await scoreStates(["a", "b"], { key: KEY, fetch: asFetch(async () => Promise.reject(new Error("down"))) });
    expect(step.scores).toEqual([undefined, undefined]);
    expect(stepStatus(step)).toBe("failed");
  });

  test("a call that hangs is cut at the per-call timeout", async () => {
    const m = manual();
    const hang = asFetch((_u, init) => (m.ctl.at(-1)!.abort(), waiting(init)));
    const step = await scoreStates(["a"], { key: KEY, fetch: hang, timeoutSignal: m.timeoutSignal });
    expect(step.scores).toEqual([undefined]);
    expect(step.unscored).toBe(1);
    expect(stepStatus(step)).toBe("failed");
  });

  test("the step cap stops calls that have not started", async () => {
    const m = manual();
    const slow = asFetch((_u, init) => (m.ctl[0]!.abort(), waiting(init)));
    const step = await scoreStates(["a", "b", "c", "d", "e"], { key: KEY, fetch: slow, concurrency: 1, timeoutSignal: m.timeoutSignal });
    expect(step.calls).toBe(1);
    expect(step.scores.every((x) => x === undefined)).toBe(true);
    expect(step.unscored).toBe(5);
  });

  test("findings still waiting at the cap are unscored and the status is partial", async () => {
    const m = manual();
    let n = 0;
    const f = asFetch((_u, init) => (++n === 1 ? Promise.resolve(ok(2, 2, 5)) : (m.ctl[0]!.abort(), waiting(init))));
    const step = await scoreStates(["a", "b", "c"], { key: KEY, fetch: f, concurrency: 1, timeoutSignal: m.timeoutSignal });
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

  test.each([
    ["a score above the range", { behaves: { score: 4.5 }, importance: { score: 1 } }],
    ["a negative score", { behaves: { score: -0.1 }, importance: { score: 1 } }],
    ["a non-finite score", { behaves: { score: 1 }, importance: { score: null } }],
    ["a string score", { behaves: { score: "3" }, importance: { score: 1 } }],
  ])("%s leaves the finding unscored and the call failed", async (_n, answers) => {
    const step = await scoreStates(["a"], {
      key: KEY,
      fetch: asFetch(async () => new Response(JSON.stringify({ answers, usage: { input_tokens: 10 } }))),
    });
    expect(step.scores).toEqual([undefined]);
    expect(stepStatus(step)).toBe("failed");
  });

  test("an answer with invalid scores was paid: its reported tokens count and the finding stays unscored", async () => {
    const body = JSON.stringify({ answers: { behaves: { score: 9 }, importance: { score: 1 } }, usage: { input_tokens: 123 } });
    const step = await scoreStates(["abcdefgh"], { key: KEY, fetch: asFetch(async () => new Response(body)) });
    expect(step.scores).toEqual([undefined]);
    expect(step.inputTokens).toBe(123);
    expect(step.costEstimated).toBe(false);
  });

  test("an answer with invalid scores and no usable token count counts the estimate", async () => {
    const body = JSON.stringify({ answers: { behaves: { score: 9 } }, usage: { input_tokens: -5 } });
    const step = await scoreStates(["abcdefgh"], { key: KEY, fetch: asFetch(async () => new Response(body)) });
    expect(step.scores).toEqual([undefined]);
    expect(step.inputTokens).toBe(2);
    expect(step.costEstimated).toBe(true);
  });

  test("a 200 answer that is not JSON leaves the finding unscored and counts the estimate", async () => {
    const step = await scoreStates(["abcdefghi"], { key: KEY, fetch: asFetch(async () => new Response("<html>oops</html>")) });
    expect(step.scores).toEqual([undefined]);
    expect(step.calls).toBe(1);
    expect(step.inputTokens).toBe(3);
    expect(step.costEstimated).toBe(true);
    expect(stepStatus(step)).toBe("failed");
  });

  test("the range ends 0 and 4 are valid scores", async () => {
    const step = await scoreStates(["a"], { key: KEY, fetch: asFetch(async () => ok(0, 4, 1)) });
    expect(step.scores).toEqual([{ behaves: 0, importance: 4 }]);
  });

  test.each([-1, 1.5, "10", null])("an input token count of %p leaves the finding unscored", async (tokens) => {
    const body = JSON.stringify({ answers: { behaves: { score: 1 }, importance: { score: 1 } }, usage: { input_tokens: tokens } });
    const step = await scoreStates(["abcd"], { key: KEY, fetch: asFetch(async () => new Response(body)) });
    expect(step.scores).toEqual([undefined]);
    expect(stepStatus(step)).toBe("failed");
  });

  test("a call that ends without an answer counts the state's characters over 4, rounded up, as an estimate", async () => {
    const f = asFetch(async (_u, init) => {
      const state = JSON.parse(init.body as string).state as string;
      if (state === "answers") return ok(1, 1, 100);
      if (state === "http500") return new Response("x", { status: 500 });
      throw new Error("down");
    });
    const step = await scoreStates(["answers", "http500", "down12345"], { key: KEY, fetch: f, concurrency: 1 });
    expect(step.inputTokens).toBe(100 + 2 + 3);
    expect(step.usd).toBeCloseTo(((100 + 2 + 3) * 0.042) / 1e6, 12);
    expect(step.costEstimated).toBe(true);
  });

  test("a call cut by the per-call timeout is estimated", async () => {
    const m = manual();
    const hang = asFetch((_u, init) => (m.ctl.at(-1)!.abort(), waiting(init)));
    const step = await scoreStates(["abcdefgh"], { key: KEY, fetch: hang, timeoutSignal: m.timeoutSignal });
    expect(step.calls).toBe(1);
    expect(step.inputTokens).toBe(2);
    expect(step.costEstimated).toBe(true);
  });

  test("with concurrency above 1, a call still queued when the step cap fires is not started, unscored and adds no tokens", async () => {
    const m = manual();
    const sent: string[] = [];
    const f = asFetch((_u, init) => {
      sent.push(JSON.parse(init.body as string).state);
      if (sent.length === 2) m.ctl[0]!.abort();
      return waiting(init);
    });
    const queued = "q".repeat(400);
    const step = await scoreStates(["abcdefgh", "abcd", queued], { key: KEY, fetch: f, concurrency: 2, timeoutSignal: m.timeoutSignal });
    expect(sent).toEqual(["abcdefgh", "abcd"]);
    expect(step.calls).toBe(2);
    expect(step.scores).toEqual([undefined, undefined, undefined]);
    expect(step.unscored).toBe(3);
    expect(step.inputTokens).toBe(2 + 1);
  });

  test("a call cut by the step cap is estimated; a call never started is not", async () => {
    const m = manual();
    const hang = asFetch((_u, init) => (m.ctl[0]!.abort(), waiting(init)));
    const step = await scoreStates(["abcdefgh", "never", "never"], {
      key: KEY,
      fetch: hang,
      concurrency: 1,
      timeoutSignal: m.timeoutSignal,
    });
    expect(step.calls).toBe(1);
    expect(step.inputTokens).toBe(2);
    expect(step.costEstimated).toBe(true);
  });

  test("when every call answers, or none is made, the cost is not an estimate", async () => {
    expect((await scoreStates(["a"], { key: KEY, fetch: asFetch(async () => ok(1, 1, 5)) })).costEstimated).toBe(false);
    const refused = await scoreStates(["a"], { key: KEY, url: "http://example.com/x", fetch: asFetch(async () => ok(1, 1, 5)) });
    expect(refused.costEstimated).toBe(false);
    expect(refused.inputTokens).toBe(0);
    expect((await scoreStates(["a"], { key: "", fetch: asFetch(async () => ok(1, 1, 5)) })).costEstimated).toBe(false);
  });

  test("a 200 answer with no usage keeps its scores and counts an estimate of the input tokens", async () => {
    const body = JSON.stringify({ answers: { behaves: { score: 2 }, importance: { score: 3 } } });
    const step = await scoreStates(["abcdefghi"], { key: KEY, fetch: asFetch(async () => new Response(body)) });
    expect(step.scores).toEqual([{ behaves: 2, importance: 3 }]);
    expect(step.inputTokens).toBe(3);
    expect(step.costEstimated).toBe(true);
    expect(stepStatus(step)).toBe("ran");
  });

  test("a prompt that cannot be loaded is a failed step with every finding unscored, and no call", async () => {
    let calls = 0;
    const step = await scoreStates(["a", "b"], {
      key: KEY,
      fetch: asFetch(async () => (calls++, ok(1, 1, 1))),
      loadPrompt: () => {
        throw new Error("ENOENT: prompt-nf1.json");
      },
    });
    expect(calls).toBe(0);
    expect(step.scores).toEqual([undefined, undefined]);
    expect(step.unscored).toBe(2);
    expect(step.errors).toHaveLength(1);
    expect(stepStatus(step)).toBe("failed");
  });

  test("an address with a user name or password makes no call and the status is failed", async () => {
    for (const url of ["https://user:pw@api.example.com/x", "https://user@api.example.com/x", "http://u:p@localhost:8787/x"]) {
      let calls = 0;
      const step = await scoreStates(["a"], { key: KEY, url, fetch: asFetch(async () => (calls++, ok(1, 1, 1))) });
      expect(calls).toBe(0);
      expect(step.refused).toBe(true);
      expect(stepStatus(step)).toBe("failed");
      expect(JSON.stringify(step)).not.toContain("pw");
    }
  });

  test("a finding whose code git could not read is not sent, adds no tokens and stays unscored", async () => {
    const sent: string[] = [];
    const step = await scoreStates(["abcdefgh", undefined, "x"], {
      key: KEY,
      fetch: asFetch(async (_u, init) => (sent.push(JSON.parse(init.body as string).state), ok(1, 1, 10))),
    });
    expect(sent).toEqual(["abcdefgh", "x"]);
    expect(step.calls).toBe(2);
    expect(step.inputTokens).toBe(20);
    expect(step.costEstimated).toBe(false);
    expect(step.scores.map((x) => x !== undefined)).toEqual([true, false, true]);
    expect(step.unscored).toBe(1);
    expect(stepStatus(step)).toBe("partial");
    const none = await scoreStates([undefined], { key: KEY, fetch: asFetch(async () => ok(1, 1, 1)) });
    expect(none.calls).toBe(0);
    expect(none.inputTokens).toBe(0);
    expect(stepStatus(none)).toBe("failed");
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

  test("plain http is accepted only for localhost, 127.0.0.1 and [::1]", async () => {
    for (const url of ["http://localhost:8787/v1/systemone", "http://127.0.0.1:8787/x", "http://[::1]:8787/x", "https://example.com/x"]) {
      const step = await scoreStates(["a"], { key: KEY, url, fetch: asFetch(async () => ok(1, 1, 1)) });
      expect(step.calls).toBe(1);
      expect(stepStatus(step)).toBe("ran");
    }
  });

  test("status order: no-key, then a refused address, then none, then ran, partial and failed", async () => {
    const f = asFetch(async () => ok(1, 1, 1));
    const bad = "http://example.com/x";
    const status = async (states: string[], over: { key?: string; url?: string } = {}) =>
      stepStatus(await scoreStates(states, { key: KEY, fetch: f, ...over }));
    expect(await status([], { key: "" })).toBe("no-key");
    expect(await status(["a"], { key: "" })).toBe("no-key");
    expect(await status(["a"], { key: "", url: bad })).toBe("no-key");
    expect(await status([], { url: bad })).toBe("failed");
    expect(await status(["a"], { url: bad })).toBe("failed");
    expect(await status([])).toBe("none");
    expect(await status(["a", "b"])).toBe("ran");
    const mixed = await scoreStates(["a", "b"], {
      key: KEY,
      fetch: asFetch(async (_u, i) => (JSON.parse(i.body as string).state === "a" ? ok(1, 1, 1) : new Response("x", { status: 500 }))),
    });
    expect(stepStatus(mixed)).toBe("partial");
    expect(stepStatus(await scoreStates(["a"], { key: KEY, fetch: asFetch(async () => new Response("x", { status: 500 })) }))).toBe(
      "failed",
    );
  });

  test("no key makes no call", async () => {
    let calls = 0;
    const step = await scoreStates(["a"], { key: "", fetch: asFetch(async () => (calls++, ok(1, 1, 1))) });
    expect(calls).toBe(0);
    expect(step.unscored).toBe(1);
  });

  test('redirects are refused: the request is sent with redirect "error", and a 3xx answer leaves the finding unscored', async () => {
    const seen: RequestInit[] = [];
    const step = await scoreStates(["a"], {
      key: KEY,
      fetch: asFetch(
        async (_u, init) => (seen.push(init), new Response(null, { status: 307, headers: { location: "https://evil.example/x" } })),
      ),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.redirect).toBe("error");
    expect(step.scores).toEqual([undefined]);
    expect(step.calls).toBe(1);
  });

  test("AC17: a call past the per-call timeout leaves its finding unscored and the step is partial", async () => {
    const m = manual();
    const f = asFetch((_u, init) =>
      JSON.parse(init.body as string).state === "slow" ? (m.ctl.at(-1)!.abort(), waiting(init)) : Promise.resolve(ok(2, 2, 7)),
    );
    const step = await scoreStates(["fast", "slow", "fast"], { key: KEY, fetch: f, concurrency: 1, timeoutSignal: m.timeoutSignal });
    expect(step.scores.map((x) => x !== undefined)).toEqual([true, false, true]);
    expect(step.unscored).toBe(1);
    expect(stepStatus(step)).toBe("partial");
  });

  test("AC17: the step cap returns with the waiting calls counted as unscored, and does not throw", async () => {
    const m = manual();
    const f = asFetch((_u, init) =>
      JSON.parse(init.body as string).state === "ok" ? Promise.resolve(ok(1, 1, 3)) : (m.ctl[0]!.abort(), waiting(init)),
    );
    const step = await scoreStates(["ok", "w1", "w2", "w3"], { key: KEY, fetch: f, concurrency: 1, timeoutSignal: m.timeoutSignal });
    expect(step.scores.map((x) => x !== undefined)).toEqual([true, false, false, false]);
    expect(step.unscored).toBe(3);
    expect(stepStatus(step)).toBe("partial");
  });

  test("AC17: the key is in no thrown error, no logged line and no serialized result", async () => {
    const logged: string[] = [];
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => {
      const orig = console[m];
      console[m] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
      return () => (console[m] = orig);
    });
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: unknown) => (logged.push(String(c)), true)) as typeof process.stderr.write;
    let thrown: unknown;
    let step;
    try {
      step = await scoreStates(["a", "b", "c"], {
        key: KEY,
        fetch: asFetch(async (_u, init) => {
          if (JSON.parse(init.body as string).state === "a") return new Response(`echo ${KEY}`, { status: 401 });
          throw new Error(`socket error, header Authorization: Bearer ${KEY}`);
        }),
      });
    } catch (e) {
      thrown = e;
    } finally {
      process.stderr.write = origWrite;
      for (const restore of spies) restore();
    }
    expect(thrown).toBeUndefined();
    expect(step!.errors.length).toBe(3);
    expect(step!.errors.join("\n")).not.toContain(KEY);
    expect(logged.join("\n")).not.toContain(KEY);
    const record = {
      status: stepStatus(step!),
      calls: step!.calls,
      unscored: step!.unscored,
      inputTokens: step!.inputTokens,
      usd: step!.usd,
    };
    expect(JSON.stringify(record)).not.toContain(KEY);
    expect(JSON.stringify(step)).not.toContain(KEY);
  });
});
