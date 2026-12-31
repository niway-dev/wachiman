import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  name?: string;
  if?: string;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  steps?: Step[];
  uses?: string;
  with?: Record<string, unknown>;
};
type WorkflowDoc = {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

const parse = (path: string) => Bun.YAML.parse(read(path)) as WorkflowDoc;

describe("pr-template.yml (reusable)", () => {
  const path = ".github/workflows/pr-template.yml";
  const text = read(path);
  const doc = parse(path);
  const inputs = (doc.on?.workflow_call as { inputs: Record<string, { type: string; default?: unknown }> }).inputs;

  test("triggers only on workflow_call and exposes the documented inputs and defaults", () => {
    expect(Object.keys(doc.on ?? {})).toEqual(["workflow_call"]);
    expect(inputs.mode).toMatchObject({ type: "string", default: "check" });
    expect(inputs.auto_format).toMatchObject({ type: "boolean", default: false });
    expect(inputs.skip_drafts).toMatchObject({ type: "boolean", default: true });
    expect(inputs.skip_branch_prefixes).toMatchObject({
      type: "string",
      default: "design/,release-please--,dependabot/",
    });
    expect(inputs.skip_label).toMatchObject({ type: "string", default: "skip-pr-template" });
    expect(inputs.operator).toMatchObject({ type: "string", default: "" });
    expect(inputs.mention).toBeUndefined();
    expect(inputs.allow_breaking).toMatchObject({ type: "boolean", default: false });
    expect(inputs.bun_version).toMatchObject({ type: "string", default: "1.5.0" });
  });

  test("makes zero LLM calls, takes no secrets, and never checks out pull request code", () => {
    const code = text
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/ANTHROPIC|CLAUDE_CODE|TYPESAFE_API_KEY|secrets\./);
    expect((doc.on?.workflow_call as { secrets?: unknown }).secrets).toBeUndefined();
    expect(code).not.toContain("pull_request.head.sha");
    expect(code).not.toContain("refs/pull/");
    for (const [name, job] of Object.entries(doc.jobs)) {
      const checkouts = (job.steps ?? []).filter((s) => s.uses?.startsWith("actions/checkout"));
      expect(checkouts, `job ${name} checks out only the engine`).toHaveLength(1);
      expect(checkouts[0]?.with).toMatchObject({
        repository: "${{ job.workflow_repository }}",
        ref: "${{ job.workflow_sha }}",
        path: "engine",
        "persist-credentials": false,
      });
    }
  });

  test("check job is strictly read-only; opt-in format jobs omit job permissions so read-only callers are never blocked", () => {
    expect(Object.keys(doc.jobs)).toEqual(["check", "format", "format-on-demand"]);
    expect(doc.permissions).toBeUndefined();
    expect(doc.jobs.check?.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(doc.jobs.format?.permissions).toBeUndefined();
    expect(doc.jobs["format-on-demand"]?.permissions).toBeUndefined();
  });

  test("check and format never skip on the event's label: a skipped job reports success and would hide a failing check", () => {
    for (const jobName of ["check", "format"] as const) {
      const cond = String(doc.jobs[jobName]?.if ?? "");
      expect(cond, jobName).not.toContain("github.event.action");
      expect(cond, jobName).not.toContain("github.event.label");
    }
  });

  test("every step after gate in check and format is gated on steps.gate.outputs.skip != 'true'", () => {
    for (const jobName of ["check", "format"] as const) {
      const steps = doc.jobs[jobName]?.steps ?? [];
      const gateIdx = steps.findIndex((s) => s.id === "gate");
      expect(gateIdx, jobName).toBeGreaterThan(-1);
      const after = steps.slice(gateIdx + 1);
      expect(after.length, jobName).toBeGreaterThan(0);
      for (const step of after) {
        expect(step.if, `${jobName}: ${step.name}`).toContain("steps.gate.outputs.skip != 'true'");
      }
    }
  });

  test("runs the engine from engine/ with --no-env-file and never interpolates expressions into shell scripts", () => {
    for (const [name, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run) {
          expect(step.run, `${name}: ${step.name}`).not.toContain("${{");
        }
      }
      const runner = (job.steps ?? []).find((s) => s.run?.includes("src/pr-template/workflow.ts"));
      expect(runner, `job ${name} runs src/pr-template/workflow.ts`).toBeDefined();
      expect(runner?.["working-directory"]).toBe("engine");
      expect(runner?.run).toContain("bun --no-env-file --config=bunfig.toml src/pr-template/workflow.ts");
    }
  });

  test("format-on-demand is strictly operator-gated, non-bot, PR-only, and checks placeholder operator", () => {
    const job = doc.jobs["format-on-demand"]!;
    const gate = job.if ?? "";
    expect(gate).toContain("github.event_name == 'issue_comment'");
    expect(gate).toContain("github.event.issue.pull_request");
    expect(gate).toContain("inputs.operator != ''");
    expect(gate).toContain("github.event.comment.user.type != 'Bot'");
    expect(gate).toContain(
      "contains(format(',{0},', inputs.operator), format(',{0},', github.event.comment.user.login))",
    );
    expect(gate).toContain("startsWith(github.event.comment.body, '/format-pr')");
    // Not a Wachiman mention, so the review workflow's comment job never answers it with a model call.
    expect(gate).not.toContain("/wachi");
    expect(gate).not.toContain("@claude");
    expect(job.concurrency).toMatchObject({ group: "wachiman-pr-template-format-${{ github.event.issue.number }}" });
    expect(doc.jobs.format?.concurrency).toMatchObject({ group: "wachiman-pr-template-format-${{ github.event.pull_request.number }}" });
    expect(job.steps?.[0]?.name).toBe("Check the operator input");
    const opCheck = job.steps?.[0]?.run ?? "";
    expect(opCheck).toContain("your-github-login");
    expect(opCheck).toContain("edit*");
    expect(opCheck).toContain("exit 1");
  });

  test("actionlint.yaml covers pr-template.yml for job.workflow_repository/sha", () => {
    const lintCfg = read(".github/actionlint.yaml");
    expect(lintCfg).toContain(".github/workflows/pr-template.yml:");
  });
});

describe("separation from review workflows", () => {
  test("review.yml, wachiman-platform.yml and review-platform.yml do not run pr-template", () => {
    for (const file of ["review.yml", "wachiman-platform.yml", "review-platform.yml"]) {
      const content = read(`.github/workflows/${file}`);
      expect(content, file).not.toContain("pr-template");
    }
  });

  test("wachiman-review.yml does not subscribe to pull_request edited", () => {
    const doc = parse(".github/workflows/wachiman-review.yml");
    const pr = doc.on?.pull_request as { types?: string[] };
    expect(pr?.types).not.toContain("edited");
  });
});

describe("caller template and dogfood enrollment", () => {
  test("templates/wachiman-pr-template-caller.yml is read-only by default and calls pr-template.yml@v1", () => {
    const text = read("templates/wachiman-pr-template-caller.yml");
    const doc = parse("templates/wachiman-pr-template-caller.yml");
    const pr = doc.on?.pull_request as { types?: string[] };
    expect(pr?.types).toEqual(expect.arrayContaining(["opened", "edited", "synchronize", "ready_for_review"]));
    expect(doc.on?.issue_comment).toBeUndefined();
    expect(doc.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(doc.jobs["pr-template"]?.uses).toBe("niway-dev/wachiman/.github/workflows/pr-template.yml@v1");
    expect(text).toContain("pull-requests: write");
    expect(text).toContain("auto_format: true");
    expect(text).toContain("/format-pr");
  });

  test(".github/workflows/wachiman-pr-template.yml enrolls this repo with read-only permissions", () => {
    const doc = parse(".github/workflows/wachiman-pr-template.yml");
    const pr = doc.on?.pull_request as { types?: string[] };
    expect(pr?.types).toEqual(expect.arrayContaining(["opened", "edited", "synchronize", "ready_for_review"]));
    expect(doc.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(doc.jobs["pr-template"]?.uses).toBe("./.github/workflows/pr-template.yml");
  });
});
