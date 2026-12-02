/**
 * Every ADR in docs/adr is listed from its Status line (scripts/adr-list.ts), so there is no
 * hand-kept index to drift. A file whose Status line cannot be read fails here, by name.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAdr } from "../scripts/adr-list";

const ADR_DIR = join(resolve(import.meta.dir, ".."), "docs", "adr");
const adrFiles = readdirSync(ADR_DIR)
  .filter((file) => file.endsWith(".md"))
  .sort();
const read = (file: string) => readFileSync(join(ADR_DIR, file), "utf8");

describe("ADR Status lines", () => {
  for (const file of adrFiles) {
    test(`${file} has a Status line that readAdr can read`, () => {
      expect(() => readAdr(file, read(file))).not.toThrow();
    });
  }

  test("readAdr throws, naming the file, when there is no Status line", () => {
    const text = ["# ADR 0099: A sample", "", "## Context", "", "No status here.", ""].join("\n");
    expect(() => readAdr("0099-sample.md", text)).toThrow(/0099-sample\.md/);
  });

  test("readAdr throws on a lowercase state", () => {
    const text = ["# ADR 0099: A sample", "", "- **Status:** accepted (2026-11-01). Implemented.", ""].join("\n");
    expect(() => readAdr("0099-sample.md", text)).toThrow(/0099-sample\.md/);
  });
});

describe("adr-list command", () => {
  test("prints the readable ADRs that match the filter, and names the unreadable file on stderr", () => {
    const run = Bun.spawnSync([process.execPath, join(resolve(import.meta.dir, ".."), "scripts", "adr-list.ts"), "accepted"]);
    const stdout = run.stdout.toString();
    expect(stdout).toContain("0002  Accepted  TypeScript on Bun, no runtime dependencies");
    expect(stdout).not.toMatch(/^\d{4} {2}Proposed {2}/m);
    expect(run.stderr.toString()).toContain("0001-distribution-and-trust.md");
  });
});

describe("ADR Reopen conditions", () => {
  for (const file of adrFiles) {
    test(`${file} has a "## Reopen when" heading`, () => {
      expect(read(file)).toMatch(/^## Reopen when\b/m);
    });
  }
});
