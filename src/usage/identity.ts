/** Who a run belongs to: the machine, the project, and their ids (spec, "How a run is recorded", steps 1 and 2). */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { relative } from "node:path";
import { spawnGit, type GitRunner } from "../evidence.ts";
import { repositoryKey } from "../history/store.ts";
import { getMachine, getProject, insertMachine, insertProject } from "./generated/store.generated.js";
import type { MachineRow, ProjectRow } from "./rows.ts";

const GIT_CAP_MS = 2000;

export const newId = () => randomUUID();

export function describeMachine(): Pick<MachineRow, "os" | "arch" | "cpu" | "memory_gb"> {
  return { os: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? null, memory_gb: Math.round(totalmem() / 2 ** 30) };
}

/** The machine row: created once, and every later caller gets that row whatever id it offers. */
export function ensureMachine(db: Database, row: MachineRow): MachineRow {
  insertMachine.runSync(db, row);
  const stored = getMachine.runSync(db);
  return stored ? { ...stored, id: stored.id ?? row.id } : row;
}

export interface ProjectIdentity {
  repoKey: string;
  /** The folder of the `.wachiman.yml`, relative to the repository, with `/`; empty at the top. */
  root: string;
  name: string;
}

/** The project of the review in `repoDir` whose `.wachiman.yml` is in `configDir` (ADR 0020 decision 4). Throws when `repoDir` is not a git repository. */
export function projectIdentity(repoDir: string, configDir: string, runGit: GitRunner = spawnGit): ProjectIdentity {
  const git: GitRunner = (args, opts) => runGit(args, { ...opts, timeoutMs: Math.min(opts.timeoutMs, GIT_CAP_MS) });
  const { key, name } = repositoryKey(repoDir, git);
  const top = git(["rev-parse", "--show-toplevel"], { cwd: repoDir, timeoutMs: GIT_CAP_MS });
  const topDir = top.status === 0 ? realpathSync(top.stdout.trim()) : realpathSync(repoDir);
  const root = relative(topDir, realpathSync(configDir)).split("\\").join("/");
  return { repoKey: key, root: root === "." ? "" : root, name };
}

/** The project row for a repository key and root: created if missing, and the stored row (with its upload id) comes back either way. */
export function ensureProject(db: Database, row: ProjectRow): ProjectRow {
  insertProject.runSync(db, row);
  const stored = getProject.runSync(db, { repo_key: row.repo_key, root: row.root });
  return stored ? { ...stored, id: stored.id ?? row.id } : row;
}
