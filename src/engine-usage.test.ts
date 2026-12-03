import { describe, expect, test } from "bun:test";
import type { CallCost } from "./cost";
import { runProvider, type CoreDeps } from "./engine";
import type { ProviderAdapter, ProviderResult } from "./providers/types";

type Step = (events: string[]) => Promise<ProviderResult>;

const ok: ProviderResult = {
  costUsd: 0.5,
  turns: 3,
  durationMs: 40,
  terminalReason: "success",
  isError: false,
  usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  model: "m-reported",
  raw: {},
};

function setup(step: Step, usage?: CoreDeps["usage"]) {
  const events: string[] = [];
  const costs: CallCost[] = [];
  const provider: ProviderAdapter = {
    name: "fake",
    auth: "subscription",
    preflight() {},
    modelLabel: () => "Fake",
    leaksSecret: () => false,
    run: () => {
      events.push("provider.run");
      return step(events);
    },
  };
  const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, costs, ...(usage ? { usage } : {}) };
  const call = () =>
    runProvider(
      deps,
      { model: "m-asked", maxTurns: 5, callTimeoutS: 60, trigger: undefined },
      "/tmp",
      { operation: "review", label: "batch 1/1" },
      "prompt",
      "/tmp",
      2,
    );
  return { events, costs, call };
}

describe("runProvider with a usage recorder", () => {
  test("asks for a call id before the provider runs and completes it from the cost the table gets", async () => {
    const ended: { id: string; cost: CallCost; state?: string }[] = [];
    const { events, costs, call } = setup(async () => ok, {
      beginCall: (start) => {
        events.push(`begin ${start.operation} ${start.label} ${start.model}`);
        return "call-1";
      },
      endCall: (id, cost, state) => {
        events.push("end");
        ended.push({ id, cost, state });
      },
    });
    await call();
    expect(events).toEqual(["begin review batch 1/1 m-asked", "provider.run", "end"]);
    expect(ended).toHaveLength(1);
    expect(ended[0].id).toBe("call-1");
    expect(ended[0].state).toBeUndefined();
    expect(ended[0].cost).toBe(costs[0]);
    expect(costs[0]).toMatchObject({ model: "m-reported", turns: 3, costUsd: 0.5, terminalReason: "success", auth: "subscription" });
  });

  test("a call the provider answers with an error result is completed with its terminal reason", async () => {
    const ended: { cost: CallCost; state?: string }[] = [];
    const { call } = setup(async () => ({ ...ok, isError: true, terminalReason: "error", costKnown: false }), {
      beginCall: () => "c",
      endCall: (_id, cost, state) => void ended.push({ cost, state }),
    });
    await call();
    expect(ended[0].state).toBeUndefined();
    expect(ended[0].cost).toMatchObject({ terminalReason: "error", costKnown: false, costUsd: 2 });
  });

  test("a provider that throws completes the call as failed with the unknown cost the table gets, then rethrows", async () => {
    const ended: { id: string; cost: CallCost; state?: string }[] = [];
    const { costs, call } = setup(
      async () => {
        throw new Error("boom");
      },
      {
        beginCall: () => "call-9",
        endCall: (id, cost, state) => void ended.push({ id, cost, state }),
      },
    );
    await expect(call()).rejects.toThrow("boom");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: "call-9", state: "failed" });
    expect(ended[0].cost).toEqual({ ...costs[0], terminalReason: "no result" });
    expect(costs[0].terminalReason).toContain("no result: Error: boom");
    expect(ended[0].cost).toMatchObject({ costKnown: false });
  });

  test("a recorder that throws changes nothing about the call or its result", async () => {
    const { costs, call } = setup(async () => ok, {
      beginCall: () => {
        throw new Error("log down");
      },
      endCall: () => {
        throw new Error("log down");
      },
    });
    const result = await call();
    expect(result.costUsd).toBe(0.5);
    expect(costs).toHaveLength(1);
  });

  test("a recorder that throws does not mask the provider's own error", async () => {
    const { call } = setup(
      async () => {
        throw new Error("boom");
      },
      {
        beginCall: () => "c",
        endCall: () => {
          throw new Error("log down");
        },
      },
    );
    await expect(call()).rejects.toThrow("boom");
  });

  test("without a recorder the call runs as before", async () => {
    const { events, call } = setup(async () => ok);
    await call();
    expect(events).toEqual(["provider.run"]);
  });
});
