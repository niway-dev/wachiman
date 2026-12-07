import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { UsageError } from "./config";

// See docs/specs/2026-12-03-own-review-prompt-design.md

export const OWN_PROMPT_MAX_BYTES = 64 * 1024;

export const OWN_PROMPT_ROLES = ["beside", "instead"] as const;
export type OwnPromptRole = (typeof OWN_PROMPT_ROLES)[number];
export const DEFAULT_OWN_PROMPT_ROLE: OwnPromptRole = "beside";

export type OwnPromptSource = { kind: "commit"; sha: string } | { kind: "working-tree" };

export interface OwnPromptSetting {
  file: string;
  runs: OwnPromptRole;
  /**
   * Globs that scope a `beside` prompt: its call runs only on batches that hold at least one
   * matching file. Absent means every batch. Never set for `instead`, which is patrol's own call.
   */
  paths?: string[];
}

export interface OwnPrompt extends OwnPromptSetting {
  text: string;
  readFrom: OwnPromptSource;
}

export interface OwnPromptRecord {
  file: string;
  runs: OwnPromptRole;
  from: string;
  batches: number;
  skipped?: number;
  unusable?: number;
  /** The `paths` scope of a `beside` prompt, when it has one. */
  paths?: string[];
  /** How many of `batches` the scope left out because no file of the batch matched `paths`. */
  outOfScope?: number;
}

export const ownPromptFrom = (source: OwnPromptSource) => (source.kind === "commit" ? `commit ${source.sha.slice(0, 7)}` : "working tree");

export function ownPromptNote(record: OwnPromptRecord): string {
  if (record.runs === "instead")
    return `${record.file} (${record.from}), ran instead of patrol's task: Wachiman's own patrol task did not run`;
  const outOfScope = record.outOfScope ?? 0;
  const applicable = record.batches - outOfScope;
  const plural = (n: number) => `${n} of ${applicable} batch${applicable === 1 ? "" : "es"}`;
  const scope =
    outOfScope > 0 && record.paths?.length
      ? `; it is limited to ${record.paths.join(", ")}, so it did not run on ${outOfScope} batch${outOfScope === 1 ? "" : "es"} with no such file`
      : "";
  if (applicable === 0)
    return `${record.file} (${record.from}), did not run on any batch${scope || " (no batch holds a file under its paths)"}`;
  const skipped = record.skipped
    ? `; it did not run on ${plural(record.skipped)} (no room for the extra call, or the batch did not start)`
    : "";
  const unusable = record.unusable ? `; it returned nothing usable on ${plural(record.unusable)}` : "";
  if (record.skipped === applicable) {
    return `${record.file} (${record.from}), did not run on any batch (no room for the extra call, or the batch did not start)${scope}`;
  }
  return `${record.file} (${record.from}), ran beside patrol${skipped}${unusable}${scope}`;
}

export function loadOwnPrompt(setting: OwnPromptSetting, source: OwnPromptSource, read: () => Buffer | null): OwnPrompt {
  const where = source.kind === "commit" ? `at commit ${source.sha.slice(0, 7)}` : "in the working tree";
  const name = `The own prompt file ${setting.file}`;
  let bytes: Buffer | null;
  try {
    bytes = read();
  } catch (error) {
    throw new UsageError(`${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (bytes === null)
    throw new UsageError(
      source.kind === "commit" ? `${name} was not found ${where}, or is not a regular file there.` : `${name} was not found ${where}.`,
    );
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
