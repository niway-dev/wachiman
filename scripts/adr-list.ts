#!/usr/bin/env bun
// Usage: bun scripts/adr-list.ts [filter]. Prints number, state and title for each ADR in docs/adr.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type AdrState = "Proposed" | "Accepted" | "Superseded" | "Withdrawn";
export type Adr = { number: string; title: string; state: AdrState };

const HEADING = /^# (?:ADR )?(\d{4})[:.] (.+)$/;
const STATUS_LINE = /^- \*\*Status:\*\* (Proposed|Accepted|Superseded|Withdrawn) \((.*)$/;

export function readAdr(fileName: string, text: string): Adr {
  const lines = text.split(/\r?\n/);
  const heading = HEADING.exec(lines[0] ?? "");
  if (!heading) throw new Error(`${fileName}: line 1 is not "# ADR NNNN: Title" or "# NNNN. Title"`);

  const statusLine = STATUS_LINE.exec(lines[2] ?? "");
  if (!statusLine)
    throw new Error(`${fileName}: line 3 is not "- **Status:** <State> (" with State Proposed, Accepted, Superseded or Withdrawn`);

  return {
    number: heading[1]!,
    title: heading[2]!.trim(),
    state: statusLine[1] as AdrState,
  };
}

export function formatAdr(adr: Adr): string {
  return `${adr.number}  ${adr.state}  ${adr.title}`;
}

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
      unreadable += 1;
      console.error(error instanceof Error ? error.message : String(error));
    }
  }
  for (const adr of filterAdrs(adrs, process.argv[2] ?? "")) console.log(formatAdr(adr));
  if (unreadable > 0) process.exitCode = 1;
}
