import { beforeEach, describe, expect, test } from "bun:test";
import { UsageError, loadConfig } from "./config";
import { GhError, readBaseSettings, settingsFileMissing, withBaseSettings, type GhFn } from "./engine";
import {
  applyRepoSettings,
  effectiveSettings,
  fileSettingsNote,
  isKnownCodexModel,
  isKnownOpencodeModel,
  matchPathRule,
  missingSettingsNotice,
  parsePathRules,
  parseRepoSettings,
  resolveMemorySettings,
  reviewPolicyOf,
  skippedFileModel,
  wantsRepoSettings,
  withoutFileModelAndEffort,
  type PathRule,
} from "./repo-settings";
import { settingsContent } from "./init/settings";
import { explicitConfig } from "./test-config";

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);

describe("parseRepoSettings", () => {
  test("reads kind, model and effort; unknown keys are ignored", () => {
    expect(parseRepoSettings("kind: monorepo\nmodel: claude-opus-5-5\neffort: xhigh\nfuture: 1\n")).toEqual({
      kind: "monorepo",
      model: "claude-opus-5-5",
      effort: "xhigh",
    });
  });

  describe("prompt (the repository's own review prompt)", () => {
    test("file and runs; runs defaults to beside", () => {
      expect(parseRepoSettings("prompt:\n  file: docs/review-task.md\n  runs: beside\n").prompt).toEqual({
        file: "docs/review-task.md",
        runs: "beside",
      });
      expect(parseRepoSettings("prompt:\n  file: docs/review-task.md\n").prompt).toEqual({ file: "docs/review-task.md", runs: "beside" });
    });

    test("the path is kept as git spells it, so ./docs//review-task.md finds docs/review-task.md", () => {
      expect(parseRepoSettings("prompt:\n  file: ./docs//review-task.md\n").prompt?.file).toBe("docs/review-task.md");
    });

    test("no prompt key, or one set to nothing, is off", () => {
      expect(parseRepoSettings("effort: high\n")).not.toHaveProperty("prompt");
      expect(parseRepoSettings("prompt:\n")).not.toHaveProperty("prompt");
    });

    test("runs: instead is read", () => {
      expect(parseRepoSettings("prompt:\n  file: a.md\n  runs: instead\n").prompt).toEqual({ file: "a.md", runs: "instead" });
    });

    describe("paths", () => {
      const read = (paths: string, runs = "beside") => parseRepoSettings(`prompt:\n  file: a.md\n  runs: ${runs}\n  paths: ${paths}\n`);

      test("a glob, or a list of globs, scopes a beside prompt", () => {
        expect(read("'docs/**'").prompt).toEqual({ file: "a.md", runs: "beside", paths: ["docs/**"] });
        expect(read("['docs/**', ' src/db/** ']").prompt).toEqual({ file: "a.md", runs: "beside", paths: ["docs/**", "src/db/**"] });
      });

      test.each([["[]"], ["3"], ["['a', 3]"], ["['']"], ["'  '"]])("%s ignores the whole prompt with a notice", (paths) => {
        const settings = read(paths);
        expect(settings).not.toHaveProperty("prompt");
        expect(settings.reviewNotices?.[0]).toContain("prompt.paths must be a glob or a non-empty list of globs");
      });

      test("instead keeps the prompt without the scope and says why", () => {
        const settings = read("'docs/**'", "instead");
        expect(settings.prompt).toEqual({ file: "a.md", runs: "instead" });
        expect(settings.reviewNotices?.[0]).toContain("paths applies only to runs: beside");
      });

      test("no paths key leaves the prompt as it was", () => {
        expect(parseRepoSettings("prompt:\n  file: a.md\n").prompt).not.toHaveProperty("paths");
      });
    });

    test("a role that is neither is ignored with a notice that names both, and the other keys are kept", () => {
      const settings = parseRepoSettings("effort: high\nprompt:\n  file: a.md\n  runs: before\n");
      expect(settings).not.toHaveProperty("prompt");
      expect(settings.effort).toBe("high");
      expect(settings.reviewNotices).toEqual(['.wachiman.yml: prompt.runs must be beside or instead, got "before"; ignored']);
    });

    test.each([
      ["a prompt that is not a mapping", "prompt: a.md\n"],
      ["no file", "prompt:\n  runs: beside\n"],
      ["a file that is not text", "prompt:\n  file: 3\n"],
      ["an absolute path", "prompt:\n  file: /etc/passwd\n"],
      ["a path that leaves the repository", "prompt:\n  file: ../x.md\n"],
      ["a runs that is not a word", "prompt:\n  file: a.md\n  runs: 3\n"],
    ])("%s is ignored with a notice, never an error", (_name, yaml) => {
      const settings = parseRepoSettings(`model: claude-sonnet-5-5\n${yaml}`);
      expect(settings).not.toHaveProperty("prompt");
      expect(settings.model).toBe("claude-sonnet-5-5");
      expect(settings.reviewNotices).toHaveLength(1);
      expect(settings.reviewNotices?.[0]).toContain(".wachiman.yml: prompt");
      expect(settings.reviewNotices?.[0]).toEndWith("; ignored");
    });
  });

  test("an empty file, comments only and keys with no value hold nothing", () => {
    expect(parseRepoSettings("")).toEqual({});
    expect(parseRepoSettings("# model: x\n# effort: high\n")).toEqual({});
    expect(parseRepoSettings("model:\neffort:\n")).toEqual({});
  });

  test("the file `init` writes parses to its kind only: model, effort and paths are commented out", () => {
    expect(parseRepoSettings(settingsContent("single"))).toEqual({ kind: "single" });
  });

  test("the commented-out paths example in the file `init` writes is a valid rule once uncommented", () => {
    const content = settingsContent("single");
    expect(content).toContain("https://claude.dev/blog/solving-code-review-at-anthropic/#the-life-of-a-change");
    const uncommented = content
      .split("\n")
      .map((l) => (/^#\s*(paths:|  - match|    severity|    reason)/.test(l) ? l.replace(/^#\s?/, "") : l))
      .join("\n");
    expect(parseRepoSettings(uncommented).paths).toEqual([
      { match: ".github/workflows/**", severity: "critical", reason: "CI can publish releases and read secrets" },
    ]);
  });

  test.each([
    ["effort: turbo\n", 'effort must be one of low, medium, high, xhigh, max, auto, got "turbo"'],
    ["effort: High\n", 'got "High"'],
    ["effort: 3\n", 'got "3"'],
    ["model: 5\n", "model must be a model name"],
    ["model: [a]\n", "model must be a model name"],
    ["- a\n- b\n", "must be a mapping"],
    ["just text\n", "must be a mapping"],
    ["model: [unclosed\n", "not valid YAML"],
  ])("%p is a usage error that names .wachiman.yml", (content, message) => {
    let error: unknown;
    try {
      parseRepoSettings(content);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain(".wachiman.yml");
    expect((error as Error).message).toContain(message);
  });
});

describe("paths", () => {
  const FILE = [
    "paths:",
    '  - match: ".github/workflows/**"',
    "    severity: critical",
    "    reason: CI can publish releases and read secrets",
    '  - match: "src/billing/**"',
    "    severity: high",
    "    reason: charges customers",
    "    owner: ignored-key",
    "",
  ].join("\n");

  test("reads the entries in file order and ignores unknown keys inside an entry", () => {
    expect(parseRepoSettings(FILE)).toEqual({
      paths: [
        { match: ".github/workflows/**", severity: "critical", reason: "CI can publish releases and read secrets" },
        { match: "src/billing/**", severity: "high", reason: "charges customers" },
      ],
    });
  });

  test("lives next to model and effort", () => {
    expect(parseRepoSettings(`model: claude-opus-5-5\n${FILE}`)).toMatchObject({ model: "claude-opus-5-5", paths: [{}, {}] });
  });

  test("no paths, `paths:` with no value and an empty list hold nothing", () => {
    expect(parseRepoSettings("effort: high\n").paths).toBeUndefined();
    expect(parseRepoSettings("paths:\n").paths).toBeUndefined();
    expect(parseRepoSettings("paths: []\n").paths).toBeUndefined();
  });

  test.each([
    ["paths: x\n", "paths must be a list"],
    ["paths:\n  a: 1\n", "paths must be a list"],
    ["paths:\n  - just text\n", "paths[0] must be a mapping"],
    ["paths:\n  - [a]\n", "paths[0] must be a mapping"],
    ["paths:\n  - severity: high\n    reason: r\n", "paths[0].match must be a glob"],
    ['paths:\n  - match: ""\n    severity: high\n    reason: r\n', "paths[0].match must be a glob"],
    [
      'paths:\n  - match: "a/**"\n    severity: urgent\n    reason: r\n',
      'paths[0].severity must be one of critical, high, medium, got "urgent"',
    ],
    ['paths:\n  - match: "a/**"\n    severity: High\n    reason: r\n', 'got "High"'],
    ['paths:\n  - match: "a/**"\n    severity: high\n', "paths[0].reason must be a non-empty text"],
    ['paths:\n  - match: "a/**"\n    severity: high\n    reason: "  "\n', "paths[0].reason must be a non-empty text"],
    [
      'paths:\n  - match: "a/**"\n    severity: high\n    reason: r\n  - match: "b/**"\n    severity: x\n    reason: r\n',
      'paths[1].severity must be one of critical, high, medium, got "x".',
    ],
  ])("%p is a usage error naming the entry", (content, message) => {
    let error: unknown;
    try {
      parseRepoSettings(content);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain(".wachiman.yml: ");
    expect((error as Error).message).toContain(message);
  });

  test("parsePathRules names the place it was given, for an input file", () => {
    expect(() => parsePathRules([{ match: "a", severity: "x", reason: "r" }], "--input in.json")).toThrow(
      /^--input in\.json: paths\[0\]\.severity/,
    );
  });

  describe("matchPathRule", () => {
    const rules: PathRule[] = [
      { match: "src/**", severity: "medium", reason: "first, medium" },
      { match: "src/billing/**", severity: "critical", reason: "most severe" },
      { match: "src/billing/*.ts", severity: "critical", reason: "later critical" },
      { match: "docs/**", severity: "high", reason: "docs high" },
      { match: "docs/*.md", severity: "high", reason: "tie, later in the file" },
    ];

    test("the most severe match wins, whatever its place in the file", () => {
      expect(matchPathRule("src/billing/charge.ts", rules)?.reason).toBe("most severe");
    });

    test("on a tie the first in the file wins", () => {
      expect(matchPathRule("docs/billing.md", rules)?.reason).toBe("docs high");
    });

    test("a single match is returned as it is; no match, no rules and an empty list are undefined", () => {
      expect(matchPathRule("src/ui/button.ts", rules)?.severity).toBe("medium");
      expect(matchPathRule("README.md", rules)).toBeUndefined();
      expect(matchPathRule("src/a.ts", undefined)).toBeUndefined();
      expect(matchPathRule("src/a.ts", [])).toBeUndefined();
    });

    test("GitHub's null for a file that was not renamed means no old path", () => {
      expect(matchPathRule("src/billing/charge.ts", rules, null)?.reason).toBe("most severe");
      expect(matchPathRule("README.md", rules, null)).toBeUndefined();
    });

    test("a renamed file is matched on both paths; the more severe rule wins, the new name's on a tie", () => {
      const r: PathRule[] = [
        { match: "src/billing/**", severity: "high", reason: "old home" },
        { match: "src/util/**", severity: "medium", reason: "new home" },
        { match: "lib/**", severity: "high", reason: "new tie" },
        { match: "pkg/**", severity: "high", reason: "old tie" },
      ];
      expect(matchPathRule("src/util/charge.ts", r, "src/billing/charge.ts")?.reason).toBe("old home");
      expect(matchPathRule("src/billing/charge.ts", r, "src/util/charge.ts")?.reason).toBe("old home");
      expect(matchPathRule("lib/a.ts", r, "pkg/a.ts")?.reason).toBe("new tie");
      expect(matchPathRule("src/other/a.ts", r, "src/billing/a.ts")?.reason).toBe("old home");
      expect(matchPathRule("src/other/a.ts", r, "src/other/b.ts")).toBeUndefined();
    });

    test("dotted directories match a literal dotted glob", () => {
      expect(
        matchPathRule(".github/workflows/ci.yml", [{ match: ".github/workflows/**", severity: "critical", reason: "r" }])?.severity,
      ).toBe("critical");
    });
  });
});

const warnings: string[] = [];
const opts = () => {
  warnings.length = 0;
  return { where: "the base commit bbbbbbb", warn: (line: string) => void warnings.push(line) };
};

describe("an unknown model on Claude Code", () => {
  test("a known Claude model is applied", () => {
    const config = applyRepoSettings(explicitConfig({}), { model: "claude-haiku-5-5" }, opts());
    expect(config).toMatchObject({ model: "claude-haiku-5-5", modelSource: "file" });
    expect(warnings).toEqual([]);
  });

  test.each(["my-sonnet-proxy", "gpt-6.1-sol", "llama-3"])("%p is skipped with a warning and the default stays", (model) => {
    const config = applyRepoSettings(explicitConfig({}), { model, effort: "low" }, opts());
    expect(config).toMatchObject({ model: "claude-sonnet-5-5", modelSource: "default", effort: "low", effortSource: "file" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`ignored model "${model}" from .wachiman.yml at the base commit bbbbbbb`);
    expect(warnings[0]).toContain("using claude-sonnet-5-5");
  });

  test("an explicit model is untouched and nothing is warned", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_MODEL: "my-proxy" }), { model: "llama-3" }, opts());
    expect(config).toMatchObject({ model: "my-proxy", modelSource: "env" });
    expect(warnings).toEqual([]);
  });

  test("on Codex the file model is applied; its own preflight checks it", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_PROVIDER: "codex" }), { model: "gpt-6.1-sol" }, opts());
    expect(config).toMatchObject({ model: "gpt-6.1-sol" });
    expect(warnings).toEqual([]);
  });

  test("doctor reports the default, with the reason, for the same skipped model", () => {
    expect(effectiveSettings({}, { model: "my-sonnet-proxy" }).model).toMatchObject({ value: "claude-sonnet-5-5", source: "default" });
    expect(effectiveSettings({}, { model: "my-sonnet-proxy" }).model.skipped).toContain("not a Claude model");
    expect(effectiveSettings({}, { model: "claude-opus-5-5" }).model).toEqual({ value: "claude-opus-5-5", source: "file" });
    expect(effectiveSettings({ WACHIMAN_PROVIDER: "codex" }, { model: "gpt-x" }).model).toEqual({ value: "gpt-x", source: "file" });
  });
});

describe("precedence: an explicit value beats the file, the file beats the default", () => {
  const file = { model: "claude-opus-5-5", effort: "low" as const };

  test("nothing explicit: the file's values apply and are marked as from the file", () => {
    const config = applyRepoSettings(explicitConfig({}), file, opts());
    expect(config).toMatchObject({ model: "claude-opus-5-5", modelSource: "file", effort: "low", effortSource: "file" });
    expect(fileSettingsNote(config, "the base commit bbbbbbb")).toBe(
      "model claude-opus-5-5, effort low from .wachiman.yml at the base commit bbbbbbb",
    );
  });

  test("an explicit WACHIMAN_MODEL and WACHIMAN_EFFORT win over the file", () => {
    const config = applyRepoSettings(
      explicitConfig({ WACHIMAN_MODEL: "claude-haiku-5-5", WACHIMAN_EFFORT: "max", WACHIMAN_MODE: "patrol" }),
      file,
      opts(),
    );
    expect(config).toMatchObject({ model: "claude-haiku-5-5", modelSource: "env", effort: "max", effortSource: "env" });
    expect(fileSettingsNote(config, "x")).toBeUndefined();
    expect(wantsRepoSettings(config)).toBe(false);
  });

  test("each setting is decided on its own", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_EFFORT: "medium" }), file, opts());
    expect(config).toMatchObject({ model: "claude-opus-5-5", modelSource: "file", effort: "medium", effortSource: "env" });
  });

  test("an empty workflow input counts as not set, so the file applies", () => {
    const loaded = explicitConfig({ WACHIMAN_MODEL: "", WACHIMAN_EFFORT: "" });
    expect(loaded).toMatchObject({ modelSource: "default", effortSource: "default", model: "claude-sonnet-5-5", effort: "high" });
    expect(applyRepoSettings(loaded, file, opts())).toMatchObject({ model: "claude-opus-5-5", effort: "low" });
  });

  test("a file with no model or effort leaves the defaults, marked as defaults", () => {
    expect(applyRepoSettings(explicitConfig({}), { kind: "single" }, opts())).toMatchObject({
      model: "claude-sonnet-5-5",
      modelSource: "default",
      effort: "high",
      effortSource: "default",
    });
  });

  test("a same-provider specialist follows the file model and effort unless it set its own", () => {
    const local = (env: Record<string, string>) => loadConfig(env, () => {}, { local: true });
    const inherited = applyRepoSettings(local({ WACHIMAN_PROVIDER: "claude-code", WACHIMAN_SQUAD_SPECIALIST_EFFORT: "low" }), file, opts());
    expect(inherited).toMatchObject({ model: "claude-opus-5-5", effort: "low" });
    expect(inherited.squadSpecialist).toEqual({ provider: "claude-code", model: "claude-opus-5-5", effort: "low" });
    const followsEffort = applyRepoSettings(local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "claude-code" }), file, opts());
    expect(followsEffort.squadSpecialist).toEqual({ provider: "claude-code", model: "claude-opus-5-5", effort: "low" });
    const explicit = applyRepoSettings(
      local({
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "claude-code",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-haiku-5-5",
        WACHIMAN_SQUAD_SPECIALIST_EFFORT: "high",
      }),
      file,
      opts(),
    );
    expect(explicit.squadSpecialist).toEqual({ provider: "claude-code", model: "claude-haiku-5-5", effort: "high" });
    const cross = applyRepoSettings(local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex" }), file, opts());
    expect(cross.squadSpecialist).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "low" });
    const crossExplicit = applyRepoSettings(
      local({ WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex", WACHIMAN_SQUAD_SPECIALIST_EFFORT: "high" }),
      file,
      opts(),
    );
    expect(crossExplicit.squadSpecialist?.effort).toBe("high");
  });

  test("doctor's view of the same rule", () => {
    expect(effectiveSettings({}, file)).toEqual({
      model: { value: "claude-opus-5-5", source: "file" },
      effort: { value: "low", source: "file" },
    });
    expect(effectiveSettings({ WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "max" }, file)).toEqual({
      model: { value: "m", source: "env" },
      effort: { value: "max", source: "env" },
    });
    expect(effectiveSettings({ WACHIMAN_MODEL: "" }, undefined)).toEqual({
      model: { value: "claude-sonnet-5-5", source: "default" },
      effort: { value: "high", source: "default" },
    });
    expect(effectiveSettings({ WACHIMAN_PROVIDER: "codex" }, undefined).model).toEqual({ value: "gpt-6.1-sol", source: "default" });
  });
});

/** A `gh` that knows the pull request's base and head and each one's `.wachiman.yml`; it records every contents ref asked for. */
function fakeGh(files: { base?: string; head?: string }) {
  const refs: string[] = [];
  let calls = 0;
  const gh: GhFn = (args) => {
    calls++;
    const path = args[1];
    if (path === "repos/o/r/pulls/5") return `${BASE}\n`;
    const m = /^repos\/o\/r\/contents\/\.wachiman\.yml\?ref=([0-9a-f]{40})$/.exec(path);
    if (!m) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    refs.push(m[1]);
    const content = m[1] === BASE ? files.base : m[1] === HEAD ? files.head : undefined;
    if (content === undefined) throw new GhError("gh api failed: HTTP 404", 404, "Not Found");
    return JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") });
  };
  return { gh, refs, calls: () => calls };
}

describe("verifier_model (ADR 0049: env, then the base commit's file, then the default)", () => {
  test("parsed like model: trimmed, empty is not set, a non-text value is a usage error naming the file", () => {
    expect(parseRepoSettings("verifier_model:  claude-sonnet-5-5 \n").verifierModel).toBe("claude-sonnet-5-5");
    expect(parseRepoSettings("verifier_model:\n")).toEqual({});
    expect(() => parseRepoSettings("verifier_model: 5\n")).toThrow(/\.wachiman\.yml: verifier_model must be a model name/);
    expect(() => parseRepoSettings("verifier_model: ''\n")).toThrow(UsageError);
  });

  test("the file supplies it where nothing explicit did, and the note names it", () => {
    const config = applyRepoSettings(loadConfig({ WACHIMAN_VERIFY: "1" }), { verifierModel: "claude-sonnet-5-5" }, opts());
    expect(config).toMatchObject({ verifierModel: "claude-sonnet-5-5", verifierModelSource: "file", model: "claude-sonnet-5-5" });
    expect(fileSettingsNote(config, "the base commit bbbbbbb")).toBe(
      "verifier_model claude-sonnet-5-5 from .wachiman.yml at the base commit bbbbbbb",
    );
  });

  test("WACHIMAN_VERIFIER_MODEL wins over the file, and an empty one counts as not set", () => {
    const explicit = applyRepoSettings(
      loadConfig({ WACHIMAN_VERIFY: "1", WACHIMAN_VERIFIER_MODEL: "claude-haiku-5-5" }),
      { verifierModel: "claude-sonnet-5-5" },
      opts(),
    );
    expect(explicit).toMatchObject({ verifierModel: "claude-haiku-5-5", verifierModelSource: "env" });
    expect(fileSettingsNote(explicit, "x")).toBeUndefined();
    const empty = applyRepoSettings(loadConfig({ WACHIMAN_VERIFIER_MODEL: "" }), { verifierModel: "claude-sonnet-5-5" }, opts());
    expect(empty).toMatchObject({ verifierModel: "claude-sonnet-5-5", verifierModelSource: "file" });
  });

  test("with no file value the default stays, marked as the default", () => {
    expect(applyRepoSettings(loadConfig({}), { model: "claude-opus-5-5" }, opts())).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
    });
  });

  test("checks verifier_model against the configured verifier provider, not the primary one", () => {
    const config = applyRepoSettings(
      loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "claude-code" }, () => {}, { local: true }),
      { verifierModel: "claude-opus-5-5" },
      opts(),
    );
    expect(config).toMatchObject({ verifierModel: "claude-opus-5-5", verifierModelSource: "file" });
    expect(warnings).toEqual([]);
  });

  test("on Claude Code a model Wachiman does not know as Claude is skipped with a warning", () => {
    const config = applyRepoSettings(loadConfig({}), { verifierModel: "llama-3" }, opts());
    expect(config).toMatchObject({ verifierModel: "claude-sonnet-5-5", verifierModelSource: "default" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ignored verifier_model "llama-3" from .wachiman.yml');
  });

  test("the file is read for it only when verification is on", () => {
    expect(wantsRepoSettings({ ...explicitConfig({ WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "low", WACHIMAN_MODE: "patrol" }) })).toBe(false);
    expect(
      wantsRepoSettings(explicitConfig({ WACHIMAN_VERIFY: "1", WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "low", WACHIMAN_MODE: "patrol" })),
    ).toBe(true);
    // The same config with verification off must not ask for the file: only `verifierModelSource` made the line above true.
    expect(
      wantsRepoSettings(explicitConfig({ WACHIMAN_VERIFY: "0", WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "low", WACHIMAN_MODE: "patrol" })),
    ).toBe(false);
    expect(
      wantsRepoSettings(
        loadConfig({
          WACHIMAN_VERIFY: "1",
          WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5",
          WACHIMAN_MODEL: "m",
          WACHIMAN_EFFORT: "low",
          WACHIMAN_MODE: "patrol",
          WACHIMAN_CONTEXT_GRAPH: "0",
        }),
      ),
    ).toBe(false);
  });

  test("in Actions it comes from the base commit, never the head", () => {
    const { gh } = fakeGh({
      base: "verifier_model: claude-sonnet-5-5\n",
      head: "verifier_model: claude-opus-5-5\n",
    });
    const config = withBaseSettings(
      loadConfig({ WACHIMAN_VERIFY: "1", WACHIMAN_MODEL: "claude-haiku-5-5", WACHIMAN_EFFORT: "low", WACHIMAN_MODE: "patrol" }),
      gh,
      "o/r",
      5,
      () => {},
    );
    expect(config).toMatchObject({ verifierModel: "claude-sonnet-5-5", verifierModelSource: "file" });
  });
});

describe("a refused file model", () => {
  test("keeps the file's verifier_model, which is checked on its own", () => {
    const routed = loadConfig({ WACHIMAN_VERIFY: "1" });
    const applied = {
      ...routed,
      model: "claude-haiku-5-5",
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "file" as const,
    };
    expect(withoutFileModelAndEffort(routed, applied)).toMatchObject({
      model: routed.model,
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "file",
    });
  });
});

describe("the Actions read: the base commit, never the head", () => {
  test("a pull request that edits effort is reviewed under the base's value", () => {
    const { gh, refs } = fakeGh({ base: "effort: low\nmodel: claude-opus-5-5\n", head: "effort: max\nmodel: claude-opus-5-5\n" });
    const logs: string[] = [];
    const config = withBaseSettings(explicitConfig({}), gh, "o/r", 5, (l) => logs.push(l));
    expect(config).toMatchObject({ effort: "low", effortSource: "file", model: "claude-opus-5-5" });
    expect(refs).toEqual([BASE]);
    expect(logs).toEqual([`settings: model claude-opus-5-5, effort low from .wachiman.yml at the base commit ${BASE.slice(0, 7)}`]);
  });

  test("a base file that picks Opus turns the five-questions default on; Sonnet leaves it off", () => {
    const opus = withBaseSettings(loadConfig({}), fakeGh({ base: "model: claude-opus-5-5\n" }).gh, "o/r", 5, () => {});
    expect(opus).toMatchObject({
      model: "claude-opus-5-5",
      expOneReader: true,
      expFinder: true,
      adaptiveSquad: false,
      batchLines: 5000,
      batchChars: 400000,
      batchBudgetUsd: 5,
      maxTurns: 80,
      callTimeoutS: 1500,
    });
    const sonnet = withBaseSettings(loadConfig({}), fakeGh({ base: "model: claude-sonnet-5-5\n" }).gh, "o/r", 5, () => {});
    expect(sonnet).toMatchObject({
      model: "claude-sonnet-5-5",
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

  test("a file that exists only in the head is ignored: the base has none", () => {
    const { gh, refs } = fakeGh({ head: "effort: max\n" });
    const logs: string[] = [];
    const config = withBaseSettings(explicitConfig({}), gh, "o/r", 5, (l) => logs.push(l));
    expect(config).toMatchObject({ effort: "high", effortSource: "default", model: "claude-sonnet-5-5", modelSource: "default" });
    expect(refs).toEqual([BASE]);
    expect(logs).toEqual([]);
  });

  test("an explicit model, effort, mode and ranker win, and then nothing is read at all", () => {
    const { gh, calls } = fakeGh({ base: "effort: low\nmodel: claude-opus-5-5\n" });
    const config = withBaseSettings(
      explicitConfig({ WACHIMAN_MODEL: "claude-haiku-5-5", WACHIMAN_EFFORT: "max", WACHIMAN_MODE: "patrol", WACHIMAN_RANKER: "off" }),
      gh,
      "o/r",
      5,
      () => {},
    );
    expect(config).toMatchObject({ model: "claude-haiku-5-5", effort: "max" });
    expect(calls()).toBe(0);
  });

  test("an explicit effort with no model: the file still supplies the model", () => {
    const { gh } = fakeGh({ base: "effort: low\nmodel: claude-opus-5-5\n" });
    expect(withBaseSettings(explicitConfig({ WACHIMAN_EFFORT: "max" }), gh, "o/r", 5, () => {})).toMatchObject({
      model: "claude-opus-5-5",
      effort: "max",
      effortSource: "env",
    });
  });

  test("an invalid effort at the base is ignored with a warning naming the file and the value; the run continues on the defaults", () => {
    const { gh } = fakeGh({ base: "effort: turbo\n" });
    const warnings: string[] = [];
    const config = withBaseSettings(
      explicitConfig({}),
      gh,
      "o/r",
      5,
      () => {},
      (line) => warnings.push(line),
    );
    expect(config).toMatchObject({ effort: "high", effortSource: "default", modelSource: "default" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^ignored \.wachiman\.yml at the base commit [0-9a-f]{7}: .*effort must be one of .*got "turbo"; using defaults$/,
    );
  });

  test("unparseable YAML at the base is ignored with a warning, and an explicit value still applies", () => {
    const { gh } = fakeGh({ base: "model: [unclosed\n" });
    const warnings: string[] = [];
    const config = withBaseSettings(
      explicitConfig({ WACHIMAN_EFFORT: "max" }),
      gh,
      "o/r",
      5,
      () => {},
      (line) => warnings.push(line),
    );
    expect(config).toMatchObject({ effort: "max", effortSource: "env", modelSource: "default" });
    expect(warnings[0]).toContain("ignored .wachiman.yml at the base commit");
    expect(warnings[0]).toContain("is not valid YAML");
  });

  test("a GitHub error other than 404 stops the run instead of falling back to the defaults", () => {
    const gh: GhFn = (args) => {
      if (args[1] === "repos/o/r/pulls/5") return BASE;
      throw new GhError("gh api failed: HTTP 502", 502, "Bad Gateway");
    };
    expect(() => withBaseSettings(explicitConfig({}), gh, "o/r", 5, () => {})).toThrow(GhError);
  });

  test("a file too large for the contents API is a usage error", () => {
    const gh: GhFn = () => JSON.stringify({ type: "file", encoding: "none", content: "" });
    expect(() => readBaseSettings(gh, "o/r", BASE)).toThrow(/too large/);
  });
});

describe("the review key (repository-settings opt-in rule, defaults on since v2.0.0)", () => {
  const parse = (yaml: string) => parseRepoSettings(yaml);
  const DEFAULTS = { siblingConventions: true, rewrittenAssertions: true, lockfileCheck: true } as const;

  test("absent: nothing is set, and the policy is the defaults", () => {
    expect(parse("effort: low\n").review).toBeUndefined();
    expect(reviewPolicyOf(parse("effort: low\n"), () => {})).toEqual(DEFAULTS);
    expect(reviewPolicyOf(undefined, () => {})).toEqual(DEFAULTS);
    expect(reviewPolicyOf(parse(""), () => {})).toEqual(DEFAULTS);
  });

  test("comments_point_to_docs stays off until the file says true", () => {
    const settings = parse("review:\n  comments_point_to_docs: true\n");
    expect(settings.review).toEqual({ commentsPointToDocs: true });
    expect(reviewPolicyOf(settings, () => {})).toEqual({ ...DEFAULTS, commentsPointToDocs: true });
  });

  test("sibling_conventions: false turns the sibling rule off, and true or absent leaves it on", () => {
    const on = parse("review:\n  sibling_conventions: true\n");
    expect(on.review).toEqual({ siblingConventions: true });
    expect(reviewPolicyOf(on, () => {})).toEqual(DEFAULTS);
    const off = parse("review:\n  sibling_conventions: false\n");
    expect(reviewPolicyOf(off, () => {})).toEqual({ rewrittenAssertions: true, lockfileCheck: true });
    const bad = parse("review:\n  sibling_conventions: yes please\n");
    expect(bad.reviewNotices![0]).toContain(".wachiman.yml: review.sibling_conventions must be true or false, got ");
    expect(bad.reviewNotices![0]).toContain("using true");
    expect(reviewPolicyOf(bad, () => {})).toEqual(DEFAULTS);
  });

  test("false comments_point_to_docs is the same as absent for the policy", () => {
    const settings = parse("review:\n  comments_point_to_docs: false\n");
    expect(settings.review).toEqual({ commentsPointToDocs: false });
    expect(reviewPolicyOf(settings, () => {})).toEqual(DEFAULTS);
  });

  test("an empty value counts as not set", () => {
    expect(parse("review:\n  comments_point_to_docs:\n").review).toBeUndefined();
    expect(parse("review:\n").review).toBeUndefined();
  });

  test("a value that is not a boolean is ignored with a notice, never an error, and the default applies", () => {
    for (const value of ['"true"', "1", "yes please", "[true]"]) {
      const settings = parse(`effort: low\nreview:\n  comments_point_to_docs: ${value}\n`);
      expect(settings.effort).toBe("low");
      expect(settings.review).toBeUndefined();
      expect(settings.reviewNotices).toHaveLength(1);
      expect(settings.reviewNotices![0]).toContain(".wachiman.yml: review.comments_point_to_docs must be true or false, got ");
      expect(settings.reviewNotices![0]).toContain("using false");
      const warnings: string[] = [];
      expect(reviewPolicyOf(settings, (l) => warnings.push(l))).toEqual(DEFAULTS);
      expect(warnings).toEqual(settings.reviewNotices!);
    }
  });

  test("lockfile_check: false turns the check off, independent of the comment rule", () => {
    const settings = parse("review:\n  lockfile_check: false\n");
    expect(settings.review).toEqual({ lockfileCheck: false });
    expect(reviewPolicyOf(settings, () => {})).toEqual({ siblingConventions: true, rewrittenAssertions: true });
    const both = parse("review:\n  comments_point_to_docs: true\n  lockfile_check: true\n");
    expect(reviewPolicyOf(both, () => {})).toEqual({ ...DEFAULTS, commentsPointToDocs: true });
  });

  test("the lockfile check is on when true, empty, absent or unreadable", () => {
    expect(reviewPolicyOf(parse("review:\n  lockfile_check: true\n"), () => {})).toEqual(DEFAULTS);
    expect(parse("review:\n  lockfile_check:\n").review).toBeUndefined();
    const warnings: string[] = [];
    const settings = parse("review:\n  lockfile_check: yes please\n");
    expect(reviewPolicyOf(settings, (l) => warnings.push(l))).toEqual(DEFAULTS);
    expect(warnings[0]).toContain(".wachiman.yml: review.lockfile_check must be true or false, got ");
  });

  test("linguist_exclude is off when absent, false, empty or unreadable, and on only when true", () => {
    expect(reviewPolicyOf(parse(""), () => {})).toEqual(DEFAULTS);
    expect(reviewPolicyOf(parse("review:\n  linguist_exclude: false\n"), () => {})).toEqual(DEFAULTS);
    expect(parse("review:\n  linguist_exclude:\n").review).toBeUndefined();
    const warnings: string[] = [];
    expect(reviewPolicyOf(parse("review:\n  linguist_exclude: yes\n"), (l) => warnings.push(l))).toEqual(DEFAULTS);
    expect(warnings[0]).toContain(".wachiman.yml: review.linguist_exclude must be true or false, got ");
    const on = parse("review:\n  linguist_exclude: true\n");
    expect(on.review).toEqual({ linguistExclude: true });
    expect(reviewPolicyOf(on, () => {})).toEqual({ ...DEFAULTS, linguistExclude: true });
  });

  test("a review that is not a mapping is ignored with a notice", () => {
    for (const yaml of ["review: true\n", "review: [a]\n"]) {
      const settings = parse(yaml);
      expect(settings.review).toBeUndefined();
      expect(settings.reviewNotices).toEqual([".wachiman.yml: review must be a mapping of settings; ignored"]);
    }
  });

  test("adr_dir takes a directory or a list, and is read whatever the other keys say", () => {
    const one = parse("review:\n  adr_dir: docs/decisions\n");
    expect(one.review).toEqual({ adrDirs: ["docs/decisions"] });
    expect(reviewPolicyOf(one, () => {})).toEqual({ ...DEFAULTS, adrDirs: ["docs/decisions"] });
    const many = parse("review:\n  adr_dir:\n    - ./docs/decisions/\n    - packages/api/adr\n    - docs/decisions\n");
    expect(many.review).toEqual({ adrDirs: ["docs/decisions", "packages/api/adr"] });
    expect(many.reviewNotices).toBeUndefined();
  });

  test("adr_dir absent, or spelling out the default, leaves the policy as it was", () => {
    expect(reviewPolicyOf(parse("review:\n  lockfile_check: true\n"), () => {})).toEqual(DEFAULTS);
    for (const yaml of ["review:\n  adr_dir: docs/adr\n", "review:\n  adr_dir: docs/adr/\n", "review:\n  adr_dir: [docs/adr]\n"]) {
      const settings = parse(yaml);
      expect(settings.review).toBeUndefined();
      expect(reviewPolicyOf(settings, () => {})).toEqual(DEFAULTS);
    }
  });

  test("adr_dir that is not a directory of the repository is a notice, and the default applies", () => {
    for (const bad of ["/etc", "../outside", "docs/../../x", "docs/sub/../decisions", "''", "'.'", "[]", "[docs/x, 3]", "7", "true"]) {
      const settings = parse(`review:\n  adr_dir: ${bad}\n`);
      expect(settings.review).toBeUndefined();
      expect(settings.reviewNotices![0]).toContain(".wachiman.yml: review.adr_dir must be a directory of the repository");
      expect(settings.reviewNotices![0]).toContain("using docs/adr");
      expect(reviewPolicyOf(settings, () => {})).toEqual(DEFAULTS);
    }
  });

  test("rewritten_assertions follows the same rules: false is off, true or absent is on, a bad value is a notice", () => {
    const on = parse("review:\n  rewritten_assertions: true\n");
    expect(on.review).toEqual({ rewrittenAssertions: true });
    expect(reviewPolicyOf(on, () => {})).toEqual(DEFAULTS);
    expect(reviewPolicyOf(parse("review:\n  rewritten_assertions: false\n"), () => {})).toEqual({
      siblingConventions: true,
      lockfileCheck: true,
    });
    const bad = parse("review:\n  rewritten_assertions: yes please\n");
    expect(bad.review).toBeUndefined();
    expect(bad.reviewNotices![0]).toContain(".wachiman.yml: review.rewritten_assertions must be true or false, got ");
    expect(reviewPolicyOf(bad, () => {})).toEqual(DEFAULTS);
  });

  test("unknown keys inside review are ignored", () => {
    expect(parse("review:\n  something_else: true\n").review).toBeUndefined();
  });

  test("the paths and the comment rule travel together in one policy", () => {
    const settings = parse('paths:\n  - match: "a/**"\n    severity: high\n    reason: r\nreview:\n  comments_point_to_docs: true\n');
    expect(reviewPolicyOf(settings, () => {})).toEqual({
      pathRules: [{ match: "a/**", severity: "high", reason: "r" }],
      commentsPointToDocs: true,
      ...DEFAULTS,
    });
  });
});

describe("the memory key", () => {
  test("defaults are 2, 150, 400 and 90 when nothing is set", () => {
    expect(resolveMemorySettings(undefined)).toEqual({
      settings: { minEvidence: 2, maxIndexLines: 150, maxLoadedLines: 400, archiveAfterDays: 90 },
      notices: [],
    });
    expect(parseRepoSettings("model: x\n")).toEqual({ model: "x" });
  });

  test("valid values override the defaults one by one", () => {
    const parsed = parseRepoSettings("memory:\n  min_evidence: 3\n  max_loaded_lines: 600\n");
    expect(parsed.memory).toEqual({ minEvidence: 3, maxLoadedLines: 600 });
    expect(resolveMemorySettings(parsed).settings).toEqual({
      minEvidence: 3,
      maxIndexLines: 150,
      maxLoadedLines: 600,
      archiveAfterDays: 90,
    });
  });

  test.each([["0"], ["-5"], ["2.5"], ['"many"'], ["true"], ["[1]"]])(
    "a value of %s is ignored with a notice and the default applies",
    (value) => {
      const parsed = parseRepoSettings(`memory:\n  max_index_lines: ${value}\n  archive_after_days: 30\n`);
      expect(parsed.memory).toEqual({ archiveAfterDays: 30 });
      expect(parsed.memoryNotices).toHaveLength(1);
      expect(parsed.memoryNotices![0]).toContain("memory.max_index_lines must be a positive whole number");
      expect(resolveMemorySettings(parsed).settings.maxIndexLines).toBe(150);
    },
  );

  test("a memory key that is not a mapping is ignored with a notice", () => {
    const parsed = parseRepoSettings("memory: 5\n");
    expect(parsed.memory).toBeUndefined();
    expect(parsed.memoryNotices![0]).toContain("memory must be a mapping");
  });

  test("max_loaded_lines is clamped to 1000 with a notice", () => {
    const resolved = resolveMemorySettings(parseRepoSettings("memory:\n  max_loaded_lines: 50000\n"));
    expect(resolved.settings.maxLoadedLines).toBe(1000);
    expect(resolved.notices).toHaveLength(1);
    expect(resolved.notices[0]).toContain("above the limit");
  });
});

describe("the notice for a repository with no .wachiman.yml", () => {
  test("the file is missing only when the base has none; an empty file or one of comments is present", () => {
    expect(settingsFileMissing(fakeGh({ head: "effort: max\n" }).gh, "o/r", 5)).toBe(true);
    expect(settingsFileMissing(fakeGh({ base: "effort: low\n" }).gh, "o/r", 5)).toBe(false);
    expect(settingsFileMissing(fakeGh({ base: "" }).gh, "o/r", 5)).toBe(false);
    expect(settingsFileMissing(fakeGh({ base: "# nothing yet\n" }).gh, "o/r", 5)).toBe(false);
  });

  test("withBaseSettings reports a missing file without a second read, and not for an empty or commented one", () => {
    const seen = (files: { base?: string }) => {
      let missing = 0;
      const { gh, calls } = fakeGh(files);
      withBaseSettings(
        explicitConfig({}),
        gh,
        "o/r",
        5,
        () => {},
        () => {},
        () => void missing++,
      );
      return { missing, calls: calls() };
    };
    expect(seen({})).toEqual({ missing: 1, calls: 2 });
    expect(seen({ base: "" }).missing).toBe(0);
    expect(seen({ base: "# nothing yet\n" }).missing).toBe(0);
    expect(seen({ base: "effort: low\n" }).missing).toBe(0);
  });

  test("a GitHub error is not a missing file: no notice, no failure", () => {
    const gh: GhFn = () => {
      throw new GhError("gh api failed: HTTP 502", 502, "Bad Gateway");
    };
    expect(settingsFileMissing(gh, "o/r", 5)).toBe(false);
  });

  test("the notice names the file, what is off and the reference page, on one line", () => {
    const notice = missingSettingsNotice("the base commit");
    expect(notice).toContain("No .wachiman.yml at the base commit");
    expect(notice).toContain("docs/configuration.md#the-settings-file-wachimanyml");
    expect(notice).not.toContain("\n");
    // The wording follows where the file was read.
    expect(missingSettingsNotice("the merge-base abc1234")).toContain("at the merge-base abc1234:");
  });

  test("the review comment never carries it: the engine and the formats do not reference it", async () => {
    for (const file of ["./engine.ts", "./formats.ts"]) {
      expect(await Bun.file(new URL(file, import.meta.url)).text()).not.toContain("missingSettingsNotice");
    }
  });
});

describe("the review mode", () => {
  const warnings: string[] = [];
  beforeEach(() => void (warnings.length = 0));
  const where = () => ({ where: "the base commit bbbbbbb", warn: (line: string) => void warnings.push(line) });

  test("the file's mode is read; the retired words read as patrol with a notice, and an unknown one is ignored with a notice instead of an error", () => {
    expect(parseRepoSettings("mode: Patrol\n")).toEqual({ mode: "patrol" });
    const retired = parseRepoSettings("mode: detective\n");
    expect(retired.mode).toBe("patrol");
    expect(retired.modeNotice).toContain("`detective` is retired");
    expect(parseRepoSettings("mode: patrol-v2\n").modeNotice).toContain("`patrol-v2` is now `patrol`");
    const bad = parseRepoSettings("effort: low\nmode: squad\n");
    expect(bad.effort).toBe("low");
    expect(bad.mode).toBeUndefined();
    expect(bad.modeNotice).toContain('mode must be one of patrol, got "squad"');
    expect(parseRepoSettings("mode: 3\n").modeNotice).toContain("got 3");
  });

  test("the file beats the default, and the environment beats the file", () => {
    expect(explicitConfig({}).mode).toBe("patrol");
    const fromFile = applyRepoSettings(explicitConfig({}), { mode: "patrol" }, where());
    expect(fromFile).toMatchObject({ mode: "patrol", modeSource: "file" });
    expect(fileSettingsNote(fromFile, "the base commit bbbbbbb")).toBe("mode patrol from .wachiman.yml at the base commit bbbbbbb");
    const fromEnv = applyRepoSettings(explicitConfig({ WACHIMAN_MODE: "patrol" }), { mode: "patrol" }, where());
    expect(fromEnv).toMatchObject({ mode: "patrol", modeSource: "env" });
  });

  test("an unknown file mode warns once and the run stays on patrol; an environment mode hides the warning", () => {
    const config = applyRepoSettings(explicitConfig({}), { modeNotice: "bad mode" }, where());
    expect(config).toMatchObject({ mode: "patrol", modeSource: "default" });
    expect(warnings).toEqual(["bad mode (read at the base commit bbbbbbb)"]);
    warnings.length = 0;
    applyRepoSettings(explicitConfig({ WACHIMAN_MODE: "patrol" }), { modeNotice: "bad mode" }, where());
    expect(warnings).toEqual([]);
  });

  test("a retired mode in the file warns once when the file decides, and stays quiet when the environment decides", () => {
    applyRepoSettings(explicitConfig({}), { mode: "patrol", modeNotice: "`detective` is retired" }, where());
    expect(warnings).toEqual(["`detective` is retired (read at the base commit bbbbbbb)"]);
    warnings.length = 0;
    applyRepoSettings(explicitConfig({ WACHIMAN_MODE: "patrol" }), { mode: "patrol", modeNotice: "`detective` is retired" }, where());
    expect(warnings).toEqual([]);
  });

  test("the base commit decides: a head that sets a mode changes nothing", () => {
    const { gh, refs } = fakeGh({ head: "mode: detective\n", base: "mode: patrol\n" });
    expect(withBaseSettings(explicitConfig({}), gh, "o/r", 5, () => {})).toMatchObject({ mode: "patrol" });
    expect(refs).toEqual([BASE]);
    const retired = fakeGh({ base: "mode: detective\n" });
    expect(withBaseSettings(explicitConfig({}), retired.gh, "o/r", 5, () => {})).toMatchObject({ mode: "patrol", modeSource: "file" });
  });

  test("a file is read for the mode alone when the model and the effort are explicit", () => {
    expect(wantsRepoSettings(explicitConfig({ WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "max" }))).toBe(true);
    expect(
      wantsRepoSettings(
        explicitConfig({ WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "max", WACHIMAN_MODE: "patrol", WACHIMAN_CONTEXT_GRAPH: "1" }),
      ),
    ).toBe(false);
  });
});

describe("context_graph (docs/features/context-graph.md)", () => {
  test("true and false are read; absent, empty or a non-boolean is not set", () => {
    expect(parseRepoSettings("context_graph: false\n").contextGraph).toBe(false);
    expect(parseRepoSettings("context_graph: true\n").contextGraph).toBe(true);
    expect(parseRepoSettings("effort: high\n")).not.toHaveProperty("contextGraph");
    expect(parseRepoSettings("context_graph:\n")).not.toHaveProperty("contextGraph");
    const bad = parseRepoSettings("effort: high\ncontext_graph: maybe\n");
    expect(bad).not.toHaveProperty("contextGraph");
    expect(bad.effort).toBe("high");
    expect(bad.contextGraphNotice).toBe('.wachiman.yml: context_graph must be true or false, got "maybe"; the context graph is on');
  });

  test("the file turns it off where nothing explicit set it, and the note says so", () => {
    const config = applyRepoSettings(loadConfig({}), { contextGraph: false }, opts());
    expect(config).toMatchObject({ contextGraph: false, contextGraphSource: "file" });
    expect(fileSettingsNote(config, "the base commit bbbbbbb")).toBe("context_graph false from .wachiman.yml at the base commit bbbbbbb");
  });

  test("the environment wins over the file in both directions", () => {
    expect(applyRepoSettings(loadConfig({ WACHIMAN_CONTEXT_GRAPH: "1" }), { contextGraph: false }, opts())).toMatchObject({
      contextGraph: true,
      contextGraphSource: "env",
    });
    expect(applyRepoSettings(loadConfig({ WACHIMAN_CONTEXT_GRAPH: "0" }), { contextGraph: true }, opts())).toMatchObject({
      contextGraph: false,
      contextGraphSource: "env",
    });
  });

  test("a bad value warns once and the default stays on", () => {
    const config = applyRepoSettings(loadConfig({}), parseRepoSettings("context_graph: maybe\n"), opts());
    expect(config).toMatchObject({ contextGraph: true, contextGraphSource: "default" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("context_graph must be true or false");
  });

  test("an Actions run reads it from the base commit", () => {
    const { gh } = fakeGh({ base: "context_graph: false\n", head: "context_graph: true\n" });
    expect(withBaseSettings(loadConfig({}), gh, "o/r", 5, () => {})).toMatchObject({ contextGraph: false, contextGraphSource: "file" });
  });

  test("a file is read for it alone when model, effort and mode are explicit", () => {
    const explicit = { WACHIMAN_MODEL: "m", WACHIMAN_EFFORT: "max", WACHIMAN_MODE: "patrol" };
    // `explicitConfig` pins the graph, so the pin is lifted to leave the graph at its default.
    expect(wantsRepoSettings(explicitConfig({ ...explicit, WACHIMAN_CONTEXT_GRAPH: undefined }))).toBe(true);
    expect(wantsRepoSettings(explicitConfig({ ...explicit, WACHIMAN_CONTEXT_GRAPH: "0" }))).toBe(false);
  });
});

describe("effort: auto in .wachiman.yml", () => {
  test("is accepted by the parser", () => {
    expect(parseRepoSettings("effort: auto\n").effort).toBe("auto");
  });

  test("a local run applies it: the provisional effort, the auto flag and the file as its source", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_PROVIDER: "claude-code" }), { effort: "auto" }, { ...opts(), local: true });
    expect(config).toMatchObject({ effort: "medium", effortSource: "file", effortAuto: true });
    expect(warnings).toEqual([]);
  });

  test("outside a local run it is ignored with a warning and the effort stays as it was", () => {
    const config = applyRepoSettings(explicitConfig({}), { effort: "auto" }, opts());
    expect(config).toMatchObject({ effort: "high", effortSource: "default" });
    expect(config.effortAuto).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("resolved by wachiman local only");
  });

  test("an effort from the environment wins over the file", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_EFFORT: "low" }), { effort: "auto" }, { ...opts(), local: true });
    expect(config).toMatchObject({ effort: "low", effortSource: "env" });
    expect(config.effortAuto).toBeUndefined();
  });

  test("a concrete file effort replaces an auto the Codex default had turned on", () => {
    const config = applyRepoSettings(explicitConfig({ WACHIMAN_PROVIDER: "codex" }), { effort: "high" }, { ...opts(), local: true });
    expect(config).toMatchObject({ effort: "high", effortSource: "file" });
    expect(config.effortAuto).toBeUndefined();
  });

  test("a concrete file effort overrides the Antigravity high default", () => {
    const config = applyRepoSettings(
      explicitConfig({ WACHIMAN_PROVIDER: "antigravity" }),
      { effort: "medium" },
      { ...opts(), local: true },
    );
    expect(config).toMatchObject({ effort: "medium", effortSource: "file" });
    expect(config.effortAuto).toBeUndefined();
  });

  test("Antigravity skips Claude and Codex models from .wachiman.yml and keeps its Gemini defaults", () => {
    const base = loadConfig({ WACHIMAN_PROVIDER: "antigravity" }, () => {}, { local: true });
    for (const bad of ["claude-opus-5-5", "sonnet", "gpt-6.1-sol", "o3"]) {
      warnings.length = 0;
      const config = applyRepoSettings(base, { model: bad, verifierModel: bad }, { ...opts(), local: true });
      expect(config).toMatchObject({
        model: "gemini-4-neon",
        modelSource: "default",
        verifierModel: "gemini-4-neon",
        verifierModelSource: "default",
      });
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("not a Gemini model");
    }
    warnings.length = 0;
    const gemini = applyRepoSettings(base, { model: "gemini-4-hydrogen", verifierModel: "gemini-4-carbon" }, { ...opts(), local: true });
    expect(gemini).toMatchObject({
      model: "gemini-4-hydrogen",
      modelSource: "file",
      verifierModel: "gemini-4-carbon",
      verifierModelSource: "file",
    });
    expect(warnings).toEqual([]);
  });

  test("OpenCode skips non-OpenCode models from .wachiman.yml and keeps its OpenCode Go defaults", () => {
    expect(isKnownOpencodeModel("opencode-go/deepseek-v4.1-flash")).toBe(true);
    expect(isKnownOpencodeModel("opencode-go/new-model")).toBe(true);
    expect(isKnownOpencodeModel("opencode/some-model")).toBe(true);
    expect(isKnownOpencodeModel("deepseek-v4.1-flash")).toBe(true);
    expect(isKnownOpencodeModel("opencode-go/deepseek-v4.1-flash#high")).toBe(true);
    expect(isKnownOpencodeModel("claude-sonnet-5-5")).toBe(false);
    expect(isKnownOpencodeModel("claude-haiku-5-5")).toBe(false);
    expect(isKnownOpencodeModel("gpt-6-luna")).toBe(false);
    expect(isKnownOpencodeModel("opencode-go/claude-haiku-5-5")).toBe(true);
    expect(isKnownOpencodeModel("gpt-6.1-sol")).toBe(false);
    expect(isKnownOpencodeModel("gemini-4-neon")).toBe(false);
    expect(skippedFileModel("opencode", "claude-sonnet-5-5")).toBe(
      "not an OpenCode model Wachiman knows (use opencode-go/<model> or a known OpenCode Go model)",
    );
    expect(skippedFileModel("opencode", "gpt-6.1-sol")).toContain("not an OpenCode model");
    expect(skippedFileModel("opencode", "gemini-4-neon")).toContain("not an OpenCode model");
    expect(skippedFileModel("opencode", "opencode-go/deepseek-v4.1-flash")).toBeUndefined();
    expect(skippedFileModel("opencode", "opencode-go/new-model")).toBeUndefined();
    expect(skippedFileModel("opencode", "deepseek-v4.1-flash")).toBeUndefined();
    expect(isKnownOpencodeModel("deepseek-v4.1-flash", "api-key")).toBe(false);
    expect(isKnownOpencodeModel("opencode-go/deepseek-v4.1-flash", "api-key")).toBe(true);
    expect(isKnownOpencodeModel("opencode/some-model", "api-key")).toBe(true);
    expect(skippedFileModel("opencode", "deepseek-v4.1-flash", "api-key")).toContain("full OpenCode model id");
    expect(skippedFileModel("opencode", "opencode-go/deepseek-v4.1-flash", "api-key")).toBeUndefined();

    const base = loadConfig({ WACHIMAN_PROVIDER: "opencode" }, () => {}, { local: true });
    for (const bad of ["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-4-neon"]) {
      warnings.length = 0;
      const config = applyRepoSettings(base, { model: bad, verifierModel: bad }, { ...opts(), local: true });
      expect(config).toMatchObject({
        model: "opencode-go/deepseek-v4.1-flash",
        modelSource: "default",
        verifierModel: "opencode-go/deepseek-v4.1-flash",
        verifierModelSource: "default",
      });
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("not an OpenCode model");
    }
    warnings.length = 0;
    const opencode = applyRepoSettings(
      base,
      { model: "opencode-go/deepseek-v4-pro", verifierModel: "deepseek-v4.1-flash" },
      { ...opts(), local: true },
    );
    expect(opencode).toMatchObject({
      model: "opencode-go/deepseek-v4-pro",
      modelSource: "file",
      verifierModel: "deepseek-v4.1-flash",
      verifierModelSource: "file",
    });
    expect(warnings).toEqual([]);
    warnings.length = 0;
    const incompatibleVerifier = applyRepoSettings(
      base,
      { model: "opencode-go/deepseek-v4-pro", verifierModel: "claude-sonnet-5-5" },
      { ...opts(), local: true },
    );
    expect(incompatibleVerifier).toMatchObject({
      model: "opencode-go/deepseek-v4-pro",
      modelSource: "file",
      verifierModel: "opencode-go/deepseek-v4-pro",
      verifierModelSource: "default",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ignored verifier_model "claude-sonnet-5-5"');
    expect(warnings[0]).toContain("using opencode-go/deepseek-v4-pro");
    warnings.length = 0;
    const apiKey = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_OPENCODE_AUTH: "api-key" }, () => {}, { local: true });
    const skipped = applyRepoSettings(apiKey, { model: "deepseek-v4.1-flash" }, { ...opts(), local: true });
    expect(skipped).toMatchObject({ model: "opencode-go/deepseek-v4.1-flash", modelSource: "default" });
    expect(warnings[0]).toContain("full OpenCode model id");
    const fast = applyRepoSettings(base, { model: "opencode-go/deepseek-v4.1-flash-fast" }, { ...opts(), local: true });
    expect(fast).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash-fast",
      modelSource: "file",
      verifierModel: "opencode-go/deepseek-v4.1-flash-fast",
      verifierModelSource: "default",
    });
    warnings.length = 0;
    const skippedVerifier = applyRepoSettings(
      base,
      { model: "opencode-go/deepseek-v4.1-flash-fast", verifierModel: "claude-sonnet-5-5" },
      { ...opts(), local: true },
    );
    expect(skippedVerifier).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash-fast",
      modelSource: "file",
      verifierModel: "opencode-go/deepseek-v4.1-flash-fast",
      verifierModelSource: "default",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ignored verifier_model "claude-sonnet-5-5"');
    expect(warnings[0]).toContain("using opencode-go/deepseek-v4.1-flash-fast");
    warnings.length = 0;
    const fastVariant = applyRepoSettings(
      { ...base, verifierEffortExplicit: true },
      { model: "opencode-go/deepseek-v4.1-flash-fast#high" },
      { ...opts(), local: true },
    );
    expect(fastVariant).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash-fast#high",
      verifierModel: "opencode-go/deepseek-v4.1-flash-fast",
    });
    const crossVerifier = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "claude-code" }, () => {}, {
      local: true,
    });
    const appliedCross = applyRepoSettings(crossVerifier, { model: "opencode-go/deepseek-v4.1-flash-fast" }, { ...opts(), local: true });
    expect(appliedCross).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash-fast",
      verifierProvider: "claude-code",
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
    });
  });

  test("Codex skips non-Codex models from .wachiman.yml and aligns the default verifier with a file model", () => {
    for (const good of ["gpt-6.1-sol", "gpt-x", "o3", "gpt-6.3-astra"]) {
      expect(isKnownCodexModel(good)).toBe(true);
      expect(skippedFileModel("codex", good)).toBeUndefined();
    }
    for (const bad of ["claude-sonnet-5-5", "sonnet", "gemini-4-neon", "opencode-go/deepseek-v4.1-flash", "gpt-6.1-sol#high"]) {
      expect(isKnownCodexModel(bad)).toBe(false);
      expect(skippedFileModel("codex", bad)).toContain("not an OpenAI Codex model");
    }
    const base = loadConfig({ WACHIMAN_PROVIDER: "codex" }, () => {}, { local: true });
    expect(base).toMatchObject({
      model: "gpt-6.1-sol",
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
    });
    for (const bad of ["claude-sonnet-5-5", "gemini-4-neon", "opencode-go/deepseek-v4.1-flash"]) {
      warnings.length = 0;
      const config = applyRepoSettings(base, { model: bad, verifierModel: bad }, { ...opts(), local: true });
      expect(config).toMatchObject({
        model: "gpt-6.1-sol",
        modelSource: "default",
        verifierModel: "gpt-6.1-sol",
        verifierModelSource: "default",
      });
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("not an OpenAI Codex model");
    }
    warnings.length = 0;
    const codex = applyRepoSettings(base, { model: "gpt-6.2-sol" }, { ...opts(), local: true });
    expect(codex).toMatchObject({
      model: "gpt-6.2-sol",
      modelSource: "file",
      verifierModel: "gpt-6.2-sol",
      verifierModelSource: "default",
    });
    expect(warnings).toEqual([]);
    warnings.length = 0;
    const incompatibleVerifier = applyRepoSettings(base, { model: "gpt-6.2-sol", verifierModel: "sonnet" }, { ...opts(), local: true });
    expect(incompatibleVerifier).toMatchObject({
      model: "gpt-6.2-sol",
      modelSource: "file",
      verifierModel: "gpt-6.2-sol",
      verifierModelSource: "default",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ignored verifier_model "sonnet"');
    expect(warnings[0]).toContain("using gpt-6.2-sol");
    const crossVerifier = loadConfig({ WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFIER_PROVIDER: "claude-code" }, () => {}, {
      local: true,
    });
    const appliedCross = applyRepoSettings(crossVerifier, { model: "gpt-6.2-sol" }, { ...opts(), local: true });
    expect(appliedCross).toMatchObject({
      model: "gpt-6.2-sol",
      verifierProvider: "claude-code",
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
    });
  });

  test("doctor's view of the OpenCode defaults and skipped models", () => {
    expect(effectiveSettings({ WACHIMAN_PROVIDER: "opencode" }, undefined)).toEqual({
      model: { value: "opencode-go/deepseek-v4.1-flash", source: "default" },
      effort: { value: "auto", source: "default" },
    });
    expect(effectiveSettings({ WACHIMAN_PROVIDER: "opencode" }, { model: "claude-sonnet-5-5" }).model).toMatchObject({
      value: "opencode-go/deepseek-v4.1-flash",
      source: "default",
      skipped: expect.stringContaining("not an OpenCode model"),
    });
    expect(
      effectiveSettings({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_OPENCODE_AUTH: "api-key" }, { model: "deepseek-v4.1-flash" }).model,
    ).toMatchObject({
      value: "opencode-go/deepseek-v4.1-flash",
      source: "default",
      skipped: expect.stringContaining("full OpenCode model id"),
    });
  });
});
