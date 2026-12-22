/**
 * `wachiman ledger connect <url> | disconnect | pull [--since <n>d] | push | sync-config` (docs/features/spend-report.md).
 * `pull` reads `GET /v1/entries`; `push` posts finished local runs to `POST /v1/ingest`; `sync-config`
 * changes the opt-in sync settings. The token is read from standard input without echo and never printed.
 */
import { wachimanHome } from "../accounts/config";
import { UsageError } from "../config";
import { repositoryKey } from "../history/store";
import { deleteCredentials, normaliseLedgerUrl, resolveCredentials, writeCredentials, credentialsPath } from "./credentials";
import { DEFAULT_PULL_DAYS, MAX_PULL_DAYS, pullLedger, realPullDeps, type PullDeps } from "./pull";

export const ledgerUsage = `wachiman ledger connect <url>            ask for the ledger token (read or sync-scoped; not echoed) and keep it, mode 0600
wachiman ledger disconnect              delete the stored credentials
wachiman ledger pull [--since <n>d]     download the last ${DEFAULT_PULL_DAYS} days (at most ${MAX_PULL_DAYS}) of the ledger's entries
wachiman ledger push [--all] [--dry-run] [--machine <label>]
                                       upload finished local runs to POST /v1/ingest
wachiman ledger sync-config [--all-projects | --per-project] [--enable-project | --disable-project]
                 [--auto on|off] [--machine <label>] [--status]
                                       configure opt-in local sync`;
export const syncUsage = "wachiman sync [--all] [--dry-run] [--machine <label>]  top-level alias of `wachiman ledger push`";

export type LedgerArgs =
  | { action: "connect"; url: string }
  | { action: "disconnect" }
  | { action: "pull"; sinceDays?: number }
  | { action: "push"; all?: boolean; dryRun?: boolean; machine?: string }
  | {
      action: "sync-config";
      allProjects?: boolean;
      perProject?: boolean;
      enableProject?: boolean;
      disableProject?: boolean;
      auto?: boolean;
      machine?: string;
      status?: boolean;
    };

const flagName = (arg: string) => {
  const eq = arg.indexOf("=");
  return { name: eq === -1 ? arg : arg.slice(0, eq), eq };
};
const flagValue = (arg: string, rest: string[], index: number, eq: number, flag: string): string => {
  const value = eq === -1 ? rest[index + 1] : arg.slice(eq + 1);
  if (value === undefined || value === "" || value.startsWith("-")) throw new UsageError(`${flag} takes a value.`);
  return value;
};

function parsePullArgs(rest: string[]): LedgerArgs {
  let sinceDays: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const { name, eq } = flagName(arg);
    if (name !== "--since") throw new UsageError(`ledger pull does not take "${arg}".`);
    const v = eq === -1 ? rest[++i] : arg.slice(eq + 1);
    if (v === undefined || !/^\d+d$/.test(v)) throw new UsageError(`--since takes a number of days such as 7d, got "${v ?? ""}".`);
    sinceDays = Number.parseInt(v, 10);
    if (sinceDays < 1 || sinceDays > MAX_PULL_DAYS) throw new UsageError(`--since takes 1 to ${MAX_PULL_DAYS} days.`);
  }
  return { action: "pull", ...(sinceDays !== undefined ? { sinceDays } : {}) };
}

function parsePushArgs(rest: string[]): LedgerArgs {
  let all = false;
  let dryRun = false;
  let machine: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const { name, eq } = flagName(arg);
    if (name === "--all" && eq === -1) all = true;
    else if (name === "--dry-run" && eq === -1) dryRun = true;
    else if (name === "--machine") {
      machine = flagValue(arg, rest, i, eq, "--machine");
      if (eq === -1) i++;
    } else throw new UsageError(`ledger push does not take "${arg}".`);
  }
  return { action: "push", ...(all ? { all: true } : {}), ...(dryRun ? { dryRun: true } : {}), ...(machine ? { machine } : {}) };
}

function parseSyncConfigArgs(rest: string[]): LedgerArgs {
  const args: Extract<LedgerArgs, { action: "sync-config" }> = { action: "sync-config" };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const { name, eq } = flagName(arg);
    if (name === "--all-projects" && eq === -1) args.allProjects = true;
    else if (name === "--per-project" && eq === -1) args.perProject = true;
    else if (name === "--enable-project" && eq === -1) args.enableProject = true;
    else if (name === "--disable-project" && eq === -1) args.disableProject = true;
    else if (name === "--status" && eq === -1) args.status = true;
    else if (name === "--auto") {
      const value = flagValue(arg, rest, i, eq, "--auto");
      if (eq === -1) i++;
      if (value !== "on" && value !== "off") throw new UsageError(`--auto takes on or off, got "${value}".`);
      args.auto = value === "on";
    } else if (name === "--machine") {
      args.machine = flagValue(arg, rest, i, eq, "--machine");
      if (eq === -1) i++;
    } else throw new UsageError(`ledger sync-config does not take "${arg}".`);
  }
  if (args.allProjects && args.perProject) throw new UsageError("--all-projects and --per-project cannot be combined.");
  if (args.enableProject && args.disableProject) throw new UsageError("--enable-project and --disable-project cannot be combined.");
  return args;
}

export function parseLedgerArgs(argv: string[]): LedgerArgs | { help: true } {
  const [action, ...rest] = argv;
  if (action === undefined || action === "--help" || action === "-h") return { help: true };
  if (rest.includes("--help") || rest.includes("-h")) return { help: true };
  if (action === "connect") {
    if (rest.length !== 1 || rest[0]!.startsWith("--")) throw new UsageError("ledger connect takes one argument: the ledger URL.");
    return { action, url: rest[0]! };
  }
  if (action === "disconnect") {
    if (rest.length > 0) throw new UsageError("ledger disconnect takes no argument.");
    return { action };
  }
  if (action === "pull") return parsePullArgs(rest);
  if (action === "push") return parsePushArgs(rest);
  if (action === "sync-config") return parseSyncConfigArgs(rest);
  throw new UsageError(`Unknown ledger action "${action}".`);
}

/** One line from standard input; on a terminal, typed without echo. */
export async function readSecretLine(stderr: (text: string) => void): Promise<string> {
  const stdin = process.stdin;
  stderr("Read token (input is hidden): ");
  if (stdin.isTTY) {
    return await new Promise<string>((resolve, reject) => {
      let text = "";
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf8");
      const done = (fn: () => void) => {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        stderr("\n");
        fn();
      };
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === "\r" || ch === "\n") return done(() => resolve(text));
          if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
          if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
          else text += ch;
        }
      };
      stdin.on("data", onData);
    });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  stderr("\n");
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
}

export interface LedgerIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readToken?: () => Promise<string>;
  pull?: PullDeps;
}

interface PushSummary {
  dryRun: boolean;
  account?: string;
  batches: number;
  projects: number;
  runs: number;
  calls: number;
  skipped: number;
  droppedCalls: number;
  accepted: number;
  updated: number;
  duplicate: number;
  confirmed: number;
}

function pushSummary(result: PushSummary): string {
  const noun = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const batches = `${result.batches} ${result.batches === 1 ? "batch" : "batches"}`;
  const counts = `${noun(result.runs, "run")} (${noun(result.calls, "call")})`;
  const skipped = result.skipped > 0 ? `, ${result.skipped} skipped` : "";
  const dropped = result.droppedCalls > 0 ? `, ${result.droppedCalls} call(s) past the per-run limit skipped` : "";
  if (result.dryRun)
    return `Dry run: ${counts} from ${noun(result.projects, "project")} would be sent in ${batches}${skipped}${dropped}; nothing was sent.\n`;
  if (result.batches === 0) return "Nothing to push: no finished local runs match the selected projects.\n";
  return `Pushed ${result.confirmed} of ${counts} in ${batches} to account ${result.account ?? "unknown"}: ${result.accepted} accepted, ${result.updated} updated, ${result.duplicate} duplicate${skipped}${dropped}.\n`;
}

async function runSyncConfig(args: Extract<LedgerArgs, { action: "sync-config" }>, home: string, io: LedgerIo): Promise<number> {
  const { readSyncConfig, writeSyncConfig, validateMachineLabel } = await import("../ledger-sync/config.ts");
  const current = readSyncConfig(home);
  const next = { ...current };
  let changed = false;
  if (args.machine !== undefined) {
    validateMachineLabel(args.machine);
    next.machineLabel = args.machine;
    changed = true;
  }
  if (args.allProjects) {
    next.mode = "all";
    changed = true;
  }
  if (args.perProject) {
    next.mode = "per-project";
    changed = true;
  }
  if (args.auto !== undefined) {
    next.auto = args.auto;
    changed = true;
  }
  let toggled = "";
  if (args.enableProject || args.disableProject) {
    const { setProjectSend } = await import("../ledger-sync/push.ts");
    const key = repositoryKey(process.cwd()).key;
    const send = args.enableProject === true;
    const rows = await setProjectSend(home, key, send);
    if (rows === 0) throw new Error(`no project for ${key} in ${home}/usage.sqlite; run \`wachiman local\` first.`);
    toggled = `Project ${key}: send ${send ? "on" : "off"} (${rows} row${rows === 1 ? "" : "s"}).\n`;
  }
  if (changed) writeSyncConfig(home, next);
  const final = changed ? readSyncConfig(home) : current;
  io.stdout(
    `Ledger sync: mode ${final.mode}, auto ${final.auto ? "on" : "off"}, machine label ${final.machineLabel ?? "(none)"}.\n${toggled}`,
  );
  return 0;
}

async function runPush(
  args: Extract<LedgerArgs, { action: "push" }>,
  home: string,
  env: Record<string, string | undefined>,
  io: LedgerIo,
): Promise<number> {
  const { pushUsage } = await import("../ledger-sync/push.ts");
  const result = await pushUsage(home, env, {
    ...(args.all ? { all: true } : {}),
    ...(args.dryRun ? { dryRun: true } : {}),
    ...(args.machine ? { machine: args.machine } : {}),
  });
  io.stdout(pushSummary(result));
  return 0;
}

export async function runLedger(args: LedgerArgs, env: Record<string, string | undefined>, io: LedgerIo): Promise<number> {
  const home = wachimanHome(env);
  if (args.action === "push") return runPush(args, home, env, io);
  if (args.action === "sync-config") return runSyncConfig(args, home, io);
  if (args.action === "connect") {
    const url = normaliseLedgerUrl(args.url);
    const token = (await (io.readToken ?? (() => readSecretLine(io.stderr)))()).trim();
    if (token === "") throw new UsageError("No token was given.");
    writeCredentials(home, { url, token });
    io.stdout(
      `Connected to ${url}. Credentials kept in ${credentialsPath(home)} (mode 0600). Run \`wachiman ledger pull\` to download entries.\n`,
    );
    return 0;
  }
  if (args.action === "disconnect") {
    io.stdout(
      deleteCredentials(home)
        ? "Disconnected: the stored credentials were deleted. Downloaded entries stay on disk.\n"
        : "No stored credentials to delete.\n",
    );
    if (resolveCredentials(home, env))
      io.stderr("wachiman: WACHIMAN_LEDGER_URL and WACHIMAN_LEDGER_TOKEN are still set in the environment.\n");
    return 0;
  }
  const result = await pullLedger(home, env, args.sinceDays, io.pull ?? realPullDeps);
  io.stdout(
    `Pulled ${result.entries} entr${result.entries === 1 ? "y" : "ies"} for ${result.from} to ${result.to} from account ${result.account} (${result.daysWritten} day file${result.daysWritten === 1 ? "" : "s"} written).\n`,
  );
  if (result.daysRemoved > 0)
    io.stdout(
      `${result.daysRemoved} day file${result.daysRemoved === 1 ? "" : "s"} deleted: the ledger no longer returns entries for ${result.daysRemoved === 1 ? "that day" : "those days"} (days outside this pull are kept).\n`,
    );
  return 0;
}
