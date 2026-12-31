import { UsageError } from "../config";
import { parseFlags } from "../flags";
import type { RawInitFlags } from "./options";

export const initUsage =
  "wachiman init [--mode github|local|both] [--project-kind monorepo|single] [--prompt <file> [--prompt-runs instead|beside]] [--operator <login[,login...]>] [--version <tag>] [--path <file>] [--ledger <url>] [--force] [--dry-run] [--pr-template | --no-pr-template] [--no-agent-pointer] [--yes] [--json] [--repo-dir <dir>]";

/** The arguments after `init` (`--repo-dir` is already taken out and arrives as `repoDir`). Pure; an unknown flag is a usage error. */
export function parseInitFlags(argv: string[], repoDir: string): RawInitFlags {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true, repoDir };
  const { positionals, values, booleans } = parseFlags(
    argv,
    {
      values: ["--mode", "--project-kind", "--prompt", "--prompt-runs", "--operator", "--version", "--path", "--ledger"],
      booleans: ["--force", "--dry-run", "--yes", "--json", "--pr-template", "--no-pr-template", "--no-agent-pointer"],
    },
    "init",
  );
  if (positionals.length > 0) throw new UsageError(`init takes no argument "${positionals[0]}".`);
  if (booleans["--pr-template"] && booleans["--no-pr-template"])
    throw new UsageError("--pr-template and --no-pr-template contradict each other; give one.");
  return {
    ...(values["--mode"] !== undefined ? { mode: values["--mode"] } : {}),
    ...(values["--project-kind"] !== undefined ? { projectKind: values["--project-kind"] } : {}),
    ...(values["--prompt"] !== undefined ? { prompt: values["--prompt"] } : {}),
    ...(values["--prompt-runs"] !== undefined ? { promptRuns: values["--prompt-runs"] } : {}),
    ...(values["--operator"] !== undefined ? { operator: values["--operator"] } : {}),
    ...(values["--version"] !== undefined ? { version: values["--version"] } : {}),
    ...(values["--path"] !== undefined ? { path: values["--path"] } : {}),
    ...(values["--ledger"] !== undefined ? { ledger: values["--ledger"] } : {}),
    ...(booleans["--force"] ? { force: true } : {}),
    ...(booleans["--dry-run"] ? { dryRun: true } : {}),
    ...(booleans["--yes"] ? { yes: true } : {}),
    ...(booleans["--json"] ? { json: true } : {}),
    ...(booleans["--pr-template"] ? { prTemplate: true } : booleans["--no-pr-template"] ? { prTemplate: false } : {}),
    ...(booleans["--no-agent-pointer"] ? { agentPointer: false } : {}),
    repoDir,
  };
}
