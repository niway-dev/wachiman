#!/usr/bin/env bun
/**
 * Replays the verifier on saved findings (internal benchmark tool; not a CLI command).
 *
 *   bun scripts/replay-verifier.ts --result <review-result.json> --repo <path at head> \
 *     [--verifier-model <id>] [--out <file>]
 *
 * Measuring a verifier change costs one verifier call instead of a whole review. The input is a
 * `wachiman.review-result/2` file from a run with the verifier off; `--repo` is a checkout of the
 * reviewed head (the base commit must be reachable in it for the prompt's hunks and the base snapshot).
 * The engine's own verifier runs (`replayVerifier` in src/engine.ts: ADR 0027, ADR 0030); the verified
 * result is written in the same format to `--out` (default: stdout) and the call's `wachiman-cost` line
 * goes to stderr.
 *
 * Saving the input: a local review already writes it, with the verifier off:
 *
 *   wachiman local --base main --no-verify --format json --result-version 2 --output review.json
 *
 * (`--result-version 2` is needed for a committed change; a working-tree review writes `/2` by default.)
 * The verifier's budget is `WACHIMAN_VERIFY_BUDGET_USD` (default 1) and its default model is
 * `WACHIMAN_VERIFIER_MODEL`; `--verifier-model` overrides it. Runs on your signed-in default `claude`;
 * no account profile applies. Only `findings`, `verification` and `execution` cost fields change:
 * `fidelity` and the other fields are the saved run's.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig, UsageError } from "../src/config";
import { reviewOptionsOf, replayVerifier, type CoreDeps, type ReviewFile, type ReviewResult } from "../src/engine";
import { getProvider } from "../src/providers";
import { spawnGit } from "../src/evidence";
import { localFiles, removeSnapshot, snapshotHead } from "../src/connectors/local-git";

export interface ReplayArgs {
  result: string;
  repo: string;
  verifierModel?: string;
  out?: string;
}

export function parseArgs(argv: string[]): ReplayArgs {
  const args: Partial<ReplayArgs> = {};
  const names: Record<string, keyof ReplayArgs> = {
    "--result": "result",
    "--repo": "repo",
    "--verifier-model": "verifierModel",
    "--out": "out",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = names[argv[i] ?? ""];
    const value = argv[i + 1];
    if (!key || value === undefined || value.startsWith("--")) throw new UsageError(`Unknown or incomplete option ${argv[i]}. ${USAGE}`);
    args[key] = value;
    i++;
  }
  if (!args.result || !args.repo) throw new UsageError(USAGE);
  return args as ReplayArgs;
}

const USAGE =
  "Usage: bun scripts/replay-verifier.ts --result <review-result.json> --repo <path at head> [--verifier-model <id>] [--out <file>]";

export function hunksOf(result: ReviewResult, repo: string, warn: (line: string) => void): ReviewFile[] {
  const base = result.change.base?.sha;
  if (typeof base !== "string") return [];
  if (result.change.kind === "working-tree") {
    warn("The result is a working-tree review: the prompt carries no hunks, the verifier reads the files instead.");
    return [];
  }
  let all: ReviewFile[];
  try {
    all = localFiles(repo, base, result.change.head.sha);
  } catch (error) {
    warn(
      `The diff ${base.slice(0, 7)}..${result.change.head.sha.slice(0, 7)} could not be read in ${repo} (${error instanceof Error ? error.message : error}); the prompt carries no hunks.`,
    );
    return [];
  }
  const cited = new Set(result.findings.map((f) => f.path));
  return all.filter((f) => cited.has(f.filename) && f.patch !== undefined);
}

export async function replay(args: ReplayArgs, deps: Partial<CoreDeps> & { provider?: CoreDeps["provider"] } = {}): Promise<ReviewResult> {
  let parsed: ReviewResult;
  try {
    parsed = JSON.parse(readFileSync(args.result, "utf8"));
  } catch (error) {
    throw new UsageError(`Cannot read ${args.result} as JSON: ${error instanceof Error ? error.message : error}`);
  }
  const config = loadConfig(process.env);
  const model = args.verifierModel ?? config.verifierModel;
  const options = { ...reviewOptionsOf(config, config.verifyBudgetUsd), verify: { model, budgetUsd: config.verifyBudgetUsd } };
  // The signed-in default `claude` only: no account profile (WACHIMAN_PROFILE) is applied.
  const provider = deps.provider ?? getProvider("claude-code", { ...config, model, effort: "high", dryRun: false, auth: "subscription" });
  provider.preflight();
  const warn = (line: string) => void process.stderr.write(`${line}\n`);
  const sha = parsed?.change?.head?.sha;
  if (parsed?.format === "wachiman.review-result/2" && parsed.change.kind !== "working-tree" && typeof sha === "string") {
    const at = spawnGit(["rev-parse", "HEAD"], { cwd: args.repo, timeoutMs: 10_000 });
    if (at.stdout.trim() !== sha)
      throw new UsageError(
        `--repo is at ${at.stdout.trim().slice(0, 7) || "an unknown commit"}, not the reviewed head ${sha.slice(0, 7)}; check it out first.`,
      );
  }
  const files =
    parsed?.format === "wachiman.review-result/2" && Array.isArray(parsed.findings) && typeof parsed.change?.head?.sha === "string"
      ? hunksOf(parsed, args.repo, warn)
      : [];
  return replayVerifier(
    parsed,
    { headDir: args.repo, files, options },
    {
      verifier: provider,
      provider,
      baseSnapshot: () => {
        const snap = snapshotHead(args.repo, parsed.change.base.sha);
        return { dir: snap.dir, release: () => removeSnapshot(snap.dir) };
      },
      log: warn,
      warn,
      ...deps,
    },
  );
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const verified = await replay(args);
    const text = `${JSON.stringify(verified, null, 2)}\n`;
    if (args.out) writeFileSync(args.out, text);
    else process.stdout.write(text);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}
