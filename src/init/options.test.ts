import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../config";
import { initUsage, parseInitFlags } from "./args";
import { DEFAULT_WORKFLOW_REF, resolveInitOptions, type RawInitFlags } from "./options";

const REF = "v1.5.0";

/**
 * What `DEFAULT_WORKFLOW_REF` must be for a package version. A stable version follows its own major tag. A
 * pre-release (the version has a hyphen, such as `2.0.0-beta.1`) belongs to a major that has no stable release
 * yet, so new callers stay on the previous major's floating tag until the stable release changes it.
 */
function expectedDefaultWorkflowRef(version: string): string {
  const major = Number(version.split(".")[0]);
  return version.includes("-") ? `v${major - 1}` : `v${major}`;
}
const resolve = (flags: RawInitFlags, ctx: { interactive?: boolean; defaultWorkflowRef?: string } = {}) =>
  resolveInitOptions(flags, { interactive: false, defaultWorkflowRef: REF, ...ctx });
const ok = (flags: RawInitFlags, ctx?: { interactive?: boolean; defaultWorkflowRef?: string }) => {
  const r = resolve(flags, ctx);
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r.options;
};
const error = (flags: RawInitFlags, ctx?: { interactive?: boolean; defaultWorkflowRef?: string }) => {
  const r = resolve(flags, ctx);
  if (r.ok) throw new Error("expected an error");
  return r.error;
};

describe("resolveInitOptions: modes", () => {
  test("--mode is mandatory, and one of github, local, both", () => {
    expect(error({})).toMatch(/--mode/);
    expect(error({ mode: "everywhere" })).toMatch(/github, local or both/);
  });

  test("github needs an operator; the path, tag and flags get their defaults", () => {
    expect(error({ mode: "github" })).toMatch(/--operator/);
    expect(ok({ mode: "github", operator: "me" })).toEqual({
      mode: "github",
      github: { operator: "me", tag: REF, path: ".github/workflows/wachiman-review.yml", force: false, dryRun: false },
      repoDir: ".",
      interactive: false,
    });
  });

  test("both is a github mode: it needs an operator too", () => {
    expect(error({ mode: "both" })).toMatch(/--operator/);
    const o = ok({ mode: "both", operator: "me", force: true, dryRun: true, repoDir: "/r" });
    expect(o.mode).toBe("both");
    expect(o.github).toMatchObject({ operator: "me", force: true, dryRun: true });
    expect(o.repoDir).toBe("/r");
  });

  test("local has no github block", () => {
    const o = ok({ mode: "local" });
    expect(o.github).toBeUndefined();
  });

  test.each([
    [{ operator: "me" }, "--operator"],
    [{ version: "v1.5.0" }, "--version"],
    [{ path: ".github/workflows/x.yml" }, "--path"],
    [{ force: true }, "--force"],
  ] as [RawInitFlags, string][])("local mode refuses the github-only flag %#", (extra, flag) => {
    expect(error({ mode: "local", ...extra })).toContain(flag);
  });

  test("local mode accepts --dry-run: it previews .wachiman.yml and the PR template and writes nothing", () => {
    const o = ok({ mode: "local", dryRun: true });
    expect(o.dryRun).toBe(true);
    expect(o.github).toBeUndefined();
  });

  test("--yes does not change what is resolved; interactive is carried through", () => {
    expect(ok({ mode: "local", yes: true }, { interactive: true }).interactive).toBe(true);
    expect(ok({ mode: "local", yes: true }).interactive).toBe(false);
  });
});

describe("resolveInitOptions: the operator", () => {
  test.each(["me", "a", "Cristian-S", "a1-b2", "x".repeat(39), "a_b", "alice_acme", "Bob-2"])(
    "%s is a login",
    (login) => {
      expect(ok({ mode: "github", operator: login }).github?.operator).toBe(login);
    },
  );
  test.each([
    "",
    "-me",
    "me-",
    "a--b",
    "x".repeat(40),
    "a b",
    "me\nname",
    "EDIT-THIS-github-login ",
    "a/b",
    "alice,",
    ",alice",
    "alice,,bob",
    "alice, bob,",
    "alice,your-github-login",
  ])("%j is refused", (login) => {
    expect(error({ mode: "github", operator: login })).toMatch(/operator/);
  });

  test("comma-separated logins are accepted, trimmed around commas, deduplicated and written compactly", () => {
    expect(ok({ mode: "github", operator: "alice, bob" }).github?.operator).toBe("alice,bob");
    expect(ok({ mode: "github", operator: " alice , Bob , ALICE " }).github?.operator).toBe("alice,Bob");
    expect(ok({ mode: "github", operator: "alice_acme,Bob-2" }).github?.operator).toBe("alice_acme,Bob-2");
  });
});

describe("resolveInitOptions: the pinned tag", () => {
  test("--version wins over the bundled ref", () => {
    expect(ok({ mode: "github", operator: "me", version: "v2.0.1" }).github?.tag).toBe("v2.0.1");
  });

  test("a 40-hex commit SHA is accepted", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(ok({ mode: "github", operator: "me", version: sha }).github?.tag).toBe(sha);
  });

  test("without a bundled ref --version is mandatory, and says why", () => {
    const e = error({ mode: "github", operator: "me" }, { defaultWorkflowRef: undefined });
    expect(e).toMatch(/--version/);
    expect(e).toMatch(/no known-published/);
    expect(ok({ mode: "github", operator: "me", version: "v1.5.0" }, { defaultWorkflowRef: undefined }).github?.tag).toBe("v1.5.0");
  });

  test("the bundled default is the major tag of a stable version and the previous major of a pre-release", () => {
    const { version } = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string };
    expect(DEFAULT_WORKFLOW_REF).toBe(expectedDefaultWorkflowRef(version));
    expect(DEFAULT_WORKFLOW_REF).toMatch(/^v\d+$/);
  });

  test("the rule, as literals: a stable version names its own major, a pre-release names the major before it", () => {
    const cases: [string, string][] = [
      ["1.26.0", "v1"],
      ["2.0.0-beta.1", "v1"],
      ["2.0.0", "v2"],
      ["3.0.0-beta.1", "v2"],
    ];
    for (const [version, ref] of cases) expect(expectedDefaultWorkflowRef(version), version).toBe(ref);
    // The product constant is one of these literals for the version the repository is at now.
    const { version } = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string };
    const literal = cases.find(([v]) => v === version);
    if (literal) expect(DEFAULT_WORKFLOW_REF).toBe(literal[1]);
  });

  test("the rule: a pre-release of a new major keeps callers on the previous major until the stable release", () => {
    expect(expectedDefaultWorkflowRef("1.26.0")).toBe("v1");
    expect(expectedDefaultWorkflowRef("2.0.0-beta.1")).toBe("v1");
    expect(expectedDefaultWorkflowRef("2.0.0-beta.12")).toBe("v1");
    expect(expectedDefaultWorkflowRef("2.0.0")).toBe("v2");
    expect(expectedDefaultWorkflowRef("2.1.3")).toBe("v2");
    expect(expectedDefaultWorkflowRef("3.0.0-rc.1")).toBe("v2");
  });

  test("without --version the tag is the bundled major tag, and an exact --version is written as given", () => {
    expect(ok({ mode: "github", operator: "me" }, { defaultWorkflowRef: "v1" }).github?.tag).toBe("v1");
    expect(ok({ mode: "github", operator: "me", version: "v1.22.2" }, { defaultWorkflowRef: "v1" }).github?.tag).toBe("v1.22.2");
  });

  test("--version v1 is accepted: it is the default written on purpose", () => {
    expect(ok({ mode: "github", operator: "me", version: "v1" }).github?.tag).toBe("v1");
  });

  test.each([
    "1.5.0",
    "v1.5",
    "v1.5.0-rc.1",
    "v1.",
    "V1",
    "main",
    "latest",
    "v1.5.0 ",
    "unknown",
    "0123456789abcdef",
    "0123456789ABCDEF0123456789abcdef01234567",
    "v1.5.0\nuses: x",
  ])("%j is not an Actions tag", (tag) => {
    expect(error({ mode: "github", operator: "me", version: tag })).toMatch(/vX\.Y\.Z|40/);
  });

  test("the CLI's own version never becomes the tag: the resolver is not given it, and a bad bundled ref is refused", () => {
    // `wachiman --version` may print 1.9.0, an unreleased build or `unknown`; none of them reaches `uses: …@`.
    expect(error({ mode: "github", operator: "me" }, { defaultWorkflowRef: "unknown" })).toMatch(/bundled/);
    expect(error({ mode: "github", operator: "me" }, { defaultWorkflowRef: "1.9.0" })).toMatch(/bundled/);
    expect(error({ mode: "github", operator: "me" }, { defaultWorkflowRef: undefined })).toMatch(/--version/);
  });
});

describe("resolveInitOptions: the workflow path", () => {
  const path = (p: string) => ok({ mode: "github", operator: "me", path: p }).github?.path;

  test("a .yml or .yaml file directly under .github/workflows is accepted and normalised", () => {
    expect(path(".github/workflows/review.yaml")).toBe(".github/workflows/review.yaml");
    expect(path("./.github/workflows/a.yml")).toBe(".github/workflows/a.yml");
    expect(path(".github//workflows/a.yml")).toBe(".github/workflows/a.yml");
  });

  test.each([
    "wachiman-review.yml",
    ".github/wachiman-review.yml",
    ".github/workflows/review.txt",
    ".github/workflows/review",
    ".github/workflows/",
    ".github/workflows/.yml/..",
    ".github/workflows/../../evil.yml",
    "../.github/workflows/a.yml",
    "/etc/.github/workflows/a.yml",
    "/tmp/x/.github/workflows/a.yml",
    ".github/workflows/sub/a.yml",
    ".github\\workflows\\a.yml",
    ".github/workflows/a.yml\u0000.txt",
    ".github/workflows/../workflows2/a.yml",
  ])("%j is refused", (p) => {
    expect(error({ mode: "github", operator: "me", path: p })).toMatch(/--path/);
  });
});

describe("parseInitFlags: the argument parser", () => {
  const parse = (argv: string[]) => parseInitFlags(argv, "/repo");

  test("every flag, in both spellings", () => {
    expect(
      parse(["--mode", "both", "--operator=me", "--version", "v1.5.0", "--path=.github/workflows/a.yml", "--force", "--dry-run", "--yes"]),
    ).toEqual({
      mode: "both",
      operator: "me",
      version: "v1.5.0",
      path: ".github/workflows/a.yml",
      force: true,
      dryRun: true,
      yes: true,
      repoDir: "/repo",
    });
  });

  test("no flags: only the repository directory", () => {
    expect(parse([])).toEqual({ repoDir: "/repo" });
  });

  test("--help and -h", () => {
    expect(parse(["--help"]).help).toBe(true);
    expect(parse(["-h"]).help).toBe(true);
  });

  test("an unknown flag, a stray argument or a value on a boolean is a usage error", () => {
    expect(() => parse(["--bogus"])).toThrow(UsageError);
    expect(() => parse(["stray"])).toThrow(UsageError);
    expect(() => parse(["--force=yes"])).toThrow(UsageError);
    expect(() => parse(["--mode"])).toThrow(UsageError);
  });
});

describe("resolveInitOptions: the PR description template", () => {
  test("is off unless asked for, in every mode", () => {
    expect(ok({ mode: "local" }).prTemplate).toBeUndefined();
    expect(ok({ mode: "github", operator: "me" }).prTemplate).toBeUndefined();
    expect(ok({ mode: "local", prTemplate: false }).prTemplate).toBeUndefined();
  });

  test("--pr-template is carried through, with or without a workflow", () => {
    expect(ok({ mode: "local", prTemplate: true }).prTemplate).toBe(true);
    expect(ok({ mode: "both", operator: "me", prTemplate: true }).prTemplate).toBe(true);
  });

  test("the flags parse to true and false, and are absent otherwise", () => {
    expect(parseInitFlags(["--pr-template"], "/r").prTemplate).toBe(true);
    expect(parseInitFlags(["--no-pr-template"], "/r").prTemplate).toBe(false);
    expect("prTemplate" in parseInitFlags([], "/r")).toBe(false);
  });
});

describe("resolveInitOptions: --project-kind", () => {
  test("monorepo and single are accepted in every mode, and recorded with --force", () => {
    expect(ok({ mode: "local", projectKind: "monorepo" }).settings).toEqual({ kind: "monorepo", force: false });
    expect(ok({ mode: "github", operator: "me", projectKind: "single", force: true }).settings).toEqual({ kind: "single", force: true });
    expect(ok({ mode: "both", operator: "me", projectKind: "single" }).settings).toEqual({ kind: "single", force: false });
  });

  test("without the flag there are no settings, so a scripted init does not touch the file", () => {
    expect(ok({ mode: "local" }).settings).toBeUndefined();
    expect(ok({ mode: "github", operator: "me" }).settings).toBeUndefined();
  });

  test("the kind is not a workflow-only flag: local mode accepts it, and --force with it", () => {
    expect(ok({ mode: "local", projectKind: "single", force: true }).settings).toEqual({ kind: "single", force: true });
    expect(error({ mode: "local", force: true })).toContain("--force");
  });

  test("another value is refused; distributed says it is not available yet", () => {
    expect(error({ mode: "local", projectKind: "polyrepo" })).toContain('must be monorepo or single, got "polyrepo"');
    expect(error({ mode: "github", operator: "me", projectKind: "distributed" })).toContain("not available yet");
  });
});

describe("parseInitFlags: --project-kind", () => {
  test("the value is carried as projectKind and listed in the usage", () => {
    expect(parseInitFlags(["--mode", "local", "--project-kind", "single"], "/r")).toEqual({
      mode: "local",
      projectKind: "single",
      repoDir: "/r",
    });
    expect(initUsage).toContain("--project-kind monorepo|single");
  });

  test("a missing value is a usage error", () => {
    expect(() => parseInitFlags(["--project-kind"], "/r")).toThrow(UsageError);
  });
});

describe("resolveInitOptions: --prompt and --prompt-runs", () => {
  const base = { mode: "local", projectKind: "single" } as const;

  test("a prompt file and its role become settings.prompt, next to the kind", () => {
    expect(ok({ ...base, prompt: ".github/review-prompt.md", promptRuns: "instead" }).settings).toEqual({
      kind: "single",
      force: false,
      prompt: { file: ".github/review-prompt.md", runs: "instead" },
    });
  });

  test("--prompt alone runs beside Patrol, the default of the engine", () => {
    expect(ok({ ...base, prompt: "docs/review-task.md" }).settings?.prompt).toEqual({ file: "docs/review-task.md", runs: "beside" });
  });

  test("a leading ./ is dropped so the stored path is the one the parser reads back", () => {
    expect(ok({ ...base, prompt: "./docs//review-task.md" }).settings?.prompt?.file).toBe("docs/review-task.md");
  });

  test("without --prompt there is no prompt key at all: the off state is the absence", () => {
    expect(ok(base).settings).toEqual({ kind: "single", force: false });
    expect("prompt" in ok(base).settings!).toBe(false);
  });

  test("--prompt-runs without --prompt is refused", () => {
    expect(error({ ...base, promptRuns: "instead" })).toContain("--prompt-runs needs --prompt");
  });

  test("a role other than instead or beside is refused", () => {
    expect(error({ ...base, prompt: "p.md", promptRuns: "replace" })).toContain('--prompt-runs must be instead or beside, got "replace"');
  });

  test.each([
    ["", "empty"],
    ["   ", "empty"],
    ["/etc/passwd", "absolute"],
    ["C:\\prompts\\p.md", "absolute"],
    ["../outside.md", "inside the repository"],
    ["docs/../../outside.md", "inside the repository"],
    ["docs\\p.md", "forward slashes"],
    [".", "name a file"],
    ["docs/", "name a file"],
  ])("the path %j is refused (%s)", (prompt, why) => {
    expect(error({ ...base, prompt })).toContain(why);
  });

  test("a prompt needs the project kind, because the settings file is written with it", () => {
    expect(error({ mode: "local", prompt: "p.md" })).toContain("--project-kind");
  });

  test("both modes accept it", () => {
    expect(ok({ mode: "github", operator: "me", projectKind: "single", prompt: "p.md" }).settings?.prompt?.file).toBe("p.md");
    expect(ok({ mode: "both", operator: "me", projectKind: "single", prompt: "p.md" }).settings?.prompt?.file).toBe("p.md");
  });
});

describe("parseInitFlags: --prompt and --prompt-runs", () => {
  test("the values are carried and listed in the usage", () => {
    expect(parseInitFlags(["--mode", "local", "--prompt", "p.md", "--prompt-runs", "instead"], "/r")).toEqual({
      mode: "local",
      prompt: "p.md",
      promptRuns: "instead",
      repoDir: "/r",
    });
    expect(initUsage).toContain("--prompt <file>");
    expect(initUsage).toContain("--prompt-runs instead|beside");
  });

  test("a missing value is a usage error", () => {
    expect(() => parseInitFlags(["--prompt"], "/r")).toThrow(UsageError);
    expect(() => parseInitFlags(["--prompt-runs"], "/r")).toThrow(UsageError);
  });
});

describe("--ledger", () => {
  const ledger = "https://ledger.example.com";
  const flags = (extra: RawInitFlags = {}): RawInitFlags => ({ mode: "github", operator: "me", ledger, ...extra });

  test("the parser reads it in both spellings", () => {
    expect(parseInitFlags(["--ledger", ledger], "/repo").ledger).toBe(ledger);
    expect(parseInitFlags([`--ledger=${ledger}`], "/repo").ledger).toBe(ledger);
  });

  test.each([
    [ledger, ledger],
    [`${ledger}/`, ledger],
    [`${ledger}///`, ledger],
    [`${ledger}:8443/api/`, `${ledger}:8443/api`],
  ])("%s is written as %s", (given, written) => {
    expect(ok(flags({ ledger: given })).github?.ledgerUrl).toBe(written);
  });

  test("without it there is no ledger url", () => {
    expect(ok({ mode: "github", operator: "me" }).github).not.toHaveProperty("ledgerUrl");
  });

  test.each([
    "",
    "not-a-url",
    "http://evil.example.com",
    "http://localhost:8787",
    "https://",
    "https:///ledger.example.com",
    "https://user:pass@ledger.example.com",
    "https://user@ledger.example.com",
    "https://ledger.example.com?x=1",
    "https://ledger.example.com/?",
    "https://ledger.example.com#top",
    " https://ledger.example.com",
    "https://ledger.example.com\n      operator: mallory",
    'https://ledger.example.com"',
    "https://ledger.example.com'",
    "https://ledger.example.com\\n",
    "https://ledger.example.com/${{github.token}}",
    "https://ledger.example.com\u0000",
  ])("%j is refused", (bad) => {
    expect(error(flags({ ledger: bad }))).toMatch(/--ledger/);
  });

  test("a refusal never repeats a password from the URL", () => {
    expect(error(flags({ ledger: "https://user:hunter2@ledger.example.com" }))).not.toContain("hunter2");
    expect(error(flags({ ledger: "http://user:hunter2@ledger.example.com" }))).not.toContain("hunter2");
  });

  test.each(["v1", "v2", "v1.17.0", "v1.27.0", "v2.0.1", "v2.0.0-beta.5", "0123456789abcdef0123456789abcdef01234567"])(
    "--version %s is accepted with --ledger",
    (version) => {
      expect(ok(flags({ version })).github?.tag).toBe(version);
    },
  );

  test.each(["v0", "v1.0.0", "v1.10.0", "v1.16.0", "v1.16.9", "v1.16.0-beta.1", "v1.17.0-beta.1"])(
    "--version %s has no wachiman-platform.yml",
    (version) => {
      const e = error(flags({ version }));
      expect(e).toContain("wachiman-platform.yml");
      expect(e).toContain("v1.17.0");
    },
  );

  test("without --ledger the version rules do not change", () => {
    expect(ok({ mode: "github", operator: "me", version: "v1.16.0" }).github?.tag).toBe("v1.16.0");
    expect(error({ mode: "github", operator: "me", version: "v2.0.0-beta.5" })).toMatch(/release tag/);
  });

  test("--mode local refuses it and names the command that connects this machine", () => {
    const e = error({ mode: "local", ledger });
    expect(e).toContain("--ledger");
    expect(e).toContain("wachiman ledger connect <url>");
  });
});
