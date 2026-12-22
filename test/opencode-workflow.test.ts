import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const review = read(".github/workflows/review.yml");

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
const parsed = () => Bun.YAML.parse(review) as Workflow;
const call = () => parsed().on ?? parsed().true!;

describe("OpenCode in the reusable review workflow", () => {
  test("declares the OpenCode version/hash inputs and optional CI credential secrets", () => {
    const inputs = call().workflow_call.inputs;
    expect(inputs.opencode_version).toMatchObject({ type: "string", default: "2.6.6" });
    expect(inputs.opencode_sha256).toMatchObject({ type: "string", default: "" });
    expect(inputs.provider.description).toContain("opencode");
    expect(inputs.provider.description).not.toContain("only claude-code exists");
    const secrets = call().workflow_call.secrets;
    expect(secrets.OPENCODE_AUTH_JSON).toMatchObject({ required: false });
    expect(secrets.OPENCODE_API_KEY).toMatchObject({ required: false });
  });

  test("installs only the selected provider CLI in all three jobs", () => {
    const jobs = parsed().jobs;
    expect(Object.keys(jobs)).toEqual(["review", "threads", "on-demand"]);
    for (const [name, job] of Object.entries(jobs)) {
      const claude = job.steps.find((s) => s.name === "Install Claude Code");
      const opencode = job.steps.find((s) => s.name === "Install OpenCode");
      expect(claude?.if, `${name} Claude gate`).toContain("inputs.provider == 'claude-code'");
      expect(opencode?.if, `${name} OpenCode gate`).toContain("inputs.provider == 'opencode'");
      expect(opencode?.run).toContain("bash engine/src/install-opencode.sh");
      expect(opencode?.run).toContain('"$OPENCODE_INSTALL_DIR" >> "$GITHUB_PATH"');
      expect(opencode?.env).toMatchObject({
        OPENCODE_VERSION: "${{ inputs.opencode_version }}",
        OPENCODE_SHA256: "${{ inputs.opencode_sha256 }}",
        OPENCODE_INSTALL_DIR: "${{ runner.temp }}/opencode-bin",
      });
    }
  });

  test("passes both OpenCode secrets to every engine step", () => {
    const jobs = parsed().jobs;
    for (const [name, job] of Object.entries(jobs)) {
      const engine = job.steps.filter((s) => s.env && "WACHIMAN_OPERATOR" in s.env);
      expect(engine.length, name).toBe(1);
      for (const step of engine) {
        expect(step.env!.OPENCODE_AUTH_JSON).toBe("${{ secrets.OPENCODE_AUTH_JSON }}");
        expect(step.env!.OPENCODE_API_KEY).toBe("${{ secrets.OPENCODE_API_KEY }}");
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
