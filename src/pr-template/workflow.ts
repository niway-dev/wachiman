/**
 * GitHub Actions runner for `.github/workflows/pr-template.yml`: checks or formats a pull request
 * description with zero LLM calls and without checking out the pull request's code.
 *
 * Modes (on `pull_request`):
 *   - `check` (default): runs `wachiman pr-template check --pr <n>` against the PR's head template.
 *     When `auto_format` is true, first formats same-repository PR bodies via `formatDescription`
 *     and updates the PR with `gh pr edit` when anything moved, then runs `check`.
 *   - `format`: formats same-repository PR bodies and updates them via `gh pr edit` when anything
 *     moved, exiting 0 without failing on remaining content findings.
 *
 * On-demand (on `issue_comment`):
 *   - Operator-gated `/format-pr` (whole comment, non-bot, login == operator). Formats the PR
 *     description against its head template and updates it via `gh pr edit` when changed. The
 *     command word is not a Wachiman mention, so the review workflow never sees it and never
 *     answers it with a model call.
 *
 * Exit codes: 0 passed, skipped, or formatted; 1 check reported findings; 2 usage, configuration,
 * or tool error.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operatorProblem, UsageError } from "../config";
import { CHOICE_FILE, loadCatalog, loadRepoChoice, type Catalog } from "./catalog";
import { withLockedFromCatalog } from "./check";
import { DEFAULT_BASE, runCheck, type PrTemplateDeps, type PrTemplateIo } from "./check-run";
import { formatDescription } from "./format";
import { defaultRunner, ghFileAt, ghPrView, ToolError, type CommandRunner } from "./gh";
import { resolveTemplate } from "./resolve";

const PREFIX = "wachiman pr-template";

export const VALID_MODES = ["check", "format"] as const;
export type WorkflowMode = (typeof VALID_MODES)[number];

export interface SkipConfig {
  skipDrafts: boolean;
  /** Comma-separated prefixes or `*` globs, e.g. `design/,release-please--,dependabot/`. */
  skipBranchPrefixes: string;
  /** Pull request label that skips the run (empty disables). */
  skipLabel: string;
}

export interface PullRequestContext {
  draft: boolean;
  headRef: string;
  labels: readonly string[];
}

export interface SkipDecision {
  skip: boolean;
  reason?: string;
}

export interface FormatPrResult {
  status: "updated" | "unchanged" | "skipped-fork" | "skipped-stale";
}

export interface WorkflowDeps extends PrTemplateDeps {
  /** Directory used only when invoking `runCheck` (PR mode reads everything via `gh`). */
  repoDir?: string;
}

/** Splits a comma-separated pattern list, trimming whitespace and dropping blanks. */
export function parsePatterns(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * Matches a branch name against one entry of `skip_branch_prefixes`.
 * Patterns containing `*` match as an anchored glob (`*` matches any sequence of characters);
 * plain strings match as a prefix (`branch.startsWith(pattern)`).
 */
export function matchesBranchPattern(branch: string, pattern: string): boolean {
  if (!pattern) return false;
  if (!pattern.includes("*")) return branch.startsWith(pattern);
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(branch);
}

/** Decides whether a `pull_request` event should be skipped cleanly with exit 0. */
export function shouldSkipPullRequest(pr: PullRequestContext, config: SkipConfig): SkipDecision {
  if (config.skipDrafts && pr.draft) {
    return { skip: true, reason: "pull request is a draft" };
  }
  const escapeLabel = config.skipLabel.trim();
  if (escapeLabel !== "") {
    const matchedLabel = pr.labels.find((label) => label.toLowerCase() === escapeLabel.toLowerCase());
    if (matchedLabel !== undefined) {
      return { skip: true, reason: `pull request carries escape label "${matchedLabel}"` };
    }
  }
  for (const pattern of parsePatterns(config.skipBranchPrefixes)) {
    if (matchesBranchPattern(pr.headRef, pattern)) {
      return { skip: true, reason: `branch "${pr.headRef}" matches skipped pattern "${pattern}"` };
    }
  }
  return { skip: false };
}

/** The on-demand command: `/format-pr` as the whole comment, from column 0, any case. */
export const FORMAT_PR_COMMAND = "/format-pr";

/** True only when the whole comment is `/format-pr`; trailing whitespace is allowed, leading is not. */
export function isFormatPrCommand(body: string): boolean {
  return /^\/format-pr\s*$/i.test(body);
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "") return defaultValue;
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new UsageError(`expected "true" or "false", got "${value}".`);
}

function parsePrNumber(raw: string | undefined): number {
  const trimmed = (raw ?? "").trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new UsageError(`PR must be a positive pull request number, got "${raw ?? ""}".`);
  }
  return Number(trimmed);
}

function parseLabelsJson(raw: string | undefined): string[] {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed === "null") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new UsageError("WACHIMAN_PR_LABELS_JSON is not valid JSON.");
  }
  if (!Array.isArray(parsed)) {
    throw new UsageError("WACHIMAN_PR_LABELS_JSON must be a JSON array of label names.");
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] || "no message";
}

function editPrBody(run: CommandRunner, prNumber: number, repo: string, body: string): void {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-pr-template-"));
  const bodyFile = join(dir, "body.md");
  try {
    writeFileSync(bodyFile, body, { encoding: "utf8", mode: 0o600 });
    const res = run(["gh", "pr", "edit", String(prNumber), "--body-file", bodyFile, "--repo", repo]);
    if (res.code !== 0) {
      const detail = firstLine(res.stderr);
      const permHint = /\b403\b|resource not accessible|not permitted|permission/i.test(res.stderr)
        ? " (check that the caller workflow grants `pull-requests: write`)"
        : "";
      throw new ToolError(`gh pr edit failed${permHint}: ${detail}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Formats a pull request's description against its head commit's `.github/pr-template.json`
 * (or the default catalog) and updates the PR via `gh pr edit` only if the text changed.
 */
export function formatPrBody(
  prNumber: number,
  repo: string,
  io: PrTemplateIo,
  deps: { run?: CommandRunner; catalog?: Catalog; skipFork?: boolean } = {},
): FormatPrResult {
  const run = deps.run ?? defaultRunner;
  const catalog = deps.catalog ?? loadCatalog();
  const pr = ghPrView(run, prNumber, repo);
  if (deps.skipFork && pr.headRepo !== pr.baseRepo) {
    io.stdout(`${PREFIX}: pull request #${prNumber} comes from ${pr.headRepo}, not ${pr.baseRepo}; skipping automatic format.\n`);
    return { status: "skipped-fork" };
  }
  const choiceText = ghFileAt(run, pr.headRepo, CHOICE_FILE, pr.headSha);
  const template = withLockedFromCatalog(
    resolveTemplate(catalog, choiceText === null ? null : loadRepoChoice(choiceText, catalog)),
    catalog,
  );
  const formatted = formatDescription(pr.body, template);
  if (formatted === pr.body) {
    io.stdout(`${PREFIX}: pull request #${prNumber} description is already in the template's order; nothing changed.\n`);
    return { status: "unchanged" };
  }
  // The author may have saved the description while the template was fetched: write only over the text read.
  if (ghPrView(run, prNumber, repo).body !== pr.body) {
    io.stdout(`${PREFIX}: pull request #${prNumber} description changed while it was formatted; left as is.\n`);
    return { status: "skipped-stale" };
  }
  editPrBody(run, prNumber, pr.baseRepo, formatted);
  io.stdout(`${PREFIX}: updated pull request #${prNumber} description to follow the template.\n`);
  return { status: "updated" };
}

/** Runs one GitHub Actions invocation of `pr-template.yml`. */
export function runPrTemplateWorkflow(env: Record<string, string | undefined>, io: PrTemplateIo, deps: WorkflowDeps = {}): number {
  try {
    const event = (env.WACHIMAN_PR_TEMPLATE_EVENT ?? "pull_request").trim();
    const repo = (env.GITHUB_REPOSITORY ?? "").trim();
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new UsageError(`GITHUB_REPOSITORY must be "owner/name", got "${repo}".`);
    }
    const pr = parsePrNumber(env.PR);

    if (event === "issue_comment") {
      const operator = (env.WACHIMAN_OPERATOR ?? "").trim();
      const opErr = operatorProblem(operator);
      if (opErr) throw new UsageError(opErr);

      const author = (env.WACHIMAN_COMMENT_AUTHOR ?? "").trim();
      const authorType = (env.WACHIMAN_COMMENT_AUTHOR_TYPE ?? "").trim();
      if (authorType === "Bot" || author.toLowerCase().endsWith("[bot]")) {
        io.stdout(`${PREFIX}: ignoring bot comment by ${author || "unknown"}.\n`);
        return 0;
      }
      if (!author || author.toLowerCase() !== operator.toLowerCase()) {
        io.stdout(`${PREFIX}: comment by ${author || "unknown"}, not operator ${operator}; nothing to do.\n`);
        return 0;
      }
      const body = env.REQUEST ?? "";
      if (!isFormatPrCommand(body)) {
        io.stdout(`${PREFIX}: comment is not a \`${FORMAT_PR_COMMAND}\` command; nothing to do.\n`);
        return 0;
      }
      formatPrBody(pr, repo, io, { run: deps.run, catalog: deps.catalog, skipFork: false });
      return 0;
    }

    if (event !== "pull_request") {
      throw new UsageError(`Unsupported WACHIMAN_PR_TEMPLATE_EVENT "${event}". Expected "pull_request" or "issue_comment".`);
    }

    const modeRaw = (env.WACHIMAN_PR_TEMPLATE_MODE ?? "check").trim().toLowerCase();
    if (modeRaw !== "check" && modeRaw !== "format") {
      throw new UsageError(`Invalid mode "${env.WACHIMAN_PR_TEMPLATE_MODE ?? ""}". Use "check" or "format".`);
    }
    const mode: WorkflowMode = modeRaw;
    const autoFormat = parseBool(env.WACHIMAN_PR_TEMPLATE_AUTO_FORMAT, false);
    const allowBreaking = parseBool(env.WACHIMAN_PR_TEMPLATE_ALLOW_BREAKING, false);
    const skipDrafts = parseBool(env.WACHIMAN_PR_TEMPLATE_SKIP_DRAFTS, true);
    const draft = parseBool(env.WACHIMAN_PR_DRAFT, false);
    const headRef = (env.WACHIMAN_PR_HEAD_REF ?? "").trim();
    const labels = parseLabelsJson(env.WACHIMAN_PR_LABELS_JSON);
    const skipBranchPrefixes = env.WACHIMAN_PR_TEMPLATE_SKIP_BRANCH_PREFIXES ?? "";
    const skipLabel = env.WACHIMAN_PR_TEMPLATE_SKIP_LABEL ?? "";

    const decision = shouldSkipPullRequest({ draft, headRef, labels }, { skipDrafts, skipBranchPrefixes, skipLabel });
    if (decision.skip) {
      io.stdout(`${PREFIX}: skipped pull request #${pr} (${decision.reason}).\n`);
      return 0;
    }

    if (mode === "format" || autoFormat) {
      formatPrBody(pr, repo, io, { run: deps.run, catalog: deps.catalog, skipFork: true });
      if (mode === "format") return 0;
    }

    return runCheck({ pr, repo, base: DEFAULT_BASE, allowBreaking }, deps.repoDir ?? process.cwd(), io, {
      run: deps.run,
      catalog: deps.catalog,
      fileBase: deps.fileBase,
    });
  } catch (err) {
    if (err instanceof UsageError || err instanceof ToolError) {
      io.stderr(`${PREFIX}: error: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (import.meta.main) {
  const code = runPrTemplateWorkflow(process.env, {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (line) => {
      console.error(line);
    },
  });
  process.exit(code);
}
