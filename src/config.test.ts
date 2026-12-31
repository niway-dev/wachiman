import { describe, expect, test } from "bun:test";
import { isAutomatic, isOperator, loadConfig, operatorProblem, parseOperators, UsageError } from "./config";

const load = (env: Record<string, string>) => {
  const warnings: string[] = [];
  return { config: loadConfig(env, (l) => warnings.push(l)), warnings };
};

describe("loadConfig", () => {
  test("has the documented defaults", () => {
    const { config, warnings } = load({});
    expect(config).toEqual({
      budgetUsd: 3,
      autoBudgetUsd: 6,
      approveMaxUsd: 20,
      threadsBudgetUsd: 0.25,
      trigger: undefined,
      batchBudgetUsd: 0.75,
      answerBudgetUsd: 1,
      batchLines: 1000,
      batchChars: 140000,
      dryRun: false,
      fullReview: false,
      model: "claude-sonnet-5-5",
      modelSource: "default",
      provider: "claude-code",
      effort: "high",
      effortSource: "default",
      mode: "patrol",
      modeSource: "default",
      maxTurns: 40,
      callTimeoutS: 900,
      onProviderUnavailable: "warn",
      mention: "/wachiman",
      operator: "",
      askers: "operator",
      askCeilingUsd: 3,
      exclude: [],
      verify: false,
      verifyBudgetUsd: 1,
      verifierModel: "claude-opus-5-5",
      verifierModelSource: "default",
      verifyMinSeverity: "consider",
      confidence: false,
      priorityTrial: false,
      memoryProposals: false,
      ranker: "off",
      rankerSource: "default",
      contextLsp: "auto",
      contextGraph: true,
      contextGraphSource: "default",
      contextGraphBytes: 24576,
      k9Coverage: false,
      readDeps: true,
      dumpPrompts: undefined,
      expStaticSystemPrompt: false,
      limitMode: "fail",
      limitBypass: false,
      ledgerUnavailable: "run",
    });
    expect(warnings).toEqual([]);
  });

  test("the context graph language server is auto or off, and anything else is a configuration error", () => {
    expect(load({}).config.contextLsp).toBe("auto");
    expect(load({ WACHIMAN_CONTEXT_LSP: "" }).config.contextLsp).toBe("auto");
    expect(load({ WACHIMAN_CONTEXT_LSP: "auto" }).config.contextLsp).toBe("auto");
    expect(load({ WACHIMAN_CONTEXT_LSP: "off" }).config.contextLsp).toBe("off");
    expect(load({ WACHIMAN_CONTEXT_LSP: "on" }).config.contextLsp).toBe("on");
    expect(() => load({ WACHIMAN_CONTEXT_LSP: "yes" })).toThrow('WACHIMAN_CONTEXT_LSP must be auto, on or off, got "yes".');
    expect(() => load({ WACHIMAN_CONTEXT_LSP: "Off" })).toThrow(/WACHIMAN_CONTEXT_LSP must be auto, on or off/);
  });

  test("the context graph switch is 1, true, 0 or false, and anything else is a configuration error", () => {
    expect(load({}).config).toMatchObject({ contextGraph: true, contextGraphSource: "default" });
    expect(load({ WACHIMAN_CONTEXT_GRAPH: "" }).config.contextGraph).toBe(true);
    expect(load({ WACHIMAN_CONTEXT_GRAPH: "1" }).config.contextGraph).toBe(true);
    expect(load({ WACHIMAN_CONTEXT_GRAPH: "true" }).config.contextGraph).toBe(true);
    expect(load({ WACHIMAN_CONTEXT_GRAPH: "0" }).config).toMatchObject({ contextGraph: false, contextGraphSource: "env" });
    expect(load({ WACHIMAN_CONTEXT_GRAPH: "false" }).config.contextGraph).toBe(false);
    expect(() => load({ WACHIMAN_CONTEXT_GRAPH: "yes" })).toThrow(
      'WACHIMAN_CONTEXT_GRAPH must be 1, true, 0 or false (unset means on), got "yes".',
    );
  });

  test("the K9 coverage switch is 1, true, 0 or false, off unless set, and anything else is a configuration error", () => {
    expect(load({}).config.k9Coverage).toBe(false);
    expect(load({ WACHIMAN_K9_COVERAGE: "" }).config.k9Coverage).toBe(false);
    expect(load({ WACHIMAN_K9_COVERAGE: "1" }).config.k9Coverage).toBe(true);
    expect(load({ WACHIMAN_K9_COVERAGE: "true" }).config.k9Coverage).toBe(true);
    expect(load({ WACHIMAN_K9_COVERAGE: "0" }).config.k9Coverage).toBe(false);
    expect(load({ WACHIMAN_K9_COVERAGE: "false" }).config.k9Coverage).toBe(false);
    expect(() => load({ WACHIMAN_K9_COVERAGE: "yes" })).toThrow(
      'WACHIMAN_K9_COVERAGE must be 1, true, 0 or false (unset means off), got "yes".',
    );
  });

  test("the dependency read switch is 1, true, 0 or false, on by default, and anything else is a configuration error", () => {
    expect(load({}).config.readDeps).toBe(true);
    expect(load({ WACHIMAN_READ_DEPS: "" }).config.readDeps).toBe(true);
    expect(load({ WACHIMAN_READ_DEPS: "1" }).config.readDeps).toBe(true);
    expect(load({ WACHIMAN_READ_DEPS: "true" }).config.readDeps).toBe(true);
    expect(load({ WACHIMAN_READ_DEPS: "0" }).config.readDeps).toBe(false);
    expect(load({ WACHIMAN_READ_DEPS: "false" }).config.readDeps).toBe(false);
    expect(() => load({ WACHIMAN_READ_DEPS: "yes" })).toThrow(
      'WACHIMAN_READ_DEPS must be 1, true, 0 or false (unset means on), got "yes".',
    );
  });

  test("the context graph byte budget is a positive integer, default 24576", () => {
    expect(load({}).config.contextGraphBytes).toBe(24576);
    expect(load({ WACHIMAN_CONTEXT_GRAPH_BYTES: "4096" }).config.contextGraphBytes).toBe(4096);
    for (const value of ["0", "-1", "1.5", "abc"]) {
      expect(() => load({ WACHIMAN_CONTEXT_GRAPH_BYTES: value })).toThrow(/WACHIMAN_CONTEXT_GRAPH_BYTES must be a positive integer/);
    }
  });

  test("the prompt dump directory is unset unless WACHIMAN_DUMP_PROMPTS names one", () => {
    expect(load({}).config.dumpPrompts).toBeUndefined();
    expect(load({ WACHIMAN_DUMP_PROMPTS: "" }).config.dumpPrompts).toBeUndefined();
    expect(load({ WACHIMAN_DUMP_PROMPTS: "/tmp/prompts" }).config.dumpPrompts).toBe("/tmp/prompts");
  });

  test("the experimental static system prompt is off unless the operator opts in", () => {
    expect(load({}).config.expStaticSystemPrompt).toBe(false);
    expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "" }).config.expStaticSystemPrompt).toBe(false);
    expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "0" }).config.expStaticSystemPrompt).toBe(false);
    expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "false" }).config.expStaticSystemPrompt).toBe(false);
    expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "1" }).config.expStaticSystemPrompt).toBe(true);
    expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: "true" }).config.expStaticSystemPrompt).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) {
      expect(load({ WACHIMAN_EXP_STATIC_SYSTEM_PROMPT: bad }).config.expStaticSystemPrompt).toBe(false);
    }
  });

  test("the experimental lean prompt is off unless the operator sets WACHIMAN_EXP_PROMPT=v2", () => {
    expect(load({}).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "" }).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "  " }).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "v2" }).config.expPrompt).toBe("v2");
    expect(load({ WACHIMAN_EXP_PROMPT: " v2 " }).config.expPrompt).toBe("v2");
    for (const bad of ["v1", "V2", "2", "1", "true", "on", "off", "v2,v3"]) {
      expect(() => load({ WACHIMAN_EXP_PROMPT: bad })).toThrow(UsageError);
      expect(() => load({ WACHIMAN_EXP_PROMPT: bad })).toThrow(/WACHIMAN_EXP_PROMPT must be v2/);
    }
  });

  test("the priority trial is on only with the exact value 1", () => {
    expect(load({}).config.priorityTrial).toBe(false);
    expect(load({ WACHIMAN_PRIORITY_TRIAL: "1" }).config.priorityTrial).toBe(true);
    for (const value of ["0", "true", "yes", ""]) expect(load({ WACHIMAN_PRIORITY_TRIAL: value }).config.priorityTrial).toBe(false);
  });

  test("the ledger settings: unset means no ledger, mode defaults to fail, bypass to false, unavailable to run", () => {
    const { config: c } = load({});
    expect(c.ledgerUrl).toBeUndefined();
    expect(c.dailyBudgetUsd).toBeUndefined();
    expect(c.weeklyBudgetUsd).toBeUndefined();
    expect(c.limitMode).toBe("fail");
    expect(c.limitBypass).toBe(false);
    expect(c.ledgerUnavailable).toBe("run");
    expect(load({ WACHIMAN_LEDGER_URL: "  " }).config.ledgerUrl).toBeUndefined();
    // The workflow passes an empty string for a budget of 0 (unset).
    expect(load({ WACHIMAN_DAILY_BUDGET_USD: "", WACHIMAN_WEEKLY_BUDGET_USD: "" }).config.dailyBudgetUsd).toBeUndefined();
  });

  test("a provider other than claude-code is refused when a ledger url is set and an OIDC request token is present", () => {
    const message =
      "WACHIMAN_PROVIDER codex cannot run in a job that holds an OIDC request token: its sandbox can read it from the engine's environment. Use claude-code, or call review.yml instead of wachiman-platform.yml.";
    const token = { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer" };
    const ledger = { WACHIMAN_LEDGER_URL: "https://ledger.example" };
    expect(() => load({ ...token, ...ledger, WACHIMAN_PROVIDER: "codex" })).toThrow(message);
    expect(() => load({ ...token, ...ledger, WACHIMAN_PROVIDER: "codex" })).toThrow(UsageError);
    // Without a ledger url nothing uses the token: a job that merely holds `id-token: write` behaves as before.
    expect(load({ ...token, WACHIMAN_PROVIDER: "codex" }).config.provider).toBe("codex");
    expect(load({ ...token, WACHIMAN_LEDGER_URL: "", WACHIMAN_PROVIDER: "codex" }).config.provider).toBe("codex");
    expect(() => load({ ...token, ...ledger, WACHIMAN_PROVIDER: "codex", WACHIMAN_LIMIT_BYPASS: "true" })).toThrow(message);
    expect(load({ ...token, ...ledger, WACHIMAN_PROVIDER: "claude-code" }).config.ledgerUrl).toBe("https://ledger.example");
    // No token in the environment: Codex is fine, with or without a ledger url (the CLI case).
    expect(load({ WACHIMAN_PROVIDER: "codex" }).config.provider).toBe("codex");
    expect(load({ ...ledger, WACHIMAN_PROVIDER: "codex" }).config.provider).toBe("codex");
  });

  test("ledger url loses a trailing slash; the ledger settings are read; a bad mode is a usage error", () => {
    const { config: c } = load({
      WACHIMAN_LEDGER_URL: "https://ledger.example/",
      WACHIMAN_LIMIT_MODE: "notice",
      WACHIMAN_LIMIT_BYPASS: "true",
      WACHIMAN_LEDGER_UNAVAILABLE: "stop",
      WACHIMAN_DAILY_BUDGET_USD: "2.5",
      WACHIMAN_WEEKLY_BUDGET_USD: "10",
    });
    expect(c.ledgerUrl).toBe("https://ledger.example");
    expect(c.limitMode).toBe("notice");
    expect(c.limitBypass).toBe(true);
    expect(c.ledgerUnavailable).toBe("stop");
    expect(c.dailyBudgetUsd).toBe(2.5);
    expect(c.weeklyBudgetUsd).toBe(10);
    expect(() => load({ WACHIMAN_LIMIT_MODE: "warn" })).toThrow(/LIMIT_MODE must be fail or notice/);
    expect(() => load({ WACHIMAN_LEDGER_UNAVAILABLE: "ignore" })).toThrow(/LEDGER_UNAVAILABLE must be run or stop/);
    expect(() => load({ WACHIMAN_DAILY_BUDGET_USD: "0" })).toThrow(UsageError);
  });

  test("the ledger url must be https: the job's OIDC token travels to it; localhost is allowed for tests", () => {
    for (const url of [
      "http://ledger.example",
      "ledger.example",
      "ftp://ledger.example",
      "https://",
      "HTTP://ledger.example",
      "http://localhost.evil.example",
      "http://127.0.0.1.evil.example",
    ]) {
      expect(() => load({ WACHIMAN_LEDGER_URL: url })).toThrow(UsageError);
      expect(() => load({ WACHIMAN_LEDGER_URL: url })).toThrow(/WACHIMAN_LEDGER_URL must start with https:\/\//);
    }
    for (const url of [
      "https://ledger.example",
      "HTTPS://ledger.example/base",
      "http://localhost",
      "http://localhost:8787",
      "http://localhost:8787/",
      "http://127.0.0.1:8787/v1",
      "http://127.0.0.1",
    ]) {
      expect(load({ WACHIMAN_LEDGER_URL: url }).config.ledgerUrl).toBe(url.replace(/\/+$/, ""));
    }
    expect(load({ WACHIMAN_LEDGER_URL: "" }).config.ledgerUrl).toBeUndefined();
  });

  test("askers is operator or write, and anything else is a configuration error", () => {
    expect(load({ WACHIMAN_ASKERS: "write" }).config.askers).toBe("write");
    expect(load({ WACHIMAN_ASKERS: "operator" }).config.askers).toBe("operator");
    expect(() => load({ WACHIMAN_ASKERS: "everyone" })).toThrow('WACHIMAN_ASKERS must be operator or write, got "everyone".');
    expect(() => load({ WACHIMAN_ASKERS: "Write" })).toThrow(/WACHIMAN_ASKERS must be/);
  });

  test("the question ceiling is a positive number, $3 by default", () => {
    expect(load({ WACHIMAN_ASK_CEILING_USD: "5" }).config.askCeilingUsd).toBe(5);
    expect(() => load({ WACHIMAN_ASK_CEILING_USD: "0" })).toThrow("WACHIMAN_ASK_CEILING_USD must be a positive number");
  });

  test("PR Confidence is opt-in: only 1 or true turns it on, anything else but 0, false or unset is an error", () => {
    expect(load({}).config.confidence).toBe(false);
    expect(load({ WACHIMAN_CONFIDENCE: "1" }).config.confidence).toBe(true);
    expect(load({ WACHIMAN_CONFIDENCE: "true" }).config.confidence).toBe(true);
    expect(load({ WACHIMAN_CONFIDENCE: "0" }).config.confidence).toBe(false);
    expect(load({ WACHIMAN_CONFIDENCE: "false" }).config.confidence).toBe(false);
    expect(load({ WACHIMAN_CONFIDENCE: "" }).config.confidence).toBe(false);
    expect(() => load({ WACHIMAN_CONFIDENCE: "yes" })).toThrow(/WACHIMAN_CONFIDENCE must be/);
  });

  test("the verifier is opt-in and needs a model outside Claude Code", () => {
    expect(load({ WACHIMAN_VERIFY: "1" }).config).toMatchObject({ verify: true, verifierModel: "claude-opus-5-5", verifyBudgetUsd: 1 });
    expect(
      load({ WACHIMAN_VERIFY: "true", WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5", WACHIMAN_VERIFY_BUDGET_USD: "0.5" }).config,
    ).toMatchObject({ verify: true, verifierModel: "claude-sonnet-5-5", verifyBudgetUsd: 0.5 });
    expect(load({ WACHIMAN_VERIFY: "0" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_VERIFY: "false" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_VERIFY: "" }).config.verify).toBe(false);
    expect(load({}).config.verify).toBe(false);
    expect(load({ WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5" }).config.verify).toBe(false);
    // Selecting a verifier model alone must not enable an extra paid call.
    expect(load({ WACHIMAN_PROVIDER: "codex" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5" }).config.verify).toBe(false);
    expect(() => load({ WACHIMAN_VERIFY: "yes" })).toThrow(/WACHIMAN_VERIFY must be/);
    expect(() => load({ WACHIMAN_VERIFY: "1", WACHIMAN_PROVIDER: "codex" })).toThrow(/WACHIMAN_VERIFIER_MODEL/);
  });

  test("the verifier model records where it came from", () => {
    expect(load({}).config.verifierModelSource).toBe("default");
    expect(load({ WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5" }).config).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "env",
    });
    // An empty value is not set: a workflow input left empty must let the repository file decide.
    expect(load({ WACHIMAN_VERIFIER_MODEL: "" }).config).toMatchObject({
      verifierModel: "claude-opus-5-5",
      verifierModelSource: "default",
    });
  });

  test("the lowest severity the verifier is asked about defaults to consider and rejects anything else", () => {
    expect(load({}).config.verifyMinSeverity).toBe("consider");
    expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: "" }).config.verifyMinSeverity).toBe("consider");
    for (const level of ["consider", "fix", "blocker"] as const) {
      expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: level }).config.verifyMinSeverity).toBe(level);
    }
    // `info` is never verified, so it is not a level; case matters like every other enum here.
    expect(() => load({ WACHIMAN_VERIFY_MIN_SEVERITY: "info" })).toThrow(/WACHIMAN_VERIFY_MIN_SEVERITY must be consider, fix, blocker/);
    expect(() => load({ WACHIMAN_VERIFY_MIN_SEVERITY: "Fix" })).toThrow(UsageError);
  });

  test("a full review is a dry-run option only", () => {
    expect(load({ WACHIMAN_FULL_REVIEW: "1", WACHIMAN_DRY_RUN: "1" }).config.fullReview).toBe(true);
    expect(load({ WACHIMAN_DRY_RUN: "1" }).config.fullReview).toBe(false);
    expect(() => load({ WACHIMAN_FULL_REVIEW: "1" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_FULL_REVIEW: "1" })).toThrow(/WACHIMAN_FULL_REVIEW.*WACHIMAN_DRY_RUN/);
  });

  test("reads the per-pull-request ceiling and the thread run's budget", () => {
    const { config } = load({ WACHIMAN_AUTO_BUDGET_USD: "0.5", WACHIMAN_THREADS_BUDGET_USD: "0.1" });
    expect(config).toMatchObject({ autoBudgetUsd: 0.5, threadsBudgetUsd: 0.1 });
  });

  test("rejects a ceiling or a thread budget that is not a positive number", () => {
    for (const bad of ["0", "-1", "two", "NaN", "Infinity"]) {
      expect(() => load({ WACHIMAN_AUTO_BUDGET_USD: bad })).toThrow(UsageError);
      expect(() => load({ WACHIMAN_THREADS_BUDGET_USD: bad })).toThrow(UsageError);
    }
    expect(() => load({ WACHIMAN_AUTO_BUDGET_USD: "abc" })).toThrow("WACHIMAN_AUTO_BUDGET_USD");
  });

  test("AC9: the size gate has no default: unset is empty and logs nothing", () => {
    const { config, warnings } = load({});
    expect(config.sizeGateUsd).toBeUndefined();
    expect(warnings).toEqual([]);
    expect(load({ WACHIMAN_SIZE_GATE_USD: "" }).config.sizeGateUsd).toBeUndefined();
  });

  test("AC9: a size gate that is set still validates, logs one deprecation line, and is kept without effect", () => {
    const { config, warnings } = load({ WACHIMAN_SIZE_GATE_USD: "12.5" });
    expect(config.sizeGateUsd).toBe(12.5);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("WACHIMAN_SIZE_GATE_USD");
    expect(warnings[0]).toContain("deprecated");
    for (const bad of ["0", "-1", "two", "NaN", "Infinity"]) {
      expect(() => load({ WACHIMAN_SIZE_GATE_USD: bad })).toThrow(UsageError);
    }
    expect(() => load({ WACHIMAN_SIZE_GATE_USD: "abc" })).toThrow("WACHIMAN_SIZE_GATE_USD");
  });

  test("AC9: a size gate under the legacy CLAUDE_REVIEW_ name is reported once for the prefix and once as deprecated", () => {
    const { config, warnings } = load({ CLAUDE_REVIEW_SIZE_GATE_USD: "9" });
    expect(config.sizeGateUsd).toBe(9);
    expect(warnings.filter((w) => w.includes("CLAUDE_REVIEW_SIZE_GATE_USD is deprecated"))).toHaveLength(1);
    expect(warnings).toHaveLength(2);
  });

  test("approve_max_usd defaults to $20 and must be a positive number", () => {
    expect(load({}).config.approveMaxUsd).toBe(20);
    expect(load({ WACHIMAN_APPROVE_MAX_USD: "35" }).config.approveMaxUsd).toBe(35);
    for (const bad of ["0", "-1", "two", "NaN", "Infinity"]) {
      expect(() => load({ WACHIMAN_APPROVE_MAX_USD: bad })).toThrow(UsageError);
    }
  });

  test("a run is automatic unless the trigger is absent or the operator's comment", () => {
    expect(load({}).config.trigger).toBeUndefined();
    expect(load({ WACHIMAN_TRIGGER: "synchronize" }).config.trigger).toBe("synchronize");
    expect(isAutomatic(undefined)).toBe(false);
    expect(isAutomatic("comment")).toBe(false);
    for (const t of ["opened", "ready_for_review", "synchronize", "reopened", "thread"]) expect(isAutomatic(t)).toBe(true);
  });

  test("rejects a trigger that is not an event action", () => {
    expect(() => load({ WACHIMAN_TRIGGER: "Sync Now!" })).toThrow(UsageError);
  });

  test("reads WACHIMAN_ON_PROVIDER_UNAVAILABLE: warn or fail, anything else is a usage error", () => {
    expect(load({ WACHIMAN_ON_PROVIDER_UNAVAILABLE: "fail" }).config.onProviderUnavailable).toBe("fail");
    expect(load({ WACHIMAN_ON_PROVIDER_UNAVAILABLE: "warn" }).config.onProviderUnavailable).toBe("warn");
    expect(load({ WACHIMAN_ON_PROVIDER_UNAVAILABLE: "" }).config.onProviderUnavailable).toBe("warn");
    expect(() => load({ WACHIMAN_ON_PROVIDER_UNAVAILABLE: "ignore" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_ON_PROVIDER_UNAVAILABLE: "ignore" })).toThrow("WACHIMAN_ON_PROVIDER_UNAVAILABLE");
  });

  test("reads WACHIMAN_MAX_TURNS and WACHIMAN_CALL_TIMEOUT_S", () => {
    const { config } = load({ WACHIMAN_MAX_TURNS: "25", WACHIMAN_CALL_TIMEOUT_S: "600" });
    expect(config).toMatchObject({ maxTurns: 25, callTimeoutS: 600 });
  });

  test("rejects a turn cap or a call timeout that is not a positive integer", () => {
    for (const bad of ["0", "-3", "2.5", "forty", "NaN"]) {
      expect(() => load({ WACHIMAN_MAX_TURNS: bad })).toThrow(UsageError);
      expect(() => load({ WACHIMAN_CALL_TIMEOUT_S: bad })).toThrow(UsageError);
    }
    expect(() => load({ WACHIMAN_MAX_TURNS: "0" })).toThrow("WACHIMAN_MAX_TURNS must be a positive integer");
    expect(() => load({ WACHIMAN_CALL_TIMEOUT_S: "x" })).toThrow("WACHIMAN_CALL_TIMEOUT_S");
  });

  test("an empty value counts as unset", () => {
    expect(load({ WACHIMAN_MAX_TURNS: "", WACHIMAN_CALL_TIMEOUT_S: "" }).config).toMatchObject({
      maxTurns: 40,
      callTimeoutS: 900,
    });
  });

  test("reads WACHIMAN_EFFORT and accepts every documented level", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(load({ WACHIMAN_EFFORT: effort }).config.effort).toBe(effort);
    }
  });

  test("the mode is patrol from the default, and detective from WACHIMAN_MODE", () => {
    expect(load({}).config).toMatchObject({ mode: "patrol", modeSource: "default" });
    expect(load({ WACHIMAN_MODE: "detective" }).config).toMatchObject({ mode: "detective", modeSource: "env" });
    expect(load({ WACHIMAN_MODE: " Patrol " }).config).toMatchObject({ mode: "patrol", modeSource: "env" });
    expect(load({ WACHIMAN_MODE: "" }).config).toMatchObject({ mode: "patrol", modeSource: "default" });
  });

  test("an unknown WACHIMAN_MODE warns and falls back to patrol, and still counts as set", () => {
    const { config, warnings } = load({ WACHIMAN_MODE: "detectiv" });
    expect(config).toMatchObject({ mode: "patrol", modeSource: "env" });
    expect(warnings).toEqual(['WACHIMAN_MODE must be one of patrol, patrol-v2, detective, got "detectiv"; reviewing as patrol.']);
  });

  test("rejects an unknown effort instead of falling back", () => {
    expect(() => load({ WACHIMAN_EFFORT: "ultra" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_EFFORT: "ultra" })).toThrow("low, medium, high, xhigh, max");
    expect(() => load({ WACHIMAN_REASONING_EFFORT: "turbo" })).toThrow("WACHIMAN_REASONING_EFFORT");
  });

  test("keeps WACHIMAN_REASONING_EFFORT as a deprecated alias that loses to WACHIMAN_EFFORT", () => {
    const alias = load({ WACHIMAN_REASONING_EFFORT: "low" });
    expect(alias.config.effort).toBe("low");
    expect(alias.warnings.some((w) => w.includes("deprecated"))).toBe(true);
    const both = load({ WACHIMAN_REASONING_EFFORT: "low", WACHIMAN_EFFORT: "max" });
    expect(both.config.effort).toBe("max");
    expect(both.warnings.some((w) => w.includes("WACHIMAN_REASONING_EFFORT is deprecated"))).toBe(true);
  });

  test("reads the WACHIMAN_ names", () => {
    const { config, warnings } = load({
      WACHIMAN_BUDGET_USD: "5",
      WACHIMAN_DRY_RUN: "1",
      WACHIMAN_MENTION: "@reviewer",
      WACHIMAN_OPERATOR: "someone",
      WACHIMAN_EXCLUDE: "a/**,b/**",
    });
    expect(config).toMatchObject({
      budgetUsd: 5,
      dryRun: true,
      mention: "@reviewer",
      operator: "someone",
      exclude: ["a/**", "b/**"],
    });
    expect(warnings).toEqual([]);
  });

  test("falls back to the old CLAUDE_REVIEW_ name with one notice, and the new name wins", () => {
    const { config, warnings } = load({
      CLAUDE_REVIEW_BATCH_LINES: "500",
      CLAUDE_REVIEW_MODEL: "old-model",
      WACHIMAN_MODEL: "new-model",
    });
    expect(config.batchLines).toBe(500);
    expect(config.model).toBe("new-model");
    expect(warnings).toEqual(["CLAUDE_REVIEW_BATCH_LINES is deprecated; use WACHIMAN_BATCH_LINES."]);
  });

  test("rejects a number that is not positive", () => {
    expect(() => load({ WACHIMAN_BUDGET_USD: "abc" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_BATCH_LINES: "1.5" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_BATCH_BUDGET_USD: "0" })).toThrow(UsageError);
  });
});

describe("parseOperators and isOperator", () => {
  test("parseOperators splits, trims, deduplicates without case and keeps the first spelling", () => {
    expect(parseOperators(undefined)).toEqual([]);
    expect(parseOperators("")).toEqual([]);
    expect(parseOperators("alice")).toEqual(["alice"]);
    expect(parseOperators("alice,bob")).toEqual(["alice", "bob"]);
    expect(parseOperators(" alice , Bob , ALICE ")).toEqual(["alice", "Bob"]);
    expect(parseOperators("alice_emu,Bob-2")).toEqual(["alice_emu", "Bob-2"]);
    expect(parseOperators("alice,")).toEqual([]);
    expect(parseOperators(",alice")).toEqual([]);
    expect(parseOperators("alice,,bob")).toEqual([]);
    expect(parseOperators("alice, bob!")).toEqual([]);
    // Placeholder filtering lives in operatorProblem, not parseOperators, so real logins like `edith` work in local seed.
    expect(parseOperators("edith")).toEqual(["edith"]);
    expect(isOperator("edith", "edith")).toBe(true);
  });

  test("isOperator is an exact case-insensitive membership check, never a substring", () => {
    expect(isOperator("alice", "alice,bob")).toBe(true);
    expect(isOperator("bob", "alice,bob")).toBe(true);
    expect(isOperator("BOB", "alice,Bob")).toBe(true);
    expect(isOperator("bobby", "alice,bob")).toBe(false);
    expect(isOperator("bob", "bobby")).toBe(false);
    expect(isOperator("alice_acme", "bob,Alice_Acme")).toBe(true);
    expect(isOperator("", "alice,bob")).toBe(false);
    expect(isOperator(undefined, "alice,bob")).toBe(false);
    expect(isOperator("bob", undefined)).toBe(false);
  });
});

describe("operatorProblem", () => {
  test("flags empty and placeholder logins, accepts a real one", () => {
    expect(operatorProblem(undefined)).toContain("empty");
    expect(operatorProblem("")).toContain("empty");
    expect(operatorProblem("   ")).toContain("empty");
    expect(operatorProblem("EDIT-THIS-github-login")).toContain("placeholder");
    expect(operatorProblem("your-github-login")).toContain("placeholder");
    expect(operatorProblem("editor-bot")).toContain("placeholder"); // anything starting with "edit"
    expect(operatorProblem("csdev19")).toBeUndefined();
  });

  test("accepts comma-separated logins, including Enterprise Managed User logins", () => {
    expect(operatorProblem("alice,bob")).toBeUndefined();
    expect(operatorProblem("alice_acme,Bob-2")).toBeUndefined();
  });

  test.each([
    ["a,", "empty entry"],
    [",a", "empty entry"],
    ["a,,b", "empty entry"],
    ["a, b", "spaces"],
    ["alice bob", "spaces"],
    [" alice", "spaces"],
    ["alice\nbob", "spaces"],
    ["alice,your-github-login", "placeholder"],
    ["alice,EDIT-THIS", "placeholder"],
    ["alice,b.o", "not a GitHub login"],
  ])("rejects %j (%s)", (operator, expected) => {
    expect(operatorProblem(operator)).toContain(expected);
  });
});
