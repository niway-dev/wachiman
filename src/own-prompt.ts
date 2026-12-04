import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { UsageError } from "./config";

/**
 * The repository's own review prompt (docs/specs/2026-12-03-own-review-prompt-design.md, ADR 0069):
 * a file whose text is the task of one more model call per batch. Layer 2 builds the `beside` role
 * only, and only in `wachiman local`.
 */

/** The same cap as an instruction file; a file over it is an error, never a cut: a truncated task is a different task. */
export const OWN_PROMPT_MAX_BYTES = 64 * 1024;

/** `beside` runs the file as one more call next to Wachiman's own patrol call. */
export const OWN_PROMPT_ROLES = ["beside"] as const;
export type OwnPromptRole = (typeof OWN_PROMPT_ROLES)[number];
export const DEFAULT_OWN_PROMPT_ROLE: OwnPromptRole = "beside";

/** Where the text was read: a commit (the setting, at the merge base) or the working tree (the flag). */
export type OwnPromptSource = { kind: "commit"; sha: string } | { kind: "working-tree" };

/** The setting of `.wachiman.yml` (`prompt`) or the flag (`--prompt`), before the file is read. */
export interface OwnPromptSetting {
  /** Relative to the repository root. */
  file: string;
  runs: OwnPromptRole;
}

/** A prompt file as read, handed to the review core. */
export interface OwnPrompt extends OwnPromptSetting {
  text: string;
  readFrom: OwnPromptSource;
}

/** What the result records of the run's own prompt: the file, where it came from, the role, and how the batches went. */
export interface OwnPromptRecord {
  file: string;
  runs: OwnPromptRole;
  /** `commit <sha>` or `working tree`. */
  from: string;
  /** The batches the review planned, including any that never started. */
  batches: number;
  skipped?: number;
  /** The batches whose own-prompt call failed or returned nothing usable. Absent when none. */
  unusable?: number;
}

/** `commit abc1234` or `working tree`, as the summary says it. */
export const ownPromptFrom = (source: OwnPromptSource) => (source.kind === "commit" ? `commit ${source.sha.slice(0, 7)}` : "working tree");

/** The summary segment: the file, where it was read from, its role, and what did not run. */
export function ownPromptNote(record: OwnPromptRecord): string {
  const plural = (n: number) => `${n} of ${record.batches} batch${record.batches === 1 ? "" : "es"}`;
  const skipped = record.skipped
    ? `; it did not run on ${plural(record.skipped)} (no room for the extra call, or the batch did not start)`
    : "";
  const unusable = record.unusable ? `; it returned nothing usable on ${plural(record.unusable)}` : "";
  if (record.skipped === record.batches) {
    return `${record.file} (${record.from}), did not run on any batch (no room for the extra call, or the batch did not start)`;
  }
  return `${record.file} (${record.from}), ran beside patrol${skipped}${unusable}`;
}

/**
 * The prompt `setting` names, read by `read` from `source` (the bytes, or null when the file is not
 * there). A missing, empty or over-cap file is a usage error: the run stops before any model call,
 * and nothing is ever cut.
 */
export function loadOwnPrompt(setting: OwnPromptSetting, source: OwnPromptSource, read: () => Buffer | null): OwnPrompt {
  const where = source.kind === "commit" ? `at commit ${source.sha.slice(0, 7)}` : "in the working tree";
  const name = `The own prompt file ${setting.file}`;
  let bytes: Buffer | null;
  try {
    bytes = read();
  } catch (error) {
    throw new UsageError(`${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (bytes === null) throw new UsageError(`${name} was not found ${where}.`);
  if (bytes.length > OWN_PROMPT_MAX_BYTES)
    throw new UsageError(
      `${name} is over ${OWN_PROMPT_MAX_BYTES / 1024} KB (${bytes.length} bytes). A prompt is never cut, because a cut task is a different task: shorten the file.`,
    );
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UsageError(`${name} is not valid UTF-8 text.`);
  }
  if (text.trim() === "") throw new UsageError(`${name} is empty.`);
  return { ...setting, text, readFrom: source };
}

/** A reader of `file` in the working tree of `repoDir` (an absolute path stays as given); null when it does not exist. */
export function workingTreeReader(repoDir: string, file: string): () => Buffer | null {
  return () => {
    try {
      return readFileSync(resolve(repoDir, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
}
