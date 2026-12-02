/** `wachiman usage import` and the usage half of `wachiman history --forget`. The only module besides `local-usage.ts` that loads `src/usage/`, by dynamic import, so the CLI's static closure stays free of the store (AC9). Neither command runs on GitHub Actions: only laptop commands reach this file. */
import { UsageError } from "./config";
import { repositoryKey } from "./history/store";
import { runHistory, type HistoryArgs } from "./history/command";

const ADMIN = "./usage/admin.ts";
type Env = Record<string, string | undefined>;
type Io = { stdout: (text: string) => void; stderr: (line: string) => void };
type AdminModule = {
  importHistory(env: Env, io: { warn: (line: string) => void }): { imported: number; skipped: number; invalid: number };
  forgetUsage(env: Env, repoKey: string | undefined): { runs: number; projects: number; spillFiles: number; damaged: string[] };
};
const load = (): Promise<AdminModule> => import(ADMIN);

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const USAGE_SUBCOMMANDS = ["import"];

/** Returns the exit code. Output is a short count on stdout; the first-run notice, when this creates the log, goes to stderr. */
export async function runUsage(argv: string[], env: Env, io: Io): Promise<number> {
  const [sub, ...extra] = argv;
  if (sub !== "import" || extra.length > 0) {
    throw new UsageError(`usage takes ${USAGE_SUBCOMMANDS.join(", ")} and nothing more (got "${extra[0] ?? sub ?? ""}").`);
  }
  const { imported, skipped, invalid } = (await load()).importHistory(env, { warn: io.stderr });
  io.stdout(`Imported ${plural(imported, "run", "runs")} from history; ${skipped} ${skipped === 1 ? "was" : "were"} already in the log.\n`);
  return 0;
}

/** `history --forget [--all]`: the usage rows first, then the run files (spec, "Forget"). A usage log that cannot be opened or emptied stops it with exit 1 before any run file is removed, so a retry finishes both. */
export async function runForget(args: HistoryArgs, repoDir: string, env: Env, io: Io): Promise<number> {
  const key = args.all ? undefined : repositoryKey(repoDir).key;
  const lines: string[] = [];
  try {
    const out = (await load()).forgetUsage(env, key);
    if (out.runs > 0 || out.projects > 0) {
      lines.push(`removed ${plural(out.runs, "usage run", "usage runs")} and ${plural(out.projects, "usage project", "usage projects")}`);
    }
    if (out.spillFiles > 0) lines.push(`removed ${plural(out.spillFiles, "pending usage file", "pending usage files")}`);
    for (const path of out.damaged) {
      lines.push(`not deleted: ${path} (a damaged usage database set aside earlier); delete it yourself if you want it gone`);
    }
  } catch (error) {
    io.stderr(
      `wachiman: the usage log could not be cleared (${error instanceof Error ? error.message : String(error)}). Nothing was reported as forgotten and the run files were kept; fix the cause and run it again.`,
    );
    return 1;
  }
  if (lines.length > 0) io.stdout(`${lines.join("\n")}\n`);
  return runHistory(args, repoDir, env, io);
}
