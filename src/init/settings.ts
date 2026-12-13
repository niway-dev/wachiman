/**
 * The repository settings file `.wachiman.yml`, written by `init` (docs/features/repository-settings.md). `init` records `kind`
 * and, when the person gave one (`--prompt`), the `prompt` block (docs/configuration.md, "The `prompt` key"). A new file carries
 * `model` and `effort` commented out (docs/features/repository-settings.md); the engine reads
 * the file through `parseRepoSettings` in `src/repo-settings.ts`. It never chooses an account, a
 * profile or a binary. Writing is plain string handling on purpose: init only ever creates the file,
 * replaces the one top-level `kind:` line, or sets `file:` and `runs:` of the top-level `prompt:` block (adding the block when
 * there is none), and keeps every other line as it was. A result that replaces or adds to an existing file is parsed again before it is written; a new file is built from a fixed template.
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
import type { ProjectKind, PromptChoice } from "./options";
import { inspectTarget, type TargetState } from "./write";

export { SETTINGS_PATH };

const KIND_LINE = /^kind:[^\r\n]*/m;

/** A path as a YAML plain scalar when it reads back as the same string (`123` or `true` would not), otherwise double-quoted (JSON strings are valid YAML). */
const yamlPath = (file: string) => {
  if (/^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/.test(file)) {
    try {
      if (Bun.YAML.parse(file) === file) return file;
    } catch {
      // Quoted below.
    }
  }
  return JSON.stringify(file);
};

/** The `prompt:` block, one line each, at `indent`. */
export const promptBlock = (prompt: PromptChoice, indent = "  "): string[] => [
  "prompt:",
  `${indent}file: ${yamlPath(prompt.file)}`,
  `${indent}runs: ${prompt.runs}`,
];

/** The content of a new settings file. */
export const settingsContent = (kind: ProjectKind, prompt?: PromptChoice) =>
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
    ...(prompt
      ? [
          "# Optional. Your own review prompt: a file that holds the task of the review. `instead` runs it in place of Wachiman's own",
          "# task (1 pass); `beside` adds it as a second pass next to Wachiman's review. Actions reads the file from the base commit.",
          ...promptBlock(prompt),
        ]
      : [
          "# Optional. Bring your own review prompt: `wachiman init --prompt <file>` writes this block for you.",
          "# prompt:",
          "#   file: docs/review-task.md",
          "#   runs: beside   # or instead: the file replaces Wachiman's own patrol task",
        ]),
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

/** Any top-level line that names the key, however it is written (`prompt:`, `"prompt":`, `'prompt' :`). */
const ANY_PROMPT_KEY = /^(?:prompt|"prompt"|'prompt')[ \t]*:/gm;
const PROMPT_KEY = /^prompt[ \t]*:/;

/**
 * The file with only the `file:` and `runs:` lines of its top-level `prompt:` block set (the block is appended when there is
 * none; its other keys, such as `paths`, and every other line stay). As with `withKind`, plain string handling can miss a
 * differently written key, so the result must parse with the engine's own parser, name `prompt` exactly once and read back the
 * exact file and role. Otherwise this refuses, and the person edits the file by hand.
 */
export function withPrompt(content: string, prompt: PromptChoice): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const body = content === "" ? [] : content.split(/\r?\n/);
  if (body.length > 0 && body.at(-1) === "") body.pop();
  const fileLine = (indent: string) => `${indent}file: ${yamlPath(prompt.file)}`;
  const runsLine = (indent: string) => `${indent}runs: ${prompt.runs}`;
  const byHand = `Edit ${SETTINGS_PATH} by hand to say \`prompt: file: ${prompt.file}, runs: ${prompt.runs}\`; init will not rewrite it.`;

  const at = body.findIndex((line) => PROMPT_KEY.test(line));
  if (at === -1) {
    if (body.length > 0 && body.at(-1)!.trim() !== "") body.push("");
    body.push(...promptBlock(prompt));
  } else {
    if (
      body[at]
        .replace(PROMPT_KEY, "")
        .replace(/(^|\s)#.*$/, "")
        .trim() !== ""
    ) {
      throw new UsageError(
        `${SETTINGS_PATH} has its \`prompt\` on one line (a flow mapping or a plain value) that init cannot rewrite as a block. ${byHand}`,
      );
    }
    let last = at;
    for (let i = at + 1; i < body.length; i++) {
      if (/^[ \t]+\S/.test(body[i])) last = i;
      else if (body[i].trim() !== "") break;
    }
    const block = body.slice(at + 1, last + 1);
    const indent = block.map((line) => /^([ \t]+)[^ \t#]/.exec(line)?.[1]).find((i) => i !== undefined) ?? "  ";
    const find = (key: string) =>
      block.findIndex((line) => line.startsWith(indent) && new RegExp(`^${key}[ \\t]*:`).test(line.slice(indent.length)));
    const f = find("file");
    if (f >= 0) block[f] = fileLine(indent);
    else block.unshift(fileLine(indent));
    const r = find("runs");
    if (r >= 0) block[r] = runsLine(indent);
    else block.splice(find("file") + 1, 0, runsLine(indent));
    body.splice(at + 1, last - at, ...block);
  }
  const next = `${body.join(eol)}${eol}`;

  let parsed: ReturnType<typeof parseRepoSettings>;
  try {
    parsed = parseRepoSettings(next);
  } catch (error) {
    throw new UsageError(`${SETTINGS_PATH} cannot be updated safely (${error instanceof Error ? error.message : error}) ${byHand}`);
  }
  if ((next.match(ANY_PROMPT_KEY) ?? []).length !== 1 || parsed.prompt?.file !== prompt.file || parsed.prompt?.runs !== prompt.runs) {
    throw new UsageError(
      `${SETTINGS_PATH} has a \`prompt\` key that init cannot rewrite as a plain top-level block (a quoted key, a duplicate or a value the parser ignores). ${byHand}`,
    );
  }
  return next;
}

/** The prompt the file already names, or undefined when it names none or cannot be read. */
function readPrompt(content: string): PromptChoice | undefined {
  try {
    const prompt = parseRepoSettings(content).prompt;
    return prompt ? { file: prompt.file, runs: prompt.runs } : undefined;
  } catch {
    return undefined;
  }
}

/** What a change touches: `kind` and `prompt`. */
export type SettingsPart = "kind" | "prompt";

export type SettingsPlan =
  | { action: "create"; kind: ProjectKind; prompt?: PromptChoice; content: string; inspected: TargetState }
  | { action: "same"; kind: ProjectKind; prompt?: PromptChoice }
  | {
      action: "change";
      kind: ProjectKind;
      prompt?: PromptChoice;
      from: string | undefined;
      /** The existing prompt block, when the file already has one (it is replaced when `changes` has `prompt`). */
      fromPrompt: PromptChoice | undefined;
      /** What the write sets. */
      changes: SettingsPart[];
      /** What the write overwrites a person's earlier value of: a different `kind`, or an existing `prompt` block with other values. These need `--force` (or a yes). */
      replaces: SettingsPart[];
      content: string;
      inspected: TargetState;
    };

/** `kind: single`, or `kind: single, prompt: docs/p.md, runs: instead`: what the plan records, for the lines init prints. */
export const describeSettings = (plan: { kind: ProjectKind; prompt?: PromptChoice }) =>
  `kind: ${plan.kind}${plan.prompt ? `, prompt: ${plan.prompt.file}, runs: ${plan.prompt.runs}` : ""}`;

/** Looks at the file without writing: what writing `kind` (and `prompt`, when given) would do. Refuses a link or a non-file like the workflow does. */
export function planSettings(repoDir: string, kind: ProjectKind, prompt?: PromptChoice): SettingsPlan {
  const inspected = inspectTarget(repoDir, SETTINGS_PATH);
  if (!inspected.exists)
    return { action: "create", kind, ...(prompt ? { prompt } : {}), content: settingsContent(kind, prompt), inspected };
  const current = readFileSync(inspected.target, "utf8");
  const from = readKind(current);
  const fromPrompt = readPrompt(current);
  const kindSame = from === kind;
  const promptSame = prompt === undefined || (fromPrompt?.file === prompt.file && fromPrompt.runs === prompt.runs);
  if (kindSame && promptSame) return { action: "same", kind, ...(prompt ? { prompt } : {}) };
  let content = current;
  if (!kindSame) content = withKind(content, kind);
  if (!promptSame && prompt) content = withPrompt(content, prompt);
  const hasPromptKey = current.split(/\r?\n/).some((line) => PROMPT_KEY.test(line));
  return {
    action: "change",
    kind,
    ...(prompt ? { prompt } : {}),
    from,
    fromPrompt,
    changes: [...(kindSame ? [] : (["kind"] as const)), ...(promptSame ? [] : (["prompt"] as const))],
    replaces: [...(kindSame ? [] : (["kind"] as const)), ...(!promptSame && hasPromptKey ? (["prompt"] as const) : [])],
    content,
    inspected,
  };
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
