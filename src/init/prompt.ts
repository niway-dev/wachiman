import { UsageError } from "../config";
import type { Prompter } from "../wizard/prompt";
import {
  DEFAULT_WORKFLOW_PATH,
  initModes,
  ledgerFlags,
  ledgerPinProblem,
  normaliseWorkflowPath,
  normalisePromptFile,
  operatorProblem,
  projectKindProblem,
  promptRunsProblem,
  tagProblem,
  type InitMode,
  type ProjectKind,
  type PromptChoice,
  type RawInitFlags,
} from "./options";

/** The values given on the command line are held to the same rules as answers: a bad one is exit 2, never silently asked again. */
export function checkSupplied(flags: RawInitFlags) {
  if (flags.mode !== undefined && !initModes.includes(flags.mode as InitMode))
    throw new UsageError(`--mode must be github, local or both, got "${flags.mode}".`);
  if (flags.promptRuns !== undefined && flags.prompt === undefined)
    throw new UsageError("--prompt-runs needs --prompt <file>: it says how that file runs.");
  const problem =
    (flags.promptRuns !== undefined ? promptRunsProblem(flags.promptRuns) : undefined) ??
    (flags.prompt !== undefined ? promptFileProblem(flags.prompt) : undefined) ??
    (flags.projectKind !== undefined ? projectKindProblem(flags.projectKind) : undefined) ??
    (flags.operator !== undefined ? operatorProblem(flags.operator) : undefined) ??
    ledgerFlags(flags).error ??
    (flags.version !== undefined ? tagProblem(flags.version, flags.ledger !== undefined) : undefined) ??
    (flags.path !== undefined
      ? (() => {
          const p = normaliseWorkflowPath(flags.path!);
          return p.ok ? undefined : p.problem;
        })()
      : undefined);
  if (problem) throw new UsageError(problem);
}

const promptFileProblem = (file: string) => {
  const normal = normalisePromptFile(file);
  return normal.ok ? undefined : normal.problem;
};

/** The two ways to bring a prompt, and the only two the wizard shows. Plain words, with what each costs per pull request. */
const PROMPT_ROLE_CHOICES: { label: string; value: PromptChoice["runs"] }[] = [
  { label: "Use my prompt instead of Wachiman's built-in task (1 pass, ~$0.33/PR)", value: "instead" },
  { label: "Add my prompt alongside Wachiman's review (2 passes, ~$0.47/PR)", value: "beside" },
];

/**
 * The review prompt the repository already has, if any: `undefined` fields mean none. Asks only what the flags left open
 * (`null`: cancelled). It never writes or invents prompt text; a file that is not on disk yet is a warning, not a stop.
 */
async function askPrompt(
  flags: RawInitFlags,
  ctx: { fileExists?: (file: string) => boolean },
  prompter: Prompter,
): Promise<{ prompt?: string; promptRuns?: string } | null> {
  let prompt = flags.prompt;
  if (prompt === undefined) {
    // A dry run writes nothing, so it asks nothing about a file (as with the PR template): `--prompt` previews one.
    if (flags.dryRun) return {};
    const has = await prompter.confirm("Do you already have a review prompt file in this repository?", false);
    if (has === null) return null;
    if (!has) return {};
    const typed = await prompter.text("Path of the prompt file, relative to the repository root", ".github/review-prompt.md", (v) =>
      promptFileProblem(v),
    );
    if (typed === null) return null;
    prompt = typed;
  }
  const normal = normalisePromptFile(prompt);
  if (normal.ok && ctx.fileExists && !ctx.fileExists(normal.file)) {
    prompter.say(
      `${normal.file} does not exist yet. Wachiman will not write it for you: commit it before a review runs (Actions reads it from the base commit).`,
      "warning",
    );
  }
  let promptRuns = flags.promptRuns;
  if (promptRuns === undefined) {
    const role = await prompter.select<PromptChoice["runs"]>("How should your prompt run?", PROMPT_ROLE_CHOICES, 1);
    if (role === null) return null;
    promptRuns = role;
  }
  return { prompt, promptRuns };
}

/**
 * Asks only for what the flags did not give, and returns the same raw flags the parser produces
 * (`null`: the person cancelled). Answers are validated as they are typed; the pure resolver
 * validates everything again.
 */
export async function promptForInit(
  flags: RawInitFlags,
  ctx: { defaultWorkflowRef?: string; githubLogin?: () => string | undefined; fileExists?: (file: string) => boolean },
  prompter: Prompter,
): Promise<RawInitFlags | null> {
  checkSupplied(flags);
  prompter.step("Project type", 2);
  let projectKind = flags.projectKind as ProjectKind | undefined;
  if (projectKind === undefined) {
    const picked = await prompter.select<ProjectKind | "distributed">(
      "What kind of repository is this?",
      [
        { label: "Monorepo", value: "monorepo" },
        { label: "Single project", value: "single" },
        { label: "Distributed repository", value: "distributed", disabled: true },
      ],
      0,
    );
    if (picked === null) return null;
    projectKind = picked as ProjectKind;
  }
  const own = await askPrompt(flags, ctx, prompter);
  if (own === null) return null;
  flags = { ...flags, projectKind, ...own };

  prompter.step("Review mode", 3);
  let mode = flags.mode as InitMode | undefined;
  if (mode === undefined) {
    const picked = await prompter.select<InitMode>(
      "How will Wachiman review this repository?",
      [
        { label: "In GitHub Actions on pull requests", value: "github" },
        { label: "Only on this machine, with my Claude subscription", value: "local" },
        { label: "Both", value: "both" },
      ],
      0,
    );
    if (picked === null) return null;
    mode = picked;
  }
  if (mode === "local") {
    const prTemplate = await askPrTemplate(flags, prompter);
    return prTemplate === null ? null : { ...flags, mode, prTemplate };
  }

  prompter.step("GitHub workflow", 4, mode === "both" ? 6 : 5);

  // The signed-in `gh` user is the likely answer; a login that fails the same rule is not offered.
  // `gh` is only spawned when the operator is going to be asked: `--operator` makes the guess useless.
  const guess = flags.operator === undefined ? ctx.githubLogin?.() : undefined;
  const suggested = guess !== undefined && operatorProblem(guess) === undefined ? guess : undefined;
  if (suggested !== undefined) prompter.say(`Signed in to GitHub as https://github.com/${suggested}; press Enter to use it.`, "muted");
  const operator =
    flags.operator ??
    (await prompter.text(
      "Your GitHub username, or comma-separated GitHub usernames with no spaces (as in https://github.com/<username>): only their /wachiman comments start a paid run",
      suggested,
      (v) => operatorProblem(v),
    ));
  if (operator === null) return null;
  const ledger = flags.ledger !== undefined;
  const pinProblem = (v: string) => tagProblem(v, ledger) ?? (ledger ? ledgerPinProblem(v) : undefined);
  const version = flags.version ?? ctx.defaultWorkflowRef ?? (await prompter.text("Release tag to pin", undefined, pinProblem));
  if (version === null) return null;
  const path = flags.path ?? DEFAULT_WORKFLOW_PATH;
  const prTemplate = await askPrTemplate(flags, prompter);
  return prTemplate === null ? null : { ...flags, mode, operator, version, path, prTemplate };
}

/** The flag when it was given; otherwise the question (`null`: cancelled). Asked once, in every mode, because the template belongs to the repository, not to a review mode. */
async function askPrTemplate(flags: RawInitFlags, prompter: Prompter): Promise<boolean | null> {
  if (flags.prTemplate !== undefined) return flags.prTemplate;
  // A dry run writes nothing, so it asks nothing about a file.
  if (flags.dryRun) return false;
  return prompter.confirm(
    "Also install the PR description template? An existing .github/pull_request_template.md is adopted and replaced (a backup is kept); nothing is committed.",
    true,
  );
}
