import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A label as a file name: letters, digits, dots and dashes only, never a path. */
export function sanitizeLabel(label: string): string {
  const name = label
    .replace(/[^A-Za-z0-9.]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return name === "" ? "prompt" : name;
}

/**
 * Writes one prompt to `<dir>/<label>.<n>.txt` (`WACHIMAN_DUMP_PROMPTS`), `n` counting up from 1 for a label
 * that repeats (a retry, a second run into the same directory). Returns why it could not write, or undefined:
 * a dump is a help for reading a run and never a reason to fail one.
 */
export function dumpPrompt(dir: string, label: string, prompt: string): string | undefined {
  try {
    mkdirSync(dir, { recursive: true });
    const base = sanitizeLabel(label);
    for (let n = 1; n < 10_000; n++) {
      try {
        writeFileSync(join(dir, `${base}.${n}.txt`), prompt, { flag: "wx" });
        return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return `could not write the prompt of ${label}: too many files with that name`;
  } catch (error) {
    return `could not write the prompt of ${label} to ${dir}: ${(error as Error).message}`;
  }
}
