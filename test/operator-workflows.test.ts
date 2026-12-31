import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Every reusable workflow validates the raw `operator` input with the same bash step. The check
// runs before any paid work and must agree with the engine's validation: comma-separated GitHub
// logins with no whitespace, no empty entries and no placeholder logins.
const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const FILES = [
  ".github/workflows/review.yml",
  ".github/workflows/wachiman-platform.yml",
  ".github/workflows/review-platform.yml",
  ".github/workflows/wachiman-memory.yml",
  ".github/workflows/wachiman-memory-seed.yml",
  ".github/workflows/pr-template.yml",
];

type Step = { name?: string; env?: Record<string, string>; run?: string };
type Doc = { jobs?: Record<string, { steps?: Step[] }> };

const operatorChecks = (file: string): Step[] => {
  const doc = Bun.YAML.parse(read(file)) as Doc;
  return Object.values(doc.jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).filter((step) => step.name === "Check the operator input"),
  );
};

const hasBash4 = (): boolean => {
  const probe = spawnSync("bash", ["-c", 'printf %s "${BASH_VERSINFO[0]:-0}"'], {
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
  return probe.status === 0 && Number.parseInt(probe.stdout.trim(), 10) >= 4;
};

describe("the reusable workflows' operator input check", () => {
  const checks = FILES.flatMap((file) => operatorChecks(file).map((step) => ({ file, step })));
  const bashTest = hasBash4() ? test : test.skip;

  test("every reusable workflow has the same bash step, in every job that carries it", () => {
    expect(checks.map(({ file }) => file)).toEqual([
      ...Array.from({ length: 3 }, () => ".github/workflows/review.yml"),
      ...Array.from({ length: 3 }, () => ".github/workflows/wachiman-platform.yml"),
      ...Array.from({ length: 3 }, () => ".github/workflows/review-platform.yml"),
      ".github/workflows/wachiman-memory.yml",
      ".github/workflows/wachiman-memory-seed.yml",
      ".github/workflows/wachiman-memory-seed.yml",
      ".github/workflows/pr-template.yml",
    ]);
    const run = checks[0]?.step.run ?? "";
    expect(run).toContain("^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$");
    expect(run).not.toContain("${OPERATOR//[[:space:]]/}");
    for (const { file, step } of checks) {
      expect(step.run, file).toBe(run);
      expect(step.env?.OPERATOR, file).toBe("${{ inputs.operator }}");
    }
  });

  bashTest("the extracted step accepts single, comma-separated and Enterprise Managed User logins", () => {
    const run = checks[0]?.step.run ?? "";
    for (const operator of ["alice", "alice,bob", "alice_emu,Bob-2"]) {
      const result = spawnSync("bash", ["-c", run], {
        env: { PATH: process.env.PATH ?? "", OPERATOR: operator },
        encoding: "utf8",
      });
      expect(result.status, `${operator}: ${result.stderr} ${result.stdout}`).toBe(0);
    }
  });

  bashTest("the extracted step rejects empty entries, whitespace, newlines and placeholders", () => {
    const run = checks[0]?.step.run ?? "";
    for (const operator of [
      "",
      " ",
      "a,",
      ",a",
      "a,,b",
      "alice, bob",
      "alice bob",
      "alice\nbob",
      "alice,your-github-login",
      "alice,EDIT-THIS",
      "alice,edit-bot",
    ]) {
      const result = spawnSync("bash", ["-c", run], {
        env: { PATH: process.env.PATH ?? "", OPERATOR: operator },
        encoding: "utf8",
      });
      expect(result.status, `${operator}: ${result.stdout}`).not.toBe(0);
    }
  });
});
