import { describe, expect, test } from "bun:test";
import { applyRepoSettings, parseRepoSettings } from "./repo-settings";
import {
  callTimeoutForProvider,
  isAutomatic,
  isOperator,
  loadConfig,
  operatorProblem,
  parseK9Providers,
  parseOperators,
  removedSettingNotices,
  UsageError,
} from "./config";
import { explicitConfig } from "./test-config";

const load = (env: Record<string, string>) => {
  const warnings: string[] = [];
  return { config: loadConfig(env, (l) => warnings.push(l)), warnings };
};

describe("loadConfig", () => {
  test("has the documented defaults", () => {
    const { config, warnings } = load({});
    expect(config).toEqual({
      budgetUsd: 10,
      autoBudgetUsd: 20,
      maxDailyRuns: 20,
      approveMaxUsd: 20,
      threadsBudgetUsd: 0.25,
      trigger: undefined,
      batchBudgetUsd: 1.5,
      answerBudgetUsd: 1,
      batchLines: 1000,
      batchChars: 140000,
      dryRun: false,
      fullReview: false,
      model: "claude-opus-5-6",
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
      verify: true,
      verifyBudgetUsd: 1,
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
      verifyMinSeverity: "consider",
      verifyRiskGate: true,
      verifierEffort: "medium",
      confidence: false,
      priorityTrial: false,
      memoryProposals: true,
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
      expContractHints: false,
      expVerifyEvidence: false,
      expQuestions: false,
      expContractTrace: false,
      expOneReader: false,
      expFinder: false,
      expCodeFirst: false,
      expEnclosingCode: false,
      expSecondLook: false,
      expSecondLookDeps: false,
      expCalleeBodies: false,
      expSquadWithLenses: false,
      expObligations: false,
      adaptiveSquad: true,
      leadMaxTasks: 3,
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

  test("WACHIMAN_VERIFY_RISK_GATE defaults on regardless of WACHIMAN_VERIFY_MIN_SEVERITY and honors explicit values", () => {
    expect(load({}).config.verifyRiskGate).toBe(true);
    expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: "consider" }).config.verifyRiskGate).toBe(true);
    expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: "fix" }).config.verifyRiskGate).toBe(true);
    expect(load({ WACHIMAN_VERIFY_RISK_GATE: "0" }).config.verifyRiskGate).toBe(false);
    expect(load({ WACHIMAN_VERIFY_RISK_GATE: "false" }).config.verifyRiskGate).toBe(false);
    expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: "consider", WACHIMAN_VERIFY_RISK_GATE: "0" }).config.verifyRiskGate).toBe(false);
    expect(load({ WACHIMAN_VERIFY_MIN_SEVERITY: "consider", WACHIMAN_VERIFY_RISK_GATE: "1" }).config.verifyRiskGate).toBe(true);
    expect(() => load({ WACHIMAN_VERIFY_RISK_GATE: "yes" })).toThrow(/WACHIMAN_VERIFY_RISK_GATE must be 1, true, 0 or false/);
  });

  test("WACHIMAN_VERIFIER_EFFORT defaults to medium and validates against efforts", () => {
    expect(load({}).config.verifierEffort).toBe("medium");
    expect(load({ WACHIMAN_VERIFIER_EFFORT: "high" }).config.verifierEffort).toBe("high");
    expect(load({ WACHIMAN_VERIFIER_EFFORT: "low" }).config.verifierEffort).toBe("low");
    expect(() => load({ WACHIMAN_VERIFIER_EFFORT: "turbo" })).toThrow(/WACHIMAN_VERIFIER_EFFORT must be one of/);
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

  test("a .wachiman.yml cannot turn contract hints on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_contract_hints: true\nexpContractHints: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expContractHints).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_CONTRACT_HINTS: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expContractHints).toBe(true);
  });

  test("contract hints are off unless the operator opts in", () => {
    expect(load({}).config.expContractHints).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_CONTRACT_HINTS: off }).config.expContractHints).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_CONTRACT_HINTS: on }).config.expContractHints).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_CONTRACT_HINTS: bad }).config.expContractHints).toBe(false);
  });

  test("a .wachiman.yml cannot turn second look on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_second_look: true\nexpSecondLook: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expSecondLook).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_SECOND_LOOK: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expSecondLook).toBe(true);
  });

  test("second look is off unless the operator opts in", () => {
    expect(load({}).config.expSecondLook).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_SECOND_LOOK: off }).config.expSecondLook).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_SECOND_LOOK: on }).config.expSecondLook).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_SECOND_LOOK: bad }).config.expSecondLook).toBe(false);
  });

  test("a .wachiman.yml cannot turn second look deps on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_second_look_deps: true\nexpSecondLookDeps: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expSecondLookDeps).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_SECOND_LOOK_DEPS: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expSecondLookDeps).toBe(true);
  });

  test("second look deps is off unless the operator opts in", () => {
    expect(load({}).config.expSecondLookDeps).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_SECOND_LOOK_DEPS: off }).config.expSecondLookDeps).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_SECOND_LOOK_DEPS: on }).config.expSecondLookDeps).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_SECOND_LOOK_DEPS: bad }).config.expSecondLookDeps).toBe(false);
  });

  test("a .wachiman.yml cannot turn callee bodies on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_callee_bodies: true\nexpCalleeBodies: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expCalleeBodies).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_CALLEE_BODIES: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expCalleeBodies).toBe(true);
  });

  test("callee bodies are off unless the operator opts in", () => {
    expect(load({}).config.expCalleeBodies).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_CALLEE_BODIES: off }).config.expCalleeBodies).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_CALLEE_BODIES: on }).config.expCalleeBodies).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_CALLEE_BODIES: bad }).config.expCalleeBodies).toBe(false);
  });

  test("a .wachiman.yml cannot turn verify evidence on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_verify_evidence: true\nexpVerifyEvidence: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expVerifyEvidence).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_VERIFY_EVIDENCE: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expVerifyEvidence).toBe(true);
  });

  test("verify evidence is off unless the operator opts in", () => {
    expect(load({}).config.expVerifyEvidence).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_VERIFY_EVIDENCE: off }).config.expVerifyEvidence).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_VERIFY_EVIDENCE: on }).config.expVerifyEvidence).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_VERIFY_EVIDENCE: bad }).config.expVerifyEvidence).toBe(false);
  });

  test("a .wachiman.yml cannot turn the experimental questions on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_questions: true\nexpQuestions: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expQuestions).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_QUESTIONS: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expQuestions).toBe(true);
  });

  test("the experimental questions are off unless the operator opts in", () => {
    expect(load({}).config.expQuestions).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_QUESTIONS: off }).config.expQuestions).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_QUESTIONS: on }).config.expQuestions).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_QUESTIONS: bad }).config.expQuestions).toBe(false);
  });

  test("a .wachiman.yml cannot turn the contract trace on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_contract_trace: true\nexpContractTrace: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expContractTrace).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_CONTRACT_TRACE: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expContractTrace).toBe(true);
  });

  test("the contract trace is off unless the operator opts in", () => {
    expect(load({}).config.expContractTrace).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_CONTRACT_TRACE: off }).config.expContractTrace).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_CONTRACT_TRACE: on }).config.expContractTrace).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_CONTRACT_TRACE: bad }).config.expContractTrace).toBe(false);
  });

  test("a .wachiman.yml cannot turn the one reader on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_one_reader: true\nexpOneReader: true\n");
    const settings = { where: "base", warn: () => {} };
    expect(applyRepoSettings(loadConfig({}), yml, settings).expOneReader).toBe(false);
    expect(applyRepoSettings(loadConfig({ WACHIMAN_EXP_ONE_READER: "1" }), yml, settings).expOneReader).toBe(true);
  });

  test("the one reader is off unless the operator opts in, and has nothing to change in the v1 prompt", () => {
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_ONE_READER: off }).config.expOneReader).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_ONE_READER: on }).config.expOneReader).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_ONE_READER: bad }).config.expOneReader).toBe(false);
    const v1 = load({ WACHIMAN_EXP_ONE_READER: "1", WACHIMAN_EXP_PROMPT: "v1" }).config;
    expect(v1).toMatchObject({ expOneReader: false, batchLines: 1000, batchChars: 140000, batchBudgetUsd: 1.5 });
  });

  test("the one reader raises the defaults that would split or cut one long call, and an explicit value still wins", () => {
    expect(load({ WACHIMAN_EXP_ONE_READER: "1" }).config).toMatchObject({
      batchLines: 5000,
      batchChars: 400000,
      batchBudgetUsd: 5,
      maxTurns: 80,
      callTimeoutS: 1500,
    });
    const own = {
      WACHIMAN_BATCH_LINES: "700",
      WACHIMAN_BATCH_CHARS: "90000",
      WACHIMAN_BATCH_BUDGET_USD: "2",
      WACHIMAN_MAX_TURNS: "25",
      WACHIMAN_CALL_TIMEOUT_S: "600",
    };
    expect(load({ WACHIMAN_EXP_ONE_READER: "1", ...own }).config).toMatchObject({
      batchLines: 700,
      batchChars: 90000,
      batchBudgetUsd: 2,
      maxTurns: 25,
      callTimeoutS: 600,
    });
    // A provider whose own default is longer keeps it.
    expect(
      load({ WACHIMAN_EXP_ONE_READER: "1", WACHIMAN_PROVIDER: "opencode", WACHIMAN_MODEL: "deepseek/deepseek-chat" }).config.callTimeoutS,
    ).toBe(1800);
  });

  test("a .wachiman.yml cannot turn the obligations on, and does not turn the operator's choice off", () => {
    const yml = parseRepoSettings("model: claude-sonnet-5-5\nexp_obligations: true\nexpObligations: true\n");
    const off = applyRepoSettings(loadConfig({}), yml, { where: "base", warn: () => {} });
    expect(off.expObligations).toBe(false);
    const on = applyRepoSettings(loadConfig({ WACHIMAN_EXP_OBLIGATIONS: "1" }), parseRepoSettings("model: claude-sonnet-5-5\n"), {
      where: "base",
      warn: () => {},
    });
    expect(on.expObligations).toBe(true);
  });

  test("the obligations are off unless the operator opts in", () => {
    expect(load({}).config.expObligations).toBe(false);
    for (const off of ["", "0", "false", " 0 "]) expect(load({ WACHIMAN_EXP_OBLIGATIONS: off }).config.expObligations).toBe(false);
    for (const on of ["1", "true", " 1 "]) expect(load({ WACHIMAN_EXP_OBLIGATIONS: on }).config.expObligations).toBe(true);
    for (const bad of ["yes", "on", "2", "TRUE"]) expect(load({ WACHIMAN_EXP_OBLIGATIONS: bad }).config.expObligations).toBe(false);
  });

  test("WACHIMAN_EXP_PROMPT: unset leaves the config to the Patrol v2 default, and v1 is the rollback", () => {
    expect(load({}).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "" }).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "  " }).config.expPrompt).toBeUndefined();
    expect(load({ WACHIMAN_EXP_PROMPT: "v2" }).config.expPrompt).toBe("v2");
    expect(load({ WACHIMAN_EXP_PROMPT: " v1 " }).config.expPrompt).toBe("v1");
    for (const bad of ["V2", "2", "1", "true", "on", "off", "v2,v3"]) {
      expect(() => load({ WACHIMAN_EXP_PROMPT: bad })).toThrow(UsageError);
      expect(() => load({ WACHIMAN_EXP_PROMPT: bad })).toThrow(/WACHIMAN_EXP_PROMPT must be v1 or v2/);
    }
  });

  test("the adaptive squad is on unless the operator opts out, and WACHIMAN_EXP_LEAD is its older name", () => {
    expect(load({}).config.adaptiveSquad).toBe(true);
    for (const on of ["1", "true"]) expect(load({ WACHIMAN_ADAPTIVE_SQUAD: on }).config.adaptiveSquad).toBe(true);
    for (const off of ["0", "false"]) {
      expect(load({ WACHIMAN_ADAPTIVE_SQUAD: off }).config.adaptiveSquad).toBe(false);
      expect(load({ WACHIMAN_EXP_LEAD: off }).config.adaptiveSquad).toBe(false);
    }
    expect(load({ WACHIMAN_EXP_LEAD: "1" }).config.adaptiveSquad).toBe(true);
    // The new name wins when both are set.
    expect(load({ WACHIMAN_ADAPTIVE_SQUAD: "1", WACHIMAN_EXP_LEAD: "0" }).config.adaptiveSquad).toBe(true);
    expect(load({ WACHIMAN_ADAPTIVE_SQUAD: "0", WACHIMAN_EXP_LEAD: "1" }).config.adaptiveSquad).toBe(false);
    for (const bad of ["yes", "on", "2", "TRUE"]) {
      expect(() => load({ WACHIMAN_ADAPTIVE_SQUAD: bad })).toThrow(/WACHIMAN_ADAPTIVE_SQUAD must be/);
      expect(() => load({ WACHIMAN_EXP_LEAD: bad })).toThrow(/WACHIMAN_EXP_LEAD must be/);
    }
  });

  test("under the v2 defaults the squad runs with the ledger prompt, and explicitConfig pins it off with the other 1.x values", () => {
    const { config } = load({});
    expect(config.mode).toBe("patrol");
    expect(config.adaptiveSquad).toBe(true);
    expect(config.expPrompt).toBeUndefined();
    expect(config.contextGraph).toBe(true);
    expect(explicitConfig().adaptiveSquad).toBe(false);
    expect(explicitConfig({ WACHIMAN_ADAPTIVE_SQUAD: "1" }).adaptiveSquad).toBe(true);
  });

  test("the squad's specialist limit defaults to 3 and never goes above it", () => {
    expect(load({}).config.leadMaxTasks).toBe(3);
    expect(load({ WACHIMAN_LEAD_MAX_TASKS: "2" }).config.leadMaxTasks).toBe(2);
    expect(load({ WACHIMAN_LEAD_MAX_TASKS: "9" }).config.leadMaxTasks).toBe(3);
    expect(() => load({ WACHIMAN_LEAD_MAX_TASKS: "0" })).toThrow(UsageError);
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

  test("the verifier is on by default, off with 0 or false, and an explicit 1 needs a verifier model", () => {
    expect(load({ WACHIMAN_VERIFY: "1" }).config).toMatchObject({ verify: true, verifierModel: "claude-sonnet-5-5", verifyBudgetUsd: 1 });
    expect(
      load({ WACHIMAN_VERIFY: "true", WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5", WACHIMAN_VERIFY_BUDGET_USD: "0.5" }).config,
    ).toMatchObject({ verify: true, verifierModel: "claude-opus-5-5", verifyBudgetUsd: 0.5 });
    expect(load({ WACHIMAN_VERIFY: "0" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_VERIFY: "false" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_VERIFY: "" }).config.verify).toBe(true);
    expect(load({}).config.verify).toBe(true);
    expect(load({ WACHIMAN_PROVIDER: "codex" }).config).toMatchObject({
      verify: true,
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
    });
    // A provider with no verifier model runs without verification and does not fail, unless it was asked for.
    expect(load({ WACHIMAN_PROVIDER: "custom-provider" }).config.verify).toBe(false);
    expect(load({ WACHIMAN_PROVIDER: "custom-provider", WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5" }).config.verify).toBe(true);
    expect(() => load({ WACHIMAN_VERIFY: "yes" })).toThrow(/WACHIMAN_VERIFY must be/);
    expect(() => load({ WACHIMAN_VERIFY: "1", WACHIMAN_PROVIDER: "custom-provider" })).toThrow(/WACHIMAN_VERIFIER_MODEL/);
  });

  test("unset WACHIMAN_VERIFY on a provider with no verifier model keeps verification off and says so", () => {
    const silent = load({ WACHIMAN_PROVIDER: "custom-provider", WACHIMAN_VERIFY: "0" });
    expect(silent.config.verify).toBe(false);
    expect(silent.warnings).toEqual([]);
    const unset = load({ WACHIMAN_PROVIDER: "custom-provider" });
    expect(unset.config.verify).toBe(false);
    expect(unset.warnings).toEqual([
      "Verification stays off: the custom-provider provider has no default verifier model. Set WACHIMAN_VERIFIER_MODEL to turn it on, or WACHIMAN_VERIFY=0 to silence this notice.",
    ]);
    // With a verifier model, with Codex's default, or on the default provider, verification is on and nothing is said.
    expect(load({ WACHIMAN_PROVIDER: "custom-provider", WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5" }).warnings).toEqual([]);
    expect(load({ WACHIMAN_PROVIDER: "codex" }).config).toMatchObject({ verify: true, verifierModel: "gpt-6.1-sol" });
    expect(load({ WACHIMAN_PROVIDER: "codex" }).warnings).toEqual([]);
    expect(load({}).warnings).toEqual([]);
  });

  test("the verifier model records where it came from", () => {
    expect(load({}).config.verifierModelSource).toBe("default");
    expect(load({ WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5" }).config).toMatchObject({
      verifierModel: "claude-opus-5-5",
      verifierModelSource: "env",
    });
    // An empty value is not set: a workflow input left empty must let the repository file decide.
    expect(load({ WACHIMAN_VERIFIER_MODEL: "" }).config).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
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

  test("v2 safety fuses: $10 a run, $20 for the automatic runs of a pull request, $1.50 a batch", () => {
    expect(load({}).config).toMatchObject({ budgetUsd: 10, autoBudgetUsd: 20, batchBudgetUsd: 1.5 });
  });

  test("the daily run limit is 20 by default, 0 means unlimited, and anything else than a whole number is an error", () => {
    expect(load({}).config.maxDailyRuns).toBe(20);
    expect(load({ WACHIMAN_MAX_DAILY_RUNS: "" }).config.maxDailyRuns).toBe(20);
    expect(load({ WACHIMAN_MAX_DAILY_RUNS: "5" }).config.maxDailyRuns).toBe(5);
    expect(load({ WACHIMAN_MAX_DAILY_RUNS: "0" }).config.maxDailyRuns).toBe(0);
    for (const bad of ["-1", "1.5", "two", "NaN", "Infinity"]) {
      expect(() => load({ WACHIMAN_MAX_DAILY_RUNS: bad })).toThrow(UsageError);
    }
    expect(() => load({ WACHIMAN_MAX_DAILY_RUNS: "abc" })).toThrow("WACHIMAN_MAX_DAILY_RUNS");
  });

  test("the local daily budget is unset unless WACHIMAN_LOCAL_DAILY_BUDGET_USD is a positive number", () => {
    expect(load({}).config.localDailyBudgetUsd).toBeUndefined();
    expect(load({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: "" }).config.localDailyBudgetUsd).toBeUndefined();
    expect(load({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: "7.5" }).config.localDailyBudgetUsd).toBe(7.5);
    for (const bad of ["0", "-1", "two", "NaN", "Infinity"]) {
      expect(() => load({ WACHIMAN_LOCAL_DAILY_BUDGET_USD: bad })).toThrow(UsageError);
    }
  });

  test("settings removed in v2.0.0 are not read, and each says so once", () => {
    const gate = load({ WACHIMAN_SIZE_GATE_USD: "12.5" });
    expect(gate.config).not.toHaveProperty("sizeGateUsd");
    expect(gate.warnings).toEqual([
      "WACHIMAN_SIZE_GATE_USD was removed in v2.0.0 and is ignored: the room gate uses `budget_usd` and `auto_budget_usd`.",
    ]);
    expect(load({ WACHIMAN_SIZE_GATE_USD: "abc" }).warnings).toHaveLength(1);
    expect(removedSettingNotices({ CLAUDE_REVIEW_SIZE_GATE_USD: "9" })).toHaveLength(1);
    expect(removedSettingNotices({ WACHIMAN_SIZE_GATE_USD: "" })).toEqual([]);
    expect(removedSettingNotices({})).toEqual([]);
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

  test("the mode is patrol: from the default, from WACHIMAN_MODE, and for the retired words with one notice", () => {
    expect(load({}).config).toMatchObject({ mode: "patrol", modeSource: "default" });
    expect(load({ WACHIMAN_MODE: " Patrol " }).config).toMatchObject({ mode: "patrol", modeSource: "env" });
    expect(load({ WACHIMAN_MODE: "" }).config).toMatchObject({ mode: "patrol", modeSource: "default" });
    for (const retired of ["detective", "patrol-v2"]) {
      const { config, warnings } = load({ WACHIMAN_MODE: retired });
      expect(config).toMatchObject({ mode: "patrol", modeSource: "env" });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`WACHIMAN_MODE: \`${retired}\``);
    }
  });

  test("WACHIMAN_LENSES is the undocumented research hook for K9 units: unset means none", () => {
    expect(load({}).config.lenses).toBeUndefined();
    expect(load({ WACHIMAN_LENSES: "" }).config.lenses).toBeUndefined();
    expect(load({ WACHIMAN_LENSES: "all" }).config.lenses).toBe("all");
  });

  test("an unknown WACHIMAN_MODE warns and falls back to patrol, and still counts as set", () => {
    const { config, warnings } = load({ WACHIMAN_MODE: "squad" });
    expect(config).toMatchObject({ mode: "patrol", modeSource: "env" });
    expect(warnings).toEqual(['WACHIMAN_MODE must be one of patrol, got "squad"; reviewing as patrol.']);
  });

  test("rejects an unknown effort instead of falling back", () => {
    expect(() => load({ WACHIMAN_EFFORT: "ultra" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_EFFORT: "ultra" })).toThrow("low, medium, high, xhigh, max");
  });

  test("WACHIMAN_REASONING_EFFORT is no longer read (removed in v2.0.0)", () => {
    const alias = load({ WACHIMAN_REASONING_EFFORT: "low" });
    expect(alias.config.effort).toBe("high");
    expect(alias.warnings).toEqual(["WACHIMAN_REASONING_EFFORT was removed in v2.0.0 and is ignored: use WACHIMAN_EFFORT."]);
    expect(load({ WACHIMAN_REASONING_EFFORT: "turbo" }).config.effort).toBe("high");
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

  test("the CLAUDE_REVIEW_ names are no longer read (removed in v2.0.0), and the WACHIMAN_ name works", () => {
    const { config, warnings } = load({ CLAUDE_REVIEW_BATCH_LINES: "500", CLAUDE_REVIEW_MODEL: "old-model", WACHIMAN_MODEL: "new-model" });
    expect(config.batchLines).toBe(1000);
    expect(config.model).toBe("new-model");
    expect(warnings).toEqual([
      "CLAUDE_REVIEW_BATCH_LINES, CLAUDE_REVIEW_MODEL were removed in v2.0.0 and are ignored: use the WACHIMAN_ name.",
    ]);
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

describe("WACHIMAN_K9_PROVIDERS (local only)", () => {
  const SET = { WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol,twice=codex:gpt-6.1-sol" };

  test("is unset by default: no K9 provider map", () => {
    expect(loadConfig({}).k9Providers).toBeUndefined();
  });

  test("parses unit=provider:model pairs into a map keyed by unit id, for wachiman local", () => {
    const config = loadConfig(SET, () => {}, { local: true });
    expect(config.k9Providers).toEqual({
      outside: { provider: "codex", model: "gpt-6.1-sol" },
      twice: { provider: "codex", model: "gpt-6.1-sol" },
    });
  });

  test("is refused with a UsageError outside wachiman local, so a CI run stays on one provider", () => {
    expect(() => loadConfig(SET)).toThrow(UsageError);
    expect(() => loadConfig(SET)).toThrow(/works only with `wachiman local`/);
    expect(() => loadConfig(SET, () => {}, { local: false })).toThrow(UsageError);
  });

  test("an empty value counts as unset, in CI too", () => {
    expect(loadConfig({ WACHIMAN_K9_PROVIDERS: "  " }).k9Providers).toBeUndefined();
    expect(loadConfig({ WACHIMAN_K9_PROVIDERS: "" }, () => {}, { local: true }).k9Providers).toBeUndefined();
  });

  test("names a K9 unit that exists, once, and accepts every local provider, with #variant only for opencode", () => {
    expect(() => parseK9Providers("nope=codex:gpt-6.1-sol")).toThrow(/"nope" is not a K9 unit/);
    expect(parseK9Providers("outside=claude-code:claude-opus-5-5")).toEqual({
      outside: { provider: "claude-code", model: "claude-opus-5-5" },
    });
    expect(parseK9Providers("outside=opencode:opencode-go/deepseek-v4.1-flash#high")).toEqual({
      outside: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash#high" },
    });
    expect(() => parseK9Providers("outside=openai:gpt-6.1-sol")).toThrow(/not one of/);
    expect(() => parseK9Providers("outside=codex:gpt#high")).toThrow(/#variant/);
    expect(() => parseK9Providers("outside=codex:gpt-6.1-sol,outside=codex:gpt-6.1-sol")).toThrow(/"outside" twice/);
  });

  test("rejects a pair that is not unit=provider:model, and a list with no pair", () => {
    expect(() => parseK9Providers("outside")).toThrow(/takes unit=provider:model pairs/);
    expect(() => parseK9Providers("outside=codex")).toThrow(/takes unit=provider:model pairs/);
    expect(() => parseK9Providers("outside=codex:gpt 6")).toThrow(/takes unit=provider:model pairs/);
    expect(() => parseK9Providers(" , ")).toThrow(/names no K9 unit/);
  });

  test("tolerates spaces around the pairs and a trailing comma", () => {
    expect(parseK9Providers(" outside = codex:gpt-6.1-sol , ")).toEqual({ outside: { provider: "codex", model: "gpt-6.1-sol" } });
  });
});

describe("cross-provider role settings (local only)", () => {
  const local = (env: Record<string, string>) => {
    const warnings: string[] = [];
    return { config: loadConfig(env, (line) => void warnings.push(line), { local: true }), warnings };
  };

  test("WACHIMAN_VERIFIER_PROVIDER drives the verifier model, verify default and mismatch errors", () => {
    const cross = local({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "claude-code" });
    expect(cross.config).toMatchObject({
      verifierProvider: "claude-code",
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
      verify: true,
    });
    expect(cross.warnings).toEqual([]);
    const codex = local({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "codex" });
    expect(codex.config).toMatchObject({
      verifierProvider: "codex",
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
      verify: true,
    });
    expect(codex.warnings).toEqual([]);
    expect(() => local({ WACHIMAN_VERIFIER_PROVIDER: "nope" })).toThrow(UsageError);
    expect(() => local({ WACHIMAN_VERIFIER_PROVIDER: "claude-code", WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5#high" })).toThrow(/#variant/);
    expect(local({ WACHIMAN_VERIFIER_MODEL: " claude-sonnet-5-5 " }).config.verifierModel).toBe("claude-sonnet-5-5");
    expect(local({ WACHIMAN_VERIFIER_MODEL: "sonnet[1m]" }).config.verifierModel).toBe("sonnet[1m]");
  });

  test("an inherited OpenCode verifier strips the primary's #variant only when WACHIMAN_VERIFIER_EFFORT is explicit", () => {
    const explicit = local({
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash#high",
      WACHIMAN_VERIFIER_EFFORT: "low",
    });
    expect(explicit.config).toMatchObject({
      verifierModel: "opencode-go/deepseek-v4.1-flash",
      verifierEffort: "low",
      verifierEffortExplicit: true,
    });
    const inherited = local({
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash#high",
    });
    expect(inherited.config.verifierModel).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(inherited.config.verifierEffortExplicit).toBeUndefined();
  });

  test("WACHIMAN_SQUAD_SPECIALIST_* default model and effort and reject a #variant with an explicit effort", () => {
    const defaults = local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex" });
    expect(defaults.config.squadSpecialist).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "high" });
    expect(defaults.config.squadSpecialistEffortExplicit).toBeUndefined();
    const explicit = local({
      WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "opencode",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "opencode-go/deepseek-v4.1-flash#high",
    });
    expect(explicit.config.squadSpecialist).toEqual({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash#high",
      effort: "high",
    });
    const effort = local({
      WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
      WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low",
    });
    expect(effort.config.squadSpecialist?.effort).toBe("low");
    expect(effort.config.squadSpecialistEffortExplicit).toBe(true);
    expect(() =>
      local({
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "opencode",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "opencode-go/deepseek-v4.1-flash#high",
        WACHIMAN_SQUAD_SPECIALIST_EFFORT: "high",
      }),
    ).toThrow(/#variant/);
    expect(() => local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex", WACHIMAN_SQUAD_SPECIALIST_MODEL: "gpt#high" })).toThrow(/#variant/);
    expect(() => local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "nope" })).toThrow(UsageError);
    expect(() => local({ WACHIMAN_SQUAD_SPECIALIST_EFFORT: "turbo" })).toThrow(UsageError);
  });

  test("a same-provider specialist without an explicit model follows the primary model", () => {
    const same = local({
      WACHIMAN_PROVIDER: "codex",
      WACHIMAN_MODEL: "gpt-6.1-sol-custom",
      WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low",
    });
    expect(same.config.squadSpecialist).toEqual({ provider: "codex", model: "gpt-6.1-sol-custom", effort: "low" });
    const explicit = local({
      WACHIMAN_PROVIDER: "codex",
      WACHIMAN_MODEL: "gpt-6.1-sol-custom",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "gpt-6.1-mini",
    });
    expect(explicit.config.squadSpecialist?.model).toBe("gpt-6.1-mini");
    const cross = local({
      WACHIMAN_PROVIDER: "codex",
      WACHIMAN_MODEL: "gpt-6.1-sol-custom",
      WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "opencode",
    });
    expect(cross.config.squadSpecialist?.model).toBe("opencode-go/deepseek-v4.1-flash");
    const inheritedVariant = local({
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash#high",
      WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low",
    });
    expect(inheritedVariant.config.squadSpecialist).toEqual({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "low",
    });
    expect(() =>
      local({
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "opencode-go/deepseek-v4.1-flash#high",
        WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low",
      }),
    ).toThrow(/#variant/);
  });

  test("non-local config trims and drops blank verifier models without the local slug check", () => {
    const trimmed = load({ WACHIMAN_VERIFIER_MODEL: " claude-sonet-5-5:tag#v " });
    expect(trimmed.config.verifierModel).toBe("claude-sonet-5-5:tag#v");
    const blank = load({ WACHIMAN_VERIFIER_MODEL: "   " });
    expect(blank.config.verifierModel).toBe("claude-sonnet-5-5");
    expect(blank.config.verifierModelSource).toBe("default");
  });

  test("every cross-provider role variable is refused outside wachiman local", () => {
    for (const env of [
      { WACHIMAN_VERIFIER_PROVIDER: "codex" },
      { WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex" },
      { WACHIMAN_SQUAD_SPECIALIST_MODEL: "gpt-6.1-sol" },
      { WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low" },
      { WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol" },
    ]) {
      expect(() => loadConfig(env)).toThrow(UsageError);
      expect(() => loadConfig(env)).toThrow(/works only with `wachiman local`/);
    }
  });

  test("WACHIMAN_EXP_SQUAD_WITH_LENSES parses in local and CI mode and rejects any other value", () => {
    for (const mode of [load, local]) {
      expect(mode({ WACHIMAN_EXP_SQUAD_WITH_LENSES: "1" }).config.expSquadWithLenses).toBe(true);
      expect(mode({ WACHIMAN_EXP_SQUAD_WITH_LENSES: "true" }).config.expSquadWithLenses).toBe(true);
      expect(mode({ WACHIMAN_EXP_SQUAD_WITH_LENSES: "0" }).config.expSquadWithLenses).toBe(false);
      expect(mode({ WACHIMAN_EXP_SQUAD_WITH_LENSES: "false" }).config.expSquadWithLenses).toBe(false);
      expect(() => mode({ WACHIMAN_EXP_SQUAD_WITH_LENSES: "yes" })).toThrow(UsageError);
    }
  });
});

describe("effort: auto", () => {
  const local = (env: Record<string, string>) => {
    const warnings: string[] = [];
    return { config: loadConfig(env, (l) => warnings.push(l), { local: true }), warnings };
  };

  test("WACHIMAN_EFFORT=auto in a local run asks for the size-based effort, with a provisional medium until the diff is read", () => {
    const { config, warnings } = local({ WACHIMAN_EFFORT: "auto" });
    expect(config).toMatchObject({ effort: "medium", effortSource: "env", effortAuto: true });
    expect(warnings).toEqual([]);
  });

  test("the OpenCode and Codex providers default to auto in a local run, and Claude Code and Antigravity keep high", () => {
    expect(local({ WACHIMAN_PROVIDER: "antigravity" }).config).toMatchObject({
      effort: "high",
      effortSource: "default",
      model: "gemini-4-neon",
      verifierModel: "gemini-4-neon",
    });
    expect(local({ WACHIMAN_PROVIDER: "antigravity" }).config.effortAuto).toBeUndefined();
    expect(local({ WACHIMAN_PROVIDER: "antigravity", WACHIMAN_EFFORT: "auto" }).config).toMatchObject({
      effort: "medium",
      effortSource: "env",
      effortAuto: true,
    });
    expect(local({}).config).toMatchObject({ effort: "high", effortSource: "default" });
    expect(local({}).config.effortAuto).toBeUndefined();
    expect(local({ WACHIMAN_PROVIDER: "codex" }).config).toMatchObject({
      effort: "medium",
      effortSource: "default",
      effortAuto: true,
      verifierModel: "gpt-6.1-sol",
    });
  });

  test("a concrete WACHIMAN_EFFORT overrides the Antigravity default", () => {
    const { config } = local({ WACHIMAN_PROVIDER: "antigravity", WACHIMAN_EFFORT: "xhigh" });
    expect(config).toMatchObject({ effort: "xhigh", effortSource: "env" });
    expect(config.effortAuto).toBeUndefined();
  });

  test("outside wachiman local auto falls back to high with a warning; there is no diff size to read", () => {
    const { config, warnings } = load({ WACHIMAN_EFFORT: "auto" });
    expect(config).toMatchObject({ effort: "high" });
    expect(config.effortAuto).toBeUndefined();
    expect(warnings.join("\n")).toContain("resolved by wachiman local only");
  });

  test("a verifier effort that was named is remembered, and a bad effort lists auto among the values", () => {
    expect(local({ WACHIMAN_VERIFIER_EFFORT: "low" }).config.verifierEffortExplicit).toBe(true);
    expect(local({}).config.verifierEffortExplicit).toBeUndefined();
    expect(() => load({ WACHIMAN_EFFORT: "turbo" })).toThrow("or auto");
  });

  test("the verifier model default follows the provider", () => {
    expect(local({ WACHIMAN_PROVIDER: "antigravity" }).config.verifierModel).toBe("gemini-4-neon");
    expect(local({ WACHIMAN_PROVIDER: "opencode" }).config.verifierModel).toBe("opencode-go/deepseek-v4.1-flash");
    expect(local({ WACHIMAN_PROVIDER: "codex" }).config.verifierModel).toBe("gpt-6.1-sol");
    expect(local({}).config.verifierModel).toBe("claude-sonnet-5-5");
  });
});

describe("the opencode provider defaults", () => {
  const local = (env: Record<string, string>) => {
    const warnings: string[] = [];
    return { config: loadConfig(env, (l) => warnings.push(l), { local: true }), warnings };
  };

  test("WACHIMAN_PROVIDER=opencode selects the OpenCode Go default model and verifier model", () => {
    expect(local({ WACHIMAN_PROVIDER: "opencode" }).config).toMatchObject({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      modelSource: "default",
      verifierModel: "opencode-go/deepseek-v4.1-flash",
      verifierModelSource: "default",
      verify: true,
    });
  });

  test("the effort defaults to auto locally, high in CI, and default call timeout is 1800s", () => {
    const { config, warnings } = local({ WACHIMAN_PROVIDER: "opencode" });
    expect(config).toMatchObject({ effort: "medium", effortSource: "default", effortAuto: true, callTimeoutS: 1800 });
    expect(warnings).toEqual([]);
    const ci = load({ WACHIMAN_PROVIDER: "opencode" });
    expect(ci.config).toMatchObject({ effort: "high", effortSource: "default", callTimeoutS: 1800 });
    expect(ci.config.effortAuto).toBeUndefined();
    const explicit = local({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "high" });
    expect(explicit.config).toMatchObject({ effort: "high", effortSource: "env" });
    expect(explicit.config.effortAuto).toBeUndefined();
  });

  test("callTimeoutForProvider scopes the 1800s default to opencode roles unless WACHIMAN_CALL_TIMEOUT_S is explicit", () => {
    const oc = local({ WACHIMAN_PROVIDER: "opencode" }).config;
    expect(callTimeoutForProvider(oc, "opencode")).toBe(1800);
    expect(callTimeoutForProvider(oc, "claude-code")).toBe(900);
    expect(callTimeoutForProvider(oc, "codex")).toBe(900);

    const claude = local({ WACHIMAN_PROVIDER: "claude-code" }).config;
    expect(callTimeoutForProvider(claude, "claude-code")).toBe(900);
    expect(callTimeoutForProvider(claude, "opencode")).toBe(1800);

    const explicit = local({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_CALL_TIMEOUT_S: "600" }).config;
    expect(callTimeoutForProvider(explicit, "opencode")).toBe(600);
    expect(callTimeoutForProvider(explicit, "claude-code")).toBe(600);
  });

  test("verifierModel inherits WACHIMAN_MODEL when WACHIMAN_VERIFIER_MODEL is unset", () => {
    expect(local({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash-fast" }).config).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash-fast",
      verifierModel: "opencode-go/deepseek-v4.1-flash-fast",
      verifierModelSource: "default",
    });
  });

  test("explicit WACHIMAN_MODEL and WACHIMAN_VERIFIER_MODEL win, and CI loads the same defaults", () => {
    const { config } = load({ WACHIMAN_PROVIDER: "opencode" });
    expect(config).toMatchObject({ model: "opencode-go/deepseek-v4.1-flash", verifierModel: "opencode-go/deepseek-v4.1-flash" });
    expect(
      local({
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_MODEL: "opencode-go/claude-haiku-5-5",
        WACHIMAN_VERIFIER_MODEL: "opencode-go/gpt-6-luna",
      }).config,
    ).toMatchObject({ model: "opencode-go/claude-haiku-5-5", verifierModel: "opencode-go/gpt-6-luna" });
  });

  test("WACHIMAN_OPENCODE_AUTH parses api-key or subscription locally and refuses invalid or non-local use", () => {
    expect(local({ WACHIMAN_OPENCODE_AUTH: "api-key" }).config.opencodeAuth).toBe("api-key");
    expect(local({ WACHIMAN_OPENCODE_AUTH: "subscription" }).config.opencodeAuth).toBe("subscription");
    expect(local({}).config.opencodeAuth).toBeUndefined();
    expect(local({ WACHIMAN_OPENCODE_AUTH: " api-key " }).config.opencodeAuth).toBe("api-key");
    expect(() => local({ WACHIMAN_OPENCODE_AUTH: "token" })).toThrow(UsageError);
    expect(() => local({ WACHIMAN_OPENCODE_AUTH: "token" })).toThrow("subscription or api-key");
    expect(() => load({ WACHIMAN_OPENCODE_AUTH: "api-key" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_OPENCODE_AUTH: "subscription" })).toThrow(UsageError);
    expect(() => load({ WACHIMAN_OPENCODE_AUTH: "api-key" })).toThrow("in CI use OPENCODE_AUTH_JSON or OPENCODE_API_KEY");
  });
});

describe("the codex provider defaults", () => {
  const local = (env: Record<string, string>) => {
    const warnings: string[] = [];
    return { config: loadConfig(env, (l) => warnings.push(l), { local: true }), warnings };
  };

  test("WACHIMAN_PROVIDER=codex defaults verify on with gpt-6.1-sol and effort auto locally", () => {
    expect(local({ WACHIMAN_PROVIDER: "codex" }).config).toMatchObject({
      provider: "codex",
      model: "gpt-6.1-sol",
      modelSource: "default",
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
      verify: true,
      effort: "medium",
      effortAuto: true,
      effortSource: "default",
    });
    const ci = load({ WACHIMAN_PROVIDER: "codex" });
    expect(ci.config).toMatchObject({
      model: "gpt-6.1-sol",
      verifierModel: "gpt-6.1-sol",
      verify: true,
      effort: "high",
      effortSource: "default",
    });
    expect(ci.config.effortAuto).toBeUndefined();
  });

  test("same-provider verifierModel inherits WACHIMAN_MODEL, and explicit values win", () => {
    expect(local({ WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: "gpt-6.2-sol" }).config).toMatchObject({
      model: "gpt-6.2-sol",
      verifierModel: "gpt-6.2-sol",
      verifierModelSource: "default",
    });
    expect(local({ WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: "my-proxy-model" }).config).toMatchObject({
      model: "my-proxy-model",
      verifierModel: "my-proxy-model",
      verifierModelSource: "default",
      verify: true,
    });
    expect(
      local({
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_MODEL: "gpt-6.2-sol",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.3-astra",
      }).config,
    ).toMatchObject({ model: "gpt-6.2-sol", verifierModel: "gpt-6.3-astra", verifierModelSource: "env" });
  });
});
