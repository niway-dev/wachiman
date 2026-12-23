import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const WORKFLOW_FILES = ["review.yml", "wachiman-platform.yml", "review-platform.yml"] as const;

interface WorkflowStep {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}
interface Workflow {
  on?: {
    workflow_call: {
      inputs: Record<string, { type?: string; default?: unknown; description?: string }>;
      secrets: Record<string, { required?: boolean }>;
    };
  };
  true?: Workflow["on"];
  jobs: Record<string, { steps: WorkflowStep[] }>;
}
const parsedFile = (file: string) => Bun.YAML.parse(read(`.github/workflows/${file}`)) as Workflow;

describe("OpenCode in the reusable review workflow", () => {
  test("declares the OpenCode version/hash inputs and optional CI credential secrets in every workflow file", () => {
    for (const file of WORKFLOW_FILES) {
      const workflow = parsedFile(file);
      const call = (workflow.on ?? workflow.true)!.workflow_call;
      expect(call.inputs.opencode_version, file).toMatchObject({ type: "string", default: "2.6.6" });
      expect(call.inputs.opencode_sha256, file).toMatchObject({ type: "string", default: "" });
      expect(call.inputs.provider.description, file).toContain("opencode");
      expect(call.inputs.provider.description, file).not.toContain("only claude-code exists");
      expect(call.secrets.OPENCODE_AUTH_JSON, file).toMatchObject({ required: false });
      expect(call.secrets.OPENCODE_API_KEY, file).toMatchObject({ required: false });
    }
  });

  test("installs only the selected provider CLI in all three jobs of every workflow file", () => {
    for (const file of WORKFLOW_FILES) {
      const jobs = parsedFile(file).jobs;
      expect(Object.keys(jobs), file).toEqual(["review", "threads", "on-demand"]);
      for (const [name, job] of Object.entries(jobs)) {
        const claude = job.steps.find((s) => s.name === "Install Claude Code");
        const opencode = job.steps.find((s) => s.name === "Install OpenCode");
        expect(claude?.if, `${file} ${name} Claude gate`).toContain("inputs.provider == 'claude-code'");
        expect(opencode?.if, `${file} ${name} OpenCode gate`).toContain("inputs.provider == 'opencode'");
        expect(opencode?.run, `${file} ${name}`).toContain("bash engine/src/install-opencode.sh");
        expect(opencode?.run, `${file} ${name}`).toContain('"$OPENCODE_INSTALL_DIR" >> "$GITHUB_PATH"');
        expect(opencode?.env, `${file} ${name}`).toMatchObject({
          OPENCODE_VERSION: "${{ inputs.opencode_version }}",
          OPENCODE_SHA256: "${{ inputs.opencode_sha256 }}",
          OPENCODE_INSTALL_DIR: "${{ runner.temp }}/opencode-bin",
        });
      }
    }
  });

  test("passes both OpenCode secrets to every engine step of every workflow file", () => {
    for (const file of WORKFLOW_FILES) {
      const jobs = parsedFile(file).jobs;
      for (const [name, job] of Object.entries(jobs)) {
        const engine = job.steps.filter((s) => s.env && "WACHIMAN_OPERATOR" in s.env);
        expect(engine.length, `${file} ${name}`).toBe(1);
        for (const step of engine) {
          expect(step.env!.OPENCODE_AUTH_JSON, `${file} ${name}`).toBe("${{ secrets.OPENCODE_AUTH_JSON }}");
          expect(step.env!.OPENCODE_API_KEY, `${file} ${name}`).toBe("${{ secrets.OPENCODE_API_KEY }}");
        }
      }
    }
  });

  test("the caller template carries concise commented OpenCode options", () => {
    const template = read("templates/wachiman-review-caller.yml");
    expect(template).toContain("# provider: opencode");
    expect(template).toContain("# OPENCODE_AUTH_JSON: ${{ secrets.OPENCODE_AUTH_JSON }}");
    expect(template).toContain("# OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}");
    expect(template).toContain("opencode auth export --standalone opencode");
  });
});
