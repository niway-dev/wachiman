#!/usr/bin/env bun
/**
 * wachiman: advisory pull request reviews by an agent CLI.
 *
 *   wachiman review <pr> [paths…]   review it; after the first review, only what changed
 *                                       since the last reviewed commit
 *   wachiman comment <pr>           route the operator's comment, read from $REQUEST, to a
 *                                       review or an answer
 *   wachiman threads <pr>           answer the pending Wachiman threads, with no review; only
 *                                       when the head was already reviewed
 *   wachiman local [paths…]         review the committed branch of a clone on the signed-in
 *                                       `claude`, and print it; no GitHub call (src/local.ts)
 *   wachiman loop [--base <ref>]   one review round of a fix loop on the signed-in `claude`; exit 0
 *                                       converged, 10 findings open, 11 stopped (src/loop/command.ts)
 *   wachiman ask [question…]        answer a question about the local change, or explain it; one
 *                                       call, no GitHub request, grounded in the stored review (src/local-ask.ts)
 *   wachiman history                list and judge what `local --history` kept on this laptop
 *   wachiman status                 what the local history kept and its estimated cost; files only
 *   wachiman ledger connect|disconnect|pull  connect to the spend ledger and download its entries (src/ledger-read/)
 *   wachiman dashboard              spend, findings and loops across every repository in the history, as one
 *                                       static HTML file or JSON, from a rebuildable index (src/store/)
 *   wachiman setup [--profile <name>] bind this repository to an account profile (home config only);
 *                                       on a terminal without --profile it asks
 *   wachiman init                   write the GitHub caller workflow, or hand over to `setup`
 *   wachiman doctor                 explain what a local run would use and what would fail
 *   wachiman profile …              list, create, add, login, remove and default account profiles
 *   wachiman project show|unbind    inspect or remove this repository's binding
 *   wachiman memory check|archive|candidates|add|show|propose   repository memory in .wachiman/memory (src/memory/)
 *   wachiman upgrade [--check]     update the CLI, then the workflow pin in this repository (src/upgrade/)
 *   wachiman skills install|uninstall  copy the agent skills into place, or remove what was copied
 *   wachiman lsp status|install     where the context graph finds its language servers, or install the TypeScript one
 *   wachiman pr-template show|install|status|check|format|risk|strip  the PR description template: install it,
 *                                       report its state, check and reorder a description, and compute the risk floor
 *   wachiman --setup-profile [name] sign in an isolated Claude Code profile under the Wachiman home
 *
 * Exit codes: 0 posted or nothing to do; 1 engine error (nothing posted); 2 usage error; 3 the spend
 * ledger stopped the run before any model call (a limit with `limit_mode: fail`, a repository it does
 * not know, a job without an OIDC token, or an unreachable ledger with `ledger_unavailable: stop`);
 * 130 cancelled (`local`, `loop`, `setup`, `init`); `loop` also exits 10 and 11 (see its help).
 * The settings are documented in docs/cli.md.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { missingSettingsNotice, wantsRepoSettings, withoutFileModelAndEffort } from "./repo-settings";
import { writeStepSummary, type CallCost } from "./cost";
import { isAutomatic, loadConfig, resolveModelDefaults, UsageError } from "./config";
import { runTelemetry } from "./telemetry/command";
import { runForget, runUsage } from "./usage-admin";
import { parseHistoryArgs, runHistory } from "./history/command";
import { parseStatusArgs, runStatus } from "./status/command";
import { parseDashboardArgs, runDashboard } from "./store/command";
import { parseLedgerArgs, runLedger } from "./ledger-read/command";
import { pullLedger } from "./ledger-read/pull";
import { parsePrStateArgs, runPrState } from "./pr-state";
import { realWaitDeps, runPrStateWait } from "./pr-state-wait";
import {
  LedgerStopped,
  SpendLimitReached,
  comment,
  dailyRunsReached,
  defaultGh,
  isThreadQuestion,
  review,
  threadReplies,
  settingsFileMissing,
  withBaseSettings,
  type Deps,
  type GhFn,
  type ReviewLineComment,
} from "./engine";
import { parseLocalArgs, runLocal } from "./local";
import { parseLoopArgs, runLoop } from "./loop/command";
import { parseAskArgs, runAsk } from "./local-ask";
import { parseProfileArgs, parseProjectArgs, runProfile, runProject } from "./accounts/commands";
import { wachimanHome } from "./accounts/config";
import { parseLspArgs, runLsp } from "./context-graph/lsp/command";
import { parseSkillsArgs, runSkills } from "./skills/install";
import { runPrTemplate } from "./pr-template/run";
import { runMemoryWithAssists } from "./memory/command";
import { runSeedCommand } from "./memory/seed-command";
import { parseUpgradeArgs, runUpgrade } from "./upgrade/command";
import { detectInstall } from "./install-kind";
import { cancelUpdateCheck, finishUpdateCheck, startUpdateCheck } from "./update-check";
import { parseDoctorArgs, runDoctor } from "./doctor/run";
import { ghLogin } from "./init/github-login";
import { DEFAULT_WORKFLOW_REF } from "./init/options";
import { projectCommands } from "./wizard/command";
import { DEFAULT_ISOLATED_NAME, setupProfile } from "./profiles";
import { resetConfidence } from "./fidelity/sink";
import { getProvider, PROVIDER_NAMES, UnknownProviderError } from "./providers";
import type { OpencodePreflightCache } from "./providers/opencode";
import { parseSetupFlags } from "./setup/args";
import { failureDocument, printDocument } from "./init/json";
import { telemetryState } from "./init/telemetry";
import { runInitFromArgv } from "./init/run";
import { ensureRipgrep } from "./ripgrep";
import { runSetupCommand } from "./setup/run";
import { commandHelp, helpFor, isCommand, rootHelp } from "./help";
import { shouldLaunch } from "./wizard/interactive";
import { isMissingPackage } from "./wizard/load";
import { plain, type Paint } from "./wizard/tone";

/** package.json sits one level above src/; in a copied layout it may belong to someone else. */
export function readVersion(dir = import.meta.dir) {
  try {
    const path = join(dir, "..", "package.json");
    if (!existsSync(path)) return "unknown";
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    return pkg.name === "wachiman" ? String(pkg.version) : "unknown";
  } catch {
    return "unknown";
  }
}

/** The environment the engine reads, with `--mode` (when given) as `WACHIMAN_MODE`. */
export function envWithMode(env: NodeJS.ProcessEnv, mode: string | undefined): NodeJS.ProcessEnv {
  return mode === undefined ? env : { ...env, WACHIMAN_MODE: mode };
}

/**
 * The environment a `local` run reads: `--mode`, `--verifier-model` and `--verify-min-severity` (each when given) as
 * `WACHIMAN_MODE`, `WACHIMAN_VERIFIER_MODEL` and `WACHIMAN_VERIFY_MIN_SEVERITY`, so a flag wins over the environment
 * and `.wachiman.yml` (docs/features/repository-settings.md).
 */
export function envWithLocalFlags(
  env: NodeJS.ProcessEnv,
  flags: { mode?: string; verifierModel?: string; verifyMinSeverity?: string },
): NodeJS.ProcessEnv {
  return {
    ...envWithMode(env, flags.mode),
    ...(flags.verifierModel === undefined ? {} : { WACHIMAN_VERIFIER_MODEL: flags.verifierModel }),
    ...(flags.verifyMinSeverity === undefined ? {} : { WACHIMAN_VERIFY_MIN_SEVERITY: flags.verifyMinSeverity }),
  };
}

/**
 * Takes `--repo-dir <dir>` or `--repo-dir=<dir>` out of the arguments. The directory is the
 * reviewed head, which the engine reads as data; it is not the engine's own working directory.
 */
export function extractRepoDir(argv: string[]) {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo-dir") {
      value = argv[++i];
      if (value === undefined || value === "") throw new UsageError("--repo-dir needs a directory.");
    } else if (arg.startsWith("--repo-dir=")) {
      value = arg.slice("--repo-dir=".length);
      if (value === "") throw new UsageError("--repo-dir needs a directory.");
    } else {
      rest.push(arg);
    }
  }
  const repoDir = resolve(value ?? ".");
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    throw new UsageError(`--repo-dir ${repoDir} is not a directory.`);
  }
  return { repoDir, rest };
}

/** The `--repo-dir` the caller typed, resolved to an absolute path; the working directory when there is none. Never throws: it only reads the arguments. */
export function requestedRepoDir(argv: string[]): string {
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo-dir") value = argv[++i];
    else if (argv[i].startsWith("--repo-dir=")) value = argv[i].slice("--repo-dir=".length);
  }
  return resolve(value || ".");
}

/** Whether a question can be asked: Bun's `prompt` reads stdin and writes to stdout, and the question itself goes to stderr, so all three must be terminals. */
export function canAskOnTerminal(stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }, stderr: { isTTY?: boolean }): boolean {
  return stdin.isTTY === true && stdout.isTTY === true && stderr.isTTY === true;
}

/** Asks one question on the terminal and returns the typed answer (Bun's synchronous `prompt`); only used when `canAskOnTerminal`. */
function askOnTerminal(question: string): string | undefined {
  console.error(question);
  return prompt("Your choice (1 or 2):") ?? undefined;
}

/**
 * Writes all of `text` to a file descriptor before returning. `process.stdout.write` is
 * asynchronous on a pipe, and `process.exit` right after it cuts a long report short.
 */
export function writeAll(fd: number, text: string) {
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(fd, bytes, offset);
    } catch (error) {
      // A non-blocking pipe that is full: wait for the reader.
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/**
 * The command a run executes. A `threads` run whose trigger is a review comment and whose request asks
 * a question is `comment`: it is answered in the thread (docs/features/ask.md, decision "A line comment that invokes the mention is answered in its thread"). Everything else keeps
 * its command.
 */
export function routeMode(mode: string, commentLine: ReviewLineComment | undefined, request: string, keyword: string) {
  return mode === "threads" && commentLine !== undefined && isThreadQuestion(request, keyword) ? "comment" : mode;
}

/**
 * The review comment a question was written on, from the workflow's environment (docs/features/ask.md, decision "A line comment that invokes the mention is answered in its thread").
 * Unset when the run is not about a review comment. Only the numbers and the path are read; the
 * comment's text is `REQUEST`.
 */
export function readCommentLine(env: Record<string, string | undefined>): ReviewLineComment | undefined {
  const id = env.WACHIMAN_COMMENT_ID ?? "";
  if (id === "") return undefined;
  const number = (name: string) => {
    const raw = env[name] ?? "";
    if (raw === "") return null;
    if (!/^\d+$/.test(raw)) throw new UsageError(`${name} must be a comment id or a line number, got "${raw}".`);
    return Number(raw);
  };
  if (!/^\d+$/.test(id)) throw new UsageError(`WACHIMAN_COMMENT_ID must be a comment id, got "${id}".`);
  return {
    id: Number(id),
    replyTo: number("WACHIMAN_COMMENT_IN_REPLY_TO"),
    path: env.WACHIMAN_COMMENT_PATH || null,
    line: number("WACHIMAN_COMMENT_LINE"),
  };
}

function required(env: Record<string, string | undefined>, name: string) {
  const value = env[name];
  if (value === undefined || value === "") throw new UsageError(`${name} is not set`);
  return value;
}

/** `doctor`, `profile` and `project`: no GitHub, no model call; the account store and the machine only. */
function runAccountCommand(
  mode: "doctor" | "profile" | "project",
  args: string[],
  repoDir: string,
  env: Record<string, string | undefined>,
) {
  const io = { stdout: (text: string) => writeAll(1, text), stderr: (line: string) => console.error(line) };
  const deps = { doctor: { version: readVersion() } };
  if (mode === "profile") return runProfile(parseProfileArgs(args), env, io, deps);
  if (mode === "project") return runProject(parseProjectArgs(args, repoDir), env, io, deps);
  const parsed = parseDoctorArgs(args, repoDir);
  if ("help" in parsed) return (io.stdout(commandHelp(["doctor"])!), 0);
  return runDoctor(parsed, env, io, deps.doctor);
}

/** The colors for help: loaded only when stdout is a terminal, so a run with piped output never loads chalk. */
async function paintFor(output: { isTTY?: boolean }, env: Record<string, string | undefined>): Promise<Paint> {
  if (output.isTTY !== true) return plain;
  // A clone that never ran `bun install` has no chalk: its help is plain text. Any other failure is a bug and shows.
  const style = await import("./wizard/style").catch(plainWhenMissing);
  return style?.terminalStyle(output, env) ?? plain;
}

/** `undefined` for a package that is not installed, the error itself for anything else. */
function plainWhenMissing(error: unknown): undefined {
  if (isMissingPackage(error)) return undefined;
  throw error;
}

/** `setup` and `init`: asked on a terminal, flags and exit code 2 otherwise. A cancellation is exit 130. */
async function runWizard(
  mode: "setup" | "init",
  args: string[],
  repoDir: string,
  env: Record<string, string | undefined>,
): Promise<number> {
  const io = { stdout: (text: string) => writeAll(1, text), stderr: (line: string) => console.error(line) };
  const version = readVersion();
  if (mode === "setup") {
    const flags = parseSetupFlags(args, repoDir);
    if (flags.help) return (io.stdout(commandHelp(["setup"])!), 0);
    return runSetupCommand(flags, env, io, { doctor: { version }, ripgrep: ensureRipgrep });
  }
  if (args.includes("--help") || args.includes("-h")) return (io.stdout(commandHelp(["init"])!), 0);
  return runInitFromArgv(args, repoDir, env, io, {
    version,
    defaultWorkflowRef: DEFAULT_WORKFLOW_REF,
    githubLogin: ghLogin,
    // Choosing local/both already requests setup, which saves the binding without asking again.
    bindNow: (prompter, mode, closing) =>
      runSetupCommand({ repoDir }, env, io, {
        doctor: { version },
        ripgrep: ensureRipgrep,
        interactive: true,
        prompter,
        fromInit: true,
        initMode: mode,
        unboundHints: projectCommands("setup", repoDir, process.cwd()),
        closing,
      }),
  });
}

/**
 * `wachiman reset-confidence <pr> [--commit <sha>]`: the first step of a review run (docs/features/pr-confidence.md,
 * decision "The review body is the record"). It rewrites the PR Confidence block to `cannot say` for the commit under review
 * before the push wait, so a run cancelled during it leaves no letter from an older commit. No
 * model, no provider. A failure inside the reset itself (reading or writing the description) is a
 * warning and the exit code stays 0. A usage or configuration error is not: a bad pull request
 * number or flag, an invalid `WACHIMAN_*` value, or a missing `GH_TOKEN` or
 * `GITHUB_REPOSITORY` exits non-zero. The workflow steps run it with `continue-on-error`.
 */
export function runResetConfidence(args: string[], env: Record<string, string | undefined>, gh: GhFn = defaultGh): number {
  const [prArg, ...flags] = args;
  const pr = Number(prArg);
  if (!/^\d+$/.test(prArg ?? "") || pr <= 0) throw new UsageError("reset-confidence needs a pull request number.");
  let commit: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] !== "--commit" || !flags[i + 1])
      throw new UsageError(`reset-confidence: unexpected "${flags[i]}". Accepted form: --commit <sha>.`);
    commit = flags[++i];
  }
  const config = loadConfig(env);
  if (!config.confidence) return 0;
  required(env, "GH_TOKEN");
  const repo = required(env, "GITHUB_REPOSITORY");
  resetConfidence({ gh, dryRun: config.dryRun, log: (line) => console.log(line), warn: (line) => console.error(line) }, repo, pr, commit);
  return 0;
}

/**
 * `wachiman check-daily-limit <pr> --commit <sha>`: runs in the reusable workflow before the push
 * debounce wait and tool installs (docs/features/spend-limits.md). When this repository has already
 * reached `max_daily_runs` today (UTC), it posts the once-per-day notice on the pull request and
 * writes `reached=true` to `$GITHUB_OUTPUT`, so every later step in the job is skipped. No model,
 * no provider. A count lookup that fails warns and lets the run continue (fail open).
 */
export function runCheckDailyLimit(
  args: string[],
  env: Record<string, string | undefined>,
  gh: GhFn = defaultGh,
  now?: () => number,
): number {
  const [prArg, ...flags] = args;
  const pr = Number(prArg);
  if (!/^\d+$/.test(prArg ?? "") || pr <= 0) throw new UsageError("check-daily-limit needs a pull request number.");
  let commit: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] !== "--commit" || !flags[i + 1])
      throw new UsageError(`check-daily-limit: unexpected "${flags[i]}". Accepted form: --commit <sha>.`);
    commit = flags[++i];
  }
  if (!commit) throw new UsageError("check-daily-limit needs --commit <sha>.");
  const config = loadConfig(env);
  if (!isAutomatic(config.trigger) || config.maxDailyRuns === 0) return 0;
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_RUN_ID) return 0;
  required(env, "GH_TOKEN");
  const repo = required(env, "GITHUB_REPOSITORY");
  const deps = {
    gh,
    config,
    log: (line: string) => console.log(line),
    warn: (line: string) => console.error(line),
    runEnv: env,
    engineVersion: readVersion(),
    ...(now ? { now } : {}),
  } as Deps;
  if (dailyRunsReached(deps, repo, pr, commit) && env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, "reached=true\n");
  }
  return 0;
}

async function printRootHelp(env: Record<string, string | undefined>): Promise<number> {
  writeAll(1, rootHelp(await paintFor(process.stdout, env)));
  return 0;
}

/**
 * Bare `wachiman`, with no arguments. On a terminal (stdin, stdout and stderr, no CI) it opens the
 * interactive launcher; anywhere else it prints the root help, as it always did. This is the one
 * place that decides what a bare invocation does. A command chosen in the launcher runs through
 * `main` again, with WACHIMAN_INTRO_DONE set so it does not play the intro a second time.
 */
async function runNoArgs(env: Record<string, string | undefined>): Promise<number> {
  const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
  // The same test the launcher applies, so a bare `wachiman` outside a terminal never loads the terminal UI.
  if (shouldLaunch(env, streams)) {
    // Without the packages (a clone that never ran `bun install`) the launcher does not open: the help is printed.
    const launcher = await import("./wizard/launcher").catch(plainWhenMissing);
    const launched = await launcher?.maybeLaunch({
      env,
      version: readVersion(),
      dispatch: (args) => main(args, { ...env, WACHIMAN_INTRO_DONE: "1" }),
    });
    if (launched !== undefined) return launched;
  }
  return printRootHelp(env);
}

/** One short line and where to look; the command's own page is `wachiman <command> --help`. */
function usageError(message: string, command: string | undefined): number {
  const hint = isCommand(command) ? `wachiman ${command} --help` : "wachiman --help";
  console.error(`wachiman: ${message}\nRun '${hint}'.`);
  return 2;
}

/** `--refresh`: download the ledger first. A failed download warns and leaves the files already on disk in use. */
async function refreshLedger(env: Record<string, string | undefined>) {
  try {
    const r = await pullLedger(wachimanHome(env), env, undefined);
    console.error(`wachiman: ledger refreshed (${r.entries} entries, ${r.from} to ${r.to}).`);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    console.error(
      `wachiman: ledger refresh failed: ${error instanceof Error ? error.message : error}. Showing the entries already downloaded.`,
    );
  }
}

/** The commands that may print the update notice (src/update-check/): `--no-update-check` is a flag of these only. */
const UPDATE_CHECK_COMMANDS = ["local", "doctor", "status"];

/**
 * Takes `--no-update-check` out of the arguments before `--`. It is a bare switch: `--no-update-check=1` is a usage
 * error, like any other flag that takes no value.
 */
export function extractNoUpdateCheck(argv: string[]): { rest: string[]; noUpdateCheck: boolean } {
  const rest: string[] = [];
  let noUpdateCheck = false;
  const end = argv.indexOf("--");
  argv.forEach((arg, i) => {
    if (end !== -1 && i >= end) rest.push(arg);
    else if (arg === "--no-update-check") noUpdateCheck = true;
    else if (arg.startsWith("--no-update-check=")) throw new UsageError("--no-update-check takes no value.");
    else rest.push(arg);
  });
  return { rest, noUpdateCheck };
}

/**
 * Runs the command. For `local`, `doctor` and `status` on an interactive terminal it also asks the npm registry
 * whether a notable release is out, while the command runs, and prints one notice on stderr afterwards. It never
 * changes the command's output or exit code (src/update-check/).
 */
export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const mode = argv[0];
  if (mode === undefined || !UPDATE_CHECK_COMMANDS.includes(mode)) return dispatch(argv, env);
  let extracted: ReturnType<typeof extractNoUpdateCheck>;
  try {
    extracted = extractNoUpdateCheck(argv);
  } catch (error) {
    if (error instanceof UsageError) return usageError(error.message, mode);
    throw error;
  }
  const version = readVersion();
  let check: ReturnType<typeof startUpdateCheck>;
  try {
    check = startUpdateCheck({
      command: mode,
      argv: extracted.rest,
      env,
      streams: { stdout: process.stdout, stderr: process.stderr },
      version,
      install: detectInstall(version),
      noUpdateCheck: extracted.noUpdateCheck,
      home: wachimanHome(env),
    });
  } catch {
    // An unusable `WACHIMAN_HOME` is the command's own error to report; the check just does not run.
    check = { active: false };
  }
  let code: number;
  try {
    code = await dispatch(extracted.rest, env);
  } catch (error) {
    cancelUpdateCheck(check);
    throw error;
  }
  await finishUpdateCheck(check, {
    exitCode: code,
    fastCommand: mode !== "local",
    paint: check.active ? await paintFor(process.stderr, env).catch(() => plain) : plain,
    env,
    writeStderr: (text) => writeAll(2, text),
  });
  return code;
}

async function dispatch(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const mode = argv[0];
  if (argv.length === 0) {
    // A command picked in the launcher goes through `main` again and handles its own errors; this
    // catches the launcher's (reading the repository, the config, the terminal) the same way.
    try {
      return await runNoArgs(env);
    } catch (error) {
      console.error(`wachiman: ${error instanceof Error ? error.message : error}`);
      return 1;
    }
  }
  if (mode === "--help" || mode === "-h") return await printRootHelp(env);
  // Before extractRepoDir, the configuration, git, authentication and any model: help reads nothing. The
  // `help` branches of the parsers below only serve direct callers of `parse*`; `helpFor` catches every
  // `--help` and `-h` first.
  const help = helpFor(argv, await paintFor(process.stdout, env));
  if (help !== undefined) {
    if ("error" in help) return usageError(help.error, "help");
    writeAll(1, help.text);
    return 0;
  }
  if (mode === "--version" || mode === "-v") {
    console.log(readVersion());
    return 0;
  }
  try {
    if (mode === "--setup-profile") {
      if (argv.length > 2) throw new UsageError("--setup-profile takes at most one profile name.");
      // One notice per run, before anything is created: the command is kept, but `profile create` is
      // where it is going (docs/features/accounts.md).
      console.error(`wachiman: --setup-profile is kept as an alias of \`wachiman profile create ${argv[1] ?? DEFAULT_ISOLATED_NAME}\`.`);
      setupProfile({ name: argv[1], home: wachimanHome(env), env });
      return 0;
    }
    if (mode === "skills") {
      // Before extractRepoDir: no repository is read, so `--repo-dir` is a usage error here.
      const parsed = parseSkillsArgs(argv.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp(["skills"])!), 0);
      return runSkills(
        parsed,
        env,
        { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) },
        { version: readVersion() },
      );
    }
    if (mode === "lsp") {
      const parsed = parseLspArgs(argv.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp(["lsp"])!), 0);
      return runLsp(parsed, env, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) });
    }
    if (mode === "telemetry") {
      // Before extractRepoDir: no repository is read. Only the opt-in choice in the Wachiman home; no request is made here.
      return runTelemetry(argv.slice(1), env, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) });
    }
    if (mode === "usage") {
      return await runUsage(argv.slice(1), env, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) });
    }
    if (mode === "ledger" || mode === "sync") {
      // docs/cli.md#ledger
      const parsed = mode === "sync" ? parseLedgerArgs(["push", ...argv.slice(1)]) : parseLedgerArgs(argv.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp([mode])!), 0);
      return await runLedger(parsed, env, { stdout: (text) => writeAll(1, text), stderr: (text) => void process.stderr.write(text) });
    }
    if (mode === "pr-state") {
      // Before extractRepoDir: no clone is read, so `--repo-dir` is a usage error here. Read-only: it never posts (docs/features/pr-state.md).
      const parsed = parsePrStateArgs(argv.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp(["pr-state"])!), 0);
      const io = { stdout: (text: string) => writeAll(1, text), stderr: (line: string) => console.error(line) };
      if (parsed.wait)
        return await runPrStateWait(
          { ...parsed, wait: true, timeoutS: parsed.timeoutS!, intervalS: parsed.intervalS! },
          defaultGh,
          io,
          realWaitDeps,
        );
      return runPrState(parsed, defaultGh, io);
    }
    const { repoDir, rest: args } = extractRepoDir(argv);
    if (mode === "eval") {
      const { runEvalCommand } = await import("./eval/command");
      return await runEvalCommand(
        args.slice(1),
        repoDir,
        env,
        { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) },
        { version: readVersion() },
      );
    }
    if (mode === "local") {
      // No GitHub: no token, no repository, no `gh` function anywhere on this path.
      const localArgs = parseLocalArgs(args.slice(1));
      // Why: docs/features/patrol.md, "The mode is read like `model` and `effort`".
      return await runLocal(localArgs, repoDir, envWithLocalFlags(env, localArgs), {
        stdout: (text) => writeAll(1, text),
        stderr: (line) => console.error(line),
        engineVersion: readVersion(),
      });
    }
    if (mode === "loop") {
      // Like `local`: no GitHub token, no `gh` function anywhere on this path.
      return await runLoop(parseLoopArgs(args.slice(1)), repoDir, env, {
        stdout: (text) => writeAll(1, text),
        stderr: (line) => console.error(line),
        engineVersion: readVersion(),
      });
    }
    if (mode === "ask") {
      // Like `local`: no GitHub token, no `gh` function anywhere on this path.
      return await runAsk(parseAskArgs(args.slice(1)), repoDir, env, {
        stdout: (text) => writeAll(1, text),
        stderr: (line) => console.error(line),
        engineVersion: readVersion(),
      });
    }
    if (mode === "pr-template") {
      // No model, no provider; `check --pr` and `risk` shell out to gh and git in the repository directory.
      return runPrTemplate(args.slice(1), repoDir, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) });
    }
    if (mode === "memory" && args[1] === "seed" && !args.includes("--accept") && !args.includes("--help") && !args.includes("-h")) {
      return await runSeedCommand(args.slice(2), repoDir, env, {
        stdout: (text) => writeAll(1, text),
        stderr: (line) => console.error(line),
        engineVersion: readVersion(),
      });
    }
    if (mode === "memory") {
      // No model, no provider. `check`, `candidates`, `add` and `show` read files and git; `propose` also pushes with the developer's git credentials and calls `gh`.
      return await runMemoryWithAssists(
        args.slice(1),
        repoDir,
        { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) },
        { env, ...(canAskOnTerminal(process.stdin, process.stdout, process.stderr) ? { ask: askOnTerminal } : {}) },
      );
    }
    if (mode === "doctor" || mode === "profile" || mode === "project") {
      return runAccountCommand(mode, args.slice(1), repoDir, env);
    }
    if (mode === "upgrade") {
      const parsed = parseUpgradeArgs(args.slice(1), repoDir);
      if ("help" in parsed) return (writeAll(1, commandHelp(["upgrade"])!), 0);
      return runUpgrade(parsed, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) }, { version: readVersion() });
    }
    if (mode === "setup" || mode === "init") return await runWizard(mode, args.slice(1), repoDir, env);
    if (mode === "status") {
      const parsed = parseStatusArgs(args.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp(["status"])!), 0);
      if (parsed.refresh) await refreshLedger(env);
      return runStatus(parsed, repoDir, env, {
        stdout: (text) => writeAll(1, text),
        stderr: (line) => console.error(line),
        version: readVersion(),
      });
    }
    if (mode === "dashboard") {
      const parsed = parseDashboardArgs(args.slice(1));
      if ("help" in parsed) return (writeAll(1, commandHelp(["dashboard"])!), 0);
      if (parsed.refresh) await refreshLedger(env);
      return runDashboard(parsed, env, { stdout: (text) => writeAll(1, text), stderr: (line) => console.error(line) });
    }
    if (mode === "history") {
      const parsed = parseHistoryArgs(args.slice(1));
      const io = { stdout: (text: string) => writeAll(1, text), stderr: (line: string) => console.error(line) };
      return parsed.forget ? await runForget(parsed, repoDir, env, io) : runHistory(parsed, repoDir, env, io);
    }
    if (mode === "reset-confidence") return runResetConfidence(args.slice(1), env);
    if (mode === "check-daily-limit") return runCheckDailyLimit(args.slice(1), env);
    const [, prArg, ...rest] = args;
    if (mode !== "review" && mode !== "comment" && mode !== "threads") {
      throw new UsageError(`Unknown command "${mode}".`);
    }
    const pr = Number(prArg);
    if (!/^\d+$/.test(prArg ?? "") || pr <= 0) {
      throw new UsageError(`${mode} needs a pull request number.`);
    }
    if (mode !== "review" && rest.length > 0) throw new UsageError(`${mode} takes no paths.`);
    // The mode decides who started the run, whatever the environment says: the operator's
    // command is never held to the automatic ceiling, and a thread run always is (docs/features/spend-limits.md).
    const loaded = loadConfig(env);
    // WACHIMAN_READ_DEPS reads the person's own checkout, so it is local only: here it is ignored. It is on by default,
    // so the line is printed only when it was set on explicitly, to keep default CI output quiet.
    if (loaded.readDeps && (env.WACHIMAN_READ_DEPS ?? "") !== "") {
      console.error("WACHIMAN_READ_DEPS is ignored: it works only in wachiman local.");
    }
    const commentLine = mode === "review" ? undefined : readCommentLine(env);
    // A thread reply that asks a question is answered in its thread, as a line question (docs/features/ask.md
    // (line comments)); the rest of the thread-only run is unchanged. Its trigger is the question's, not
    // an automatic run's, so it does not spend from the automatic ceiling.
    const effective = routeMode(mode, commentLine, env.REQUEST ?? "", loaded.mention);
    const routed =
      effective === "comment" ? { ...loaded, trigger: "comment" } : effective === "threads" ? { ...loaded, trigger: "thread" } : loaded;
    const opencodePreflightCache: { value?: OpencodePreflightCache } = {};
    const mainProvider = (c: typeof routed) => getProvider(c.provider, { ...c, opencodePreflightCache });
    // The verifier is its own adapter on its own model, always at effort high (docs/features/verify.md).
    let verifier =
      routed.verify && mode !== "threads"
        ? getProvider(routed.provider, {
            ...routed,
            model: routed.verifierModel,
            effort: routed.verifierEffort,
            opencodePreflightCache,
          })
        : undefined;
    let provider = mainProvider(routed);
    required(env, "GH_TOKEN");
    const repo = required(env, "GITHUB_REPOSITORY");
    const request = effective === "comment" ? required(env, "REQUEST") : "";
    // Before any call is paid for: a missing binary or settings file would fail every batch.
    try {
      provider.preflight();
      verifier?.preflight();
    } catch (error) {
      console.error(`wachiman: ${error instanceof Error ? error.message : error}`);
      return 1;
    }
    // Where no workflow input or WACHIMAN_* set them, the model and the effort come from the base
    // commit's `.wachiman.yml` (never the head's, docs/features/repository-settings.md), so the estimate, the size gate and every
    // call agree. The adapters are rebuilt only when the file changed one of them.
    let settingsMissing: boolean | undefined;
    let config = withBaseSettings(
      routed,
      defaultGh,
      repo,
      pr,
      (line) => console.log(line),
      (line) => console.error(line),
      () => void (settingsMissing = true),
    );
    if (config.model !== routed.model || config.effort !== routed.effort) {
      // The verifier has its own model and effort high, so it is rebuilt separately below.
      const before = provider;
      provider = mainProvider(config);
      try {
        provider.preflight();
      } catch (error) {
        // A value the base file set that this provider cannot use must not block the pull request that fixes it.
        console.error(
          `wachiman: ignored model/effort from .wachiman.yml at the base commit: ${error instanceof Error ? error.message : error}; using the workflow's values.`,
        );
        provider = before;
        config = withoutFileModelAndEffort(routed, config);
      }
    }
    // The base file's `verifier_model` reaches the verifier only through a rebuilt adapter: it was built from the
    // workflow's values before the file was read. A model it cannot use falls back to the workflow's value.
    if (verifier && config.verifierModel !== routed.verifierModel) {
      const rebuilt = getProvider(config.provider, {
        ...config,
        model: config.verifierModel,
        effort: config.verifierEffort,
        opencodePreflightCache,
      });
      try {
        rebuilt.preflight();
        verifier = rebuilt;
      } catch (error) {
        console.error(
          `wachiman: ignored verifier_model from .wachiman.yml at the base commit: ${error instanceof Error ? error.message : error}; using ${routed.verifierModel}.`,
        );
        config = { ...config, verifierModel: routed.verifierModel, verifierModelSource: routed.verifierModelSource };
      }
    }
    // The model is final here (docs/features/patrol.md, "One reader").
    config = resolveModelDefaults(config);
    const costs: CallCost[] = [];
    const ledgerNotes: string[] = [];
    // No `.wachiman.yml` at the base commit: say so in the log and the job summary, never in the review comment.
    const settingsNotices: string[] = [];
    // `withBaseSettings` already read the file unless model and effort were set explicitly; only then read it here.
    if (
      effective === "review" &&
      (settingsMissing ?? (!wantsRepoSettings(routed, { ranker: true }) && settingsFileMissing(defaultGh, repo, pr)))
    ) {
      const notice = missingSettingsNotice("the base commit");
      settingsNotices.push(notice);
      console.log(notice);
    }
    const deps: Deps = {
      costs,
      ledgerNotes,
      gh: defaultGh,
      provider,
      ...(verifier ? { verifier } : {}),
      config,
      repoDir,
      ...(config.ranker === "jev" ? { ranker: { key: env.TYPESAFE_API_KEY || undefined, url: config.rankerUrl, repoDir } } : {}),
      engineVersion: readVersion(),
      log: (line) => console.log(line),
      warn: (line) => console.error(line),
    };
    try {
      if (effective === "review") await review(deps, repo, pr, rest);
      else if (effective === "threads") await threadReplies(deps, repo, pr, env.WACHIMAN_COMMENT_AUTHOR || undefined);
      else await comment(deps, repo, pr, request, env.WACHIMAN_COMMENT_AUTHOR || undefined, commentLine);
    } finally {
      // Also after a failed run: the calls it made were paid for.
      writeStepSummary(costs, env, undefined, ledgerNotes, settingsNotices);
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError || error instanceof UnknownProviderError) {
      // `init --json` promises one document on stdout even when the arguments fail before init runs (a bad --repo-dir).
      if (mode === "init" && argv.includes("--json")) {
        printDocument(
          (text) => writeAll(1, text),
          failureDocument({
            mode: null,
            dryRun: argv.includes("--dry-run"),
            repoDir: requestedRepoDir(argv),
            report: {},
            code: "usage",
            message: error.message,
            telemetry: telemetryState(env),
          }),
        );
        return 2;
      }
      return usageError(error.message, mode);
    }
    if (error instanceof SpendLimitReached) {
      // The notice is already posted. `notice` mode keeps the job green.
      if (error.mode === "notice") {
        console.log(`wachiman: spend limit reached: ${error.message}`);
        return 0;
      }
      console.error(`wachiman: spend limit reached: ${error.message}`);
      return 3;
    }
    if (error instanceof LedgerStopped) {
      console.error(`wachiman: ledger: ${error.message}`);
      return 3;
    }
    console.error(`wachiman: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
