/** AC9: how `ranker` is decided. CI: input or env, then the base commit's file, then off. Locally the file is ignored. */
import { afterAll, describe, expect, test } from "bun:test";
import { GhError, withBaseSettings, type GhFn } from "../engine";
import { parseLocalArgs, withLocalSettings, withRankerFlag } from "../local";
import { applyRepoSettings, fileSettingsNote, parseRepoSettings, wantsRepoSettings, withoutFileModelAndEffort } from "../repo-settings";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { explicitConfig } from "../test-config";

const BASE = "b".repeat(40);

/** A `gh` that serves the base's `.wachiman.yml` at the base ref and the head's at the head ref and at no ref (a checkout is the head), and records which refs were read. */
function fakeGh(files: { base?: string; head?: string }) {
  const refs: string[] = [];
  const gh: GhFn = (args) => {
    const path = args[1];
    if (path === "repos/o/r/pulls/5") return `${BASE}\n`;
    const m = /^repos\/o\/r\/contents\/\.wachiman\.yml(?:\?ref=([0-9a-f]{40}))?$/.exec(path);
    if (!m) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    refs.push(m[1] ?? "none");
    const content = m[1] === BASE ? files.base : files.head;
    if (content === undefined) throw new GhError("gh api failed: HTTP 404", 404, "Not Found");
    return JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") });
  };
  return { gh, refs };
}

const ci = (env: Record<string, string>, files: { base?: string; head?: string }) => {
  const { gh, refs } = fakeGh(files);
  const warnings: string[] = [];
  const config = withBaseSettings(
    explicitConfig(env, () => {}),
    gh,
    "o/r",
    5,
    () => {},
    (l) => warnings.push(l),
  );
  return { config, refs, warnings };
};

describe("parseRepoSettings: ranker", () => {
  test("off and jev are read; anything else is ignored with a notice, not an error", () => {
    expect(parseRepoSettings("ranker: jev\n")).toEqual({ ranker: "jev" });
    expect(parseRepoSettings("ranker: Off\n")).toEqual({ ranker: "off" });
    const bad = parseRepoSettings("effort: low\nranker: other\n");
    expect(bad.effort).toBe("low");
    expect(bad.ranker).toBeUndefined();
    expect(bad.rankerNotice).toContain('ranker must be off or jev, got "other"');
    expect(parseRepoSettings("ranker: true\n").ranker).toBeUndefined();
  });
});

describe("loadConfig: WACHIMAN_RANKER and WACHIMAN_RANKER_URL", () => {
  test("empty and unset are the default; only an explicit off or jev is an environment value", () => {
    expect(explicitConfig({})).toMatchObject({ ranker: "off", rankerSource: "default" });
    expect(explicitConfig({ WACHIMAN_RANKER: "" })).toMatchObject({ ranker: "off", rankerSource: "default" });
    expect(explicitConfig({ WACHIMAN_RANKER: "jev" })).toMatchObject({ ranker: "jev", rankerSource: "env" });
    expect(explicitConfig({ WACHIMAN_RANKER: "off" })).toMatchObject({ ranker: "off", rankerSource: "env" });
  });
  test("an unknown value warns and means off, and it still counts as explicit so the file cannot turn it on", () => {
    const warnings: string[] = [];
    const config = explicitConfig({ WACHIMAN_RANKER: "yes" }, (l) => warnings.push(l));
    expect(config).toMatchObject({ ranker: "off", rankerSource: "env" });
    expect(warnings.join("\n")).toContain("WACHIMAN_RANKER must be off or jev");
  });
  test("the endpoint comes from the environment only", () => {
    expect(explicitConfig({}).rankerUrl).toBeUndefined();
    expect(explicitConfig({ WACHIMAN_RANKER_URL: " http://localhost:9/x " }).rankerUrl).toBe("http://localhost:9/x");
  });
});

describe("CI: the input or environment, then the base commit's file, then off (AC9)", () => {
  test("nothing set and no file: off", () => {
    expect(ci({}, {}).config).toMatchObject({ ranker: "off", rankerSource: "default" });
  });
  test("an empty environment value uses the base commit's file", () => {
    const { config, refs } = ci({ WACHIMAN_RANKER: "" }, { base: "ranker: jev\n" });
    expect(config).toMatchObject({ ranker: "jev", rankerSource: "file" });
    expect(refs).toEqual([BASE]);
  });
  test("an explicit off beats the file, and an explicit jev beats an off file", () => {
    expect(ci({ WACHIMAN_RANKER: "off" }, { base: "ranker: jev\n" }).config).toMatchObject({ ranker: "off", rankerSource: "env" });
    expect(ci({ WACHIMAN_RANKER: "jev" }, { base: "ranker: off\n" }).config).toMatchObject({ ranker: "jev", rankerSource: "env" });
  });
  test("a head that turns it on has no effect, and a head that turns it off does not either: only the base ref is read", () => {
    const turnedOn = ci({}, { base: "effort: low\n", head: "ranker: jev\n" });
    expect(turnedOn.config).toMatchObject({ ranker: "off", rankerSource: "default" });
    const turnedOff = ci({}, { base: "ranker: jev\n", head: "ranker: off\n" });
    expect(turnedOff.config).toMatchObject({ ranker: "jev", rankerSource: "file" });
    const noBase = ci({}, { head: "ranker: jev\n" });
    expect(noBase.config.ranker).toBe("off");
    for (const { refs } of [turnedOn, turnedOff, noBase]) expect(refs).toEqual([BASE]);
  });
  test("the file is read for the ranker alone when model, effort and mode are explicit", () => {
    const explicit = { WACHIMAN_MODEL: "claude-haiku-5-5", WACHIMAN_EFFORT: "max", WACHIMAN_MODE: "patrol" };
    expect(wantsRepoSettings(explicitConfig(explicit))).toBe(false);
    expect(wantsRepoSettings(explicitConfig(explicit), { ranker: true })).toBe(true);
    expect(ci(explicit, { base: "ranker: jev\n" }).config).toMatchObject({ ranker: "jev", rankerSource: "file" });
    expect(wantsRepoSettings(explicitConfig({ ...explicit, WACHIMAN_RANKER: "off" }), { ranker: true })).toBe(false);
  });
  test("a bad ranker value at the base warns once and leaves it off", () => {
    const { config, warnings } = ci({}, { base: "ranker: maybe\n" });
    expect(config).toMatchObject({ ranker: "off", rankerSource: "default" });
    expect(warnings.join("\n")).toContain('ranker must be off or jev, got "maybe"');
  });
  test("the log line says the ranker came from the file", () => {
    const { config } = ci({}, { base: "ranker: jev\n" });
    expect(fileSettingsNote(config, "the base commit bbbbbbb")).toBe("ranker jev from .wachiman.yml at the base commit bbbbbbb");
  });
  test("applyRepoSettings ignores the file's ranker unless the caller says it reads the base commit", () => {
    const where = { where: "x", warn: () => {} };
    expect(applyRepoSettings(explicitConfig({}), { ranker: "jev" }, where)).toMatchObject({ ranker: "off", rankerSource: "default" });
    expect(applyRepoSettings(explicitConfig({}), { ranker: "jev" }, { ...where, ranker: true })).toMatchObject({ ranker: "jev" });
  });
});

describe("local: the file is ignored for the ranker (AC9, docs/features/ranker-service.md)", () => {
  afterAll(removeTempRepos);
  test("a committed `ranker: jev` changes nothing, even when the model and effort come from the same file", () => {
    const dir = emptyRepo("ranker-local-");
    commit(dir, { "a.txt": "1\n", ".wachiman.yml": "ranker: jev\neffort: low\n" }, "base");
    git(dir, "checkout", "-q", "-b", "feat");
    commit(dir, { "a.txt": "2\n" }, "change");
    const lines: string[] = [];
    const config = withLocalSettings(
      explicitConfig({}, () => {}),
      dir,
      { base: "main" },
      (l) => lines.push(l),
    );
    expect(config).toMatchObject({ effort: "low", effortSource: "file", ranker: "off", rankerSource: "default" });
    expect(lines.join("\n")).not.toContain("ranker");
  });
  test("the environment value is the only thing that turns it on", () => {
    const dir = emptyRepo("ranker-local-");
    commit(dir, { "a.txt": "1\n", ".wachiman.yml": "ranker: off\n" }, "base");
    git(dir, "checkout", "-q", "-b", "feat");
    commit(dir, { "a.txt": "2\n" }, "change");
    const config = withLocalSettings(
      explicitConfig({ WACHIMAN_RANKER: "jev" }, () => {}),
      dir,
      { base: "main" },
      () => {},
    );
    expect(config).toMatchObject({ ranker: "jev", rankerSource: "env" });
  });
});

describe("local: --ranker", () => {
  test("`--ranker jev` is parsed, in both spellings, and only jev or off are accepted", () => {
    expect(parseLocalArgs(["--ranker", "jev"]).ranker).toBe("jev");
    expect(parseLocalArgs(["--ranker=off"]).ranker).toBe("off");
    expect(parseLocalArgs([]).ranker).toBeUndefined();
    expect(() => parseLocalArgs(["--ranker", "other"])).toThrow(/--ranker must be off or jev/);
    expect(() => parseLocalArgs(["--ranker"])).toThrow(/needs a value/);
  });
  test("the flag beats the environment, and with no flag the environment stays", () => {
    expect(withRankerFlag(explicitConfig({}), "jev")).toMatchObject({ ranker: "jev", rankerSource: "env" });
    expect(withRankerFlag(explicitConfig({ WACHIMAN_RANKER: "jev" }), "off")).toMatchObject({ ranker: "off" });
    expect(withRankerFlag(explicitConfig({ WACHIMAN_RANKER: "jev" }), undefined)).toMatchObject({ ranker: "jev" });
    expect(withRankerFlag(explicitConfig({}), undefined)).toMatchObject({ ranker: "off" });
  });
});

describe("CI: the provider fallback after a refused model or effort", () => {
  test("falls back to the workflow's model and effort and keeps the ranker the base file set", () => {
    const routed = explicitConfig({});
    const applied = ci({}, { base: "model: claude-haiku-5-5\neffort: low\nranker: jev\n" }).config;
    expect(applied.effort).toBe("low");
    const kept = withoutFileModelAndEffort(routed, applied);
    expect(kept).toMatchObject({ model: routed.model, effort: routed.effort, ranker: "jev", rankerSource: "file" });
  });
});
