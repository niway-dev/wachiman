/**
 * `wachiman memory seed [--at <commit>] [--limit-prs <n>] [--force] [--format terminal|json] [--output <file>]`
 * (spec https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md, "The seed (layer 2)", docs/features/repository-memory.md): the async half of the
 * command. It resolves the base commit, runs the gate, then reads the commit and GitHub, makes one model call
 * and stores the valid drafts. `--accept` stays in `seed.ts`: it is synchronous and calls no model.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config";
import { spawnGit, type GitRunner } from "../evidence";
import { loadConfig, UsageError, type EngineConfig } from "../config";
import { ghWithin, type GhFn } from "../engine";
import { repositoryKey } from "../history/store";
import { openLocalSession, type LocalDeps } from "../local";
import { NOTHING, openUsageRun, seedRunStart } from "../local-usage";
import { getProvider as defaultGetProvider } from "../providers";
import type { ProviderAdapter } from "../providers/types";
import { renderEntry } from "./candidates";
import { writeRemote } from "./seed-remote";
import { draftSeed } from "./seed-draft";
import { collectSeed, DEFAULT_LIMIT_PRS, resolveSeedCommit, SEED_GH_BUDGET_MS, type SeedCollected } from "./seed-collect";
import { INDEX_FILE, MEMORY_DIR } from "./load";
import { loadMemorySettings } from "./settings";
import { runSeedDrafting, SEED_FORMAT, MAX_SEED_DRAFTS, type SeedRun } from "./seed";
import { renderCounterexamples, renderSeedAssistTail, seedAssist, seedAssistJson, type SeedAssist } from "./ast-assist";
import { draftInvariants, INVARIANT_FILE, INVARIANT_FORMAT, runInvariantSeed, type InvariantRun } from "./seed-invariants";

export interface SeedArgs {
  at?: string;
  limitPrs: number;
  force: boolean;
  format: "terminal" | "json";
  output?: string;
  profile?: string;
  /** Mine invariant entries from the fix commits at `--at` instead of drafting conventions (spec 07C). */
  invariants: boolean;
  /** The drafts file to write to the repository: the writing half of the remote seed. It calls no model, so it takes no drafting option. */
  writeRemote?: string;
}

export function parseSeedArgs(argv: string[]): SeedArgs {
  const args: SeedArgs = {
    limitPrs: DEFAULT_LIMIT_PRS,
    invariants: false,
    force: false,
    format: "terminal",
  };
  const given = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = () => {
      if (eq !== -1) return arg.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
      return v;
    };
    if (flag !== "--write-remote") given.add(flag);
    if (flag === "--write-remote") args.writeRemote = value();
    else if (flag === "--force") {
      if (eq !== -1) throw new UsageError("--force takes no value.");
      args.force = true;
    } else if (flag === "--invariants") {
      if (eq !== -1) throw new UsageError("--invariants takes no value.");
      args.invariants = true;
    } else if (flag === "--at") args.at = value();
    else if (flag === "--output") args.output = value();
    else if (flag === "--profile") args.profile = value();
    else if (flag === "--limit-prs") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new UsageError("--limit-prs must be a whole number from 1 to 1000.");
      args.limitPrs = n;
    } else if (flag === "--format") {
      const f = value();
      if (f !== "terminal" && f !== "json") throw new UsageError(`--format must be terminal or json, got "${f}".`);
      args.format = f;
    } else if (flag.startsWith("--")) throw new UsageError(`Unknown option "${flag}" for wachiman memory seed.`);
    else throw new UsageError(`wachiman memory seed takes no argument without --accept, got "${flag}".`);
  }
  if (args.invariants) {
    const unfit = ["--limit-prs", "--force"].filter((f) => given.has(f));
    if (unfit.length > 0)
      throw new UsageError(`--invariants reads fix commits, not pull requests, and has no gate: it takes no ${unfit.join(" or ")}.`);
    if (args.writeRemote !== undefined) throw new UsageError("--invariants and --write-remote exclude each other.");
  }
  if (args.writeRemote !== undefined && given.size > 0)
    throw new UsageError(`--write-remote only writes a drafts file and takes no other option, got ${[...given].join(", ")}.`);
  return args;
}

/** Everything outside the repository that the command touches, swapped in tests. */
export interface SeedCommandDeps {
  git?: GitRunner;
  gh?: GhFn;
  /** The login `gh` is signed in as; undefined when it cannot be read. */
  operator?: () => string | undefined;
  /** The provider and settings, as `wachiman local` opens them. */
  session?: () => {
    provider: ProviderAdapter;
    config: EngineConfig;
    state?: { interrupted: boolean };
  };
  local?: LocalDeps;
  now?: () => Date;
}

interface Io {
  stdout: (text: string) => void;
  stderr: (line: string) => void;
  engineVersion: string;
}

function holdsCommit(gh: GhFn, repo: string, sha: string): boolean {
  try {
    return gh(["api", `repos/${repo}/commits/${sha}`, "--jq", ".sha"]).trim() === sha;
  } catch {
    return false;
  }
}

/**
 * `owner/name` of the origin remote. A remote on another host (an SSH alias such as `git@work:acme/widgets.git`)
 * is confirmed with `gh repo view`, which resolves the default host, and that repository must hold the clone's
 * root commit; a remote it cannot confirm is a usage error.
 */
export function githubSlug(repoDir: string, gh: GhFn, git: GitRunner): string {
  const remote = repositoryKey(repoDir, git).remote;
  const m = remote ? /^[a-z+]+:\/\/([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+)$/.exec(remote) : null;
  if (!m)
    throw new UsageError(
      "memory seed reads merged pull requests from GitHub, and this repository has no origin remote that names an owner and a repository.",
    );
  const [, host, owner, name] = m;
  if (host === "github.com") return `${owner}/${name}`;
  let answer = "";
  try {
    answer = gh(["repo", "view", `${owner}/${name}`, "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
  } catch {
    // An empty answer is reported below.
  }
  if (answer.toLowerCase() === `${owner}/${name}`.toLowerCase()) {
    const root = git(["rev-list", "--max-parents=0", "HEAD"], { cwd: repoDir, timeoutMs: 30_000 }).stdout.trim().split("\n")[0] ?? "";
    if (root !== "" && holdsCommit(gh, answer, root)) return answer;
    throw new UsageError(
      `The origin remote is on "${host}", not github.com, and ${answer} on gh's default host could not be shown to hold this clone's first commit${root ? ` ${root.slice(0, 12)}` : ""} (a different repository, or the lookup failed), so nothing was read.`,
    );
  }
  throw new UsageError(
    answer === ""
      ? `The origin remote is on "${host}", not github.com, and gh could not confirm ${owner}/${name} as a GitHub repository.`
      : `The origin remote is on "${host}", not github.com, and gh answered ${answer} for ${owner}/${name}: that is a different repository on gh's default host, so nothing was read.`,
  );
}

/**
 * The drafting session of a GitHub Actions job (`GITHUB_ACTIONS=true`): the provider the review jobs use, on
 * the credential in the environment (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`). The local session needs a
 * signed-in `claude` and refuses an API key, neither of which a job has. Settings come from the environment
 * only: the job reads no file of the repository that could change the model.
 */
export function openActionsSession(
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
  getProvider: typeof defaultGetProvider,
): { provider: ProviderAdapter; config: EngineConfig } {
  const config = { ...loadConfig(env, warn), trigger: undefined };
  const provider = getProvider(config.provider, config);
  provider.preflight();
  return { provider, config };
}

function defaultOperator(gh: GhFn, warn: (line: string) => void): () => string | undefined {
  return () => {
    try {
      return gh(["api", "user", "--jq", ".login"]).trim() || undefined;
    } catch (error) {
      warn(
        `memory seed: the signed-in gh login could not be read (${error instanceof Error ? error.message : String(error)}); no comment counts as the operator's.`,
      );
      return undefined;
    }
  };
}

interface Report {
  run: SeedRun;
  base: { sha: string; date: string };
  collected?: SeedCollected;
  /** Layer 4: scope counterexamples and the area table; absent when there was nothing to answer. */
  assist?: SeedAssist;
}

/** AC16 proposes a table only for a repository that has none: an existing `index.md` is the owner's. */
const needsAreaTable = (repoDir: string) => !existsSync(join(repoDir, MEMORY_DIR, INDEX_FILE));

const withNewline = (text: string) => (text === "" ? "" : `\n${text}`);

function terminalText(r: Report): string {
  const { run } = r;
  if (run.gated) return `${run.message}\n`;
  const out: string[] = [];
  const c = r.collected;
  if (c)
    out.push(
      `memory seed: read ${c.files.length} file${c.files.length === 1 ? "" : "s"} at ${r.base.sha.slice(0, 7)} and the review threads of ${c.windowPulls.size} merged pull request${c.windowPulls.size === 1 ? "" : "s"} before ${r.base.date}; ${run.loaded} entr${run.loaded === 1 ? "y" : "ies"} already loaded.`,
      ...c.notes,
    );
  const earlier = run.earlier;
  const earlierLine = !earlier
    ? undefined
    : earlier.outcome === "replaced"
      ? `These drafts replace the ${earlier.count} unaccepted draft${earlier.count === 1 ? "" : "s"} that the run of ${earlier.at.slice(0, 10)} left.`
      : `The ${earlier.count} unaccepted draft${earlier.count === 1 ? "" : "s"} made on ${earlier.at.slice(0, 10)} ${earlier.count === 1 ? "is" : "are"} still stored: this run had no valid draft, so it kept them. \`--accept <id>\` still works on them.`;
  if (run.malformed) {
    out.push("The model's output was not a list of drafts, so nothing was stored.");
    if (earlierLine) out.push(earlierLine);
    return `${out.join("\n")}\n`;
  }
  out.push(
    run.drafts.length === 0
      ? "No valid draft."
      : `${run.drafts.length} draft${run.drafts.length === 1 ? "" : "s"}, each shown in full. Nothing is in your memory yet.\n`,
  );
  for (const d of run.drafts)
    out.push(`draft ${d.id}:\n${renderEntry(d)}${withNewline(renderCounterexamples(r.assist?.counterexamples.get(d.id)))}`);
  if (run.overCap > 0)
    out.push(`${run.overCap} more valid draft${run.overCap === 1 ? " was" : "s were"} not stored: the limit is ${MAX_SEED_DRAFTS}.`);
  if (run.rejected.length > 0) {
    out.push(`${run.rejected.length} rejected:`);
    for (const x of run.rejected) out.push(`- ${x.title}\n${x.reasons.map((reason) => `    ${reason}`).join("\n")}`);
  }
  if (earlierLine) out.push(earlierLine);
  const tail = renderSeedAssistTail(r.assist);
  if (tail) out.push(tail);
  if (run.drafts.length > 0)
    out.push(`Next: wachiman memory seed --accept <id>... writes the drafts you name into your personal memory (there is no accept-all).`);
  return `${out.join("\n")}\n`;
}

function jsonObject(r: Report) {
  const { run } = r;
  if (run.gated)
    return {
      format: SEED_FORMAT,
      gated: { message: run.message, loaded: run.loaded },
      drafts: [],
      rejected: [],
    };
  return {
    format: SEED_FORMAT,
    base: r.base,
    loaded: run.loaded,
    drafts: run.drafts,
    rejected: run.rejected,
    overCap: run.overCap,
    malformed: run.malformed,
    ...(run.earlier ? { earlierDrafts: run.earlier } : {}),
    notes: r.collected?.notes ?? [],
    ...(r.assist ? { assist: seedAssistJson(r.assist) } : {}),
  };
}

function invariantsText(r: InvariantRun, sha: string, output?: string, assist?: SeedAssist): string {
  const out: string[] = [
    `memory seed --invariants: ${r.mined} fix commit${r.mined === 1 ? "" : "s"} at or before ${sha.slice(0, 7)}, ${r.focused} focused; ${r.entries.length} invariant${r.entries.length === 1 ? "" : "s"} kept, ${r.rejected.length} rejected; ${r.loaded} entr${r.loaded === 1 ? "y" : "ies"} already committed there.`,
    ...r.notes,
  ];
  if (r.malformed) out.push("The model's output was not a list of drafts, so nothing was kept.");
  if (r.overCap > 0) out.push(`${r.overCap} more valid invariant${r.overCap === 1 ? " was" : "s were"} not kept: the limit is 15.`);
  if (r.rejected.length > 0) {
    out.push(`${r.rejected.length} rejected:`);
    for (const x of r.rejected) out.push(`- ${x.title}\n${x.reasons.map((reason) => `    ${reason}`).join("\n")}`);
  }
  if (r.entries.length > 0) {
    if (output === undefined) out.push(`\n${r.file}`);
    for (const e of r.entries) {
      const found = renderCounterexamples(assist?.counterexamples.get(e.id));
      if (found) out.push(`invariant ${e.id}: ${found}`);
    }
    out.push(
      `Next: put the entries in .wachiman/memory/${INVARIANT_FILE}, add this row to the table of .wachiman/memory/index.md, run \`wachiman memory check\`, and commit both. Nothing was written to your repository or your personal memory.`,
      `index.md row: ${r.indexRow}`,
    );
  }
  const tail = renderSeedAssistTail(assist);
  if (tail) out.push(tail);
  return `${out.join("\n")}\n`;
}

function invariantsJson(r: InvariantRun, base: { sha: string; date: string }, assist?: SeedAssist) {
  return {
    format: INVARIANT_FORMAT,
    base,
    mined: r.mined,
    focused: r.focused,
    loaded: r.loaded,
    entries: r.entries.map((e) => ({
      id: e.id,
      title: e.title,
      kind: e.kind,
      scope: e.scope,
      rule: e.rule,
      why: e.why,
      holdsWhile: e.holdsWhile,
      evidence: e.evidence,
      added: e.added,
    })),
    rejected: r.rejected,
    overCap: r.overCap,
    malformed: r.malformed,
    file: r.file,
    indexRow: r.indexRow,
    notes: r.notes,
    ...(assist ? { assist: seedAssistJson(assist) } : {}),
  };
}

/** `wachiman memory seed --invariants --at <commit>`: no GitHub read, no gate; the model reads only fix commits reachable from `<at>`. */
async function runInvariantsCommand(
  args: SeedArgs,
  base: { sha: string; date: string },
  repoDir: string,
  env: Record<string, string | undefined>,
  io: Io,
  deps: SeedCommandDeps,
  git: GitRunner,
  date: string,
): Promise<number> {
  let session: ReturnType<NonNullable<SeedCommandDeps["session"]>> | undefined;
  let interrupted = false;
  let run: InvariantRun;
  try {
    run = await runInvariantSeed(
      { repoDir, sha: base.sha, date },
      {
        git,
        draft: async (commits, loaded) => {
          session =
            deps.session?.() ??
            (env.GITHUB_ACTIONS === "true"
              ? openActionsSession(env, io.stderr, deps.local?.getProvider ?? defaultGetProvider)
              : openLocalSession({
                  profile: args.profile,
                  verify: false,
                  repoDir,
                  env,
                  stderr: io.stderr,
                  deps: deps.local ?? {},
                  reviewRoles: false,
                  scope: { inputBase: base.sha },
                }));
          const ready = session;
          const state = ready.state ?? { interrupted: false };
          const usage = env.GITHUB_ACTIONS === "true" ? NOTHING : await openUsageRun(env, io.stderr, undefined, repoDir);
          const onSigint = () => {
            state.interrupted = true;
          };
          process.on("SIGINT", onSigint);
          const recorder = usage.begin(
            seedRunStart({ repoDir, sha: base.sha, config: ready.config, provider: ready.provider, engineVersion: io.engineVersion }),
          );
          try {
            const reply = await draftInvariants(
              {
                provider: ready.provider,
                config: ready.config,
                repoDir,
                sha: base.sha,
                repository: "this repository",
                log: io.stderr,
                warn: io.stderr,
                git,
                ...(recorder ? { usage: recorder } : {}),
              },
              commits,
              loaded,
            );
            usage.end({ state: "complete", stop: "complete" });
            return reply;
          } catch (error) {
            interrupted = state.interrupted;
            usage.end({ state: "failed", stop: state.interrupted ? "interrupted" : "error" });
            throw error;
          } finally {
            process.off("SIGINT", onSigint);
            usage.close();
          }
        },
      },
      io.stderr,
    );
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (interrupted) {
      io.stderr("Interrupted: nothing was drafted.");
      return 130;
    }
    io.stderr(
      `memory seed --invariants: could not draft (${error instanceof Error ? error.message : String(error)}); nothing was written.`,
    );
    return 1;
  }
  const json = args.format === "json";
  const assist = run.malformed ? undefined : await seedAssist(repoDir, base.sha, git, run.entries, needsAreaTable(repoDir));
  const summary = json
    ? `${JSON.stringify(invariantsJson(run, base, assist), null, 2)}\n`
    : invariantsText(run, base.sha, args.output, assist);
  if (args.output !== undefined) {
    try {
      writeFileSync(args.output, json ? summary : run.file);
      io.stdout(json ? `memory seed: wrote ${args.output}\n` : `${summary}memory seed: wrote ${args.output}\n`);
    } catch (error) {
      io.stdout(summary);
      io.stderr(
        `memory seed: could not write ${args.output} (${error instanceof Error ? error.message : String(error)}); the result is shown above.`,
      );
      return 1;
    }
  } else io.stdout(summary);
  return run.malformed ? 1 : 0;
}

export async function runSeedCommand(
  argv: string[],
  repoDir: string,
  env: Record<string, string | undefined>,
  io: Io,
  deps: SeedCommandDeps = {},
): Promise<number> {
  const args = parseSeedArgs(argv);
  const git = deps.git ?? spawnGit;
  const started = Date.now();
  const gh = deps.gh ?? ghWithin(() => SEED_GH_BUDGET_MS - (Date.now() - started));
  const home = wachimanHome(env);
  const key = repositoryKey(repoDir, git).key;
  const settings = loadMemorySettings(repoDir, (n) => io.stderr(`note: ${n}`));
  const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  // A job token cannot answer `gh api user`, so Actions takes the login from the workflow input (docs/cli.md).
  const operatorOf = () => {
    const configured = env.GITHUB_ACTIONS === "true" ? env.WACHIMAN_OPERATOR?.trim() : undefined;
    return deps.operator ?? (configured ? () => configured : defaultOperator(gh, io.stderr));
  };
  if (args.writeRemote !== undefined)
    return writeRemote(
      {
        file: args.writeRemote,
        repoDir,
        repo: githubSlug(repoDir, gh, git),
        home,
        minEvidence: settings.minEvidence,
        date,
        operator: operatorOf()(),
      },
      { git, gh },
      io,
    );
  const base = resolveSeedCommit(repoDir, args.at, git);
  if (args.invariants) return runInvariantsCommand(args, base, repoDir, env, io, deps, git, date);
  let collected: SeedCollected | undefined;
  let operator: string | undefined;
  let session: ReturnType<NonNullable<SeedCommandDeps["session"]>> | undefined;
  let repository = "";
  let interrupted = false;

  let run: SeedRun;
  try {
    run = await runSeedDrafting(
      {
        repoDir,
        home,
        key,
        sha: base.sha,
        minEvidence: settings.minEvidence,
        date,
        force: args.force,
        warn: io.stderr,
      },
      {
        collect: async () => {
          session =
            deps.session?.() ??
            (env.GITHUB_ACTIONS === "true"
              ? openActionsSession(env, io.stderr, deps.local?.getProvider ?? defaultGetProvider)
              : openLocalSession({
                  profile: args.profile,
                  verify: false,
                  repoDir,
                  env,
                  stderr: io.stderr,
                  deps: deps.local ?? {},
                  reviewRoles: false,
                  scope: { inputBase: base.sha },
                }));
          repository = githubSlug(repoDir, gh, git);
          operator = operatorOf()();
          collected = collectSeed(
            {
              repoDir,
              sha: base.sha,
              commitDate: base.date,
              repo: repository,
              limitPrs: args.limitPrs,
            },
            { git, gh, operator: () => operator },
          );
          return collected;
        },
        draft: async (inputs, loaded) => {
          const ready = session!;
          const state = ready.state ?? { interrupted: false };
          // docs/on-your-machine.md: the usage log is a laptop record, so Actions never writes it.
          const usage = env.GITHUB_ACTIONS === "true" ? NOTHING : await openUsageRun(env, io.stderr, undefined, repoDir);
          const onSigint = () => {
            state.interrupted = true;
          };
          process.on("SIGINT", onSigint);
          const recorder = usage.begin(
            seedRunStart({
              repoDir,
              sha: base.sha,
              config: ready.config,
              provider: ready.provider,
              engineVersion: io.engineVersion,
            }),
          );
          try {
            const reply = await draftSeed(
              {
                provider: ready.provider,
                config: ready.config,
                repoDir,
                sha: base.sha,
                repository,
                minEvidence: settings.minEvidence,
                operator,
                log: io.stderr,
                warn: io.stderr,
                git,
                ...(recorder ? { usage: recorder } : {}),
              },
              inputs,
              loaded,
            );
            usage.end({ state: "complete", stop: "complete" });
            return reply;
          } catch (error) {
            interrupted = state.interrupted;
            usage.end({
              state: "failed",
              stop: state.interrupted ? "interrupted" : "error",
            });
            throw error;
          } finally {
            process.off("SIGINT", onSigint);
            usage.close();
          }
        },
      },
    );
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (interrupted) {
      io.stderr("Interrupted: nothing was drafted and nothing was stored.");
      return 130;
    }
    io.stderr(`memory seed: could not draft (${error instanceof Error ? error.message : String(error)}); nothing was stored.`);
    return 1;
  }

  const assist = !run.gated && !run.malformed ? await seedAssist(repoDir, base.sha, git, run.drafts, needsAreaTable(repoDir)) : undefined;
  const report: Report = { run, base, collected, ...(assist ? { assist } : {}) };
  const text = args.format === "json" ? `${JSON.stringify(jsonObject(report), null, 2)}\n` : terminalText(report);
  if (args.output !== undefined) {
    try {
      writeFileSync(args.output, text);
      io.stdout(`memory seed: wrote ${args.output}\n`);
    } catch (error) {
      io.stdout(text);
      io.stderr(
        `memory seed: could not write ${args.output} (${error instanceof Error ? error.message : String(error)}); the drafts are stored and shown above.`,
      );
      return 1;
    }
  } else io.stdout(text);
  return !run.gated && run.malformed ? 1 : 0;
}
