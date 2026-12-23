import { describe, expect, test } from "bun:test";
import { loadConfig, UsageError } from "../config";
import { applyRepoSettings, parseRepoSettings } from "../repo-settings";
import { resolveLocalRoles, type StoredRoleConfig } from "./roles";

const env = (environment: Record<string, string> = {}) =>
  loadConfig({ WACHIMAN_PROVIDER: "opencode", ...environment }, () => {}, { local: true });

const stored = (config: StoredRoleConfig): StoredRoleConfig => config;

describe("resolveLocalRoles whole-role precedence", () => {
  test("with no stored or env role, each role stays on the primary defaults", () => {
    const before = env();
    const { config, fallback } = resolveLocalRoles({ envConfig: before });
    expect(config).toEqual(before);
    expect(fallback).toBeUndefined();
  });

  test("stored verifier becomes the verifier role with source home and explicit effort", () => {
    const before = env();
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex"],
        roles: { verifier: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
      }),
    });
    expect(config).toMatchObject({
      verifierProvider: "codex",
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "home",
      verifierEffort: "low",
      verifierEffortExplicit: true,
      verify: true,
    });
  });

  test("stored verifier without effort keeps the primary verifier effort", () => {
    const before = env();
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex"],
        roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } },
      }),
    });
    expect(config.verifierProvider).toBe("codex");
    expect(config.verifierModel).toBe("gpt-6.1-sol");
    expect(config.verifierModelSource).toBe("home");
    expect(config.verifierEffort).toBe("medium");
    expect(config.verifierEffortExplicit).toBeUndefined();
  });

  test("codex-primary verification defaults on, and WACHIMAN_VERIFY=0 keeps it off with a stored verifier", () => {
    const before = loadConfig({ WACHIMAN_PROVIDER: "codex" }, () => {}, { local: true });
    expect(before.verify).toBe(true);
    expect(before.verifierModel).toBe("gpt-6.1-sol");
    const on = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["opencode"],
        roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
      }),
    });
    expect(on.config.verify).toBe(true);
    const off = loadConfig({ WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "0" }, () => {}, { local: true });
    const kept = resolveLocalRoles({
      envConfig: off,
      storedConfig: stored({
        providers: ["opencode"],
        roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
      }),
    });
    expect(kept.config.verify).toBe(false);
  });

  test("explicit env verifier fields win over the stored verifier role as a whole", () => {
    const before = env({
      WACHIMAN_VERIFIER_PROVIDER: "antigravity",
      WACHIMAN_VERIFIER_MODEL: "gemini-4-neon",
      WACHIMAN_VERIFIER_EFFORT: "high",
    });
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex", "antigravity"],
        roles: { verifier: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
      }),
    });
    expect(config.verifierProvider).toBe("antigravity");
    expect(config.verifierModel).toBe("gemini-4-neon");
    expect(config.verifierModelSource).not.toBe("home");
    expect(config.verifierEffort).toBe("high");
  });

  test("an env verifier model or effort alone still wins over the stored verifier role", () => {
    const modelOnly = env({ WACHIMAN_VERIFIER_MODEL: "opencode-go/glm-5.3" });
    const byModel = resolveLocalRoles({
      envConfig: modelOnly,
      storedConfig: stored({ providers: ["codex"], roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } } }),
    });
    expect(byModel.config.verifierProvider).toBeUndefined();
    expect(byModel.config.verifierModel).toBe("opencode-go/glm-5.3");
    expect(byModel.config.verifierModelSource).toBe("env");

    const effortOnly = env({ WACHIMAN_VERIFIER_EFFORT: "low" });
    const byEffort = resolveLocalRoles({
      envConfig: effortOnly,
      storedConfig: stored({ providers: ["codex"], roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } } }),
    });
    expect(byEffort.config.verifierProvider).toBeUndefined();
    expect(byEffort.config.verifierModel).toBe("opencode-go/deepseek-v4.1-flash-fast");
    expect(byEffort.config.verifierEffort).toBe("low");
  });

  test("stored specialist defaults its effort to the primary effort and marks only stored effort explicit", () => {
    const before = env();
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex"],
        roles: { squadSpecialist: { provider: "codex", model: "gpt-6.1-sol" } },
      }),
    });
    expect(config.squadSpecialist).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: before.effort });
    expect(config.squadSpecialistModelExplicit).toBe(true);
    expect(config.squadSpecialistEffortExplicit).toBeUndefined();

    const withEffort = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex"],
        roles: { squadSpecialist: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
      }),
    });
    expect(withEffort.config.squadSpecialist).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "low" });
    expect(withEffort.config.squadSpecialistEffortExplicit).toBe(true);
  });

  test("env specialist fields win over the stored specialist role as a whole", () => {
    const before = env({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity" });
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex", "antigravity"],
        roles: { squadSpecialist: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
      }),
    });
    expect(config.squadSpecialist).toEqual({ provider: "antigravity", model: "gemini-4-neon", effort: before.effort });
    expect(config.squadSpecialistEffortExplicit).toBeUndefined();
  });

  test("stored K9 units apply unless WACHIMAN_K9_PROVIDERS names them", () => {
    const before = env();
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({
        providers: ["codex"],
        roles: { k9: { outside: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } } },
      }),
    });
    expect(config.k9Providers).toEqual({ outside: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } });

    const fromEnv = env({ WACHIMAN_K9_PROVIDERS: "outside=opencode:opencode-go/deepseek-v4.1-flash" });
    const envWins = resolveLocalRoles({
      envConfig: fromEnv,
      storedConfig: stored({
        providers: ["codex", "opencode"],
        roles: { k9: { outside: { provider: "codex", model: "gpt-6.1-sol" } } },
      }),
    });
    expect(envWins.config.k9Providers).toEqual({ outside: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } });
  });

  test("stored fallback is returned as configured, absent otherwise", () => {
    const withFallback = resolveLocalRoles({
      envConfig: env(),
      storedConfig: stored({ providers: ["codex"], fallback: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } }),
    });
    expect(withFallback.fallback).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "low" });
    const empty = resolveLocalRoles({ envConfig: env(), storedConfig: stored({ providers: ["codex"] }) });
    expect(empty.fallback).toBeUndefined();
  });
});

describe("resolveLocalRoles provider membership", () => {
  test("a provider equal to primary is allowed without being listed in providers", () => {
    const before = env();
    const { config } = resolveLocalRoles({
      envConfig: before,
      storedConfig: stored({ roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } } }),
    });
    expect(config.verifierProvider).toBe("opencode");
  });

  test.each([
    ["roles.verifier.provider", { roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } } }],
    ["roles.squadSpecialist.provider", { roles: { squadSpecialist: { provider: "codex", model: "gpt-6.1-sol" } } }],
    ["roles.k9.outside.provider", { roles: { k9: { outside: { provider: "codex", model: "gpt-6.1-sol" } } } }],
    ["fallback.provider", { fallback: { provider: "codex", model: "gpt-6.1-sol" } }],
  ] as [string, StoredRoleConfig][])("an unregistered %s throws a UsageError naming the field", (field, storedConfig) => {
    const fail = () => resolveLocalRoles({ envConfig: env(), storedConfig });
    expect(fail).toThrow(UsageError);
    expect(fail).toThrow(field);
    expect(fail).toThrow("codex");
  });

  test("membership is checked even when an env role overrides the stored role", () => {
    expect(() =>
      resolveLocalRoles({
        envConfig: env({ WACHIMAN_VERIFIER_PROVIDER: "antigravity" }),
        storedConfig: stored({ roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } } }),
      }),
    ).toThrow("roles.verifier.provider");
  });
});

describe("resolveLocalRoles with .wachiman.yml", () => {
  test("a config-sourced same-provider specialist keeps its explicit model when settings are applied", () => {
    const { config } = resolveLocalRoles({
      envConfig: env(),
      storedConfig: stored({
        roles: { squadSpecialist: { provider: "opencode", model: "opencode-go/glm-5.3" } },
      }),
    });
    expect(config.squadSpecialistModelExplicit).toBe(true);
    const applied = applyRepoSettings(config, parseRepoSettings("model: opencode-go/deepseek-v4.1-flash\neffort: low\n"), {
      where: "HEAD",
      warn: () => {},
      local: true,
    });
    expect(applied.squadSpecialist?.model).toBe("opencode-go/glm-5.3");
  });

  test("a config-sourced verifier model (source home) is never overwritten by verifier_model", () => {
    const { config } = resolveLocalRoles({
      envConfig: env(),
      storedConfig: stored({
        providers: ["claude-code"],
        roles: { verifier: { provider: "claude-code", model: "claude-opus-5-5" } },
      }),
    });
    expect(config.verifierModelSource).toBe("home");
    const warnings: string[] = [];
    const applied = applyRepoSettings(config, parseRepoSettings("verifier_model: claude-haiku-5-5\n"), {
      where: "HEAD",
      warn: (line) => warnings.push(line),
      local: true,
    });
    expect(applied.verifierModel).toBe("claude-opus-5-5");
    expect(applied.verifierModelSource).toBe("home");
    expect(warnings).toEqual([]);
  });
});
