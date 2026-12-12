/** Who a run belongs to: the machine, the project, and their ids (usage log record, "How a run is recorded", steps 1 and 2). */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { relative } from "node:path";
import { spawnGit, type GitRunner } from "../evidence.ts";
import { repositoryKey } from "../history/store.ts";
import { getMachine, getProject, insertMachine, insertProject } from "./generated/store.generated.js";
import type { MachineRow, ProjectRow } from "./rows.ts";

export const GIT_CAP_MS = 2000;

export const newId = () => randomUUID();

export function describeMachine(): Pick<MachineRow, "os" | "arch" | "cpu" | "memory_gb"> {
  return { os: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? null, memory_gb: Math.round(totalmem() / 2 ** 30) };
}

export function ensureMachine(db: Database, row: MachineRow): MachineRow {
  insertMachine.runSync(db, row);
  const stored = getMachine.runSync(db);
  return stored ? { ...stored, id: stored.id ?? row.id } : row;
}

export interface ProjectIdentity {
  repoKey: string;
  root: string;
  name: string;
}

/** The project of the review in `repoDir` whose `.wachiman.yml` is in `configDir` (docs/features/history.md). Throws when `repoDir` is not a git repository, and when a git call does not finish. */
export function projectIdentity(repoDir: string, configDir: string, runGit: GitRunner = spawnGit): ProjectIdentity {
  const deadline = Date.now() + GIT_CAP_MS;
  const git: GitRunner = (args, opts) => {
    const result = runGit(args, { ...opts, timeoutMs: Math.max(1, Math.min(opts.timeoutMs, deadline - Date.now())) });
    if (result.status === null) throw new Error(`git ${args.join(" ")} did not finish${result.error ? ` (${result.error})` : ""}`);
    return result;
  };
  const both = git(["rev-parse", "--git-common-dir", "--show-toplevel"], { cwd: repoDir, timeoutMs: GIT_CAP_MS });
  const [commonLine = "", topLine = ""] = both.status === 0 ? both.stdout.split("\n") : [];
  const answer: GitRunner = (args, opts) =>
    both.status === 0 && args.join(" ") === "rev-parse --git-common-dir" ? { ...both, stdout: commonLine } : git(args, opts);
  const { key, name } = repositoryKey(repoDir, answer);
  const top = both.status === 0 ? both : git(["rev-parse", "--show-toplevel"], { cwd: repoDir, timeoutMs: GIT_CAP_MS });
  const topText = (both.status === 0 ? topLine : top.stdout).trim();
  const topDir = realpathSync(top.status === 0 ? topText : repoDir);
  const root = relative(topDir, realpathSync(configDir)).split("\\").join("/");
  return { repoKey: key, root: root === "." ? "" : root, name };
}

export function ensureProject(db: Database, row: ProjectRow): ProjectRow {
  insertProject.runSync(db, row);
  const stored = getProject.runSync(db, { repo_key: row.repo_key, root: row.root });
  return stored ? { ...stored, id: stored.id ?? row.id } : row;
}
