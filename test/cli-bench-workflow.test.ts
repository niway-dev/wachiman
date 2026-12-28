/**
 * cli-bench.yml keeps the code it measures away from a token that can write. These read the workflow
 * file, and run the shell of the two write jobs against a stub `gh` and a local repository. They also
 * check when a benchmark runs: on a fork, both cli-bench.yml and pipeline-bench.yml wait for a label.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
};
type Job = { needs?: string; if?: string; permissions?: Record<string, string>; steps: Step[] };

const text = readFileSync(join(import.meta.dir, "../.github/workflows/cli-bench.yml"), "utf8");
const doc = Bun.YAML.parse(text) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> };
const { compare, comment, "measure-main": measureMain, history } = doc.jobs as Record<string, Job>;
const shell = (job: Job) => job.steps.map((s) => s.run ?? "").join("\n");
const uses = (job: Job, action: string) => job.steps.find((s) => s.uses?.startsWith(`${action}@`));
const script = (job: Job, name: string) => job.steps.find((s) => s.name === name)!.run!;

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-cli-bench-workflow-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("cli-bench.yml: permissions", () => {
  test("only the comment and history jobs can write, and each only what it needs", () => {
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(Object.fromEntries(Object.entries(doc.jobs).map(([name, job]) => [name, job.permissions]))).toEqual({
      compare: { contents: "read" },
      comment: { "pull-requests": "write" },
      "measure-main": { contents: "read" },
      history: { contents: "write" },
    });
    expect(Object.keys(doc.on)).toEqual(["pull_request", "push"]);
  });

  test("a job that can write checks out, installs and runs nothing from the repository", () => {
    for (const job of [comment, history]) {
      expect(job.steps.filter((s) => s.uses).map((s) => s.uses!.split("@")[0])).toEqual(["actions/download-artifact"]);
      expect(shell(job)).not.toMatch(/\b(bunx?|npm|npx|node)\b|scripts\/|ci-install/);
    }
  });

  test("the measuring jobs never see the token and keep no git credentials", () => {
    for (const job of [compare, measureMain]) {
      expect(JSON.stringify(job.steps)).not.toMatch(/github\.token|secrets\./);
      for (const s of job.steps.filter((x) => x.uses?.startsWith("actions/checkout@"))) expect(s.with?.["persist-credentials"]).toBe(false);
    }
  });

  test("every action is pinned to a full commit, and no expression is written into a shell script", () => {
    for (const job of Object.values(doc.jobs)) {
      for (const s of job.steps) {
        if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
        expect(s.run ?? "").not.toContain("${{");
      }
    }
  });
});

describe("cli-bench.yml: the jobs fit together", () => {
  test("each write job waits for its measurement and downloads the artifact it uploaded", () => {
    expect(comment.needs).toBe("compare");
    expect(history.needs).toBe("measure-main");
    expect(uses(comment, "actions/download-artifact")?.with?.name).toBe(uses(compare, "actions/upload-artifact")?.with?.name);
    expect(uses(history, "actions/download-artifact")?.with?.name).toBe(uses(measureMain, "actions/upload-artifact")?.with?.name);
  });

  test("a regression turns compare red after the upload, and the comment is still posted", () => {
    const upload = compare.steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"));
    const fail = compare.steps.findIndex((s) => s.name === "Fail when a case regressed");
    expect(compare.steps[upload].if).toBe("always()");
    expect(fail).toBe(compare.steps.length - 1);
    expect(upload).toBeLessThan(fail);
    expect(compare.steps[fail].run).toContain('[ "$STATUS" = 0 ]');
    expect(compare.steps[fail].env?.STATUS).toBe("${{ steps.compare.outputs.status }}");
    expect(comment.if).toContain("always()");
    expect(comment.if).toContain("needs.compare.result == 'failure'");
  });

  test("a fork and Dependabot get the job summary only", () => {
    expect(comment.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(comment.if).toContain("github.actor != 'dependabot[bot]'");
    expect(script(compare, "Compare")).toContain('>> "$GITHUB_STEP_SUMMARY"');
  });
});

// A benchmark of a fork's pull request starts only when a maintainer labels it `bench:run`.
const SAME = "github.event.pull_request.head.repo.full_name == github.repository";
const FORK = "github.event.pull_request.head.repo.full_name != github.repository";
const carries = (label: string) => `contains(github.event.pull_request.labels.*.name, '${label}')`;
const added = (label: string) => `github.event.label.name == '${label}'`;
const squash = (expression: string) => expression.replace(/\s+/g, " ").trim();
const pipelineText = readFileSync(join(import.meta.dir, "../.github/workflows/pipeline-bench.yml"), "utf8");
const pipeline = Bun.YAML.parse(pipelineText) as {
  on: { pull_request: { types: string[] } };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: { bench: { if: string } };
};

describe("benchmarks on a fork are opt-in", () => {
  test("both workflows listen for the label being added", () => {
    const cli = doc.on.pull_request as { types: string[] };
    for (const { types } of [cli, pipeline.on.pull_request]) expect(types).toEqual(["opened", "synchronize", "reopened", "labeled"]);
  });

  test("cli-bench.yml runs a fork only with `bench:run`, and no label starts it on this repository", () => {
    expect(squash(compare.if!)).toBe(
      "github.event_name == 'pull_request' && " +
        `((${SAME} && github.event.action != 'labeled') || ` +
        `(${FORK} && ${carries("bench:run")} && (github.event.action != 'labeled' || ${added("bench:run")})))`,
    );
  });

  test("pipeline-bench.yml runs a fork only with `bench:run` or `bench:extreme`", () => {
    expect(squash(pipeline.jobs.bench.if)).toBe(
      "github.event_name != 'pull_request' || " +
        `(${SAME} && (github.event.action != 'labeled' || ${added("bench:extreme")})) || ` +
        `(${FORK} && (${carries("bench:run")} || ${carries("bench:extreme")}) && ` +
        `(github.event.action != 'labeled' || ${added("bench:run")} || ${added("bench:extreme")}))`,
    );
  });

  test("a label that starts no benchmark gets its own concurrency group, so it cancels none", () => {
    const own = "&& format('-{0}', github.run_id) || '' }}";
    const cli = (compare as Job & { concurrency: { group: string } }).concurrency.group;
    expect(cli).toBe(
      "cli-bench-compare-${{ github.event.pull_request.number }}${{ github.event.action == 'labeled' && " +
        `(github.event.label.name != 'bench:run' || ${SAME}) ${own}`,
    );
    expect(pipeline.concurrency.group).toBe(
      "pipeline-bench-${{ github.event.pull_request.number || github.ref }}${{ github.event.action == 'labeled' && " +
        `github.event.label.name != 'bench:extreme' && (github.event.label.name != 'bench:run' || ${SAME}) ${own}`,
    );
  });
});

/** Runs a step the way GitHub does (`bash -e`), in `cwd`. */
const run = (body: string, cwd: string, env: Record<string, string>) =>
  spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", body], { cwd, encoding: "utf8", env: { ...process.env, ...env } });

describe("cli-bench.yml: posting the comment", () => {
  const MARKER = "<!-- wachiman-cli-bench -->";

  /** Posts with a `gh` that lists `existing` as the comment's id, and returns the write it was asked for. */
  function post(artifact: string | null, existing: string) {
    const dir = temp();
    writeFileSync(
      join(dir, "gh"),
      `#!/usr/bin/env bash\nif [ "$2" = --paginate ]; then printf '%s' "$EXISTING"; exit 0; fi\nprintf '%s\\n' "$*" >> "$LOG"\ncat bench/comment.md > "$LOG.body"\n`,
    );
    chmodSync(join(dir, "gh"), 0o755);
    if (artifact !== null) {
      mkdirSync(join(dir, "bench"));
      writeFileSync(join(dir, "bench/comment.md"), artifact);
    }
    const log = join(dir, "log");
    const done = run(script(comment, "Post or update the comment"), dir, {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      LOG: log,
      EXISTING: existing,
      REPO: "o/r",
      PR: "7",
      HEAD_SHA: "abcdef1234567890",
    });
    expect(done.status, done.stderr).toBe(0);
    return { call: readFileSync(log, "utf8").trim(), body: readFileSync(`${log}.body`, "utf8") };
  }

  test("creates the comment, then updates the same one", () => {
    const table = `${MARKER}\n### table\n`;
    expect(post(table, "")).toEqual({ call: "api --method POST repos/o/r/issues/7/comments -F body=@bench/comment.md", body: table });
    expect(post(table, "55\n").call).toBe("api --method PATCH repos/o/r/issues/comments/55 -F body=@bench/comment.md");
  });

  test("with no artifact, or one without the marker, it posts a note that names the head and keeps the marker", () => {
    for (const artifact of [null, "", "something else\n"]) {
      const { body } = post(artifact, "55\n");
      expect(body.split("\n")[0]).toBe(MARKER);
      expect(body).toContain("The measurement for head abcdef1 left no comparison to show.");
    }
  });
});

describe("cli-bench.yml: appending to the history", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const line = (commit: string) => JSON.stringify({ commit, date: "2026-01-01T00:00:00.000Z", cases: {} });

  /** A local bare repository stands in for GitHub, through git's `insteadOf`. */
  function remote() {
    const dir = temp();
    const bare = join(dir, "remote.git");
    expect(spawnSync("git", ["init", "-q", "--bare", bare]).status).toBe(0);
    writeFileSync(join(dir, "gitconfig"), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/o/r.git\n`);
    const append = (entry: string) => {
      const cwd = temp();
      mkdirSync(join(cwd, "bench"));
      writeFileSync(join(cwd, "bench/entry.jsonl"), entry);
      return run(script(history, "Append to the cli-bench-history branch"), cwd, {
        GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GH_TOKEN: "t",
        REPO: "o/r",
        GITHUB_SHA: SHA,
        RUNNER_TEMP: cwd,
      });
    };
    const lines = () => {
      const shown = spawnSync("git", ["-C", bare, "show", "cli-bench-history:cli-bench-history.jsonl"], { encoding: "utf8" });
      return shown.status === 0 ? shown.stdout.trimEnd().split("\n") : [];
    };
    return { append, lines };
  }

  test("creates the branch, appends one line, and records a commit once", () => {
    const { append, lines } = remote();
    const first = append(`${line("0123456")}\n`);
    expect(first.status, first.stderr).toBe(0);
    expect(lines()).toEqual([line("0123456")]);
    const again = append(`${line("0123456")}\n`);
    expect(again.stdout).toContain("commit already recorded");
    const longer = append(`${line("01234567")}\n`);
    expect(longer.status, longer.stderr).toBe(0);
    expect(lines()).toEqual([line("0123456"), line("01234567")]);
  });

  test("refuses anything but one JSON object that names the pushed commit", () => {
    const { append, lines } = remote();
    for (const bad of [
      "",
      "not json\n",
      "[]\n",
      "{}\n",
      `${line("fffffff")}\n`,
      `${line("")}\n`,
      `${line("0123456")}\n${line("0123456")}\n`,
    ]) {
      expect(append(bad).status, bad).not.toBe(0);
    }
    expect(lines()).toEqual([]);
  });

  test("the line is built where the code runs, before the upload", () => {
    const build = measureMain.steps.findIndex((s) => s.run?.includes("cli-bench-history.ts --append"));
    expect(measureMain.steps[build].run).toContain("bench/entry.jsonl");
    expect(build).toBeLessThan(measureMain.steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@")));
    expect(existsSync(join(import.meta.dir, "../scripts/cli-bench-history.ts"))).toBe(true);
  });
});
