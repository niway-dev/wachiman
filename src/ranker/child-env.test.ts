/** AC18: the TypeSafe key and the ranker settings never reach the process that runs the reviewing agent. */
import { describe, expect, test } from "bun:test";
import { buildChildEnv as claudeEnv, CHILD_ENV_ALLOWLIST } from "../providers/claude-code";
import { buildChildEnv as codexEnv } from "../providers/codex";

const NAMES = ["TYPESAFE_API_KEY", "WACHIMAN_RANKER", "WACHIMAN_RANKER_URL"];
const env = { PATH: "/bin", TYPESAFE_API_KEY: "ts-secret", WACHIMAN_RANKER: "jev", WACHIMAN_RANKER_URL: "https://x.example" };

describe("the ranker's key and settings stay out of the agent's environment", () => {
  test("claude code: dropped under every auth mode and platform, and not in the allowlist", () => {
    for (const auth of [undefined, "subscription", "oauth-token"] as const)
      for (const platform of ["linux", "win32"]) {
        const child = claudeEnv(env, { auth, platform });
        for (const name of NAMES) expect(child).not.toHaveProperty(name);
        expect(JSON.stringify(child)).not.toContain("ts-secret");
      }
    for (const name of NAMES) expect(CHILD_ENV_ALLOWLIST as readonly string[]).not.toContain(name);
  });

  test("codex: dropped, and the value appears nowhere in the child environment", () => {
    const child = codexEnv(env, { home: "/h", codexHome: "/c" });
    for (const name of NAMES) expect(child).not.toHaveProperty(name);
    expect(JSON.stringify(child)).not.toContain("ts-secret");
  });
});
