/** ADR 0002 approval rows: every vendored tree-sitter artefact is pinned by sha256 in MANIFEST.json. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Row = { name: string; version: string; file: string; source: string; sha256: string };
const VENDOR = import.meta.dir;
const EXEMPT = new Set(["MANIFEST.json", "manifest.test.ts"]);

/** What is wrong with the vendored folder `dir`: unreadable manifest, hash mismatch, missing file, unlisted file. */
function problems(dir: string): string[] {
  let rows: Row[];
  try {
    rows = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
  } catch (e) {
    return [`MANIFEST.json unreadable: ${(e as Error).message}`];
  }
  const out: string[] = [];
  for (const row of rows) {
    for (const key of ["name", "version", "file", "source", "sha256"] as const) {
      if (typeof row[key] !== "string" || row[key] === "") out.push(`${row.file ?? "?"}: missing ${key}`);
    }
    if (!/^https:\/\//.test(row.source ?? "")) out.push(`${row.file}: source is not an https URL`);
    let actual: string;
    try {
      actual = createHash("sha256").update(readFileSync(join(dir, row.file))).digest("hex");
    } catch {
      out.push(`${row.file}: listed but missing`);
      continue;
    }
    if (actual !== row.sha256) out.push(`${row.file}: sha256 is ${actual}, manifest says ${row.sha256}`);
  }
  const listed = new Set(rows.map((r) => r.file));
  for (const name of readdirSync(dir)) if (!listed.has(name) && !EXEMPT.has(name)) out.push(`${name}: not listed in MANIFEST.json`);
  return out;
}

describe("vendored tree-sitter manifest", () => {
  test("every file matches its sha256 and nothing is unlisted", () => {
    expect(problems(VENDOR)).toEqual([]);
  });

  test("pins the versions of ADR 0002 and ships a licence per package", () => {
    const rows: Row[] = JSON.parse(readFileSync(join(VENDOR, "MANIFEST.json"), "utf8"));
    const versions = Object.fromEntries(rows.map((r) => [r.name, r.version]));
    expect(versions).toEqual({ "web-tree-sitter": "0.25.10", "tree-sitter-typescript": "0.23.2", "tree-sitter-go": "0.25.0" });
    for (const name of Object.keys(versions)) expect(rows.some((r) => r.file === `LICENSE-${name}`)).toBe(true);
  });

  test("the checker catches a changed byte and an unlisted file", () => {
    const dir = mkdtempSync(join(tmpdir(), "wachiman-vendor-"));
    try {
      for (const name of readdirSync(VENDOR)) if (name !== "manifest.test.ts") cpSync(join(VENDOR, name), join(dir, name));
      writeFileSync(join(dir, "tree-sitter-go.wasm"), Buffer.concat([readFileSync(join(dir, "tree-sitter-go.wasm")), Buffer.from([0])]));
      writeFileSync(join(dir, "extra.wasm"), "x");
      const found = problems(dir);
      expect(found.some((p) => p.startsWith("tree-sitter-go.wasm: sha256 is"))).toBe(true);
      expect(found).toContain("extra.wasm: not listed in MANIFEST.json");
      expect(found).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
