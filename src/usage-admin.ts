/** Loads `src/usage/admin.ts` by dynamic import, so the CLI's static closure stays free of the store (AC9). */
import { resolve } from "node:path";
import { UsageError } from "./config";
import type { ForgetPending, ForgetResult, ImportResult, RepairResult } from "./usage/types.ts";
import { repositoryKey } from "./history/store";
import { runHistory, type HistoryArgs } from "./history/command";
import { quoteArgument } from "./wizard/command";

const ADMIN = "./usage/admin.ts";
type Env = Record<string, string | undefined>;
type Io = { stdout: (text: string) => void; stderr: (line: string) => void };
type AdminModule = {
  importHistory(env: Env, io: { warn: (line: string) => void }): ImportResult;
  repairUsage(env: Env, io: { warn: (line: string) => void }): RepairResult;
  forgetUsage(env: Env, repoKey: string | undefined, hooks?: { repoPath?: string }): ForgetResult;
  finishForget(env: Env, repoKey: string | undefined): void;
  ForgetRunning: new (...args: never[]) => Error & { pending: ForgetPending };
};
const load = (): Promise<AdminModule> => import(ADMIN);

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

const forgetIn = (path: string) => `\`wachiman history --forget --repo-dir ${quoteArgument(path, "posix")}\``;

const commandsFor = ({ all, repos }: ForgetPending): string => {
  const own = repos.map((r) => (r.path ? forgetIn(r.path) : `\`wachiman history --forget\` in ${r.key}`));
  const anyway = "`wachiman history --forget --all`";
  if (all) return anyway;
  return `${own.join(" and ")}, or ${anyway} if that checkout is gone`;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const USAGE_SUBCOMMANDS = ["import", "repair"];

export async function runUsage(argv: string[], env: Env, io: Io): Promise<number> {
  const [sub, ...extra] = argv;
  if (!USAGE_SUBCOMMANDS.includes(sub ?? "") || extra.length > 0) {
    throw new UsageError(`usage takes ${USAGE_SUBCOMMANDS.join(", ")} and nothing more (got "${extra[0] ?? sub ?? ""}").`);
  }
  const admin = await load();
  if (sub === "repair") return repair(admin, env, io);
  let result: ImportResult;
  try {
    result = admin.importHistory(env, { warn: io.stderr });
  } catch (error) {
    if (!(error instanceof admin.ForgetRunning)) throw error;
    const { pending } = error as unknown as { pending: ForgetPending };
    io.stderr(
      `wachiman: a forget did not finish, so nothing was imported. Run ${commandsFor(pending)} again until it succeeds, then import.`,
    );
    return 1;
  }
  const { imported, skipped, invalid, interrupted } = result;
  const left =
    invalid > 0
      ? `; ${plural(invalid, "record", "records")} could not be mapped and ${invalid === 1 ? "was" : "were"} skipped (named above)`
      : "";
  io.stdout(
    `Imported ${plural(imported, "run", "runs")} from history; ${skipped} ${skipped === 1 ? "was" : "were"} already in the log${left}.\n`,
  );
  if (interrupted) {
    io.stderr("wachiman: a forget ran during the import, so it stopped; run `wachiman usage import` again if you still want the rest.");
    return 1;
  }
  return 0;
}

/** `usage repair`: drops the imported rows that a live row already holds (docs/features/usage-log.md, "Decisions"). */
function repair(admin: AdminModule, env: Env, io: Io): number {
  let result: RepairResult;
  try {
    result = admin.repairUsage(env, { warn: io.stderr });
  } catch (error) {
    if (!(error instanceof admin.ForgetRunning)) throw error;
    const { pending } = error as unknown as { pending: ForgetPending };
    io.stderr(
      `wachiman: a forget did not finish, so nothing was repaired. Run ${commandsFor(pending)} again until it succeeds, then repair.`,
    );
    return 1;
  }
  const { removed, spendUsd } = result;
  io.stdout(
    removed === 0
      ? "Nothing to repair: no imported run has a live twin.\n"
      : `Deleted ${plural(removed, "imported run", "imported runs")} that the log already held from the live recording ($${spendUsd.toFixed(2)} of spend no longer counted twice). Live runs and run files were not touched.\n`,
  );
  return 0;
}

/** Usage log record, "Forget": usage rows first, then the run files. */
export async function runForget(
  args: HistoryArgs,
  repoDir: string,
  env: Env,
  io: Io,
  loadAdmin: () => Promise<AdminModule> = load,
): Promise<number> {
  const key = args.all ? undefined : repositoryKey(repoDir).key;
  const lines: string[] = [];
  let removed = false;
  let markerSet: boolean;
  try {
    const out = (await loadAdmin()).forgetUsage(env, key, { repoPath: resolve(repoDir) });
    markerSet = out.markerSet;
    removed = out.runs > 0 || out.projects > 0 || out.spillFiles > 0;
    if (out.runs > 0 || out.projects > 0) {
      lines.push(`removed ${plural(out.runs, "usage run", "usage runs")} and ${plural(out.projects, "usage project", "usage projects")}`);
    }
    if (out.spillFiles > 0) lines.push(`removed ${plural(out.spillFiles, "pending usage file", "pending usage files")}`);
    for (const path of out.damaged) {
      lines.push(`not deleted: ${path} (a damaged usage database set aside earlier); delete it yourself if you want it gone`);
    }
  } catch (error) {
    io.stderr(
      `wachiman: the usage log could not be cleared (${reason(error)}). Nothing was reported as forgotten and the run files were kept; fix the cause and run it again. Until it succeeds, \`wachiman usage import\` may refuse to run.`,
    );
    return 1;
  }
  if (lines.length > 0) io.stdout(`${lines.join("\n")}\n`);
  const quiet = (text: string) => {
    if (!(removed && text === "Nothing to remove.\n")) io.stdout(text);
  };
  const again = args.all ? "`wachiman history --forget --all`" : forgetIn(resolve(repoDir));
  let code: number;
  let cause = "";
  try {
    code = await runHistory(args, repoDir, { ...env }, { ...io, stdout: quiet });
  } catch (error) {
    code = 1;
    cause = ` (${reason(error)})`;
  }
  if (code !== 0) {
    io.stderr(
      markerSet
        ? `wachiman: some run files are still on disk${cause}, so \`wachiman usage import\` is refused until ${again} is run again and succeeds.`
        : `wachiman: some run files are still on disk${cause}, and \`wachiman usage import\` can still import them; run ${again} again first.`,
    );
    return code;
  }
  try {
    (await loadAdmin()).finishForget(env, key);
  } catch (error) {
    io.stderr(
      `wachiman: the run files are deleted but the usage log could not record that (${reason(error)}), so \`wachiman usage import\` is refused until ${again} is run again and succeeds.`,
    );
    return 1;
  }
  return 0;
}
