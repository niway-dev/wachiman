import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCall } from "../call-message";
import { loadConfig } from "../config";
import { localProviderAllowed } from "../local";
import { skippedFileModel } from "../repo-settings";
import { getProvider, PROVIDER_NAMES, UnknownProviderError } from "./index";
import { InterruptedError } from "./claude-code";
import {
  buildFreeChildEnv,
  buildOpencodeFreeArgs,
  DEFAULT_OPENCODE_FREE_MODEL,
  freeBaseModel,
  isFreeModelSlug,
  normalizeFreeModel,
  OPENCODE_FREE_DEFAULT_TIMEOUT_S,
  opencodeFreeModelArg,
  OpencodeFreeProvider,
  prettyFreeModel,
} from "./opencode-free";

const temps: string[] = [];
function tmp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function fakeBinary(script: string) {
  const dir = tmp("wachiman-opencode-free-bin-");
  const bin = join(dir, "opencode");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("opencode-free model normalization and validation", () => {
  test("qualifies bare model names with opencode/ and preserves explicit provider prefixes", () => {
    expect(normalizeFreeModel("deepseek-v4.1-flash-free")).toBe("opencode/deepseek-v4.1-flash-free");
    expect(normalizeFreeModel("opencode/deepseek-v4.1-flash-free#low")).toBe("opencode/deepseek-v4.1-flash-free#low");
    expect(normalizeFreeModel("opencode-go/deepseek-v4.1-flash")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(freeBaseModel("opencode/deepseek-v4.1-flash-free#high")).toBe("opencode/deepseek-v4.1-flash-free");
    expect(prettyFreeModel("opencode/deepseek-v4.1-flash-free")).toBe("Deepseek V4.1 Flash Free");
  });

  test("accepts only opencode/*-free slugs", () => {
    expect(isFreeModelSlug("opencode/deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeModelSlug("deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeModelSlug("opencode/hy4-flash-free#low")).toBe(true);
    expect(isFreeModelSlug("opencode-go/deepseek-v4.1-flash")).toBe(false);
    expect(isFreeModelSlug("opencode-go/iceman-contributor-free")).toBe(false);
    expect(isFreeModelSlug("opencode/big-pickle")).toBe(false);
    expect(isFreeModelSlug("opencode/-free")).toBe(false);
    expect(isFreeModelSlug("claude-sonnet-5-5")).toBe(false);
  });

  test("clamps effort variants for known free models and omits suffix for unknown free models", () => {
    expect(opencodeFreeModelArg("deepseek-v4.1-flash-free", "low")).toBe("opencode/deepseek-v4.1-flash-free#low");
    expect(opencodeFreeModelArg("deepseek-v4.1-flash-free", "medium")).toBe("opencode/deepseek-v4.1-flash-free#low");
    expect(opencodeFreeModelArg("deepseek-v4.1-flash-free", "high")).toBe("opencode/deepseek-v4.1-flash-free#high");
    expect(opencodeFreeModelArg("opencode/deepseek-v4.1-flash-free#max", "low")).toBe("opencode/deepseek-v4.1-flash-free#max");
    expect(opencodeFreeModelArg("opencode/hy4-flash-free", "high")).toBe("opencode/hy4-flash-free");
    expect(buildOpencodeFreeArgs({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low" })).toContain("opencode/deepseek-v4.1-flash-free#low");
  });
});

describe("opencode-free isolation environment", () => {
  test("overrides HOME and all XDG dirs to per-call scratch directories and strips secrets", () => {
    const child = buildFreeChildEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/real-user",
        XDG_DATA_HOME: "/home/real-user/.local/share",
        XDG_STATE_HOME: "/home/real-user/.local/state",
        XDG_CACHE_HOME: "/home/real-user/.cache",
        XDG_CONFIG_HOME: "/home/real-user/.config",
        OPENCODE_API_KEY: "secret-key",
        GH_TOKEN: "ghp_secret",
      },
      {
        home: "/tmp/s/home",
        xdgConfigHome: "/tmp/s/cfg",
        xdgDataHome: "/tmp/s/data",
        xdgStateHome: "/tmp/s/state",
        xdgCacheHome: "/tmp/s/cache",
        configContent: "{}",
      },
      "linux",
    );
    expect(child.HOME).toBe("/tmp/s/home");
    expect(child.XDG_DATA_HOME).toBe("/tmp/s/data");
    expect(child.XDG_STATE_HOME).toBe("/tmp/s/state");
    expect(child.XDG_CACHE_HOME).toBe("/tmp/s/cache");
    expect(child.XDG_CONFIG_HOME).toBe("/tmp/s/cfg");
    expect(child.OPENCODE_API_KEY).toBeUndefined();
    expect(child.GH_TOKEN).toBeUndefined();
  });
});

describe("OpencodeFreeProvider preflight and run", () => {
  test("preflight succeeds without login and never calls opencode auth", () => {
    const log = join(tmp("wachiman-of-log-"), "calls.txt");
    const bin = fakeBinary(`
      printf '%s\\n' "$*" >> '${log}'
      if [ "$1" = "--version" ]; then echo "opencode v2.6.6"; exit 0; fi
      if [ "$1" = "models" ]; then echo "opencode/deepseek-v4.1-flash-free"; echo "opencode/hy4-flash-free"; exit 0; fi
      exit 1
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    provider.preflight();
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("--version");
    expect(calls).toContain("models --standalone");
    expect(calls).not.toContain("auth");
    expect(provider.modelLabel()).toBe("Deepseek V4.1 Flash Free via OpenCode Free 2.6.6");
  });

  test("preflight rejects paid / opencode-go models before spawning", () => {
    const provider = new OpencodeFreeProvider({ model: "opencode-go/deepseek-v4.1-flash", effort: "low", binary: "/nonexistent" });
    expect(() => provider.preflight()).toThrow("accepts only OpenCode free models");
  });

  test("run parses NDJSON, prices at $0 by default, and isolates HOME/XDG_DATA_HOME", async () => {
    const envDump = join(tmp("wachiman-of-env-"), "env.txt");
    const head = tmp("wachiman-of-head-");
    const bin = fakeBinary(`
      printf 'HOME=%s\\nXDG_DATA_HOME=%s\\n' "$HOME" "$XDG_DATA_HOME" > '${envDump}'
      cat >/dev/null
      echo '{"type":"step_start"}'
      echo '{"type":"text","part":{"text":"{\\"ok\\":true}"}}'
      echo '{"type":"step_finish","part":{"reason":"stop","tokens":{"input":1000,"output":50,"reasoning":200,"cache":{"read":500,"write":0}}}}'
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      maxTurns: 10,
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      promptViaStdin: true,
      prompt: "review",
    });
    expect(res.isError).toBe(false);
    expect(res.terminalReason).toBe("success");
    expect(res.structuredOutput).toEqual({ ok: true });
    expect(res.costUsd).toBe(0);
    expect(res.costKnown).toBe(true);
    expect(res.usage).toEqual({ input: 1000, output: 250, cacheRead: 500, cacheWrite: 0 });
    const dumped = readFileSync(envDump, "utf8");
    const homeLine = dumped
      .split("\n")
      .find((line) => line.startsWith("HOME="))
      ?.slice("HOME=".length);
    const dataLine = dumped
      .split("\n")
      .find((line) => line.startsWith("XDG_DATA_HOME="))
      ?.slice("XDG_DATA_HOME=".length);
    expect(homeLine).toContain("wachiman-review-opencode-free-");
    expect(homeLine).not.toBe(process.env.HOME);
    expect(dataLine).toContain("wachiman-review-opencode-free-");
  });

  test("rejects structured output emitted in an earlier step when the final step stops on tool-calls", async () => {
    const head = tmp("wachiman-of-finalstep-");
    const bin = fakeBinary(`
      cat >/dev/null
      echo '{"type":"step_start"}'
      echo '{"type":"text","part":{"text":"{\\"ok\\":true}"}}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
      echo '{"type":"step_start"}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      maxTurns: 2,
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      promptViaStdin: true,
      prompt: "review",
    });
    expect(res.isError).toBe(true);
    expect(res.structuredOutput).toBeUndefined();
    expect(res.terminalReason).toBe("turns");
  });

  test("turns SIGINT/SIGTERM kills into InterruptedError so Ctrl-C aborts remaining batches", async () => {
    const head = tmp("wachiman-of-sigint-");
    const bin = fakeBinary(`
      cat >/dev/null
      kill -TERM $$
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    await expect(
      provider.run({
        cwd: head,
        addDirs: [],
        allowedTools: ["read", "glob", "grep"],
        maxBudgetUsd: 1,
        promptViaStdin: true,
        prompt: "review",
      }),
    ).rejects.toBeInstanceOf(InterruptedError);
  });

  test("classifies maxTurns exhaustion without schema output as terminalReason turns", async () => {
    const head = tmp("wachiman-of-turns-");
    const bin = fakeBinary(`
      cat >/dev/null
      echo '{"type":"step_start"}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
      echo '{"type":"step_start"}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      maxTurns: 2,
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      promptViaStdin: true,
      prompt: "review",
    });
    expect(res.isError).toBe(true);
    expect(res.terminalReason).toBe("turns");
    expect(res.errorText).toContain("2-turn limit");
    expect(res.errorText).toContain("requested schema");
  });

  test("omits schema wording from turn-limit error text when no outputSchema was requested", async () => {
    const head = tmp("wachiman-of-turns-noschema-");
    const bin = fakeBinary(`
      cat >/dev/null
      echo '{"type":"step_start"}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
      echo '{"type":"step_start"}'
      echo '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":100,"output":20}}}'
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      maxTurns: 2,
      promptViaStdin: true,
      prompt: "explain this change",
    });
    expect(res.isError).toBe(true);
    expect(res.terminalReason).toBe("turns");
    expect(res.errorText).toContain("before finishing its answer");
    expect(res.errorText).not.toContain("schema");
    expect(res.providerError).toBeUndefined();
  });

  test("keeps schema-only failures as providerError other even when model prose mentions rate limits", async () => {
    const head = tmp("wachiman-of-schema-prose-");
    const bin = fakeBinary(`
      cat >/dev/null
      echo '{"type":"step_start"}'
      echo '{"type":"text","part":{"text":"I could not finish: rate limit handling in this diff is unclear."}}'
      echo '{"type":"step_finish","part":{"reason":"stop","tokens":{"input":100,"output":20}}}'
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      promptViaStdin: true,
      prompt: "review",
    });
    expect(res.isError).toBe(true);
    expect(res.terminalReason).toBe("error");
    expect(res.providerError).toBe("other");
    expect(res.errorText).toContain("rate limit handling");
  });

  test("classifies live provider.free-limit error as rate_limit and surfaces retryAfterMs", async () => {
    const head = tmp("wachiman-of-quota-");
    const bin = fakeBinary(`
      cat >/dev/null
      echo '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.","status":429,"retryAfterMs":3856000}}'
      exit 1
    `);
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: bin });
    const res = await provider.run({
      cwd: head,
      addDirs: [],
      allowedTools: ["read", "glob", "grep"],
      maxBudgetUsd: 1,
      promptViaStdin: true,
      prompt: "review",
    });
    expect(res.isError).toBe(true);
    expect(res.providerError).toBe("rate_limit");
    expect(res.errorText).toContain("retry after 65m");
  });

  test("refuses escaping symlinks in readable directories", async () => {
    const outside = tmp("wachiman-of-outside-");
    writeFileSync(join(outside, "secret.txt"), "nope");
    const head = tmp("wachiman-of-head-");
    symlinkSync(join(outside, "secret.txt"), join(head, "leak.txt"));
    const provider = new OpencodeFreeProvider({ model: DEFAULT_OPENCODE_FREE_MODEL, effort: "low", binary: "/nonexistent" });
    await expect(
      provider.run({
        cwd: head,
        addDirs: [],
        allowedTools: ["read", "glob", "grep"],
        maxBudgetUsd: 1,
        promptViaStdin: true,
        prompt: "review",
      }),
    ).rejects.toThrow("symlink");
  });
});

describe("opencode-free wiring in registry, config, local and repo-settings", () => {
  test("wires defaults (auto effort, free verifier, 1800s timeout) and local-only guard", () => {
    expect(PROVIDER_NAMES).toContain("opencode-free");
    expect(localProviderAllowed("opencode-free", {}, {})).toBe("opencode-free");
    expect(() => localProviderAllowed("opencode-free", {}, { profile: "default" })).toThrow("--profile");
    expect(() => getProvider("opencode-free", { model: DEFAULT_OPENCODE_FREE_MODEL, dryRun: false, effort: "low" })).toThrow(
      UnknownProviderError,
    );
    const adapter = getProvider("opencode-free", {
      model: DEFAULT_OPENCODE_FREE_MODEL,
      dryRun: false,
      effort: "low",
      auth: "subscription",
    });
    expect(adapter.name).toBe("opencode-free");

    const cfg = loadConfig({ WACHIMAN_PROVIDER: "opencode-free" }, () => {}, { local: true });
    expect(cfg.model).toBe(DEFAULT_OPENCODE_FREE_MODEL);
    expect(cfg.verifierModel).toBe(DEFAULT_OPENCODE_FREE_MODEL);
    expect(cfg.effortAuto).toBe(true);
    expect(cfg.callTimeoutS).toBe(OPENCODE_FREE_DEFAULT_TIMEOUT_S);

    expect(skippedFileModel("opencode-free", "claude-sonnet-5-5")).toContain("not an OpenCode free model");
    expect(skippedFileModel("opencode-free", "opencode-go/deepseek-v4.1-flash")).toContain("not an OpenCode free model");
    expect(skippedFileModel("opencode-free", "opencode/deepseek-v4.1-flash-free")).toBeUndefined();

    const rateLimited = describeCall({
      label: "batch 1",
      provider: "opencode-free",
      credential: "subscription",
      isError: true,
      terminalReason: "error",
      providerError: "rate_limit",
      turns: 1,
      durationMs: 1000,
      costUsd: 0,
      errorText: "provider.free-limit: Free usage limit reached",
    });
    expect(rateLimited).toContain("OpenCode Free rate-limited the call");
    expect(rateLimited).not.toContain("Claude");
    expect(rateLimited).not.toContain("opencode auth login");

    const authRejected = describeCall({
      label: "batch 1",
      provider: "opencode-free",
      credential: "subscription",
      isError: true,
      terminalReason: "error",
      providerError: "auth",
      turns: 1,
      durationMs: 1000,
      costUsd: 0,
    });
    expect(authRejected).toContain("OpenCode Free refused the call");
    expect(authRejected).not.toContain("opencode auth login");
  });
});
