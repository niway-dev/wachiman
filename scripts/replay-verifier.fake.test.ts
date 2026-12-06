import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError, loadConfig } from "../src/config";
import {
  reviewChange,
  reviewOptionsOf,
  replayVerifier,
  type CoreDeps,
  type Finding,
  type ReviewInput,
  type ReviewResult,
} from "../src/engine";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "../src/providers/types";
import { hunksOf, parseArgs, replay } from "./replay-verifier";

class FakeProvider implements ProviderAdapter {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly script: ((request: ProviderRequest) => Partial<ProviderResult>)[]) {}
  preflight() {}
  modelLabel() {
    return "Fake Model 1 via Fake CLI 0.1";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error("the fake provider has no answer left");
    return { costUsd: 0, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step(request) };
  }
}

const ROOT = join(import.meta.dir, "..");
const branchFixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/formats/review-input.branch.json"), "utf8"));

function branchInput(): ReviewInput {
  const headDir = mkdtempSync(join(tmpdir(), "replay-head-"));
  mkdirSync(join(headDir, "src"));
  mkdirSync(join(headDir, "assets"));
  writeFileSync(join(headDir, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n");
  writeFileSync(join(headDir, "src/b.ts"), "export const d = 4;\nexport const e = 5;\n");
  writeFileSync(join(headDir, "assets/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
  return { ...structuredClone(branchFixture), headDir };
}

const finding = (line: number, title: string): Finding => ({
  path: "src/a.ts",
  line,
  severity: "fix",
  topic: "bug",
  confidence: "high",
  title,
  body: "b",
});
const findings = [finding(1, "a is refuted"), finding(2, "b is kept"), finding(3, "c is unanswered")];

const batch = () => ({
  costUsd: 0.2,
  structuredOutput: { files_reviewed: ["src/a.ts"], files_skipped: [], findings, thread_replies: [], summary: "s" },
});
const verdicts = () => ({
  costUsd: 0.3,
  structuredOutput: {
    verdicts: [
      {
        id: "c1",
        verdict: "refuted",
        reason: "a is set on line 1",
        checked: [{ snapshot: "head", path: "src/a.ts", line: 1 }],
        disproof: { snapshot: "head", path: "src/a.ts", line: 1 },
      },
      { id: "c2", verdict: "supported", reason: "b is wrong", checked: [{ snapshot: "head", path: "src/a.ts", line: 2 }] },
    ],
  },
});

const deps = (provider: FakeProvider, verifier?: FakeProvider): CoreDeps => ({
  provider,
  ...(verifier ? { verifier } : {}),
  log: () => {},
  warn: () => {},
  sleep: () => {},
  rateLimitBackoffMs: 0,
});

const options = (verify: boolean) => ({
  ...reviewOptionsOf(loadConfig({ WACHIMAN_VERIFY: verify ? "1" : "0" }), 5),
  verify: { model: "fake-verifier", budgetUsd: 1 },
});

const reviewed = async (verify: boolean): Promise<{ result: ReviewResult; input: ReviewInput; verifier: FakeProvider }> => {
  const input = branchInput();
  const verifier = new FakeProvider([verdicts]);
  const result = await reviewChange(
    input,
    verify ? options(true) : { ...options(false), verify: undefined },
    deps(new FakeProvider([batch]), verify ? verifier : undefined),
  );
  return { result, input, verifier };
};

describe("replay-verifier", () => {
  test("the same findings get the same verdicts as the verifier inside a review", async () => {
    const inside = await reviewed(true);
    const off = await reviewed(false);
    expect(off.result.verification).toBeUndefined();

    const verifier = new FakeProvider([verdicts]);
    const replayed = await replayVerifier(
      off.result,
      { headDir: off.input.headDir, files: [], options: options(true) },
      deps(verifier, verifier),
    );

    expect(replayed.verification).toEqual(inside.result.verification!);
    expect(replayed.findings).toEqual(inside.result.findings);
    expect(verifier.requests).toHaveLength(1);
    expect(verifier.requests[0]!.prompt).toContain("a is refuted");
    expect(off.result.findings.every((f) => f.verification.status === "unverified")).toBe(true);
    expect(replayed.execution.costUsdEstimate).toBeCloseTo(off.result.execution.costUsdEstimate + 0.3);
    expect(replayed.execution.calls).toBe(off.result.execution.calls + 1);
  });

  test("a /1 result, a malformed file and an already verified result are refused before any call", async () => {
    const { result, input } = await reviewed(false);
    const verifier = new FakeProvider([]);
    const run = (r: unknown) =>
      replayVerifier(r as ReviewResult, { headDir: input.headDir, files: [], options: options(true) }, deps(verifier, verifier));
    await expect(run({ ...result, format: "wachiman.review-result/1" })).rejects.toThrow(
      /review-result\/1.*needs wachiman\.review-result\/2/,
    );
    await expect(run({ format: "nope" })).rejects.toThrow(UsageError);
    await expect(run({ ...result, findings: "x" })).rejects.toThrow(/Malformed/);
    await expect(run({ ...result, verification: { status: "verified" } })).rejects.toThrow(/already carries a verification/);
    expect(verifier.requests).toHaveLength(0);
  });

  test("the script reads its file, writes nothing on a bad one and parses its flags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-file-"));
    const v1 = join(dir, "v1.json");
    writeFileSync(v1, JSON.stringify({ format: "wachiman.review-result/1" }));
    const provider = new FakeProvider([]);
    await expect(replay({ result: v1, repo: dir }, { provider })).rejects.toThrow(/review-result\/1/);
    const junk = join(dir, "junk.json");
    writeFileSync(junk, "{not json");
    await expect(replay({ result: junk, repo: dir }, { provider })).rejects.toThrow(/Cannot read/);
    expect(parseArgs(["--result", "r.json", "--repo", ".", "--verifier-model", "m", "--out", "o.json"])).toEqual({
      result: "r.json",
      repo: ".",
      verifierModel: "m",
      out: "o.json",
    });
    expect(() => parseArgs(["--result", "r.json"])).toThrow(UsageError);
    expect(() => parseArgs(["--bogus", "x"])).toThrow(/Unknown/);
    expect(provider.requests).toHaveLength(0);
  });

  test("a valid file on a real repository: hunks reach the prompt, a lockfile finding is not verified, ids survive", async () => {
    const repo = mkdtempSync(join(tmpdir(), "replay-repo-"));
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/a.ts"), "const a = 0;\nconst b = 2;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src/a.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    const head = git("rev-parse", "HEAD");

    const { result } = await reviewed(false);
    const lock = { ...result.findings[0]!, path: "bun.lock", title: "lock mismatch" };
    const saved: ReviewResult = {
      ...result,
      change: { ...result.change, base: { sha: base }, head: { sha: head } },
      findings: [result.findings[0]!, { ...result.findings[1]!, id: "h2" }, ...result.findings.slice(2), lock],
    };
    const file = join(repo, "..", `${base}.json`);
    writeFileSync(file, JSON.stringify(saved));

    const warnings: string[] = [];
    expect(hunksOf(saved, repo, (l) => warnings.push(l)).map((f) => f.filename)).toEqual(["src/a.ts"]);
    expect(hunksOf({ ...saved, change: { ...saved.change, base: { sha: "0".repeat(40) } } }, repo, (l) => warnings.push(l))).toEqual([]);
    expect(warnings).toHaveLength(1);

    git("checkout", "-q", base);
    await expect(replay({ result: file, repo }, { provider: new FakeProvider([]) })).rejects.toThrow(/not the reviewed head/);
    git("checkout", "-q", head);

    const verifier = new FakeProvider([verdicts]);
    const replayed = await replay({ result: file, repo, verifierModel: "m" }, { provider: verifier });
    const prompt = verifier.requests[0]!.prompt;
    expect(prompt).toContain('<file-diff path="src/a.ts">');
    expect(prompt).not.toContain("lock mismatch");
    expect(replayed.findings.find((f) => f.path === "bun.lock")?.verification.status).toBe("unverified");
    expect(replayed.findings.find((f) => f.title === "b is kept")?.id).toBe("h2");
    expect(replayed.findings.map((f) => f.title)).toEqual(["b is kept", "c is unanswered", "lock mismatch"]);
  });
});
