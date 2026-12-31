/**
 * `init` options (command contract section 5.5): the raw flags a parser or the prompts produce,
 * and the one pure function that validates both. Nothing here touches the disk.
 */
import { posix } from "node:path";
import { DEFAULT_OWN_PROMPT_ROLE, OWN_PROMPT_ROLES, type OwnPromptRole } from "../own-prompt";

export type InitMode = "github" | "local" | "both";

/** The shape of the repository. Metadata only for now: nothing else in Wachiman reads it. */
export type ProjectKind = "monorepo" | "single";
export const projectKinds: readonly ProjectKind[] = ["monorepo", "single"];

/** Why `kind` cannot be recorded, or undefined when it can. */
export function projectKindProblem(kind: string): string | undefined {
  if (projectKinds.includes(kind as ProjectKind)) return undefined;
  if (kind === "distributed") return "--project-kind distributed is not available yet; use monorepo or single.";
  return `--project-kind must be monorepo or single, got "${kind}".`;
}

/** The repository's own review prompt as `init` records it in `.wachiman.yml` (the `prompt` key, docs/configuration.md). */
export interface PromptChoice {
  /** Relative to the repository root, in the normal form `parseRepoSettings` reads back. */
  file: string;
  runs: OwnPromptRole;
}

/** The two roles `init` offers: the engine's own role names, nothing more. */
export const promptRoles: readonly OwnPromptRole[] = OWN_PROMPT_ROLES;

/** The prompt file path in normal form, or why it is refused: relative to the repository root, forward slashes, inside it, naming a file. */
export function normalisePromptFile(file: string): { ok: true; file: string } | { ok: false; problem: string } {
  const refuse = (why: string) => ({ ok: false as const, problem: `The prompt file "${file}" ${why}.` });
  const trimmed = file.trim();
  if (trimmed === "") return refuse("is empty; give the path of the prompt file, relative to the repository root");
  if (posix.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) return refuse("is absolute; give a path relative to the repository root");
  if (trimmed.includes("\u0000") || trimmed.includes("\\")) return refuse("contains a backslash or a NUL character; use forward slashes");
  if (trimmed.split("/").includes("..")) return refuse("must stay inside the repository; it has a .. segment");
  const normal = posix.normalize(trimmed);
  if (normal === "." || normal.endsWith("/")) return refuse("must name a file, not a directory");
  return { ok: true, file: normal };
}

/** Why `runs` is not a role `init` can write, or undefined when it is. */
export function promptRunsProblem(runs: string): string | undefined {
  return (promptRoles as readonly string[]).includes(runs) ? undefined : `--prompt-runs must be instead or beside, got "${runs}".`;
}

export interface RawInitFlags {
  mode?: string;
  operator?: string;
  version?: string;
  path?: string;
  ledger?: string;
  projectKind?: string;
  /** `--prompt <file>`: the repository's own review prompt, recorded as `prompt.file` in `.wachiman.yml`. */
  prompt?: string;
  /** `--prompt-runs instead|beside`: recorded as `prompt.runs`; `beside` when only `--prompt` is given. */
  promptRuns?: string;
  force?: boolean;
  dryRun?: boolean;
  /** Print one `wachiman.init/1` document on stdout; never prompt. */
  json?: boolean;
  yes?: boolean;
  /** `--pr-template` is true, `--no-pr-template` is false; absent means not given. */
  prTemplate?: boolean;
  /** `--no-agent-pointer` is false; absent means the pointer is written. */
  agentPointer?: boolean;
  repoDir?: string;
  help?: boolean;
}

export interface InitOptions {
  mode: InitMode;
  /** Present iff mode !== "local". */
  github?: { operator: string; tag: string; path: string; ledgerUrl?: string; force: boolean; dryRun: boolean };
  /** Install the PR description template after the workflow work. Absent means no: a script that did not ask gets no new file. */
  prTemplate?: boolean;
  /** False (`--no-agent-pointer`) skips the pointer in AGENTS.md or CLAUDE.md; absent means write it. */
  agentPointer?: false;
  /**
   * Present iff the kind was given (flag or answer); then `.wachiman.yml` is written or checked. `force` allows changing a
   * different `kind:` or replacing a different `prompt:` without asking. `prompt` is absent unless the person chose one.
   */
  settings?: { kind: ProjectKind; force: boolean; prompt?: PromptChoice };
  /** Set only in local mode (github mode carries it in `github.dryRun`): preview `.wachiman.yml` and the PR template, write nothing. */
  dryRun?: true;
  repoDir: string;
  interactive: boolean;
}

export type ResolveResult<T> = { ok: true; options: T } | { ok: false; error: string };

/** The ref `init` writes without `--version`. See docs/architecture.md and docs/releasing.md. */
export const DEFAULT_WORKFLOW_REF: string | undefined = "v2";

export const DEFAULT_WORKFLOW_PATH = ".github/workflows/wachiman-review.yml";
const WORKFLOWS_DIR = ".github/workflows/";

const OPERATOR = /^[A-Za-z0-9](?:[A-Za-z0-9_]|-(?=[A-Za-z0-9_])){0,38}$/;
const TAG = /^(?:v\d+(?:\.\d+\.\d+)?|[0-9a-f]{40})$/;
const BETA_TAG = /^v\d+\.\d+\.\d+-beta\.\d+$/;
/** Scheme, host, port and path only: nothing that can end the quoted YAML string or start a GitHub `${{ }}` expression. */
const LEDGER_URL_CHARACTERS = /^[A-Za-z0-9._~%:/[\]-]+$/;
const GITHUB_ONLY_FLAGS = [
  ["operator", "--operator"],
  ["version", "--version"],
  ["path", "--path"],
  ["force", "--force"],
] as const;

export const initModes: readonly InitMode[] = ["github", "local", "both"];

/** Why `operator` cannot be the operator list, or undefined when it can. */
export function operatorProblem(operator: string): string | undefined {
  if (operator.trim() === "") {
    return "--operator is empty: give one GitHub login or comma-separated logins with no spaces (for example alice or alice,bob).";
  }
  if (/[\r\n]/.test(operator)) return `--operator "${operator}" contains a line break; give GitHub logins separated by commas.`;
  for (const part of operator.split(",")) {
    const login = part.trim();
    if (login === "") {
      return `--operator "${operator}" has an empty login between commas: give one GitHub login or comma-separated logins with no spaces (for example alice or alice,bob).`;
    }
    const lower = login.toLowerCase();
    if (lower.startsWith("edit") || lower === "your-github-login") {
      return `--operator "${login}" is still the template placeholder; set it to your GitHub login or comma-separated logins.`;
    }
    if (!OPERATOR.test(login)) {
      return `--operator "${login}" is not a GitHub login: 1 to 39 letters, digits, underscores or single dashes, starting with a letter or digit.`;
    }
  }
  return undefined;
}

/** The validated operator list in the compact form written to the caller workflow, deduplicated without regard to case. */
export function normaliseOperator(operator: string): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of operator.split(",")) {
    const login = part.trim();
    const key = login.toLowerCase();
    if (login === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(login);
  }
  return out.join(",");
}

/** Why `tag` cannot be written, or undefined when it can. */
export function tagProblem(tag: string, ledger = false): string | undefined {
  return TAG.test(tag) || (ledger && BETA_TAG.test(tag))
    ? undefined
    : `--version "${tag}" is not a release tag: use vX.Y.Z (for example v1.5.0), the major tag vX (for example v1) or a full 40-character commit SHA.`;
}

/**
 * The ledger URL as `init` commits it (trailing slashes trimmed, otherwise as typed, because it is also the token's audience),
 * or why it is refused. `https://` only: unlike `WACHIMAN_LEDGER_URL` there is no localhost exception in a committed workflow.
 * No message repeats the value, which may carry a password.
 */
export function normaliseLedgerUrl(url: string): { ok: true; url: string } | { ok: false; problem: string } {
  const refuse = (why: string) => ({ ok: false as const, problem: `--ledger ${why}.` });
  const invalid = () => refuse("is not a valid URL; give one like https://ledger.example.com");
  if (/[\s\p{Cc}"'\\]/u.test(url)) return refuse("contains whitespace, a quote, a backslash or a control character");
  if (!/^https:\/\/[^/]/i.test(url)) return refuse("must be a URL that starts with https://, such as https://ledger.example.com");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalid();
  }
  if (parsed.username !== "" || parsed.password !== "") return refuse("must not carry a user name or password");
  if (url.includes("?") || url.includes("#")) return refuse("must not have a query or a fragment");
  if (!LEDGER_URL_CHARACTERS.test(url)) return invalid();
  return { ok: true, url: url.replace(/\/+$/, "") };
}

/** Why the ref cannot call `wachiman-platform.yml`, which exists from v1.17.0. A commit SHA cannot be checked here. */
export function ledgerPinProblem(tag: string): string | undefined {
  const release = /^v(\d+)(?:\.(\d+)\.\d+(-beta\.\d+)?)?/.exec(tag);
  if (!release) return undefined;
  const [, major, minor, beta] = release;
  // A beta of 1.17.0 is older than 1.17.0.
  const firstMinor = beta === undefined ? 17 : 18;
  if (Number(major) > 1 || (Number(major) === 1 && (minor === undefined || Number(minor) >= firstMinor))) return undefined;
  return `--version "${tag}" is too old for --ledger: wachiman-platform.yml exists from v1.17.0. Use v1, v1.17.0 or later, or a full commit SHA.`;
}

export function ledgerFlags(flags: RawInitFlags): { error?: string; ledgerUrl?: string } {
  if (flags.ledger === undefined) return {};
  if (flags.mode === "local")
    return {
      error:
        "--ledger configures the GitHub Actions workflow, and --mode local writes none. Use --mode github or both, or run `wachiman ledger connect <url>` to connect the CLI on this machine.",
    };
  const url = normaliseLedgerUrl(flags.ledger);
  if (!url.ok) return { error: url.problem };
  if (flags.version !== undefined) {
    const error = tagProblem(flags.version, true) ?? ledgerPinProblem(flags.version);
    if (error) return { error };
  }
  return { ledgerUrl: url.url };
}

/** The workflow path in normal form, or why it is refused: relative, `.yml` or `.yaml`, directly under `.github/workflows/`. */
export function normaliseWorkflowPath(path: string): { ok: true; path: string } | { ok: false; problem: string } {
  const refuse = (why: string) => ({ ok: false as const, problem: `--path "${path}" ${why}.` });
  if (path.includes("\u0000") || path.includes("\\")) return refuse("contains a backslash or a NUL character; use forward slashes");
  if (posix.isAbsolute(path)) return refuse("is absolute; give a path relative to the repository");
  const normal = posix.normalize(path);
  if (!normal.startsWith(WORKFLOWS_DIR)) return refuse(`must stay under ${WORKFLOWS_DIR}`);
  const file = normal.slice(WORKFLOWS_DIR.length);
  if (file.includes("/")) return refuse(`must be a file directly in ${WORKFLOWS_DIR}; GitHub does not run workflows in subfolders`);
  if (!/^[^/]+\.ya?ml$/.test(file) || file.startsWith(".")) return refuse("must name a .yml or .yaml file");
  return { ok: true, path: normal };
}

/** The prompt flags, validated together: a role without a file, a bad role, a bad path. `prompt` is absent when none was asked for. */
function promptProblem(flags: RawInitFlags): { error?: string; prompt?: PromptChoice } {
  if (flags.prompt === undefined) {
    return flags.promptRuns === undefined ? {} : { error: "--prompt-runs needs --prompt <file>: it says how that file runs." };
  }
  const runs = flags.promptRuns ?? DEFAULT_OWN_PROMPT_ROLE;
  const runsError = promptRunsProblem(runs);
  if (runsError) return { error: runsError };
  const file = normalisePromptFile(flags.prompt);
  if (!file.ok) return { error: file.problem };
  return { prompt: { file: file.file, runs: runs as OwnPromptRole } };
}

/** Validates the flags, whoever produced them: a parser or the prompts. */
export function resolveInitOptions(
  flags: RawInitFlags,
  ctx: { interactive: boolean; defaultWorkflowRef?: string },
): ResolveResult<InitOptions> {
  const fail = (error: string) => ({ ok: false as const, error });
  if (flags.mode === undefined)
    return fail("init needs --mode github|local|both when it cannot ask; for this machine only, use --mode local.");
  if (!initModes.includes(flags.mode as InitMode)) return fail(`--mode must be github, local or both, got "${flags.mode}".`);
  const mode = flags.mode as InitMode;
  const repoDir = flags.repoDir ?? ".";
  const optionalFiles = {
    ...(flags.prTemplate === true ? { prTemplate: true } : {}),
    ...(flags.agentPointer === false ? { agentPointer: false as const } : {}),
  };
  if (flags.projectKind !== undefined) {
    const kindError = projectKindProblem(flags.projectKind);
    if (kindError) return fail(kindError);
  }
  const promptFlagsProblem = promptProblem(flags);
  if (promptFlagsProblem.error) return fail(promptFlagsProblem.error);
  const settings =
    flags.projectKind === undefined
      ? undefined
      : {
          kind: flags.projectKind as ProjectKind,
          force: flags.force === true,
          ...(promptFlagsProblem.prompt ? { prompt: promptFlagsProblem.prompt } : {}),
        };
  if (promptFlagsProblem.prompt && !settings)
    return fail("--prompt is recorded in .wachiman.yml next to the repository kind; also give --project-kind monorepo|single.");

  const ledger = ledgerFlags(flags);
  if (ledger.error) return fail(ledger.error);

  if (mode === "local") {
    // With a kind, --force means "change a different kind in the settings file", which local mode does write.
    const given = GITHUB_ONLY_FLAGS.filter(
      ([key]) => flags[key] !== undefined && flags[key] !== false && !(key === "force" && settings),
    ).map(([, name]) => name);
    if (given.length > 0)
      return fail(`${given.join(", ")} only apply to a workflow; --mode local writes none. Drop them, or use --mode github or both.`);
    return {
      ok: true,
      options: {
        mode,
        ...optionalFiles,
        ...(settings ? { settings } : {}),
        ...(flags.dryRun ? { dryRun: true as const } : {}),
        repoDir,
        interactive: ctx.interactive,
      },
    };
  }

  if (flags.operator === undefined)
    return fail(
      `init --mode ${mode} needs --operator <github login> when it cannot ask: one GitHub login whose /wachiman comments start a run, or a comma-separated list of logins with no spaces.`,
    );
  const operatorError = operatorProblem(flags.operator);
  if (operatorError) return fail(operatorError);
  const operator = normaliseOperator(flags.operator);

  let tag = flags.version;
  if (tag === undefined) {
    if (ctx.defaultWorkflowRef === undefined) {
      return fail(
        "init needs --version <vX.Y.Z or commit SHA>: this build bundles no known-published workflow ref, and the CLI's own version is never used as one.",
      );
    }
    if (!TAG.test(ctx.defaultWorkflowRef))
      return fail(`the bundled workflow ref "${ctx.defaultWorkflowRef}" is not a release tag; pass --version <vX.Y.Z>.`);
    tag = ctx.defaultWorkflowRef;
  } else {
    const tagError = tagProblem(tag, ledger.ledgerUrl !== undefined);
    if (tagError) return fail(tagError);
  }

  const path = normaliseWorkflowPath(flags.path ?? DEFAULT_WORKFLOW_PATH);
  if (!path.ok) return fail(path.problem);

  return {
    ok: true,
    options: {
      mode,
      github: {
        operator,
        tag,
        path: path.path,
        ...(ledger.ledgerUrl !== undefined ? { ledgerUrl: ledger.ledgerUrl } : {}),
        force: flags.force === true,
        dryRun: flags.dryRun === true,
      },
      ...optionalFiles,
      ...(settings ? { settings } : {}),
      repoDir,
      interactive: ctx.interactive,
    },
  };
}
