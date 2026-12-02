/** The spill files: where a row goes when the database cannot take it, and how a later open brings it in (spec, "When a write fails"). */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { RUN_STATES } from "./constants.ts";
import { applyLine, ForgetHappened, forgetGeneration, isBadRow, spendBudget } from "./database.ts";
import type { SpillLine } from "./rows.ts";

const DAY_MS = 86_400_000;
const ABANDONED_IMPORT_MS = 10 * 60_000;
const SPILL_NAME = /^(\d+)-([0-9a-f-]{36})\.jsonl(?:\.([0-9a-f-]{36})\.importing)?$/;
const REJECTED = "rejected.jsonl";

/** What one process keeps across every store it opens: its spill file, what it already warned about, and whether it gave up on the database. */
export interface ProcessState {
  pid: number;
  uuid: string;
  warned: Set<string>;
  /** Set by the first lock timeout: every later row of the process spills (spec, "When a write fails"). */
  spillOnly: boolean;
}

export const newProcessState = (pid = process.pid): ProcessState => ({ pid, uuid: randomUUID(), warned: new Set(), spillOnly: false });

export const spillDir = (home: string) => join(home, "usage-spill");

export const spillFile = (home: string, state: ProcessState) => join(spillDir(home), `${state.pid}-${state.uuid}.jsonl`);

export function appendSpill(home: string, state: ProcessState, line: SpillLine): void {
  const dir = spillDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = spillFile(home, state);
  appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || ["string", "number"].includes(typeof v);
const isRow = (v: unknown, needsId = true): v is Record<string, unknown> =>
  isObject(v) && (!needsId || typeof v.id === "string") && Object.values(v).every(isScalar);
const isState = (v: unknown) => RUN_STATES.includes(v as never);

export function parseSpillLine(text: string): SpillLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !isRow(parsed.machine) || !isRow(parsed.project) || !isRow(parsed.run) || !isState(parsed.run.state))
    return undefined;
  if (parsed.call !== undefined && (!isRow(parsed.call) || !isState(parsed.call.state))) return undefined;
  for (const key of ["files", "findings"]) {
    const list = parsed[key];
    if (list !== undefined && !(Array.isArray(list) && list.every((r) => isRow(r, false)))) return undefined;
  }
  return parsed as unknown as SpillLine;
}

export interface ImportOptions {
  now: Date;
  isAlive: (pid: number) => boolean;
  /** Spec, "A lock that does not clear". */
  deadline?: number;
  /** A test pauses the importer here, after it read a file and before it applies a line. */
  beforeLine?: () => void;
}

export function importSpill(
  db: Database,
  home: string,
  state: ProcessState,
  { now, isAlive, deadline, beforeLine }: ImportOptions,
): number {
  const dir = spillDir(home);
  if (!existsSync(dir)) return 0;
  let imported = 0;
  for (const name of readdirSync(dir)) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    const match = SPILL_NAME.exec(name);
    if (!match) continue;
    const [, pid, uuid, claim] = match;
    const path = join(dir, name);
    const written = (() => {
      try {
        return statSync(path).mtime;
      } catch {
        return undefined;
      }
    })();
    if (written === undefined) continue;
    const age = now.getTime() - written.getTime();
    let source = path;
    if (claim) {
      if (age <= ABANDONED_IMPORT_MS) continue;
    } else if (Number(pid) !== state.pid || uuid !== state.uuid) {
      if (isAlive(Number(pid)) && age <= DAY_MS) continue;
      source = `${path}.${randomUUID()}.importing`;
      try {
        renameSync(path, source);
      } catch {
        continue;
      }
      try {
        utimesSync(source, now, now);
      } catch {
        // spec, "Two importers, or a crash midway"
      }
    }
    let result: ImportResult = "stopped";
    try {
      result = importFile(db, dir, source, deadline, beforeLine);
    } finally {
      if (result !== "done" && source !== path) releaseClaim(source, written, now);
    }
    if (result === "stopped") break;
    if (result === "done") imported++;
  }
  return imported;
}

function releaseClaim(source: string, written: Date, now: Date) {
  const old = new Date(Math.min(written.getTime(), now.getTime() - ABANDONED_IMPORT_MS - 1));
  try {
    utimesSync(source, old, old);
  } catch {
    // spec, "Two importers, or a crash midway"
  }
}

type ImportResult = "done" | "unread" | "stopped" | "forgotten";

function importFile(
  db: Database,
  dir: string,
  path: string,
  deadline?: number,
  beforeLine?: () => void,
  /** `forget` imports without the check: it is the one that moved the generation. */
  guarded = true,
): ImportResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "done" : "unread";
  }
  const generation = guarded ? forgetGeneration(db) : undefined;
  const rejected: string[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    if (deadline !== undefined) {
      if (Date.now() >= deadline) return "stopped";
      spendBudget(db, deadline);
    }
    beforeLine?.();
    const parsed = parseSpillLine(raw);
    if (!parsed) {
      rejected.push(raw);
      continue;
    }
    try {
      applyLine(db, parsed, generation);
    } catch (error) {
      // Spec, "Forget": a forget began after this file was read; what is left of it belongs to forget now.
      if (error instanceof ForgetHappened) return "forgotten";
      if (!isBadRow(error)) throw error;
      rejected.push(raw);
    }
  }
  if (rejected.length > 0) {
    const file = join(dir, REJECTED);
    appendFileSync(file, `${rejected.join("\n")}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return "done";
}

/**
 * Spec, "Forget": applies every spill file, plain and claimed, and deletes each once applied. A plain file is
 * claimed by rename first, so a line its writer appends later lands in a new file and is new data. A claimed
 * file is imported in place; applying a line twice changes nothing. Throws when a file cannot be read.
 */
export function drainSpill(db: Database, home: string): number {
  const dir = spillDir(home);
  if (!existsSync(dir)) return 0;
  let drained = 0;
  for (const name of readdirSync(dir)) {
    const match = SPILL_NAME.exec(name);
    if (!match) continue;
    let source = join(dir, name);
    if (!match[3]) {
      const claim = `${source}.${randomUUID()}.importing`;
      try {
        renameSync(source, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      source = claim;
    }
    const result = importFile(db, dir, source, undefined, undefined, false);
    if (result === "unread") throw new Error(`${source} could not be read`);
    drained++;
  }
  return drained;
}

export const spillFileCount = (home: string): number =>
  existsSync(spillDir(home)) ? readdirSync(spillDir(home)).filter((n) => SPILL_NAME.test(n)).length : 0;
