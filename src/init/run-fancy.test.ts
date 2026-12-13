import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fakeUi, type Event } from "../../test/support/fake-ui";
import { commit, emptyRepo, removeTempRepos } from "../../test/support/temp-repo";
import { createPrompter } from "../wizard/prompt";
import { parseInitFlags } from "./args";
import { runInitCommand } from "./run";

afterAll(removeTempRepos);

const NOW = "2026-11-09T12:00:00.000Z";

function world(answers: (number | string | boolean | null)[]) {
  const repo = emptyRepo();
  commit(repo, { "README.md": "hello\n" }, "init");
  const ui = fakeUi(answers);
  const prompter = createPrompter({ input: new PassThrough(), output: new PassThrough() }, { WACHIMAN_INTRO_DONE: "1" }, ui);
  const err: string[] = [];
  const out: string[] = [];
  const io = { stdout: (t: string) => void out.push(t), stderr: (l: string) => void err.push(l) };
  const run = () =>
    runInitCommand(parseInitFlags(["--mode", "github", "--version", "v1.5.0"], repo), { WACHIMAN_TELEMETRY: "0" }, io, {
      // the telemetry question is not part of these tests, and the real home must not decide it
      now: () => NOW,
      version: "1.9.0",
      defaultWorkflowRef: "v1.5.0",
      interactive: true,
      cwd: "/elsewhere",
      prompter,
    });
  return { repo, ui, err, out, run, target: join(repo, ".github", "workflows", "wachiman-review.yml") };
}

describe("init on a terminal session", () => {
  test("asks through the Ui, shows the workflow as a titled note, and writes the file on confirm", async () => {
    const w = world([0, false, "octocat", false, true, true]); // kind (Monorepo), review prompt (no), operator, PR template (no), Write it? (yes), pointer (yes)
    expect(await w.run()).toBe(0);
    const note = w.ui.of("note")[0];
    expect(note.title).toBe(".github/workflows/wachiman-review.yml (new)");
    expect(note.message).toContain('operator: "octocat"');
    expect(w.ui.of("confirm").map((e) => e.message)).toEqual([
      "Do you already have a review prompt file in this repository?",
      "Also install the PR description template? An existing .github/pull_request_template.md is adopted and replaced (a backup is kept); nothing is committed.",
      "Write it?",
      "Add the wachiman pointer to AGENTS.md?",
    ]);
    expect(readFileSync(w.target, "utf8")).toContain('operator: "octocat"');
    expect(existsSync(join(w.repo, ".github", "pull_request_template.md"))).toBe(false);
    // The settings file is a second titled note, written under the same confirm.
    expect(w.ui.of("note")[1].title).toBe(".wachiman.yml (new)");
    expect(readFileSync(join(w.repo, ".wachiman.yml"), "utf8")).toContain("kind: monorepo\n");
    // The old `--- path` preview lines are for the plain session only.
    expect(w.err.join("\n")).not.toContain("--- .github/workflows");
  });

  test("shows the agent pointer as a titled note and writes it only after a yes", async () => {
    const w = world([0, false, "octocat", false, true, true]); // kind, operator, PR template (no), Write it? (yes), pointer (yes)
    expect(await w.run()).toBe(0);
    expect(w.ui.of("note").map((n) => n.title)).toContain("AGENTS.md (new)");
    expect(w.ui.of("confirm").map((e) => e.message)).toContain("Add the wachiman pointer to AGENTS.md?");
    expect(readFileSync(join(w.repo, "AGENTS.md"), "utf8")).toContain("<!-- wachiman:begin -->");
  });

  test("declining the agent pointer leaves AGENTS.md absent and the workflow written", async () => {
    const w = world([0, false, "octocat", false, true, false]);
    expect(await w.run()).toBe(0);
    expect(existsSync(w.target)).toBe(true);
    expect(existsSync(join(w.repo, "AGENTS.md"))).toBe(false);
  });

  test("declining writes nothing and says so inside the frame", async () => {
    const w = world([0, false, "octocat", false, false]);
    expect(await w.run()).toBe(0);
    expect(existsSync(w.target)).toBe(false);
    expect(w.ui.of("log").some((e) => e.message === "not written.")).toBe(true);
    // The session ends with what happened, not with "All set".
    expect(w.ui.of("outro").map((e) => e.message)).toEqual(["Nothing was written."]);
  });

  test("declining the workflow but accepting the template installs the template and does not claim nothing was written", async () => {
    const w = world([0, false, "octocat", true, false]); // kind, operator, PR template (yes), Write it? (no)
    expect(await w.run()).toBe(0);
    expect(existsSync(w.target)).toBe(false);
    expect(readFileSync(join(w.repo, ".github", "pull_request_template.md"), "utf8")).toContain("wachiman:pr-template version=1");
    expect(w.ui.of("outro").map((e) => e.message)).toEqual(["The workflow was not written; the PR description template is in place."]);
  });

  test("cancelling the confirmation exits 130 and writes nothing", async () => {
    const w = world([0, false, "octocat", false, null]);
    expect(await w.run()).toBe(130);
    expect(existsSync(w.target)).toBe(false);
    expect(existsSync(join(w.repo, ".wachiman.yml"))).toBe(false);
  });

  test("status lines go through the Ui, not loose to stderr", async () => {
    const w = world([0, false, "octocat", false, true, true]);
    await w.run();
    const drawn = w.ui
      .of("log")
      .map((e) => e.message)
      .join("\n");
    expect(drawn).toContain("wrote ");
    expect(w.err.join("\n")).not.toContain("wrote ");
  });

  test("a yes to the template question installs it after the workflow, with no commit, and reports it", async () => {
    const w = world([0, false, "octocat", true, true, true]);
    expect(await w.run()).toBe(0);
    const template = join(w.repo, ".github", "pull_request_template.md");
    expect(readFileSync(template, "utf8")).toContain("wachiman:pr-template version=1");
    expect(
      w.ui
        .of("log")
        .map((e) => e.message)
        .join("\n"),
    ).toContain("wrote .github/pull_request_template.md");
    expect(w.out).toEqual([]);
  });
});

describe("the prompt question on a terminal session", () => {
  test("yes asks for the path, then offers exactly the two roles, and shows the prompt block in the settings note", async () => {
    // kind, have a prompt? yes, path, role (instead = 0), PR template no, Write it? yes, pointer no
    const w = world([0, true, "docs/p.md", 0, "octocat", false, true, false]);
    expect(await w.run()).toBe(0);
    expect(w.ui.of("confirm")[0].message).toBe("Do you already have a review prompt file in this repository?");
    expect(w.ui.of("confirm")[0].initial).toBe(false);
    expect(w.ui.of("text")[0].message).toContain("Path of the prompt file");
    expect(w.ui.of("text")[0].placeholder ?? w.ui.of("text")[0].defaultValue).toBe(".github/review-prompt.md");
    const selects = w.ui.events.filter((e) => e.kind === "select") as Extract<Event, { kind: "select" | "autocomplete" }>[];
    const roles = selects[1]!;
    expect(roles.initial).toBe(1); // Enter takes beside, the engine default
    expect(roles.options.map((o) => o.label)).toEqual([
      "Use my prompt instead of Wachiman's built-in task (1 pass, ~$0.33/PR)",
      "Add my prompt alongside Wachiman's review (2 passes, ~$0.47/PR)",
    ]);
    const note = w.ui.of("note").find((n) => n.title === ".wachiman.yml (new)");
    expect(note?.message).toContain("prompt:\n  file: docs/p.md\n  runs: instead");
    expect(readFileSync(join(w.repo, ".wachiman.yml"), "utf8")).toContain("prompt:\n  file: docs/p.md\n  runs: instead\n");
  });

  test("a missing file is a warning in the frame, and the run goes on", async () => {
    const w = world([0, true, "docs/missing.md", 1, "octocat", false, true, false]);
    expect(await w.run()).toBe(0);
    const warned = w.ui.of("log").filter((e) => e.level === "warn");
    expect(warned.map((e) => e.message).join("\n")).toContain("docs/missing.md does not exist yet");
    expect(readFileSync(join(w.repo, ".wachiman.yml"), "utf8")).toContain("runs: beside");
  });

  test("no keeps the settings without a prompt", async () => {
    const w = world([0, false, "octocat", false, true, false]);
    expect(await w.run()).toBe(0);
    expect(readFileSync(join(w.repo, ".wachiman.yml"), "utf8")).not.toMatch(/^prompt:/m);
  });
});
