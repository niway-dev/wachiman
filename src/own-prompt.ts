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
}

export const ownPromptFrom = (source: OwnPromptSource) => (source.kind === "commit" ? `commit ${source.sha.slice(0, 7)}` : "working tree");

export function ownPromptNote(record: OwnPromptRecord): string {
  if (record.runs === "instead")
    return `${record.file} (${record.from}), ran instead of patrol's task: Wachiman's own patrol task did not run`;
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
