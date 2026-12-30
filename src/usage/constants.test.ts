import { describe, expect, test } from "bun:test";
import { OPERATIONS } from "../cost.ts";
import { PROVIDER_AUTHS } from "../providers/types.ts";
import { CREDENTIALS, RUN_STATES, TARGET_KINDS } from "./constants.ts";

describe("the names the usage log stores", () => {
  test("operations are the engine's, in one list", () => {
    expect([...OPERATIONS]).toEqual(["review", "re-review", "reply", "on-demand", "verify", "rank", "judge"]);
  });

  test("a credential is a provider auth or unknown", () => {
    expect([...PROVIDER_AUTHS]).toEqual(["api-key", "oauth-token", "subscription"]);
    expect([...CREDENTIALS]).toEqual(["api-key", "oauth-token", "subscription", "unknown"]);
  });

  test("target kinds and run states", () => {
    expect([...TARGET_KINDS]).toEqual(["branch", "commit", "range", "working-tree", "pull-request"]);
    expect([...RUN_STATES]).toEqual(["pending", "failed", "complete"]);
  });
});
