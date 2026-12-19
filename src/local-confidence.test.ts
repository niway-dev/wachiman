import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "./config";
import { CLAIMS_SCHEMA } from "./fidelity/claims-call";
import { parseLocalArgs, runLocal } from "./local";
import { parseAskArgs } from "./local-ask";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "./providers/types";
import { PINNED_ENV } from "./test-config";
import { branchRepo, removeTempRepos, type BranchRepo } from "../test/support/temp-repo";

// `wachiman local --confidence <file>`: PR Confidence on the laptop, with a fake provider. Nothing here starts `claude`.

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const FILES = ["CLAUDE.md", "img.png", "src/a.ts", "src/b.ts", "src/new.ts"];

class FakeProvider implements ProviderAdapter {
  readonly name = "claude-code";
  readonly requests: ProviderRequest[] = [];
  preflight() {}
  modelLabel() {
    return "Fake Model 1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const base = { costUsd: 0.01, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {} };
    if (request.outputSchema === CLAIMS_SCHEMA)
      return { ...base, structuredOutput: { claims: [{ text: "Adds a new module.", vague: false }] } };
    return {
      ...base,
      structuredOutput: {
        files_reviewed: FILES,
        files_skipped: [],
        findings: [],
        contracts: [],
        thread_replies: [],
        summary: "clean",
        claim_assignments: FILES.map((path) => ({ path, claim: 0, verdict: "supports", evidence: [{ path, line: 1 }] })),
      },
    };
  }
  get claimsCalls() {
    return this.requests.filter((r) => r.outputSchema === CLAIMS_SCHEMA);
  }
}

async function grade(args: string[], repo: BranchRepo, provider: FakeProvider) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = temp("wachiman-home-");
  const env = { ...PINNED_ENV, HOME: home, WACHIMAN_HOME: join(home, ".wachiman"), WACHIMAN_TELEMETRY: "0", PATH: process.env.PATH };
  const code = await runLocal(
    parseLocalArgs(args),
    repo.dir,
    env,
    { stdout: (t) => stdout.push(t), stderr: (l) => stderr.push(l), engineVersion: "0" },
    {
      spawn: () => ({ status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), stderr: "", error: undefined }),
      getProvider: () => provider,
    },
  );
  return { code, stdout: stdout.join(""), stderr: stderr.join("\n") };
}

const prFile = (extra: Record<string, unknown> = {}) => {
  const file = join(temp("wachiman-pr-"), "pr.json");
  writeFileSync(
    file,
    JSON.stringify({ title: "Add a module", body: "Adds a new module.", number: 12, url: "https://github.com/o/r/pull/12", ...extra }),
  );
  return file;
};

describe("wachiman local --confidence", () => {
  test("--commit with --format json returns a graded fidelity, the change stays a branch, and the claims call is made once", async () => {
    const repo = branchRepo();
    const provider = new FakeProvider();
    const r = await grade(["--commit", repo.head, "--confidence", prFile(), "--format", "json"], repo, provider);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result.format).toBe("wachiman.review-result/2");
    // A branch, so the run `--history` stores matches the change `wachiman ask` rebuilds from git.
    expect(result.change.kind).toBe("branch");
    expect(result.change.title).toBe("Add a module");
    expect(result.change.description).toBe("Adds a new module.");
    expect(result.change.identifier).toBe("#12");
    expect(result.change.repository.url).toBe("https://github.com/o/r");
    expect(["A", "A-", "B", "C", "cannot say"]).toContain(result.fidelity.grade);
    expect(result.fidelity.claims).toHaveLength(1);
    expect(provider.claimsCalls).toHaveLength(1);
    expect(r.stderr).toContain("confidence: on (graded against pull request #12");
  }, 30_000);

  test("without the flag there is no fidelity and no claims call", async () => {
    const repo = branchRepo();
    const provider = new FakeProvider();
    const r = await grade(["--commit", repo.head, "--format", "json"], repo, provider);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result).not.toHaveProperty("fidelity");
    expect(provider.claimsCalls).toHaveLength(0);
  }, 30_000);

  test("terminal and markdown reports end with the rendered block, linked to the reviewed commit", async () => {
    const repo = branchRepo();
    for (const format of ["markdown", "terminal"]) {
      const r = await grade(["--commit", repo.head, "--confidence", prFile(), "--format", format], repo, new FakeProvider());
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("<!-- wachiman:confidence:start -->");
      expect(r.stdout).toContain("PR Confidence");
    }
  }, 60_000);

  test("a terminal escape in a model-written claim does not reach the report", async () => {
    const repo = branchRepo();
    const provider = new FakeProvider();
    const run = provider.run.bind(provider);
    provider.run = async (request) => {
      const r = await run(request);
      return request.outputSchema === CLAIMS_SCHEMA
        ? { ...r, structuredOutput: { claims: [{ text: "Adds \u001b[31ma module.", vague: false }] } }
        : r;
    };
    const r = await grade(["--commit", repo.head, "--confidence", prFile(), "--format", "terminal"], repo, provider);
    expect(r.code).toBe(0);
    const block = r.stdout.slice(r.stdout.indexOf("<!-- wachiman:confidence:start -->"));
    expect(block).not.toContain("\u001b");
  }, 30_000);

  test("refuses what it cannot grade, before any call", () => {
    const f = prFile();
    expect(() => parseLocalArgs(["--working-tree", "all", "--confidence", f])).toThrow(UsageError);
    expect(() => parseLocalArgs(["--confidence", f, "src/a.ts"])).toThrow("takes no paths");
    expect(() => parseLocalArgs(["--confidence", f, "--format", "json", "--result-version", "1"])).toThrow("result /2");
    expect(() => parseLocalArgs(["--confidence", f, "--input", f])).toThrow("--input");
    expect(() => parseLocalArgs(["--confidence", "/nonexistent/pr.json"])).toThrow("does not exist");
    // `ask` reads a stored run; it grades nothing.
    expect(() => parseAskArgs(["--confidence", f, "why?"])).toThrow("Unknown option --confidence");
  });

  test("the body loses Wachiman's own block, and a url without /pull/<n> is refused", async () => {
    const repo = branchRepo();
    const body = "Adds a new module.\n<!-- wachiman:confidence:start -->\nold\n<!-- wachiman:confidence:end -->";
    const r = await grade(["--commit", repo.head, "--confidence", prFile({ body }), "--format", "json"], repo, new FakeProvider());
    expect(JSON.parse(r.stdout).change.description.trim()).toBe("Adds a new module.");
    await expect(
      grade(["--commit", repo.head, "--confidence", prFile({ url: "https://github.com/o/r/issues/3" })], repo, new FakeProvider()),
    ).rejects.toThrow("url");
  }, 30_000);

  test("a malformed file is a usage error naming the field, and nothing is called", async () => {
    const repo = branchRepo();
    const provider = new FakeProvider();
    await expect(grade(["--commit", repo.head, "--confidence", prFile({ title: 5 })], repo, provider)).rejects.toThrow("title");
    expect(provider.requests).toHaveLength(0);
  });
});
