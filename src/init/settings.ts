/**
 * The repository settings file `.wachiman.yml`, written by `init` (docs/features/repository-settings.md). `init` records one
 * key, `kind`, and a new file carries `model` and `effort` commented out (docs/features/repository-settings.md); the engine reads
 * the file through `parseRepoSettings` in `src/repo-settings.ts`. It never chooses an account, a
 * profile or a binary. Writing is plain string handling on purpose: init only ever creates the file
 * or replaces the one top-level `kind:` line, and keeps every other line as it was.
 *
 * It lives at the repository root so it is visible in every mode, including local mode where there
 * is no workflow and no `.github/` folder. It is never inside `.github/workflows/`: GitHub parses
 * every YAML file there as a workflow.
 */
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { UsageError } from "../config";
import { parseRepoSettings, SETTINGS_PATH } from "../repo-settings";
import type { ProjectKind } from "./options";
import { inspectTarget, type TargetState } from "./write";

export { SETTINGS_PATH };

const KIND_LINE = /^kind:[^\r\n]*/m;

/** The content of a new settings file. */
export const settingsContent = (kind: ProjectKind) =>
  [
    "# Wachiman settings for this repository, written by `wachiman init`. Commit it like any file.",
    '# kind: the shape of the repository, "monorepo" or "single". Metadata only for now.',
    `kind: ${kind}`,
    "",
    "# Optional. Wachiman's defaults are what its benchmarks measure; change them knowing that.",
    "# model: claude-sonnet-5-5",
    "# effort: high",
    "",
    "# Optional. Path rules: files a rule matches are read first, the review quotes your reason, and for",
    "# critical and high it says a person should approve the change. Wachiman never approves or blocks.",
    "# Rules are read from the base branch, so a pull request cannot change its own rules.",
    "# Inspired by the Claude Code team's review process:",
    "# https://claude.dev/blog/solving-code-review-at-anthropic/#the-life-of-a-change",
    "# paths:",
    '#   - match: ".github/workflows/**"',
    "#     severity: critical",
    "#     reason: CI can publish releases and read secrets",
    "",
  ].join("\n");

/** The value of the top-level `kind:` line (quotes and a trailing comment removed), or undefined when there is none. */
export function readKind(content: string): string | undefined {
  const line = KIND_LINE.exec(content);
  if (!line) return undefined;
  let value = line[0].slice("kind:".length).trim();
  const quoted = /^(["'])(.*?)\1/.exec(value);
  value = quoted ? quoted[2] : value.replace(/(^|\s+)#.*$/, "").trim();
  return value === "" ? undefined : value;
}

/** Any top-level line that names the key, however it is written (`kind:`, `"kind":`, `'kind' :`). */
const ANY_KIND_KEY = /^(?:kind|"kind"|'kind')[ \t]*:/gm;

/**
 * The file with only its top-level `kind:` line replaced (or `kind: X` appended when there is none).
 * Plain string handling can miss a differently written key (a quoted key, a flow mapping) and leave
 * a duplicate or invalid result, so the result is checked before it is returned: it must parse with
 * the engine's own parser, name `kind` exactly once and say `kind: X`. Otherwise this refuses, and
 * the person edits the file by hand.
 */
export function withKind(content: string, kind: ProjectKind): string {
  let next: string;
  if (KIND_LINE.test(content)) next = content.replace(KIND_LINE, `kind: ${kind}`);
  else {
    const separator = content === "" || content.endsWith("\n") ? "" : "\n";
    next = `${content}${separator}kind: ${kind}\n`;
  }
  const byHand = `Edit ${SETTINGS_PATH} by hand to say \`kind: ${kind}\`; init will not rewrite it.`;
  let parsed: ReturnType<typeof parseRepoSettings>;
  try {
    parsed = parseRepoSettings(next);
  } catch (error) {
    throw new UsageError(`${SETTINGS_PATH} cannot be updated safely (${error instanceof Error ? error.message : error}) ${byHand}`);
  }
  if ((next.match(ANY_KIND_KEY) ?? []).length !== 1 || parsed.kind !== kind) {
    throw new UsageError(
      `${SETTINGS_PATH} has a \`kind\` key that init cannot rewrite as a plain top-level line (a quoted key, a flow mapping or a duplicate). ${byHand}`,
    );
  }
  return next;
}

export type SettingsPlan =
  | { action: "create"; kind: ProjectKind; content: string; inspected: TargetState }
  | { action: "same"; kind: ProjectKind }
  | { action: "change"; kind: ProjectKind; from: string | undefined; content: string; inspected: TargetState };

/** Looks at the file without writing: what writing `kind` would do. Refuses a link or a non-file like the workflow does. */
export function planSettings(repoDir: string, kind: ProjectKind): SettingsPlan {
  const inspected = inspectTarget(repoDir, SETTINGS_PATH);
  if (!inspected.exists) return { action: "create", kind, content: settingsContent(kind), inspected };
  const current = readFileSync(inspected.target, "utf8");
  const from = readKind(current);
  if (from === kind) return { action: "same", kind };
  return { action: "change", kind, from, content: withKind(current, kind), inspected };
}

/** Writes a planned create or change: an exclusive temporary file, then a link (new) or a rename (only if the file is unchanged since the plan). */
export function writeSettings(
  repoDir: string,
  plan: Exclude<SettingsPlan, { action: "same" }>,
  hooks?: { beforeCommit?: () => void },
): string {
  const { inspected } = plan;
  const dir = dirname(inspected.target);
  const again = inspectTarget(repoDir, SETTINGS_PATH);
  if (again.exists !== inspected.exists || again.identity !== inspected.identity) {
    throw new UsageError(`${inspected.target} changed while init was running; nothing was written. Run it again.`);
  }
  const tmp = join(dir, `.${basename(inspected.target)}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, plan.content, { flag: "wx", mode: 0o644 });
  try {
    hooks?.beforeCommit?.();
    if (inspected.exists) {
      // Checked again right before the rename: an edit made since the plan is never overwritten.
      if (inspectTarget(repoDir, SETTINGS_PATH).identity !== inspected.identity) {
        throw new UsageError(`${inspected.target} changed while init was running; it was not replaced. Run it again.`);
      }
      renameSync(tmp, inspected.target);
    } else {
      try {
        linkSync(tmp, inspected.target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new UsageError(`${inspected.target} appeared while init was running; nothing was written.`);
        throw error;
      }
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Renamed into place, or already gone.
    }
  }
  return inspected.target;
}
