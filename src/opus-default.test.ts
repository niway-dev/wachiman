import { describe, expect, test } from "bun:test";
import {
  asksFiveQuestionsByDefault,
  isClaudeOpusModel,
  loadConfig,
  ONE_READER_DEFAULTS,
  resolveModelDefaults,
  type EngineConfig,
} from "./config";
import { estimateFor, reviewOptionsOf, type ReviewFile } from "./engine";
import { applyRepoSettings, parseRepoSettings, withoutFileModelAndEffort } from "./repo-settings";

const resolve = (env: Record<string, string | undefined> = {}): EngineConfig => resolveModelDefaults(loadConfig(env, () => {}));

const opts = { where: "the base commit", warn: () => {} };

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";

const SONNET_5_6 = "claude-sonnet-5-6";

describe("the five-questions default", () => {
  test("Sonnet 5.6 gets it by version; Sonnet 5.5, the bare alias and later versions do not", () => {
    for (const model of [SONNET_5_6, "sonnet-5-6", " claude-sonnet-5-6 ", "claude-sonnet-5-6-20261101", "claude-sonnet-5-6[1m]"]) {
      expect(asksFiveQuestionsByDefault(model)).toBe(true);
    }
    for (const model of [SONNET, "sonnet", "claude-sonnet-5-60", "claude-sonnet-5-7", "claude-sonnet-6", "my-claude-sonnet-5-6"]) {
      expect(asksFiveQuestionsByDefault(model)).toBe(false);
    }
    expect(resolve({ WACHIMAN_MODEL: SONNET_5_6 })).toMatchObject({
      expOneReader: true,
      expFinder: true,
      expCodeFirst: false,
      adaptiveSquad: false,
      ...ONE_READER_DEFAULTS,
    });
    expect(resolve({ WACHIMAN_MODEL: SONNET_5_6, WACHIMAN_EXP_ONE_READER: "0" })).toMatchObject({
      expOneReader: false,
      adaptiveSquad: true,
      batchLines: 1000,
    });
    expect(resolve({ WACHIMAN_MODEL: SONNET_5_6, WACHIMAN_ADAPTIVE_SQUAD: "1" })).toMatchObject({ expFinder: true, adaptiveSquad: true });
    expect(resolve({ WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: SONNET_5_6 })).toMatchObject({ expOneReader: false, adaptiveSquad: true });
  });

  test("Opus on claude-code with WACHIMAN_EXP_ONE_READER unset or empty gets finder, raised limits and no squad", () => {
    expect(isClaudeOpusModel(OPUS)).toBe(true);
    expect(isClaudeOpusModel("opus")).toBe(true);
    expect(isClaudeOpusModel("claude-opus-5-6")).toBe(true);
    expect(isClaudeOpusModel(SONNET)).toBe(false);
    expect(isClaudeOpusModel("my-opus-proxy")).toBe(false);

    for (const model of [OPUS, "opus", "claude-opus-5-6"]) {
      for (const env of [{ WACHIMAN_MODEL: model }, { WACHIMAN_MODEL: model, WACHIMAN_EXP_ONE_READER: "" }]) {
        expect(resolve(env)).toMatchObject({
          provider: "claude-code",
          model,
          expOneReader: true,
          expFinder: true,
          expCodeFirst: false,
          adaptiveSquad: false,
          ...ONE_READER_DEFAULTS,
        });
      }
    }
  });

  test("the default model is Opus 5.6, so a user who never picks a model gets the five questions", () => {
    expect(resolve({})).toMatchObject({
      model: "claude-opus-5-6",
      expOneReader: true,
      expFinder: true,
      expCodeFirst: false,
      adaptiveSquad: false,
      ...ONE_READER_DEFAULTS,
    });
  });

  test("WACHIMAN_EXP_ONE_READER=0 or false is the off switch, squad included", () => {
    for (const off of ["0", "false", " 0 "]) {
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_EXP_ONE_READER: off })).toMatchObject({
        expOneReader: false,
        expFinder: false,
        expCodeFirst: false,
        adaptiveSquad: true,
        batchLines: 1000,
        batchChars: 140000,
        batchBudgetUsd: 1.5,
        maxTurns: 40,
        callTimeoutS: 900,
      });
    }
  });

  test("WACHIMAN_EXP_ONE_READER=1, finder and code-first behave as today for every model", () => {
    for (const model of [SONNET, OPUS]) {
      const one = resolve({ WACHIMAN_MODEL: model, WACHIMAN_EXP_ONE_READER: "1" });
      expect(one).toMatchObject({ expOneReader: true, expFinder: false, expCodeFirst: false, adaptiveSquad: true, ...ONE_READER_DEFAULTS });

      const finder = resolve({ WACHIMAN_MODEL: model, WACHIMAN_EXP_ONE_READER: "finder" });
      expect(finder).toMatchObject({
        expOneReader: true,
        expFinder: true,
        expCodeFirst: false,
        adaptiveSquad: true,
        ...ONE_READER_DEFAULTS,
      });

      const codeFirst = resolve({ WACHIMAN_MODEL: model, WACHIMAN_EXP_ONE_READER: "code-first" });
      expect(codeFirst).toMatchObject({
        expOneReader: true,
        expFinder: true,
        expCodeFirst: true,
        adaptiveSquad: true,
        ...ONE_READER_DEFAULTS,
      });
    }
    expect(resolve({ WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: "gpt-6.1-sol", WACHIMAN_EXP_ONE_READER: "1" })).toMatchObject({
      expOneReader: true,
      expFinder: false,
      adaptiveSquad: true,
      batchLines: 5000,
    });
  });

  test("WACHIMAN_EXP_PROMPT=v1 disables the one reader, and an unknown value keeps leaving it off", () => {
    expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_EXP_PROMPT: "v1" })).toMatchObject({
      expOneReader: false,
      expFinder: false,
      adaptiveSquad: true,
      batchLines: 1000,
      batchChars: 140000,
      batchBudgetUsd: 1.5,
      maxTurns: 40,
      callTimeoutS: 900,
    });
    for (const bad of ["yes", "on", "2", "TRUE"]) {
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_EXP_ONE_READER: bad })).toMatchObject({
        expOneReader: false,
        expFinder: false,
        expCodeFirst: false,
        adaptiveSquad: true,
        batchLines: 1000,
      });
    }
  });

  test("an explicit adaptive squad value wins over the Opus default, under either name", () => {
    for (const on of ["1", "true"]) {
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_ADAPTIVE_SQUAD: on }).adaptiveSquad).toBe(true);
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_EXP_LEAD: on }).adaptiveSquad).toBe(true);
    }
    for (const off of ["0", "false"]) {
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_ADAPTIVE_SQUAD: off }).adaptiveSquad).toBe(false);
      expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_EXP_LEAD: off }).adaptiveSquad).toBe(false);
    }
  });

  test("explicit limits win over the raised Opus defaults", () => {
    const own = {
      WACHIMAN_BATCH_LINES: "700",
      WACHIMAN_BATCH_CHARS: "90000",
      WACHIMAN_BATCH_BUDGET_USD: "2",
      WACHIMAN_MAX_TURNS: "25",
      WACHIMAN_CALL_TIMEOUT_S: "600",
    };
    expect(resolve({ WACHIMAN_MODEL: OPUS, ...own })).toMatchObject({
      expOneReader: true,
      expFinder: true,
      batchLines: 700,
      batchChars: 90000,
      batchBudgetUsd: 2,
      maxTurns: 25,
      callTimeoutS: 600,
    });
    expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_BATCH_LINES: "700" })).toMatchObject({
      batchLines: 700,
      batchChars: 400000,
      batchBudgetUsd: 5,
      maxTurns: 80,
      callTimeoutS: 1500,
    });
  });

  test("Sonnet 5.5, haiku, codex, antigravity and opencode models are unchanged", () => {
    const cases: Array<{ env: Record<string, string>; timeout: number }> = [
      { env: { WACHIMAN_MODEL: SONNET }, timeout: 900 },
      { env: { WACHIMAN_MODEL: "claude-haiku-5-5" }, timeout: 900 },
      { env: { WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: "gpt-6.1-sol" }, timeout: 900 },
      { env: { WACHIMAN_PROVIDER: "antigravity", WACHIMAN_MODEL: "gemini-4-neon" }, timeout: 900 },
      { env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash" }, timeout: 1800 },
      // The provider guard wins even over an Opus-shaped model id.
      { env: { WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: OPUS }, timeout: 900 },
    ];
    for (const { env, timeout } of cases) {
      expect(resolve(env)).toMatchObject({
        expOneReader: false,
        expFinder: false,
        expCodeFirst: false,
        adaptiveSquad: true,
        batchLines: 1000,
        batchChars: 140000,
        batchBudgetUsd: 1.5,
        maxTurns: 40,
        callTimeoutS: timeout,
      });
    }
  });

  test("WACHIMAN_LENSES keeps today's behaviour", () => {
    expect(resolve({ WACHIMAN_MODEL: OPUS, WACHIMAN_LENSES: "all" })).toMatchObject({
      lenses: "all",
      expOneReader: false,
      expFinder: false,
      adaptiveSquad: true,
      batchLines: 1000,
      batchChars: 140000,
      batchBudgetUsd: 1.5,
      maxTurns: 40,
      callTimeoutS: 900,
    });
  });

  test("a .wachiman.yml that picks Opus turns it on; one that picks Sonnet 5.5 leaves it off", () => {
    const opus = applyRepoSettings(
      loadConfig({}, () => {}),
      parseRepoSettings(`model: ${OPUS}\n`),
      opts,
    );
    expect(opus).toMatchObject({
      model: OPUS,
      modelSource: "file",
      expOneReader: true,
      expFinder: true,
      adaptiveSquad: false,
      ...ONE_READER_DEFAULTS,
    });
    const sonnet = applyRepoSettings(
      loadConfig({}, () => {}),
      parseRepoSettings(`model: ${SONNET}\n`),
      opts,
    );
    expect(sonnet).toMatchObject({
      model: SONNET,
      modelSource: "file",
      expOneReader: false,
      expFinder: false,
      adaptiveSquad: true,
      batchLines: 1000,
      batchChars: 140000,
      batchBudgetUsd: 1.5,
      maxTurns: 40,
      callTimeoutS: 900,
    });
  });

  test("the resolution follows the final model in both directions, including a reverted file model", () => {
    const routed = loadConfig({}, () => {});
    const applied = applyRepoSettings(routed, parseRepoSettings(`model: ${SONNET}\n`), opts);
    expect(applied).toMatchObject({ model: SONNET, expOneReader: false, adaptiveSquad: true });
    expect(resolveModelDefaults({ ...applied, model: OPUS })).toMatchObject({ expOneReader: true, adaptiveSquad: false });
    expect(resolveModelDefaults({ ...resolveModelDefaults(routed), model: SONNET })).toMatchObject({
      expOneReader: false,
      adaptiveSquad: true,
      batchLines: 1000,
      batchBudgetUsd: 1.5,
    });
    const reverted = withoutFileModelAndEffort(resolveModelDefaults(routed), applied);
    expect(reverted).toMatchObject({
      model: "claude-opus-5-6",
      expOneReader: true,
      expFinder: true,
      adaptiveSquad: false,
      ...ONE_READER_DEFAULTS,
    });
  });

  test("the estimate and the review options use the same raised limits", () => {
    const config = resolve({ WACHIMAN_MODEL: OPUS });
    const files: ReviewFile[] = [
      { filename: "src/a.ts", additions: 600, deletions: 0 },
      { filename: "src/b.ts", additions: 600, deletions: 0 },
      { filename: "src/c.ts", additions: 600, deletions: 0 },
    ];
    expect(estimateFor(files, config).batches).toBe(1);
    expect(estimateFor(files, resolve({ WACHIMAN_MODEL: SONNET })).batches).toBe(3);
    expect(reviewOptionsOf(config, 10)).toMatchObject({
      batchLines: ONE_READER_DEFAULTS.batchLines,
      batchChars: ONE_READER_DEFAULTS.batchChars,
      batchBudgetUsd: ONE_READER_DEFAULTS.batchBudgetUsd,
      maxTurns: ONE_READER_DEFAULTS.maxTurns,
      callTimeoutS: ONE_READER_DEFAULTS.callTimeoutS,
      oneReader: true,
      finder: true,
    });
    expect(reviewOptionsOf(config, 10).lead).toBeUndefined();
  });
});
