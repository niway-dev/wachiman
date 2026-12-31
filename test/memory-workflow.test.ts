import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// AC9: the review jobs keep `contents: read`; memory is written by one separate job with its own token
// permissions, and that job never runs a model or reads the pull request's code.
const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
type Job = {
  permissions?: Record<string, string>;
  if?: string;
  steps: { name?: string; uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[];
};
const jobsOf = (path: string) => (Bun.YAML.parse(read(path)) as { jobs: Record<string, Job> }).jobs;

describe("the review workflows write nothing to the repository", () => {
  for (const file of ["review.yml", "wachiman-platform.yml", "review-platform.yml"]) {
    test(`${file}: no job holds contents: write, and every job reads contents`, () => {
      for (const [name, job] of Object.entries(jobsOf(`.github/workflows/${file}`))) {
        expect(job.permissions?.contents, `${file} job ${name}`).toBe("read");
      }
    });
  }
});

describe("the memory_proposals input reaches every engine step that parses a reply", () => {
  for (const file of ["review.yml", "wachiman-platform.yml", "review-platform.yml"]) {
    test(`${file}: the review, threads and comment steps all get WACHIMAN_MEMORY_PROPOSALS`, () => {
      const steps = Object.values(jobsOf(`.github/workflows/${file}`)).flatMap((j) => j.steps);
      for (const command of ["cli.ts review ", "cli.ts threads ", "cli.ts comment "]) {
        const step = steps.find((s) => s.run?.includes(command));
        expect(step, `${file} ${command}`).toBeDefined();
        expect(step!.env?.WACHIMAN_MEMORY_PROPOSALS, `${file} ${command}`).toBe("${{ inputs.memory_proposals }}");
      }
    });
  }
});

describe("wachiman-memory.yml", () => {
  const text = read(".github/workflows/wachiman-memory.yml");
  const jobs = jobsOf(".github/workflows/wachiman-memory.yml");

  test("has one job, and it is the only one that writes: contents and pull-requests, nothing else", () => {
    expect(Object.keys(jobs)).toEqual(["remember"]);
    expect(jobs.remember.permissions).toEqual({ contents: "write", "pull-requests": "write" });
  });

  test("starts only for the operator's reply that says remember, on a head in this repository, and never for a bot", () => {
    const gate = jobs.remember.if ?? "";
    expect(gate).toContain("github.event_name == 'pull_request_review_comment'");
    expect(gate).toContain(
      "contains(format(',{0},', inputs.operator), format(',{0},', github.event.comment.user.login))",
    );
    expect(gate).toContain("github.event.comment.user.type != 'Bot'");
    expect(gate).toContain("github.event.comment.in_reply_to_id");
    expect(gate).toContain("contains(github.event.comment.body, 'remember')");
    // The command word: the body starts with the mention, `/wachi` or `@claude`.
    expect(gate).toContain("startsWith(github.event.comment.body, inputs.mention)");
    expect(gate).toContain("startsWith(github.event.comment.body, '/wachi')");
    expect(gate).toContain("startsWith(github.event.comment.body, '@claude')");
    expect(gate).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    // The approval is the whole comment (the job checks the exact shape): a mention mid-body never starts it.
    expect(gate).not.toMatch(/contains\(github\.event\.comment\.body, (inputs\.mention|'\/wachi|'@claude)/);
  });

  test("passes no model credential and checks out the default branch, never the pull request's head", () => {
    expect(text).not.toMatch(/ANTHROPIC|CLAUDE_CODE|secrets\./);
    expect(text).not.toContain("pull_request.head.sha");
    const checkouts = jobs.remember.steps.filter((s) => s.uses?.startsWith("actions/checkout"));
    const repo = checkouts.find((s) => s.with?.path === "repo")!;
    expect(repo.with?.ref).toBe("${{ github.event.repository.default_branch }}");
    // The engine is never the repository's code, and it holds no credential.
    const engine = checkouts.find((s) => s.with?.path === "engine")!;
    expect(engine.with?.ref).toBe("${{ job.workflow_sha }}");
    expect(engine.with?.["persist-credentials"]).toBe(false);
  });

  test("runs the engine with --no-env-file and its own bunfig.toml, the comment only through the environment", () => {
    const run = jobs.remember.steps.find((s) => s.run?.includes("memory remember"))!;
    expect(run.run).toContain("bun --no-env-file --config=bunfig.toml src/cli.ts memory remember");
    expect(run.run).not.toContain("${{");
    expect(run.env?.REQUEST).toBe("${{ github.event.comment.body }}");
    expect(run.env?.WACHIMAN_OPERATOR).toBe("${{ inputs.operator }}");
  });

  test("hands the engine the comment's author and thread, the operator and the mention, and the git identity of the push", () => {
    const run = jobs.remember.steps.find((s) => s.run?.includes("memory remember"))!;
    expect(run.env).toMatchObject({
      GH_TOKEN: "${{ github.token }}",
      PR: "${{ github.event.pull_request.number }}",
      REQUEST: "${{ github.event.comment.body }}",
      WACHIMAN_COMMENT_AUTHOR: "${{ github.event.comment.user.login }}",
      WACHIMAN_COMMENT_IN_REPLY_TO: "${{ github.event.comment.in_reply_to_id }}",
      WACHIMAN_MENTION: "${{ inputs.mention }}",
      WACHIMAN_OPERATOR: "${{ inputs.operator }}",
    });
    for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
      expect(run.env?.[name], name).toBeTruthy();
    // The engine reads the repository from the runner's own variable, which the workflow does not override.
    expect(run.env?.GITHUB_REPOSITORY).toBeUndefined();
  });

  test("approvals never cancel one another: one concurrency group per comment, nothing cancelled", () => {
    // GitHub keeps one pending run per group, so a shared group would drop the second of three quick approvals.
    const job = jobs.remember as Job & { concurrency?: { group?: string; "cancel-in-progress"?: boolean } };
    expect(job.concurrency?.group).toBe("wachiman-memory-${{ github.event.comment.id }}");
    expect(job.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  test("names the repository setting a token needs to open the pull request", () => {
    expect(text).toContain("Allow GitHub Actions to create and approve pull requests");
  });
});

// AC11 (https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md decision 10): the remote seed is manual, its drafting job
// holds the model key and no write permission, and its writing job holds a write token and no model key.
describe("wachiman-memory-seed.yml", () => {
  const path = ".github/workflows/wachiman-memory-seed.yml";
  const text = read(path);
  const doc = Bun.YAML.parse(text) as {
    on: Record<string, unknown>;
    jobs: Record<
      string,
      Omit<Job, "steps"> & {
        needs?: string;
        steps: { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }[];
      }
    >;
  };
  const writes = (perms: Record<string, string> | undefined) => Object.values(perms ?? {}).some((v) => v === "write");

  test("its only trigger is workflow_call, and it takes the operator input", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_call"]);
    const call = doc.on.workflow_call as { inputs: Record<string, { required?: boolean }> };
    expect(call.inputs.operator.required).toBe(true);
  });

  test("the draft job has read permissions only, and the write job needs it and writes contents and pull requests", () => {
    expect(Object.keys(doc.jobs)).toEqual(["draft", "write"]);
    expect(doc.jobs.draft.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(writes(doc.jobs.draft.permissions)).toBe(false);
    expect(doc.jobs.write.needs).toBe("draft");
    expect(doc.jobs.write.permissions).toEqual({ contents: "write", "pull-requests": "write" });
  });

  test("the model key reaches the draft job's step and never the write job", () => {
    const draftEnv = JSON.stringify(doc.jobs.draft.steps.map((s) => s.env ?? {}));
    expect(draftEnv).toContain("secrets.ANTHROPIC_API_KEY");
    const writeJob = JSON.stringify(doc.jobs.write);
    expect(writeJob).not.toMatch(/ANTHROPIC|CLAUDE_CODE|secrets\./);
  });

  test("both jobs run only when the actor is the operator input", () => {
    for (const job of Object.values(doc.jobs))
      expect(job.if).toContain("contains(format(',{0},', inputs.operator), format(',{0},', github.actor))");
  });

  test("the draft job installs the pinned Claude Code binary before it drafts, like review.yml", () => {
    const steps = doc.jobs.draft.steps;
    const install = steps.findIndex((s) => s.run?.includes("engine/src/install-claude-code.sh"));
    const draft = steps.findIndex((s) => s.run?.includes("memory seed --force"));
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(draft);
    expect(steps[install].env?.CLAUDE_CODE_VERSION).toBe("${{ inputs.claude_code_version }}");
    expect(steps[install].env?.CLAUDE_CODE_SHA256).toBe("${{ inputs.claude_code_sha256 }}");
    expect(steps[install].run).toContain('"$CLAUDE_INSTALL_DIR" >> "$GITHUB_PATH"');
    const inputs = (doc.on.workflow_call as { inputs: Record<string, { default?: string }> }).inputs;
    const review = Bun.YAML.parse(read(".github/workflows/review.yml")) as typeof doc;
    const reviewInputs = (review.on.workflow_call as { inputs: Record<string, { default?: string }> }).inputs;
    expect(inputs.claude_code_version.default).toBe(reviewInputs.claude_code_version.default);
  });

  test("the draft job hands drafts.json on as an artifact and the write job reads it with --write-remote", () => {
    expect(doc.jobs.draft.steps.some((s) => s.uses?.startsWith("actions/upload-artifact"))).toBe(true);
    expect(doc.jobs.draft.steps.some((s) => s.run?.includes("memory seed --force --format json --output"))).toBe(true);
    expect(doc.jobs.write.steps.some((s) => s.uses?.startsWith("actions/download-artifact"))).toBe(true);
    expect(doc.jobs.write.steps.some((s) => s.run?.includes("memory seed --write-remote"))).toBe(true);
  });

  test("the engine comes from the workflow's own version, run with --no-env-file, and the draft job keeps no git credential", () => {
    for (const job of Object.values(doc.jobs)) {
      const engine = job.steps.find((s) => s.uses?.startsWith("actions/checkout") && s.with?.path === "engine")!;
      expect(engine.with?.ref).toBe("${{ job.workflow_sha }}");
      expect(job.steps.some((s) => s.run?.includes("bun --no-env-file --config=bunfig.toml"))).toBe(true);
    }
    const repo = doc.jobs.draft.steps.find((s) => s.uses?.startsWith("actions/checkout") && s.with?.path === "repo")!;
    expect(repo.with?.["persist-credentials"]).toBe(false);
    expect(repo.with?.["fetch-depth"]).toBe(0);
  });
});
