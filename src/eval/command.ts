import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { spawnGit } from "../evidence";
import { commandHelp } from "../help";
import { loadArmsFile, parseInlineArm } from "./arms";
import { compareRun } from "./compare";
import { parseJudgeSpec } from "./judge";
import { ensureEvalSuiteWritable, formatMineTerminal, mineEvalCandidates, writeEvalSuiteFile, type EvalMineResult } from "./mine";
import {
  deleteAllRuns,
  deleteAllVerdicts,
  deleteRun,
  evalDatabasePath,
  listRuns,
  openEvalDatabase,
  pruneCache,
  upsertVerdict,
} from "./store";
import { defaultEvalSuitePath } from "./suite";
import { runEvalMatrix, type EvalRunDeps, type EvalRunIo, type EvalRunOptions, type EvalSplitFilter } from "./run";
import { repositoryKey } from "../history/store";

export const evalUsage = `wachiman eval run [--suite <file>] [--arms <file>] [--arm <spec>]… [--split dev|holdout|all] [--runs <n>]
                  [--budget <usd>] [--dry-run] [--no-cache] [--judge <provider[:model]> | --no-judge] [--format terminal|json] [--repo-dir <dir>]
wachiman eval mine [--since <ref>] [--limit <n>] [--max-healthy <n>] [--write] [--force] [--out <file>] [--format terminal|json] [--repo-dir <dir>]
wachiman eval compare [--run <id> | --latest] [--suite <file>] [--format terminal|json] [--reveal-holdout] [--repo-dir <dir>]
wachiman eval verdict <case-id> (--bug <bug-id> caught|missed | --finding <fingerprint> real-bug|noise) [--reason <text>] [--repo-dir <dir>]
wachiman eval list [--json] [--limit <n>] [--repo-dir <dir>]
wachiman eval delete (<run-id> | --all | --older-than <days>) [--repo-dir <dir>]`;

export const EVAL_SUBCOMMANDS = ["run", "mine", "compare", "verdict", "list", "delete"] as const;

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
  let judge: string | undefined;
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
    const valueOptions = ["--suite", "--arms", "--split", "--runs", "--budget", "--format", "--judge"];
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
    } else if (name === "--judge") judge = value;
  }
  if (judge !== undefined && noJudge) throw new UsageError("--judge and --no-judge cannot be used together.");
  if (judge !== undefined) parseJudgeSpec(judge);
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
    ...(judge !== undefined ? { judge } : {}),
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
  if (first === "mine") return runMine(rest, repoDir, io, deps);
  if (first === "compare") return runCompare(rest, repoDir, env, io, deps.now ?? (() => new Date()));
  if (first === "verdict") return runVerdict(rest, repoDir, env, io);
  if (first === "list") return runList(rest, env, io);
  return runDelete(rest, env, io, deps.now ?? (() => new Date()));
}

interface ParsedEvalMine {
  since?: string;
  limit: number;
  maxHealthy?: number;
  write: boolean;
  force: boolean;
  out?: string;
  format: "terminal" | "json";
}

function parseEvalMineArgs(argv: string[]): ParsedEvalMine {
  let since: string | undefined;
  let limit = 20;
  let maxHealthy: number | undefined;
  let write = false;
  let force = false;
  let out: string | undefined;
  let format: "terminal" | "json" = "terminal";
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new UsageError(`eval mine takes no positional argument, got "${arg}".`);
    const { name, eq } = splitOption(argv, i);
    if (name === "--write" || name === "--force") {
      if (eq !== -1) throw new UsageError(`${name} takes no value.`);
      if (seen.has(name)) throw new UsageError(`${name} was given twice.`);
      seen.add(name);
      if (name === "--write") write = true;
      else force = true;
      continue;
    }
    if (name !== "--since" && name !== "--limit" && name !== "--max-healthy" && name !== "--out" && name !== "--format") {
      throw new UsageError(`Unknown option ${name} for eval mine.`);
    }
    const [value, next] = readValue(argv, i, arg, eq, name);
    i = next;
    if (seen.has(name)) throw new UsageError(`${name} was given twice.`);
    seen.add(name);
    if (name === "--since") since = value;
    else if (name === "--limit") limit = positiveInteger("--limit", value);
    else if (name === "--max-healthy") {
      if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new UsageError(`--max-healthy must be a non-negative integer, got "${value}".`);
      maxHealthy = Number(value);
    } else if (name === "--out") out = value;
    else {
      if (value !== "terminal" && value !== "json") throw new UsageError(`--format must be terminal or json, got "${value}".`);
      format = value;
    }
  }
  return {
    ...(since !== undefined ? { since } : {}),
    limit,
    ...(maxHealthy !== undefined ? { maxHealthy } : {}),
    write,
    force,
    ...(out !== undefined ? { out } : {}),
    format,
  };
}

function runMine(argv: string[], repoDir: string, io: EvalRunIo, deps: EvalCommandDeps): number {
  const parsed = parseEvalMineArgs(argv);
  const outPath =
    parsed.out === undefined ? defaultEvalSuitePath(repoDir) : isAbsolute(parsed.out) ? parsed.out : join(repoDir, parsed.out);
  if (parsed.write) ensureEvalSuiteWritable(outPath, parsed.force);
  const result: EvalMineResult = mineEvalCandidates(
    repoDir,
    {
      ...(parsed.since !== undefined ? { since: parsed.since } : {}),
      limit: parsed.limit,
      ...(parsed.maxHealthy !== undefined ? { maxHealthy: parsed.maxHealthy } : {}),
    },
    deps.git ?? spawnGit,
  );
  let wroteTo: string | undefined;
  let emptyNote: string | undefined;
  if (parsed.write) {
    if (result.suite.cases.length > 0) {
      writeEvalSuiteFile(outPath, result.suite, parsed.force);
      wroteTo = outPath;
    } else {
      emptyNote = `No eval cases were mined; ${outPath} was not written.`;
    }
  }
  if (parsed.format === "json") {
    const output =
      emptyNote === undefined ? result : { ...result, notice: [result.notice, emptyNote].filter((text) => text !== undefined).join(" ") };
    io.stdout(`${JSON.stringify(output, null, 2)}\n`);
  } else io.stdout(formatMineTerminal(result, wroteTo, emptyNote));
  return 0;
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

interface ParsedCompare {
  runId?: string;
  latest: boolean;
  suitePath?: string;
  format: "terminal" | "json";
  revealHoldout: boolean;
}

function parseCompareArgs(argv: string[]): ParsedCompare {
  let runId: string | undefined;
  let latest = false;
  let suitePath: string | undefined;
  let format: "terminal" | "json" = "terminal";
  let revealHoldout = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new UsageError(`eval compare takes no positional argument, got "${arg}".`);
    const { name, eq } = splitOption(argv, i);
    if (name === "--latest") {
      if (eq !== -1) throw new UsageError("--latest takes no value.");
      latest = true;
      continue;
    }
    if (name === "--reveal-holdout") {
      if (eq !== -1) throw new UsageError("--reveal-holdout takes no value.");
      revealHoldout = true;
      continue;
    }
    if (name === "--run" || name === "--suite" || name === "--format") {
      const [value, next] = readValue(argv, i, arg, eq, name);
      i = next;
      if (name === "--run") {
        if (runId !== undefined) throw new UsageError("--run was given twice.");
        runId = value;
      } else if (name === "--suite") {
        if (suitePath !== undefined) throw new UsageError("--suite was given twice.");
        suitePath = value;
      } else {
        if (value !== "terminal" && value !== "json") throw new UsageError(`--format must be terminal or json, got "${value}".`);
        format = value;
      }
      continue;
    }
    throw new UsageError(`Unknown option ${name} for eval compare.`);
  }
  if (runId !== undefined && latest) throw new UsageError("eval compare takes --run <id> or --latest, not both.");
  return {
    ...(runId !== undefined ? { runId } : {}),
    latest: runId === undefined ? true : latest,
    ...(suitePath !== undefined ? { suitePath } : {}),
    format,
    revealHoldout,
  };
}

function runCompare(argv: string[], repoDir: string, env: Record<string, string | undefined>, io: EvalRunIo, now: () => Date): number {
  const parsed = parseCompareArgs(argv);
  const dbPath = evalDatabasePath(wachimanHome(env));
  if (!existsSync(dbPath)) throw new UsageError("No eval runs found. Run `wachiman eval run` first.");
  const db = openEvalDatabase(dbPath);
  try {
    const repoKey = parsed.runId === undefined ? repositoryKey(repoDir).key : undefined;
    const { output } = compareRun({
      db,
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : { latest: true }),
      ...(repoKey !== undefined ? { repoKey } : {}),
      ...(parsed.suitePath !== undefined ? { suitePath: parsed.suitePath } : {}),
      format: parsed.format,
      revealHoldout: parsed.revealHoldout,
      now,
      revealReason: "eval compare --reveal-holdout",
    });
    io.stdout(output);
    return 0;
  } finally {
    db.close();
  }
}

interface ParsedVerdict {
  caseId: string;
  targetKind: "bug" | "healthy-finding";
  targetKey: string;
  verdict: string;
  reason?: string;
}

function parseVerdictArgs(argv: string[]): ParsedVerdict {
  let caseId: string | undefined;
  let bug: { id: string; verdict: string } | undefined;
  let finding: { fingerprint: string; verdict: string } | undefined;
  let reason: string | undefined;
  const takeAfterFlag = (argv: string[], i: number, name: string, eq: number, arg: string) => {
    if (eq !== -1) return { first: arg.slice(eq + 1), next: i };
    const value = argv[i + 1];
    if (value === undefined || value === "" || value.startsWith("--")) throw new UsageError(`${name} needs a value.`);
    return { first: value, next: i + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      if (caseId !== undefined) throw new UsageError(`eval verdict takes one case id, got "${arg}" too.`);
      caseId = arg;
      continue;
    }
    const { name, eq } = splitOption(argv, i);
    if (name === "--bug" || name === "--finding") {
      const { first, next } = takeAfterFlag(argv, i, name, eq, arg);
      const word = argv[next + 1];
      if (first.trim() === "") throw new UsageError(`${name} needs a value.`);
      if (word === undefined || word.startsWith("--")) throw new UsageError(`${name} needs a verdict after its target.`);
      i = next + 1;
      if (name === "--bug") {
        if (bug !== undefined || finding !== undefined) throw new UsageError("eval verdict takes exactly one of --bug or --finding.");
        if (word !== "caught" && word !== "missed") throw new UsageError(`--bug verdict must be caught or missed, got "${word}".`);
        bug = { id: first.trim(), verdict: word };
      } else {
        if (bug !== undefined || finding !== undefined) throw new UsageError("eval verdict takes exactly one of --bug or --finding.");
        if (word !== "real-bug" && word !== "noise") throw new UsageError(`--finding verdict must be real-bug or noise, got "${word}".`);
        finding = { fingerprint: first.trim(), verdict: word };
      }
      continue;
    }
    if (name === "--reason") {
      if (reason !== undefined) throw new UsageError("--reason was given twice.");
      if (eq !== -1) {
        reason = arg.slice(eq + 1);
        if (reason === "") throw new UsageError("--reason needs a value.");
      } else {
        const value = argv[++i];
        if (value === undefined || value === "") throw new UsageError("--reason needs a value.");
        reason = value;
      }
      continue;
    }
    throw new UsageError(`Unknown option ${name} for eval verdict.`);
  }
  if (caseId === undefined) throw new UsageError("eval verdict needs a case id.");
  const chosen = [bug, finding].filter((entry) => entry !== undefined).length;
  if (chosen !== 1)
    throw new UsageError("eval verdict needs exactly one of --bug <bug-id> caught|missed or --finding <fingerprint> real-bug|noise.");
  return {
    caseId,
    targetKind: bug !== undefined ? "bug" : "healthy-finding",
    targetKey: bug !== undefined ? bug.id : finding!.fingerprint,
    verdict: bug !== undefined ? bug.verdict : finding!.verdict,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function runVerdict(argv: string[], repoDir: string, env: Record<string, string | undefined>, io: EvalRunIo): number {
  const parsed = parseVerdictArgs(argv);
  const dbPath = evalDatabasePath(wachimanHome(env));
  const db = openEvalDatabase(dbPath);
  try {
    const repoKey = repositoryKey(repoDir).key;
    upsertVerdict(db, {
      repoKey,
      caseId: parsed.caseId,
      targetKind: parsed.targetKind,
      targetKey: parsed.targetKey,
      verdict: parsed.verdict,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    });
    io.stdout(`Recorded verdict for ${parsed.caseId}: ${parsed.targetKind} ${parsed.targetKey} = ${parsed.verdict}\n`);
    return 0;
  } finally {
    db.close();
  }
}
