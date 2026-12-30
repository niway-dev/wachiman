import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineConfig } from "../config";
import { UsageError } from "../config";
import { buildArmEnv, computeArmFingerprint, declaredArmFingerprint, loadArmsFile, parseInlineArm, resolveArmConfig } from "./arms";
import { EVAL_ARMS_FORMAT, type ArmSpec } from "./types";

const temps: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-eval-arms-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("loadArmsFile", () => {
  test("returns an empty list when the file is absent", () => {
    expect(loadArmsFile(join(scratch(), "missing.json"))).toEqual([]);
  });

  test("loads a valid arms file and rejects bad format, providers and duplicate names", () => {
    const path = join(scratch(), "arms.json");
    writeFileSync(
      path,
      JSON.stringify({
        format: EVAL_ARMS_FORMAT,
        arms: [
          { name: "a", provider: "opencode-free", model: "model", effort: "low", verify: false },
          {
            name: "b",
            provider: "antigravity",
            verifierProvider: "claude-code",
            verifierModel: "claude-sonnet-5-5",
            memory: "working-tree",
            instructions: { file: "AGENTS.md" },
            settings: "working-tree",
            prompt: { file: "review.md", runs: "instead" },
          },
        ],
      }),
    );
    const arms = loadArmsFile(path);
    expect(arms).toHaveLength(2);
    expect(arms[0]).toMatchObject({ name: "a", provider: "opencode-free", effort: "low", verify: false });
    expect(arms[1]).toMatchObject({
      memory: "working-tree",
      instructions: { file: "AGENTS.md" },
      settings: "working-tree",
      prompt: { file: "review.md", runs: "instead" },
    });

    const bad = [
      { format: "wrong", arms: [] },
      { format: EVAL_ARMS_FORMAT, arms: [{}] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "nope" }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", effort: "turbo" }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", verify: "yes" }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", memory: "nope" }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", prompt: { file: "x", runs: "bad" } }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", verfiy: true }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", prompt: { file: "x", runs: "beside", extra: 1 } }] },
      { format: EVAL_ARMS_FORMAT, arms: [{ name: "a", provider: "opencode", settings: { file: "s", extra: 1 } }] },
      {
        format: EVAL_ARMS_FORMAT,
        arms: [
          { name: "a", provider: "opencode" },
          { name: "a", provider: "codex" },
        ],
      },
    ];
    for (const content of bad) {
      const p = join(scratch(), "arms.json");
      writeFileSync(p, JSON.stringify(content));
      expect(() => loadArmsFile(p)).toThrow(UsageError);
    }
  });
});

describe("parseInlineArm", () => {
  test("parses provider, provider:model, @effort and the free provider", () => {
    expect(parseInlineArm("claude-code:claude-sonnet-5-5")).toMatchObject({
      name: "claude-code:claude-sonnet-5-5",
      provider: "claude-code",
      model: "claude-sonnet-5-5",
    });
    expect(parseInlineArm("opencode:opencode-go/deepseek-v4.1-flash@high")).toMatchObject({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
    });
    expect(parseInlineArm("antigravity:gemini-4-neon")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
    expect(parseInlineArm("opencode-free")).toMatchObject({ name: "opencode-free", provider: "opencode-free" });
  });

  test("resolves a named arm from arms.json", () => {
    const arms: ArmSpec[] = [{ name: "fast", provider: "opencode-free", effort: "low" }];
    expect(parseInlineArm("fast", arms)).toEqual(arms[0]!);
    expect(parseInlineArm("opencode:model@low", arms)).toMatchObject({ provider: "opencode", model: "model", effort: "low" });
  });

  test("rejects unknown providers, models with empty names and bad efforts", () => {
    for (const bad of ["", "unknown", "opencode:", "opencode:model@turbo", "fast"]) {
      expect(() => parseInlineArm(bad)).toThrow(UsageError);
    }
  });
});

describe("buildArmEnv", () => {
  const baseEnv: Record<string, string | undefined> = {
    PATH: "/usr/bin",
    HOME: "/home/u",
    TMPDIR: "/tmp",
    USER: "u",
    LANG: "en_US.UTF-8",
    WACHIMAN_HOME: "/home/u/.wachiman",
    CLAUDE_CONFIG_DIR: "/home/u/.claude",
    CODEX_HOME: "/home/u/.codex",
    XDG_DATA_HOME: "/home/u/.local/share",
    GOPATH: "/go",
    GOMODCACHE: "/go/pkg/mod",
    CARGO_HOME: "/cargo",
    VIRTUAL_ENV: "/venv",
    ANTHROPIC_API_KEY: "anthropic",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    OPENCODE_API_KEY: "opencode-key",
    OPENCODE_AUTH_JSON: "auth-json",
    OPENAI_API_KEY: "openai",
    GEMINI_API_KEY: "gemini",
    GOOGLE_API_KEY: "google",
    GH_TOKEN: "gh-secret",
    NODE_OPTIONS: "--require evil",
    WACHIMAN_HISTORY: "1",
    WACHIMAN_MODEL: "ambient-model",
    WACHIMAN_EFFORT: "max",
    WACHIMAN_PROVIDER: "claude-code",
    WACHIMAN_VERIFY: "1",
    WACHIMAN_VERIFY_MIN_SEVERITY: "blocker",
    WACHIMAN_EXP_ONE_READER: "1",
    WACHIMAN_LENSES: "unit",
    WACHIMAN_K9_PROVIDERS: "x=y:z",
    WACHIMAN_RANKER: "jev",
    WACHIMAN_TELEMETRY: "1",
  };

  test("keeps only the allowlist and provider keys, drops ambient review switches, and sets declared fields", () => {
    const arm: ArmSpec = {
      name: "a",
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
      verify: true,
      verifierProvider: "claude-code",
      verifierModel: "claude-sonnet-5-5",
    };
    const child = buildArmEnv(baseEnv, arm);
    expect(child).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      TMPDIR: "/tmp",
      USER: "u",
      LANG: "en_US.UTF-8",
      WACHIMAN_HOME: "/home/u/.wachiman",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      CODEX_HOME: "/home/u/.codex",
      XDG_DATA_HOME: "/home/u/.local/share",
      GOPATH: "/go",
      GOMODCACHE: "/go/pkg/mod",
      CARGO_HOME: "/cargo",
      VIRTUAL_ENV: "/venv",
      OPENCODE_API_KEY: "opencode-key",
      OPENCODE_AUTH_JSON: "auth-json",
      ANTHROPIC_API_KEY: "anthropic",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash",
      WACHIMAN_EFFORT: "high",
      WACHIMAN_VERIFY: "1",
      WACHIMAN_VERIFIER_PROVIDER: "claude-code",
      WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5",
    });
    for (const key of [
      "GH_TOKEN",
      "NODE_OPTIONS",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "WACHIMAN_HISTORY",
      "WACHIMAN_VERIFY_MIN_SEVERITY",
      "WACHIMAN_EXP_ONE_READER",
      "WACHIMAN_LENSES",
      "WACHIMAN_K9_PROVIDERS",
      "WACHIMAN_RANKER",
      "WACHIMAN_TELEMETRY",
    ]) {
      expect(child[key]).toBeUndefined();
    }
  });

  test("keeps only the arm provider keys and maps verify false to 0", () => {
    const child = buildArmEnv(baseEnv, { name: "free", provider: "opencode-free", verify: false });
    expect(child.OPENCODE_API_KEY).toBeUndefined();
    expect(child.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child.OPENAI_API_KEY).toBeUndefined();
    expect(child.WACHIMAN_PROVIDER).toBe("opencode-free");
    expect(child.WACHIMAN_VERIFY).toBe("0");
    expect(child.WACHIMAN_MODEL).toBeUndefined();
    expect(child.WACHIMAN_EFFORT).toBeUndefined();
  });
});

describe("arm fingerprints", () => {
  const config = {
    provider: "opencode",
    model: "model-a",
    effort: "high",
    verify: false,
    ledgerUrl: "https://one.example",
    apiKey: "secret",
  } as unknown as EngineConfig;
  const baseInput = {
    resolvedConfig: config,
    actualProviders: { primary: "opencode" },
    instructionsMode: "base",
    instructionsHash: "ih",
    memoryMode: "base",
    memoryHash: "mh",
    settingsMode: "base",
    settingsHash: "sh",
    promptHash: "ph",
    wachimanVersion: "2.0.0",
  };

  test("is a deterministic SHA-256 that changes with config, providers, hashes and version", () => {
    const first = computeArmFingerprint(baseInput);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(computeArmFingerprint({ ...baseInput, resolvedConfig: { ...config } })).toBe(first);
    expect(computeArmFingerprint({ ...baseInput, resolvedConfig: { ...config, model: "model-b" } })).not.toBe(first);
    expect(computeArmFingerprint({ ...baseInput, actualProviders: { primary: "codex" } })).not.toBe(first);
    expect(computeArmFingerprint({ ...baseInput, instructionsHash: "other" })).not.toBe(first);
    expect(computeArmFingerprint({ ...baseInput, wachimanVersion: "2.0.1" })).not.toBe(first);
  });

  test("redacts secrets and URLs so they do not affect the key", () => {
    const other = { ...baseInput, resolvedConfig: { ...config, ledgerUrl: "https://two.example", apiKey: "other" } };
    expect(computeArmFingerprint(other)).toBe(computeArmFingerprint(baseInput));
  });

  test("excludes budgetUsd and distinguishes prompt roles", () => {
    const cheap = { ...baseInput, resolvedConfig: { ...config, budgetUsd: 1 } };
    const rich = { ...baseInput, resolvedConfig: { ...config, budgetUsd: 50 } };
    expect(computeArmFingerprint(cheap)).toBe(computeArmFingerprint(rich));
    expect(computeArmFingerprint({ ...baseInput, promptRuns: "beside" })).not.toBe(
      computeArmFingerprint({ ...baseInput, promptRuns: "instead" }),
    );
  });

  test("declaredArmFingerprint matches computeArmFingerprint over resolveArmConfig", () => {
    const arm: ArmSpec = { name: "a", provider: "opencode", model: "model-a", effort: "high", verify: false };
    const env = buildArmEnv({ PATH: "/bin", HOME: "/home/u" }, arm);
    const { config: resolved, actualProviders } = resolveArmConfig(env, undefined);
    const expected = computeArmFingerprint({
      resolvedConfig: resolved,
      actualProviders,
      instructionsMode: "base",
      instructionsHash: "ih",
      memoryMode: "base",
      memoryHash: "mh",
      settingsMode: "base",
      settingsHash: "sh",
      promptHash: "ph",
      wachimanVersion: "2.0.0",
    });
    expect(
      declaredArmFingerprint({
        arm,
        armEnv: env,
        instructionsMode: "base",
        instructionsHash: "ih",
        memoryMode: "base",
        memoryHash: "mh",
        settingsMode: "base",
        settingsHash: "sh",
        promptHash: "ph",
        wachimanVersion: "2.0.0",
      }),
    ).toBe(expected);
  });

  test("declaredArmFingerprint includes the prompt role", () => {
    const env = buildArmEnv({ PATH: "/bin" }, { name: "a", provider: "opencode", verify: false });
    const input = {
      armEnv: env,
      instructionsMode: "base",
      instructionsHash: "",
      memoryMode: "base",
      memoryHash: "",
      settingsMode: "base",
      settingsHash: "",
      promptHash: "same",
      wachimanVersion: "2.0.0",
    };
    const beside = declaredArmFingerprint({
      ...input,
      arm: { name: "a", provider: "opencode", verify: false, prompt: { file: "p.md", runs: "beside" } },
    });
    const instead = declaredArmFingerprint({
      ...input,
      arm: { name: "a", provider: "opencode", verify: false, prompt: { file: "p.md", runs: "instead" } },
    });
    expect(beside).not.toBe(instead);
  });

  test("file settings fill model and effort only when the arm did not set them", () => {
    const settings = { model: "opencode-go/model-a", effort: "low" as const };
    const without = buildArmEnv({ PATH: "/bin" }, { name: "a", provider: "opencode", verify: false });
    expect(resolveArmConfig(without, settings).config).toMatchObject({ model: "opencode-go/model-a", effort: "low" });
    const withModel = buildArmEnv({ PATH: "/bin" }, { name: "a", provider: "opencode", model: "arm-model", verify: false });
    expect(resolveArmConfig(withModel, settings).config).toMatchObject({ model: "arm-model", effort: "low" });
  });
});
