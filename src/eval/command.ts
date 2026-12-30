import { existsSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { commandHelp } from "../help";
import { loadArmsFile, parseInlineArm } from "./arms";
import { evalDatabasePath, deleteAllRuns, deleteAllVerdicts, deleteRun, listRuns, openEvalDatabase, pruneCache } from "./store";
import { defaultEvalSuitePath } from "./suite";
import { runEvalMatrix, type EvalRunDeps, type EvalRunIo, type EvalRunOptions, type EvalSplitFilter } from "./run";

export const evalUsage = `wachiman eval run [--suite <file>] [--arms <file>] [--arm <spec>]… [--split dev|holdout|all] [--runs <n>]
                  [--budget <usd>] [--dry-run] [--no-cache] [--no-judge] [--format terminal|json] [--repo-dir <dir>]
wachiman eval list [--json] [--limit <n>] [--repo-dir <dir>]
wachiman eval delete (<run-id> | --all | --older-than <days>) [--repo-dir <dir>]`;

export const EVAL_SUBCOMMANDS = ["run", "list", "delete"] as const;

const defaultArmsPath = (repoDir: string) => join(repoDir, ".wachiman", "eval", "arms.json");

function readValue(argv: string[], i: number, arg: string, eq: number, name: string): [string, number] {
  const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
  if (value === undefined || value === "" || (eq === -1 && value.startsWith("--"))) {
    throw new UsageError(`${name} needs a value.`);
  }
  return [value, eq === -1 ? i + 1 : i];
}

function splitOption(argv: string[], i: number): { name: string; eq: number } {
  const arg = argv[i]!;
  const eq = arg.indexOf("=");
  return { name: eq === -1 ? arg : arg.slice(0, eq), eq };
}

function positiveInteger(name: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`${name} must be a positive integer, got "${value}".`);
  }
  return Number(value);
}

function positiveNumber(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new UsageError(`${name} must be a positive number, got "${value}".`);
  return parsed;
}

export function parseEvalRunArgs(argv: string[], repoDir: string): EvalRunOptions {
  let suitePath: string | undefined;
  let armsPath: string | undefined;
  const armSpecs: string[] = [];
  let split: EvalSplitFilter = "dev";
  let runs = 1;
  let budget = 10;
  let dryRun = false;
  let noCache = false;
  let noJudge = false;
  let format: "terminal" | "json" = "terminal";
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new UsageError(`eval run takes no positional argument, got "${arg}".`);
    const { name, eq } = splitOption(argv, i);
    if (name === "--dry-run" || name === "--no-cache" || name === "--no-judge") {
      if (eq !== -1) throw new UsageError(`${name} takes no value.`);
      if (seen.has(name)) throw new UsageError(`${name} was given twice.`);
      seen.add(name);
      if (name === "--dry-run") dryRun = true;
      else if (name === "--no-cache") noCache = true;
      else noJudge = true;
      continue;
    }
    if (name === "--arm") {
      const [value, next] = readValue(argv, i, arg, eq, name);
      i = next;
      if (armSpecs.includes(value)) throw new UsageError(`--arm ${value} was given twice.`);
      armSpecs.push(value);
      continue;
    }
    const valueOptions = ["--suite", "--arms", "--split", "--runs", "--budget", "--format"];
    if (!valueOptions.includes(name)) throw new UsageError(`Unknown option ${name} for eval run.`);
    const [value, next] = readValue(argv, i, arg, eq, name);
    i = next;
    if (seen.has(name)) throw new UsageError(`${name} was given twice.`);
    seen.add(name);
    if (name === "--suite") suitePath = value;
    else if (name === "--arms") armsPath = value;
    else if (name === "--split") {
      if (value !== "dev" && value !== "holdout" && value !== "all")
        throw new UsageError(`--split must be dev, holdout or all, got "${value}".`);
      split = value;
    } else if (name === "--runs") runs = positiveInteger("--runs", value);
    else if (name === "--budget") budget = positiveNumber("--budget", value);
    else if (name === "--format") {
      if (value !== "terminal" && value !== "json") throw new UsageError(`--format must be terminal or json, got "${value}".`);
      format = value;
    }
  }
  const suite = suitePath ?? defaultEvalSuitePath(repoDir);
  const armsFile = armsPath ?? defaultArmsPath(repoDir);
  const fileArms = loadArmsFile(armsFile);
  const arms = armSpecs.length > 0 ? armSpecs.map((spec) => parseInlineArm(spec, fileArms)) : fileArms;
  if (arms.length === 0) {
    throw new UsageError(`No eval arms: pass --arm <provider[:model][@effort]> or write ${armsFile} (format wachiman.eval-arms/1).`);
  }
  return {
    suitePath: suite,
    arms,
    split,
    runs,
    budget,
    dryRun,
    noCache,
    noJudge,
    format,
  };
}

interface EvalCommandDeps extends EvalRunDeps {
  now?: () => Date;
}

export async function runEvalCommand(
  argv: string[],
  repoDir: string,
  env: Record<string, string | undefined>,
  io: EvalRunIo,
  deps: EvalCommandDeps = {},
): Promise<number> {
  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h") {
    io.stdout(commandHelp(["eval"]) ?? `${evalUsage}\n`);
    return 0;
  }
  if (!(EVAL_SUBCOMMANDS as readonly string[]).includes(first)) {
    throw new UsageError(`Unknown eval subcommand "${first}". Use one of: ${EVAL_SUBCOMMANDS.join(", ")}.`);
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    io.stdout(commandHelp(["eval", first]) ?? `${evalUsage}\n`);
    return 0;
  }
  if (first === "run") {
    const options = parseEvalRunArgs(rest, repoDir);
    return runEvalMatrix(options, repoDir, env, io, deps);
  }
  if (first === "list") return runList(rest, env, io);
  return runDelete(rest, env, io, deps.now ?? (() => new Date()));
}

function runList(argv: string[], env: Record<string, string | undefined>, io: EvalRunIo): number {
  let json = false;
  let limit = 50;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new UsageError(`eval list takes no positional argument, got "${arg}".`);
    const { name, eq } = splitOption(argv, i);
    if (name === "--json") {
      if (eq !== -1) throw new UsageError("--json takes no value.");
      json = true;
    } else if (name === "--limit") {
      const [value, next] = readValue(argv, i, arg, eq, name);
      i = next;
      limit = positiveInteger("--limit", value);
    } else throw new UsageError(`Unknown option ${name} for eval list.`);
  }
  const path = evalDatabasePath(wachimanHome(env));
  if (!existsSync(path)) {
    if (json) io.stdout("[]\n");
    else io.stdout("No eval runs.\n");
    return 0;
  }
  const db = openEvalDatabase(path);
  try {
    const rows = listRuns(db, undefined, limit);
    if (json) {
      io.stdout(`${JSON.stringify(rows, null, 2)}\n`);
      return 0;
    }
    if (rows.length === 0) {
      io.stdout("No eval runs.\n");
      return 0;
    }
    for (const row of rows) {
      io.stdout(
        `${row.id}  ${row.status}  split=${row.split}  runs=${row.runs_per_case}  cost=$${row.total_cost_usd.toFixed(4)}  ${row.created_at}  ${row.repo_key}\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

function runDelete(argv: string[], env: Record<string, string | undefined>, io: EvalRunIo, now: () => Date): number {
  let all = false;
  let olderThan: number | undefined;
  let runId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      if (runId !== undefined) throw new UsageError(`eval delete takes one run id, got "${arg}" too.`);
      runId = arg;
      continue;
    }
    const { name, eq } = splitOption(argv, i);
    if (name === "--all") {
      if (eq !== -1) throw new UsageError("--all takes no value.");
      all = true;
    } else if (name === "--older-than") {
      const [value, next] = readValue(argv, i, arg, eq, name);
      i = next;
      olderThan = positiveInteger("--older-than", value);
      if (olderThan > 36500) throw new UsageError("--older-than must be at most 36500 days.");
    } else if (name === "--run") {
      const [value, next] = readValue(argv, i, arg, eq, name);
      i = next;
      if (runId !== undefined) throw new UsageError("eval delete takes one run id.");
      runId = value;
    } else throw new UsageError(`Unknown option ${name} for eval delete.`);
  }
  const chosen = [all, olderThan !== undefined, runId !== undefined].filter(Boolean).length;
  if (chosen !== 1) throw new UsageError("eval delete needs a run id, --older-than <days> or --all (exactly one).");
  const path = evalDatabasePath(wachimanHome(env));
  if (!existsSync(path)) {
    io.stdout("No eval database.\n");
    return 0;
  }
  const db = openEvalDatabase(path);
  try {
    if (all) {
      const runs = deleteAllRuns(db);
      const verdicts = deleteAllVerdicts(db);
      const cache = pruneCache(db, { all: true });
      io.stdout(`Deleted ${runs} eval run(s), ${cache} cached cell(s) and ${verdicts} human verdict(s).\n`);
      return 0;
    }
    if (olderThan !== undefined) {
      const cutoff = new Date(now().getTime() - olderThan * 86_400_000).toISOString();
      const runs = Number(db.query("DELETE FROM eval_runs WHERE created_at < ?").run(cutoff).changes);
      const cache = pruneCache(db, { olderThanDays: olderThan, now: now() });
      io.stdout(`Deleted ${runs} eval run(s) and ${cache} cached cell(s) older than ${olderThan} day(s).\n`);
      return 0;
    }
    if (!deleteRun(db, runId!)) throw new UsageError(`Eval run "${runId}" was not found.`);
    io.stdout(`Deleted eval run ${runId}.\n`);
    return 0;
  } finally {
    db.close();
  }
}
