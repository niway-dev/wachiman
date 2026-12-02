#!/usr/bin/env bun
/**
 * Lists the ADRs in docs/adr from their Status lines. Nothing is indexed or committed: the Status
 * line is the only record of an ADR's state, and this prints it on demand.
 *
 *   bun scripts/adr-list.ts [filter]
 *
 * The filter is matched case-insensitively against the state or the title. Each ADR must have a
 * heading `# ADR NNNN: Title` (or `# NNNN. Title`) on line 1 and a Status line
 * `- **Status:** <State> (` on line 3, where State is Proposed, Accepted, Superseded or Withdrawn.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type AdrState = "Proposed" | "Accepted" | "Superseded" | "Withdrawn";
export type Adr = { number: string; title: string; state: AdrState; status: string };

/** The first sentence of the Status text is kept, at most this many characters. */
const STATUS_MAX = 120;
const HEADING = /^# (?:ADR )?(\d{4})[:.] (.+)$/;
const STATUS_LINE = /^- \*\*Status:\*\* (Proposed|Accepted|Superseded|Withdrawn) \((.*)$/;

/**
 * Reads one ADR. The Status text starts after `- **Status:** ` on line 3 and continues on the
 * indented lines that follow it. Throws an Error that names the file when line 1 or line 3 does not
 * match, so a broken ADR fails loudly rather than being skipped.
 */
export function readAdr(fileName: string, text: string): Adr {
  const lines = text.split(/\r?\n/);
  const heading = HEADING.exec(lines[0] ?? "");
  if (!heading) throw new Error(`${fileName}: line 1 is not "# ADR NNNN: Title" or "# NNNN. Title"`);

  const statusLine = STATUS_LINE.exec(lines[2] ?? "");
  if (!statusLine)
    throw new Error(`${fileName}: line 3 is not "- **Status:** <State> (" with State Proposed, Accepted, Superseded or Withdrawn`);

  const continuation: string[] = [];
  for (const line of lines.slice(3)) {
    if (!/^\s+\S/.test(line)) break;
    continuation.push(line.trim());
  }
  const statusText = [`${statusLine[1]} (${statusLine[2]}`, ...continuation].join(" ");

  return {
    number: heading[1]!,
    title: heading[2]!.trim(),
    state: statusLine[1] as AdrState,
    status: firstSentence(statusText).slice(0, STATUS_MAX),
  };
}

/** Up to and including the first full stop that ends a sentence (a full stop followed by a space or the end). */
function firstSentence(text: string): string {
  const end = /\.(\s|$)/.exec(text);
  return end ? text.slice(0, end.index + 1) : text;
}

/** One line per ADR: `NNNN  State  Title`. */
export function formatAdr(adr: Adr): string {
  return `${adr.number}  ${adr.state}  ${adr.title}`;
}

/** Keeps the ADRs whose state or title contains the filter, ignoring case. An empty filter keeps all. */
export function filterAdrs(adrs: Adr[], filter: string): Adr[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return adrs;
  return adrs.filter((adr) => adr.state.toLowerCase().includes(needle) || adr.title.toLowerCase().includes(needle));
}

if (import.meta.main) {
  const dir = resolve(import.meta.dir, "..", "docs", "adr");
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".md"))
    .sort();
  const adrs: Adr[] = [];
  let unreadable = 0;
  for (const file of files) {
    try {
      adrs.push(readAdr(file, readFileSync(join(dir, file), "utf8")));
    } catch (error) {
      // The readable ADRs are still listed; the unreadable file is named on stderr and fails the run.
      unreadable += 1;
      console.error(error instanceof Error ? error.message : String(error));
    }
  }
  for (const adr of filterAdrs(adrs, process.argv[2] ?? "")) console.log(formatAdr(adr));
  if (unreadable > 0) process.exitCode = 1;
}
