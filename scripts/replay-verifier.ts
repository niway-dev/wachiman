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
 * `WACHIMAN_VERIFIER_MODEL`; `--verifier-model` overrides it. Runs on your signed-in `claude`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig, UsageError } from "../src/config";
import { reviewOptionsOf, replayVerifier, type CoreDeps, type ReviewFile, type ReviewResult } from "../src/engine";
import { getProvider } from "../src/providers";
import { removeSnapshot, snapshotHead } from "../src/connectors/local-git";
import { spawnGit } from "../src/evidence";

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

/** The hunks of the files the findings cite, from the checkout: the engine's prompt quotes the ones of cited files. */
export function hunksOf(result: ReviewResult, repo: string): ReviewFile[] {
  const base = result.change.base.sha;
  const range = result.change.kind === "working-tree" ? [base] : [base, result.change.head.sha];
  const files: ReviewFile[] = [];
  for (const path of new Set(result.findings.map((f) => f.path))) {
    const diff = spawnGit(["diff", ...range, "--", path], { cwd: repo, timeoutMs: 30_000 });
    const at = diff.stdout.indexOf("\n@@");
    if (diff.status !== 0 || at === -1) continue;
    files.push({ filename: path, additions: 0, deletions: 0, patch: diff.stdout.slice(at + 1).trimEnd() });
  }
  return files;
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
  // The same adapter the local review builds for its verifier: its own model, effort high, the signed-in subscription.
  const provider = deps.provider ?? getProvider("claude-code", { ...config, model, effort: "high", dryRun: false, auth: "subscription" });
  provider.preflight();
  // Validate before any call: a v1 or malformed file stops here.
  const files =
    parsed?.format === "wachiman.review-result/2" && Array.isArray(parsed.findings) && parsed.change?.base
      ? hunksOf(parsed, args.repo)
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
      log: (line) => process.stderr.write(`${line}\n`),
      warn: (line) => process.stderr.write(`${line}\n`),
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
